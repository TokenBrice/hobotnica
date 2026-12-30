import type {
  WireOrchestrationV2RawThreadStreamItem,
  WireOrchestrationV2ThreadHistoryPage,
} from "@hobotnica/contracts/cockpitWireTypes";
import { describe, expect, it, vi } from "vite-plus/test";
import { createStore } from "zustand/vanilla";

import { makeCodexProjection } from "../../testUtils/cockpitDataFixtures.ts";
import { CockpitHttpError } from "../../wire/httpClient.ts";
import { CockpitRpcClient, CockpitRpcError, type RpcStreamHandlers } from "../../wire/rpcClient.ts";
import { createInitialActiveThreadState, type ActiveThreadState } from "../threadSync.ts";
import type { StoreContext } from "./context.ts";
import { createThreadStreamController } from "./threadStreamController.ts";
import type { CockpitStoreState } from "./types.ts";

type Harness = CockpitStoreState & { readonly sessions: Record<string, ActiveThreadState> };

const PAGE: WireOrchestrationV2ThreadHistoryPage = {
  nextCursor: null,
  snapshotSequence: 3,
  hasMoreHistory: false,
  items: [],
};

function session(threadId: string): ActiveThreadState {
  return {
    ...createInitialActiveThreadState(),
    threadId,
    snapshotGeneration: 1,
    lastSequence: 2,
    synchronized: true,
    projection: makeCodexProjection(threadId),
    historyCursor: "older",
    hasMoreHistory: true,
  };
}

function setup(activeThreadId: string, shouldResume = false) {
  const client = new CockpitRpcClient();
  vi.spyOn(client, "connectionState", "get").mockReturnValue("connected");
  const subscribe = vi
    .spyOn(client, "subscribe")
    .mockImplementation(() => ({ requestId: "1", unsubscribe: vi.fn() }));
  const store = createStore<Harness>(
    () =>
      ({
        activeThreadId,
        lastError: null,
        threadSubagentsByThreadId: {},
        sessions: { pane: session("thread-b") },
      }) as unknown as Harness,
  );
  const fetchThreadHistory = vi.fn<StoreContext["fetchThreadHistory"]>();
  const ctx = {
    set: store.setState,
    get: store.getState,
    runtime: { epoch: 0, rpcClient: client },
    connectedClient: () => client,
    fetchThreadHistory,
    handleHttpAuthError: () => false,
    evictThreadSubagents: (cache: Harness["threadSubagentsByThreadId"]) => cache,
  } as unknown as StoreContext;
  const read = (state: CockpitStoreState) => (state as Harness).sessions.pane!;
  const controller = createThreadStreamController(ctx, {
    read,
    write: (state, thread) =>
      ({ sessions: { ...(state as Harness).sessions, pane: thread } }) as Partial<Harness>,
    owns: (state, threadId) => read(state).threadId === threadId,
    reset: (_current, threadId) => ({ ...createInitialActiveThreadState(), threadId }),
    regenerate: (applied) => applied.snapshotGeneration,
    shouldResume: () => shouldResume,
    reportsGlobalErrors: (state) => state.activeThreadId === "thread-b",
  });
  const pane = () => read(store.getState());
  return { controller, fetchThreadHistory, pane, store, subscribe };
}

