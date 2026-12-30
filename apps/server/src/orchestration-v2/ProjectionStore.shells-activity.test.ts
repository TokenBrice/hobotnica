import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  MessageId,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2TurnItem,
  type OrchestrationV2ThreadShellSnapshot,
  NodeId,
  PlanId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  RuntimeRequestId,
  RunId,
  ThreadId,
  TurnItemId,
  type ThreadPullRequestLink,
  type WorktreeCleanupState,
  isLiveSubagentShell,
} from "@hobotnica/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as ProjectionStore from "./ProjectionStore.ts";
import { threadShellFromProjection } from "./testkit/threadShellOracle.ts";
import {
  messageFixture,
  providerThreadFixture,
  runFixture,
  subagentFixture,
  threadFixture,
  turnItemFixture,
} from "./testkit/OrchestrationBuilders.ts";

import {
  layerTest,
  modelSelection,
  driver,
  providerInstanceId,
  traceSqlStatements,
  assertShellIndexCoversShells,
  addRolledBackRecoveryCandidate,
  queryPlan,
  assertProjectScopedShells,
} from "./ProjectionStore.testkit.ts";

it.effect("shells flag a latest run triggered by a provider background wake", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = yield* addRolledBackRecoveryCandidate("background-wake");
    const initial = yield* store.getThreadProjection(threadId);
    const at = initial.updatedAt;
    let ordinal = 1;
    for (const [id, source, outcome, expected] of [
      ["background-task", { kind: "background_task" }, "updated", true],
      ["monitor", { kind: "monitor" }, "updated", true],
      ["command", { kind: "command" }, "updated", true],
      ["command-finished", { kind: "command" }, "completed", false],
      ["monitor-stopped", { kind: "monitor" }, "cancelled", false],
      ["subagent", { kind: "subagent" }, "updated", false],
      ["delegated", { kind: "delegated_task", taskIds: [] }, "updated", false],
      ["steered", { kind: "background_task" }, "updated", false],
    ] as const) {
      const messageId = MessageId.make(`message:background-wake:${id}`);
      yield* store.apply({
        id: EventId.make(`event:background-wake:${id}:message`),
        type: "message.updated",
        threadId,
        occurredAt: at,
        payload: {
          id: messageId,
          threadId,
          runId: null,
          nodeId: null,
          createdBy: "agent",
          creationSource: "server",
          role: "user",
          text: id,
          attachments: [],
          streaming: false,
          createdAt: at,
          updatedAt: at,
          notification: { source, outcome, summary: "Background activity updated" },
          ...(id === "delegated"
            ? {
                delegatedCompletion: {
                  parentRunId: initial.runs[0]!.id,
                  generation: 1,
                  taskIds: [],
                },
              }
            : {}),
        },
      });
      ordinal += 1;
      yield* store.apply({
        id: EventId.make(`event:background-wake:${id}:run`),
        type: "run.created",
        threadId,
        occurredAt: at,
        payload: {
          ...initial.runs[0]!,
          id: RunId.make(`run:background-wake:${id}`),
          ordinal,
          userMessageId: messageId,
          status: "completed",
          completedAt: at,
        },
      });
      if (id === "steered") {
        yield* store.apply({
          id: EventId.make("event:background-wake:steered:follow-up"),
          type: "message.updated",
          threadId,
          occurredAt: at,
          payload: messageFixture({
            id: MessageId.make("message:background-wake:steered:follow-up"),
            threadId,
            runId: RunId.make("run:background-wake:steered"),
            text: "also fix X",
            createdAt: at,
          }),
        });
      }
      const shells = [
        yield* store.getThreadShell(threadId),
        threadShellFromProjection(yield* store.getThreadProjection(threadId)),
      ];
      assert.deepEqual(
        shells.map((shell) => shell?.latestRunBackgroundWake ?? false),
        [expected, expected],
        id,
      );
      yield* assertShellIndexCoversShells();
    }
  }).pipe(Effect.provide(layerTest)),
);

it.effect("SQL queue readiness skips held runs without bypassing active work", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = yield* addRolledBackRecoveryCandidate("held-queue");
    const { runs } = yield* store.getThreadProjection(threadId);
    const run = runs[0]!;
    const now = yield* DateTime.now;
    const held = { ...run, status: "queued" as const, queueHeld: true };
    yield* store.apply({
      id: EventId.make("held-queue:held"),
      type: "run.updated",
      threadId,
      occurredAt: now,
      payload: held,
    });
    assert.isFalse(yield* store.canStartQueuedRun(threadId));

    const wake = { ...run, id: RunId.make("held-queue:wake"), ordinal: 2 };
    for (const status of ["running", "queued", "completed"] as const) {
      yield* store.apply({
        id: EventId.make(`held-queue:wake:${status}`),
        type: "run.updated",
        threadId,
        occurredAt: now,
        payload: { ...wake, status },
      });
      assert.equal(yield* store.canStartQueuedRun(threadId), status === "queued");
    }
    assert.deepEqual((yield* store.getThreadProjection(threadId)).runs[0], held);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("SQL shells flag only an active turn blocked solely on T3 thread waits", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = yield* addRolledBackRecoveryCandidate("thread-wait");
    const initial = yield* store.getThreadProjection(threadId);
    const at = initial.updatedAt;
    const previousCommand = initial.turnItems.find((item) => item.type === "command_execution")!;
    const itemBase = {
      ...previousCommand,
      providerThreadId: previousCommand.providerThreadId ?? null,
      providerTurnId: previousCommand.providerTurnId ?? null,
      nativeItemRef: previousCommand.nativeItemRef ?? null,
      parentItemId: previousCommand.parentItemId ?? null,
    };
    yield* store.apply({
      id: EventId.make("event:thread-wait:previous-completed"),
      type: "run.updated",
      threadId,
      occurredAt: at,
      payload: { ...initial.runs[0]!, status: "completed", completedAt: at },
    });
    const run = {
      ...initial.runs[0]!,
      id: RunId.make("run:thread-wait:active"),
      ordinal: 2,
      status: "running" as const,
      completedAt: null,
    };
    yield* store.apply({
      id: EventId.make("event:thread-wait:active"),
      type: "run.created",
      threadId,
      occurredAt: at,
      payload: run,
    });
    let sequence = 0;
    const updateItem = (payload: OrchestrationV2TurnItem) =>
      store.apply({
        id: EventId.make(`event:thread-wait:item:${sequence++}`),
        type: "turn-item.updated",
        threadId,
        runId: payload.runId ?? undefined,
        driver,
        occurredAt: at,
        payload,
      });
    const assertBlocked = Effect.fnUntraced(function* (expected: boolean) {
      const listed = (yield* store.getShellSnapshot()).threads.find((row) => row.id === threadId);
      for (const shell of [yield* store.getThreadShell(threadId), listed]) {
        assert.equal(shell?.activeRunId, run.id);
        assert.equal(shell?.status, "running");
        assert.equal(shell?.blockedOnThreadWait ?? false, expected);
      }
      yield* assertShellIndexCoversShells();
    });
    const wait = {
      ...itemBase,
      id: TurnItemId.make("item:thread-wait:active"),
      runId: run.id,
      type: "dynamic_tool" as const,
      toolName: "mcp__hobotnica__hobotnica_thread_wait",
      input: { threadId: "child-thread" },
      status: "running" as const,
    };

    yield* updateItem({
      ...wait,
      id: TurnItemId.make("item:thread-wait:stale"),
      runId: initial.runs[0]!.id,
    });
    yield* assertBlocked(false);
    const foreign = {
      ...wait,
      id: TurnItemId.make("item:thread-wait:foreign"),
      toolName: "weather.hobotnica_thread_wait",
    };
    yield* updateItem(foreign);
    yield* assertBlocked(false);
    yield* updateItem({ ...foreign, status: "completed", completedAt: at });
    yield* updateItem({ ...wait, status: "pending", startedAt: null });
    yield* assertBlocked(false);
    yield* updateItem(wait);
    yield* assertBlocked(true);

    yield* updateItem({
      ...wait,
      id: TurnItemId.make("item:thread-wait:plan"),
      type: "todo_list",
      planId: PlanId.make("plan:thread-wait"),
      steps: [{ id: "review", text: "Review the child result", status: "running" }],
    });
    yield* assertBlocked(true);
    yield* updateItem({
      ...wait,
      id: TurnItemId.make("item:thread-wait:proposed-plan"),
      type: "proposed_plan",
      planId: PlanId.make("plan:thread-wait:proposed"),
      markdown: "Review the child result",
      streaming: true,
    });
    yield* updateItem({
      ...wait,
      id: TurnItemId.make("item:thread-wait:named-message"),
      nativeItemRef: { driver, nativeId: "named-message", strength: "weak" },
      type: "assistant_message",
      messageId: MessageId.make("message:thread-wait:named"),
      text: "Waiting for the child result",
      streaming: true,
    });
    yield* updateItem({
      ...wait,
      id: TurnItemId.make("item:thread-wait:named-thought"),
      nativeItemRef: { driver, nativeId: "named-thought", strength: "weak" },
      type: "reasoning",
      text: "I need the child result",
      streaming: true,
    });
    yield* assertBlocked(true);

    const command = {
      ...itemBase,
      id: TurnItemId.make("item:thread-wait:concurrent"),
      runId: run.id,
    };
    yield* updateItem(command);
    yield* assertBlocked(false);
    yield* updateItem({ ...wait, status: "waiting" });
    yield* assertBlocked(false);
    yield* updateItem({ ...command, status: "completed", completedAt: at });
    yield* assertBlocked(true);
    const fileChange = {
      ...command,
      id: TurnItemId.make("item:thread-wait:concurrent-edit"),
      type: "file_change" as const,
      fileName: "example.ts",
    };
    yield* updateItem(fileChange);
    yield* assertBlocked(false);
    yield* updateItem({ ...fileChange, status: "completed", completedAt: at });
    yield* assertBlocked(true);
    const compaction = {
      ...command,
      id: TurnItemId.make("item:thread-wait:compaction"),
      type: "compaction" as const,
      driver,
    };
    yield* updateItem(compaction);
    yield* assertBlocked(false);
    yield* updateItem({ ...compaction, status: "completed", completedAt: at });
    yield* assertBlocked(true);
    yield* updateItem({ ...wait, status: "completed", completedAt: at });
    yield* assertBlocked(false);

    const delegation = {
      ...wait,
      id: TurnItemId.make("item:thread-wait:delegation"),
      toolName: "hobotnica-thread_opencode2-adapter_delegate_task",
      input: { task: "Review", mode: "async" },
    };
    yield* updateItem(delegation);
    yield* assertBlocked(false);
    yield* updateItem({ ...delegation, status: "completed", completedAt: at });
    const blockingDelegation = {
      ...delegation,
      id: TurnItemId.make("item:thread-wait:blocking-delegation"),
      input: { task: "Review", mode: "wait" },
    };
    yield* updateItem({
      ...command,
      id: TurnItemId.make("item:thread-wait:child"),
      type: "subagent",
      subagentId: NodeId.make("node:thread-wait:child"),
      origin: "app_owned",
      driver,
      providerInstanceId,
      childThreadId: ThreadId.make("child-thread"),
      prompt: "Review",
      result: null,
    });
    yield* updateItem(blockingDelegation);
    yield* assertBlocked(true);
    yield* updateItem({ ...blockingDelegation, status: "completed", completedAt: at });
    yield* assertBlocked(false);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("SQL shells use the latest subagent owner for duplicate provider-thread ids", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = yield* addRolledBackRecoveryCandidate("duplicate-provider-thread-owner");
    const initial = yield* store.getThreadProjection(threadId);
    const at = initial.updatedAt;
    const otherThreadId = yield* addRolledBackRecoveryCandidate(
      "duplicate-provider-thread-owner:other",
    );
    const other = yield* store.getThreadProjection(otherThreadId);
    const otherRun = other.runs[0]!;
    const otherInstanceId = ProviderInstanceId.make("codex-other");
    yield* store.apply({
      id: EventId.make("event:duplicate-provider-thread-owner:other-completed"),
      type: "run.updated",
      threadId: otherThreadId,
      occurredAt: at,
      payload: { ...otherRun, status: "completed", completedAt: at },
    });
    yield* store.apply({
      id: EventId.make("event:duplicate-provider-thread-owner:other-switched"),
      type: "thread.provider-switched",
      threadId: otherThreadId,
      occurredAt: at,
      payload: {
        ...other.thread,
        providerInstanceId: otherInstanceId,
        modelSelection: { ...modelSelection, instanceId: otherInstanceId },
      },
    });
    const providerThreadId = ProviderThreadId.make("provider-thread:duplicate-owner");
    const nativeTaskId = "native-task:duplicate-provider-thread-owner";
    for (const [appThreadId, owner] of [
      [otherThreadId, otherInstanceId],
      [threadId, providerInstanceId],
    ] as const) {
      yield* store.apply({
        id: EventId.make(`event:duplicate-provider-thread-owner:${owner}`),
        type: "provider-thread.updated",
        threadId: appThreadId,
        occurredAt: at,
        payload: providerThreadFixture({
          id: providerThreadId,
          driver,
          providerInstanceId: owner,
          appThreadId,
          status: "idle",
          firstRunOrdinal: 1,
          lastRunOrdinal: 1,
          createdAt: at,
          pendingBackgroundTasks:
            owner === otherInstanceId
              ? [{ taskId: nativeTaskId, kind: "subagent", description: "Review" }]
              : [],
        }),
      });
    }
    yield* store.apply({
      id: EventId.make("event:duplicate-provider-thread-owner:completed"),
      type: "run.updated",
      threadId,
      occurredAt: at,
      payload: { ...initial.runs[0]!, status: "completed", completedAt: at },
    });
    const item = {
      ...initial.turnItems[0]!,
      id: TurnItemId.make("item:duplicate-provider-thread-owner"),
      providerThreadId,
      nativeItemRef: { driver, nativeId: nativeTaskId, strength: "strong" as const },
      type: "subagent" as const,
      status: "running" as const,
      subagentId: NodeId.make("node:duplicate-provider-thread-owner"),
      origin: "provider_native" as const,
      driver,
      providerInstanceId,
      childThreadId: null,
      title: "Review",
      prompt: "Review",
      result: null,
    };
    yield* store.apply({
      id: EventId.make("event:duplicate-provider-thread-owner:item"),
      type: "turn-item.updated",
      threadId,
      occurredAt: at,
      payload: item,
    });
    yield* store.apply({
      id: EventId.make("event:duplicate-provider-thread-owner:other-item"),
      type: "turn-item.updated",
      threadId: otherThreadId,
      occurredAt: at,
      payload: {
        ...item,
        id: TurnItemId.make("item:duplicate-provider-thread-owner:other"),
        threadId: otherThreadId,
        runId: otherRun.id,
        nodeId: otherRun.rootNodeId,
        subagentId: NodeId.make("node:duplicate-provider-thread-owner:other"),
      },
    });
    yield* store.apply({
      id: EventId.make("event:duplicate-provider-thread-owner:switched"),
      type: "thread.provider-switched",
      threadId,
      occurredAt: at,
      payload: {
        ...initial.thread,
        providerInstanceId: otherInstanceId,
        modelSelection: { ...modelSelection, instanceId: otherInstanceId },
      },
    });
    assert.deepEqual((yield* store.getThreadProjection(otherThreadId)).providerThreads, []);
    const assertOwners = Effect.fnUntraced(function* (
      targetThreadId: ThreadId,
      expected: ReadonlyArray<unknown>,
    ) {
      const listed = (yield* store.getShellSnapshot()).threads.find(
        (thread) => thread.id === targetThreadId,
      );
      yield* assertShellIndexCoversShells();
      for (const shell of [yield* store.getThreadShell(targetThreadId), listed]) {
        assert.equal(shell?.providerInstanceId, otherInstanceId);
        assert.equal(shell?.activeRunId, null);
        assert.deepEqual(
          shell?.pendingBackgroundTasks?.filter((task) => task.kind === "subagent"),
          expected,
        );
      }
    });
    const owned = [
      { taskId: nativeTaskId, description: item.title, kind: "subagent", providerInstanceId },
    ];
    yield* assertOwners(threadId, owned);
    yield* assertOwners(otherThreadId, owned);
    yield* store.apply({
      id: EventId.make("event:duplicate-provider-thread-owner:stopped"),
      type: "turn-item.updated",
      threadId,
      occurredAt: at,
      payload: { ...item, status: "cancelled", completedAt: at },
    });
    yield* assertOwners(threadId, []);
    const ownerSnapshot = (yield* store.getThreadProjection(threadId)).providerThreads[0]!;
    // Rollback writes its provider snapshot before the rolled-back run events.
    yield* store.apply({
      id: EventId.make("event:duplicate-provider-thread-owner:rollback-provider-thread"),
      type: "provider-thread.updated",
      threadId: otherThreadId,
      occurredAt: at,
      payload: ownerSnapshot,
    });
    yield* store.apply({
      id: EventId.make("event:duplicate-provider-thread-owner:other-rolled-back"),
      type: "run.updated",
      threadId: otherThreadId,
      occurredAt: at,
      payload: { ...otherRun, status: "rolled_back", completedAt: at },
    });
    const rolledBack = yield* store.getThreadProjection(otherThreadId);
    assert.deepEqual(rolledBack.providerThreads, []);
    assert.equal(
      (yield* store.getThreadProjection(threadId)).thread.activeProviderThreadId,
      providerThreadId,
    );
    assert.deepEqual(threadShellFromProjection(rolledBack).pendingBackgroundTasks, []);
  }).pipe(Effect.provide(layerTest)),
);

