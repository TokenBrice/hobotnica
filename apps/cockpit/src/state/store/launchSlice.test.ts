import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { makeNamedProject } from "../../testUtils/cockpitDataFixtures.ts";
import {
  failLaunch,
  finishLaunch,
  launchInput,
  makeLaunchHarness,
  syncLaunchShell,
} from "../../testUtils/cockpitStoreHarness.ts";
import { FakeWebSocket } from "../../testUtils/FakeWebSocket.ts";
import { CockpitRpcClient } from "../../wire/rpcClient.ts";
import { createCockpitStore } from "../cockpitStore.ts";

it.each([true, false])(
  "keeps the setup subscription on replay only while preparing (%s)",
  async (preparing) => {
    const socket = new FakeWebSocket();
    const store = createCockpitStore({
      bootstrapLocalAuth: async () => ({ authenticated: true, mode: "local" }),
      createRpcClient: (options) =>
        new CockpitRpcClient({
          ...options,
          url: "ws://localhost/ws",
          webSocketFactory: () => socket,
        }),
      setDocumentTitle: () => {},
    });
    try {
      await store.getState().initialize();
      socket.open();
      const launch = store.getState().launchThread({
        projectId: "project",
        title: "Task",
        modelSelection: { instanceId: "codex", model: "model" },
        runtimeMode: "auto",
        workspaceStrategy: { type: "worktree", baseRef: "main" },
      });
      const request = socket.findRequests("orchestration.launchThread")[0]!;
      const threadId = request.payload.threadId;
      socket.receiveJson({
        _tag: "Exit",
        requestId: request.id,
        exit: { _tag: "Success", value: { threadId, resumed: true, preparing } },
      });
      await launch;
      expect(request.payload.compactReceipt).toBe(true);
      const setup = socket.findRequests("orchestration.subscribeWorktreeSetup")[0]!;
      socket.receiveJson({ _tag: "Chunk", requestId: setup.id, values: [null] });
      expect(
        socket.sentFrames.some(
          (frame) => frame._tag === "Interrupt" && frame.requestId === setup.id,
        ),
      ).toBe(!preparing);
    } finally {
      store.getState().reset();
    }
  },
);