describe("thread stream controller sessions", () => {
  it("keeps a background session's paging failures on that session until a page recovers", async () => {
    const { controller, fetchThreadHistory, pane, store } = setup("thread-a");
    fetchThreadHistory.mockRejectedValueOnce(new Error("History offline"));
    await expect(controller.loadOlderHistory()).rejects.toThrow("History offline");
    expect(pane()).toMatchObject({ error: "History offline", loadingOlderHistory: false });
    expect(store.getState().lastError).toBeNull();

    fetchThreadHistory.mockResolvedValueOnce(PAGE);
    await controller.loadOlderHistory();
    expect(pane().error).toBeNull();

    store.setState({ sessions: { pane: session("thread-b") } });
    fetchThreadHistory.mockRejectedValueOnce(new Error("Work offline"));
    await expect(controller.expandDeferredWork("work-cursor", "item-1")).rejects.toThrow();
    expect(pane()).toMatchObject({ error: "Work offline", loadingDeferredWorkCursors: {} });
    expect(store.getState().lastError).toBeNull();

    fetchThreadHistory.mockResolvedValueOnce(PAGE);
    await controller.expandDeferredWork("work-cursor", "item-1");
    expect(pane().error).toBeNull();
  });

  it("keeps an unrelated session error when paging recovers", async () => {
    const { controller, fetchThreadHistory, pane, store } = setup("thread-a");
    fetchThreadHistory.mockRejectedValueOnce(new Error("History offline"));
    await expect(controller.loadOlderHistory()).rejects.toThrow();
    store.setState({ sessions: { pane: { ...pane(), error: "Stream failed" } } });
    fetchThreadHistory.mockResolvedValueOnce(PAGE);
    await controller.loadOlderHistory();
    expect(pane().error).toBe("Stream failed");
  });

  it("still raises paging failures globally for the active session", async () => {
    const { controller, fetchThreadHistory, pane, store } = setup("thread-b");
    fetchThreadHistory.mockRejectedValueOnce(new Error("History offline"));
    await expect(controller.loadOlderHistory()).rejects.toThrow();
    expect(store.getState().lastError).toBe("History offline");
    expect(pane().error).toBe("History offline");

    fetchThreadHistory.mockRejectedValueOnce(new Error("Work offline"));
    await expect(controller.expandDeferredWork("work-cursor", "item-1")).rejects.toThrow();
    expect(store.getState().lastError).toBe("Work offline");
  });

  it("refreshes a background session on an invalid cursor without a global error", async () => {
    const { controller, fetchThreadHistory, pane, store, subscribe } = setup("thread-a");
    fetchThreadHistory.mockRejectedValueOnce(
      new CockpitHttpError({ status: 400, message: "Bad cursor", code: "invalid_history_cursor" }),
    );
    await controller.loadOlderHistory();
    expect(pane()).toMatchObject({ historyCursor: null, lastSequence: null, error: null });
    expect(store.getState().lastError).toBeNull();
    expect(subscribe).toHaveBeenCalledOnce();
    expect(subscribe.mock.calls[0]![1]).not.toHaveProperty("afterSequence");
  });

  it("ignores late frames and history pages once the session shows another thread", async () => {
    const { controller, fetchThreadHistory, pane, store, subscribe } = setup("thread-a");
    controller.subscribe("thread-b", true);
    expect(subscribe.mock.calls[0]![1]).toMatchObject({ afterSequence: 2 });
    const stale = subscribe.mock
      .calls[0]![2] as RpcStreamHandlers<WireOrchestrationV2RawThreadStreamItem>;
    let resolvePage!: (page: WireOrchestrationV2ThreadHistoryPage) => void;
    fetchThreadHistory.mockReturnValueOnce(new Promise((resolve) => (resolvePage = resolve)));
    const loading = controller.loadOlderHistory();

    const replacement = { ...session("thread-c"), snapshotGeneration: 2 };
    store.setState({ sessions: { pane: replacement } });
    stale.onValue({ kind: "unknown-event", sequence: 9, eventType: "future" });
    stale.onValue({ kind: "synchronized" });
    resolvePage({ ...PAGE, nextCursor: "next", hasMoreHistory: true });
    await loading;
    expect(pane()).toBe(replacement);
  });

  it("marks the session unsynchronized while an ended stream waits to resume", () => {
    vi.useFakeTimers();
    try {
      const { controller, pane, subscribe } = setup("thread-b", true);
      controller.subscribe("thread-b", true);
      subscribe.mock.calls[0]![2].onEnd?.();
      expect(pane().synchronized).toBe(false);
      vi.advanceTimersByTime(500);
      expect(subscribe.mock.calls[1]![1]).toMatchObject({ afterSequence: 2 });
    } finally {
      vi.useRealTimers();
    }
  });

  it("takes a fresh snapshot after a frame fails to fold instead of replaying it", () => {
    vi.useFakeTimers();
    try {
      const { controller, pane, subscribe } = setup("thread-b", true);
      controller.subscribe("thread-b", true);
      const failure = new CockpitRpcError({ kind: "handler", message: "bad fold" });
      subscribe.mock.calls[0]![2].onError?.(failure);
      expect(pane().synchronized).toBe(false);
      vi.advanceTimersByTime(500);
      expect(subscribe).toHaveBeenCalledTimes(2);
      expect(subscribe.mock.calls[1]![1]).not.toHaveProperty("afterSequence");
    } finally {
      vi.useRealTimers();
    }
  });
});