const backgroundThreadUpdatesKeepTimestamp = Effect.gen(function* () {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const createdAt = DateTime.makeUnsafe("2026-10-06T14:00:00.000Z");
  const threadId = ThreadId.make("thread:background-updates");
  const thread = threadFixture({
    createdBy: "user" as const,
    creationSource: "web" as const,
    id: threadId,
    projectId: ProjectId.make("project:background-updates"),
    title: "Background updates",
    providerInstanceId,
    modelSelection,
    runtimeMode: "full-access" as const,
    interactionMode: "default" as const,
    createdAt,
  });
  yield* store.apply({
    id: EventId.make("event:background-updates:created"),
    type: "thread.created",
    threadId,
    occurredAt: createdAt,
    payload: thread,
  });
  const readActivity = Effect.gen(function* () {
    const projection = yield* store.getThreadProjection(threadId);
    const thread = yield* store.getThread(threadId);
    const shell = yield* store.getThreadShell(threadId);
    const listed = (yield* store.getShellSnapshot()).threads.find((entry) => entry.id === threadId);
    assert.deepEqual(projection.thread.updatedAt, createdAt);
    assert.deepEqual(thread.updatedAt, createdAt);
    assert.deepEqual(shell?.updatedAt, createdAt);
    assert.deepEqual(listed?.updatedAt, createdAt);
    return projection;
  });
  const link = {
    host: "github.com",
    repository: "owner/repository",
    number: 42,
    url: "https://github.com/owner/repository/pull/42",
    source: "manual" as const,
    linkedAt: DateTime.formatIso(createdAt),
    snapshot: null,
    stack: null,
  };
  yield* store.apply({
    id: EventId.make("event:background-updates:pull-request-synced"),
    type: "thread.pull-request-synced",
    threadId,
    occurredAt: DateTime.add(createdAt, { minutes: 45 }),
    payload: { ...thread, pullRequests: [link] },
  });
  const synced = yield* readActivity;
  assert.deepEqual(synced.updatedAt, createdAt);
  assert.equal(synced.thread.pullRequests?.[0]?.number, 42);

  const snapshot = {
    state: "open" as const,
    title: "Ship it",
    headBranch: "feature",
    baseBranch: "main",
    isDraft: false,
    updatedAt: DateTime.formatIso(DateTime.add(createdAt, { minutes: 46 })),
    syncedAt: DateTime.formatIso(DateTime.add(createdAt, { minutes: 47 })),
    closedAt: null,
    mergedAt: null,
  };
  yield* store.apply({
    id: EventId.make("event:background-updates:pull-request-link-updated"),
    type: "thread.pull-request-link-updated",
    threadId,
    occurredAt: DateTime.add(createdAt, { minutes: 48 }),
    payload: { ...link, snapshot },
  });
  const refreshed = yield* readActivity;
  assert.deepEqual(refreshed.updatedAt, createdAt);
  assert.deepEqual(refreshed.thread.pullRequests?.[0]?.snapshot, snapshot);

  yield* store.apply({
    id: EventId.make("event:background-updates:active-reordered"),
    type: "thread.active-reordered",
    threadId,
    occurredAt: DateTime.add(createdAt, { minutes: 50 }),
    payload: { ...refreshed.thread, activeOrderKey: "a" },
  });
  const reordered = yield* readActivity;
  assert.deepEqual(reordered.updatedAt, createdAt);
  assert.equal(reordered.thread.activeOrderKey, "a");

  // Pin events recorded before pinning was removed replay as plain snapshots, pin fields dropped.
  const legacyPin = {
    ...reordered.thread,
    pinnedAt: DateTime.add(createdAt, { minutes: 52 }),
    pinOrderKey: "m",
  };
  yield* store.apply({
    id: EventId.make("event:background-updates:pinned"),
    type: "thread.pinned",
    threadId,
    occurredAt: DateTime.add(createdAt, { minutes: 52 }),
    payload: legacyPin,
  });
  const pinned = yield* readActivity;
  assert.notProperty(pinned.thread, "pinnedAt");
  assert.notProperty(pinned.thread, "pinOrderKey");
  yield* assertShellIndexCoversShells();

  const legacyUnpin = { ...pinned.thread, pinnedAt: null, pinOrderKey: null };
  yield* store.apply({
    id: EventId.make("event:background-updates:already-unpinned"),
    type: "thread.unpinned",
    threadId,
    occurredAt: DateTime.add(createdAt, { minutes: 55 }),
    payload: legacyUnpin,
  });
  yield* readActivity;
});

it.effect("SQL projection keeps background thread updates out of updatedAt", () =>
  backgroundThreadUpdatesKeepTimestamp.pipe(Effect.provide(layerTest)),
);

it.effect("SQL shells read a worktree's threads", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const projectId = ProjectId.make("project:family");
    const worktreePath = "/repo/.t3/worktrees/family";
    const id = (name: string) => ThreadId.make(`thread:family:${name}`);
    const payloadOf = (input: {
      readonly name: string;
      readonly parent?: string;
      readonly root?: string;
      readonly worktreePath?: string;
      readonly archived?: boolean;
    }) =>
      ({
        createdBy: "user",
        creationSource: input.parent === undefined ? "web" : "mcp",
        id: id(input.name),
        projectId,
        title: input.name,
        providerInstanceId,
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: input.worktreePath ?? null,
        activeProviderThreadId: null,
        lineage: {
          parentThreadId: input.parent === undefined ? null : id(input.parent),
          relationshipToParent: input.parent === undefined ? null : "subagent",
          rootThreadId: id(input.root ?? input.name),
        },
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
        archivedAt: input.archived === true ? now : null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        deletedAt: null,
      }) as const;
    const createThread = (input: Parameters<typeof payloadOf>[0]) =>
      store.apply({
        id: EventId.make(`event:family:${input.name}`),
        type: "thread.created",
        threadId: id(input.name),
        occurredAt: now,
        payload: payloadOf(input),
      });
    yield* createThread({ name: "root", worktreePath });
    yield* createThread({ name: "child", parent: "root", root: "root", worktreePath });
    yield* createThread({
      name: "archived-child",
      parent: "root",
      root: "root",
      archived: true,
      worktreePath,
    });
    yield* createThread({ name: "other", worktreePath: "/repo" });
    yield* createThread({ name: "other-child", parent: "other", root: "other", worktreePath });
    yield* createThread({
      name: "aliased-child",
      parent: "other",
      root: "other",
      worktreePath: `${worktreePath}/`,
    });
    yield* createThread({ name: "cased", worktreePath: worktreePath.toUpperCase() });
    yield* createThread({ name: "windows", worktreePath: "C:\\Répo\\WT" });

    // Includes another root's idle child on the same path, which a shell may leave out, under any
    // spelling of that path. POSIX paths keep their case.
    const { statements, tracer } = traceSqlStatements();
    const onWorktree = yield* store
      .getShellSnapshot({ location: "active", worktreePath })
      .pipe(Effect.withTracer(tracer));
    assert.sameMembers(
      onWorktree.threads.map((thread) => thread.id),
      [id("root"), id("child"), id("other-child"), id("aliased-child")],
    );
    const onWindowsWorktree = yield* store
      .getShellSnapshot({ location: "active", worktreePath: "c:/Répo/wt/" })
      .pipe(Effect.withTracer(tracer));
    assert.deepEqual(
      onWindowsWorktree.threads.map((thread) => thread.id),
      [id("windows")],
    );
    // A path, ASCII or not, names a few threads; scanning every thread parses every payload.
    const sql = yield* SqlClient.SqlClient;
    const threadQueries = statements.filter((statement) =>
      statement.includes("AS latest_run_stop_requested"),
    );
    assert.lengthOf(threadQueries, 2);
    for (const threadQuery of threadQueries) {
      const threadPlan = (yield* sql.unsafe<{ readonly detail: string }>(
        `EXPLAIN QUERY PLAN ${threadQuery}`,
        [],
      )).map((row) => row.detail);
      assert.isFalse(
        threadPlan.some((detail) => detail.startsWith("SCAN t ")),
        threadPlan.join("\n"),
      );
    }
  }).pipe(Effect.provide(layerTest)),
);

