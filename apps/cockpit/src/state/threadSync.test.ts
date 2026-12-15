import type {
  WireOrchestrationV2CommandExecutionTurnItem,
  WireOrchestrationV2ProjectedTurnItem,
  WireOrchestrationV2ThreadProjection,
} from "@hobotnica/contracts/cockpitWireTypes";
import { describe, expect, it } from "vite-plus/test";

import golden from "../../../../packages/contracts/src/__fixtures__/orchestrationV2.golden.json" with { type: "json" };
import {
  applyFetchedTurnItem,
  applyThreadStreamItem,
  createInitialActiveThreadState,
  hasPendingOperatorActions,
  mergeDeferredWorkPage,
  mergeOlderHistoryPage,
  selectActiveRun,
  selectActiveThreadState,
  selectContextWindowUsage,
  selectPendingOperatorActions,
  selectQueuedRuns,
  selectStickyTodoPlan,
  selectVisibleStickyTodoPlan,
} from "./threadSync.ts";
import { makeProjection } from "../testUtils/cockpitDataFixtures.ts";

const T0 = "2026-11-27T10:00:00.000Z";
const T1 = "2026-11-27T10:01:00.000Z";

function makeCmdItem(
  id: string,
  ordinal: number,
  overrides: Partial<WireOrchestrationV2CommandExecutionTurnItem> = {},
): WireOrchestrationV2CommandExecutionTurnItem {
  return {
    type: "command_execution",
    id,
    threadId: "thread-1",
    runId: "run-1",
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal,
    status: "completed",
    title: `Command ${id}`,
    startedAt: T0,
    completedAt: T0,
    updatedAt: T0,
    input: `echo ${id}`,
    output: `out-${id}`,
    exitCode: 0,
    ...overrides,
  };
}

function makeProjectedRow(
  item: WireOrchestrationV2CommandExecutionTurnItem,
  position = 0,
): WireOrchestrationV2ProjectedTurnItem {
  return {
    position,
    visibility: "local",
    sourceThreadId: item.threadId,
    sourceItemId: item.id,
    item,
  };
}

function makeBaseProjection(
  overrides: Partial<WireOrchestrationV2ThreadProjection> = {},
): WireOrchestrationV2ThreadProjection {
  return makeProjection(
    "thread-1",
    { ...overrides },
    {
      title: "Stage 2B",
      providerInstanceId: "codex",
      modelSelection: { instanceId: "codex", model: "gpt-6.1-sol" },
      branch: "hobotnica-v1",
      activeProviderThreadId: "p-thread-1",
    },
  );
}

const makeRun = (
  id: string,
  ordinal: number,
  status: WireOrchestrationV2ThreadProjection["runs"][number]["status"],
): WireOrchestrationV2ThreadProjection["runs"][number] => ({
  id,
  threadId: "thread-1",
  ordinal,
  providerInstanceId: "codex",
  modelSelection: { instanceId: "codex", model: "gpt-6.1-sol" },
  providerThreadId: "p-thread-1",
  userMessageId: `msg-${ordinal}`,
  rootNodeId: null,
  activeAttemptId: null,
  status,
  requestedAt: T0,
  startedAt: T0,
  completedAt: status === "running" ? null : T1,
  contextHandoffId: null,
});

