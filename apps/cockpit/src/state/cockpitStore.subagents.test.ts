import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { FakeWebSocket } from "../testUtils/FakeWebSocket.ts";
import {
  T0,
  makeThreadShell,
  makeCommandProjection,
  makeCmd,
  socketRpcClient,
  makeStoreHarness,
  makeConnectedStore as connectedStore,
} from "../testUtils/cockpitStoreHarness.ts";
import {
  makeMemoryStorage,
  makeSubagentSummary,
  makeTelemetryEntry,
} from "../testUtils/cockpitDataFixtures.ts";
import { createTestCockpitStore as createCockpitStore } from "../testUtils/cockpitStoreHarness.ts";
import { readPersistedDrafts } from "./localPersistence.ts";
import {
  ChildForceStopConfirmationRequiredError,
  confirmChildForceStop,
} from "./store/subagentsSlice.ts";

describe("cockpitStore subagents, fleet telemetry, and inspected child streams", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("caps cached subagents without evicting the active thread or either side of the inspector", async () => {
    const socket = new FakeWebSocket();
    const store = createCockpitStore({
      storage: makeMemoryStorage(),
      bootstrapLocalAuth: async () => ({ authenticated: true, mode: "local" }),
      createRpcClient: socketRpcClient(() => socket),
    });
    await store.getState().initialize();
    socket.open();
    store.getState().selectThread("active");
    store.getState().inspectSubagent({
      key: "child",
      owningThreadId: "owner",
      subagentId: "sub",
      childThreadId: "inspected",
      origin: "app_owned",
    });
    const requests = [
      "owner",
      "inspected",
      ...Array.from({ length: 64 }, (_, i) => `thread-${i}`),
    ].map((id) => store.getState().loadThreadSubagents(id));

    const cache = store.getState().threadSubagentsByThreadId;
    expect(Object.keys(cache)).toHaveLength(64);
    expect(cache).toHaveProperty("active");
    expect(cache).toHaveProperty("owner");
    expect(cache).toHaveProperty("inspected");
    expect(cache).not.toHaveProperty("thread-0");

    const shellRequest = socket.findRequests("orchestration.subscribeShell")[0]!;
    socket.receiveJson({
      _tag: "Chunk",
      requestId: shellRequest.id,
      values: [{ kind: "thread.removed", threadId: "thread-63", location: "active", sequence: 1 }],
    });
    for (const { id } of socket.findRequests("orchestration.getThreadSubagents")) {
      socket.receiveJson({
        _tag: "Exit",
        requestId: id,
        exit: { _tag: "Success", value: { entries: [], nextCursor: null } },
      });
    }
    await Promise.all(requests);
    expect(store.getState().threadSubagentsByThreadId).not.toHaveProperty("thread-0");
    expect(store.getState().threadSubagentsByThreadId).not.toHaveProperty("thread-63");
    expect(store.getState().threadSubagentsByThreadId.active?.loaded).toBe(true);
    expect(store.getState().threadSubagentsByThreadId.owner?.loaded).toBe(true);
    expect(store.getState().threadSubagentsByThreadId.inspected?.loaded).toBe(true);
    store.getState().reset();
  });

  it("keeps Fleet history and in-flight pagination when an open thread leaves the shell", async () => {
    const storage = makeMemoryStorage();
    const socket = new FakeWebSocket();
    const store = createCockpitStore({
      storage,
      bootstrapLocalAuth: async () => ({ authenticated: true, mode: "local" }),
      createRpcClient: socketRpcClient(() => socket),
    });
    await store.getState().initialize();
    socket.open();
    store.getState().selectThread("active");
    store.getState().inspectSubagent({
      key: "child",
      owningThreadId: "owner",
      subagentId: "sub",
      childThreadId: "inspected",
      origin: "app_owned",
    });
    const firstPages = ["owner", "inspected"].map((id) => store.getState().loadThreadSubagents(id));
    const respond = (id: string, nextCursor: string) => {
      socket.receiveJson({
        _tag: "Exit",
        requestId: id,
        exit: { _tag: "Success", value: { entries: [], nextCursor } },
      });
    };
    for (const { id } of socket.findRequests("orchestration.getThreadSubagents")) {
      respond(id, "page-2");
    }
    await Promise.all(firstPages);

    const threadIds = ["active", "owner", "inspected"];
    const nextPages = threadIds.map((id) => store.getState().loadThreadSubagents(id));
    const before = store.getState().threadSubagentsByThreadId;
    const shellRequest = socket.findRequests("orchestration.subscribeShell")[0]!;
    socket.receiveJson({
      _tag: "Chunk",
      requestId: shellRequest.id,
      values: threadIds.map((threadId, index) => ({
        kind: "thread.removed",
        threadId,
        location: "active",
        sequence: index + 1,
      })),
    });
    expect(store.getState().threadSubagentsByThreadId).toBe(before);
    const pageRequests = socket.findRequests("orchestration.getThreadSubagents").slice(3);
    expect(pageRequests.map(({ payload }) => payload.cursor)).toEqual([
      "page-2",
      "page-2",
      "page-2",
    ]);
    for (const { id } of pageRequests) respond(id, "page-3");
    await Promise.all(nextPages);
    for (const threadId of threadIds) {
      expect(store.getState().threadSubagentsByThreadId[threadId]?.nextCursor).toBe("page-3");
    }

    const activeThreadRequest = socket.findRequests("orchestration.subscribeThread")[0]!;
    const projection = makeCommandProjection("active");
    socket.receiveJson({
      _tag: "Chunk",
      requestId: activeThreadRequest.id,
      values: [
        { kind: "snapshot", snapshotSequence: 4, projection },
        {
          kind: "event",
          sequence: 5,
          event: {
            type: "thread.deleted",
            id: "delete-active",
            threadId: "active",
            occurredAt: T0,
            payload: { ...projection.thread, deletedAt: T0 },
          },
        },
      ],
    });
    expect(store.getState().threadSubagentsByThreadId).not.toHaveProperty("active");

    store.getState().setFreshContext("owner", Symbol());
    const otherFreshContext = Symbol();
    store.getState().setFreshContext("other", otherFreshContext);
    const deleteOwner = store.getState().dispatchCommand({
      type: "thread.delete",
      commandId: "delete-owner",
      threadId: "owner",
    });
    socket.receiveJson({
      _tag: "Exit",
      requestId: socket.findRequests("orchestration.dispatchCommand")[0]!.id,
      exit: { _tag: "Success", value: { sequence: 6 } },
    });
    await deleteOwner;
    expect(store.getState().freshContextByThreadId.get("owner")).toBeUndefined();
    expect(store.getState().freshContextByThreadId.get("other")).toBe(otherFreshContext);
    store.getState().updateThreadDraft("other", () => ({ text: "draft", attachments: [] }));
    store.getState().flushUnsavedWork();
    expect(readPersistedDrafts(storage).other).toMatchObject({ text: "draft" });
    expect(readPersistedDrafts(storage).other).not.toHaveProperty("freshContext");
    expect(store.getState().threadSubagentsByThreadId).not.toHaveProperty("owner");

    socket.receiveJson({
      _tag: "Chunk",
      requestId: shellRequest.id,
      values: [
        {
          kind: "thread.updated",
          thread: makeThreadShell("inspected", { deletedAt: T0 }),
          location: "active",
          sequence: 4,
        },
      ],
    });
    expect(store.getState().threadSubagentsByThreadId).not.toHaveProperty("inspected");
    store.getState().reset();
  });

  it("wires Stage 3 fleet subagents, max-1 inspected child stream + reconnect resume, native work, ClaudeVille focus commands, PR refresh ticks, stopSubagentWave, and auxiliary RPCs", async () => {
    let viewportWidth = 1250;

    const fetchThreadHistory = vi.fn(
      async (threadId: string, params: { readonly view?: string }) => {
        if (params.view === "work") {
          return {
            snapshotSequence: 9,
            items: [
              {
                position: 0,
                visibility: "local" as const,
                sourceThreadId: threadId,
                sourceItemId: "child-work-2",
                item: makeCmd("child-work-2", 6, { threadId }),
              },
            ],
            nextCursor: null,
            hasMoreHistory: false,
          };
        }
        return {
          snapshotSequence: 9,
          items: [
            {
              position: 0,
              visibility: "local" as const,
              sourceThreadId: threadId,
              sourceItemId: "child-older-1",
              item: makeCmd("child-older-1", 1, { threadId }),
            },
          ],
          nextCursor: null,
          hasMoreHistory: false,
        };
      },
    );

    const { createStore, initialize, sockets } = makeStoreHarness({
      fetchThreadHistory,
      getViewportWidth: () => viewportWidth,
    });
    const store = createStore();

    const ws1 = await initialize(store);

    // Core Stage 3 streams are opened automatically on connect.
    const uiCmdReq1 = ws1.findRequests("cockpit.subscribeUiCommands")[0]!;
    expect(typeof uiCmdReq1.payload.windowId).toBe("string");
    const prRefreshReq1 = ws1.findRequests("pullRequests.subscribeLinkedThreadRefreshes")[0]!;
    const telemetryReq1 = ws1.findRequests("orchestration.subscribeSubagentTelemetry")[0]!;

    // PR refresh stream increments prRefreshGeneration.
    ws1.receiveJson({
      _tag: "Chunk",
      requestId: prRefreshReq1.id,
      values: [1, 2],
    });
    expect(store.getState().prRefreshGeneration).toBe(2);

    // Selecting thread-1 auto-loads orchestration.getThreadSubagents and auto-opens Fleet.
    store.getState().selectThread("thread-1");
    const subagentsReq1 = ws1.findRequests("orchestration.getThreadSubagents")[0]!;
    expect(subagentsReq1.payload).toEqual({ threadId: "thread-1", limit: 100 });
    ws1.receiveJson({
      _tag: "Exit",
      requestId: subagentsReq1.id,
      exit: {
        _tag: "Success",
        value: {
          entries: [
            {
              key: "child-a",
              subagentId: "sub-a",
              threadId: "thread-1",
              runId: "run-1",
              origin: "app_owned",
              driver: "codex",
              providerInstanceId: "codex",
              childThreadId: "child-a",
              waveId: "run-1:wave-0",
              role: "reviewer",
              title: "Codex A",
              model: "gpt-6.1-sol",
              status: "running",
              phase: "thinking",
              promptPreview: "Review A",
              resultPreview: null,
              activeToolName: null,
              currentActivityLabel: null,
              latestSnippet: null,
              pendingActionCount: 0,
              startedAtMs: 1_000,
              updatedAtMs: 2_000,
              completedAtMs: null,
            },
          ],
          nextCursor: "cur-2",
        },
      },
    });
    await Promise.resolve();
    expect(store.getState().threadSubagentsByThreadId["thread-1"]?.entries).toHaveLength(1);
    expect(store.getState().fleetOpenByThreadId["thread-1"]).toBe(true);

    // Explicit user close (`false`) is sticky: subsequent telemetry upsert must NOT reopen Fleet!
    store.getState().setFleetRailOpen("thread-1", false);
    expect(store.getState().fleetOpenByThreadId["thread-1"]).toBe(false);
    ws1.receiveJson({
      _tag: "Chunk",
      requestId: telemetryReq1.id,
      values: [
        {
          type: "upsert",
          serverTimeMs: 3_000,
          entries: [
            {
              key: "child-a",
              subagentId: "sub-a",
              owningThreadId: "thread-1",
              parentThreadId: "thread-1",
              childThreadId: "child-a",
              origin: "app_owned",
              waveId: "run-1:wave-0",
              role: "reviewer",
              title: "Codex A",
              providerDriver: "codex",
              providerInstanceId: "codex",
              model: "gpt-6.1-sol",
              nativeSessionId: null,
              cwd: "/repo",
              projectName: "Repo",
              phase: "tool_running",
              activeToolName: "bash",
              currentActivityLabel: "Running test",
              latestSnippet: "ok",
              workingSet: [],
              planProgress: null,
              tokenUsage: null,
              pendingActions: [],
              startedAtMs: 1_000,
              updatedAtMs: 3_000,
              completedAtMs: null,
            },
            {
              key: "thread-2:sub-b",
              subagentId: "sub-b",
              owningThreadId: "thread-2",
              parentThreadId: "thread-2",
              childThreadId: null,
              origin: "provider_native",
              waveId: "run-9:wave-0",
              role: "explorer",
              title: "Claude Native",
              providerDriver: "claudeAgent",
              providerInstanceId: "claudeAgent",
              model: "claude-opus-5-5",
              nativeSessionId: "conv-native-b",
              cwd: "/repo",
              projectName: "Repo",
              phase: "thinking",
              activeToolName: null,
              currentActivityLabel: null,
              latestSnippet: null,
              workingSet: [],
              planProgress: null,
              tokenUsage: null,
              pendingActions: [],
              startedAtMs: 1_500,
              updatedAtMs: 3_000,
              completedAtMs: null,
            },
          ],
        },
      ],
    });
    expect(store.getState().fleetOpenByThreadId["thread-1"]).toBe(false);
    // Thread-2 was unset, so telemetry auto-opened it.
    expect(store.getState().fleetOpenByThreadId["thread-2"]).toBe(true);

    // Inspecting app_owned child-a subscribes to child-a, and switching to child-b interrupts child-a first (max 1 live stream).
    store.getState().inspectSubagent({
      key: "child-a",
      owningThreadId: "thread-1",
      subagentId: "sub-a",
      childThreadId: "child-a",
      origin: "app_owned",
    });
    const childAReq = ws1
      .findRequests("orchestration.subscribeThread")
      .find((req) => req.payload.threadId === "child-a")!;
    expect(childAReq).toBeDefined();

    const childAnchor = makeCmd("child-anchor", 5, {
      threadId: "child-a",
      deferredWork: { cursor: "child-work-cur", itemCount: 1, lastOrdinal: 6 },
    });
    ws1.receiveJson({
      _tag: "Chunk",
      requestId: childAReq.id,
      values: [
        {
          kind: "snapshot",
          snapshotSequence: 9,
          historyCursor: "child-hist-cur",
          hasMoreHistory: true,
          latestLocalTurnOrdinal: 5,
          projection: makeCommandProjection("child-a", [childAnchor]),
        },
      ],
    });

    await store.getState().loadInspectedChildOlderHistory();
    await store.getState().expandInspectedChildDeferredWork("child-work-cur");
    expect(
      store
        .getState()
        .inspectedChild.activeThread.projection?.visibleTurnItems.map((row) => row.sourceItemId),
    ).toEqual(["child-older-1", "child-anchor", "child-work-2"]);

    // Switching inspected child to child-c sends Interrupt for child-a before opening child-c.
    store.getState().inspectSubagent({
      key: "child-c",
      owningThreadId: "thread-1",
      subagentId: "sub-c",
      childThreadId: "child-c",
      origin: "app_owned",
    });
    expect(ws1.sentFrames.some((f) => f._tag === "Interrupt" && f.requestId === childAReq.id)).toBe(
      true,
    );
    const childCReq = ws1
      .findRequests("orchestration.subscribeThread")
      .find((req) => req.payload.threadId === "child-c")!;
    ws1.receiveJson({
      _tag: "Chunk",
      requestId: childCReq.id,
      values: [
        {
          kind: "snapshot",
          snapshotSequence: 14,
          projection: makeCommandProjection("child-c"),
        },
      ],
    });

    // Reconnect resumes inspected child with afterSequence = 14!
    ws1.dropConnection();
    await Promise.resolve();
    await Promise.resolve();
    vi.advanceTimersByTime(250);
    const ws2 = sockets[1]!;
    ws2.open();
    const resumedChildC = ws2
      .findRequests("orchestration.subscribeThread")
      .find((req) => req.payload.threadId === "child-c")!;
    expect(resumedChildC.payload.afterSequence).toBe(14);

    // ClaudeVille focus UI command switches root thread, opens Fleet, closes Compare, inspects native child, and enters halfTileMode="inspect" when <= 980px!
    store.getState().openCompareWithKeys("thread-1", ["child-a"]);
    expect(store.getState().compareOpen).toBe(true);
    viewportWidth = 900;
    const uiCmdReq2 = ws2.findRequests("cockpit.subscribeUiCommands")[0]!;
    ws2.receiveJson({
      _tag: "Chunk",
      requestId: uiCmdReq2.id,
      values: [
        {
          type: "focus",
          threadId: "thread-2",
          subagentId: "sub-b",
          childThreadId: null,
          issuedAtMs: 5_000,
        },
      ],
    });
    expect(store.getState().activeThreadId).toBe("thread-2");
    expect(store.getState().compareOpen).toBe(false);
    expect(store.getState().fleetOpenByThreadId["thread-2"]).toBe(true);
    expect(store.getState().halfTileMode).toBe("inspect");
    expect(store.getState().inspectedChild.target).toEqual({
      key: "sub-b",
      owningThreadId: "thread-2",
      subagentId: "sub-b",
      childThreadId: null,
      origin: "provider_native",
    });

    // Native child inspection calls orchestration.getNativeChildWork (no subscribeThread for native child).
    const nativeReq = ws2.findRequests("orchestration.getNativeChildWork")[0]!;
    expect(nativeReq.payload).toEqual({ threadId: "thread-2" });
    ws2.receiveJson({
      _tag: "Exit",
      requestId: nativeReq.id,
      exit: {
        _tag: "Success",
        value: {
          children: [
            {
              conversationId: "conv-native-b",
              role: "explorer",
              prompt: "Inspect files",
              steps: [
                {
                  index: 0,
                  type: "tool",
                  status: "completed",
                  text: "Read auth.ts",
                  toolCalls: [],
                },
              ],
              truncated: false,
            },
          ],
        },
      },
    });
    await Promise.resolve();
    expect(store.getState().inspectedChild.nativeWork?.conversationId).toBe("conv-native-b");

    // stopSubagentWave handles mixed successes and failures cleanly.
    const stopPromise = store.getState().stopSubagentWave("thread-2", ["sub-b", "sub-missing"]);
    const stopReqs = ws2.findRequests("orchestration.dispatchCommand");
    expect(stopReqs).toHaveLength(1);
    expect(stopReqs[0]!.payload).toMatchObject({
      type: "subagent.stop",
      threadId: "thread-2",
      runId: "run-9",
      subagentId: "sub-b",
    });
    ws2.receiveJson({
      _tag: "Exit",
      requestId: stopReqs[0]!.id,
      exit: { _tag: "Success", value: { sequence: 30 } },
    });
    const stopResult = await stopPromise;
    expect(stopResult.stopped).toEqual(["sub-b"]);
    expect(stopResult.failed).toHaveLength(1);
    expect(stopResult.failed[0]!.subagentId).toBe("sub-missing");

    // Auxiliary Stage 3 RPC actions dispatch exact tags and normalize null/undefined safely.
    const focusPromise = store.getState().focusInClaudeVille({ threadId: "thread-2" });
    const focusReq = ws2.findRequests("claudeville.focus")[0]!;
    ws2.receiveJson({
      _tag: "Exit",
      requestId: focusReq.id,
      exit: { _tag: "Success", value: { ok: true, status: "focused" } },
    });
    await expect(focusPromise).resolves.toEqual({ ok: true, status: "focused" });

    const searchPromise = store.getState().searchThreads({ query: "council" });
    const searchReq = ws2.findRequests("orchestration.searchThreads")[0]!;
    ws2.receiveJson({
      _tag: "Exit",
      requestId: searchReq.id,
      exit: { _tag: "Success", value: { matches: [] } },
    });
    await expect(searchPromise).resolves.toEqual({ matches: [] });

    const prRef = { projectId: "proj-1", repository: "org/repo", number: 7 };
    const summaryPromise = store.getState().getPullRequestSummary(prRef);
    const summaryReq = ws2.findRequests("pullRequests.summary")[0]!;
    ws2.receiveJson({
      _tag: "Exit",
      requestId: summaryReq.id,
      exit: {
        _tag: "Success",
        value: {
          provider: "github",
          projectId: "proj-1",
          repository: "org/repo",
          number: 7,
          title: "Stage 3 Fleet",
          url: "https://github.com/org/repo/pull/7",
          state: "open",
          headBranch: "feat/fleet",
          baseBranch: "main",
          updatedAt: T0,
        },
      },
    });
    await expect(summaryPromise).resolves.toMatchObject({ number: 7, state: "open" });

    const checksPromise = store.getState().getPullRequestChecks(prRef);
    const checksReq = ws2.findRequests("pullRequests.checks")[0]!;
    ws2.receiveJson({
      _tag: "Exit",
      requestId: checksReq.id,
      exit: { _tag: "Success", value: null },
    });
    await expect(checksPromise).resolves.toBeNull();

    const emptyChecksPromise = store.getState().getPullRequestChecks(prRef);
    ws2.receiveJson({
      _tag: "Exit",
      requestId: ws2.findRequests("pullRequests.checks").at(-1)!.id,
      exit: { _tag: "Success", value: { state: "open", checks: [] } },
    });
    await expect(emptyChecksPromise).resolves.toEqual({ state: "open", checks: [] });

    const missingChecksPromise = store.getState().getPullRequestChecks(prRef);
    ws2.receiveJson({
      _tag: "Exit",
      requestId: ws2.findRequests("pullRequests.checks").at(-1)!.id,
      exit: { _tag: "Success" },
    });
    await expect(missingChecksPromise).rejects.toMatchObject({ kind: "protocol" });

    const failedChecksPromise = store.getState().getPullRequestChecks(prRef);
    ws2.receiveJson({
      _tag: "Exit",
      requestId: ws2.findRequests("pullRequests.checks").at(-1)!.id,
      exit: {
        _tag: "Failure",
        cause: [{ _tag: "Fail", error: { message: "Checks unavailable" } }],
      },
    });
    await expect(failedChecksPromise).rejects.toThrow("Checks unavailable");

    const actionPromise = store.getState().runPullRequestAction({ ...prRef, action: "merge" });
    const actionReq = ws2.findRequests("pullRequests.runAction")[0]!;
    ws2.receiveJson({
      _tag: "Exit",
      requestId: actionReq.id,
      exit: { _tag: "Success", value: null },
    });
    await expect(actionPromise).resolves.toBeNull();

    // Telemetry and uiCommands streams backoff-resubscribe when ended while connected.
    const telemetryReq2 = ws2.findRequests("orchestration.subscribeSubagentTelemetry")[0]!;
    ws2.receiveJson({
      _tag: "Exit",
      requestId: telemetryReq2.id,
      exit: { _tag: "Success", value: null },
    });
    ws2.receiveJson({
      _tag: "Exit",
      requestId: uiCmdReq2.id,
      exit: { _tag: "Success", value: null },
    });
    vi.advanceTimersByTime(500);
    expect(ws2.findRequests("orchestration.subscribeSubagentTelemetry")).toHaveLength(2);
    expect(ws2.findRequests("cockpit.subscribeUiCommands")).toHaveLength(2);

    // Switching root thread clears inspectedChild, compareOpen, and highlightedWaveId.
    store.getState().highlightWave("run-9:wave-0");
    store.getState().selectThread("thread-1");
    expect(store.getState().inspectedChild.target).toBeNull();
    expect(store.getState().highlightedWaveId).toBeNull();
    expect(store.getState().halfTileMode).toBe("orchestrate");

    // UI toggle helpers work deterministically: openCompareWithKeys writes ephemeral compareSeatKeysByThreadId without mutating pins.
    expect(store.getState().pinnedCompareKeysByThreadId["thread-1"]).toBeUndefined();
    store.getState().togglePinForCompare("thread-1", "child-a");
    store.getState().togglePinForCompare("thread-1", "child-c");
    expect(store.getState().pinnedCompareKeysByThreadId["thread-1"]).toEqual([
      "child-a",
      "child-c",
    ]);
    store.getState().togglePinForCompare("thread-1", "child-a");
    expect(store.getState().pinnedCompareKeysByThreadId["thread-1"]).toEqual(["child-c"]);
    store.getState().requestFocusNeedsYou();
    expect(store.getState().focusNeedsYouNonce).toBe(1);
    store.getState().setHalfTileMode("inspect");
    expect(store.getState().halfTileMode).toBe("inspect");
    store.getState().setNavOverlayOpen(true);
    store.getState().setCommandPaletteOpen(true);
    expect(store.getState().navOverlayOpen).toBe(true);
    expect(store.getState().commandPaletteOpen).toBe(true);

    store.getState().reset();
  });

  it("runs independent parent + bound-child stop paths in stopSubagent with forceStopThread fallback and never falls back to unrelated parent runId", async () => {
    const { createStore, initialize } = makeStoreHarness();
    const store = createStore();

    const ws = await initialize(store);

    // Populate shell with parent thread having an UNRELATED activeRunId plus two bound child threads:
    // - child-with-run has activeRunId="child-run-1"
    // - child-no-cached-run has activeRunId=null (forces forceStopThread)
    const shellReq = ws.findRequests("orchestration.subscribeShell")[0]!;
    ws.receiveJson({
      _tag: "Chunk",
      requestId: shellReq.id,
      values: [
        {
          kind: "snapshot",
          snapshot: {
            schemaVersion: 2,
            snapshotSequence: 1,
            projects: [],
            threads: [
              makeThreadShell("thread-parent", { activeRunId: "unrelated-parent-run" }),
              makeThreadShell("child-with-run", { activeRunId: "child-run-1" }),
              makeThreadShell("child-no-cached-run", { activeRunId: null }),
            ],
            archivedThreads: [],
          },
        },
      ],
    });

    // 1. Even if subagent.stop fails on parent, bound child run.interrupt still runs and succeeds!
    const p1 = store.getState().stopSubagent("thread-parent", {
      subagentId: "sub-1",
      childThreadId: "child-with-run",
      runId: "run-1",
    });
    const cmds1 = ws.findRequests("orchestration.dispatchCommand");
    const subStop1 = cmds1.find((r) => r.payload.type === "subagent.stop")!;
    const childInt1 = cmds1.find((r) => r.payload.type === "run.interrupt")!;
    expect(subStop1.payload).toMatchObject({
      type: "subagent.stop",
      threadId: "thread-parent",
      runId: "run-1",
      subagentId: "sub-1",
    });
    expect(childInt1.payload).toMatchObject({
      type: "run.interrupt",
      threadId: "child-with-run",
      runId: "child-run-1",
    });
    ws.receiveJson({
      _tag: "Exit",
      requestId: subStop1.id,
      exit: {
        _tag: "Failure",
        cause: [{ _tag: "Fail", error: { message: "Not stoppable via parent" } }],
      },
    });
    ws.receiveJson({
      _tag: "Exit",
      requestId: childInt1.id,
      exit: { _tag: "Success", value: { sequence: 2 } },
    });
    await expect(p1).resolves.toBeUndefined();

    // 2. If child run.interrupt fails, falls back to forceStopThread; if forceStopThread succeeds, resolves.
    const p2 = store.getState().stopSubagent("thread-parent", {
      subagentId: "sub-1",
      childThreadId: "child-with-run",
      runId: "run-1",
    });
    const cmds2 = ws.findRequests("orchestration.dispatchCommand").slice(2);
    const subStop2 = cmds2.find((r) => r.payload.type === "subagent.stop")!;
    const childInt2 = cmds2.find((r) => r.payload.type === "run.interrupt")!;
    ws.receiveJson({
      _tag: "Exit",
      requestId: subStop2.id,
      exit: { _tag: "Success", value: { sequence: 3 } },
    });
    ws.receiveJson({
      _tag: "Exit",
      requestId: childInt2.id,
      exit: {
        _tag: "Failure",
        cause: [{ _tag: "Fail", error: { message: "Interrupt rejected" } }],
      },
    });
    await Promise.resolve();
    await Promise.resolve();
    const forceStopFallback = ws.findRequests("orchestration.forceStopThread")[0]!;
    // Naming the run keeps a rejected interrupt of this run from stopping its successor.
    expect(forceStopFallback.payload).toEqual({
      threadId: "child-with-run",
      runId: "child-run-1",
    });
    ws.receiveJson({
      _tag: "Exit",
      requestId: forceStopFallback.id,
      exit: { _tag: "Success", value: { outcome: "killed", sharedWithThreadIds: [] } },
    });
    await expect(p2).resolves.toBeUndefined();

    // 3a. When child has no cached activeRunId, stopSubagent refreshes the child thread once
    // and dispatches targeted run.interrupt when the refresh resolves an active run.
    let resolveJson!: () => void;
    const jsonDone = new Promise<void>((resolve) => {
      resolveJson = resolve;
    });
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => {
        resolveJson();
        return {
          snapshotSequence: 2,
          projection: {
            ...makeCommandProjection("child-no-cached-run"),
            runs: [
              {
                id: "child-refreshed-run",
                threadId: "child-no-cached-run",
                status: "running",
                createdAt: T0,
                updatedAt: T0,
                completedAt: null,
                error: null,
              },
            ],
          },
          historyCursor: null,
          hasMoreHistory: false,
          latestLocalTurnOrdinal: null,
        };
      },
    } as unknown as Response);
    try {
      const p3a = store.getState().stopSubagent("thread-parent", {
        subagentId: "sub-2",
        childThreadId: "child-no-cached-run",
        runId: "run-2",
      });
      await jsonDone;
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(String(fetchSpy.mock.calls[0]?.[0])).toContain(
        "/api/orchestration/threads/child-no-cached-run/bounded",
      );
      const cmds3a = ws.findRequests("orchestration.dispatchCommand").slice(-2);
      const subStop3a = cmds3a.find((r) => r.payload.type === "subagent.stop")!;
      const childInt3a = cmds3a.find((r) => r.payload.type === "run.interrupt")!;
      expect(childInt3a.payload).toMatchObject({
        type: "run.interrupt",
        threadId: "child-no-cached-run",
        runId: "child-refreshed-run",
      });
      ws.receiveJson({
        _tag: "Exit",
        requestId: subStop3a.id,
        exit: { _tag: "Success", value: { sequence: 4 } },
      });
      ws.receiveJson({
        _tag: "Exit",
        requestId: childInt3a.id,
        exit: { _tag: "Success", value: { sequence: 5 } },
      });
      await expect(p3a).resolves.toBeUndefined();

      // 3b. When childActiveRunId is STILL unknown after that single refresh, stopSubagent MUST NOT
      // dispatch parent subagent.stop or thread-wide forceStopThread before explicit confirmation.
      fetchSpy.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          snapshotSequence: 3,
          projection: makeCommandProjection("child-no-cached-run"),
          historyCursor: null,
          hasMoreHistory: false,
          latestLocalTurnOrdinal: null,
        }),
      } as unknown as Response);
      const cmdCountBefore = ws.findRequests("orchestration.dispatchCommand").length;
      const forceStopCountBefore = ws.findRequests("orchestration.forceStopThread").length;
      const p3b = store.getState().stopSubagent("thread-parent", {
        subagentId: "sub-2",
        childThreadId: "child-no-cached-run",
        runId: "run-2",
      });
      await expect(p3b).rejects.toBeInstanceOf(ChildForceStopConfirmationRequiredError);
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      expect(ws.findRequests("orchestration.dispatchCommand")).toHaveLength(cmdCountBefore);
      expect(ws.findRequests("orchestration.forceStopThread")).toHaveLength(forceStopCountBefore);

      // Explicit confirmation dispatches BOTH parent subagent.stop and child forceStopThread.
      const pConfirm = confirmChildForceStop(store.getState(), "thread-parent", {
        subagentId: "sub-2",
        childThreadId: "child-no-cached-run",
        runId: "run-2",
      });
      const confirmSubStop = ws.findRequests("orchestration.dispatchCommand").at(-1)!;
      const confirmForceStop = ws.findRequests("orchestration.forceStopThread").at(-1)!;
      expect(confirmSubStop.payload).toMatchObject({
        type: "subagent.stop",
        threadId: "thread-parent",
        runId: "run-2",
        subagentId: "sub-2",
      });
      expect(confirmForceStop.payload).toEqual({
        threadId: "child-no-cached-run",
      });
      ws.receiveJson({
        _tag: "Exit",
        requestId: confirmSubStop.id,
        exit: { _tag: "Success", value: { sequence: 6 } },
      });
      ws.receiveJson({
        _tag: "Exit",
        requestId: confirmForceStop.id,
        exit: { _tag: "Success", value: { outcome: "killed", sharedWithThreadIds: [] } },
      });
      await expect(pConfirm).resolves.toBeUndefined();
    } finally {
      fetchSpy.mockRestore();
    }

    // 4. Child-less subagent with unknown runId MUST fail instead of borrowing parent's unrelated activeRunId.
    const beforeCmdCount = ws.findRequests("orchestration.dispatchCommand").length;
    await expect(
      store.getState().stopSubagent("thread-parent", { subagentId: "sub-orphan-native" }),
    ).rejects.toThrow("Missing runId");
    expect(ws.findRequests("orchestration.dispatchCommand")).toHaveLength(beforeCmdCount);

    const threadId = "thread-parent";
    const childThreadId = "child-with-run";
    const followup = { key: childThreadId, childThreadId, subagentId: "follow-up" };
    for (const [phase, lateRun] of [
      ["paused", false],
      ["working", false],
      ["working", true],
    ] as const) {
      store.setState({
        threadSubagentsByThreadId: {
          [threadId]: {
            entries: [
              makeSubagentSummary({
                ...followup,
                subagentId: "earlier",
                threadId,
                runId: "old-parent-run",
                lifecycle: { phase: "settled", outcome: "cancelled", atMs: 10 },
              }),
              makeSubagentSummary({
                ...followup,
                threadId,
                runId: "follow-up-parent-run",
                lifecycle: { phase, atMs: phase === "paused" ? 1 : 3 },
              }),
            ],
            nextCursor: null,
            loading: false,
            loaded: true,
          },
        },
        subagentTelemetryByKey: {
          [childThreadId]: makeTelemetryEntry({
            ...followup,
            owningThreadId: threadId,
            phase: lateRun ? "interrupted" : "starting",
            ...(lateRun ? {} : { workState: "paused" }),
            lifecycle: lateRun ? { phase: "working", atMs: 3 } : { phase: "paused", atMs: 1 },
            updatedAtMs: 1_000,
          }),
        },
      });
      const stop = store.getState().stopSubagent(threadId, followup);
      const [parent, child] = ws.findRequests("orchestration.dispatchCommand").slice(-2);
      expect(parent?.payload).toMatchObject({
        type: "subagent.stop",
        subagentId: "follow-up",
        runId: "follow-up-parent-run",
      });
      expect(child?.payload).toMatchObject({ type: "run.interrupt", threadId: childThreadId });
      ws.receiveJson({
        _tag: "Exit",
        requestId: parent?.id,
        exit: {
          _tag: "Failure",
          cause: [{ _tag: "Fail", error: { message: "Parent Stop rejected" } }],
        },
      });
      ws.receiveJson({
        _tag: "Exit",
        requestId: child?.id,
        exit: { _tag: "Success", value: { sequence: 5 } },
      });
      if (phase === "paused") await expect(stop).rejects.toThrow("Parent Stop rejected");
      else await expect(stop).resolves.toBeUndefined();
    }

    store.getState().reset();
  });

  it("stops a paused delegated task with a fresh idle child (activeRunId: null) cleanly without requiring force-stop confirmation", async () => {
    const { createStore, initialize } = makeStoreHarness();
    const store = createStore();
    const ws = await initialize(store);

    const shellReq = ws.findRequests("orchestration.subscribeShell")[0]!;
    ws.receiveJson({
      _tag: "Chunk",
      requestId: shellReq.id,
      values: [
        {
          kind: "snapshot",
          snapshot: {
            schemaVersion: 2,
            snapshotSequence: 1,
            projects: [],
            threads: [
              makeThreadShell("thread-parent", { activeRunId: "parent-run-1" }),
              makeThreadShell("child-paused-idle", { activeRunId: null }),
            ],
            archivedThreads: [],
          },
        },
      ],
    });

    store.setState({
      threadSubagentsByThreadId: {
        "thread-parent": {
          entries: [
            makeSubagentSummary({
              key: "child-paused-idle",
              subagentId: "sub-paused-idle",
              threadId: "thread-parent",
              childThreadId: "child-paused-idle",
              runId: "parent-run-1",
              lifecycle: { phase: "paused", atMs: 100 },
            }),
          ],
          nextCursor: null,
          loading: false,
          loaded: true,
        },
      },
      subagentTelemetryByKey: {
        "child-paused-idle": makeTelemetryEntry({
          key: "child-paused-idle",
          subagentId: "sub-paused-idle",
          owningThreadId: "thread-parent",
          childThreadId: "child-paused-idle",
          phase: "starting",
          workState: "paused",
          lifecycle: { phase: "paused", atMs: 100 },
          updatedAtMs: 1_000,
        }),
      },
    });

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        snapshotSequence: 2,
        projection: makeCommandProjection("child-paused-idle"),
        historyCursor: null,
        hasMoreHistory: false,
        latestLocalTurnOrdinal: null,
      }),
    } as unknown as Response);

    try {
      const stopPromise = store
        .getState()
        .stopSubagent("thread-parent", { subagentId: "sub-paused-idle" });
      const subStop = ws.findRequests("orchestration.dispatchCommand").at(-1)!;
      expect(subStop.payload).toMatchObject({
        type: "subagent.stop",
        threadId: "thread-parent",
        runId: "parent-run-1",
        subagentId: "sub-paused-idle",
      });
      ws.receiveJson({
        _tag: "Exit",
        requestId: subStop.id,
        exit: { _tag: "Success", value: { sequence: 2 } },
      });
      await expect(stopPromise).resolves.toBeUndefined();
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(ws.findRequests("orchestration.forceStopThread")).toHaveLength(0);
    } finally {
      fetchSpy.mockRestore();
      store.getState().reset();
    }
  });

  it("keeps inspectedChild snapshotGeneration monotonic across close/reopen and bails cleanly on stale older-history and deferred-work responses/errors", async () => {
    let resolveStaleHistory!: (value: unknown) => void;
    let rejectStaleDeferred!: (reason: Error) => void;

    const fetchThreadHistory = vi.fn(
      (threadId: string, params: { readonly view?: string }) =>
        new Promise<never>((resolve, reject) => {
          if (threadId === "child-a" && params.view === "work") {
            rejectStaleDeferred = reject;
          } else if (threadId === "child-a") {
            resolveStaleHistory = resolve as (value: unknown) => void;
          }
        }),
    );

    const { createStore, initialize } = makeStoreHarness({
      fetchThreadHistory,
    });
    const store = createStore();

    const ws = await initialize(store);

    // Open child-a and deliver snapshot with older history + deferred work anchor.
    store.getState().inspectSubagent({
      key: "child-a",
      owningThreadId: "thread-1",
      subagentId: "sub-a",
      childThreadId: "child-a",
      origin: "app_owned",
    });
    const childAReq = ws
      .findRequests("orchestration.subscribeThread")
      .find((r) => r.payload.threadId === "child-a")!;
    ws.receiveJson({
      _tag: "Chunk",
      requestId: childAReq.id,
      values: [
        {
          kind: "snapshot",
          snapshotSequence: 5,
          historyCursor: "cur-a",
          hasMoreHistory: true,
          projection: makeCommandProjection("child-a", [
            makeCmd("anchor-a", 10, {
              threadId: "child-a",
              deferredWork: { cursor: "work-a", itemCount: 1, lastOrdinal: 11 },
            }),
          ]),
        },
      ],
    });
    const genA = store.getState().inspectedChild.activeThread.snapshotGeneration;
    expect(genA).toBeGreaterThan(0);

    // Start in-flight HTTP history + deferred work requests on child-a.
    const staleOlderPromise = store.getState().loadInspectedChildOlderHistory();
    const staleWorkPromise = store.getState().expandInspectedChildDeferredWork("work-a");

    // Close inspector and open child-b -> generation MUST be strictly monotonic (never reset to 0 or collide with genA).
    store.getState().inspectSubagent(null);
    const genClosed = store.getState().inspectedChild.activeThread.snapshotGeneration;
    expect(genClosed).toBeGreaterThan(genA);

    store.getState().inspectSubagent({
      key: "child-b",
      owningThreadId: "thread-1",
      subagentId: "sub-b",
      childThreadId: "child-b",
      origin: "app_owned",
    });
    const childBReq = ws
      .findRequests("orchestration.subscribeThread")
      .find((r) => r.payload.threadId === "child-b")!;
    ws.receiveJson({
      _tag: "Chunk",
      requestId: childBReq.id,
      values: [
        {
          kind: "snapshot",
          snapshotSequence: 3,
          projection: makeCommandProjection("child-b", [
            makeCmd("item-b-1", 1, { threadId: "child-b" }),
          ]),
        },
      ],
    });
    const genB = store.getState().inspectedChild.activeThread.snapshotGeneration;
    expect(genB).toBeGreaterThan(genClosed);

    // Resolve child-a's stale history and reject child-a's stale deferred work.
    resolveStaleHistory({
      snapshotSequence: 5,
      items: [
        {
          position: 0,
          visibility: "local",
          sourceThreadId: "child-a",
          sourceItemId: "stale-item-from-a",
          item: makeCmd("stale-item-from-a", 1, { threadId: "child-a" }),
        },
      ],
      nextCursor: null,
      hasMoreHistory: false,
    });
    rejectStaleDeferred(new Error("Stale deferred work HTTP 500"));

    await expect(staleOlderPromise).resolves.toBeUndefined();
    await expect(staleWorkPromise).resolves.toBeUndefined();

    // child-b must have zero items or errors leaked from child-a.
    expect(
      store
        .getState()
        .inspectedChild.activeThread.projection?.visibleTurnItems.map((row) => row.sourceItemId),
    ).toEqual(["item-b-1"]);
    expect(store.getState().inspectedChild.activeThread.error).toBeNull();
    expect(store.getState().lastError).toBeNull();

    store.getState().reset();
  });

  it("streams provider_native children that have a childThreadId live and never falls back to children[0] in getNativeChildWork", async () => {
    const { createStore, initialize, sockets } = makeStoreHarness();
    const store = createStore();

    const ws1 = await initialize(store);

    // 1. provider_native child WITH childThreadId (e.g. Claude/Codex native child) streams via subscribeThread!
    store.getState().inspectSubagent({
      key: "child-native-live",
      owningThreadId: "thread-1",
      subagentId: "sub-native-live",
      childThreadId: "child-native-live",
      origin: "provider_native",
    });
    const liveSubReq = ws1
      .findRequests("orchestration.subscribeThread")
      .find((r) => r.payload.threadId === "child-native-live")!;
    expect(liveSubReq).toBeDefined();
    expect(ws1.findRequests("orchestration.getNativeChildWork")).toHaveLength(0);

    ws1.receiveJson({
      _tag: "Chunk",
      requestId: liveSubReq.id,
      values: [
        {
          kind: "snapshot",
          snapshotSequence: 22,
          projection: makeCommandProjection("child-native-live"),
        },
      ],
    });

    // Reconnect resumes the provider_native child thread with afterSequence=22.
    ws1.dropConnection();
    await Promise.resolve();
    await Promise.resolve();
    vi.advanceTimersByTime(250);
    const ws2 = sockets[1]!;
    ws2.open();
    const resumedLive = ws2
      .findRequests("orchestration.subscribeThread")
      .find((r) => r.payload.threadId === "child-native-live")!;
    expect(resumedLive.payload.afterSequence).toBe(22);
    expect(ws2.findRequests("orchestration.getNativeChildWork")).toHaveLength(0);

    // 2. provider_native child WITHOUT childThreadId calls getNativeChildWork and returns null when no conversationId matches.
    store.getState().inspectSubagent({
      key: "sub-ag-missing",
      owningThreadId: "thread-1",
      subagentId: "sub-ag-missing",
      childThreadId: null,
      origin: "provider_native",
    });
    const nativeReq = ws2.findRequests("orchestration.getNativeChildWork")[0]!;
    expect(nativeReq.payload).toEqual({ threadId: "thread-1" });
    ws2.receiveJson({
      _tag: "Exit",
      requestId: nativeReq.id,
      exit: {
        _tag: "Success",
        value: {
          children: [
            {
              conversationId: "conv-completely-different",
              role: "other",
              prompt: "Wrong child",
              steps: [],
              truncated: false,
            },
          ],
        },
      },
    });
    await Promise.resolve();
    expect(store.getState().inspectedChild.nativeWork).toBeNull();

    store.getState().reset();
  });

  it("records bounded neural tape samples per seat from telemetry frames and prunes them on remove and reset", async () => {
    const { createStore, initialize } = makeStoreHarness();
    const store = createStore();
    const ws = await initialize(store);
    const telemetryReq = ws.findRequests("orchestration.subscribeSubagentTelemetry")[0]!;
    const seat = (key: string, updatedAtMs: number, activeToolName: string | null = null) => ({
      key,
      subagentId: key,
      owningThreadId: "thread-1",
      parentThreadId: "thread-1",
      childThreadId: key,
      origin: "app_owned",
      waveId: "run-1:wave-1",
      role: "reviewer",
      title: key,
      providerDriver: "codex",
      providerInstanceId: "codex",
      model: "gpt-6.2-sol",
      nativeSessionId: null,
      cwd: "/repo",
      projectName: "Repo",
      phase: activeToolName === null ? "thinking" : "tool_running",
      activeToolName,
      currentActivityLabel: null,
      latestSnippet: null,
      workingSet: [{ path: "src/a.ts", op: "read", at: 50, source: "push" }],
      planProgress: null,
      tokenUsage: null,
      pendingActions: [],
      startedAtMs: 10,
      updatedAtMs,
      completedAtMs: null,
    });
    const send = (frame: object) =>
      ws.receiveJson({ _tag: "Chunk", requestId: telemetryReq.id, values: [frame] });

    send({
      type: "upsert",
      serverTimeMs: 100,
      entries: [seat("seat-a", 100), seat("seat-b", 100)],
    });
    expect(store.getState().neuralTapeBySeatKey["seat-a"]?.map((sample) => sample.atMs)).toEqual([
      50, 100,
    ]);

    for (let tick = 1; tick <= 30; tick += 1) {
      send({
        type: "upsert",
        serverTimeMs: 100 + tick,
        entries: [seat("seat-a", 100 + tick, "Edit")],
      });
    }
    const tape = store.getState().neuralTapeBySeatKey["seat-a"]!;
    expect(tape).toHaveLength(24);
    expect(tape.at(-1)).toEqual({ kind: "edit", intensity: 0.9, atMs: 130 });

    send({ type: "remove", serverTimeMs: 200, keys: ["seat-b"] });
    expect(Object.keys(store.getState().neuralTapeBySeatKey)).toEqual(["seat-a"]);
    expect(store.getState().subagentTelemetryByKey["seat-b"]).toBeUndefined();

    store.getState().reset();
    expect(store.getState().neuralTapeBySeatKey).toEqual({});
  });

  it("handles v1.1 quarter-tile inspectSubagent, targeted requestFocusNeedsYou, modal/filter state, steer drafts, and persisted uiPrefs", async () => {
    const storage = makeMemoryStorage();
    let viewportWidth = 900;

    const { createStore: createTestStore, initialize } = makeStoreHarness({
      storage,
      getViewportWidth: () => viewportWidth,
    });

    const store = createTestStore();
    await initialize(store);

    // Quarter-tile inspectSubagent(target) flips halfTileMode to "inspect".
    expect(store.getState().halfTileMode).toBe("orchestrate");
    store.getState().inspectSubagent({
      key: "child-q1",
      owningThreadId: "thread-1",
      subagentId: "sub-q1",
      childThreadId: "child-q1",
      origin: "app_owned",
    });
    expect(store.getState().halfTileMode).toBe("inspect");

    // Targeted requestFocusNeedsYou flips halfTileMode back to "orchestrate" and populates focusNeedsYouTarget.
    store.getState().requestFocusNeedsYou({ childKey: "child-q1", requestId: "req-9" });
    expect(store.getState().halfTileMode).toBe("orchestrate");
    expect(store.getState().focusNeedsYouNonce).toBe(1);
    expect(store.getState().focusNeedsYouTarget).toEqual({
      nonce: 1,
      childKey: "child-q1",
      requestId: "req-9",
    });

    // No-arg requestFocusNeedsYou increments nonce and clears target ids.
    store.getState().requestFocusNeedsYou();
    expect(store.getState().focusNeedsYouNonce).toBe(2);
    expect(store.getState().focusNeedsYouTarget).toEqual({
      nonce: 2,
      childKey: null,
      requestId: null,
    });

    // Wide viewport (> 980px, including 1250px inline right panel) inspectSubagent does not alter halfTileMode.
    viewportWidth = 1250;
    store.getState().inspectSubagent(null);
    store.getState().inspectSubagent({
      key: "child-wide",
      owningThreadId: "thread-1",
      subagentId: "sub-wide",
      childThreadId: "child-wide",
      origin: "app_owned",
    });
    expect(store.getState().halfTileMode).toBe("orchestrate");

    // Project filter and modal state helpers.
    store.getState().setSelectedProjectFilterId("proj-42");
    expect(store.getState().selectedProjectFilterId).toBe("proj-42");
    store.getState().setSelectedProjectFilterId(null);
    expect(store.getState().selectedProjectFilterId).toBeNull();

    store.getState().openAddProjectModal();
    expect(store.getState().addProjectModalOpen).toBe(true);
    store.getState().closeAddProjectModal();
    expect(store.getState().addProjectModalOpen).toBe(false);

    expect(store.getState().settingsModalTab).toBe("providers");
    store.getState().openSettingsModal("keybindings");
    expect(store.getState().settingsModalOpen).toBe(true);
    expect(store.getState().settingsModalTab).toBe("keybindings");
    store.getState().setSettingsModalTab("bridge");
    expect(store.getState().settingsModalTab).toBe("bridge");
    store.getState().closeSettingsModal();
    expect(store.getState().settingsModalOpen).toBe(false);
    store.getState().openSettingsModal();
    expect(store.getState().settingsModalOpen).toBe(true);
    expect(store.getState().settingsModalTab).toBe("bridge");

    // Inspector steer drafts persist per childKey and delete on empty string.
    store.getState().setInspectorSteerDraft("child-q1", "Focus on tests");
    store.getState().setInspectorSteerDraft("child-q2", "Check types");
    expect(store.getState().inspectorSteerDraftsByChildKey).toEqual({
      "child-q1": "Focus on tests",
      "child-q2": "Check types",
    });
    store.getState().setInspectorSteerDraft("child-q1", "");
    expect(store.getState().inspectorSteerDraftsByChildKey).toEqual({
      "child-q2": "Check types",
    });
    expect("child-q1" in store.getState().inspectorSteerDraftsByChildKey).toBe(false);

    // uiPrefs persists via localPersistence and hydrates on fresh store creation.
    expect(store.getState().uiPrefs.showRawDelegationTools).toBe(false);
    expect(store.getState().uiPrefs.showClaudeVillePortraits).toBe(true);
    store.getState().setShowRawDelegationTools(true);
    store.getState().setShowClaudeVillePortraits(false);
    expect(store.getState().uiPrefs.showRawDelegationTools).toBe(true);
    expect(store.getState().uiPrefs.showClaudeVillePortraits).toBe(false);

    const hydratedStore = createTestStore();
    expect(hydratedStore.getState().uiPrefs.showRawDelegationTools).toBe(true);
    expect(hydratedStore.getState().uiPrefs.showClaudeVillePortraits).toBe(false);
    hydratedStore.getState().setShowRawDelegationTools(false);
    hydratedStore.getState().setShowClaudeVillePortraits(true);
    expect(hydratedStore.getState().uiPrefs.showRawDelegationTools).toBe(false);
    expect(hydratedStore.getState().uiPrefs.showClaudeVillePortraits).toBe(true);

    store.getState().reset();
    hydratedStore.getState().reset();
    expect(store.getState().uiPrefs.showClaudeVillePortraits).toBe(true);
    expect(store.getState().inspectorSteerDraftsByChildKey).toEqual({});
    expect(store.getState().focusNeedsYouTarget).toEqual({
      nonce: 0,
      childKey: null,
      requestId: null,
    });
    expect(store.getState().settingsModalOpen).toBe(false);
    expect(store.getState().settingsModalTab).toBe("providers");
    expect(store.getState().addProjectModalOpen).toBe(false);
    expect(store.getState().selectedProjectFilterId).toBeNull();
  });

  it("dispatches a durable wave stop even when no member is currently active", async () => {
    const { store, ws } = await connectedStore();
    const stopping = store.getState().stopSubagentWave("parent", [], "wave:durable");
    const request = ws.findRequests("orchestration.dispatchCommand")[0]!;
    expect(request.payload).toMatchObject({
      type: "wave.stop",
      threadId: "parent",
      waveId: "wave:durable",
    });
    ws.receiveJson({
      _tag: "Exit",
      requestId: request.id,
      exit: { _tag: "Success", value: { sequence: 1 } },
    });
    expect(await stopping).toEqual({ stopped: [], failed: [] });
  });
});