it.effect("SQL list older settled threads below a cursor", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const sql = yield* SqlClient.SqlClient;
    const id = (name: string) => ThreadId.make(`thread:older:${name}`);
    const at = (day: number) => DateTime.makeUnsafe(Date.UTC(2026, 9, day));
    const createThread = (input: {
      readonly name: string;
      readonly settledDay: number | null;
      readonly project?: string;
      readonly subagent?: boolean;
      readonly delegated?: boolean;
      readonly workflowStep?: boolean;
      readonly archived?: boolean;
    }) =>
      store.apply({
        id: EventId.make(`event:older:${input.name}`),
        type: "thread.created",
        threadId: id(input.name),
        occurredAt: now,
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: id(input.name),
          projectId: ProjectId.make(input.project ?? "project:a"),
          title: input.name,
          providerInstanceId,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: null,
          lineage: {
            parentThreadId: input.subagent === true ? id("b") : null,
            relationshipToParent: input.subagent === true ? "subagent" : null,
            rootThreadId: input.subagent === true ? id("b") : id(input.name),
            ...(input.workflowStep === true ? { workflowStep: true } : {}),
          },
          ...(input.delegated === true
            ? {
                delegatedFrom: {
                  environmentId: EnvironmentId.make("env:remote"),
                  threadId: ThreadId.make("thread:remote-parent"),
                  title: "Remote parent",
                },
              }
            : {}),
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          archivedAt: input.archived === true ? now : null,
          settledOverride: input.settledDay === null ? null : "settled",
          settledAt: input.settledDay === null ? null : at(input.settledDay),
          lastVisitedAt: null,
          deletedAt: null,
        },
      });
    yield* createThread({ name: "a", settledDay: 5 });
    yield* createThread({ name: "b", settledDay: 4 });
    yield* createThread({ name: "c", settledDay: 4 });
    yield* createThread({ name: "d", settledDay: 3, project: "project:b" });
    yield* createThread({ name: "older", settledDay: 2 });
    yield* createThread({ name: "recent", settledDay: 20 });
    yield* createThread({ name: "unsettled", settledDay: null });
    yield* createThread({ name: "child", settledDay: 1, subagent: true });
    yield* createThread({ name: "delegated", settledDay: 1, delegated: true });
    yield* createThread({ name: "workflow-step", settledDay: 1, workflowStep: true });
    yield* createThread({ name: "archived", settledDay: 1, archived: true });

    const list = (
      before: { readonly settledAt: string; readonly threadId?: ThreadId },
      limit: number,
      projectIds?: ReadonlyArray<ProjectId>,
    ) => store.listOlderSettledThreads({ before, projectIds, limit });
    const before = { settledAt: DateTime.formatIso(at(10)) };
    const { statements, tracer } = traceSqlStatements();
    const first = yield* list(before, 2).pipe(Effect.withTracer(tracer));
    assert.deepEqual(first, {
      threadIds: [id("a"), id("b")],
      counts: [],
      nextCursor: { settledAt: DateTime.formatIso(at(4)), threadId: id("b") },
    });
    assert.sameDeepMembers(
      [...(yield* list(before, 0)).counts],
      [
        { projectId: ProjectId.make("project:a"), count: 4 },
        { projectId: ProjectId.make("project:b"), count: 1 },
      ],
    );
    // A cursor without an id is strict, as the snapshot's cut is: the day-4 tie is not counted.
    assert.sameDeepMembers(
      [...(yield* list({ settledAt: DateTime.formatIso(at(4)) }, 0)).counts],
      [
        { projectId: ProjectId.make("project:a"), count: 1 },
        { projectId: ProjectId.make("project:b"), count: 1 },
      ],
    );
    // The cursor is the last row: the tie on day 4 continues by id.
    const next = yield* list(first.nextCursor!, 10).pipe(Effect.withTracer(tracer));
    assert.deepEqual(next.threadIds, [id("c"), id("d"), id("older")]);
    const pageQueries = statements.filter((statement) =>
      statement.includes("ORDER BY older.settled_at"),
    );
    assert.lengthOf(pageQueries, 2);
    for (const query of pageQueries) {
      const plan = (yield* queryPlan(query)).join("\n");
      assert.match(
        plan,
        /SEARCH t USING (?:COVERING )?INDEX orchestration_v2_projection_threads_settled_history_idx/,
      );
      assert.notInclude(plan, "TEMP B-TREE");
    }
    assert.isNull(next.nextCursor);
    assert.deepEqual(yield* list(before, 25, []), { threadIds: [], counts: [], nextCursor: null });
    yield* assertShellIndexCoversShells();
    const scoped = yield* list(before, 0, [ProjectId.make("project:b")]);
    assert.deepEqual(scoped, {
      threadIds: [],
      counts: [{ projectId: ProjectId.make("project:b"), count: 1 }],
      nextCursor: null,
    });
    yield* sql`UPDATE orchestration_v2_projection_threads
      SET payload_json = json_set(payload_json, '$.settledOverride', 'settled', '$.settledAt', '0000-invalid')
      WHERE thread_id = ${id("unsettled")}`;
    assert.deepEqual((yield* list(before, 20)).threadIds, [
      id("a"),
      id("b"),
      id("c"),
      id("d"),
      id("older"),
    ]);
    yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json = '{broken'
      WHERE thread_id = ${id("unsettled")}`;
    assert.deepEqual(yield* list(before, 2), first);
    assert.deepEqual(yield* store.listActiveSubagentThreadIds(), [id("child")]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("uses the sparse PR link and delegated completion recovery indexes", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const linked = yield* addRolledBackRecoveryCandidate("indexed-watch");
    const broken = yield* addRolledBackRecoveryCandidate("broken-watch");
    const at = "2026-01-01T00:00:00.000Z";
    const link = {
      host: "github.com",
      repository: "owner/repo",
      number: 1,
      url: "https://github.com/owner/repo/pull/1",
      source: "agent",
      linkedAt: at,
      snapshot: null,
      stack: null,
    } satisfies ThreadPullRequestLink;
    yield* sql`UPDATE orchestration_v2_projection_threads
      SET payload_json = json_set(payload_json, '$.pullRequests', json(${JSON.stringify([link])}))
      WHERE thread_id = ${linked}`;
    yield* sql`UPDATE orchestration_v2_projection_runs
      SET payload_json = json_set(payload_json, '$.delegatedCompletion.delivery', json('{}'))
      WHERE thread_id = ${linked}`;
    yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json = '{broken' WHERE thread_id = ${broken}`;
    yield* sql`UPDATE orchestration_v2_projection_runs SET payload_json = '{broken' WHERE thread_id = ${broken}`;
    const { statements, tracer } = traceSqlStatements();
    const threads = yield* store.getThreadsWithPullRequests().pipe(Effect.withTracer(tracer));
    assert.deepEqual(
      threads.map((thread) => [thread.id, thread.pullRequests]),
      [[linked, [link]]],
    );
    assert.deepEqual(
      yield* store.getRecoveryThreadIds("delegated-completions").pipe(Effect.withTracer(tracer)),
      [linked],
    );
    const prPlan = (yield* queryPlan(
      statements.find((query) =>
        query.includes("json_array_length(payload_json, '$.pullRequests')"),
      ),
    )).join("\n");
    assert.match(
      prPlan,
      /SEARCH orchestration_v2_projection_threads USING (?:COVERING )?INDEX orchestration_v2_projection_threads_pr_poll_idx/,
    );
    assert.notInclude(prPlan, "TEMP B-TREE");
    const recoveryPlan = (yield* queryPlan(
      statements.find((query) => query.includes("$.delegatedCompletion.delivery")),
    )).join("\n");
    assert.match(
      recoveryPlan,
      /SCAN orchestration_v2_projection_runs USING (?:COVERING )?INDEX orchestration_v2_projection_runs_delegated_delivery_idx\b/,
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "listActiveShellIndex reads every thread field from active_shell_idx without payload_json table lookups",
  () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const seed = (
        threadId: ThreadId,
        overrides: {
          readonly workflowStep?: boolean;
          readonly delegated?: boolean;
        } = {},
      ) =>
        store.apply({
          id: EventId.make(`event:active-shell-cover:${threadId}`),
          type: "thread.created",
          threadId,
          occurredAt: now,
          payload: {
            createdBy: "user",
            creationSource: "web",
            id: threadId,
            projectId: ProjectId.make("project:cover"),
            title: threadId,
            providerInstanceId,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            activeProviderThreadId: null,
            lineage: {
              parentThreadId: null,
              relationshipToParent: null,
              rootThreadId: threadId,
              ...(overrides.workflowStep === true ? { workflowStep: true } : {}),
            },
            ...(overrides.delegated === true
              ? {
                  delegatedFrom: {
                    environmentId: EnvironmentId.make("env:remote"),
                    threadId: ThreadId.make("thread:remote-cover"),
                    title: "Remote parent",
                  },
                }
              : {}),
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
            archivedAt: null,
            settledOverride: "settled",
            settledAt: now,
            lastVisitedAt: null,
            deletedAt: null,
          },
        });
      yield* seed(ThreadId.make("thread:cover:normal"));
      yield* seed(ThreadId.make("thread:cover:delegated"), { delegated: true });
      yield* seed(ThreadId.make("thread:cover:workflow"), { workflowStep: true });

      const { statements, tracer } = traceSqlStatements();
      const index = yield* store.listActiveShellIndex().pipe(Effect.withTracer(tracer));
      const byId = new Map(index.map((entry) => [entry.id, entry]));
      assert.equal(byId.get(ThreadId.make("thread:cover:normal"))?.hasDelegatedFrom, false);
      assert.equal(byId.get(ThreadId.make("thread:cover:delegated"))?.hasDelegatedFrom, true);
      assert.equal(byId.get(ThreadId.make("thread:cover:workflow"))?.lineage.workflowStep, true);
      assert.equal(byId.get(ThreadId.make("thread:cover:workflow"))?.hasDelegatedFrom, false);

      const query = statements.find((statement) =>
        statement.includes("FROM orchestration_v2_projection_threads t"),
      );
      assert.isDefined(query);

      const plan = (yield* sql.unsafe<{ readonly detail: string }>(
        `EXPLAIN QUERY PLAN ${query}`,
      )).map((row) => row.detail);
      assert.isTrue(
        plan.some((detail) =>
          /^SCAN t USING (?:COVERING )?INDEX orchestration_v2_projection_threads_active_shell_idx$/.test(
            detail,
          ),
        ),
        plan.join("\n"),
      );
      assert.isFalse(
        plan.some((detail) => detail.includes("TEMP B-TREE")),
        plan.join("\n"),
      );

      // Partial expression indexes emit DeferredSeek and read every covered expression directly from
      // the index cursor; any uncovered path forces a table Column read + json_extract/json_type call.
      const schemaRows = yield* sql<{
        readonly type: string;
        readonly name: string;
        readonly rootpage: number;
      }>`
      SELECT type, name, rootpage
      FROM sqlite_schema
      WHERE name IN (
        'orchestration_v2_projection_threads',
        'orchestration_v2_projection_threads_active_shell_idx'
      )
    `;
      const threadsTableRoot = schemaRows.find(
        (row) => row.type === "table" && row.name === "orchestration_v2_projection_threads",
      )?.rootpage;
      const activeShellIdxRoot = schemaRows.find(
        (row) =>
          row.type === "index" &&
          row.name === "orchestration_v2_projection_threads_active_shell_idx",
      )?.rootpage;
      assert.isNumber(threadsTableRoot);
      assert.isNumber(activeShellIdxRoot);

      const bytecode = yield* sql.unsafe<{
        readonly addr: number;
        readonly opcode: string;
        readonly p1: number;
        readonly p2: number;
        readonly p3: number;
        readonly p4: string | null;
      }>(`EXPLAIN ${query}`);
      const tableCursor = bytecode.find(
        (op) => op.opcode === "OpenRead" && op.p2 === threadsTableRoot,
      )?.p1;
      const indexCursor = bytecode.find(
        (op) => op.opcode === "OpenRead" && op.p2 === activeShellIdxRoot,
      )?.p1;
      assert.isNumber(indexCursor);

      // No json_extract call or indexed path literal may be evaluated at runtime on the outer scan.
      assert.deepEqual(
        bytecode.filter(
          (op) => op.opcode === "Function" && (op.p4 ?? "").startsWith("json_extract"),
        ),
        [],
      );
      const evaluatedIndexedPaths = bytecode.filter(
        (op) =>
          op.opcode === "String8" &&
          op.p4 !== null &&
          (op.p4.startsWith("$.lineage.") ||
            op.p4.startsWith("$.delegatedFrom") ||
            op.p4 === "$.settledOverride" ||
            op.p4 === "$.settledAt" ||
            op.p4 === "$.pullRequests[0]"),
      );
      assert.deepEqual(evaluatedIndexedPaths, []);

      // Any table cursor read on `t` must live solely inside the pullRequests[0]-guarded subroutine.
      if (tableCursor !== undefined) {
        let inSubroutine = false;
        const outerTableReads: Array<number> = [];
        for (const op of bytecode) {
          if (op.opcode === "BeginSubrtn") inSubroutine = true;
          if (op.opcode === "Column" && op.p1 === tableCursor && !inSubroutine) {
            outerTableReads.push(op.addr);
          }
          if (op.opcode === "Return") inSubroutine = false;
        }
        assert.deepEqual(outerTableReads, []);
      }
    }).pipe(Effect.provide(layerTest)),
);

it.effect("lists only active subagent IDs without loading shell data", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const createdAt = "2026-01-05T00:00:00.000Z";
    for (const [id, relationship, archivedAt, deletedAt] of [
      ["parent", null, null, null],
      ["active-subagent", "subagent", null, null],
      ["archived-subagent", "subagent", createdAt, null],
      ["deleted-subagent", "subagent", null, createdAt],
    ] as const) {
      yield* sql`
        INSERT INTO orchestration_v2_projection_threads (
          thread_id, project_id, title,
          created_at, updated_at, archived_at, deleted_at, payload_json
        ) VALUES (
          ${id}, 'project:test', ${id},
          ${createdAt}, ${createdAt}, ${archivedAt}, ${deletedAt},
          ${JSON.stringify({ lineage: { relationshipToParent: relationship }, archivedAt })}
        )
      `;
    }

    assert.sameMembers(
      [...(yield* store.listActiveSubagentThreadIds())],
      [ThreadId.make("active-subagent")],
    );
  }).pipe(Effect.provide(layerTest)),
);