describe("threadSync", () => {
  it("expands IDs before restoring local rows and omitted bodies, leaving inherited rows alone", () => {
    const compact = golden.threadStream.snapshotBoundedWithIdTable;
    const plain = golden.threadStream.snapshotBounded.projection;
    const threadId = plain.thread.id;
    const [user, answer] = compact.projection.visibleTurnItems;
    const hidden = makeCmdItem("hidden", 1_000_003, { threadId });
    const state = applyThreadStreamItem(
      selectActiveThreadState(createInitialActiveThreadState(), threadId),
      threadId,
      {
        ...compact,
        kind: "snapshot",
        turnItemsOmitLocalVisible: true,
        ids: [...compact.ids, "parent", "inherited", "hidden"],
        projection: {
          ...compact.projection,
          turnItems: [
            {
              ...hidden,
              id: compact.ids.length + 2,
              threadId: user!.item.threadId,
              runId: user!.item.runId,
            },
          ],
          visibleTurnItems: [
            {
              visibility: "inherited",
              sourceThreadId: compact.ids.length,
              sourceItemId: compact.ids.length + 1,
              item: {
                ...user!.item,
                id: compact.ids.length + 1,
                threadId: compact.ids.length,
                text: "parent text",
              },
            },
            { ...user, item: { ...user!.item, text: "", textOmitted: true } },
            answer,
          ],
        },
      },
    );
    expect(state.projection?.turnItems).toEqual([
      ...plain.visibleTurnItems.map((row) => row.item),
      hidden,
    ]);
    expect(state.projection?.visibleTurnItems[0]).toMatchObject({
      sourceThreadId: "parent",
      sourceItemId: "inherited",
      item: { text: "parent text" },
    });
    expect(state.projection?.messages).toEqual(plain.messages);
    expect(state.projection?.visibleTurnItems[1]?.item).toBe(state.projection?.turnItems[0]);
    expect(applyThreadStreamItem(state, threadId, { kind: "synchronized" })).toMatchObject({
      synchronized: true,
      lastSequence: compact.snapshotSequence,
      error: null,
    });
  });

  it("reports an invalid compact snapshot even after a synchronization marker", () => {
    const state = selectActiveThreadState(createInitialActiveThreadState(), "thread-1");
    const rejected = applyThreadStreamItem(state, "thread-1", {
      kind: "snapshot",
      snapshotSequence: 10,
      projection: { thread: { id: 1 } },
      ids: ["thread-1"],
    });
    expect(rejected).toEqual({
      ...state,
      error: "Protocol error: invalid thread ID table.",
    });
    expect(applyThreadStreamItem(rejected, "thread-1", { kind: "synchronized" })).toBe(rejected);
    const plain = makeBaseProjection();
    expect(
      applyThreadStreamItem(rejected, "thread-1", {
        kind: "snapshot",
        snapshotSequence: 11,
        projection: plain,
      }),
    ).toMatchObject({ lastSequence: 11, error: null, projection: plain });
  });

  it.each([
    { nextCursor: "still-older", hasMoreHistory: true },
    { nextCursor: null, hasMoreHistory: false },
  ])(
    "preserves the loaded prefix and pagination on an overlapping snapshot ($hasMoreHistory)",
    (page) => {
      const older = makeCmdItem("older", 1);
      const middle = makeCmdItem("middle", 10);
      const recent = makeCmdItem("recent", 20);
      const newest = makeCmdItem("newest", 30);
      const updatedRecent = { ...recent, output: "current snapshot body" };
      const snapshot = (
        items: ReadonlyArray<WireOrchestrationV2CommandExecutionTurnItem>,
        sequence: number,
      ) =>
        applyThreadStreamItem(state, "thread-1", {
          kind: "snapshot",
          snapshotSequence: sequence,
          historyCursor: "server-window",
          hasMoreHistory: true,
          latestLocalTurnOrdinal: items.at(-1)?.ordinal ?? null,
          projection: makeBaseProjection({
            turnItems: items,
            visibleTurnItems: items.map(makeProjectedRow),
          }),
        });
      let state = selectActiveThreadState(createInitialActiveThreadState(), "thread-1");
      state = snapshot([middle, recent], 50);
      state = mergeOlderHistoryPage(state, state.snapshotGeneration, {
        ...page,
        snapshotSequence: 50,
        items: [makeProjectedRow(older)],
      });

      const next = snapshot([updatedRecent, newest], 200);
      expect(next.projection?.visibleTurnItems).toEqual(
        [older, middle, updatedRecent, newest].map(makeProjectedRow),
      );
      expect(next.projection?.turnItems).toHaveLength(4);
      expect(next.historyCursor).toBe(page.nextCursor);
      expect(next.hasMoreHistory).toBe(page.hasMoreHistory);
      expect(next.snapshotGeneration).toBe(state.snapshotGeneration + 1);

      const truncated = snapshot([middle], 201);
      expect(truncated.projection?.visibleTurnItems).toEqual([middle].map(makeProjectedRow));
      expect(truncated.historyCursor).toBe("server-window");
      const rewind = snapshot([recent, newest], 49);
      expect(rewind.projection?.visibleTurnItems).toEqual([recent, newest].map(makeProjectedRow));
      expect(rewind.historyCursor).toBe("server-window");
      const disjoint = snapshot([newest], 202);
      expect(disjoint.projection?.visibleTurnItems).toEqual([newest].map(makeProjectedRow));
      expect(disjoint.historyCursor).toBe("server-window");
    },
  );

  it.each([
    { item: "running", before: "completed", after: "completed", preserve: false },
    { item: "pending", before: "completed", after: "completed", preserve: false },
    { item: "completed", before: "waiting", after: "waiting", preserve: false },
    { item: "completed", before: "completed", after: "failed", preserve: false },
    { item: "completed", before: "completed", after: "rolled_back", preserve: false },
    { item: "completed", before: "completed", after: "completed", preserve: true },
  ] as const)(
    "retains history only when the item and run are stable ($item, $before → $after)",
    ({ item, before, after, preserve }) => {
      const older = makeCmdItem("older", 1, { status: item });
      const recent = makeCmdItem("recent", 10);
      const state = selectActiveThreadState(createInitialActiveThreadState(), "thread-1");
      const snapshot = (
        current: typeof state,
        sequence: number,
        rows: ReadonlyArray<WireOrchestrationV2CommandExecutionTurnItem>,
        status: WireOrchestrationV2ThreadProjection["runs"][number]["status"],
      ) =>
        applyThreadStreamItem(current, "thread-1", {
          kind: "snapshot",
          snapshotSequence: sequence,
          historyCursor: `cursor-${sequence}`,
          hasMoreHistory: true,
          projection: makeBaseProjection({
            runs: [makeRun("run-1", 1, status)],
            turnItems: rows,
            visibleTurnItems: rows.map(makeProjectedRow),
          }),
        });
      const next = snapshot(snapshot(state, 10, [older, recent], before), 11, [recent], after);
      expect(next.projection?.visibleTurnItems.map((row) => row.sourceItemId)).toEqual(
        preserve ? ["older", "recent"] : ["recent"],
      );
      expect(next.historyCursor).toBe(preserve ? "cursor-10" : "cursor-11");
    },
  );

  it("guards against stale HTTP history and view=work pages via snapshotGeneration and deduplicates merges", () => {
    const anchor = makeCmdItem("item-anchor", 10, {
      deferredWork: { cursor: "work-cur-1", itemCount: 3, lastOrdinal: 12 },
    });
    const recent = makeCmdItem("item-recent", 20);

    let state = selectActiveThreadState(createInitialActiveThreadState(), "thread-1");
    state = applyThreadStreamItem(state, "thread-1", {
      kind: "snapshot",
      snapshotSequence: 50,
      historyCursor: "hist-cur-1",
      hasMoreHistory: true,
      latestLocalTurnOrdinal: 20,
      projection: makeBaseProjection({
        turnItems: [anchor, recent],
        visibleTurnItems: [makeProjectedRow(anchor, 0), makeProjectedRow(recent, 1)],
      }),
    });

    const gen1 = state.snapshotGeneration;
    expect(gen1).toBe(2);
    expect(state.lastSequence).toBe(50);

    // turn-item.updated replaces by ID in place without duplicating and preserves deferredWork.
    const updatedRecent = makeCmdItem("item-recent", 20, {
      output: "updated-output",
      updatedAt: T1,
    });
    state = applyThreadStreamItem(state, "thread-1", {
      kind: "event",
      sequence: 51,
      event: {
        id: "evt-51",
        threadId: "thread-1",
        occurredAt: T1,
        type: "turn-item.updated",
        payload: updatedRecent,
      },
    });
    expect(state.lastSequence).toBe(51);
    expect(state.projection?.visibleTurnItems).toHaveLength(2);
    expect(
      (state.projection!.visibleTurnItems[1]!.item as WireOrchestrationV2CommandExecutionTurnItem)
        .output,
    ).toBe("updated-output");

    // Sequence <= lastSequence is ignored.
    const ignored = applyThreadStreamItem(state, "thread-1", {
      kind: "event",
      sequence: 50,
      event: {
        id: "evt-old",
        threadId: "thread-1",
        occurredAt: T0,
        type: "turn-item.updated",
        payload: makeCmdItem("item-recent", 20, { output: "stale-output" }),
      },
    });
    expect(ignored).toBe(state);

    // mergeOlderHistoryPage prepends older rows without duplicating existing IDs.
    const olderItem = makeCmdItem("item-older", 5);
    state = mergeOlderHistoryPage(state, gen1, {
      snapshotSequence: 50,
      items: [makeProjectedRow(olderItem, 0), makeProjectedRow(anchor, 1)],
      nextCursor: null,
      hasMoreHistory: false,
    });
    expect(state.projection?.visibleTurnItems.map((row) => row.sourceItemId)).toEqual([
      "item-older",
      "item-anchor",
      "item-recent",
    ]);
    expect(state.hasMoreHistory).toBe(false);

    // mergeDeferredWorkPage splices expanded work rows in ordinal order and clears deferredWork when complete.
    const work1 = makeCmdItem("item-work-1", 11);
    const work2 = makeCmdItem("item-work-2", 12);
    state = mergeDeferredWorkPage(
      state,
      gen1,
      "item-anchor",
      {
        snapshotSequence: 50,
        items: [
          makeProjectedRow(anchor, 0),
          makeProjectedRow(work1, 1),
          makeProjectedRow(work2, 2),
        ],
        nextCursor: null,
        hasMoreHistory: false,
      },
      "work-cur-1",
    );
    expect(state.projection?.visibleTurnItems.map((row) => row.sourceItemId)).toEqual([
      "item-older",
      "item-anchor",
      "item-work-1",
      "item-work-2",
      "item-recent",
    ]);
    expect(state.projection?.visibleTurnItems[1]?.item.deferredWork).toBeUndefined();
    expect(state.expandedDeferredWorkAnchors["item-anchor"]).toBe(true);

    // Replacement snapshot increments snapshotGeneration so any stale older/deferred page is ignored.
    const freshAnchor = makeCmdItem("item-fresh-anchor", 30, {
      deferredWork: { cursor: "work-cur-2", itemCount: 5, lastOrdinal: 34 },
    });
    state = applyThreadStreamItem(state, "thread-1", {
      kind: "snapshot",
      snapshotSequence: 80,
      historyCursor: "hist-cur-2",
      hasMoreHistory: true,
      latestLocalTurnOrdinal: 30,
      projection: makeBaseProjection({
        turnItems: [freshAnchor],
        visibleTurnItems: [makeProjectedRow(freshAnchor, 0)],
      }),
    });
    expect(state.snapshotGeneration).toBe(gen1 + 1);

    const afterStaleOlder = mergeOlderHistoryPage(state, gen1, {
      snapshotSequence: 50,
      items: [makeProjectedRow(makeCmdItem("stale-old", 1), 0)],
      nextCursor: null,
      hasMoreHistory: false,
    });
    expect(afterStaleOlder).toBe(state);

    const afterStaleDeferred = mergeDeferredWorkPage(state, gen1, "item-fresh-anchor", {
      snapshotSequence: 50,
      items: [makeProjectedRow(makeCmdItem("stale-work", 31), 0)],
      nextCursor: null,
      hasMoreHistory: false,
    });
    expect(afterStaleDeferred).toBe(state);

    // applyFetchedTurnItem updates matching item in-place and preserves deferredWork.
    const fetched = makeCmdItem("item-fresh-anchor", 30, { output: "full-untruncated-output" });
    const afterFetch = applyFetchedTurnItem(state, state.snapshotGeneration, fetched);
    expect(
      (
        afterFetch.projection!.visibleTurnItems[0]!
          .item as WireOrchestrationV2CommandExecutionTurnItem
      ).output,
    ).toBe("full-untruncated-output");
    expect(afterFetch.projection?.visibleTurnItems[0]?.item.deferredWork?.cursor).toBe(
      "work-cur-2",
    );
  });

  it("selects active run, queued runs, sticky todo plan, pending operator actions, and context window usage", () => {
    const projection = makeBaseProjection({
      runs: [
        {
          id: "run-1",
          threadId: "thread-1",
          ordinal: 1,
          providerInstanceId: "codex",
          modelSelection: { instanceId: "codex", model: "gpt-6.1-sol" },
          providerThreadId: "p-thread-1",
          userMessageId: "msg-1",
          rootNodeId: null,
          activeAttemptId: null,
          status: "running",
          requestedAt: T0,
          startedAt: T0,
          completedAt: null,
          contextHandoffId: null,
        },
        {
          id: "run-q2",
          threadId: "thread-1",
          ordinal: 3,
          providerInstanceId: "codex",
          modelSelection: { instanceId: "codex", model: "gpt-6.1-sol" },
          providerThreadId: null,
          userMessageId: "msg-3",
          rootNodeId: null,
          activeAttemptId: null,
          status: "queued",
          queuePosition: 2,
          requestedAt: T1,
          startedAt: null,
          completedAt: null,
          contextHandoffId: null,
        },
        {
          id: "run-q1",
          threadId: "thread-1",
          ordinal: 2,
          providerInstanceId: "codex",
          modelSelection: { instanceId: "codex", model: "gpt-6.1-sol" },
          providerThreadId: null,
          userMessageId: "msg-2",
          rootNodeId: null,
          activeAttemptId: null,
          status: "queued",
          queuePosition: 1,
          requestedAt: T1,
          startedAt: null,
          completedAt: null,
          contextHandoffId: null,
        },
      ],
      plans: [
        {
          id: "plan-todo-1",
          threadId: "thread-1",
          runId: "run-1",
          nodeId: "node-1",
          status: "active",
          kind: "todo_list",
          steps: [
            { id: "s1", text: "Build RPC client", status: "completed" },
            { id: "s2", text: "Write unit tests", status: "running" },
            { id: "s3", text: "Verify bundle", status: "pending" },
          ],
        },
      ],
      runtimeRequests: [
        {
          id: "req-approval-1",
          nodeId: "node-2",
          providerTurnId: null,
          nativeRequestRef: null,
          kind: "command",
          status: "pending",
          responseCapability: { type: "live", providerSessionId: "sess-1" },
          createdAt: T0,
          resolvedAt: null,
        },
        {
          id: "req-question-1",
          nodeId: "node-3",
          providerTurnId: null,
          nativeRequestRef: null,
          kind: "user_input",
          status: "pending",
          responseCapability: { type: "live", providerSessionId: "sess-1" },
          createdAt: T0,
          resolvedAt: null,
        },
      ],
      turnItems: [
        {
          type: "approval_request",
          id: "item-app-1",
          threadId: "thread-1",
          runId: "run-1",
          nodeId: "node-2",
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "waiting",
          title: "Run rm -rf build",
          startedAt: T0,
          completedAt: null,
          updatedAt: T0,
          requestId: "req-approval-1",
          requestKind: "command",
        },
        {
          type: "user_input_request",
          id: "item-q-1",
          threadId: "thread-1",
          runId: "run-1",
          nodeId: "node-3",
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 2,
          status: "waiting",
          title: "Pick target",
          startedAt: T0,
          completedAt: null,
          updatedAt: T0,
          requestId: "req-question-1",
          questions: [],
        },
        {
          type: "secret_request",
          id: "item-secret-1",
          threadId: "thread-1",
          runId: "run-1",
          nodeId: "node-4",
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 3,
          status: "waiting",
          title: "API Key",
          startedAt: T0,
          completedAt: null,
          updatedAt: T0,
          label: "GITHUB_TOKEN",
          reason: "Publish release",
          secretStatus: "pending",
        },
      ],
      providerThreads: [
        {
          id: "p-thread-1",
          driver: "codex",
          providerInstanceId: "codex",
          providerSessionId: "sess-1",
          appThreadId: "thread-1",
          ownerNodeId: null,
          nativeThreadRef: null,
          nativeConversationHeadRef: null,
          status: "active",
          firstRunOrdinal: 1,
          lastRunOrdinal: 1,
          handoffIds: [],
          forkedFrom: null,
          contextUsage: {
            usedTokens: 50_000,
            maxTokens: 200_000,
            inputTokens: 40_000,
            outputTokens: 10_000,
          },
          createdAt: T0,
          updatedAt: T0,
        },
      ],
    });

    expect(selectActiveRun(projection)?.id).toBe("run-1");
    expect(selectQueuedRuns(projection).map((run) => run.id)).toEqual(["run-q1", "run-q2"]);

    const todo = selectStickyTodoPlan(projection);
    expect(todo).toMatchObject({
      planId: "plan-todo-1",
      runId: "run-1",
      completed: 1,
      running: 1,
      failed: 0,
      skipped: 0,
      total: 3,
      currentStep: "Write unit tests",
      overallState: "running",
      isFromActiveRun: true,
      isFromEarlierTurn: false,
      summaryLabel: "1 / 3 · Write unit tests",
    });
    expect(todo?.activeSteps.map((s) => s.id)).toEqual(["s2"]);
    expect(todo?.nextPendingStep?.id).toBe("s3");

    const pendingActions = selectPendingOperatorActions(projection);
    expect(pendingActions.map((action) => action.kind)).toEqual(["approval", "question", "secret"]);
    expect(hasPendingOperatorActions(projection)).toBe(true);
    const secretOnly = { ...projection, runtimeRequests: [] };
    expect(hasPendingOperatorActions(secretOnly)).toBe(true);
    const secret = secretOnly.turnItems.find((item) => item.type === "secret_request")!;
    const answered = applyThreadStreamItem(
      { ...createInitialActiveThreadState(), threadId: "thread-1", projection: secretOnly },
      "thread-1",
      {
        kind: "event",
        sequence: 1,
        event: {
          type: "turn-item.updated",
          id: "secret-answered",
          threadId: "thread-1",
          occurredAt: T1,
          payload: { ...secret, secretStatus: "saved", status: "completed" },
        },
      },
    );
    expect(hasPendingOperatorActions(answered.projection)).toBe(false);
    expect(
      hasPendingOperatorActions({
        ...projection,
        thread: {
          ...projection.thread,
          lineage: { ...projection.thread.lineage, relationshipToParent: "subagent" },
        },
        runtimeRequests: projection.runtimeRequests.filter(({ kind }) => kind === "user_input"),
        turnItems: [],
      }),
    ).toBe(false);

    const usage = selectContextWindowUsage(projection);
    expect(usage).toEqual({
      usedTokens: 50_000,
      maxTokens: 200_000,
      percent: 25,
      inputTokens: 40_000,
      outputTokens: 10_000,
    });

    const providerThread = projection.providerThreads[0]!;
    const turn = (ordinal: number, extra: object) =>
      ({
        id: `turn-${ordinal}`,
        status: "completed",
        nodeId: "node-1",
        providerThreadId: providerThread.id,
        ordinal,
        runAttemptId: null,
        nativeTurnRef: null,
        startedAt: "2026-11-28T10:00:00.000Z",
        completedAt: "2026-11-28T10:00:42.500Z",
        ...extra,
      }) as (typeof projection.providerTurns)[number];
    const metered = {
      ...projection,
      providerThreads: [
        {
          ...providerThread,
          contextUsage: {
            ...providerThread.contextUsage!,
            cost: { amount: 1.25, currency: "USD" },
          },
        },
      ],
      providerTurns: [
        turn(1, { tokenUsage: { updatedAt: T0, usedTokens: 10, reasoningOutputTokens: 99 } }),
        turn(2, {
          tokenUsage: {
            updatedAt: T0,
            usedTokens: 50_000,
            promptCacheExpiresAt: "2026-11-28T10:05:42.500Z",
          },
          turnTokenUsage: {
            usageStatus: "complete",
            usageScope: "main_agent",
            hasSubagents: false,
            inputTokens: 40_000,
            outputTokens: 10_000,
            reasoningTokens: 1_200,
            cacheCreationTokens: 3_400,
          },
        }),
      ],
    };
    expect(selectContextWindowUsage(metered)).toEqual({
      usedTokens: 50_000,
      maxTokens: 200_000,
      percent: 25,
      inputTokens: 40_000,
      outputTokens: 10_000,
      promptCacheExpiresAt: "2026-11-28T10:05:42.500Z",
      cost: 1.25,
      lastTurnDurationMs: 42_500,
      reasoningTokens: 1_200,
      cacheWriteTokens: 3_400,
    });
  });

  it("merges expanded deferred work in true ordinal order across intervening visible items", () => {
    const item1 = makeCmdItem("item-1", 1);
    const item3 = makeCmdItem("item-3", 3);
    const item5 = makeCmdItem("item-5", 5, {
      deferredWork: { cursor: "work-cur-ord", itemCount: 2, lastOrdinal: 4 },
    });

    let state = selectActiveThreadState(createInitialActiveThreadState(), "thread-1");
    state = applyThreadStreamItem(state, "thread-1", {
      kind: "snapshot",
      snapshotSequence: 10,
      projection: makeBaseProjection({
        turnItems: [item1, item3, item5],
        visibleTurnItems: [
          makeProjectedRow(item1, 0),
          makeProjectedRow(item3, 1),
          makeProjectedRow(item5, 2),
        ],
      }),
    });

    const item2 = makeCmdItem("item-2", 2);
    const item4 = makeCmdItem("item-4", 4);
    state = mergeDeferredWorkPage(
      state,
      state.snapshotGeneration,
      "item-5",
      {
        snapshotSequence: 10,
        items: [makeProjectedRow(item2, 0), makeProjectedRow(item4, 1)],
        nextCursor: null,
        hasMoreHistory: false,
      },
      "work-cur-ord",
    );

    expect(state.projection?.visibleTurnItems.map((row) => row.item.ordinal)).toEqual([
      1, 2, 3, 4, 5,
    ]);
    expect(state.projection?.visibleTurnItems.map((row) => row.position)).toEqual([0, 1, 2, 3, 4]);
  });

  it("discards stale applyFetchedTurnItem responses when a live stream update already advanced the item within the same generation", () => {
    const initial = makeCmdItem("item-cmd-1", 1, {
      status: "running",
      output: "",
      outputOmitted: true,
      updatedAt: T0,
    });
    let state = selectActiveThreadState(createInitialActiveThreadState(), "thread-1");
    state = applyThreadStreamItem(state, "thread-1", {
      kind: "snapshot",
      snapshotSequence: 10,
      projection: makeBaseProjection({
        turnItems: [initial],
        visibleTurnItems: [makeProjectedRow(initial, 0)],
      }),
    });

    const gen = state.snapshotGeneration;
    const preFetchUpdatedAt = initial.updatedAt;

    // Live stream event updates the item to T1 while getTurnItem is in flight.
    const liveNewer = makeCmdItem("item-cmd-1", 1, {
      status: "completed",
      output: "final-live-output",
      updatedAt: T1,
    });
    state = applyThreadStreamItem(state, "thread-1", {
      kind: "event",
      sequence: 11,
      event: {
        id: "evt-11",
        threadId: "thread-1",
        occurredAt: T1,
        type: "turn-item.updated",
        payload: liveNewer,
      },
    });

    // Late getTurnItem response from T0 arrives for the same generation -> must be discarded!
    const staleFetched = makeCmdItem("item-cmd-1", 1, {
      status: "running",
      output: "stale-partial-output",
      updatedAt: T0,
    });
    const afterStale = applyFetchedTurnItem(state, gen, staleFetched, {
      updatedAt: preFetchUpdatedAt,
    });
    expect(afterStale).toBe(state);
    expect(
      (
        afterStale.projection!.visibleTurnItems[0]!
          .item as WireOrchestrationV2CommandExecutionTurnItem
      ).output,
    ).toBe("final-live-output");
  });

  it("handles W1 skipped/failed plan steps, parallel activeSteps, stale completed plan suppression, and incomplete earlier-turn plans", () => {
    // 1. Parallel running steps + skipped + failed counts.
    const parallelProj = makeBaseProjection({
      runs: [makeRun("run-1", 1, "running")],
      plans: [
        {
          id: "plan-parallel",
          threadId: "thread-1",
          runId: "run-1",
          nodeId: "node-1",
          status: "active",
          kind: "todo_list",
          steps: [
            { id: "s1", text: "Completed step", status: "completed" },
            { id: "s2", text: "Skipped step", status: "skipped" },
            { id: "s3", text: "Parallel A", status: "running" },
            { id: "s4", text: "Parallel B", status: "running" },
            { id: "s5", text: "Failed step", status: "failed" },
            { id: "s6", text: "Queued step", status: "pending" },
          ],
        },
      ],
    });

    const parallelPlan = selectStickyTodoPlan(parallelProj);
    expect(parallelPlan).toMatchObject({
      planId: "plan-parallel",
      runId: "run-1",
      completed: 1,
      running: 2,
      failed: 1,
      skipped: 1,
      total: 6,
      currentStep: "Parallel A",
      overallState: "failed",
      isFromActiveRun: true,
      isFromEarlierTurn: false,
    });
    expect(parallelPlan?.activeSteps.map((s) => s.id)).toEqual(["s3", "s4"]);
    expect(parallelPlan?.nextPendingStep?.id).toBe("s6");

    // 2. Idle plan with only pending steps exposes nextPendingStep separately and keeps currentStep === null.
    const idlePendingProj = makeBaseProjection({
      runs: [makeRun("run-1", 1, "running")],
      plans: [
        {
          id: "plan-idle",
          threadId: "thread-1",
          runId: "run-1",
          nodeId: "node-1",
          status: "active",
          kind: "todo_list",
          steps: [
            { id: "p1", text: "Step 1", status: "pending" },
            { id: "p2", text: "Step 2", status: "pending" },
          ],
        },
      ],
    });
    const idlePending = selectStickyTodoPlan(idlePendingProj);
    expect(idlePending?.currentStep).toBeNull();
    expect(idlePending?.nextPendingStep?.text).toBe("Step 1");
    expect(idlePending?.overallState).toBe("pending");
    expect(idlePending?.summaryLabel).toBe("0 / 2");

    // 3. Stale 100%-finished plan (completed + skipped === total, failed === 0) from an older run is suppressed once a newer run exists.
    const staleCompletedProj = makeBaseProjection({
      runs: [makeRun("run-1", 1, "completed"), makeRun("run-2", 2, "completed")],
      plans: [
        {
          id: "plan-old-done",
          threadId: "thread-1",
          runId: "run-1",
          nodeId: "node-1",
          status: "completed",
          kind: "todo_list",
          steps: [
            { id: "d1", text: "Done 1", status: "completed" },
            { id: "d2", text: "Skipped 2", status: "skipped" },
          ],
        },
      ],
    });
    expect(selectStickyTodoPlan(staleCompletedProj)).toBeNull();

    // Same completed plan on the latest run (no newer run) remains visible as completed.
    const latestCompletedProj = makeBaseProjection({
      runs: [makeRun("run-1", 1, "completed")],
      plans: staleCompletedProj.plans,
    });
    expect(selectStickyTodoPlan(latestCompletedProj)).toMatchObject({
      planId: "plan-old-done",
      completed: 1,
      skipped: 1,
      total: 2,
      overallState: "completed",
      isFromActiveRun: false,
      isFromEarlierTurn: false,
      summaryLabel: "1 / 2 (1 skipped)",
    });

    // 4. Incomplete plan from an older run stays visible with isFromEarlierTurn: true and overallState: "paused".
    const incompleteOlderProj = makeBaseProjection({
      runs: [makeRun("run-1", 1, "interrupted"), makeRun("run-2", 2, "running")],
      plans: [
        {
          id: "plan-old-partial",
          threadId: "thread-1",
          runId: "run-1",
          nodeId: "node-1",
          status: "active",
          kind: "todo_list",
          steps: [
            { id: "i1", text: "Done 1", status: "completed" },
            { id: "i2", text: "Unfinished 2", status: "pending" },
          ],
        },
      ],
    });
    expect(selectStickyTodoPlan(incompleteOlderProj)).toMatchObject({
      planId: "plan-old-partial",
      runId: "run-1",
      completed: 1,
      running: 0,
      failed: 0,
      skipped: 0,
      total: 2,
      currentStep: null,
      overallState: "paused",
      isFromActiveRun: false,
      isFromEarlierTurn: true,
    });
    expect(selectStickyTodoPlan(incompleteOlderProj)?.nextPendingStep?.id).toBe("i2");
  });

  it("hides a dismissed completed or earlier-turn plan but never a dismissed plan from the active run", () => {
    const completedPlan = {
      id: "plan-done",
      threadId: "thread-1",
      runId: "run-1",
      nodeId: "node-1",
      status: "completed",
      kind: "todo_list",
      steps: [{ id: "c1", text: "Done", status: "completed" }],
    } as const;
    const completedProj = makeBaseProjection({
      runs: [makeRun("run-1", 1, "completed")],
      plans: [completedPlan],
    });
    expect(selectVisibleStickyTodoPlan(null, null)).toBeNull();
    expect(selectVisibleStickyTodoPlan(completedProj, null)?.planId).toBe("plan-done");
    expect(selectVisibleStickyTodoPlan(completedProj, "other-plan")?.planId).toBe("plan-done");
    expect(selectVisibleStickyTodoPlan(completedProj, "plan-done")).toBeNull();

    const activeProj = makeBaseProjection({
      runs: [makeRun("run-1", 1, "running")],
      plans: [
        {
          ...completedPlan,
          status: "active",
          steps: [{ id: "a1", text: "Working", status: "running" }],
        },
      ],
    });
    expect(selectVisibleStickyTodoPlan(activeProj, "plan-done")?.planId).toBe("plan-done");
  });
});