describe("failed launch recovery", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const launches = (ws: FakeWebSocket) => ws.findRequests("orchestration.launchThread");

  /** A launch whose first failure leaves its acceptance unknown, then a reconnect that replays it. */
  async function replayAfterReconnect() {
    const harness = makeLaunchHarness();
    const store = harness.createStore();
    const first = await harness.initialize(store);
    syncLaunchShell(first);
    const attempt = store.getState().launchThread(launchInput);
    const input = store.getState().pendingLaunch!.input;
    failLaunch(first, { operation: "release-run" });
    await expect(attempt).rejects.toMatchObject({ kind: "fail" });
    expect(store.getState().failedLaunches).toEqual([]);
    const reconnect = async () => {
      harness.sockets.at(-1)!.dropConnection();
      await vi.advanceTimersByTimeAsync(5_000);
      const ws = harness.sockets.at(-1)!;
      ws.open();
      syncLaunchShell(ws);
      return ws;
    };
    return { ...harness, input, reconnect, store, ws: await reconnect() };
  }

  it("stops replaying a launch the server rejected and retries it under the same IDs", async () => {
    const { input, reconnect, store, ws } = await replayAfterReconnect();
    expect(launches(ws)).toHaveLength(1);
    failLaunch(ws, { operation: "release-run" });
    await vi.advanceTimersByTimeAsync(0);
    expect(store.getState().failedLaunches).toMatchObject([
      { input: { projectId: "proj-1" }, rejection: "Failed to launch thread" },
    ]);
    expect(store.getState().lastError).toBe("Pending launch failed. Failed to launch thread");

    const next = await reconnect();
    expect(launches(next)).toHaveLength(0);

    const retry = store.getState().retryFailedLaunch("proj-1");
    expect(store.getState().failedLaunches).toEqual([]);
    expect(launches(next)[0]!.payload).toEqual(input);
    failLaunch(next, { operation: "release-run" });
    await expect(retry).rejects.toMatchObject({ kind: "fail" });
    expect(store.getState().failedLaunches).toHaveLength(1);

    const second = store.getState().retryFailedLaunch("proj-1");
    finishLaunch(next, true);
    await second;
    expect(store.getState()).toMatchObject({ failedLaunches: [], pendingLaunch: null });
    expect(store.getState().activeThreadId).toBe(input.threadId);
  });

  it("replays again after a lost connection, which proves nothing about the launch", async () => {
    const { reconnect, store } = await replayAfterReconnect();
    const next = await reconnect();
    expect(store.getState().failedLaunches).toEqual([]);
    await vi.advanceTimersByTimeAsync(0);
    expect(launches(next).length).toBeGreaterThan(0);
    finishLaunch(next, true);
    await vi.advanceTimersByTimeAsync(0);
    expect(store.getState().pendingLaunch).toBeNull();
  });

  it("restores a rejected launch after a reload without replaying it, until discarded", async () => {
    const { createStore, initialize, store, ws } = await replayAfterReconnect();
    failLaunch(ws, { operation: "release-run" });
    await vi.advanceTimersByTimeAsync(0);
    store.getState().reset();
    expect(store.getState().failedLaunches).toEqual([]);

    const reloaded = createStore();
    expect(reloaded.getState().failedLaunches).toHaveLength(1);
    const socket = await initialize(reloaded);
    syncLaunchShell(socket);
    expect(launches(socket)).toHaveLength(0);
    reloaded.getState().discardFailedLaunch("proj-1");
    expect(reloaded.getState()).toMatchObject({ failedLaunches: [], pendingLaunch: null });
    expect(createStore().getState().pendingLaunch).toBeNull();
  });

  /** A connected store whose shell holds `proj-1`, and the frame that removes it. */
  async function withProject() {
    const { createStore, initialize } = makeLaunchHarness();
    const store = createStore();
    const ws = await initialize(store);
    const requestId = ws.findRequests("orchestration.subscribeShell")[0]!.id;
    const receive = (...values: ReadonlyArray<unknown>) =>
      ws.receiveJson({ _tag: "Chunk", requestId, values });
    receive(
      {
        kind: "snapshot",
        snapshot: {
          schemaVersion: 2,
          snapshotSequence: 10,
          projects: [makeNamedProject("proj-1")],
          threads: [],
          archivedThreads: [],
        },
      },
      { kind: "synchronized" },
    );
    const remove = () => receive({ kind: "project.removed", projectId: "proj-1", sequence: 11 });
    return { createStore, remove, store, ws };
  }

  it.each(["settled", "in flight"] as const)(
    "drops a %s launch when its project is removed",
    async (timing) => {
      const { createStore, remove, store, ws } = await withProject();
      const attempt = store.getState().launchThread(launchInput);
      const rejected = expect(attempt).rejects.toMatchObject({ kind: "fail" });
      const fail = () => failLaunch(ws, { operation: "release-run" });
      if (timing === "settled") {
        fail();
        await rejected;
        expect(store.getState().pendingLaunch).not.toBeNull();
        remove();
      } else {
        remove();
        fail();
        await rejected;
      }
      expect(store.getState().pendingLaunch).toBeNull();
      expect(createStore().getState().pendingLaunch).toBeNull();
    },
  );

  it.each([true, false])(
    "acts on a successful launch only while its project remains (%s)",
    async (remains) => {
      const { remove, store, ws } = await withProject();
      const { text } = launchInput.initialMessage;
      store.getState().updateThreadDraft("__draft__", (draft) => ({ ...draft, text }));
      const attempt = store.getState().launchThread({
        ...launchInput,
        workspaceStrategy: { type: "worktree", baseRef: "main" },
      });
      const { threadId } = store.getState().pendingLaunch!.input;
      if (!remains) remove();
      // Removal may drop drafts of its own; this one was typed since.
      store.getState().updateThreadDraft("__draft__", (draft) => ({ ...draft, text }));
      const { activeThreadId, workspace } = store.getState();
      finishLaunch(ws, false);
      await attempt;

      const state = store.getState();
      expect(state.launchingThreadId).toBeNull();
      expect(state.pendingLaunch).toBeNull();
      expect(ws.findRequests("orchestration.subscribeWorktreeSetup")).toHaveLength(remains ? 1 : 0);
      if (remains) {
        expect(state.activeThreadId).toBe(threadId);
        expect(state.draftsByThreadId["__draft__"]).toBeUndefined();
      } else {
        expect(state.activeThreadId).toBe(activeThreadId);
        expect(state.workspace).toBe(workspace);
        expect(state.draftsByThreadId["__draft__"]?.text).toBe(text);
      }
    },
  );
});