// regression: #25621 SQLite rejects statements binding more than 32,766 variables
it.effect("lists every thread in the shell snapshot past SQLite's bound variable limit", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const now = yield* DateTime.now;
    const templateId = ThreadId.make("thread:many:00000");
    yield* store.apply({
      id: EventId.make(`event:${templateId}:created`),
      type: "thread.created",
      threadId: templateId,
      occurredAt: now,
      payload: threadFixture({
        id: templateId,
        projectId: ProjectId.make("project:many"),
        title: "Many",
        providerInstanceId,
        modelSelection,
        createdAt: now,
      }),
    });
    const threadCount = 32_767;
    yield* sql`
      CREATE TEMP TABLE many_threads AS
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${threadCount - 1})
      SELECT t.*, n.i AS clone_index FROM orchestration_v2_projection_threads t, n
      WHERE t.thread_id = ${templateId}
    `;
    yield* sql`
      UPDATE many_threads SET
        thread_id = printf('thread:many:%05d', clone_index),
        payload_json = json_set(
          payload_json,
          '$.id', printf('thread:many:%05d', clone_index),
          '$.lineage.rootThreadId', printf('thread:many:%05d', clone_index)
        )
    `;
    yield* sql`ALTER TABLE many_threads DROP COLUMN clone_index`;
    yield* sql`INSERT INTO orchestration_v2_projection_threads SELECT * FROM many_threads`;

    const [unscoped, active] = yield* Effect.all([
      store.getShellSnapshot(),
      store.getShellSnapshot({ location: "active" }),
    ]);
    assert.strictEqual(unscoped.threads.length, threadCount);
    assert.strictEqual(active.threads.length, threadCount);
  }).pipe(Effect.provide(layerTest)),
);

