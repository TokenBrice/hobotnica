import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { FakeWebSocket } from "../testUtils/FakeWebSocket.ts";
import {
  SOCKET_URL,
  makeThreadShell,
  makeCommandProjection,
  makeCmd,
  socketRpcClient,
  makeStoreHarness,
  syncLaunchShell,
} from "../testUtils/cockpitStoreHarness.ts";
import { makeMemoryStorage, makeNamedProject } from "../testUtils/cockpitDataFixtures.ts";
import { CockpitHttpError, fetchAuthSession } from "../wire/httpClient.ts";
import { CockpitRpcClient } from "../wire/rpcClient.ts";
import { createTestCockpitStore as createCockpitStore } from "../testUtils/cockpitStoreHarness.ts";
import { readPersistedNavigation, writePersistedNavigation } from "./localPersistence.ts";
import { defaultSetDocumentTitle } from "./store/storeHelpers.ts";
import type { CockpitStoreDependencies } from "./store/types.ts";

describe("cockpitStore warm roots, history pagination, and projection recovery", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("keeps three root streams independent through activation, reconnect, and closing a pane", async () => {
    const { createStore, initialize, sockets } = makeStoreHarness();
    const store = createStore();
    const ws = await initialize(store);
    const { selectThread, openThreadBeside, closePane } = store.getState();
    selectThread("a");
    openThreadBeside("b");
    openThreadBeside("c");
    const topic = "orchestration.subscribeThread";
    const requests = ws.findRequests(topic);
    expect(requests.map((r) => r.payload.threadId)).toEqual(["a", "b", "c"]);
    for (const [index, req] of requests.entries()) {
      const threadId = String(req.payload.threadId);
      ws.receiveJson({
        _tag: "Chunk",
        requestId: req.id,
        values: [
          {
            kind: "snapshot",
            snapshotSequence: index + 10,
            projection: makeCommandProjection(threadId),
          },
          { kind: "synchronized" },
        ],
      });
    }
    selectThread("b");
    expect(store.getState().activeThread.projection?.thread.id).toBe("b");
    expect(store.getState().rootThreadsById["c"]?.projection?.thread.id).toBe("c");
    expect(store.getState().workspace.order).toEqual(["a", "b", "c"]);
    expect(ws.findRequests(topic)).toHaveLength(3);
    openThreadBeside("d");
    expect(store.getState().workspace.replacement?.threadId).toBe("d");
    expect(ws.findRequests(topic)).toHaveLength(3);
    closePane("a");
    syncLaunchShell(ws);
    const beforeDrop = store.getState();
    expect(beforeDrop.shell.synchronized).toBe(true);
    expect(beforeDrop.activeThread.synchronized).toBe(true);
    expect(beforeDrop.rootThreadsById.c!.synchronized).toBe(true);
    ws.dropConnection();
    expect(store.getState().shell.synchronized).toBe(false);
    expect(store.getState().activeThread.synchronized).toBe(false);
    expect(store.getState().rootThreadsById.c!.synchronized).toBe(false);
    expect(store.getState().activeThread.projection).toBe(beforeDrop.activeThread.projection);
    expect(store.getState().rootThreadsById.c!.projection).toBe(
      beforeDrop.rootThreadsById.c!.projection,
    );
    await vi.advanceTimersByTimeAsync(250);
    const reconnected = sockets[1]!;
    reconnected.open();
    expect(
      reconnected
        .findRequests(topic)
        .map((r) => [r.payload.threadId, r.payload.afterSequence])
        .sort(),
    ).toEqual([
      ["b", 11],
      ["c", 12],
    ]);
    const resume = (id: string) =>
      reconnected.receiveJson({
        _tag: "Chunk",
        requestId: reconnected.findRequests(topic).find((req) => req.payload.threadId === id)!.id,
        values: [{ kind: "synchronized" }],
      });
    resume("c");
    expect(store.getState().rootThreadsById.c!.synchronized).toBe(true);
    expect(store.getState().activeThread.synchronized).toBe(false);
    selectThread("c");
    expect(store.getState().activeThread.synchronized).toBe(true);
    expect(store.getState().rootThreadsById.b!.synchronized).toBe(false);
    resume("b");
    expect(store.getState().rootThreadsById.b!.synchronized).toBe(true);
    expect(store.getState().activeThread.projection?.thread.id).toBe("c");
    expect(store.getState().workspace.order).toEqual(["b", "c"]);
    store.getState().reset();
    expect(store.getState().rootThreadsById).toEqual({});
  });

  describe("warm roots", () => {
    const topic = "orchestration.subscribeThread";
    const setup = async () => {
      const harness = makeStoreHarness();
      const store = harness.createStore();
      const ws = await harness.initialize(store);
      const send = (socket: FakeWebSocket, id: string, values: ReadonlyArray<object>) =>
        socket.receiveJson({
          _tag: "Chunk",
          requestId: socket.findRequests(topic).findLast((r) => r.payload.threadId === id)!.id,
          values,
        });
      const open = (id: string, sequence: number, projectId = "proj-1") => {
        store.getState().selectThread(id);
        const projection = makeCommandProjection(id);
        send(ws, id, [
          {
            kind: "snapshot",
            snapshotSequence: sequence,
            projection: { ...projection, thread: { ...projection.thread, projectId } },
          },
          { kind: "synchronized" },
        ]);
      };
      const shell = (values: ReadonlyArray<object>) =>
        ws.receiveJson({
          _tag: "Chunk",
          requestId: ws.findRequests("orchestration.subscribeShell").at(-1)!.id,
          values,
        });
      const lastSubscription = (socket = ws) => socket.findRequests(topic).at(-1)!.payload;
      return { ...harness, store, ws, send, open, shell, lastSubscription };
    };

    it("paints a released root at once and resumes it from its exact cursor", async () => {
      const { store, ws, send, open, lastSubscription } = await setup();
      open("a", 10);
      // Advances the cursor without publishing state.
      send(ws, "a", [{ kind: "event", sequence: 14, event: { type: "future.event" } }]);
      const { projection, snapshotGeneration } = store.getState().activeThread;
      open("b", 20);
      const requests = ws.findRequests(topic).length;

      store.getState().selectThread("a");
      const warm = store.getState().activeThread;
      expect(warm.projection).toBe(projection);
      expect(warm).toMatchObject({ synchronized: false, warming: true, lastSequence: 14 });
      expect(warm.snapshotGeneration).toBeGreaterThan(snapshotGeneration);
      expect(ws.findRequests(topic)).toHaveLength(requests + 1);
      expect(lastSubscription()).toMatchObject({ threadId: "a", afterSequence: 14 });

      send(ws, "a", [{ kind: "synchronized" }]);
      expect(store.getState().activeThread.synchronized).toBe(true);
      expect(store.getState().activeThread).not.toHaveProperty("warming");
      store.getState().reset();
    });

    it("restores the oldest root of a full cache", async () => {
      const { store, open, lastSubscription } = await setup();
      for (const [index, id] of ["a", "b", "c", "d"].entries()) open(id, index + 10);
      store.getState().selectThread("a");
      expect(lastSubscription()).toMatchObject({ threadId: "a", afterSequence: 10 });
      store.getState().reset();
    });

    it("refuses to answer pending requests until the warm root catches up", async () => {
      const { store, ws, send, open } = await setup();
      open("a", 10);
      open("b", 20);
      store.getState().selectThread("a");
      const respond = {
        type: "runtime-request.respond",
        commandId: "cmd-respond",
        threadId: "a",
        requestId: "req-1",
        decision: "accept",
      } as const;
      const refusal = "This thread is still syncing. Try again in a moment.";
      await expect(store.getState().dispatchCommand(respond)).rejects.toThrow(refusal);
      await expect(store.getState().resumeDelegatedTask("a", "task-1", "run-1")).rejects.toThrow(
        refusal,
      );
      await expect(
        store.getState().dispatchCommand({
          type: "thread.user-input.dismiss",
          commandId: "cmd-dismiss",
          threadId: "a",
          requestId: "req-1",
        }),
      ).rejects.toThrow(refusal);
      await expect(
        store.getState().answerSecretRequest({
          threadId: "a",
          turnItemId: "secret-1",
          answer: { type: "decline" },
        }),
      ).rejects.toThrow(refusal);
      const commands = () => ws.findRequests("orchestration.dispatchCommand");
      expect(commands()).toHaveLength(0);
      expect(ws.findRequests("secrets.answerRequest")).toHaveLength(0);

      // Replayed frames alone do not prove the projection is current.
      send(ws, "a", [{ kind: "event", sequence: 12, event: { type: "future.event" } }]);
      await expect(store.getState().dispatchCommand(respond)).rejects.toThrow(refusal);

      send(ws, "a", [{ kind: "synchronized" }]);
      const accepted = store.getState().dispatchCommand(respond);
      await vi.advanceTimersByTimeAsync(0);
      expect(commands()).toHaveLength(1);
      ws.receiveJson({
        _tag: "Exit",
        requestId: commands()[0]!.id,
        exit: { _tag: "Success", value: { sequence: 13 } },
      });
      await accepted;
      store.getState().reset();
    });

    it("refuses to answer a child's requests until its warm root catches up", async () => {
      const { store, ws, send, open } = await setup();
      const child = makeThreadShell("child", {
        lineage: {
          parentThreadId: "a",
          relationshipToParent: "subagent",
          rootThreadId: "a",
        },
      });
      store.setState((state) => ({
        shell: {
          ...state.shell,
          threadsById: { ...state.shell.threadsById, a: makeThreadShell("a"), child },
        },
      }));
      open("a", 10);
      open("b", 20);
      store.getState().selectThread("a");
      const refusal = "This thread is still syncing. Try again in a moment.";
      const respond = {
        type: "runtime-request.respond",
        commandId: "cmd-respond",
        threadId: "child",
        requestId: "req-1",
        decision: "accept",
      } as const;
      await expect(store.getState().dispatchCommand(respond)).rejects.toThrow(refusal);
      await expect(
        store.getState().dispatchCommand({
          type: "thread.user-input.dismiss",
          commandId: "cmd-dismiss",
          threadId: "child",
          requestId: "req-1",
        }),
      ).rejects.toThrow(refusal);
      await expect(
        store.getState().answerSecretRequest({
          threadId: "child",
          turnItemId: "secret-1",
          answer: { type: "decline" },
        }),
      ).rejects.toThrow(refusal);
      const commands = () => ws.findRequests("orchestration.dispatchCommand");
      expect(commands()).toHaveLength(0);
      expect(ws.findRequests("secrets.answerRequest")).toHaveLength(0);

      send(ws, "a", [{ kind: "synchronized" }]);
      const accepted = store.getState().dispatchCommand(respond);
      await vi.advanceTimersByTimeAsync(0);
      expect(commands()).toHaveLength(1);
      ws.receiveJson({
        _tag: "Exit",
        requestId: commands()[0]!.id,
        exit: { _tag: "Success", value: { sequence: 13 } },
      });
      await accepted;
      store.getState().reset();
    });

    it("does not cache a warming root that is left while disconnected", async () => {
      const { store, ws, open } = await setup();
      open("a", 10);
      open("b", 20);
      store.getState().selectThread("a");
      ws.dropConnection();
      expect(store.getState().activeThread).toMatchObject({ threadId: "a", warming: true });

      store.getState().selectThread("b");
      store.getState().selectThread("a");
      expect(store.getState().activeThread.projection).toBeNull();
      expect(store.getState().activeThread).not.toHaveProperty("warming");
      store.getState().reset();
    });

    it("forgets warm roots that are deleted, lose their project, or outlive the connection", async () => {
      const { store, ws, open, shell, lastSubscription, sockets } = await setup();
      const expectCold = (id: string) => {
        store.getState().selectThread(id);
        expect(store.getState().activeThread.projection).toBeNull();
        expect(lastSubscription(sockets.at(-1))).not.toHaveProperty("afterSequence");
      };
      const snapshot = (snapshotSequence: number, ids: ReadonlyArray<string>) => ({
        kind: "snapshot",
        snapshot: {
          schemaVersion: 2,
          snapshotSequence,
          projects: [makeNamedProject("proj-1", "One"), makeNamedProject("proj-2", "Two")],
          threads: ids.map((id) => makeThreadShell(id)),
          archivedThreads: [],
        },
      });
      shell([snapshot(1, ["a", "b", "c", "home"]), { kind: "synchronized" }]);

      open("a", 10);
      open("home", 11);
      shell([{ kind: "thread.removed", threadId: "a", location: "active", sequence: 12 }]);
      expectCold("a");

      open("b", 13);
      open("home", 14);
      shell([snapshot(15, ["c", "home"])]);
      expectCold("b");

      open("c", 16, "proj-2");
      open("home", 17);
      shell([{ kind: "project.removed", projectId: "proj-2", sequence: 18 }]);
      expectCold("c");

      open("d", 19);
      const deleting = store.getState().dispatchCommand({
        type: "thread.delete",
        commandId: "cmd-delete",
        threadId: "d",
      });
      await vi.advanceTimersByTimeAsync(0);
      ws.receiveJson({
        _tag: "Exit",
        requestId: ws.findRequests("orchestration.dispatchCommand").at(-1)!.id,
        exit: { _tag: "Success", value: { sequence: 20 } },
      });
      await deleting;
      expectCold("d");

      open("e", 21);
      open("home", 22);
      ws.dropConnection();
      await vi.advanceTimersByTimeAsync(250);
      sockets.at(-1)!.open();
      expectCold("e");
      store.getState().reset();
    });
  });

  it("does not apply history pages from a closed session to the same reopened root", async () => {
    const page =
      Promise.withResolvers<
        Awaited<ReturnType<NonNullable<CockpitStoreDependencies["fetchThreadHistory"]>>>
      >();
    const { createStore } = makeStoreHarness({ fetchThreadHistory: () => page.promise });
    const store = createStore();
    const { selectThread, openThreadBeside, closePane } = store.getState();
    selectThread("a");
    openThreadBeside("b");
    store.setState((s) => ({
      activeThread: { ...s.activeThread, hasMoreHistory: true, historyCursor: "older" },
    }));
    const pending = store.getState().loadOlderHistory();
    closePane("b");
    openThreadBeside("b");
    page.reject(new Error("old session"));
    await expect(pending).rejects.toThrow("old session");
    expect(store.getState().activeThread.error).toBeNull();
    expect(store.getState().lastError).toBeNull();
    store.getState().reset();
  });

  it("keeps an unavailable thread selected for recovery without persisting or resubscribing it", async () => {
    const storage = makeMemoryStorage();
    writePersistedNavigation({ activeThreadId: "missing" }, storage);
    const { createStore, initialize, sockets } = makeStoreHarness(
      {
        storage,
        setDocumentTitle: defaultSetDocumentTitle,
      },
      { url: SOCKET_URL },
    );
    const store = createStore();

    const socket = await initialize(store);
    const subscription = socket.findRequests("orchestration.subscribeThread")[0]!;
    socket.receiveJson({
      _tag: "Chunk",
      requestId: subscription.id,
      values: [
        {
          kind: "snapshot",
          snapshotSequence: 10,
          projection: makeCommandProjection("missing", []),
        },
      ],
    });
    const message = "Failed to load orchestration V2 thread missing";
    socket.receiveJson({
      _tag: "Exit",
      requestId: subscription.id,
      exit: {
        _tag: "Failure",
        cause: [
          {
            _tag: "Fail",
            error: {
              _tag: "OrchestrationV2GetThreadProjectionError",
              threadId: "missing",
              reason: "not_found",
              message,
            },
          },
        ],
      },
    });
    expect(store.getState().activeThreadId).toBe("missing");
    expect(store.getState().activeThread.error).toBe(message);
    expect(store.getState().activeThread.unavailable).toBe(true);
    expect(store.getState().activeThread.projection).toBeNull();
    expect(readPersistedNavigation(storage).activeThreadId).toBeNull();

    expect(readPersistedNavigation(storage)).toEqual({
      activeThreadId: null,
    });
    await vi.advanceTimersByTimeAsync(15_000);
    expect(socket.findRequests("orchestration.subscribeThread")).toHaveLength(1);
    socket.dropConnection();
    await vi.advanceTimersByTimeAsync(250);
    const reconnected = sockets[1]!;
    reconnected.open();
    expect(reconnected.findRequests("orchestration.subscribeThread")).toHaveLength(0);
    expect(store.getState().activeThread.error).toBe(message);

    store.getState().selectThread("missing");
    expect(store.getState().activeThread.unavailable).toBe(false);
    expect(reconnected.findRequests("orchestration.subscribeThread")[0]?.payload.threadId).toBe(
      "missing",
    );
    store.getState().selectThread("working");
    expect(reconnected.findRequests("orchestration.subscribeThread")[1]?.payload.threadId).toBe(
      "working",
    );
    expect(readPersistedNavigation(storage).activeThreadId).toBe("working");
    store.getState().reset();
  });

  it("retains loaded projections and resumes from the last cursor after transient failures", async () => {
    const storage = makeMemoryStorage();
    const { createStore, initialize, sockets } = makeStoreHarness(
      {
        storage,
        fetchAuthSession,
        setDocumentTitle: defaultSetDocumentTitle,
      },
      { url: SOCKET_URL },
    );
    const store = createStore();

    const socket = await initialize(store);
    store.getState().selectThread("thread-1");
    store.getState().inspectSubagent({
      key: "child",
      owningThreadId: "thread-1",
      subagentId: "sub-a",
      childThreadId: "child-a",
      origin: "app_owned",
    });
    const listener = vi.fn();
    const unsubscribe = store.subscribe(listener);
    const shellRequest = socket.findRequests("orchestration.subscribeShell")[0]!;
    socket.receiveJson({
      _tag: "Chunk",
      requestId: shellRequest.id,
      values: [
        {
          kind: "snapshot",
          snapshot: {
            schemaVersion: 2,
            snapshotSequence: 10,
            projects: [],
            threads: [],
            archivedThreads: [],
          },
        },
        { kind: "synchronized" },
      ],
    });
    expect(listener).toHaveBeenCalledTimes(1);
    expect(store.getState().shell.synchronized).toBe(true);
    listener.mockClear();
    socket.receiveJson({
      _tag: "Chunk",
      requestId: shellRequest.id,
      values: [{ kind: "project.removed", projectId: "missing", sequence: 13 }],
    });
    expect(listener).not.toHaveBeenCalled();

    const subscriptions = socket.findRequests("orchestration.subscribeThread");
    for (const { id, payload } of subscriptions) {
      listener.mockClear();
      socket.receiveJson({
        _tag: "Chunk",
        requestId: id,
        values: [
          {
            kind: "snapshot",
            snapshotSequence: 10,
            projection: makeCommandProjection(String(payload.threadId), []),
          },
          { kind: "synchronized" },
        ],
      });
      expect(listener).toHaveBeenCalledTimes(1);
      listener.mockClear();
      socket.receiveJson({
        _tag: "Chunk",
        requestId: id,
        values: [
          { kind: "unknown-event", sequence: 11 },
          { kind: "unknown-event", sequence: 12 },
        ],
      });
      expect(listener).not.toHaveBeenCalled();
      socket.receiveJson({
        _tag: "Exit",
        requestId: id,
        exit: {
          _tag: "Failure",
          cause: [
            {
              _tag: "Fail",
              error: {
                _tag: "OrchestrationV2GetThreadProjectionError",
                message: "SQLite busy",
              },
            },
          ],
        },
      });
    }

    unsubscribe();

    function expectLoadedThreads() {
      expect(store.getState().activeThread).toMatchObject({
        unavailable: false,
        projection: { thread: { id: "thread-1" } },
      });
      expect(store.getState().inspectedChild.activeThread).toMatchObject({
        unavailable: false,
        projection: { thread: { id: "child-a" } },
      });
      expect(readPersistedNavigation(storage).activeThreadId).toBe("thread-1");
    }
    expectLoadedThreads();
    await vi.advanceTimersByTimeAsync(500);
    const retried = socket.findRequests("orchestration.subscribeThread").slice(2);
    expect(retried.map((req) => req.payload)).toEqual([
      expect.objectContaining({ threadId: "thread-1", afterSequence: 12 }),
      expect.objectContaining({ threadId: "child-a", afterSequence: 12 }),
    ]);

    socket.receiveJson({ _tag: "Defect", defect: { message: "Protocol error" } });
    expectLoadedThreads();
    await vi.advanceTimersByTimeAsync(250);
    const reconnected = sockets[1]!;
    reconnected.open();
    expect(reconnected.findRequests("orchestration.subscribeShell")[0]?.payload.afterSequence).toBe(
      13,
    );
    const resumed = reconnected.findRequests("orchestration.subscribeThread");
    for (const request of resumed) {
      expect(request.payload).toMatchObject({
        acceptCompactIds: true,
        acceptDedupedBodies: true,
        acceptCompactTurnItems: true,
        acceptRunLedgerUpdates: true,
      });
    }
    expect(resumed.map((req) => req.payload)).toEqual([
      expect.objectContaining({ threadId: "thread-1", afterSequence: 12 }),
      expect.objectContaining({ threadId: "child-a", afterSequence: 12 }),
    ]);

    reconnected.receiveJson({
      _tag: "Exit",
      requestId: resumed[1]!.id,
      exit: {
        _tag: "Failure",
        cause: [
          {
            _tag: "Fail",
            error: {
              _tag: "OrchestrationV2GetThreadProjectionError",
              reason: "not_found",
              message: "Child thread deleted",
            },
          },
        ],
      },
    });
    expect(store.getState().inspectedChild.activeThread).toMatchObject({
      unavailable: true,
      projection: null,
    });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(reconnected.findRequests("orchestration.subscribeThread")).toHaveLength(2);
    reconnected.dropConnection();
    await vi.advanceTimersByTimeAsync(250);
    sockets[2]!.open();
    expect(
      sockets[2]!.findRequests("orchestration.subscribeThread").map((req) => req.payload.threadId),
    ).toEqual(["thread-1"]);
    store.getState().reset();
  });

  it.each(["active", "inspected"])(
    "refreshes a rejected %s history cursor once",
    async (loader) => {
      const socket = new FakeWebSocket();
      const threadId = loader === "active" ? "root" : "child-1";
      const otherThreadId = loader === "active" ? "child-1" : "root";
      const failure = new CockpitHttpError({
        status: 400,
        code: "invalid_request",
        reason: "invalid_history_cursor",
        message: "History cursor expired",
      });
      const fetchThreadHistory = vi
        .fn()
        .mockResolvedValueOnce({
          snapshotSequence: 10,
          items: makeCommandProjection(threadId, [makeCmd("older", 1)]).visibleTurnItems,
          nextCursor: "expired",
          hasMoreHistory: true,
        })
        .mockRejectedValue(failure);
      const store = createCockpitStore({
        storage: makeMemoryStorage(),
        bootstrapLocalAuth: async () => ({ authenticated: true, mode: "local" }),
        fetchThreadHistory,
        createRpcClient: socketRpcClient(() => socket),
      });

      await store.getState().initialize();
      socket.open();
      const loadHistory =
        loader === "active"
          ? store.getState().loadOlderHistory
          : store.getState().loadInspectedChildOlderHistory;
      const history = () =>
        loader === "active"
          ? store.getState().activeThread
          : store.getState().inspectedChild.activeThread;
      const inspect = (id: string) =>
        store.getState().inspectSubagent({
          key: id,
          subagentId: id,
          owningThreadId: "root",
          childThreadId: id,
          origin: "app_owned",
        });
      store.getState().selectThread("root");
      inspect("child-1");
      const snapshot = (id: string, requestId: string, historyCursor: string) =>
        socket.receiveJson({
          _tag: "Chunk",
          requestId,
          values: [
            {
              kind: "snapshot",
              snapshotSequence: 10,
              historyCursor,
              hasMoreHistory: true,
              projection: makeCommandProjection(id, [makeCmd("window", 10)]),
            },
          ],
        });
      const requests = (id: string) =>
        socket
          .findRequests("orchestration.subscribeThread")
          .filter(({ payload }) => payload.threadId === id);
      snapshot(threadId, requests(threadId)[0]!.id, "window");
      snapshot(otherThreadId, requests(otherThreadId)[0]!.id, "other-window");

      await loadHistory();
      await loadHistory();
      expect(history()).toMatchObject({
        historyCursor: null,
        loadingOlderHistory: false,
        projection: { thread: { id: threadId } },
      });
      await loadHistory();
      expect(fetchThreadHistory).toHaveBeenCalledTimes(2);
      const subscriptions = requests(threadId);
      expect(subscriptions).toHaveLength(2);
      expect(subscriptions[1]!.payload.acceptBoundedSnapshot).toBe(true);
      expect(subscriptions[1]!.payload).not.toHaveProperty("afterSequence");

      snapshot(threadId, subscriptions[1]!.id, "refreshed");
      expect(history().historyCursor).toBe("refreshed");
      expect(history().projection?.visibleTurnItems).toHaveLength(1);
      await expect(loadHistory()).rejects.toBe(failure);
      expect(history().historyCursor).toBeNull();
      expect(requests(threadId)).toHaveLength(2);
      const loadOtherHistory =
        loader === "active"
          ? store.getState().loadInspectedChildOlderHistory
          : store.getState().loadOlderHistory;
      await loadOtherHistory();
      expect(requests(otherThreadId)).toHaveLength(2);
      expect(requests(otherThreadId)[1]!.payload).not.toHaveProperty("afterSequence");
      if (loader === "inspected") {
        snapshot(threadId, subscriptions[1]!.id, "stale");
        const stale = Promise.withResolvers<never>();
        fetchThreadHistory.mockReturnValueOnce(stale.promise);
        const pending = loadHistory();
        inspect("child-2");
        const child = history();
        stale.reject(failure);
        await expect(pending).rejects.toBe(failure);
        expect(history()).toBe(child);
        expect(requests(threadId)).toHaveLength(2);
        expect(requests("child-2")).toHaveLength(1);
      }
      store.getState().reset();
    },
  );

  it("discards a late history page after the user cancels restoration and allows manual retry", async () => {
    const page = {
      snapshotSequence: 10,
      items: makeCommandProjection("thread-1", [makeCmd("older", 1)]).visibleTurnItems,
      nextCursor: null,
      hasMoreHistory: false,
    };
    const pending = Promise.withResolvers<typeof page>();
    const fetchThreadHistory = vi.fn(() => pending.promise);
    const { createStore, initialize } = makeStoreHarness({ fetchThreadHistory });
    const store = createStore();
    const socket = await initialize(store);
    store.getState().selectThread("thread-1");
    socket.receiveJson({
      _tag: "Chunk",
      requestId: socket.findRequests("orchestration.subscribeThread")[0]!.id,
      values: [
        {
          kind: "snapshot",
          snapshotSequence: 10,
          historyCursor: "older",
          hasMoreHistory: true,
          projection: makeCommandProjection("thread-1", [makeCmd("recent", 2)]),
        },
      ],
    });
    const controller = new AbortController();
    const request = store.getState().loadOlderHistory(controller.signal);
    expect(fetchThreadHistory).toHaveBeenCalledWith(
      "thread-1",
      { cursor: "older" },
      { signal: controller.signal },
    );
    controller.abort();
    pending.resolve(page);
    await request;
    expect(store.getState().activeThread).toMatchObject({
      loadingOlderHistory: false,
      historyCursor: "older",
      error: null,
      projection: { visibleTurnItems: [{ sourceItemId: "recent" }] },
    });
    await store.getState().loadOlderHistory();
    expect(store.getState().activeThread.projection?.visibleTurnItems).toHaveLength(2);
    store.getState().reset();
  });

  it.each([401, 404])("handles HTTP %i from thread history", async (status) => {
    const socket = new FakeWebSocket();
    const failure = new CockpitHttpError({ status, message: "History request failed" });
    const store = createCockpitStore({
      storage: makeMemoryStorage(),
      bootstrapLocalAuth: async () => ({ authenticated: true, mode: "local" }),
      fetchThreadHistory: async () => {
        throw failure;
      },
      createRpcClient: socketRpcClient(() => socket),
    });

    await store.getState().initialize();
    socket.open();
    store.getState().selectThread("thread-1");
    socket.receiveJson({
      _tag: "Chunk",
      requestId: socket.findRequests("orchestration.subscribeThread")[0]!.id,
      values: [
        {
          kind: "snapshot",
          snapshotSequence: 10,
          historyCursor: "older",
          hasMoreHistory: true,
          projection: makeCommandProjection("thread-1", []),
        },
      ],
    });

    await expect(store.getState().loadOlderHistory()).rejects.toBe(failure);
    expect(store.getState().activeThread.loadingOlderHistory).toBe(false);
    expect(store.getState().authStatus).toBe(status === 401 ? "unauthenticated" : "authenticated");
    expect(store.getState().connectionState).toBe(status === 401 ? "unauthenticated" : "connected");
    expect(socket.readyState).toBe(status === 401 ? 3 : 1);
    store.getState().reset();
  });

  it.each(["active", "inspected"])(
    "handles a stale %s history 401 after switching threads",
    async (loader) => {
      const socket = new FakeWebSocket();
      const stale = Promise.withResolvers<never>();
      const fetchThreadHistory = vi.fn(() => stale.promise);
      const store = createCockpitStore({
        storage: makeMemoryStorage(),
        bootstrapLocalAuth: async () => ({ authenticated: true, mode: "local" }),
        fetchThreadHistory,
        createRpcClient: (options) =>
          new CockpitRpcClient({ ...options, webSocketFactory: () => socket }),
      });
      await store.getState().initialize();
      socket.open();
      const select =
        loader === "active"
          ? store.getState().selectThread
          : (id: string) =>
              store.getState().inspectSubagent({
                key: id,
                subagentId: id,
                owningThreadId: "root",
                childThreadId: id,
                origin: "app_owned",
              });
      select("thread-1");
      socket.receiveJson({
        _tag: "Chunk",
        requestId: socket.findRequests("orchestration.subscribeThread")[0]!.id,
        values: [
          {
            kind: "snapshot",
            snapshotSequence: 10,
            historyCursor: "older",
            hasMoreHistory: true,
            projection: makeCommandProjection("thread-1", []),
          },
        ],
      });
      const load =
        loader === "active"
          ? store.getState().loadOlderHistory
          : store.getState().loadInspectedChildOlderHistory;
      const pending = load();
      expect(fetchThreadHistory).toHaveBeenCalledOnce();
      select("thread-2");
      const failure = new CockpitHttpError({ status: 401, message: "Session ended" });
      stale.reject(failure);
      await expect(pending).rejects.toBe(failure);
      expect(store.getState().authStatus).toBe("unauthenticated");
      expect(socket.readyState).toBe(3);
      store.getState().reset();
    },
  );
});