it.layer(layerTest)("ProjectionStoreV2: shells and activity", (it) => {
  it.effect("projects root provider owners into the shell in first-use order", () =>
    Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const projectId = ProjectId.make("project:provider-history");
      const threadId = ThreadId.make("thread:provider-history");
      const claudeInstanceId = ProviderInstanceId.make("claude");
      const claudeDriver = ProviderDriverKind.make("claudeAgent");
      yield* projectionStore.apply({
        id: EventId.make("event:provider-history:thread"),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: threadFixture({
          id: threadId,
          projectId,
          title: "Provider history",
          providerInstanceId,
          modelSelection,
          createdAt: now,
        }),
      });
      const providerThreads = [
        { suffix: "codex", instanceId: providerInstanceId, ownerNodeId: null, seconds: 0 },
        {
          suffix: "claude-subagent",
          instanceId: claudeInstanceId,
          ownerNodeId: NodeId.make("node:provider-history"),
          seconds: 1,
        },
        { suffix: "claude", instanceId: claudeInstanceId, ownerNodeId: null, seconds: 2 },
        { suffix: "codex-again", instanceId: providerInstanceId, ownerNodeId: null, seconds: 3 },
      ] as const;
      for (const providerThread of providerThreads) {
        const createdAt = DateTime.add(now, { seconds: providerThread.seconds });
        yield* projectionStore.apply({
          id: EventId.make(`event:provider-history:${providerThread.suffix}`),
          type: "provider-thread.updated",
          threadId,
          driver: providerThread.instanceId === claudeInstanceId ? claudeDriver : driver,
          occurredAt: createdAt,
          payload: providerThreadFixture({
            id: ProviderThreadId.make(`provider-thread:provider-history:${providerThread.suffix}`),
            driver: providerThread.instanceId === claudeInstanceId ? claudeDriver : driver,
            providerInstanceId: providerThread.instanceId,
            appThreadId: threadId,
            ownerNodeId: providerThread.ownerNodeId,
            status: "idle",
            createdAt,
          }),
        });
      }

      const shell = (yield* projectionStore.getShellSnapshot()).threads.find(
        (thread) => thread.id === threadId,
      );
      assert.deepEqual(shell?.providerInstanceHistory, [providerInstanceId, claudeInstanceId]);
    }),
  );

  it.effect("shows the native goal of the active provider thread on the shell", () =>
    Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:provider-goal");
      yield* projectionStore.apply({
        id: EventId.make("event:provider-goal:thread"),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: threadFixture({
          id: threadId,
          projectId: ProjectId.make("project:provider-goal"),
          title: "Provider goal",
          providerInstanceId,
          modelSelection,
          createdAt: now,
        }),
      });
      const applyProviderThread = (
        suffix: string,
        goal: OrchestrationV2ProviderThread["goal"],
        seconds: number,
      ) =>
        projectionStore.apply({
          id: EventId.make(`event:provider-goal:${suffix}:${seconds}`),
          type: "provider-thread.updated",
          threadId,
          driver,
          occurredAt: DateTime.add(now, { seconds }),
          payload: providerThreadFixture({
            id: ProviderThreadId.make(`provider-thread:provider-goal:${suffix}`),
            driver,
            providerInstanceId,
            appThreadId: threadId,
            status: "idle",
            goal,
            createdAt: now,
            updatedAt: DateTime.add(now, { seconds }),
          }),
        });
      const shellGoal = Effect.map(
        projectionStore.getShellSnapshot(),
        (snapshot) => snapshot.threads.find((thread) => thread.id === threadId)?.goal,
      );
      const goal = { objective: "Ship it", status: "active" as const, tokensUsed: 10 };

      yield* applyProviderThread("first", goal, 0);
      assert.deepEqual(yield* shellGoal, goal);
      yield* applyProviderThread("second", null, 1);
      assert.isUndefined(yield* shellGoal);
    }),
  );

  // regression: #17141 shell snapshot decoding blocked other database reads
  it.effect("reads the shell snapshot first and decodes it in a separate step", () =>
    Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const worktreePath = "/repo/shell-read";
      const createThread = (threadId: ThreadId) =>
        projectionStore.apply({
          id: EventId.make(`event:${threadId}:created`),
          type: "thread.created",
          threadId,
          occurredAt: now,
          payload: threadFixture({
            id: threadId,
            projectId: ProjectId.make("project:shell-read"),
            title: "Shell read",
            providerInstanceId,
            modelSelection,
            worktreePath,
            createdAt: now,
          }),
        });
      const readThreadId = ThreadId.make("thread:shell-read:before");
      const laterThreadId = ThreadId.make("thread:shell-read:after");
      const shellIds = (snapshot: OrchestrationV2ThreadShellSnapshot) =>
        snapshot.threads
          .map((thread) => thread.id)
          .filter((id) => id === readThreadId || id === laterThreadId);

      yield* createThread(readThreadId);
      yield* sql`UPDATE orchestration_v2_projection_threads
        SET payload_json = json_set(payload_json, '$.linkedPullRequest', json(${JSON.stringify({
          projectId: "project:shell-read",
          repository: "acme/project",
          number: 42,
          url: "https://github.com/acme/project/pull/42",
        })})) WHERE thread_id = ${readThreadId}`;
      const [latest] = yield* sql<{ readonly sequence: number }>`
        SELECT COALESCE(MAX(sequence), 0) AS sequence FROM orchestration_events`;
      const trace = traceSqlStatements();
      const discovery = yield* projectionStore
        .getPullRequestSnapshot({})
        .pipe(Effect.withTracer(trace.tracer));
      assert.deepEqual(
        discovery.threads
          .map((thread) => thread.id)
          .filter((id) => id === readThreadId || id === laterThreadId),
        [readThreadId],
      );
      assert.strictEqual(discovery.snapshotSequence, latest?.sequence);
      assert.strictEqual(trace.queryTransactions.length, 2);
      assert.isNotNull(trace.queryTransactions[0]);
      assert.strictEqual(new Set(trace.queryTransactions).size, 1);
      assert.isFalse(
        trace.statements.some((query) =>
          /orchestration_v2_projection_(runs|messages|turn_items|provider_threads)/.test(query),
        ),
      );
      const fullShell = (yield* projectionStore.getShellSnapshot()).threads.find(
        (thread) => thread.id === readThreadId,
      )!;
      const metadata = discovery.threads.find((thread) => thread.id === readThreadId)!;
      for (const key of Object.keys(metadata) as Array<keyof typeof metadata>) {
        assert.deepEqual(metadata[key], fullShell[key]);
      }
      const narrow = yield* projectionStore.getPullRequestSnapshot({ threadId: readThreadId });
      assert.deepEqual(
        narrow.threads,
        discovery.threads.filter((thread) => thread.id === readThreadId),
      );
      const settledPayload = (settledAt: string | null, archivedAt: string | null) => sql`
        UPDATE orchestration_v2_projection_threads
        SET payload_json = json_set(payload_json, '$.settledAt', ${settledAt}, '$.archivedAt', ${archivedAt}),
          archived_at = ${archivedAt}
        WHERE thread_id = ${readThreadId}
      `;
      yield* settledPayload(DateTime.formatIso(now), null);
      assert.isFalse(
        (yield* projectionStore.getPullRequestSnapshot({ unsettledOnly: true })).threads.some(
          (thread) => thread.id === readThreadId,
        ),
      );
      assert.strictEqual(
        (yield* projectionStore.getPullRequestSnapshot({ threadId: readThreadId })).threads.length,
        1,
      );
      yield* settledPayload(null, DateTime.formatIso(now));
      assert.isFalse(
        (yield* projectionStore.getPullRequestSnapshot({})).threads.some(
          (thread) => thread.id === readThreadId,
        ),
      );
      assert.strictEqual(
        (yield* projectionStore.getPullRequestSnapshot({ threadId: readThreadId })).threads.length,
        1,
      );
      yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at = '2026-11-03T00:00:00.000Z' WHERE thread_id = ${readThreadId}`;
      assert.deepEqual(
        (yield* projectionStore.getPullRequestSnapshot({ threadId: readThreadId })).threads,
        [],
      );
      yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at = NULL WHERE thread_id = ${readThreadId}`;
      yield* settledPayload(null, null);
      const decode = yield* sql.withTransaction(projectionStore.readShellSnapshot());
      yield* createThread(laterThreadId);

      assert.deepEqual(shellIds(yield* decode), [readThreadId]);
      assert.sameMembers(shellIds(yield* projectionStore.getShellSnapshot()), [
        readThreadId,
        laterThreadId,
      ]);

      const [stored] = yield* sql<{
        readonly payload_json: string;
        readonly bad_timestamp: string;
        readonly bad_parent: string;
        readonly bad_link: string;
      }>`
        SELECT payload_json, json_set(payload_json, '$.settledAt', 'unreadable') AS bad_timestamp,
          json_set(payload_json, '$.lineage.parentThreadId', 42) AS bad_parent,
          json_set(payload_json, '$.pullRequests', json('["unreadable"]')) AS bad_link
        FROM orchestration_v2_projection_threads
        WHERE thread_id = ${laterThreadId}
      `;
      const setPayload = (payload: string) =>
        sql`UPDATE orchestration_v2_projection_threads SET payload_json = ${payload}
          WHERE thread_id = ${laterThreadId}`;
      yield* Effect.gen(function* () {
        for (const payload of ["{}", "{broken", stored!.bad_timestamp, stored!.bad_parent]) {
          yield* setPayload(payload);
          const strict = yield* projectionStore.getShellSnapshot().pipe(Effect.flip);
          assert.strictEqual(strict._tag, "ProjectionStoreReadError");
          const scopedStrict = yield* sql
            .withTransaction(projectionStore.readShellSnapshot({ worktreePath }))
            .pipe(Effect.flatten, Effect.flip);
          assert.strictEqual(scopedStrict._tag, "ProjectionStoreReadError");
          const snapshot = yield* sql
            .withTransaction(
              projectionStore.readShellSnapshot({ worktreePath, isolateUnreadable: true }),
            )
            .pipe(Effect.flatten);
          assert.deepEqual(shellIds(snapshot), [readThreadId]);
          const index = yield* projectionStore.listActiveShellIndex();
          assert.isTrue(index.some((row) => row.id === readThreadId));
          assert.isFalse(index.some((row) => row.id === laterThreadId));
          assert.deepEqual(
            (yield* projectionStore.listActiveThreads(ProjectId.make("project:shell-read"))).map(
              (row) => row.id,
            ),
            [readThreadId],
          );
        }

        yield* setPayload(stored!.bad_link);
        assert.isTrue(
          (yield* projectionStore.listActiveShellIndex()).some((row) => row.id === laterThreadId),
        );
        assert.deepEqual(
          shellIds(yield* projectionStore.getShellSnapshot({ isolateUnreadable: true })),
          [readThreadId],
        );
      }).pipe(Effect.ensuring(Effect.orDie(setPayload(stored!.payload_json))));
      const corruptRunThreadId = yield* addRolledBackRecoveryCandidate("shell-corrupt-run");
      const [run] = yield* sql<{ payload_json: string }>`
        SELECT payload_json FROM orchestration_v2_projection_runs WHERE thread_id = ${corruptRunThreadId}`;
      const setRun = (status: string, payload: string) =>
        sql`UPDATE orchestration_v2_projection_runs SET status = ${status}, payload_json = ${payload}
          WHERE thread_id = ${corruptRunThreadId}`;
      yield* setRun("running", "{broken");
      yield* Effect.gen(function* () {
        const strict = yield* projectionStore.getShellSnapshot().pipe(Effect.flip);
        assert.strictEqual(strict._tag, "ProjectionStoreReadError");
        const display = yield* projectionStore.getShellSnapshot({ isolateUnreadable: true });
        assert.include(shellIds(display), readThreadId);
        assert.isFalse(display.threads.some((row) => row.id === corruptRunThreadId));
      }).pipe(Effect.ensuring(Effect.orDie(setRun("rolled_back", run!.payload_json))));
    }),
  );

  it.effect("reads only the requested project's threads into a scoped shell snapshot", () =>
    Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const { projectId, activeThreadId, forkThreadId, otherThreadId } =
        yield* assertProjectScopedShells("sql-project-shell");

      const [stored] = yield* sql<{ readonly payload_json: string }>`
        SELECT payload_json FROM orchestration_v2_projection_threads
        WHERE thread_id = ${otherThreadId}
      `;
      const setPayload = (payload: string) =>
        sql`UPDATE orchestration_v2_projection_threads SET payload_json = ${payload}
          WHERE thread_id = ${otherThreadId}`;
      yield* setPayload("{}");
      const [unscoped, scoped] = yield* Effect.all([
        projectionStore.getShellSnapshot({ isolateUnreadable: true }),
        projectionStore.getShellSnapshot({ projectId, location: "active" }),
      ]).pipe(Effect.ensuring(Effect.orDie(setPayload(stored!.payload_json))));
      assert.isFalse(unscoped.threads.some((thread) => thread.id === otherThreadId));
      assert.sameMembers(
        scoped.threads.map((thread) => thread.id),
        [activeThreadId, forkThreadId],
      );
    }),
  );

  it.effect("reads shell runs and item counts without walking a thread's history", () =>
    Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const { projectId, activeThreadId } =
        yield* assertProjectScopedShells("sql-shell-stop-index");
      const now = yield* DateTime.now;
      yield* projectionStore.apply({
        type: "run.created",
        id: EventId.make("event:shell-running"),
        threadId: activeThreadId,
        occurredAt: now,
        payload: runFixture({
          id: RunId.make("run:shell-running"),
          threadId: activeThreadId,
          modelSelection,
          userMessageId: MessageId.make("message:shell-running"),
          status: "running",
          requestedAt: now,
          startedAt: now,
        }),
      });
      const { statements, tracer } = traceSqlStatements();
      yield* projectionStore
        .getShellSnapshot({ projectId, location: "active" })
        .pipe(Effect.withTracer(tracer));
      const planOf = (statement: string) =>
        sql
          .unsafe<{ readonly detail: string }>(`EXPLAIN QUERY PLAN ${statement}`)
          .pipe(Effect.map((rows) => rows.map((row) => row.detail)));

      const threadQuery = statements.find((statement) =>
        statement.includes("AS latest_run_stop_requested"),
      );
      assert.isDefined(threadQuery);
      const plan = yield* planOf(threadQuery);
      const stopRequestLookups = plan.filter((detail) => detail.startsWith("SEARCH stop_request "));
      assert.lengthOf(stopRequestLookups, 2);
      for (const lookup of stopRequestLookups) {
        assert.include(lookup, "orchestration_v2_projection_turn_items_stop_request_idx");
      }
      // The active, activity, and pending-secret lookups; walking the ordinal index instead
      // reads every run of an idle thread.
      const activeRunLookups = plan.filter(
        (detail) => detail.startsWith("SEARCH r ") && detail.includes("(thread_id=?"),
      );
      assert.lengthOf(activeRunLookups, 3);
      for (const lookup of activeRunLookups) {
        assert.include(lookup, "orchestration_v2_projection_runs_thread_status_idx");
      }
      const lastExecutedIndex = plan.findIndex((detail) =>
        detail.includes("orchestration_v2_projection_runs_last_executed_idx"),
      );
      assert.notStrictEqual(lastExecutedIndex, -1);
      // The lookup that follows the search is the sort it no longer needs.
      assert.notInclude(plan[lastExecutedIndex + 1] ?? "", "USE TEMP B-TREE");

      const countQueries = statements.filter((statement) => statement.includes("item_count"));
      assert.isNotEmpty(countQueries);
      for (const countQuery of countQueries) {
        for (const detail of yield* planOf(countQuery)) {
          // A thread's counts read only each run's status, never its row and payload.
          if (/^SEARCH (r|run) /.test(detail)) {
            assert.include(detail, "COVERING INDEX", detail);
          }
          // A thread's item count reads one count row per hidden run, not one per run it had.
          if (detail.startsWith("SEARCH counts ")) {
            assert.include(detail, "run_key=?", detail);
          }
          if (detail.includes("orchestration_v2_projection_turn_items")) {
            // Only held input is read from the sparse index; transcript history stays unread.
            assert.include(
              detail,
              "SEARCH held USING INDEX orchestration_v2_projection_turn_items_queued_input_idx (run_id=?)",
            );
          }
        }
      }

      // Without the hint the planner walks every settled command, tool, and subagent item.
      const pendingQuery = statements.find((statement) =>
        statement.includes("AS owning_provider_instance_id"),
      );
      assert.isDefined(pendingQuery);
      const pendingPlan = yield* planOf(pendingQuery);
      const activeItems =
        "orchestration_v2_projection_turn_items_active_run_idx (thread_id=? AND run_id=?)";
      assert.include(plan.join("\n"), activeItems);
      assert.include(pendingPlan.join("\n"), activeItems);
      assert.include(
        pendingPlan.find((detail) => detail.startsWith("SEARCH i ")) ?? "",
        "orchestration_v2_projection_turn_items_shell_pending_idx",
        pendingPlan.join("\n"),
      );
    }),
  );

  it.effect(
    "counts each shell's own runless and live-run items, skipping rolled back and missing runs",
    () =>
      Effect.gen(function* () {
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const now = yield* DateTime.now;
        const projectId = ProjectId.make("project:shell-item-counts");
        const busyThreadId = ThreadId.make("thread:shell-item-counts:busy");
        const emptyThreadId = ThreadId.make("thread:shell-item-counts:empty");
        const otherThreadId = ThreadId.make("thread:shell-item-counts:other");
        for (const threadId of [busyThreadId, emptyThreadId, otherThreadId]) {
          yield* projectionStore.apply({
            id: EventId.make(`event:${threadId}:created`),
            type: "thread.created",
            threadId,
            occurredAt: now,
            payload: threadFixture({
              id: threadId,
              projectId,
              title: threadId,
              providerInstanceId,
              modelSelection,
              createdAt: now,
            }),
          });
        }
        let runWrites = 0;
        const applyRun = (
          threadId: ThreadId,
          suffix: string,
          ordinal: number,
          rolledBack: boolean,
        ) => {
          const runId = RunId.make(`run:shell-item-counts:${suffix}`);
          const rootNodeId = NodeId.make(`node:shell-item-counts:${suffix}`);
          runWrites += 1;
          return projectionStore
            .apply({
              id: EventId.make(`event:shell-item-counts:${suffix}:run:${runWrites}`),
              type: "run.created",
              threadId,
              runId,
              nodeId: rootNodeId,
              driver,
              occurredAt: now,
              payload: runFixture({
                id: runId,
                threadId,
                ordinal,
                providerInstanceId,
                modelSelection,
                userMessageId: MessageId.make(`message:shell-item-counts:${suffix}:user`),
                rootNodeId,
                status: rolledBack ? "rolled_back" : "completed",
                requestedAt: now,
                startedAt: now,
                completedAt: now,
              }),
            })
            .pipe(Effect.as(runId));
        };
        let items = 0;
        let writes = 0;
        // Passing `rewrite` writes that earlier item again, possibly under another run.
        const applyItem = (threadId: ThreadId, runId: RunId | null, rewrite?: number) => {
          const ordinal = rewrite ?? (items += 1);
          writes += 1;
          return projectionStore.apply({
            id: EventId.make(`event:shell-item-counts:write:${writes}`),
            type: "turn-item.updated",
            threadId,
            ...(runId === null ? {} : { runId }),
            occurredAt: now,
            payload: turnItemFixture({
              id: TurnItemId.make(`turn-item:shell-item-counts:${ordinal}`),
              threadId,
              runId,
              nodeId: null,
              ordinal,
              status: "completed",
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              type: "assistant_message",
              messageId: MessageId.make(`message:shell-item-counts:${ordinal}`),
              text: `item ${ordinal}`,
              streaming: false,
            }),
          });
        };

        const completedRunId = yield* applyRun(busyThreadId, "busy-completed", 1, false);
        const rolledBackRunId = yield* applyRun(busyThreadId, "busy-rolled-back", 2, true);
        const otherRunId = yield* applyRun(otherThreadId, "other", 1, false);
        yield* applyItem(busyThreadId, null);
        yield* applyItem(busyThreadId, null);
        yield* applyItem(busyThreadId, completedRunId);
        yield* applyItem(busyThreadId, completedRunId);
        yield* applyItem(busyThreadId, rolledBackRunId);
        yield* applyItem(busyThreadId, RunId.make("run:shell-item-counts:missing"));
        yield* applyItem(otherThreadId, otherRunId);

        const snapshot = yield* projectionStore.getShellSnapshot({ projectId });
        const expected = [
          [busyThreadId, 4],
          [emptyThreadId, 0],
          [otherThreadId, 1],
        ] as const;
        for (const [threadId, itemCount] of expected) {
          const shell = yield* projectionStore.getThreadShell(threadId);
          assert.deepEqual(
            snapshot.threads.find((thread) => thread.id === threadId),
            shell ?? undefined,
          );
          assert.equal(shell?.itemCount, itemCount);
        }

        // Writing an item again keeps its count; moving it to another run moves the count.
        const itemCountOf = (threadId: ThreadId) =>
          projectionStore.getThreadShell(threadId).pipe(Effect.map((shell) => shell?.itemCount));
        yield* applyItem(busyThreadId, completedRunId, 3);
        assert.equal(yield* itemCountOf(busyThreadId), 4);
        yield* applyItem(busyThreadId, rolledBackRunId, 3);
        assert.equal(yield* itemCountOf(busyThreadId), 3);
        yield* applyItem(busyThreadId, null, 3);
        assert.equal(yield* itemCountOf(busyThreadId), 4);

        // A run's rollback uncounts its items, and writing the run again counts them back.
        yield* applyRun(busyThreadId, "busy-completed", 1, true);
        assert.equal(yield* itemCountOf(busyThreadId), 3);
        yield* applyRun(busyThreadId, "busy-completed", 1, false);
        assert.equal(yield* itemCountOf(busyThreadId), 4);
        // Items written before their run exist count once it does.
        const lateRunId = RunId.make("run:shell-item-counts:late");
        yield* applyItem(otherThreadId, lateRunId);
        assert.equal(yield* itemCountOf(otherThreadId), 1);
        yield* applyRun(otherThreadId, "late", 2, false);
        assert.equal(yield* itemCountOf(otherThreadId), 2);
      }),
  );

  it.effect("does not treat visited or marked-unread state as thread activity", () =>
    Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const createdAt = yield* DateTime.now;
      const visitedOccurredAt = DateTime.add(createdAt, { seconds: 1 });
      const markedUnreadOccurredAt = DateTime.add(createdAt, { seconds: 2 });
      const threadId = ThreadId.make("thread:projection-read-state");
      const projectId = ProjectId.make("project:projection-read-state");
      const thread = threadFixture({
        createdBy: "user" as const,
        creationSource: "web" as const,
        id: threadId,
        projectId,
        title: "Projection read state",
        providerInstanceId,
        modelSelection,
        runtimeMode: "full-access" as const,
        interactionMode: "default" as const,
        createdAt,
      });

      yield* projectionStore.apply({
        id: EventId.make("event:projection-read-state:created"),
        type: "thread.created",
        threadId,
        occurredAt: createdAt,
        payload: thread,
      });
      yield* projectionStore.apply({
        id: EventId.make("event:projection-read-state:visited"),
        type: "thread.visited",
        threadId,
        occurredAt: visitedOccurredAt,
        payload: { ...thread, lastVisitedAt: createdAt },
      });

      const visited = yield* projectionStore.getThreadProjection(threadId);
      assert.deepEqual(visited.thread.lastVisitedAt, createdAt);
      assert.deepEqual(visited.thread.updatedAt, createdAt);

      yield* projectionStore.apply({
        id: EventId.make("event:projection-read-state:marked-unread"),
        type: "thread.marked-unread",
        threadId,
        occurredAt: markedUnreadOccurredAt,
        payload: thread,
      });

      const markedUnread = yield* projectionStore.getThreadProjection(threadId);
      assert.isNull(markedUnread.thread.lastVisitedAt);
      assert.deepEqual(markedUnread.thread.updatedAt, createdAt);
    }),
  );

  it.effect("dates thread activity by a run event and leaves the rest of the thread alone", () =>
    Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const createdAt = yield* DateTime.now;
      const runOccurredAt = DateTime.add(createdAt, { seconds: 5 });
      const threadId = ThreadId.make("thread:projection-activity");
      const runId = RunId.make("run:projection-activity");
      const rootNodeId = NodeId.make("node:projection-activity");
      const thread = threadFixture({
        createdBy: "user" as const,
        creationSource: "web" as const,
        id: threadId,
        projectId: ProjectId.make("project:projection-activity"),
        title: "Projection activity",
        providerInstanceId,
        modelSelection,
        runtimeMode: "full-access" as const,
        interactionMode: "default" as const,
        branch: "feature/activity",
        createdAt,
        lastVisitedAt: createdAt,
      });

      yield* projectionStore.apply({
        id: EventId.make("event:projection-activity:created"),
        type: "thread.created",
        threadId,
        occurredAt: createdAt,
        payload: thread,
      });
      const created = (yield* projectionStore.getThreadProjection(threadId)).thread;

      const { statements, tracer } = traceSqlStatements();
      yield* projectionStore
        .apply({
          id: EventId.make("event:projection-activity:run-created"),
          type: "run.created",
          threadId,
          runId,
          nodeId: rootNodeId,
          driver,
          providerInstanceId,
          occurredAt: runOccurredAt,
          payload: runFixture({
            id: runId,
            threadId,
            providerInstanceId,
            modelSelection,
            userMessageId: MessageId.make("message:projection-activity"),
            rootNodeId,
            status: "running" as const,
            requestedAt: runOccurredAt,
            startedAt: runOccurredAt,
          }),
        })
        .pipe(Effect.withTracer(tracer));
      assert.isEmpty(
        statements.filter(
          (statement) =>
            /^\s*SELECT/i.test(statement) &&
            statement.includes("orchestration_v2_projection_threads"),
        ),
      );

      const active = (yield* projectionStore.getThreadProjection(threadId)).thread;
      assert.deepEqual(active, { ...created, updatedAt: runOccurredAt });
      const shell = (yield* projectionStore.getShellSnapshot()).threads.find(
        (candidate) => candidate.id === threadId,
      );
      assert.deepEqual(shell?.updatedAt, runOccurredAt);
    }),
  );

  it.effect("preserves delegated completion ownership across stale run and task updates", () =>
    Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const later = DateTime.add(now, { seconds: 1 });
      const threadId = ThreadId.make("thread:projection-delegated-completion");
      const projectId = ProjectId.make("project:projection-delegated-completion");
      const runId = RunId.make("run:projection-delegated-completion");
      const rootNodeId = NodeId.make("node:projection-delegated-completion-root");
      const taskId = NodeId.make("node:projection-delegated-completion-task");
      const thread = threadFixture({
        createdBy: "user" as const,
        creationSource: "web" as const,
        id: threadId,
        projectId,
        title: "Delegated completion projection",
        providerInstanceId,
        modelSelection,
        runtimeMode: "full-access" as const,
        interactionMode: "default" as const,
        createdAt: now,
      });
      const run = runFixture({
        id: runId,
        threadId,
        providerInstanceId,
        modelSelection,
        userMessageId: MessageId.make("message:projection-delegated-completion"),
        rootNodeId,
        status: "running" as const,
        requestedAt: now,
        startedAt: now,
        delegatedCompletion: {
          disposition: "stopped" as const,
          nextGeneration: 2,
          delivery: null,
        },
      });
      const task = subagentFixture({
        id: taskId,
        threadId,
        runId,
        parentNodeId: rootNodeId,
        origin: "app_owned" as const,
        createdBy: "agent" as const,
        driver,
        providerInstanceId,
        prompt: "Inspect the stop barrier.",
        completionWake: "always" as const,
        completionDelivery: {
          state: "disposed" as const,
          observedByRunId: null,
        },
        status: "running" as const,
        startedAt: now,
        updatedAt: now,
      });

      yield* projectionStore.apply({
        id: EventId.make("event:projection-delegated-completion:thread"),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: thread,
      });
      yield* projectionStore.apply({
        id: EventId.make("event:projection-delegated-completion:run"),
        type: "run.updated",
        threadId,
        runId,
        nodeId: rootNodeId,
        providerInstanceId,
        occurredAt: now,
        payload: run,
      });
      yield* projectionStore.apply({
        id: EventId.make("event:projection-delegated-completion:task"),
        type: "subagent.updated",
        threadId,
        runId,
        nodeId: taskId,
        driver,
        providerInstanceId,
        occurredAt: now,
        payload: task,
      });

      const output = { value: { verdict: "merge" }, submittedAt: "2026-11-11T00:00:00.000Z" };
      yield* projectionStore.apply({
        id: EventId.make("event:projection-delegated-completion:output"),
        type: "run.output-submitted",
        threadId,
        runId,
        nodeId: rootNodeId,
        providerInstanceId,
        occurredAt: now,
        payload: { runId, output },
      });

      // Lifecycle writers hold the run as it was when the turn started.
      const { delegatedCompletion: _delegatedCompletion, ...staleRun } = run;
      const { completionDelivery: _completionDelivery, ...staleTask } = task;
      yield* projectionStore.apply({
        id: EventId.make("event:projection-delegated-completion:stale-run"),
        type: "run.updated",
        threadId,
        runId,
        nodeId: rootNodeId,
        providerInstanceId,
        occurredAt: later,
        payload: {
          ...staleRun,
          // An earlier submission, read before the latest one landed.
          output: { value: { verdict: "fix-first" }, submittedAt: "2026-11-10T00:00:00.000Z" },
          status: "interrupted",
          completedAt: later,
        },
      });
      yield* projectionStore.apply({
        id: EventId.make("event:projection-delegated-completion:stale-task"),
        type: "subagent.updated",
        threadId,
        runId,
        nodeId: taskId,
        driver,
        providerInstanceId,
        occurredAt: later,
        payload: {
          ...staleTask,
          status: "interrupted",
          completedAt: later,
          updatedAt: later,
        },
      });

      const projection = yield* projectionStore.getThreadProjection(threadId);
      assert.deepEqual(projection.runs[0]?.delegatedCompletion, run.delegatedCompletion);
      assert.deepEqual(projection.runs[0]?.output, output);
      assert.deepEqual(projection.subagents[0]?.completionDelivery, task.completionDelivery);
      assert.deepEqual(
        (yield* projectionStore.getThreadRecords(threadId, ["subagents"], {
          omitSettledSubagents: true,
        })).subagents,
        [],
      );
    }),
  );

  it.effect.each([
    ["T3 Code's idle compaction", "agent", "server", undefined, true, "/compact"],
    ["compacting on return", "user", "web", "onReturn", true, "/compact"],
    ["a typed /compact", "user", "mobile", undefined, false, "/compact"],
    ["a normalized idle command", "agent", "server", undefined, true, " \t\u00a0/COMPACT\u3000\n"],
    ["an ordinary prompt with idle metadata", "user", "web", "onReturn", false, "Continue"],
  ] as const)(
    "keeps the shell on the user's last turn only during %s",
    ([name, createdBy, creationSource, idleCompaction, silent, text]) =>
      Effect.gen(function* () {
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const now = yield* DateTime.now;
        const key = name.replaceAll(/\W+/g, "-");
        const threadId = ThreadId.make(`thread:projection-shell-silent:${key}`);
        const runId = RunId.make(`run:projection-shell-silent:${key}`);
        const messageId = MessageId.make(`message:projection-shell-silent:${key}`);
        yield* projectionStore.apply({
          id: EventId.make(`event:projection-shell-silent:${key}:thread`),
          type: "thread.created",
          threadId,
          occurredAt: now,
          payload: threadFixture({
            id: threadId,
            projectId: ProjectId.make("project:projection-shell-silent"),
            title: "Idle compaction",
            providerInstanceId,
            modelSelection,
            createdAt: now,
          }),
        });
        yield* projectionStore.apply({
          id: EventId.make(`event:projection-shell-silent:${key}:message`),
          type: "message.updated",
          threadId,
          occurredAt: now,
          payload: {
            createdBy,
            creationSource,
            ...(idleCompaction === undefined ? {} : { idleCompaction }),
            id: messageId,
            threadId,
            runId,
            nodeId: null,
            role: "user",
            text,
            attachments: [],
            streaming: false,
            createdAt: now,
            updatedAt: now,
          },
        });
        yield* projectionStore.apply({
          id: EventId.make(`event:projection-shell-silent:${key}:run`),
          type: "run.created",
          threadId,
          runId,
          nodeId: NodeId.make(`node:projection-shell-silent:${key}`),
          driver,
          occurredAt: now,
          payload: runFixture({
            id: runId,
            threadId,
            providerInstanceId,
            modelSelection,
            userMessageId: messageId,
            status: "running",
            requestedAt: now,
            startedAt: now,
          }),
        });

        const presented = Effect.gen(function* () {
          const sqlShell = (yield* projectionStore.getShellSnapshot()).threads.find(
            (thread) => thread.id === threadId,
          );
          const memoryShell = threadShellFromProjection(
            yield* projectionStore.getThreadProjection(threadId),
          );
          return [sqlShell, memoryShell].map((shell) => ({
            latestRunId: shell?.latestRunId ?? null,
            activityRunStatus: shell?.activityRunStatus ?? null,
            activeRunId: shell?.activeRunId ?? null,
            latestUserMessageAt: shell?.latestUserMessageAt != null,
          }));
        });
        const visible = {
          latestRunId: runId,
          activityRunStatus: "running" as const,
          activeRunId: runId,
          latestUserMessageAt: true,
        };
        const hidden = {
          latestRunId: null,
          activityRunStatus: null,
          activeRunId: null,
          latestUserMessageAt: false,
        };
        assert.deepStrictEqual(yield* presented, [
          silent ? hidden : visible,
          silent ? hidden : visible,
        ]);

        // A follow-up removed before it started stays latest unless a visible run outlives it.
        const removedRunId = RunId.make(`run:projection-shell-silent:${key}:removed`);
        yield* projectionStore.apply({
          id: EventId.make(`event:projection-shell-silent:${key}:removed`),
          type: "run.updated",
          threadId,
          occurredAt: now,
          payload: {
            ...(yield* projectionStore.getThreadProjection(threadId)).runs[0]!,
            id: removedRunId,
            ordinal: 2,
            userMessageId: MessageId.make(`message:projection-shell-silent:${key}:removed`),
            status: "cancelled",
            startedAt: null,
            completedAt: now,
          },
        });
        assert.deepStrictEqual(
          (yield* presented).map((shell) => shell.latestRunId),
          silent ? [removedRunId, removedRunId] : [runId, runId],
        );

        // A run that fails outright, e.g. on a provider error, needs the user too.
        const running = (yield* projectionStore.getThreadProjection(threadId)).runs[0]!;
        const setRunStatus = (status: "failed" | "running") =>
          projectionStore.apply({
            id: EventId.make(`event:projection-shell-silent:${key}:run-${status}`),
            type: "run.updated",
            threadId,
            occurredAt: now,
            payload: { ...running, status, completedAt: status === "failed" ? now : null },
          });
        yield* setRunStatus("failed");
        assert.deepStrictEqual(
          (yield* presented).map((shell) => shell.latestRunId),
          [runId, runId],
        );
        yield* setRunStatus("running");

        // Claude can finish the run successfully even when its /compact failed.
        yield* projectionStore.apply({
          id: EventId.make(`event:projection-shell-silent:${key}:failure`),
          type: "turn-item.updated",
          threadId,
          runId,
          occurredAt: now,
          payload: turnItemFixture({
            id: TurnItemId.make(`item:projection-shell-silent:${key}:compaction`),
            threadId,
            runId,
            nodeId: null,
            ordinal: 1,
            type: "compaction",
            driver,
            status: "failed",
            title: "Context compaction failed",
            summary: "Not enough messages to compact.",
            startedAt: now,
            completedAt: now,
            updatedAt: now,
          }),
        });
        // A failure needs the user, so it surfaces even though its prompt stays hidden.
        assert.deepStrictEqual(
          yield* presented,
          [visible, visible].map((shell) =>
            silent ? { ...shell, latestUserMessageAt: false } : shell,
          ),
        );
      }),
  );

  it.effect("only exposes interruptible runs through the shell activeRunId", () =>
    Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:projection-shell-interruptible");
      const projectId = ProjectId.make("project:projection-shell-interruptible");
      const runId = RunId.make("run:projection-shell-interruptible");
      const rootNodeId = NodeId.make("node:projection-shell-interruptible");
      const run = runFixture({
        id: runId,
        threadId,
        providerInstanceId,
        modelSelection,
        userMessageId: MessageId.make("message:projection-shell-interruptible"),
        rootNodeId,
        status: "running" as const,
        requestedAt: now,
        startedAt: now,
      });

      yield* projectionStore.apply({
        id: EventId.make("event:projection-shell-interruptible:thread"),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: threadFixture({
          id: threadId,
          projectId,
          title: "Interruptible shell run",
          providerInstanceId,
          modelSelection,
          createdAt: now,
        }),
      });
      yield* projectionStore.apply({
        id: EventId.make("event:projection-shell-interruptible:running"),
        type: "run.created",
        threadId,
        runId,
        nodeId: rootNodeId,
        driver,
        occurredAt: now,
        payload: run,
      });

      let shell = (yield* projectionStore.getShellSnapshot()).threads.find(
        (thread) => thread.id === threadId,
      );
      assert.equal(shell?.status, "running");
      assert.equal(shell?.activeRunId, runId);
      assert.equal(
        shell?.latestRunRequestedAt && DateTime.toEpochMillis(shell.latestRunRequestedAt),
        DateTime.toEpochMillis(now),
      );
      assert.equal(
        shell?.latestRunStartedAt && DateTime.toEpochMillis(shell.latestRunStartedAt),
        DateTime.toEpochMillis(now),
      );
      assert.isNull(shell?.latestRunCompletedAt);

      const requestId = RuntimeRequestId.make("request:projection-shell-question");
      for (const [responseCapability, blocking] of [
        [{ type: "message" }, false],
        [{ type: "live", providerSessionId: ProviderSessionId.make("session:question") }, true],
      ] as const) {
        yield* projectionStore.apply({
          id: EventId.make(`event:projection-shell-question:${responseCapability.type}`),
          type: "runtime-request.updated",
          threadId,
          nodeId: rootNodeId,
          driver,
          occurredAt: now,
          payload: {
            id: requestId,
            nodeId: rootNodeId,
            providerTurnId: null,
            nativeRequestRef: null,
            kind: "user_input",
            status: "pending",
            responseCapability,
            createdAt: now,
            resolvedAt: null,
          },
        });
        const projection = yield* projectionStore.getThreadProjection(threadId);
        const sqlShell = (yield* projectionStore.getShellSnapshot()).threads.find(
          (row) => row.id === threadId,
        )!;
        yield* assertShellIndexCoversShells();
        for (const questionShell of [sqlShell, threadShellFromProjection(projection)]) {
          assert.equal(questionShell.activeRunId, runId);
          assert.deepEqual(questionShell.pendingRuntimeRequest, {
            id: requestId,
            kind: "user_input",
            createdAt: now,
            blocking,
          });
        }
      }

      yield* projectionStore.apply({
        id: EventId.make("event:projection-shell-interruptible:waiting"),
        type: "run.updated",
        threadId,
        runId,
        nodeId: rootNodeId,
        driver,
        occurredAt: now,
        payload: { ...run, status: "waiting" },
      });

      shell = (yield* projectionStore.getShellSnapshot()).threads.find(
        (thread) => thread.id === threadId,
      );
      assert.equal(shell?.status, "waiting");
      assert.isNull(shell?.activeRunId);
      const later = DateTime.add(now, { hours: 1 });
      for (const status of ["queued", "cancelled"] as const) {
        yield* projectionStore.apply({
          id: EventId.make(`event:clock:newer:${status}`),
          type: "run.updated",
          threadId,
          occurredAt: later,
          payload: {
            ...run,
            id: RunId.make("run:clock:newer"),
            ordinal: 2,
            status,
            requestedAt: later,
            startedAt: null,
            completedAt: status === "cancelled" ? later : null,
          },
        });
        for (const activityStatus of ["preparing", "running", "waiting", "completed"] as const) {
          yield* projectionStore.apply({
            id: EventId.make(`event:clock:${status}:${activityStatus}`),
            type: "run.updated",
            threadId,
            occurredAt: later,
            payload: {
              ...run,
              status: activityStatus,
              startedAt: activityStatus === "preparing" ? null : now,
              completedAt: activityStatus === "completed" ? later : null,
            },
          });
          const projection = yield* projectionStore.getThreadProjection(threadId);
          const sqlShell = (yield* projectionStore.getShellSnapshot()).threads.find(
            (row) => row.id === threadId,
          )!;
          const memoryShell = threadShellFromProjection(projection);
          const expected = activityStatus === "completed" ? null : DateTime.toEpochMillis(now);
          const timestamp = (value: DateTime.Utc | null | undefined) =>
            value == null ? null : DateTime.toEpochMillis(value);
          assert.equal(timestamp(sqlShell.activityRunStartedAt), expected);
          assert.equal(timestamp(memoryShell.activityRunStartedAt), expected);
          // A queued message steered or removed before it started never ran, so the run that did presents.
          for (const shell of [sqlShell, memoryShell]) {
            assert.equal(shell.latestRunId, status === "cancelled" ? runId : "run:clock:newer");
          }
        }
      }
      // Removing a message after the earlier run ended leaves the cancelled run as the latest.
      yield* projectionStore.apply({
        id: EventId.make("event:clock:ended-before-cancel"),
        type: "run.updated",
        threadId,
        occurredAt: later,
        payload: { ...run, status: "completed", startedAt: now, completedAt: now },
      });
      const endedBeforeCancelProjection = yield* projectionStore.getThreadProjection(threadId);
      for (const shell of [
        (yield* projectionStore.getShellSnapshot()).threads.find((row) => row.id === threadId)!,
        threadShellFromProjection(endedBeforeCancelProjection),
      ]) {
        assert.equal(shell.latestRunId, "run:clock:newer");
      }

      yield* projectionStore.apply({
        id: EventId.make("event:clock:newer:held"),
        type: "run.updated",
        threadId,
        occurredAt: later,
        payload: {
          ...run,
          id: RunId.make("run:clock:newer"),
          ordinal: 2,
          status: "queued",
          queueHeld: true,
          requestedAt: later,
          startedAt: null,
          completedAt: null,
        },
      });
      const heldProjection = yield* projectionStore.getThreadProjection(threadId);
      const heldSqlShell = (yield* projectionStore.getShellSnapshot()).threads.find(
        (row) => row.id === threadId,
      )!;
      for (const heldShell of [heldSqlShell, threadShellFromProjection(heldProjection)]) {
        assert.equal(heldShell.latestRunId, runId);
        assert.equal(heldShell.status, "completed");
      }

      yield* projectionStore.apply({
        id: EventId.make("event:projection-shell-interruptible:held-first"),
        type: "run.updated",
        threadId,
        runId,
        nodeId: rootNodeId,
        driver,
        occurredAt: later,
        payload: { ...run, status: "queued", queueHeld: true, startedAt: null, completedAt: null },
      });
      const onlyHeldProjection = yield* projectionStore.getThreadProjection(threadId);
      const onlyHeldSqlShell = (yield* projectionStore.getShellSnapshot()).threads.find(
        (row) => row.id === threadId,
      )!;
      for (const onlyHeldShell of [
        onlyHeldSqlShell,
        threadShellFromProjection(onlyHeldProjection),
      ]) {
        assert.isNull(onlyHeldShell.latestRunId);
        assert.equal(onlyHeldShell.status, "idle");
      }

      yield* projectionStore.apply({
        id: EventId.make("event:projection-shell-interruptible:wake"),
        type: "run.updated",
        threadId,
        runId,
        nodeId: rootNodeId,
        driver,
        occurredAt: later,
        payload: {
          ...run,
          status: "running",
          requestedAt: later,
          startedAt: later,
          workStartedAt: now,
        },
      });
      const wakeProjection = yield* projectionStore.getThreadProjection(threadId);
      const wakeSqlShell = (yield* projectionStore.getShellSnapshot()).threads.find(
        (row) => row.id === threadId,
      )!;
      for (const wakeShell of [wakeSqlShell, threadShellFromProjection(wakeProjection)]) {
        assert.equal(
          wakeShell.activityRunStartedAt && DateTime.toEpochMillis(wakeShell.activityRunStartedAt),
          DateTime.toEpochMillis(now),
        );
      }
    }),
  );

  it.effect("a pull request watch keeps a finished thread working until it ends", () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = ThreadId.make("thread:watched-pull-request");
      const runId = RunId.make("run:watched-pull-request");
      const at = DateTime.makeUnsafe("2026-10-05T12:00:00.000Z");
      const thread = threadFixture({
        createdBy: "user" as const,
        creationSource: "web" as const,
        id: threadId,
        projectId: ProjectId.make("project:watched-pull-request"),
        title: "Babysit the PR",
        providerInstanceId,
        modelSelection,
        runtimeMode: "full-access" as const,
        interactionMode: "default" as const,
        createdAt: at,
      });
      yield* store.apply({
        id: EventId.make("event:watched-pull-request:thread"),
        type: "thread.created",
        threadId,
        occurredAt: at,
        payload: thread,
      });
      yield* store.apply({
        id: EventId.make("event:watched-pull-request:run"),
        type: "run.created",
        threadId,
        runId,
        driver,
        providerInstanceId,
        occurredAt: at,
        payload: runFixture({
          id: runId,
          threadId,
          providerInstanceId,
          modelSelection,
          userMessageId: MessageId.make("message:watched-pull-request"),
          status: "completed",
          requestedAt: at,
          startedAt: at,
          completedAt: at,
        }),
      });
      const link = {
        host: "github.com",
        repository: "pingdotgg/t3code",
        number: 7,
        url: "https://github.com/pingdotgg/t3code/pull/7",
        source: "agent" as const,
        linkedAt: DateTime.formatIso(at),
        snapshot: null,
        stack: null,
      };
      const syncPullRequests = (id: string, pullRequests: ReadonlyArray<ThreadPullRequestLink>) =>
        store.apply({
          id: EventId.make(`event:watched-pull-request:${id}`),
          type: "thread.pull-request-synced",
          threadId,
          occurredAt: at,
          payload: { ...thread, pullRequests },
        });
      const isLive = Effect.gen(function* () {
        const shell = yield* store.getThreadShell(threadId);
        const listed = (yield* store.getShellSnapshot()).threads.find(
          (candidate) => candidate.id === threadId,
        );
        assert.deepEqual(listed?.pendingBackgroundTasks, shell?.pendingBackgroundTasks);
        yield* assertShellIndexCoversShells();
        return shell === null ? null : isLiveSubagentShell(shell);
      });

      yield* syncPullRequests("watched", [
        {
          ...link,
          watch: {
            startedAt: DateTime.formatIso(at),
            headSha: null,
            failedChecks: [],
            passed: false,
            passedChecks: [],
            remarksThrough: DateTime.formatIso(at),
            remarkIds: [],
            conflicting: false,
            wakes: 0,
          },
        },
      ]);
      assert.deepEqual((yield* store.getThreadShell(threadId))?.pendingBackgroundTasks, [
        {
          taskId: "pull-request-watch:github.com/pingdotgg/t3code#7",
          description: "Watching pull request #7",
          kind: "monitor",
          awaited: true,
        },
      ]);
      assert.isTrue(yield* isLive);

      yield* syncPullRequests("unwatched", [link]);
      assert.deepEqual((yield* store.getThreadShell(threadId))?.pendingBackgroundTasks, []);
      assert.isFalse(yield* isLive);
    }),
  );

  it.effect("dates a completion released by held background work at the release", () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = ThreadId.make("thread:held-completion");
      const runId = RunId.make("run:held-completion");
      const providerThreadId = ProviderThreadId.make("provider-thread:held-completion");
      const completedAt = DateTime.makeUnsafe("2026-09-28T12:00:00.000Z");
      const releasedAt = DateTime.makeUnsafe("2026-09-28T12:05:00.000Z");
      const providerThread = providerThreadFixture({
        id: providerThreadId,
        driver,
        providerInstanceId,
        appThreadId: threadId,
        status: "idle" as const,
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        pendingBackgroundTasks: [
          { taskId: "watch", kind: "monitor" as const, awaited: true as const },
        ],
        createdAt: completedAt,
      });
      yield* store.apply({
        id: EventId.make("event:held-completion:thread"),
        type: "thread.created",
        threadId,
        occurredAt: completedAt,
        payload: threadFixture({
          id: threadId,
          projectId: ProjectId.make("project:held-completion"),
          title: "Watch the build",
          providerInstanceId,
          modelSelection,
          createdAt: completedAt,
        }),
      });
      yield* store.apply({
        id: EventId.make("event:held-completion:run"),
        type: "run.created",
        threadId,
        runId,
        driver,
        providerInstanceId,
        occurredAt: completedAt,
        payload: runFixture({
          id: runId,
          threadId,
          providerInstanceId,
          modelSelection,
          providerThreadId,
          userMessageId: MessageId.make("message:held-completion"),
          status: "completed",
          requestedAt: completedAt,
          startedAt: completedAt,
          completedAt,
        }),
      });
      yield* store.apply({
        id: EventId.make("event:held-completion:monitor-running"),
        type: "provider-thread.updated",
        threadId,
        driver,
        providerInstanceId,
        occurredAt: completedAt,
        payload: providerThread,
      });
      yield* assertShellIndexCoversShells();
      const held = yield* store.getThreadShell(threadId);
      assert.isTrue(held !== null && isLiveSubagentShell(held));

      const markWait = (id: string, occurredAt: DateTime.Utc, marked: boolean) =>
        store.apply({
          id: EventId.make(id),
          type: "provider-thread.updated",
          threadId,
          occurredAt,
          payload: {
            ...providerThread,
            pendingBackgroundTasks: [
              {
                taskId: "watch",
                kind: "monitor",
                runId,
                awaited: true,
                ...(marked ? { needsUserAction: true as const } : {}),
                needsUserActionAt: "stale",
              },
            ],
          },
        });
      const markedAt = DateTime.add(completedAt, { minutes: 1 });
      const refreshedAt = DateTime.add(completedAt, { minutes: 2 });
      yield* markWait("event:held-completion:marked", markedAt, true);
      yield* markWait("event:held-completion:refresh", refreshedAt, true);
      const marked = (yield* store.getThreadShell(threadId))?.pendingBackgroundTasks;
      assert.deepEqual(marked, [
        {
          taskId: "watch",
          kind: "monitor",
          runId,
          awaited: true,
          needsUserAction: true,
          needsUserActionAt: DateTime.formatIso(markedAt),
        },
      ]);
      yield* assertShellIndexCoversShells();
      yield* markWait("event:held-completion:cleared", refreshedAt, false);
      assert.deepEqual((yield* store.getThreadShell(threadId))?.pendingBackgroundTasks, [
        { taskId: "watch", kind: "monitor", runId, awaited: true },
      ]);
      yield* markWait("event:held-completion:remarked", refreshedAt, true);
      assert.equal(
        (yield* store.getThreadShell(threadId))?.pendingBackgroundTasks?.[0]?.needsUserActionAt,
        DateTime.formatIso(refreshedAt),
      );

      yield* store.apply({
        id: EventId.make("event:held-completion:monitor-ended"),
        type: "provider-thread.updated",
        threadId,
        driver,
        providerInstanceId,
        occurredAt: releasedAt,
        payload: { ...providerThread, pendingBackgroundTasks: [], updatedAt: releasedAt },
      });
      yield* assertShellIndexCoversShells();
      const released = yield* store.getThreadShell(threadId);
      assert.isTrue(released !== null && !isLiveSubagentShell(released));
      assert.equal(released?.status, "completed");
      assert.deepEqual(released?.updatedAt, releasedAt);

      yield* store.apply({
        id: EventId.make("event:held-completion:monitor-restarted"),
        type: "provider-thread.updated",
        threadId,
        occurredAt: releasedAt,
        payload: { ...providerThread, updatedAt: releasedAt },
      });
      const newerRunId = RunId.make("run:held-completion:new-provider");
      yield* store.apply({
        id: EventId.make("event:held-completion:new-provider"),
        type: "run.created",
        threadId,
        runId: newerRunId,
        occurredAt: releasedAt,
        payload: {
          ...(yield* store.getThreadProjection(threadId)).runs[0]!,
          id: newerRunId,
          ordinal: 2,
          providerThreadId: ProviderThreadId.make("provider-thread:held-completion:new-provider"),
          requestedAt: releasedAt,
          startedAt: releasedAt,
          completedAt: releasedAt,
        },
      });
      const { statements, tracer } = traceSqlStatements();
      assert.deepEqual(
        (yield* store
          .getRuntimeRecoveryProjection(threadId)
          .pipe(Effect.withTracer(tracer))).runs.map((run) => run.id),
        [runId, newerRunId],
      );
      assert.lengthOf(statements, 2);
      // Live-item filters must hit the active partial indexes, not walk the thread's history.
      const sql = yield* SqlClient.SqlClient;
      for (const statement of statements.filter((query) => query.includes("turn_items"))) {
        const plan = (yield* sql.unsafe<{ readonly detail: string }>(
          `EXPLAIN QUERY PLAN ${statement}`,
        )).map((row) => row.detail);
        for (const detail of plan) {
          assert.notMatch(detail, /turn_items_(thread_ordinal|thread_run)_idx \(thread_id=\?\)$/);
        }
      }
    }),
  );

  it.effect(
    "caps operator actions oldest-first while keeping the independent primary approval",
    () =>
      Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const baseTime = DateTime.makeUnsafe("2026-11-28T02:00:00.000Z");
        const projectId = ProjectId.make("project:pending-align");

        const setupThread = (threadId: ThreadId, runId: RunId, title: string) =>
          Effect.gen(function* () {
            yield* store.apply({
              id: EventId.make(`event:pending-align:thread:${threadId}`),
              type: "thread.created",
              threadId,
              occurredAt: baseTime,
              payload: threadFixture({
                id: threadId,
                projectId,
                title,
                providerInstanceId,
                modelSelection,
                runtimeMode: "approval-required",
                createdAt: baseTime,
              }),
            });
            yield* store.apply({
              id: EventId.make(`event:pending-align:run:${runId}`),
              type: "run.created",
              threadId,
              runId,
              driver,
              providerInstanceId,
              occurredAt: baseTime,
              payload: runFixture({
                id: runId,
                threadId,
                providerInstanceId,
                modelSelection,
                userMessageId: MessageId.make(`msg:${runId}`),
                rootNodeId: NodeId.make(`node:${runId}`),
                status: "waiting",
                requestedAt: baseTime,
                startedAt: baseTime,
              }),
            });
          });

        // Case 1: 9 pending approvals -> oldest approval wins pendingRuntimeRequest and stays inside the 8-item window.
        const approvalsThreadId = ThreadId.make("thread:pending-align:9-approvals");
        const approvalsRunId = RunId.make("run:pending-align:9-approvals");
        yield* setupThread(approvalsThreadId, approvalsRunId, "Nine approvals");
        for (let i = 1; i <= 9; i += 1) {
          const ts = DateTime.add(baseTime, { seconds: i });
          yield* store.apply({
            id: EventId.make(`event:pending-align:appr:${i}`),
            type: "runtime-request.updated",
            threadId: approvalsThreadId,
            runId: approvalsRunId,
            occurredAt: ts,
            payload: {
              id: RuntimeRequestId.make(`req:appr:${i}`),
              nodeId: NodeId.make(`node:${approvalsRunId}`),
              providerTurnId: null,
              nativeRequestRef: null,
              kind: "command",
              status: "pending",
              responseCapability: {
                type: "live",
                providerSessionId: ProviderSessionId.make("ps:align"),
              },
              createdAt: ts,
              resolvedAt: null,
            },
          });
        }

        const secretTime = DateTime.add(baseTime, { seconds: 10 });
        yield* store.apply({
          id: EventId.make("event:pending-align:secret"),
          type: "turn-item.updated",
          threadId: approvalsThreadId,
          runId: approvalsRunId,
          occurredAt: secretTime,
          payload: turnItemFixture({
            id: TurnItemId.make("pending-align-secret"),
            threadId: approvalsThreadId,
            runId: approvalsRunId,
            nodeId: NodeId.make(`node:${approvalsRunId}`),
            ordinal: 1,
            status: "waiting",
            startedAt: secretTime,
            completedAt: null,
            updatedAt: secretTime,
            type: "secret_request",
            label: "TOKEN",
            reason: "Needed to continue",
            secretStatus: "pending",
          }),
        });
        const pending = yield* store.listPendingOperatorActions([approvalsThreadId]);
        assert.equal(pending.length, 10);
        assert.deepStrictEqual(
          pending.find((action) => action.kind === "secret"),
          {
            threadId: approvalsThreadId,
            kind: "secret",
            id: "pending-align-secret",
            createdAt: DateTime.formatIso(secretTime),
          },
        );

        // The primary approval is exposed separately from the eight oldest actions.
        const mixedThreadId = ThreadId.make("thread:pending-align:8q-1a");
        const mixedRunId = RunId.make("run:pending-align:8q-1a");
        yield* setupThread(mixedThreadId, mixedRunId, "Eight questions and one approval");
        for (let i = 1; i <= 8; i += 1) {
          const ts = DateTime.add(baseTime, { seconds: i });
          yield* store.apply({
            id: EventId.make(`event:pending-align:q:${i}`),
            type: "runtime-request.updated",
            threadId: mixedThreadId,
            runId: mixedRunId,
            occurredAt: ts,
            payload: {
              id: RuntimeRequestId.make(`req:q:${i}`),
              nodeId: NodeId.make(`node:${mixedRunId}`),
              providerTurnId: null,
              nativeRequestRef: null,
              kind: "user_input",
              status: "pending",
              responseCapability: {
                type: "live",
                providerSessionId: ProviderSessionId.make("ps:align"),
              },
              createdAt: ts,
              resolvedAt: null,
            },
          });
        }
        const newerApprovalTs = DateTime.add(baseTime, { seconds: 20 });
        yield* store.apply({
          id: EventId.make("event:pending-align:newer-appr"),
          type: "runtime-request.updated",
          threadId: mixedThreadId,
          runId: mixedRunId,
          occurredAt: newerApprovalTs,
          payload: {
            id: RuntimeRequestId.make("req:newer-appr"),
            nodeId: NodeId.make(`node:${mixedRunId}`),
            providerTurnId: null,
            nativeRequestRef: null,
            kind: "file-change",
            status: "pending",
            responseCapability: {
              type: "live",
              providerSessionId: ProviderSessionId.make("ps:align"),
            },
            createdAt: newerApprovalTs,
            resolvedAt: null,
          },
        });

        yield* assertShellIndexCoversShells();
        const snapshot = yield* store.getShellSnapshot();

        for (const shell of [
          snapshot.threads.find((t) => t.id === approvalsThreadId),
          yield* store.getThreadShell(approvalsThreadId),
          threadShellFromProjection(yield* store.getThreadProjection(approvalsThreadId)),
        ]) {
          assert.isDefined(shell);
          assert.equal(shell?.pendingRuntimeRequest?.id, "req:appr:1");
          assert.equal(shell?.pendingOperatorActionCount, 10);
          assert.equal(shell?.pendingOperatorActions?.length, 8);
          assert.equal(shell?.pendingOperatorActions?.[0]?.id, "req:appr:1");
          assert.equal(shell?.pendingOperatorActions?.at(-1)?.id, "req:appr:8");
          assert.isTrue(
            shell?.pendingOperatorActions?.some(
              (action) => action.id === shell.pendingRuntimeRequest?.id,
            ),
          );
        }

        for (const shell of [
          snapshot.threads.find((t) => t.id === mixedThreadId),
          yield* store.getThreadShell(mixedThreadId),
          threadShellFromProjection(yield* store.getThreadProjection(mixedThreadId)),
        ]) {
          assert.isDefined(shell);
          assert.equal(shell?.pendingRuntimeRequest?.id, "req:newer-appr");
          assert.equal(shell?.pendingRuntimeRequest?.kind, "file-change");
          assert.equal(shell?.pendingOperatorActionCount, 9);
          assert.equal(shell?.pendingOperatorActions?.length, 8);
          assert.deepEqual(
            shell?.pendingOperatorActions?.map(({ id }) => id),
            Array.from({ length: 8 }, (_, index) => `req:q:${index + 1}`),
          );
        }
      }),
  );
});

it.effect("preserves a completed worktree cleanup across stale full-thread metadata", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = yield* addRolledBackRecoveryCandidate("cleanup-fence");
    const snapshot = yield* store.getThreadProjection(threadId);
    const { thread } = snapshot;
    const pending: WorktreeCleanupState = {
      status: "pending",
      root: "/managed/child",
      deleteBranch: false,
      checkouts: [],
      branches: [],
    };
    const completed: WorktreeCleanupState = { ...pending, status: "completed", reconciled: true };
    const complete = {
      id: EventId.make("event:cleanup-fence:complete"),
      threadId,
      occurredAt: thread.updatedAt,
      type: "thread.worktree-cleanup.updated",
      payload: { worktreeCleanupState: completed },
    } as const;
    const stale = {
      id: EventId.make("event:cleanup-fence:stale"),
      threadId,
      occurredAt: thread.updatedAt,
      type: "thread.metadata-updated",
      payload: { ...thread, title: "Updated title", worktreeCleanupState: pending },
    } as const;
    const reduced = ProjectionStore.applyToProjection(
      ProjectionStore.applyToProjection(snapshot, complete),
      stale,
    );
    assert.deepEqual(reduced.thread.worktreeCleanupState, completed);
    yield* store.apply(complete);
    yield* store.apply(stale);
    assert.deepEqual((yield* store.getThread(threadId)).worktreeCleanupState, completed);
    assert.deepEqual((yield* store.getThreadShell(threadId))?.worktreeCleanupState, completed);
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "rejects corrupted current run payloads consistently in getThreadShell and filtered getShellSnapshot",
  () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:corrupt-current-run");
      const runId = RunId.make("run:corrupt-current-run");
      yield* store.apply({
        id: EventId.make("event:corrupt-current-run:thread"),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: threadFixture({
          id: threadId,
          projectId: ProjectId.make("project:corrupt"),
          title: "Corrupt current run",
          providerInstanceId,
          modelSelection,
          createdAt: now,
        }),
      });
      yield* store.apply({
        id: EventId.make("event:corrupt-current-run:run"),
        type: "run.created",
        threadId,
        runId,
        occurredAt: now,
        payload: runFixture({
          id: runId,
          threadId,
          providerInstanceId,
          modelSelection,
          userMessageId: MessageId.make("message:corrupt-current-run"),
          rootNodeId: NodeId.make("node:corrupt-current-run"),
          status: "completed" as const,
          requestedAt: now,
          startedAt: now,
          completedAt: now,
        }),
      });
      yield* sql`
        UPDATE orchestration_v2_projection_runs
        SET payload_json = '{not valid json'
        WHERE run_id = ${runId}
      `;
      const singleError = yield* Effect.flip(store.getThreadShell(threadId));
      const batchError = yield* Effect.flip(store.getShellSnapshot({ threadIds: [threadId] }));
      assert.equal(singleError._tag, "ProjectionStoreReadError");
      assert.equal(batchError._tag, "ProjectionStoreReadError");
    }).pipe(Effect.provide(layerTest)),
);
