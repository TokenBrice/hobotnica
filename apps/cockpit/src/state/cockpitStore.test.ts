import type {
  WireChatAttachment,
  WireOrchestrationV2CommandExecutionTurnItem,
  WireOrchestrationV2ThreadProjection,
  WireOrchestrationV2ThreadShell,
  WireProjectCloneSnapshot,
  WireProviderAuthState,
  WireProviderStatus,
  WireServerConfig,
  WireServerSettings,
  WireServerTheme,
} from "@hobotnica/contracts/cockpitWireTypes";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { FakeWebSocket } from "../testUtils/FakeWebSocket.ts";
import { CockpitHttpError, fetchAuthSession } from "../wire/httpClient.ts";
import { CockpitRpcClient, type CockpitRpcClientOptions } from "../wire/rpcClient.ts";
import { deriveAttentionInbox } from "./attentionInbox.ts";
import { createCockpitStore } from "./cockpitStore.ts";
import { createInitialShellState } from "./shellReducer.ts";
import {
  PERSISTENCE_KEYS,
  readPersistedBoardOperatorNotes,
  readPersistedDrafts,
  readPersistedNavigation,
  writePersistedNavigation,
  type StorageLike,
} from "./localPersistence.ts";
import { commandOutputKey } from "./store/commandOutput.ts";
import { NEW_THREAD_DRAFT_KEY } from "./store/pendingLaunch.ts";
import { defaultSetDocumentTitle, validateCockpitUiCommand } from "./store/storeHelpers.ts";
import type { CockpitStoreDependencies } from "./store/types.ts";
import { resolveCouncilSeatKeys } from "./store/uiSlice.ts";
import { resetThemeSyncForTest } from "./themeSync.ts";
import {
  CODEX_SOL_THREAD,
  makeActiveRun,
  makeLocalTurnItems,
  makeMemoryStorage,
  makeNamedProject,
  makeProjection,
  makeProvider,
  makeSubagentSummary,
  makeTelemetryEntry,
  makeThreadShell as baseMakeThreadShell,
} from "../testUtils/cockpitDataFixtures.ts";

const T0 = "2026-11-27T10:00:00.000Z";

function makeStoreProvider(instanceId = "codex", driver = "codex"): WireProviderStatus {
  return makeProvider({
    instanceId,
    driver,
    displayName: instanceId,
    version: "1.0.0",
    models: [{ slug: "gpt-6.1-sol", name: "GPT-6.1 Sol", isCustom: false, capabilities: null }],
  });
}

function makeThreadShell(
  id: string,
  overrides: Partial<WireOrchestrationV2ThreadShell> = {},
): WireOrchestrationV2ThreadShell {
  return baseMakeThreadShell(id, {
    ...CODEX_SOL_THREAD,
    activeSubagentCount: 0,
    pendingOperatorActionCount: 0,
    ...overrides,
  });
}

function makeCommandProjection(
  threadId: string,
  items: ReadonlyArray<WireOrchestrationV2CommandExecutionTurnItem> = [],
): WireOrchestrationV2ThreadProjection {
  return makeProjection(
    threadId,
    {
      turnItems: items,
      visibleTurnItems: makeLocalTurnItems(items, threadId),
    },
    CODEX_SOL_THREAD,
  );
}

function makeCmd(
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
    title: id,
    startedAt: T0,
    completedAt: T0,
    updatedAt: T0,
    input: "ls",
    output: "ok",
    exitCode: 0,
    ...overrides,
  };
}

const SOCKET_URL = "ws://127.0.0.1:13873/ws";

function socketRpcClient(
  webSocketFactory: NonNullable<CockpitRpcClientOptions["webSocketFactory"]>,
  overrides: CockpitRpcClientOptions = {},
): NonNullable<CockpitStoreDependencies["createRpcClient"]> {
  return (options) =>
    new CockpitRpcClient({ ...options, url: SOCKET_URL, ...overrides, webSocketFactory });
}

function makeStoreHarness(
  {
    storage = makeMemoryStorage(),
    ...deps
  }: Omit<CockpitStoreDependencies, "storage"> & {
    storage?: StorageLike;
  } = {},
  rpcOptions: CockpitRpcClientOptions = {},
) {
  const sockets: FakeWebSocket[] = [];
  const createStore = () =>
    createCockpitStore({
      storage,
      bootstrapLocalAuth: vi.fn(async () => ({ authenticated: true, mode: "local" as const })),
      fetchAuthSession: vi.fn(async () => ({ authenticated: true, mode: "local" as const })),
      setDocumentTitle: vi.fn(),
      createRpcClient: socketRpcClient(
        (url) => {
          const socket = new FakeWebSocket(url);
          sockets.push(socket);
          return socket;
        },
        { url: `${SOCKET_URL}?orchestrationProtocol=2`, reconnectJitterRatio: 0, ...rpcOptions },
      ),
      ...deps,
    });
  const initialize = async (store: ReturnType<typeof createStore>) => {
    await store.getState().initialize();
    const ws = sockets.at(-1)!;
    ws.open();
    return ws;
  };
  return { createStore, initialize, sockets, storage };
}

function makeLaunchHarness(pendingThreadId?: string) {
  return makeStoreHarness(
    {
      bootstrapLocalAuth: async () => ({
        authenticated: true,
        mode: "local",
        ...(pendingThreadId === undefined ? {} : { pendingThreadId }),
      }),
    },
    { url: SOCKET_URL, watchdogTimeoutMs: 120_000 },
  );
}

const launchInput = {
  projectId: "proj-1",
  title: "Start a task",
  modelSelection: { instanceId: "codex", model: "gpt-6.1-sol" },
  runtimeMode: "auto",
  workspaceStrategy: { type: "root" },
  initialMessage: { text: "Start a task", attachments: [] },
} as const;

function syncLaunchShell(ws: FakeWebSocket, threadId?: string) {
  const request = ws.findRequests("orchestration.subscribeShell").at(-1)!;
  ws.receiveJson({
    _tag: "Chunk",
    requestId: request.id,
    values: [
      {
        kind: "snapshot",
        snapshot: {
          schemaVersion: 2,
          snapshotSequence: 10,
          projects: [],
          threads: threadId === undefined ? [] : [makeThreadShell(threadId)],
          archivedThreads: [],
        },
      },
      { kind: "synchronized" },
    ],
  });
}

function failLaunch(ws: FakeWebSocket, details: object) {
  const request = ws.findRequests("orchestration.launchThread").at(-1)!;
  ws.receiveJson({
    _tag: "Exit",
    requestId: request.id,
    exit: {
      _tag: "Failure",
      cause: [
        {
          _tag: "Fail",
          error: {
            _tag: "OrchestrationV2ThreadLaunchError",
            message: "Failed to launch thread",
            ...details,
          },
        },
      ],
    },
  });
}

function finishLaunch(ws: FakeWebSocket, resumed: boolean) {
  const request = ws.findRequests("orchestration.launchThread").at(-1)!;
  ws.receiveJson({
    _tag: "Exit",
    requestId: request.id,
    exit: { _tag: "Success", value: { threadId: request.payload.threadId, resumed } },
  });
}

describe("cockpitStore", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("flushes only dirty board notes, including clears, across two windows", () => {
    const { createStore, storage } = makeStoreHarness();
    const first = createStore().getState();
    first.setBoardOperatorNote("a", "old");
    first.flushUnsavedWork();
    const second = createStore().getState();
    first.setBoardOperatorNote("a", "new");
    first.flushUnsavedWork();
    second.setBoardOperatorNote("b", "independent");
    second.flushUnsavedWork();
    expect(readPersistedBoardOperatorNotes(storage).a?.note).toBe("new");
    first.clearBoardOperatorNote("a", "new");
    first.flushUnsavedWork();
    second.flushUnsavedWork();
    expect(readPersistedBoardOperatorNotes(storage)).toEqual({
      b: expect.objectContaining({ note: "independent" }),
    });
    first.reset();
    second.reset();
  });

  it("suspends shell retries while recovering via HTTP and backs off failed snapshots", async () => {
    const pending = Promise.withResolvers<never>();
    const fetchShellSnapshot = vi
      .fn<NonNullable<CockpitStoreDependencies["fetchShellSnapshot"]>>()
      .mockReturnValueOnce(pending.promise)
      .mockRejectedValueOnce(new Error("again"))
      .mockResolvedValue({
        schemaVersion: 2,
        snapshotSequence: 20,
        projects: [],
        threads: [],
        archivedThreads: [],
      });
    const { createStore, initialize } = makeStoreHarness({ fetchShellSnapshot });
    const store = createStore();
    const ws = await initialize(store);
    syncLaunchShell(ws);
    const subscriptions = () => ws.findRequests("orchestration.subscribeShell");
    const requestId = subscriptions()[0]!.id;
    ws.receiveJson({ _tag: "Chunk", requestId, values: [{ kind: "snapshot-required" }] });
    ws.receiveJson({ _tag: "Exit", requestId, exit: { _tag: "Success" } });
    expect(store.getState().shell.synchronized).toBe(false);
    await vi.advanceTimersByTimeAsync(1000);
    expect(subscriptions()).toHaveLength(1);
    expect(fetchShellSnapshot).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(14_000);
    expect(fetchShellSnapshot.mock.calls[0]![1]?.signal?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(500);
    expect(fetchShellSnapshot).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(999);
    expect(fetchShellSnapshot).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(subscriptions()).toHaveLength(2);
    expect(subscriptions()[1]!.payload.afterSequence).toBe(20);
    pending.reject(new CockpitHttpError({ status: 401, message: "Late" }));
    await vi.advanceTimersByTimeAsync(0);
    expect(store.getState().authStatus).toBe("authenticated");
    expect(store.getState().shell.synchronized).toBe(false);
    ws.receiveJson({
      _tag: "Chunk",
      requestId: subscriptions()[1]!.id,
      values: [{ kind: "synchronized" }],
    });
    expect(store.getState().shell.synchronized).toBe(true);
    expect(store.getState().lastError).toBeNull();
    store.getState().reset();
  });

  it("resumes from a certified filtered replay and keeps naming its project identities", async () => {
    const fetchShellSnapshot = vi
      .fn<NonNullable<CockpitStoreDependencies["fetchShellSnapshot"]>>()
      .mockResolvedValue({
        schemaVersion: 2,
        snapshotSequence: 20,
        projects: [],
        threads: [],
        archivedThreads: [],
        projectIdentities: "digest",
      });
    const { createStore, initialize } = makeStoreHarness({ fetchShellSnapshot });
    const store = createStore();
    const ws = await initialize(store);
    const subscriptions = () => ws.findRequests("orchestration.subscribeShell");
    const receive = (values: ReadonlyArray<Record<string, unknown>>) =>
      ws.receiveJson({ _tag: "Chunk", requestId: subscriptions().at(-1)!.id, values });
    receive([{ kind: "snapshot-required" }]);
    await vi.advanceTimersByTimeAsync(0);
    expect(subscriptions().at(-1)!.payload).toMatchObject({
      afterSequence: 20,
      knownProjectIdentities: "digest",
    });
    receive([{ kind: "synchronized", throughSequence: 900 }]);
    expect(store.getState().shell).toMatchObject({ cursor: 900, synchronized: true });

    ws.receiveJson({
      _tag: "Exit",
      requestId: subscriptions().at(-1)!.id,
      exit: { _tag: "Success" },
    });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(subscriptions()).toHaveLength(3);
    expect(subscriptions().at(-1)!.payload).toMatchObject({
      afterSequence: 900,
      knownProjectIdentities: "digest",
    });
    store.getState().reset();
  });

  it("keeps a manual selection when a pending thread link resolves", async () => {
    const pending = Promise.withResolvers<Response>();
    const fetch = vi.spyOn(globalThis, "fetch").mockReturnValue(pending.promise);
    const { createStore, initialize } = makeStoreHarness();
    const store = createStore();
    try {
      const ws = await initialize(store);
      syncLaunchShell(ws);
      store.getState().openThreadLink("old");
      expect(fetch).toHaveBeenCalledOnce();
      store.getState().selectThread("manual");
      pending.resolve(
        Response.json({ snapshotSequence: 10, projection: makeCommandProjection("old") }),
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(store.getState().activeThreadId).toBe("manual");
    } finally {
      fetch.mockRestore();
      store.getState().reset();
    }
  });

  it.each(["link", "history", "upload"])(
    "ignores a late %s 401 after signing back in",
    async (source) => {
      const pending = Promise.withResolvers<never>();
      const { createStore, initialize, sockets } = makeStoreHarness({
        signInWithToken: async () => ({ authenticated: true, mode: "local" }),
        fetchThreadHistory: () => pending.promise,
        uploadAttachmentFile: () => pending.promise,
      });
      const store = createStore();
      const fetch = vi.spyOn(globalThis, "fetch").mockReturnValue(pending.promise);
      try {
        const ws = await initialize(store);
        syncLaunchShell(ws);
        store.getState().selectThread("manual");
        let request: Promise<unknown> | undefined;
        if (source === "history") {
          store.setState((s) => ({
            activeThread: { ...s.activeThread, hasMoreHistory: true, historyCursor: "older" },
          }));
          request = store.getState().loadOlderHistory();
        } else if (source === "upload") {
          request = store.getState().uploadAttachment("manual", new File(["a"], "a.txt"));
          ws.receiveJson({
            _tag: "Exit",
            requestId: ws.findRequests("attachments.createUploadUrl")[0]!.id,
            exit: { _tag: "Success", value: { attachmentId: "a", relativeUrl: "/upload" } },
          });
          await vi.advanceTimersByTimeAsync(0);
        } else {
          store.getState().openThreadLink("old");
          expect(fetch).toHaveBeenCalledOnce();
        }
        ws.dropConnection(4401);
        await store.getState().signInWithToken("token");
        const next = sockets.at(-1)!;
        next.open();
        syncLaunchShell(next);
        const failure = new CockpitHttpError({ status: 401, message: "Expired" });
        pending.reject(failure);
        if (request) await expect(request).rejects.toBe(failure);
        await vi.advanceTimersByTimeAsync(0);
        expect(store.getState().authStatus).toBe("authenticated");
        expect(store.getState().activeThreadId).toBe("manual");
        expect(store.getState().activeThread.loadingOlderHistory).toBe(false);
        expect(next.readyState).toBe(1);
      } finally {
        fetch.mockRestore();
        store.getState().reset();
      }
    },
  );

  it("keeps live updates and removals ahead of stale rows in the same settled page", async () => {
    const { createStore, initialize } = makeStoreHarness();
    const store = createStore();
    const ws = await initialize(store);
    const requestId = ws.findRequests("orchestration.subscribeShell")[0]!.id;
    const older = (id: string) =>
      makeThreadShell(id, { settledOverride: "settled", settledAt: "2026-10-01T00:00:00.000Z" });
    ws.receiveJson({
      _tag: "Chunk",
      requestId,
      values: [
        {
          kind: "snapshot",
          snapshot: {
            schemaVersion: 2,
            snapshotSequence: 100,
            projects: [],
            threads: [],
            archivedThreads: [],
            olderSettled: {
              before: T0,
              asOfSequence: 100,
              counts: [{ projectId: "proj-1", count: 3 }],
            },
          },
        },
      ],
    });
    const load = store.getState().loadOlderSettledThreads();
    ws.receiveJson({
      _tag: "Chunk",
      requestId,
      values: [
        { kind: "thread.removed", location: "active", sequence: 102, threadId: "gone" },
        {
          kind: "thread.updated",
          location: "active",
          sequence: 103,
          thread: makeThreadShell("changed", { title: "newer" }),
        },
      ],
    });
    ws.receiveJson({
      _tag: "Exit",
      requestId: ws.findRequests("orchestration.getOlderSettledThreads")[0]!.id,
      exit: {
        _tag: "Success",
        value: {
          snapshotSequence: 101,
          threads: ["gone", "changed", "untouched"].map(older),
          counts: [],
          nextCursor: null,
        },
      },
    });
    await load;
    const { threadsById, olderSettledCursor } = store.getState().shell;
    expect(threadsById.gone).toBeUndefined();
    expect(threadsById.changed?.title).toBe("newer");
    expect(threadsById.untouched).toBeDefined();
    expect(olderSettledCursor).toBeNull();
    store.getState().reset();
  });

  it.each([false, true])(
    "dispatches a single manual continuation without a follow-up queue.resume (reset: %s)",
    async (reset) => {
      const store = makeStoreHarness().createStore();
      const threadId = "background";
      const source = makeActiveRun(threadId, "stopped");
      const projection = makeProjection(
        threadId,
        {
          runs: [
            { ...source, status: "interrupted" },
            { ...source, id: "held", ordinal: 2, status: "queued", queueHeld: true },
          ],
        },
        CODEX_SOL_THREAD,
      );
      const accepted = Promise.withResolvers<{ sequence: number }>();
      const dispatchCommand = vi.fn().mockReturnValueOnce(accepted.promise);
      const background = { ...store.getState().activeThread, threadId, projection };
      store.setState({
        activeThreadId: "foreground",
        rootThreadsById: { [threadId]: background },
        dispatchCommand,
      });
      const input = { ...projection.thread, threadId, sourceRunId: source.id };
      const pending = store.getState().resumeStoppedRun(input);
      await store.getState().resumeStoppedRun(input);
      expect(dispatchCommand).toHaveBeenCalledOnce();
      expect(dispatchCommand).toHaveBeenCalledWith(
        expect.objectContaining({
          threadId,
          type: "message.dispatch",
          manualContinuationOfRunId: source.id,
          text: "",
          attachments: [],
          createdBy: "user",
          modelSelection: projection.thread.modelSelection,
          messageId: expect.stringMatching(/^msg-/u),
          dispatchMode: { type: "start_immediately" },
        }),
      );
      if (reset) {
        store.getState().reset();
        store.setState({ rootThreadsById: { [threadId]: background }, dispatchCommand });
      }
      accepted.resolve({ sequence: 1 });
      await pending;
      expect(dispatchCommand).toHaveBeenCalledOnce();
      expect(store.getState().resumingThreads.size).toBe(0);
      store.getState().reset();
    },
  );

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

  it.each([false, true])("shares pending auth bootstrap (reset: %s)", async (reset) => {
    const session = { authenticated: true, mode: "local" } as const;
    const bootstrap = Promise.withResolvers<typeof session>();
    const bootstrapLocalAuth = vi.fn(() => bootstrap.promise);
    const webSocketFactory = vi.fn(() => new FakeWebSocket());
    const store = createCockpitStore({
      storage: makeMemoryStorage(),
      bootstrapLocalAuth,
      createRpcClient: socketRpcClient(webSocketFactory),
    });

    const first = store.getState().initialize();
    const second = store.getState().initialize();
    expect(second).toBe(first);
    expect(bootstrapLocalAuth).toHaveBeenCalledOnce();
    if (reset) {
      store.getState().setFreshContext("thread-1", Symbol());
      store.getState().reset();
      expect(store.getState().freshContextByThreadId.size).toBe(0);
    }
    bootstrap.resolve(session);
    await Promise.all([first, second]);

    expect(store.getState().authStatus).toBe(reset ? "unknown" : "authenticated");
    expect(webSocketFactory).toHaveBeenCalledTimes(reset ? 0 : 1);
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

  it("bootstraps auth, subscribes config/shell/thread, syncs document.title, and handles view=work + history + command output + worktree setup", async () => {
    const titles: string[] = [];
    const storage = makeMemoryStorage();

    const fetchThreadHistory = vi.fn(
      async (_threadId: string, params: { readonly view?: string }) => {
        if (params.view === "work") {
          return {
            snapshotSequence: 10,
            items: [
              {
                position: 0,
                visibility: "local" as const,
                sourceThreadId: "thread-1",
                sourceItemId: "cmd-work-2",
                item: makeCmd("cmd-work-2", 11),
              },
            ],
            nextCursor: null,
            hasMoreHistory: false,
          };
        }
        return {
          snapshotSequence: 10,
          items: [
            {
              position: 0,
              visibility: "local" as const,
              sourceThreadId: "thread-1",
              sourceItemId: "cmd-older",
              item: makeCmd("cmd-older", 1),
            },
          ],
          nextCursor: null,
          hasMoreHistory: false,
        };
      },
    );

    const uploadAttachmentFile = vi.fn(async () => undefined);

    const { createStore, sockets } = makeStoreHarness({
      bootstrapLocalAuth: vi.fn(async () => ({
        authenticated: true,
        mode: "local" as const,
        environmentId: "env-local",
      })),
      fetchThreadHistory,
      uploadAttachmentFile,
      storage,
      setDocumentTitle: (title) => titles.push(title),
      fetchAuthSession,
    });
    const store = createStore();

    await store.getState().initialize();
    expect(store.getState().authStatus).toBe("authenticated");
    expect(sockets).toHaveLength(1);

    const ws = sockets[0]!;
    ws.open();
    expect(store.getState().connectionState).toBe("connected");

    // Server config snapshot + delta stream.
    const cfgReq = ws.findRequests("subscribeServerConfig")[0]!;
    expect(cfgReq.payload).toEqual({ providerStatusDeltas: true });
    const config: WireServerConfig = {
      environment: {
        environmentId: "env-local",
        label: "Local",
        platform: { os: "linux", arch: "x64" },
        serverVersion: "0.1.0",
        capabilities: {},
      },
      auth: {
        policy: "loopback-browser",
        bootstrapMethods: ["one-time-token"],
        sessionMethods: ["browser-session-cookie"],
        sessionCookieName: "hobotnica_session_13873",
      },
      cwd: "/repo",
      settingsPath: "/repo/settings.json",
      providers: [
        makeStoreProvider("codex", "codex"),
        makeStoreProvider("claudeAgent", "claudeAgent"),
      ],
      availableEditors: ["vscode"],
      observability: {
        logsDirectoryPath: "/tmp",
        localTracingEnabled: true,
        otlpTracesEnabled: false,
        otlpMetricsEnabled: false,
        otlpLogsEnabled: false,
      },
      settings: { defaultRuntimeMode: "full-access" } as unknown as WireServerSettings,
    };
    ws.receiveJson({
      _tag: "Chunk",
      requestId: cfgReq.id,
      values: [{ version: 1, type: "snapshot", config }],
    });
    expect(store.getState().providers).toHaveLength(2);

    // A provider push without modelRefreshError clears that provider's stale refresh error.
    store.setState({ modelRefreshErrors: { codex: "boom", claudeAgent: "nope" } });
    ws.receiveJson({
      _tag: "Chunk",
      requestId: cfgReq.id,
      values: [
        {
          version: 1,
          type: "providerStatusDeltas",
          payload: { providers: [makeStoreProvider("codex", "codex")] },
        },
      ],
    });
    expect(store.getState().modelRefreshErrors).toEqual({ claudeAgent: "nope" });
    ws.receiveJson({
      _tag: "Chunk",
      requestId: cfgReq.id,
      values: [
        {
          version: 1,
          type: "providerStatuses",
          payload: {
            providers: [
              {
                ...makeStoreProvider("claudeAgent", "claudeAgent"),
                modelRefreshError: "still down",
              },
            ],
          },
        },
      ],
    });
    expect(store.getState().modelRefreshErrors).toEqual({ claudeAgent: "nope" });

    // Shell snapshot with pendingOperatorActionCount updates global badge + document.title.
    const shellReq = ws.findRequests("orchestration.subscribeShell")[0]!;
    ws.receiveJson({
      _tag: "Chunk",
      requestId: shellReq.id,
      values: [
        {
          kind: "snapshot",
          snapshot: {
            schemaVersion: 2,
            snapshotSequence: 20,
            projects: [],
            threads: [makeThreadShell("thread-1", { pendingOperatorActionCount: 3 })],
            archivedThreads: [],
          },
        },
      ],
    });
    expect(store.getState().globalNeedsYouCount).toBe(3);
    expect(titles.at(-1)).toBe("(3) Хоботница");

    store.getState().selectThread("thread-1");
    const threadReq = ws.findRequests("orchestration.subscribeThread")[0]!;
    expect(threadReq.payload).toEqual({
      threadId: "thread-1",
      requestCompletionMarker: true,
      acceptBoundedSnapshot: true,
      acceptDeferredWork: true,
      acceptRunLedgerUpdates: true,
      acceptCompactTurnItems: true,
      acceptDedupedBodies: true,
      acceptCompactIds: true,
    });

    const anchor = makeCmd("cmd-anchor", 10, {
      deferredWork: { cursor: "work-cursor-1", itemCount: 2, lastOrdinal: 11 },
    });
    const projection = makeCommandProjection("thread-1");
    ws.receiveJson({
      _tag: "Chunk",
      requestId: threadReq.id,
      values: [
        {
          kind: "snapshot",
          snapshotSequence: 10,
          historyCursor: "hist-cur-1",
          hasMoreHistory: true,
          latestLocalTurnOrdinal: 10,
          ids: ["thread-1", anchor.id, anchor.runId],
          turnItemsOmitLocalVisible: true,
          projection: {
            ...projection,
            thread: { ...projection.thread, id: 0 },
            visibleTurnItems: [
              {
                position: 0,
                visibility: "local",
                sourceThreadId: 0,
                sourceItemId: 1,
                item: { ...anchor, id: 1, threadId: 0, runId: 2 },
              },
            ],
          },
        },
        { kind: "synchronized" },
      ],
    });
    expect(store.getState().activeThread.synchronized).toBe(true);
    expect(store.getState().activeThread.projection?.turnItems).toEqual([anchor]);

    // A live run-ledger frame replaces both ledgers without advancing the event cursor.
    const liveLedger = {
      runs: 2,
      wallMs: 5_000,
      turnCount: null,
      inputTokens: 100,
      cachedInputTokens: null,
      outputTokens: 10,
      usageStatus: "complete" as const,
      pausedCount: 1,
      ackRuns: 0,
    };
    ws.receiveJson({
      _tag: "Chunk",
      requestId: threadReq.id,
      values: [
        {
          kind: "run-ledger",
          runLedger: liveLedger,
          waveRunLedgers: { "run-1:wave-0": liveLedger },
        },
      ],
    });
    expect(store.getState().activeThread.projection?.runLedger).toEqual(liveLedger);
    expect(store.getState().activeThread.projection?.waveRunLedgers).toEqual({
      "run-1:wave-0": liveLedger,
    });
    expect(store.getState().activeThread.lastSequence).toBe(10);

    await store.getState().loadOlderHistory();
    await store.getState().expandDeferredWork("work-cursor-1");
    expect(
      store.getState().activeThread.projection?.visibleTurnItems.map((row) => row.sourceItemId),
    ).toEqual(["cmd-older", "cmd-anchor", "cmd-work-2"]);
    expect(fetchThreadHistory).toHaveBeenCalledWith("thread-1", {
      cursor: "work-cursor-1",
      throughEntryId: "cmd-anchor",
      view: "work",
    });

    // Live command output follows expanded surfaces, including a shared parent row across forks.
    store.getState().subscribeCommandOutput("thread-1", "cmd-anchor");
    const cmdOutReq = ws.findRequests("orchestration.subscribeCommandOutput")[0]!;
    ws.receiveJson({
      _tag: "Chunk",
      requestId: cmdOutReq.id,
      values: [
        { kind: "replace", text: "line 1\n", truncated: false, running: true },
        { kind: "append", text: "line 2\n", truncated: false, running: false },
      ],
    });
    expect(
      store.getState().commandOutputsByItemId[commandOutputKey("thread-1", "cmd-anchor")],
    ).toEqual({
      itemId: "cmd-anchor",
      threadId: "thread-1",
      text: "line 1\nline 2\n",
      truncated: false,
      running: false,
    });

    // Attachment upload uses createUploadUrl -> uploadAttachmentFile (204).
    const file = new File([new Uint8Array([1, 2, 3])], "shot.png", { type: "image/png" });
    const uploadPromise = store.getState().uploadAttachment("thread-1", file);
    const uploadReq = ws.findRequests("attachments.createUploadUrl")[0]!;
    ws.receiveJson({
      _tag: "Exit",
      requestId: uploadReq.id,
      exit: {
        _tag: "Success",
        value: {
          attachmentId: "att-99",
          relativeUrl: "/api/attachments/upload/tok-99",
          expiresAt: 1_900_000_000_000,
        },
      },
    });
    await expect(uploadPromise).resolves.toEqual({
      type: "image",
      id: "att-99",
      name: "shot.png",
      mimeType: "image/png",
      sizeBytes: 3,
    });
    expect(uploadAttachmentFile).toHaveBeenCalledWith("/api/attachments/upload/tok-99", file, {
      contentType: "image/png",
    });

    // Folded pasted-text file uploads preserve source: { _tag: "pasted-text" }.
    const pastedFile = new File(["long paste"], "pasted-text-1.txt", { type: "text/plain" });
    const pastedPromise = store
      .getState()
      .uploadAttachment("thread-1", pastedFile, { source: { _tag: "pasted-text" } });
    const pastedReq = ws.findRequests("attachments.createUploadUrl")[1]!;
    ws.receiveJson({
      _tag: "Exit",
      requestId: pastedReq.id,
      exit: {
        _tag: "Success",
        value: {
          attachmentId: "att-100",
          relativeUrl: "/api/attachments/upload/tok-100",
          expiresAt: 1_900_000_000_000,
        },
      },
    });
    await expect(pastedPromise).resolves.toEqual({
      type: "file",
      id: "att-100",
      name: "pasted-text-1.txt",
      mimeType: "text/plain",
      sizeBytes: 10,
      source: { _tag: "pasted-text" },
    });

    // launchThread with worktree auto-subscribes orchestration.subscribeWorktreeSetup.
    const launchPromise = store.getState().launchThread({
      commandId: "cmd-launch-1",
      projectId: "proj-1",
      title: "Worktree thread",
      modelSelection: { instanceId: "codex", model: "gpt-6.1-sol" },
      runtimeMode: "full-access",
      interactionMode: "default",
      workspaceStrategy: { type: "worktree", baseRef: "origin/main" },
    });
    const launchReq = ws.findRequests("orchestration.launchThread")[0]!;
    ws.receiveJson({
      _tag: "Exit",
      requestId: launchReq.id,
      exit: {
        _tag: "Success",
        value: {
          threadId: "thread-wt-2",
          projection: makeCommandProjection("thread-wt-2"),
          resumed: false,
        },
      },
    });
    await launchPromise;
    expect(store.getState().activeThreadId).toBe("thread-wt-2");
    expect(
      store.getState().commandOutputsByItemId[commandOutputKey("thread-1", "cmd-anchor")]?.text,
    ).toBe("line 1\nline 2\n");
    store.getState().unsubscribeCommandOutput("thread-1", "cmd-anchor");
    expect(store.getState().commandOutputsByItemId).toEqual({});
    const wtReq = ws.findRequests("orchestration.subscribeWorktreeSetup")[0]!;
    expect(wtReq.payload).toEqual({ threadId: "thread-wt-2" });
    ws.receiveJson({
      _tag: "Chunk",
      requestId: wtReq.id,
      values: [
        {
          threadId: "thread-wt-2",
          phase: "running",
          startedAt: T0,
          endedAt: null,
          branch: "wt-branch",
          baseRef: "origin/main",
          worktreePath: "/tmp/wt-2",
          setupScript: null,
          stages: [],
          error: null,
          sequence: 1,
        },
      ],
    });
    const running = store.getState().worktreeSetupByThreadId["thread-wt-2"];
    expect(running?.phase).toBe("running");
    ws.receiveJson({
      _tag: "Chunk",
      requestId: wtReq.id,
      values: [{ ...running, phase: "done", endedAt: T0, sequence: 2 }],
    });
    expect(store.getState().worktreeSetupByThreadId["thread-wt-2"]?.phase).toBe("done");
    store.getState().selectThread("thread-1");
    expect(store.getState().worktreeSetupByThreadId["thread-wt-2"]).toBeUndefined();

    store.getState().reset();
    expect(store.getState().authStatus).toBe("unknown");
    expect(store.getState().connectionState).toBe("idle");
    expect(titles.at(-1)).toBe("Хоботница");
  });

  it.each(["reconnect", "reload"])("replays a pending launch once after %s", async (recovery) => {
    const { createStore, initialize, sockets, storage } = makeLaunchHarness();
    let store = createStore();
    let ws = await initialize(store);
    syncLaunchShell(ws);

    const accepted = new Map<string, unknown>();
    const launch = store.getState().launchThread({
      ...launchInput,
      workspaceStrategy: { type: "worktree", baseRef: "main" },
    });
    const rejected = expect(launch).rejects.toMatchObject({ kind: "timeout" });
    const pending = store.getState().pendingLaunch!;
    const threadId = pending.input.threadId;
    const recordRequests = (socket: FakeWebSocket) => {
      for (const request of socket.findRequests("orchestration.launchThread")) {
        const id = String(request.payload.commandId);
        if (!accepted.has(id)) accepted.set(id, request.payload);
        expect(request.payload).toEqual(accepted.get(id));
      }
    };
    recordRequests(ws);
    if (recovery === "reconnect") {
      ws.dropConnection();
      await vi.advanceTimersByTimeAsync(15_000);
      await rejected;
      ws = sockets[1]!;
      ws.open();
    } else {
      await vi.advanceTimersByTimeAsync(90_000);
      await rejected;
      recordRequests(ws);
      expect(ws.findRequests("orchestration.launchThread")).toHaveLength(3);
      expect(storage.length).toBe(0);
      store.getState().reset();
      store = createStore();
      expect(store.getState().pendingLaunch).toEqual({ ...pending, mayHaveCommitted: true });
      ws = await initialize(store);
    }
    expect(store.getState().pendingLaunch).toEqual({ ...pending, mayHaveCommitted: true });
    expect(ws.findRequests("orchestration.launchThread")).toHaveLength(0);
    syncLaunchShell(ws, threadId);
    syncLaunchShell(ws, threadId);
    expect(ws.findRequests("orchestration.launchThread")).toHaveLength(1);
    recordRequests(ws);
    expect(accepted.size).toBe(1);
    const replay = ws.findRequests("orchestration.launchThread")[0]!;
    ws.receiveJson({
      _tag: "Exit",
      requestId: replay.id,
      exit: {
        _tag: "Success",
        value: { threadId, resumed: true, projection: makeCommandProjection(threadId) },
      },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(store.getState().activeThreadId).toBe(threadId);
    expect(store.getState().pendingLaunch).toBeNull();
    expect(createStore().getState().pendingLaunch).toBeNull();
    const setup = ws.findRequests("orchestration.subscribeWorktreeSetup")[0]!;
    ws.receiveJson({ _tag: "Chunk", requestId: setup.id, values: [null] });
    expect(ws.sentFrames).toContainEqual({ _tag: "Interrupt", requestId: setup.id });
    expect(store.getState().worktreeSetupByThreadId).not.toHaveProperty(threadId);
    store.getState().reset();
  });

  it.each([
    { operation: "provision-worktree" },
    { operation: "validate-branch" },
    { operation: "claim-attachments" },
    { operation: "read-receipt" },
    { cause: { name: "ThreadLaunchBaseRefError" } },
  ])("drops launch identity after a definite pre-acceptance failure: %j", async (errorDetails) => {
    const { createStore, initialize } = makeLaunchHarness();
    const store = createStore();
    const ws = await initialize(store);
    const attempt = store.getState().launchThread(launchInput);
    const first = store.getState().pendingLaunch!;
    failLaunch(ws, errorDetails);
    await expect(attempt).rejects.toMatchObject({ kind: "fail" });
    expect(store.getState().pendingLaunch).toBeNull();

    const retry = store.getState().launchThread(launchInput);
    const second = store.getState().pendingLaunch!;
    expect(second.input.commandId).not.toBe(first.input.commandId);
    expect(second.input.threadId).not.toBe(first.input.threadId);
    expect(second.input.initialMessage?.messageId).not.toBe(first.input.initialMessage?.messageId);
    failLaunch(ws, errorDetails);
    await expect(retry).rejects.toMatchObject({ kind: "fail" });
    store.getState().reset();
  });

  it("does not replay a first launch rejected by a disabled provider on reconnect", async () => {
    const { createStore, initialize, sockets } = makeLaunchHarness();
    const store = createStore();
    const ws = await initialize(store);
    syncLaunchShell(ws);
    const attempt = store.getState().launchThread(launchInput);
    failLaunch(ws, {
      operation: "validate-provider",
      cause: { _tag: "ThreadManagementProviderInstanceDisabledError" },
    });
    await expect(attempt).rejects.toMatchObject({ kind: "fail" });
    expect(store.getState().pendingLaunch).toBeNull();
    ws.dropConnection();
    await vi.advanceTimersByTimeAsync(15_000);
    const reconnected = sockets.at(-1)!;
    expect(reconnected).not.toBe(ws);
    reconnected.open();
    syncLaunchShell(reconnected);
    expect(reconnected.findRequests("orchestration.launchThread")).toHaveLength(0);
    store.getState().reset();
  });

  it.each(["read-receipt", "resolve-project"])(
    "keeps the original IDs when a retry fails at %s",
    async (operation) => {
      const { createStore, initialize } = makeLaunchHarness();
      const store = createStore();
      const ws = await initialize(store);
      const attempt = store.getState().launchThread(launchInput);
      const timedOut = expect(attempt).rejects.toMatchObject({ kind: "timeout" });
      const original = store.getState().pendingLaunch!;
      expect(original.mayHaveCommitted).toBe(false);
      await vi.advanceTimersByTimeAsync(90_000);
      await timedOut;
      const retry = store.getState().launchThread(launchInput);
      expect(ws.findRequests("orchestration.launchThread").at(-1)?.payload).toEqual(original.input);
      failLaunch(ws, { operation });
      await expect(retry).rejects.toMatchObject({ kind: "fail" });
      expect(store.getState().pendingLaunch).toEqual({ ...original, mayHaveCommitted: true });
      const third = store.getState().launchThread(launchInput);
      expect(ws.findRequests("orchestration.launchThread").at(-1)?.payload).toEqual(original.input);
      finishLaunch(ws, true);
      await third;
      store.getState().reset();
    },
  );

  it("remembers an ambiguous transport attempt before the RPC client retries internally", async () => {
    const { createStore, initialize } = makeLaunchHarness();
    const store = createStore();
    const ws = await initialize(store);
    const attempt = store.getState().launchThread(launchInput);
    const original = store.getState().pendingLaunch!;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(ws.findRequests("orchestration.launchThread")).toHaveLength(2);
    failLaunch(ws, { operation: "read-receipt" });
    await expect(attempt).rejects.toMatchObject({ kind: "fail" });
    expect(store.getState().pendingLaunch).toEqual({ ...original, mayHaveCommitted: true });
    const replay = store.getState().launchThread(launchInput);
    finishLaunch(ws, true);
    await replay;
    store.getState().reset();
  });

  it("resubmits the original input for a matching draft after an ambiguous failure", async () => {
    const { createStore, initialize } = makeLaunchHarness();
    const store = createStore();
    const ws = await initialize(store);
    const attempt = store.getState().launchThread({
      ...launchInput,
      initialMessage: { ...launchInput.initialMessage, suppressedRosterIds: ["two", "one"] },
    });
    const first = ws.findRequests("orchestration.launchThread")[0]!.payload;
    failLaunch(ws, { operation: "release-run" });
    await expect(attempt).rejects.toMatchObject({ kind: "fail" });
    expect(store.getState().pendingLaunch?.input).toEqual(first);
    const retry = store.getState().launchThread({
      ...launchInput,
      initialMessage: { ...launchInput.initialMessage, suppressedRosterIds: ["one", "two"] },
    });
    const replay = ws.findRequests("orchestration.launchThread")[1]!;
    expect(replay.payload).toEqual(first);
    ws.receiveJson({
      _tag: "Exit",
      requestId: replay.id,
      exit: { _tag: "Success", value: { threadId: first.threadId, resumed: true } },
    });
    await retry;
    expect(store.getState().pendingLaunch).toBeNull();
    store.getState().reset();
  });

  it.each(["visible", "accepted", "unsent"])(
    "reconciles an edited launch when the original is %s",
    async (original) => {
      const { createStore, initialize } = makeLaunchHarness();
      const store = createStore();
      const ws = await initialize(store);
      syncLaunchShell(ws);
      store.getState().setNewThreadDraftProjectId(launchInput.projectId);
      store.getState().updateThreadDraft("__draft__", () => launchInput.initialMessage);
      const attempt = store.getState().launchThread(launchInput);
      const timedOut = expect(attempt).rejects.toMatchObject({ kind: "timeout" });
      const prior = store.getState().pendingLaunch!;
      const accepted = new Map<string, unknown>();
      if (original !== "unsent") accepted.set(prior.input.commandId, prior.input.initialMessage);
      await vi.advanceTimersByTimeAsync(90_000);
      await timedOut;
      expect(store.getState().pendingLaunch).toEqual({ ...prior, mayHaveCommitted: true });
      if (original === "visible") syncLaunchShell(ws, prior.input.threadId);

      const editedInput = {
        ...launchInput,
        initialMessage: { ...launchInput.initialMessage, text: "Edited task" },
      };
      store.getState().updateThreadDraft("__draft__", () => editedInput.initialMessage);
      const next = store.getState().launchThread(editedInput);
      const notice = "An earlier launch of this draft already started.";
      if (original === "visible") {
        await expect(next).rejects.toThrow(notice);
        expect(ws.findRequests("orchestration.launchThread")).toHaveLength(3);
      } else {
        const request = ws.findRequests("orchestration.launchThread")[3]!;
        expect(request.payload).toEqual({
          ...prior.input,
          initialMessage: { ...prior.input.initialMessage, text: "Edited task" },
        });
        const resumed = accepted.has(String(request.payload.commandId));
        if (!resumed)
          accepted.set(String(request.payload.commandId), request.payload.initialMessage);
        ws.receiveJson({
          _tag: "Exit",
          requestId: request.id,
          exit: { _tag: "Success", value: { threadId: request.payload.threadId, resumed } },
        });
        if (resumed) await expect(next).rejects.toThrow(notice);
        else await next;
      }
      expect(accepted.size).toBe(1);
      expect(accepted.get(prior.input.commandId)).toMatchObject({
        text: original === "unsent" ? "Edited task" : launchInput.initialMessage.text,
      });
      if (original === "unsent") expect(store.getState().activeThreadId).toBe(prior.input.threadId);
      else {
        expect(store.getState().activeThreadId).toBeNull();
        expect(store.getState().workspace.order).toEqual([null, prior.input.threadId]);
        expect(store.getState().rootThreadsById[prior.input.threadId]?.threadId).toBe(
          prior.input.threadId,
        );
      }
      expect(store.getState().lastError).toBe(original === "unsent" ? null : notice);
      expect(store.getState().pendingLaunch).toBeNull();
      expect(store.getState().draftsByThreadId["__draft__"]?.text).toBe(
        original === "unsent" ? undefined : "Edited task",
      );
      store.getState().reset();
    },
  );

  it.each([
    { sameProject: false, sameAttachment: true },
    { sameProject: true, sameAttachment: false },
    { sameProject: false, sameAttachment: false },
    { sameProject: true, sameAttachment: true },
  ])(
    "clears only the matching draft after replay ($sameProject, $sameAttachment)",
    async ({ sameProject, sameAttachment }) => {
      const { createStore, initialize } = makeLaunchHarness();
      const store = createStore();
      const ws = await initialize(store);
      const attachment = {
        type: "image",
        id: "att-1",
        name: "shot.png",
        mimeType: "image/png",
        sizeBytes: 3,
      } as const;
      const initialMessage = { text: "hello", attachments: [attachment] };
      store.getState().setNewThreadDraftProjectId(launchInput.projectId);
      store.getState().updateThreadDraft("__draft__", () => initialMessage);
      const attempt = store.getState().launchThread({ ...launchInput, initialMessage });
      failLaunch(ws, { operation: "dispatch-message" });
      await expect(attempt).rejects.toMatchObject({ kind: "fail" });

      const currentDraft = {
        ...initialMessage,
        attachments: [{ ...attachment, id: sameAttachment ? "att-1" : "att-2" }],
      };
      store.getState().setNewThreadDraftProjectId(sameProject ? launchInput.projectId : "proj-2");
      store.getState().updateThreadDraft("__draft__", () => currentDraft);
      syncLaunchShell(ws);
      expect(ws.findRequests("orchestration.launchThread")).toHaveLength(2);
      finishLaunch(ws, true);
      await vi.advanceTimersByTimeAsync(0);
      expect(store.getState().pendingLaunch).toBeNull();
      if (sameProject && sameAttachment) {
        expect(store.getState().draftsByThreadId["__draft__"]).toBeUndefined();
      } else {
        expect(store.getState().draftsByThreadId["__draft__"]).toMatchObject(currentDraft);
      }
      store.getState().reset();
    },
  );

  it("keeps an ambiguous launch isolated when launching in another project", async () => {
    const { createStore, initialize } = makeLaunchHarness();
    const store = createStore();
    const ws = await initialize(store);
    const attempt = store.getState().launchThread(launchInput);
    const original = store.getState().pendingLaunch!;
    failLaunch(ws, { operation: "dispatch-message" });
    await expect(attempt).rejects.toMatchObject({ kind: "fail" });

    const other = store.getState().launchThread({ ...launchInput, projectId: "proj-2" });
    const request = ws.findRequests("orchestration.launchThread").at(-1)!;
    expect(request.payload.projectId).toBe("proj-2");
    expect(request.payload.commandId).not.toBe(original.input.commandId);
    expect(request.payload.threadId).not.toBe(original.input.threadId);
    finishLaunch(ws, false);
    await other;
    expect(store.getState().pendingLaunch).toEqual({ ...original, mayHaveCommitted: true });
    expect(createStore().getState().pendingLaunch).toEqual(store.getState().pendingLaunch);

    const retry = store.getState().launchThread(launchInput);
    expect(ws.findRequests("orchestration.launchThread").at(-1)?.payload).toEqual(original.input);
    finishLaunch(ws, true);
    await retry;
    store.getState().reset();
  });

  async function replayAfterReconnect(
    sockets: FakeWebSocket[],
    ws: FakeWebSocket,
    rejected: Promise<unknown>,
  ) {
    ws.dropConnection();
    await vi.advanceTimersByTimeAsync(15_000);
    await rejected;
    const next = sockets.at(-1)!;
    next.open();
    syncLaunchShell(next);
    return next;
  }

  it.each(["submit", "replay"])(
    "binds a draft launch to the draft slot after focus moves mid-launch (%s)",
    async (mode) => {
      const { createStore, initialize, sockets } = makeLaunchHarness();
      const store = createStore();
      let ws = await initialize(store);
      syncLaunchShell(ws);
      store.getState().setNewThreadDraftProjectId(launchInput.projectId);
      store.getState().updateThreadDraft("__draft__", () => launchInput.initialMessage);
      const launch = store.getState().launchThread(launchInput);
      const threadId = store.getState().pendingLaunch!.input.threadId;
      store.getState().openThreadBeside("live");
      expect(store.getState().workspace.order).toEqual([null, "live"]);
      if (mode === "replay") {
        ws = await replayAfterReconnect(
          sockets,
          ws,
          expect(launch).rejects.toMatchObject({ kind: "timeout" }),
        );
        finishLaunch(ws, true);
        await vi.advanceTimersByTimeAsync(0);
      } else {
        finishLaunch(ws, false);
        await launch;
      }
      expect(store.getState().workspace.order).toEqual([threadId, "live"]);
      expect(store.getState().rootThreadsById[threadId]?.threadId).toBe(threadId);
      expect(store.getState().activeThreadId).toBe("live");
      expect(store.getState().draftsByThreadId["__draft__"]).toBeUndefined();
      expect(store.getState().pendingLaunch).toBeNull();
      store.getState().reset();
    },
  );

  it("does not steal the keyboard or prompt when a delayed launch completes with three new panes", async () => {
    const { createStore, initialize } = makeLaunchHarness();
    const store = createStore();
    const ws = await initialize(store);
    syncLaunchShell(ws);
    const state = store.getState();
    state.setNewThreadDraftProjectId(launchInput.projectId);
    state.updateThreadDraft("__draft__", () => launchInput.initialMessage);
    const attempt = state.launchThread(launchInput);
    state.selectThread("one");
    state.openThreadBeside("two");
    state.openThreadBeside("three");
    state.toggleFocus();
    state.setActiveLens("grid");
    finishLaunch(ws, false);
    await attempt;
    expect(store.getState().workspace).toMatchObject({
      order: ["one", "two", "three"],
      focus: true,
      replacement: null,
    });
    expect(store.getState().activeThreadId).toBe("three");
    expect(store.getState().activeLens).toBe("grid");
    expect(store.getState().draftsByThreadId["__draft__"]).toBeUndefined();
    store.getState().reset();
  });

  it.each(["live", "replay", "different project"] as const)(
    "keeps a new empty draft when a %s launch settles",
    async (mode) => {
      const { createStore, initialize, sockets } = makeLaunchHarness();
      const store = createStore();
      let ws = await initialize(store);
      syncLaunchShell(ws);
      const state = store.getState();
      state.selectThread("alpha");
      if (mode === "different project") {
        state.openThreadBeside(null);
        state.setNewThreadDraftProjectId(launchInput.projectId);
        state.updateThreadDraft("__draft__", () => launchInput.initialMessage);
      }
      const launch = state.launchThread(launchInput);
      const threadId = store.getState().pendingLaunch!.input.threadId;
      if (mode === "different project") state.clearThreadDraft("__draft__");
      else state.openThreadBeside(null);
      state.setNewThreadDraftProjectId("proj-2");
      if (mode === "replay") {
        ws = await replayAfterReconnect(
          sockets,
          ws,
          expect(launch).rejects.toMatchObject({ kind: "timeout" }),
        );
        finishLaunch(ws, true);
        await vi.advanceTimersByTimeAsync(0);
      } else {
        finishLaunch(ws, false);
        await launch;
      }
      expect(store.getState().workspace.order).toEqual(["alpha", null, threadId]);
      expect(store.getState().activeThreadId).toBeNull();
      expect(store.getState().workspace.replacement).toBeNull();
      store.getState().reset();
    },
  );

  it.each(["grid", "triage", "constellation"] as const)(
    "keeps %s open when the draft it covers becomes a thread",
    async (lens) => {
      const { createStore, initialize } = makeLaunchHarness();
      const store = createStore();
      const ws = await initialize(store);
      syncLaunchShell(ws);
      const state = store.getState();
      state.setNewThreadDraftProjectId(launchInput.projectId);
      state.updateThreadDraft("__draft__", () => launchInput.initialMessage);
      const launch = state.launchThread(launchInput);
      const threadId = store.getState().pendingLaunch!.input.threadId;
      state.setActiveLens(lens);
      finishLaunch(ws, false);
      await launch;
      expect(store.getState().activeLens).toBe(lens);
      expect(store.getState().activeThreadId).toBe(threadId);
      expect(store.getState().workspace.order).toEqual([threadId]);
      expect(store.getState().draftsByThreadId["__draft__"]).toBeUndefined();
      store.getState().reset();
    },
  );

  it("keeps a separate draft with the same text as a mission launched from Constellation", async () => {
    const { createStore, initialize } = makeLaunchHarness();
    const store = createStore();
    const ws = await initialize(store);
    syncLaunchShell(ws);
    const state = store.getState();
    state.setNewThreadDraftProjectId(launchInput.projectId);
    state.updateThreadDraft("__draft__", () => launchInput.initialMessage);
    state.setActiveLens("constellation");
    const launch = state.launchThread(launchInput, {
      activeLens: "constellation",
      activeThreadId: null,
    });
    const threadId = store.getState().pendingLaunch!.input.threadId;
    state.setActiveLens("grid");
    finishLaunch(ws, false);
    await launch;
    expect(store.getState().activeLens).toBe("grid");
    expect(store.getState().workspace.order).toEqual([null, threadId]);
    expect(store.getState().activeThreadId).toBeNull();
    expect(store.getState().draftsByThreadId["__draft__"]?.text).toBe(
      launchInput.initialMessage.text,
    );
    store.getState().reset();
  });
  it("opens beside a draft slot that holds newer edits instead of replacing it", async () => {
    const { createStore, initialize } = makeLaunchHarness();
    const store = createStore();
    const ws = await initialize(store);
    syncLaunchShell(ws);
    store.getState().setNewThreadDraftProjectId(launchInput.projectId);
    store.getState().updateThreadDraft("__draft__", () => launchInput.initialMessage);
    const launch = store.getState().launchThread(launchInput);
    const threadId = store.getState().pendingLaunch!.input.threadId;
    store.getState().updateThreadDraft("__draft__", () => ({ text: "Next idea", attachments: [] }));
    finishLaunch(ws, false);
    await launch;
    expect(store.getState().workspace.order).toEqual([null, threadId]);
    expect(store.getState().activeThreadId).toBeNull();
    expect(store.getState().draftsByThreadId["__draft__"]?.text).toBe("Next idea");
    store.getState().reset();
  });

  const draftSource = {
    draft: { text: launchInput.initialMessage.text, attachmentIds: [] },
  } as const;

  async function settleLaunch(
    mode: "submit" | "replay",
    sockets: FakeWebSocket[],
    ws: FakeWebSocket,
    launch: Promise<unknown>,
  ) {
    if (mode === "submit") {
      finishLaunch(ws, false);
      await launch;
      return;
    }
    const next = await replayAfterReconnect(
      sockets,
      ws,
      expect(launch).rejects.toMatchObject({ kind: "timeout" }),
    );
    expect(next.findRequests("orchestration.launchThread").at(-1)?.payload).not.toHaveProperty(
      "draft",
    );
    finishLaunch(next, true);
    await vi.advanceTimersByTimeAsync(0);
  }

  it.each([
    { mode: "submit", edit: "changed", lens: "grid" },
    { mode: "replay", edit: "changed", lens: "triage" },
    { mode: "submit", edit: "cleared", lens: "constellation" },
    { mode: "replay", edit: "cleared", lens: "grid" },
  ] as const)(
    "routes a draft submit by its captured source after the draft is $edit before launch ($mode)",
    async ({ mode, edit, lens }) => {
      const { createStore, initialize, sockets } = makeLaunchHarness();
      const store = createStore();
      const ws = await initialize(store);
      syncLaunchShell(ws);
      const state = store.getState();
      state.setNewThreadDraftProjectId(launchInput.projectId);
      state.updateThreadDraft("__draft__", () => launchInput.initialMessage);
      // The draft changes while the component still awaits refs or Scratch creation.
      if (edit === "changed") {
        state.updateThreadDraft("__draft__", () => ({ text: "Next idea", attachments: [] }));
      } else {
        state.clearThreadDraft("__draft__");
      }
      state.setActiveLens(lens);
      const launch = state.launchThread(launchInput, draftSource);
      const pending = store.getState().pendingLaunch!;
      expect(pending.draft).toEqual(draftSource.draft);
      expect(ws.findRequests("orchestration.launchThread").at(-1)?.payload).toEqual(pending.input);
      expect(pending.input).not.toHaveProperty("draft");
      await settleLaunch(mode, sockets, ws, launch);
      const after = store.getState();
      expect(after.activeLens).toBe(lens);
      expect(after.pendingLaunch).toBeNull();
      if (edit === "changed") {
        expect(after.workspace.order).toEqual([null, pending.input.threadId]);
        expect(after.activeThreadId).toBeNull();
        expect(after.draftsByThreadId["__draft__"]?.text).toBe("Next idea");
      } else {
        expect(after.workspace.order).toEqual([pending.input.threadId]);
        expect(after.draftsByThreadId["__draft__"]).toBeUndefined();
      }
      after.reset();
    },
  );

  it.each([
    { mode: "submit", target: "proj-2" },
    { mode: "replay", target: "proj-2" },
    { mode: "submit", target: null },
    { mode: "replay", target: null },
  ] as const)(
    "keeps the blank draft of $target when the user leaves the submitted project before launch ($mode)",
    async ({ mode, target }) => {
      const { createStore, initialize, sockets } = makeLaunchHarness();
      const store = createStore();
      const ws = await initialize(store);
      syncLaunchShell(ws);
      const state = store.getState();
      state.setNewThreadDraftProjectId(launchInput.projectId);
      state.updateThreadDraft("__draft__", () => launchInput.initialMessage);
      // Another project, or a Scratch workspace not created yet, now owns an emptied draft.
      state.clearThreadDraft("__draft__");
      state.setNewThreadDraftProjectId(target);
      state.setActiveLens("grid");
      const launch = state.launchThread(launchInput, draftSource);
      const threadId = store.getState().pendingLaunch!.input.threadId;
      await settleLaunch(mode, sockets, ws, launch);
      expect(store.getState().workspace.order).toEqual([null, threadId]);
      expect(store.getState().activeThreadId).toBeNull();
      expect(store.getState().activeLens).toBe("grid");
      expect(store.getState().pendingLaunch).toBeNull();
      store.getState().reset();
    },
  );

  it("leaves a draft with the submitted text alone once it moved to an uncreated Scratch workspace", async () => {
    const { createStore, initialize } = makeLaunchHarness();
    const store = createStore();
    const ws = await initialize(store);
    syncLaunchShell(ws);
    const state = store.getState();
    state.setNewThreadDraftProjectId(launchInput.projectId);
    state.updateThreadDraft("__draft__", () => launchInput.initialMessage);
    const launch = state.launchThread(launchInput, draftSource);
    const threadId = store.getState().pendingLaunch!.input.threadId;
    state.setNewThreadDraftProjectId(null);
    finishLaunch(ws, false);
    await launch;
    expect(store.getState().workspace.order).toEqual([null, threadId]);
    expect(store.getState().draftsByThreadId["__draft__"]?.text).toBe(
      launchInput.initialMessage.text,
    );
    store.getState().reset();
  });

  it.each([
    { mode: "replay", panes: ["live"], expected: "beside" },
    { mode: "submit", panes: ["live", "other"], expected: "beside" },
    { mode: "submit", panes: ["live"], expected: "select" },
    { mode: "replay", panes: [null], expected: "draft" },
  ] as const)(
    "never overwrites a live pane for a launch outside the draft ($mode in $panes)",
    async ({ mode, panes, expected }) => {
      const { createStore, initialize, sockets } = makeLaunchHarness();
      const store = createStore();
      let ws = await initialize(store);
      syncLaunchShell(ws);
      store.getState().selectThread(panes[0]);
      for (const pane of panes.slice(1)) store.getState().openThreadBeside(pane);
      store.getState().selectThread(panes[0]);
      const launch = store.getState().launchThread(launchInput);
      const threadId = store.getState().pendingLaunch!.input.threadId;
      if (mode === "replay") {
        ws = await replayAfterReconnect(
          sockets,
          ws,
          expect(launch).rejects.toMatchObject({ kind: "timeout" }),
        );
        finishLaunch(ws, true);
        await vi.advanceTimersByTimeAsync(0);
      } else {
        finishLaunch(ws, false);
        await launch;
      }
      const keep = expected === "beside" && mode === "replay";
      expect(store.getState().activeThreadId).toBe(keep ? panes[0] : threadId);
      expect(store.getState().workspace.order).toContain(threadId);
      if (expected === "beside")
        for (const pane of panes) expect(store.getState().workspace.order).toContain(pane);
      expect(store.getState().pendingLaunch).toBeNull();
      store.getState().reset();
    },
  );

  it.each([false, true])(
    "isolates per-thread draft writes when reversing flush order: %s",
    (reverse) => {
      const storage = makeMemoryStorage();
      const tabA = createCockpitStore({ storage }).getState();
      const tabB = createCockpitStore({ storage }).getState();
      tabA.updateThreadDraft("x", () => ({ text: "first", attachments: [] }));
      tabB.updateThreadDraft("y", () => ({ text: "second", attachments: [] }));
      const tabs = reverse ? [tabB, tabA] : [tabA, tabB];
      for (const tab of tabs) tab.flushUnsavedWork();
      expect(readPersistedDrafts(storage)).toMatchObject({
        x: { text: "first" },
        y: { text: "second" },
      });

      const staleTab = createCockpitStore({ storage }).getState();
      tabA.clearThreadDraft("x");
      staleTab.updateThreadDraft("y", () => ({ text: "edited", attachments: [] }));
      staleTab.flushUnsavedWork();
      expect(readPersistedDrafts(storage)).toMatchObject({ y: { text: "edited" } });
      expect(readPersistedDrafts(storage).x).toBeUndefined();
      for (const tab of [...tabs, staleTab]) tab.reset();
    },
  );

  it("keeps persisted drafts on reset and drops queued writes", () => {
    const storage = makeMemoryStorage();
    const store = createCockpitStore({
      storage,
    });
    const tab = store.getState();
    tab.updateThreadDraft("x", () => ({ text: "persisted", attachments: [] }));
    tab.flushUnsavedWork();
    tab.updateThreadDraft("x", () => ({ text: "unflushed", attachments: [] }));
    tab.reset();
    expect(store.getState().draftsByThreadId).toEqual({});
    tab.clearSubmittedDraft("x", { text: "unflushed", attachmentIds: [] });
    tab.flushUnsavedWork();
    expect(readPersistedDrafts(storage).x?.text).toBe("persisted");
    tab.reset();
  });

  it("does not let sent drafts evict an unfinished draft", () => {
    const storage = makeMemoryStorage();
    const store = createCockpitStore({ storage });
    const tab = store.getState();
    const modelSelection = { instanceId: "codex", model: "gpt-6.1-sol" };
    tab.updateThreadDraft("unfinished", () => ({ text: "keep", attachments: [] }));
    tab.flushUnsavedWork();
    for (let i = 0; i < 100; i += 1) {
      const threadId = `sent-${i}`;
      tab.updateThreadDraft(threadId, () => ({ text: "send", attachments: [], modelSelection }));
      tab.clearSubmittedDraft(threadId, {
        text: "send",
        attachmentIds: [],
        nextModelSelection: modelSelection,
      });
    }
    expect(Object.keys(store.getState().draftsByThreadId)).toEqual(["unfinished"]);
    expect(Object.keys(readPersistedDrafts(storage))).toEqual(["unfinished"]);
    tab.reset();
  });

  it("continues flushing other dirty keys after a quota failure and retries only the failed key", () => {
    const storage = makeMemoryStorage();
    const setItem = storage.setItem.bind(storage);
    const writes = vi.spyOn(storage, "setItem").mockImplementation((key, value) => {
      if (value.includes("too large")) throw new DOMException("quota", "QuotaExceededError");
      setItem(key, value);
    });
    const tab = createCockpitStore({ storage }).getState();
    tab.updateThreadDraft("x", () => ({ text: "too large", attachments: [] }));
    tab.updateThreadDraft("y", () => ({ text: "fits", attachments: [] }));
    tab.flushUnsavedWork();
    expect(readPersistedDrafts(storage).x).toBeUndefined();
    expect(readPersistedDrafts(storage).y?.text).toBe("fits");

    writes.mockClear().mockImplementation(setItem);
    tab.flushUnsavedWork();
    expect(writes).toHaveBeenCalledTimes(1);
    expect(readPersistedDrafts(storage).x?.text).toBe("too large");
    tab.reset();
  });

  it("dispatches commands idempotently across reconnect, clears submitted draft without clobbering concurrent edits, and wires auxiliary RPC actions", async () => {
    const storage = makeMemoryStorage();
    const setItemSpy = vi.spyOn(storage, "setItem");
    const { createStore, initialize, sockets } = makeStoreHarness({
      storage,
    });
    const store = createStore();

    await initialize(store);

    // Seed draft with Claude ultrathink enabled and two attachments; typing is debounced.
    store.getState().updateThreadDraft("thread-1", () => ({
      text: "Think deeply",
      attachments: [
        {
          type: "file",
          id: "att-submitted",
          name: "a.txt",
          mimeType: "text/plain",
          sizeBytes: 10,
        },
      ],
      ultrathink: true,
      modelSelection: {
        instanceId: "claudeAgent",
        model: "claude-opus-5-5",
        options: [{ id: "effort", value: "ultrathink" }],
      },
    }));
    expect(setItemSpy).not.toHaveBeenCalled();

    const dispatchPromise = store.getState().dispatchCommand({
      type: "message.dispatch",
      commandId: "cmd-msg-77",
      createdBy: "user",
      creationSource: "web",
      threadId: "thread-1",
      messageId: "msg-77",
      text: "Think deeply",
      attachments: [],
      modelSelection: {
        instanceId: "claudeAgent",
        model: "claude-opus-5-5",
        options: [{ id: "effort", value: "ultrathink" }],
      },
      dispatchMode: { type: "start_immediately" },
    });

    // Drop socket mid-dispatch -> checkSession returns true -> reconnect -> exact same commandId retried!
    sockets[0]!.dropConnection();
    await Promise.resolve();
    await Promise.resolve();
    vi.advanceTimersByTime(250);
    const ws2 = sockets[1]!;
    ws2.open();
    await Promise.resolve();
    await Promise.resolve();

    const retried = ws2.findRequests("orchestration.dispatchCommand")[0]!;
    expect(retried.payload.commandId).toBe("cmd-msg-77");
    ws2.receiveJson({
      _tag: "Exit",
      requestId: retried.id,
      exit: { _tag: "Success", value: { sequence: 12 } },
    });
    await expect(dispatchPromise).resolves.toEqual({ sequence: 12 });

    // dispatchCommand does NOT blindly wipe the draft; Composer calls clearSubmittedDraft atomically.
    expect(store.getState().draftsByThreadId["thread-1"]?.text).toBe("Think deeply");

    // Simulate user typing a follow-up + uploading a new attachment before clearSubmittedDraft runs.
    expect(setItemSpy).toHaveBeenCalledTimes(1);
    store.getState().updateThreadDraft("thread-1", (current) => ({
      ...current,
      text: "Follow-up typed while sending",
      attachments: [
        ...current.attachments,
        {
          type: "file",
          id: "att-new",
          name: "b.txt",
          mimeType: "text/plain",
          sizeBytes: 20,
        },
      ],
    }));
    // updateThreadDraft is debounced so localStorage.setItem is not called synchronously.
    expect(setItemSpy).toHaveBeenCalledTimes(1);
    store.getState().clearSubmittedDraft("thread-1", {
      text: "Think deeply",
      attachmentIds: ["att-submitted"],
      nextModelSelection: { instanceId: "claudeAgent", model: "claude-opus-5-5", options: [] },
    });
    const afterClear = store.getState().draftsByThreadId["thread-1"]!;
    expect(afterClear.text).toBe("Follow-up typed while sending");
    expect(afterClear.attachments.map((a) => a.id)).toEqual(["att-new"]);
    expect(afterClear.ultrathink).toBe(false);
    expect(afterClear.modelSelection?.options).toEqual([]);
    // clearSubmittedDraft flushes persistence immediately.
    expect(setItemSpy).toHaveBeenCalledTimes(2);

    // When text matches submitted text, clearSubmittedDraft clears it cleanly.
    store.getState().clearSubmittedDraft("thread-1", {
      text: "Follow-up typed while sending",
      attachmentIds: ["att-new"],
    });
    expect(store.getState().draftsByThreadId["thread-1"]).toBeUndefined();
    expect(readPersistedDrafts(storage)["thread-1"]).toBeUndefined();

    // Auxiliary unary RPC actions dispatch exact RPC tags.
    const forceStopPromise = store.getState().forceStopThread("thread-1");
    const forceStopReq = ws2.findRequests("orchestration.forceStopThread")[0]!;
    ws2.receiveJson({
      _tag: "Exit",
      requestId: forceStopReq.id,
      exit: { _tag: "Success", value: { outcome: "killed", sharedWithThreadIds: [] } },
    });
    await expect(forceStopPromise).resolves.toEqual({
      outcome: "killed",
      sharedWithThreadIds: [],
    });

    const scratchPromise = store.getState().ensureScratchProject();
    const scratchReq = ws2.findRequests("projects.ensureScratch")[0]!;
    ws2.receiveJson({
      _tag: "Exit",
      requestId: scratchReq.id,
      exit: { _tag: "Success", value: { projectId: "scratch-1" } },
    });
    await expect(scratchPromise).resolves.toEqual({ projectId: "scratch-1" });

    store.getState().reset();
  });

  it("folds bounded 64KiB terminal output with carriage-return redraws, restores command & worktree streams on reconnect, ignores initial null/stale terminal worktree snapshots, and guards fork getTurnItem hydration", async () => {
    const { createStore, initialize, sockets } = makeStoreHarness();
    const store = createStore();

    const ws1 = await initialize(store);

    // 1. Terminal output carriage-return folding + 64 KiB bound.
    store.getState().subscribeCommandOutput("thread-1", "cmd-live");
    const cmdReq1 = ws1.findRequests("orchestration.subscribeCommandOutput")[0]!;
    ws1.receiveJson({
      _tag: "Chunk",
      requestId: cmdReq1.id,
      values: [
        { kind: "replace", text: "progress 10%\r", truncated: false, running: true },
        { kind: "append", text: "progress 50%\r", truncated: false, running: true },
        { kind: "append", text: "progress 100%", truncated: false, running: true },
      ],
    });
    expect(
      store.getState().commandOutputsByItemId[commandOutputKey("thread-1", "cmd-live")]?.text,
    ).toBe("progress 100%");

    const hugeChunk = `${"x".repeat(1024)}\n`.repeat(80);
    ws1.receiveJson({
      _tag: "Chunk",
      requestId: cmdReq1.id,
      values: [{ kind: "append", text: hugeChunk, truncated: false, running: true }],
    });
    const bounded =
      store.getState().commandOutputsByItemId[commandOutputKey("thread-1", "cmd-live")]!;
    expect(bounded.text.length).toBeLessThanOrEqual(64 * 1024);
    expect(bounded.truncated).toBe(true);

    // 2. Worktree setup ignores initial null AND ignores stale terminal snapshot <= ignoreTerminalBefore.
    store.getState().subscribeWorktreeSetup("thread-wt", {
      ignoreTerminalBefore: "2026-11-27T10:00:00.000Z",
    });
    store.getState().subscribeWorktreeSetup("thread-wt", { existingOnly: true });
    expect(ws1.findRequests("orchestration.subscribeWorktreeSetup")).toHaveLength(1);
    const wtReq1 = ws1.findRequests("orchestration.subscribeWorktreeSetup")[0]!;
    ws1.receiveJson({
      _tag: "Chunk",
      requestId: wtReq1.id,
      values: [
        null,
        {
          threadId: "thread-wt",
          phase: "failed",
          startedAt: "2026-11-27T09:59:00.000Z",
          endedAt: "2026-11-27T10:00:00.000Z",
          branch: "old",
          baseRef: "main",
          worktreePath: null,
          setupScript: null,
          stages: [],
          error: "Old failure",
          sequence: 1,
        },
      ],
    });
    // Must STILL be subscribed (no Interrupt sent) and stale failure not applied.
    expect(ws1.sentFrames.some((f) => f._tag === "Interrupt" && f.requestId === wtReq1.id)).toBe(
      false,
    );
    expect(store.getState().worktreeSetupByThreadId["thread-wt"]).toBeUndefined();

    store.getState().subscribeWorktreeSetup("thread-existing", { existingOnly: true });
    const existing = ws1.findRequests("orchestration.subscribeWorktreeSetup")[1]!;
    ws1.receiveJson({ _tag: "Chunk", requestId: existing.id, values: [null] });
    expect(ws1.sentFrames.some((f) => f._tag === "Interrupt" && f.requestId === existing.id)).toBe(
      true,
    );

    // 3. Reconnect restores both desiredCommandOutputs and desiredWorktreeSetups and clears lastError.
    store.getState().setLastError("Transient disconnect");
    ws1.dropConnection();
    await Promise.resolve();
    await Promise.resolve();
    vi.advanceTimersByTime(250);
    const ws2 = sockets[1]!;
    ws2.open();

    expect(store.getState().lastError).toBeNull();
    expect(ws2.findRequests("orchestration.subscribeCommandOutput")).toHaveLength(1);
    expect(ws2.findRequests("orchestration.subscribeWorktreeSetup")).toHaveLength(1);

    // Real new running worktree snapshot followed by done unsubscribes cleanly.
    const wtReq2 = ws2.findRequests("orchestration.subscribeWorktreeSetup")[0]!;
    ws2.receiveJson({
      _tag: "Chunk",
      requestId: wtReq2.id,
      values: [
        {
          threadId: "thread-wt",
          phase: "running",
          startedAt: "2026-11-27T10:05:00.000Z",
          endedAt: null,
          branch: "new",
          baseRef: "main",
          worktreePath: "/tmp/wt",
          setupScript: null,
          stages: [],
          error: null,
          sequence: 2,
        },
        {
          threadId: "thread-wt",
          phase: "done",
          startedAt: "2026-11-27T10:05:00.000Z",
          endedAt: "2026-11-27T10:05:10.000Z",
          branch: "new",
          baseRef: "main",
          worktreePath: "/tmp/wt",
          setupScript: null,
          stages: [],
          error: null,
          sequence: 3,
        },
      ],
    });
    expect(store.getState().worktreeSetupByThreadId["thread-wt"]?.phase).toBe("done");
    expect(ws2.sentFrames.some((f) => f._tag === "Interrupt" && f.requestId === wtReq2.id)).toBe(
      true,
    );

    // 4. Forked thread getTurnItem hydrates inherited parent items by sourceThreadId.
    store.getState().selectThread("thread-fork");
    const forkSub = ws2.findRequests("orchestration.subscribeThread")[0]!;
    const inheritedCmd = makeCmd("cmd-parent-1", 1, {
      threadId: "thread-parent",
      output: "",
      outputOmitted: true,
    });
    const forkProjection = makeCommandProjection("thread-fork");
    ws2.receiveJson({
      _tag: "Chunk",
      requestId: forkSub.id,
      values: [
        {
          kind: "snapshot",
          snapshotSequence: 5,
          projection: {
            ...forkProjection,
            visibleTurnItems: [
              {
                position: 0,
                visibility: "inherited",
                sourceThreadId: "thread-parent",
                sourceItemId: "cmd-parent-1",
                item: inheritedCmd,
              },
            ],
          },
        },
      ],
    });

    const hydratePromise = store.getState().getTurnItem("thread-parent", "cmd-parent-1");
    const getItemReq = ws2.findRequests("orchestration.getTurnItem")[0]!;
    ws2.receiveJson({
      _tag: "Exit",
      requestId: getItemReq.id,
      exit: {
        _tag: "Success",
        value: {
          item: makeCmd("cmd-parent-1", 1, {
            threadId: "thread-parent",
            output: "hydrated-from-parent",
          }),
        },
      },
    });
    await hydratePromise;
    expect(
      (
        store.getState().activeThread.projection!.visibleTurnItems[0]!
          .item as WireOrchestrationV2CommandExecutionTurnItem
      ).output,
    ).toBe("hydrated-from-parent");

    const shellReq2 = ws2.findRequests("orchestration.subscribeShell")[0]!;
    const shellError = "Failed while streaming the application shell";
    ws2.receiveJson({
      _tag: "Exit",
      requestId: shellReq2.id,
      exit: {
        _tag: "Failure",
        cause: [
          {
            _tag: "Fail",
            error: {
              _tag: "OrchestrationV2GetShellSnapshotError",
              message: shellError,
              cause: {
                name: "LiveStreamBufferError",
                message: "The live event buffer is full. Resume from the last received sequence.",
              },
            },
          },
        ],
      },
    });
    expect(store.getState().connectionState).toBe("connected");
    expect(store.getState().lastError).toBe(shellError);
    vi.advanceTimersByTime(499);
    expect(ws2.findRequests("orchestration.subscribeShell")).toHaveLength(1);
    vi.advanceTimersByTime(1);
    const retriedShell = ws2.findRequests("orchestration.subscribeShell")[1]!;
    ws2.receiveJson({
      _tag: "Chunk",
      requestId: retriedShell.id,
      values: [
        {
          kind: "thread.updated",
          thread: makeThreadShell("thread-after-retry"),
          location: "active",
          sequence: 100,
        },
        { kind: "synchronized" },
      ],
    });
    expect(store.getState().shell.threadsById["thread-after-retry"]?.id).toBe("thread-after-retry");
    expect(store.getState().shell.synchronized).toBe(true);
    expect(store.getState().lastError).toBeNull();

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
    expect(forceStopFallback.payload).toEqual({ threadId: "child-with-run" });
    ws.receiveJson({
      _tag: "Exit",
      requestId: forceStopFallback.id,
      exit: { _tag: "Success", value: { outcome: "killed", sharedWithThreadIds: [] } },
    });
    await expect(p2).resolves.toBeUndefined();

    // 3. When child has no cached activeRunId, forceStopThread runs directly; if it fails, stopSubagent MUST throw!
    const p3 = store.getState().stopSubagent("thread-parent", {
      subagentId: "sub-2",
      childThreadId: "child-no-cached-run",
      runId: "run-2",
    });
    const subStop3 = ws.findRequests("orchestration.dispatchCommand").at(-1)!;
    const forceStop3 = ws.findRequests("orchestration.forceStopThread").at(-1)!;
    expect(forceStop3.payload).toEqual({ threadId: "child-no-cached-run" });
    ws.receiveJson({
      _tag: "Exit",
      requestId: subStop3.id,
      exit: { _tag: "Success", value: { sequence: 4 } },
    });
    ws.receiveJson({
      _tag: "Exit",
      requestId: forceStop3.id,
      exit: {
        _tag: "Failure",
        cause: [{ _tag: "Fail", error: { message: "Child kill failed" } }],
      },
    });
    await expect(p3).rejects.toThrow("Child kill failed");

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

  it("keeps bounded per-thread mission continuity for waves, council topics, and picks", () => {
    const { createStore } = makeStoreHarness();
    const store = createStore();
    const state = () => store.getState();

    state().setSelectedWaveIdForThread("thread-1", "wave-a");
    const waves = state().selectedWaveIdByThreadId;
    state().setSelectedWaveIdForThread("thread-1", "wave-a");
    expect(state().selectedWaveIdByThreadId).toBe(waves);
    for (let index = 0; index < 70; index += 1) {
      state().setSelectedWaveIdForThread(`thread-${index + 2}`, `wave-${index}`);
    }
    expect(Object.keys(state().selectedWaveIdByThreadId)).toHaveLength(64);
    expect(state().selectedWaveIdByThreadId["thread-1"]).toBeUndefined();
    expect(state().selectedWaveIdByThreadId["thread-71"]).toBe("wave-69");
    state().setSelectedWaveIdForThread("thread-71", null);
    expect(state().selectedWaveIdByThreadId["thread-71"]).toBeUndefined();

    state().setCouncilTopicKeyForThread("thread-1", "topic:verdict");
    expect(state().councilTopicKeyByThreadId).toEqual({ "thread-1": "topic:verdict" });
    state().setCouncilTopicKeyForThread("thread-1", null);
    expect(state().councilTopicKeyByThreadId).toEqual({});

    state().setCouncilTopicKeyForThread("thread-1", "topic:verdict");
    state().setSelectedWaveIdForThread("thread-1", "wave-a");
    state().reset();
    expect(state().selectedWaveIdByThreadId).toEqual({});
    expect(state().councilTopicKeyByThreadId).toEqual({});
  });

  it("validates cockpit.subscribeUiCommands payloads and reconciles early focus commands once metadata arrives", async () => {
    const { createStore, initialize } = makeStoreHarness();
    const store = createStore();

    const ws = await initialize(store);

    const uiCmdReq = ws.findRequests("cockpit.subscribeUiCommands")[0]!;
    const telemetryReq = ws.findRequests("orchestration.subscribeSubagentTelemetry")[0]!;

    // 1. Malformed or prototype-polluting UI command payloads must be ignored completely.
    ws.receiveJson({
      _tag: "Chunk",
      requestId: uiCmdReq.id,
      values: [
        null,
        { type: "bogus", threadId: "thread-1", issuedAtMs: 1 },
        { type: "focus", threadId: "   ", issuedAtMs: 2 },
        { type: "focus", threadId: "__proto__", issuedAtMs: 3 },
        { type: "focus", threadId: "constructor", issuedAtMs: 4 },
        { type: "focus", threadId: "prototype", issuedAtMs: 5 },
      ],
    });
    expect(store.getState().activeThreadId).toBeNull();

    // 2. Early focus command with subagentId before metadata arrives opens tentative target and reconciles when telemetry lands.
    ws.receiveJson({
      _tag: "Chunk",
      requestId: uiCmdReq.id,
      values: [
        {
          type: "focus",
          threadId: "thread-early",
          subagentId: "sub-early",
          childThreadId: "   ",
          issuedAtMs: 100,
        },
      ],
    });
    expect(store.getState().activeThreadId).toBe("thread-early");
    expect(store.getState().inspectedChild.target).toEqual({
      key: "sub-early",
      owningThreadId: "thread-early",
      subagentId: "sub-early",
      childThreadId: null,
      origin: "provider_native",
    });

    // Telemetry later delivers the real origin + childThreadId -> auto-reconciles and starts live subscribeThread!
    ws.receiveJson({
      _tag: "Chunk",
      requestId: telemetryReq.id,
      values: [
        {
          type: "upsert",
          serverTimeMs: 200,
          entries: [
            {
              key: "child-early",
              subagentId: "sub-early",
              owningThreadId: "thread-early",
              parentThreadId: "thread-early",
              childThreadId: "child-early",
              origin: "app_owned",
              waveId: "run-1:wave-1",
              role: "reviewer",
              title: "Early Reviewer",
              providerDriver: "codex",
              providerInstanceId: "codex",
              model: "gpt-6.1-sol",
              nativeSessionId: null,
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
              startedAtMs: 150,
              updatedAtMs: 200,
              completedAtMs: null,
            },
          ],
        },
      ],
    });
    expect(store.getState().inspectedChild.target).toEqual({
      key: "child-early",
      owningThreadId: "thread-early",
      subagentId: "sub-early",
      childThreadId: "child-early",
      origin: "app_owned",
    });
    expect(
      ws
        .findRequests("orchestration.subscribeThread")
        .some((r) => r.payload.threadId === "child-early"),
    ).toBe(true);

    // 3. Manual inspectSubagent clears pendingFocus so late-arriving metadata does not hijack the inspector.
    ws.receiveJson({
      _tag: "Chunk",
      requestId: uiCmdReq.id,
      values: [
        {
          type: "focus",
          threadId: "thread-early",
          subagentId: "sub-late-cancelled",
          childThreadId: null,
          issuedAtMs: 300,
        },
      ],
    });
    store.getState().inspectSubagent({
      key: "child-manual",
      owningThreadId: "thread-early",
      subagentId: "sub-manual",
      childThreadId: "child-manual",
      origin: "app_owned",
    });
    ws.receiveJson({
      _tag: "Chunk",
      requestId: telemetryReq.id,
      values: [
        {
          type: "upsert",
          serverTimeMs: 400,
          entries: [
            {
              key: "child-late-cancelled",
              subagentId: "sub-late-cancelled",
              owningThreadId: "thread-early",
              parentThreadId: "thread-early",
              childThreadId: "child-late-cancelled",
              origin: "app_owned",
              waveId: "run-1:wave-1",
              role: "reviewer",
              title: "Late Cancelled",
              providerDriver: "codex",
              providerInstanceId: "codex",
              model: "gpt-6.1-sol",
              nativeSessionId: null,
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
              startedAtMs: 350,
              updatedAtMs: 400,
              completedAtMs: null,
            },
          ],
        },
      ],
    });
    expect(store.getState().inspectedChild.target?.key).toBe("child-manual");

    // 4. Early focus also reconciles via loadThreadSubagents and activeThread.projection.subagents.
    ws.receiveJson({
      _tag: "Chunk",
      requestId: uiCmdReq.id,
      values: [
        {
          type: "focus",
          threadId: "thread-from-subagents",
          subagentId: "sub-from-summary",
          childThreadId: null,
          issuedAtMs: 500,
        },
      ],
    });
    const subagentsReq = ws
      .findRequests("orchestration.getThreadSubagents")
      .find((r) => r.payload.threadId === "thread-from-subagents")!;
    ws.receiveJson({
      _tag: "Exit",
      requestId: subagentsReq.id,
      exit: {
        _tag: "Success",
        value: {
          entries: [
            {
              key: "child-from-summary",
              subagentId: "sub-from-summary",
              threadId: "thread-from-subagents",
              runId: "run-5",
              origin: "provider_native",
              driver: "claudeAgent",
              providerInstanceId: "claudeAgent",
              childThreadId: "child-from-summary",
              waveId: "run-5:wave-1",
              role: "reviewer",
              title: "Claude Child",
              model: "claude-opus-5-5",
              status: "running",
              phase: "thinking",
              promptPreview: "Review",
              resultPreview: null,
              activeToolName: null,
              currentActivityLabel: null,
              latestSnippet: null,
              pendingActionCount: 0,
              startedAtMs: 450,
              updatedAtMs: 500,
              completedAtMs: null,
            },
          ],
          nextCursor: null,
        },
      },
    });
    await Promise.resolve();
    expect(store.getState().inspectedChild.target).toEqual({
      key: "child-from-summary",
      owningThreadId: "thread-from-subagents",
      subagentId: "sub-from-summary",
      childThreadId: "child-from-summary",
      origin: "provider_native",
    });
    expect(
      ws
        .findRequests("orchestration.subscribeThread")
        .some((r) => r.payload.threadId === "child-from-summary"),
    ).toBe(true);

    // Reconcile via activeThread.projection snapshot.
    ws.receiveJson({
      _tag: "Chunk",
      requestId: uiCmdReq.id,
      values: [
        {
          type: "focus",
          threadId: "thread-from-proj",
          subagentId: "sub-from-proj",
          childThreadId: null,
          issuedAtMs: 600,
        },
      ],
    });
    const projSubReq = ws
      .findRequests("orchestration.subscribeThread")
      .find((r) => r.payload.threadId === "thread-from-proj")!;
    ws.receiveJson({
      _tag: "Chunk",
      requestId: projSubReq.id,
      values: [
        {
          kind: "snapshot",
          snapshotSequence: 1,
          projection: {
            ...makeCommandProjection("thread-from-proj"),
            subagents: [
              {
                id: "sub-from-proj",
                threadId: "thread-from-proj",
                runId: "run-6",
                parentNodeId: "node-1",
                origin: "app_owned",
                createdBy: "agent",
                driver: "codex",
                providerInstanceId: "codex",
                providerThreadId: null,
                childThreadId: "child-from-proj",
                nativeTaskRef: null,
                prompt: "Work",
                title: "Proj Child",
                model: "gpt-6.1-sol",
                status: "running",
                result: null,
                startedAt: T0,
                completedAt: null,
                updatedAt: T0,
              },
            ],
          },
        },
      ],
    });
    expect(store.getState().inspectedChild.target).toEqual({
      key: "child-from-proj",
      owningThreadId: "thread-from-proj",
      subagentId: "sub-from-proj",
      childThreadId: "child-from-proj",
      origin: "app_owned",
    });
    expect(
      ws
        .findRequests("orchestration.subscribeThread")
        .some((r) => r.payload.threadId === "child-from-proj"),
    ).toBe(true);

    // 5. Root focus commands (childThreadId === null && (subagentId === null || subagentId === threadId))
    //    only select the root thread and NEVER open the child inspector or request native child work.
    const nativeCountBeforeRootFocus = ws.findRequests("orchestration.getNativeChildWork").length;
    ws.receiveJson({
      _tag: "Chunk",
      requestId: uiCmdReq.id,
      values: [
        {
          type: "focus",
          threadId: "thread-root-self",
          subagentId: "thread-root-self",
          childThreadId: null,
          issuedAtMs: 700,
        },
      ],
    });
    expect(store.getState().activeThreadId).toBe("thread-root-self");
    expect(store.getState().inspectedChild.target).toBeNull();
    expect(store.getState().halfTileMode).toBe("orchestrate");
    expect(ws.findRequests("orchestration.getNativeChildWork")).toHaveLength(
      nativeCountBeforeRootFocus,
    );

    // Open a child inspector on the same thread, then send root focus with subagentId: null -> closes inspector cleanly.
    store.getState().inspectSubagent({
      key: "child-on-root-self",
      owningThreadId: "thread-root-self",
      subagentId: "sub-on-root-self",
      childThreadId: "child-on-root-self",
      origin: "app_owned",
    });
    store.getState().setHalfTileMode("inspect");
    expect(store.getState().inspectedChild.target).not.toBeNull();

    ws.receiveJson({
      _tag: "Chunk",
      requestId: uiCmdReq.id,
      values: [
        {
          type: "focus",
          threadId: "thread-root-self",
          subagentId: null,
          childThreadId: null,
          issuedAtMs: 800,
        },
      ],
    });
    expect(store.getState().activeThreadId).toBe("thread-root-self");
    expect(store.getState().inspectedChild.target).toBeNull();
    expect(store.getState().halfTileMode).toBe("orchestrate");
    expect(ws.findRequests("orchestration.getNativeChildWork")).toHaveLength(
      nativeCountBeforeRootFocus,
    );

    store.getState().reset();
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

  it("wires browseDirectories showHidden, optimistic toggleModelFavorite with rollback, provider auth, project clones, and new project RPCs", async () => {
    const { createStore, initialize, sockets } = makeStoreHarness();
    const store = createStore();

    const ws1 = await initialize(store);

    // Seed settings via subscribeServerConfig snapshot.
    const cfgReq = ws1.findRequests("subscribeServerConfig")[0]!;
    const initialSettings = {
      defaultRuntimeMode: "full-access",
      favorites: [{ provider: "codex", model: "gpt-6.1-sol" }],
    } as unknown as WireServerSettings;
    const config: WireServerConfig = {
      environment: {
        environmentId: "env-local",
        label: "Local",
        platform: { os: "linux", arch: "x64" },
        serverVersion: "0.1.0",
        capabilities: {},
      },
      auth: {
        policy: "loopback-browser",
        bootstrapMethods: ["one-time-token"],
        sessionMethods: ["browser-session-cookie"],
        sessionCookieName: "hobotnica_session_13873",
      },
      cwd: "/repo",
      settingsPath: "/repo/settings.json",
      providers: [makeStoreProvider("codex", "codex")],
      availableEditors: ["vscode"],
      observability: {
        logsDirectoryPath: "/tmp",
        localTracingEnabled: true,
        otlpTracesEnabled: false,
        otlpMetricsEnabled: false,
        otlpLogsEnabled: false,
      },
      settings: initialSettings,
    };
    ws1.receiveJson({
      _tag: "Chunk",
      requestId: cfgReq.id,
      values: [{ version: 1, type: "snapshot", config }],
    });

    // 1. browseDirectories supports both legacy string cwd and options object with showHidden.
    const browseLegacy = store.getState().browseDirectories("apps", "/repo");
    const browseOpts = store
      .getState()
      .browseDirectories("~", { cwd: "/home/me", showHidden: true });
    const browseReqs = ws1.findRequests("filesystem.browse");
    expect(browseReqs[0]!.payload).toEqual({ partialPath: "apps", cwd: "/repo" });
    expect(browseReqs[1]!.payload).toEqual({
      partialPath: "~",
      cwd: "/home/me",
      showHidden: true,
    });
    ws1.receiveJson({
      _tag: "Exit",
      requestId: browseReqs[0]!.id,
      exit: { _tag: "Success", value: { parentPath: "/repo", entries: [] } },
    });
    ws1.receiveJson({
      _tag: "Exit",
      requestId: browseReqs[1]!.id,
      exit: {
        _tag: "Success",
        value: {
          parentPath: "/home/me",
          entries: [{ name: ".config", fullPath: "/home/me/.config" }],
        },
      },
    });
    await expect(browseLegacy).resolves.toEqual({ parentPath: "/repo", entries: [] });
    await expect(browseOpts).resolves.toEqual({
      parentPath: "/home/me",
      entries: [{ name: ".config", fullPath: "/home/me/.config" }],
    });

    // 2. toggleModelFavorite applies optimistic add, then rolls back on RPC failure.
    const favFailPromise = store
      .getState()
      .toggleModelFavorite("claudeAgent", "claude-opus-5-5", true);
    expect(store.getState().settings?.favorites).toEqual([
      { provider: "codex", model: "gpt-6.1-sol" },
      { provider: "claudeAgent", model: "claude-opus-5-5" },
    ]);
    const favFailReq = ws1.findRequests("server.updateSettings")[0]!;
    expect(favFailReq.payload).toEqual({
      patch: {
        setModelFavorites: [{ provider: "claudeAgent", model: "claude-opus-5-5", favorite: true }],
      },
    });
    ws1.receiveJson({
      _tag: "Exit",
      requestId: favFailReq.id,
      exit: {
        _tag: "Failure",
        cause: [{ _tag: "Fail", error: { message: "Disk full" } }],
      },
    });
    await expect(favFailPromise).rejects.toThrow("Disk full");
    expect(store.getState().settings?.favorites).toEqual([
      { provider: "codex", model: "gpt-6.1-sol" },
    ]);

    // toggleModelFavorite optimistic remove commits on RPC success.
    const favOkPromise = store.getState().toggleModelFavorite("codex", "gpt-6.1-sol", false);
    expect(store.getState().settings?.favorites).toEqual([]);
    const favOkReq = ws1.findRequests("server.updateSettings")[1]!;
    const updatedSettings = {
      ...initialSettings,
      favorites: [],
    } as WireServerSettings;
    ws1.receiveJson({
      _tag: "Exit",
      requestId: favOkReq.id,
      exit: { _tag: "Success", value: updatedSettings },
    });
    await expect(favOkPromise).resolves.toEqual(updatedSettings);
    expect(store.getState().settings?.favorites).toEqual([]);

    // 3. createNewProject and lookupRepository dispatch exact RPC tags.
    const createProjPromise = store.getState().createNewProject({
      name: "demo-app",
      parentPath: "/work",
    });
    const createProjReq = ws1.findRequests("projects.createNew")[0]!;
    expect(createProjReq.payload).toEqual({ name: "demo-app", parentPath: "/work" });
    ws1.receiveJson({
      _tag: "Exit",
      requestId: createProjReq.id,
      exit: {
        _tag: "Success",
        value: { projectId: "proj-new", workspaceRoot: "/work/demo-app" },
      },
    });
    await expect(createProjPromise).resolves.toEqual({
      projectId: "proj-new",
      workspaceRoot: "/work/demo-app",
    });

    const lookupPromise = store.getState().lookupRepository({
      provider: "github",
      repository: "acme/demo",
    });
    const lookupReq = ws1.findRequests("sourceControl.lookupRepository")[0]!;
    expect(lookupReq.payload).toEqual({ provider: "github", repository: "acme/demo" });
    ws1.receiveJson({
      _tag: "Exit",
      requestId: lookupReq.id,
      exit: {
        _tag: "Success",
        value: {
          provider: "github",
          nameWithOwner: "acme/demo",
          url: "https://github.com/acme/demo",
          sshUrl: "git@github.com:acme/demo.git",
        },
      },
    });
    await expect(lookupPromise).resolves.toMatchObject({ nameWithOwner: "acme/demo" });

    // 4. Project clone start auto-subscribes subscribeProjectClones, updates snapshots, and cancels cleanly.
    const startClonePromise = store.getState().startProjectClone({
      projectId: "proj-clone-1",
      title: "demo",
      createdAt: T0,
      provider: "github",
      repository: "acme/demo",
      destinationPath: "/work/demo",
    });
    const cloneSubReq1 = ws1.findRequests("subscribeProjectClones")[0]!;
    expect(cloneSubReq1).toBeDefined();
    const cloneStartReq = ws1.findRequests("projectClone.start")[0]!;
    ws1.receiveJson({
      _tag: "Exit",
      requestId: cloneStartReq.id,
      exit: {
        _tag: "Success",
        value: {
          projectId: "proj-clone-1",
          cwd: "/work/demo",
          remoteUrl: "https://github.com/acme/demo.git",
          repository: null,
        },
      },
    });
    await expect(startClonePromise).resolves.toMatchObject({
      projectId: "proj-clone-1",
      cwd: "/work/demo",
    });
    expect(store.getState().projectClonesById["proj-clone-1"]?.phase).toBe("running");

    const cloneSnapshot: WireProjectCloneSnapshot = {
      projectId: "proj-clone-1",
      remoteUrl: "https://github.com/acme/demo.git",
      destinationPath: "/work/demo",
      repository: null,
      phase: "running",
      stage: "receiving",
      percent: 45,
      detail: "Receiving objects",
      error: null,
      startedAt: T0,
      endedAt: null,
      sequence: 2,
    };
    ws1.receiveJson({
      _tag: "Chunk",
      requestId: cloneSubReq1.id,
      values: [[cloneSnapshot]],
    });
    expect(store.getState().projectClonesById["proj-clone-1"]).toEqual(cloneSnapshot);

    const cancelClonePromise = store.getState().cancelProjectClone("proj-clone-1");
    const cancelCloneReq = ws1.findRequests("projectClone.cancel")[0]!;
    expect(cancelCloneReq.payload).toEqual({ projectId: "proj-clone-1" });
    ws1.receiveJson({
      _tag: "Exit",
      requestId: cancelCloneReq.id,
      exit: { _tag: "Success", value: { applied: true } },
    });
    await expect(cancelClonePromise).resolves.toEqual({ applied: true });

    // 5. Provider auth start updates on stream + respond/cancel/logout when subscribed.
    const waitingAuth: WireProviderAuthState = {
      instanceId: "codex",
      phase: "waiting",
      flowId: "flow-1",
      authorizationUrl: "https://example.test/auth",
      expiresAt: null,
      message: "Complete sign in",
    };
    store.getState().subscribeProviderAuth("codex");
    const authSubReq1 = ws1.findRequests("provider.auth.subscribe")[0]!;
    expect(authSubReq1.payload).toEqual({ instanceId: "codex" });

    const startAuthPromise = store.getState().startProviderAuth({ instanceId: "codex" });
    const startAuthReq = ws1.findRequests("provider.auth.start")[0]!;
    ws1.receiveJson({
      _tag: "Exit",
      requestId: startAuthReq.id,
      exit: { _tag: "Success", value: waitingAuth },
    });
    await expect(startAuthPromise).resolves.toEqual(waitingAuth);
    expect(store.getState().providerAuthByInstanceId["codex"]).toEqual(waitingAuth);

    const verifyingAuth: WireProviderAuthState = { ...waitingAuth, phase: "verifying" };
    ws1.receiveJson({
      _tag: "Chunk",
      requestId: authSubReq1.id,
      values: [verifyingAuth],
    });
    expect(store.getState().providerAuthByInstanceId["codex"]?.phase).toBe("verifying");

    const respondPromise = store.getState().respondProviderAuth({
      instanceId: "codex",
      flowId: "flow-1",
      interactionId: "int-1",
      response: { type: "browser", action: "accept" },
    });
    const respondReq = ws1.findRequests("provider.auth.respond")[0]!;
    const succeededAuth: WireProviderAuthState = {
      ...waitingAuth,
      phase: "succeeded",
      flowId: null,
    };
    ws1.receiveJson({
      _tag: "Exit",
      requestId: respondReq.id,
      exit: { _tag: "Success", value: succeededAuth },
    });
    await expect(respondPromise).resolves.toEqual(succeededAuth);
    expect(store.getState().providerAuthByInstanceId["codex"]?.phase).toBe("succeeded");

    const cancelAuthPromise = store.getState().cancelProviderAuth({
      instanceId: "codex",
      flowId: "flow-1",
    });
    const cancelAuthReq = ws1.findRequests("provider.auth.cancel")[0]!;
    const cancelledAuth: WireProviderAuthState = {
      ...waitingAuth,
      phase: "cancelled",
      flowId: null,
    };
    ws1.receiveJson({
      _tag: "Exit",
      requestId: cancelAuthReq.id,
      exit: { _tag: "Success", value: cancelledAuth },
    });
    await expect(cancelAuthPromise).resolves.toEqual(cancelledAuth);
    expect(store.getState().providerAuthByInstanceId["codex"]?.phase).toBe("cancelled");

    const logoutPromise = store.getState().logoutProviderAuth("codex");
    const logoutReq = ws1.findRequests("provider.auth.logout")[0]!;
    expect(logoutReq.payload).toEqual({ instanceId: "codex" });
    const idleAuth: WireProviderAuthState = {
      ...waitingAuth,
      phase: "idle",
      flowId: null,
      authorizationUrl: null,
      message: null,
    };
    ws1.receiveJson({
      _tag: "Exit",
      requestId: logoutReq.id,
      exit: { _tag: "Success", value: idleAuth },
    });
    await expect(logoutPromise).resolves.toEqual(idleAuth);
    expect(store.getState().providerAuthByInstanceId["codex"]?.phase).toBe("idle");

    // Reconnect restores both desired subscribeProjectClones and provider.auth.subscribe!
    ws1.dropConnection();
    await Promise.resolve();
    await Promise.resolve();
    vi.advanceTimersByTime(250);
    const ws2 = sockets[1]!;
    ws2.open();
    const cloneSubReq2 = ws2.findRequests("subscribeProjectClones")[0]!;
    const authSubReq2 = ws2.findRequests("provider.auth.subscribe")[0]!;
    expect(cloneSubReq2).toBeDefined();
    expect(authSubReq2.payload).toEqual({ instanceId: "codex" });

    // reset() tears down both streams cleanly and clears state slices.
    store.getState().reset();
    expect(
      ws2.sentFrames.some((f) => f._tag === "Interrupt" && f.requestId === cloneSubReq2.id),
    ).toBe(true);
    expect(
      ws2.sentFrames.some((f) => f._tag === "Interrupt" && f.requestId === authSubReq2.id),
    ).toBe(true);
    expect(store.getState().projectClonesById).toEqual({});
    expect(store.getState().providerAuthByInstanceId).toEqual({});
  });

  it("resolves cold and reconnecting Needs You links once against the synchronized shell", async () => {
    const { createStore, initialize, sockets } = makeStoreHarness({
      bootstrapLocalAuth: async () => ({
        authenticated: true,
        mode: "local",
        pendingAttention: true,
      }),
    });
    const store = createStore();
    const synchronize = (socket: FakeWebSocket, sequence: number, oldest: string) => {
      const request = socket.findRequests("orchestration.subscribeShell")[0]!;
      socket.receiveJson({
        _tag: "Chunk",
        requestId: request.id,
        values: [
          {
            kind: "snapshot",
            snapshot: {
              schemaVersion: 2,
              snapshotSequence: sequence,
              projects: [],
              threads: ["first", "second"].map((id) =>
                makeThreadShell(id, {
                  pendingOperatorActions: [
                    {
                      id: `approval-${id}`,
                      kind: "approval",
                      summary: "Review",
                      createdAt: id === oldest ? "2026-04-11T11:00:00Z" : "2026-04-11T12:00:00Z",
                    },
                  ],
                }),
              ),
              archivedThreads: [],
            },
          },
          { kind: "synchronized" },
        ],
      });
    };
    const first = await initialize(store);
    expect(store.getState().activeThreadId).toBeNull();
    synchronize(first, 10, "second");
    expect(store.getState().focusNeedsYouTarget.requestId).toBe("approval-second");
    first.dropConnection();
    store.getState().openOldestAttention();
    expect(store.getState().focusNeedsYouNonce).toBe(1);
    await vi.advanceTimersByTimeAsync(250);
    const next = sockets[1]!;
    next.open();
    expect(next.findRequests("cockpit.subscribeUiCommands")[0]?.payload).toMatchObject({
      visible: document.visibilityState !== "hidden",
      focused: document.hasFocus(),
    });
    synchronize(next, 11, "first");
    expect(store.getState().focusNeedsYouTarget.requestId).toBe("approval-first");
    expect(store.getState().focusNeedsYouNonce).toBe(2);
    synchronize(next, 12, "second");
    expect(store.getState().focusNeedsYouNonce).toBe(2);
    store.getState().reset();
  });

  it("waits for the authenticated shell and opens the oldest attention card on a warm link", async () => {
    const { createStore, initialize } = makeLaunchHarness("cold");
    const store = createStore();
    const ws = await initialize(store);
    expect(store.getState().activeThreadId).toBeNull();
    const request = ws.findRequests("orchestration.subscribeShell")[0]!;
    ws.receiveJson({
      _tag: "Chunk",
      requestId: request.id,
      values: [
        {
          kind: "snapshot",
          snapshot: {
            schemaVersion: 2,
            snapshotSequence: 10,
            projects: [],
            threads: [
              makeThreadShell("cold"),
              makeThreadShell("review:seat", {
                pendingOperatorActions: [
                  {
                    id: "new",
                    kind: "approval",
                    summary: "New",
                    createdAt: "2026-04-11T12:00:00Z",
                  },
                  {
                    id: "old",
                    kind: "approval",
                    summary: "Old",
                    createdAt: "2026-04-11T11:00:00Z",
                  },
                ],
              }),
            ],
            archivedThreads: [],
          },
        },
        { kind: "synchronized" },
      ],
    });
    expect(store.getState().activeThreadId).toBe("cold");
    expect(store.getState().attentionReturnPoint).toBeNull();

    store.getState().openThreadLink("review:seat");
    expect(store.getState().activeThreadId).toBe("review:seat");
    expect(store.getState().focusNeedsYouTarget.requestId).toBe("old");
    expect(store.getState().attentionReturnPoint?.threadId).toBe("cold");
    store.getState().reset();
  });

  it("keeps a primary approval actionable after eight older questions fill the shell summaries", () => {
    const thread = makeThreadShell("review", {
      pendingRuntimeRequest: {
        id: "new-approval",
        kind: "file-change",
        createdAt: "2026-04-11T12:00:00.000Z",
      },
      pendingOperatorActionCount: 9,
      pendingOperatorActions: Array.from({ length: 8 }, (_, index) => ({
        id: `question-${index}`,
        kind: "question",
        createdAt: "2026-04-11T11:00:00.000Z",
        summary: "Question awaiting response",
      })),
    });
    const rows = deriveAttentionInbox({
      ...createInitialShellState(),
      threadsById: { [thread.id]: thread },
    });
    expect(rows).toHaveLength(9);
    expect(rows.at(-1)).toMatchObject({
      action: { id: "new-approval", kind: "approval" },
      destination: thread.id,
      focus: { requestId: "new-approval", sourceAction: { threadId: thread.id, kind: "approval" } },
    });
  });

  it.each([
    [false, false],
    [true, false],
    [false, true],
  ] as const)(
    "restores exact Compare scope after the snapshot (abandoned %s, missing task %s)",
    async (abandon, missing) => {
      const socket = new FakeWebSocket();
      const store = createCockpitStore({
        storage: makeMemoryStorage(),
        bootstrapLocalAuth: async () => ({ authenticated: true, mode: "local" }),
        fetchAuthSession: async () => ({ authenticated: true, mode: "local" }),
        createRpcClient: socketRpcClient(() => socket),
      });
      await store.getState().initialize();
      socket.open();
      store.setState((state) => ({
        shell: {
          ...state.shell,
          threadsById: { origin: makeThreadShell("origin"), review: makeThreadShell("review") },
        },
      }));
      const seatKeys = missing ? ["child-a", "child-b", "child-c"] : ["child-a", "child-b"];
      const projection: WireOrchestrationV2ThreadProjection = {
        ...makeCommandProjection("origin"),
        subagents: seatKeys.map((childThreadId) => ({
          id: `seat-${childThreadId}`,
          threadId: "origin",
          runId: "run-1",
          parentNodeId: "node-1",
          origin: "app_owned",
          createdBy: "agent",
          driver: "codex",
          providerInstanceId: "codex",
          providerThreadId: null,
          childThreadId,
          nativeTaskRef: null,
          prompt: "Review",
          title: childThreadId,
          model: "gpt-6.1-sol",
          status: "running",
          result: null,
          startedAt: T0,
          completedAt: null,
          updatedAt: T0,
        })),
      };
      const sendOriginSnapshot = (returning = false) => {
        const request = socket
          .findRequests("orchestration.subscribeThread")
          .findLast(({ payload }) => payload.threadId === "origin")!;
        socket.receiveJson({
          _tag: "Chunk",
          requestId: request.id,
          values: [
            {
              kind: "snapshot",
              snapshotSequence: 10,
              projection:
                returning && missing
                  ? { ...projection, subagents: projection.subagents.slice(0, 2) }
                  : projection,
            },
          ],
        });
      };
      store.getState().selectThread("origin");
      sendOriginSnapshot();
      store.getState().openCompareWithKeys("origin", seatKeys);
      store.getState().jumpToAttention("review");
      store.getState().returnToInterruptedWork();
      expect(store.getState().activeThread.projection).toBeNull();
      expect(store.getState().compareOpen).toBe(false);
      if (abandon) store.getState().setActiveLens("grid");
      sendOriginSnapshot(true);
      if (missing) expect(store.getState().compareOrigin?.tasks["child-c"]).toBe("seat-child-c");
      expect(store.getState().activeLens).toBe(abandon ? "grid" : "council");
      expect(store.getState().compareOpen).toBe(!abandon);
      expect(store.getState().compareSeatKeysByThreadId.origin).toEqual(
        abandon ? undefined : seatKeys,
      );
      store.getState().reset();
    },
  );

  it.each(["origin", "sibling"] as const)(
    "never restores a deleted %s between command acceptance and the shell event",
    async (threadId) => {
      const { createStore, initialize } = makeLaunchHarness();
      const store = createStore();
      const ws = await initialize(store);
      syncLaunchShell(ws);
      const threads = ["origin", "sibling", "review"].map((id) => makeThreadShell(id));
      store.setState((state) => ({
        shell: { ...state.shell, threadsById: Object.fromEntries(threads.map((t) => [t.id, t])) },
      }));
      const state = store.getState();
      state.selectThread("origin");
      state.openThreadBeside("sibling");
      state.selectThread("origin");
      state.jumpToAttention("review");
      const deletion = state.dispatchCommand({
        type: "thread.delete",
        commandId: "delete-" + threadId,
        threadId,
      });
      ws.receiveJson({
        _tag: "Exit",
        requestId: ws.findRequests("orchestration.dispatchCommand")[0]!.id,
        exit: { _tag: "Success", value: { sequence: 11 } },
      });
      await deletion;
      expect(store.getState().shell.threadsById[threadId]).toBeDefined();
      state.returnToInterruptedWork();
      const survivor = threadId === "origin" ? "sibling" : "origin";
      expect(store.getState().workspace.order).toEqual([survivor]);
      expect(store.getState().activeThreadId).toBe(survivor);
      expect(store.getState().attentionReturnPoint).toBeNull();
      store.getState().reset();
    },
  );
  it("returns to the original thread across chained jumps and reads its current draft", () => {
    const store = createCockpitStore({ storage: makeMemoryStorage(), getViewportWidth: () => 900 });
    const threads = ["original", "review", "secret", "child"].map((id) => makeThreadShell(id));
    store.setState((state) => ({
      shell: {
        ...state.shell,
        threadsById: Object.fromEntries(threads.map((thread) => [thread.id, thread])),
      },
      activeThreadId: "original",
      fleetOpenByThreadId: { original: true },
    }));
    const inspector = {
      key: "child",
      childThreadId: "child",
      subagentId: "sub-1",
      owningThreadId: "original",
      origin: "app_owned" as const,
    };
    store.getState().inspectSubagent(inspector);
    store.getState().setInspectorTab("tools");
    store.getState().setHalfTileMode("inspect");
    store.getState().updateThreadDraft("original", (draft) => ({ ...draft, text: "Before jump" }));
    store.getState().jumpToAttention("review");
    const first = store.getState().attentionReturnPoint;
    store.getState().jumpToAttention("secret");
    expect(store.getState().attentionReturnPoint).toBe(first);

    store.getState().updateThreadDraft("original", (draft) => ({ ...draft, text: "Latest draft" }));
    expect(store.getState().globalNeedsYouCount).toBe(0);
    store.getState().returnToInterruptedWork();
    const restored = store.getState();
    expect(restored.activeThreadId).toBe("original");
    expect(restored.draftsByThreadId[first!.draftKey]?.text).toBe("Latest draft");
    expect(restored.inspectedChild.target).toEqual(inspector);
    expect(restored.inspectorTab).toBe("tools");
    expect(restored.halfTileMode).toBe("inspect");
    expect(restored.fleetOpenByThreadId.original).toBe(true);
    expect(restored.attentionReturnPoint).toBeNull();

    store.getState().jumpToAttention("review");
    store.setState((state) => {
      const { original: _removed, ...threadsById } = state.shell.threadsById;
      return { shell: { ...state.shell, threadsById } };
    });
    store.getState().returnToInterruptedWork();
    expect(store.getState().activeThreadId).toBe("review");
    expect(store.getState().attentionReturnPoint).toBeNull();
    expect(store.getState().lastError).toContain("no longer available");
    store.getState().reset();
  });

  it("closes Compare on requestFocusNeedsYou, tracks consumable focus/modelPicker nonces, ref-counts streams, guards stale provider auth replies, serializes concurrent favorites, and guards cancelled draft uploads", async () => {
    const { createStore, initialize } = makeStoreHarness();
    const store = createStore();

    const ws = await initialize(store);

    // 1. Consumable focusNeedsYou + Compare close + selectThread expiration + modelPickerOpenNonce.
    store.getState().selectThread("thread-a");
    store.getState().setCompareOpen(true);
    store.getState().requestFocusNeedsYou({ childKey: "child-1", requestId: "req-1" });
    expect(store.getState().compareOpen).toBe(false);
    expect(store.getState().focusNeedsYouNonce).toBe(1);
    expect(store.getState().consumedFocusNeedsYouNonce).toBe(0);

    // Consuming nonce advances consumedFocusNeedsYouNonce monotonically.
    store.getState().consumeFocusNeedsYou(1);
    expect(store.getState().consumedFocusNeedsYouNonce).toBe(1);
    store.getState().consumeFocusNeedsYou(0);
    expect(store.getState().consumedFocusNeedsYouNonce).toBe(1);

    // Unconsumed focus request expires when manually switching threads, while Alt+U (selectThread -> requestFocusNeedsYou) stays fresh.
    store.getState().requestFocusNeedsYou({ childKey: "child-2", requestId: "req-2" });
    expect(store.getState().focusNeedsYouNonce).toBe(2);
    store.getState().selectThread("thread-b");
    expect(store.getState().consumedFocusNeedsYouNonce).toBe(2);
    expect(store.getState().focusNeedsYouTarget).toEqual({
      nonce: 0,
      childKey: null,
      requestId: null,
    });
    store.getState().requestFocusNeedsYou();
    expect(store.getState().focusNeedsYouNonce).toBe(3);
    expect(store.getState().consumedFocusNeedsYouNonce).toBe(2);

    store.getState().clearFocusNeedsYou();
    expect(store.getState().consumedFocusNeedsYouNonce).toBe(3);
    expect(store.getState().focusNeedsYouTarget).toEqual({
      nonce: 0,
      childKey: null,
      requestId: null,
    });

    store.getState().consumeModelPickerOpenNonce(4);
    expect(store.getState().consumedModelPickerOpenNonce).toBe(4);
    store.getState().consumeModelPickerOpenNonce(2);
    expect(store.getState().consumedModelPickerOpenNonce).toBe(4);

    // 2. Ref-counting for subscribeProjectClones and subscribeProviderAuth + startProviderAuth no-leak guard.
    store.getState().subscribeProjectClones();
    store.getState().subscribeProjectClones();
    const cloneSubReqs = ws.findRequests("subscribeProjectClones");
    expect(cloneSubReqs).toHaveLength(1);
    store.getState().unsubscribeProjectClones();
    expect(
      ws.sentFrames.some((f) => f._tag === "Interrupt" && f.requestId === cloneSubReqs[0]!.id),
    ).toBe(false);
    store.getState().unsubscribeProjectClones();
    expect(
      ws.sentFrames.some((f) => f._tag === "Interrupt" && f.requestId === cloneSubReqs[0]!.id),
    ).toBe(true);

    store.getState().subscribeProviderAuth("antigravity");
    store.getState().subscribeProviderAuth("antigravity");
    const agSubReqs = ws.findRequests("provider.auth.subscribe");
    expect(agSubReqs).toHaveLength(1);
    store.getState().unsubscribeProviderAuth("antigravity");
    expect(
      ws.sentFrames.some((f) => f._tag === "Interrupt" && f.requestId === agSubReqs[0]!.id),
    ).toBe(false);

    // Start provider auth while subscribed, then unsubscribe BEFORE unary reply resolves -> MUST NOT leak a new stream!
    const leakStartPromise = store.getState().startProviderAuth({ instanceId: "antigravity" });
    const leakStartReq = ws.findRequests("provider.auth.start")[0]!;
    store.getState().unsubscribeProviderAuth("antigravity");
    expect(
      ws.sentFrames.some((f) => f._tag === "Interrupt" && f.requestId === agSubReqs[0]!.id),
    ).toBe(true);
    ws.receiveJson({
      _tag: "Exit",
      requestId: leakStartReq.id,
      exit: {
        _tag: "Success",
        value: {
          instanceId: "antigravity",
          phase: "waiting",
          flowId: "flow-leak",
          authorizationUrl: "https://example.test/ag",
          expiresAt: null,
          message: "Sign in",
        },
      },
    });
    await leakStartPromise;
    expect(ws.findRequests("provider.auth.subscribe")).toHaveLength(1);

    // 3. Stale unary provider.auth reply must NEVER overwrite a newer stream frame.
    store.getState().subscribeProviderAuth("antigravity");
    const agSub2 = ws.findRequests("provider.auth.subscribe")[1]!;
    const staleUnaryPromise = store.getState().startProviderAuth({ instanceId: "antigravity" });
    const staleUnaryReq = ws.findRequests("provider.auth.start")[1]!;
    ws.receiveJson({
      _tag: "Chunk",
      requestId: agSub2.id,
      values: [
        {
          instanceId: "antigravity",
          phase: "succeeded",
          flowId: null,
          authorizationUrl: null,
          expiresAt: null,
          message: "Signed in",
        },
      ],
    });
    expect(store.getState().providerAuthByInstanceId["antigravity"]?.phase).toBe("succeeded");
    ws.receiveJson({
      _tag: "Exit",
      requestId: staleUnaryReq.id,
      exit: {
        _tag: "Success",
        value: {
          instanceId: "antigravity",
          phase: "waiting",
          flowId: "flow-stale",
          authorizationUrl: "https://example.test/stale",
          expiresAt: null,
          message: "Old waiting state",
        },
      },
    });
    await staleUnaryPromise;
    expect(store.getState().providerAuthByInstanceId["antigravity"]?.phase).toBe("succeeded");

    // 4. toggleModelFavorite concurrency: different keys preserve each other's optimistic updates; double failure on same key reverts cleanly.
    const cfgReq = ws.findRequests("subscribeServerConfig")[0]!;
    const baseSettings = {
      defaultRuntimeMode: "auto",
      favorites: [],
    } as unknown as WireServerSettings;
    ws.receiveJson({
      _tag: "Chunk",
      requestId: cfgReq.id,
      values: [
        {
          version: 1,
          type: "snapshot",
          config: {
            environment: {
              environmentId: "env-local",
              label: "Local",
              platform: { os: "linux", arch: "x64" },
              serverVersion: "0.1.0",
              capabilities: {},
            },
            auth: {
              policy: "loopback-browser",
              bootstrapMethods: ["one-time-token"],
              sessionMethods: ["browser-session-cookie"],
              sessionCookieName: "hobotnica_session_13873",
            },
            cwd: "/repo",
            settingsPath: "/repo/settings.json",
            providers: [
              makeStoreProvider("codex", "codex"),
              makeStoreProvider("claudeAgent", "claudeAgent"),
            ],
            availableEditors: ["vscode"],
            observability: {
              logsDirectoryPath: "/tmp",
              localTracingEnabled: true,
              otlpTracesEnabled: false,
              otlpMetricsEnabled: false,
              otlpLogsEnabled: false,
            },
            settings: baseSettings,
          },
        },
      ],
    });

    const favA = store.getState().toggleModelFavorite("codex", "m-a", true);
    const favB = store.getState().toggleModelFavorite("claudeAgent", "m-b", true);
    expect(store.getState().settings?.favorites).toEqual([
      { provider: "codex", model: "m-a" },
      { provider: "claudeAgent", model: "m-b" },
    ]);
    const [reqA, reqB] = ws.findRequests("server.updateSettings");
    // A resolves before B reaches server -> B's optimistic favorite MUST survive!
    ws.receiveJson({
      _tag: "Exit",
      requestId: reqA!.id,
      exit: {
        _tag: "Success",
        value: { ...baseSettings, favorites: [{ provider: "codex", model: "m-a" }] },
      },
    });
    await favA;
    expect(store.getState().settings?.favorites).toEqual([
      { provider: "codex", model: "m-a" },
      { provider: "claudeAgent", model: "m-b" },
    ]);
    // B fails -> only B rolls back while A stays!
    ws.receiveJson({
      _tag: "Exit",
      requestId: reqB!.id,
      exit: {
        _tag: "Failure",
        cause: [{ _tag: "Fail", error: { message: "B failed" } }],
      },
    });
    await expect(favB).rejects.toThrow("B failed");
    expect(store.getState().settings?.favorites).toEqual([{ provider: "codex", model: "m-a" }]);

    // Double toggle on SAME key (`true` then `false`) where BOTH fail -> serialized and reverts to original baseline (`false`), never stuck `true`!
    const sameFirst = store.getState().toggleModelFavorite("claudeAgent", "m-c", true);
    const sameSecond = store.getState().toggleModelFavorite("claudeAgent", "m-c", false);
    // Only the first request is in flight until it settles.
    const sameReqsBefore = ws.findRequests("server.updateSettings").slice(2);
    expect(sameReqsBefore).toHaveLength(1);
    ws.receiveJson({
      _tag: "Exit",
      requestId: sameReqsBefore[0]!.id,
      exit: {
        _tag: "Failure",
        cause: [{ _tag: "Fail", error: { message: "First failed" } }],
      },
    });
    await expect(sameFirst).rejects.toThrow("First failed");
    await Promise.resolve();
    const sameReqSecond = ws.findRequests("server.updateSettings").slice(3)[0]!;
    expect(sameReqSecond).toBeDefined();
    ws.receiveJson({
      _tag: "Exit",
      requestId: sameReqSecond.id,
      exit: {
        _tag: "Failure",
        cause: [{ _tag: "Fail", error: { message: "Second failed" } }],
      },
    });
    await expect(sameSecond).rejects.toThrow("Second failed");
    expect(store.getState().settings?.favorites).toEqual([{ provider: "codex", model: "m-a" }]);

    // 5. Cancelling a pending draft upload drops late resolution cleanly without appending to draft.
    let resolveLateUpload: ((att: WireChatAttachment) => void) | null = null;
    store.setState({
      uploadAttachment: vi.fn(
        () =>
          new Promise<WireChatAttachment>((resolve) => {
            resolveLateUpload = resolve;
          }),
      ),
    });
    const file = new File(["bytes"], "cancel-me.png", { type: "image/png" });
    store.getState().startDraftImageUploads("thread-cancel", "thread-cancel", [file]);
    const pendingList = store.getState().pendingUploadsByDraftKey["thread-cancel"] ?? [];
    expect(pendingList).toHaveLength(1);
    store.getState().removeDraftImageUpload("thread-cancel", pendingList[0]!.id);
    expect(store.getState().pendingUploadsByDraftKey["thread-cancel"]).toBeUndefined();
    resolveLateUpload!({
      type: "image",
      id: "att-cancelled",
      name: "cancel-me.png",
      mimeType: "image/png",
      sizeBytes: 5,
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(store.getState().draftsByThreadId["thread-cancel"]?.attachments ?? []).toEqual([]);

    // 6. reset() clears consumed nonces and pendingUploadsByDraftKey.
    store.getState().startDraftImageUploads("thread-reset", "thread-reset", [file]);
    store.getState().reset();
    expect(store.getState().consumedFocusNeedsYouNonce).toBe(0);
    expect(store.getState().consumedModelPickerOpenNonce).toBe(0);
    expect(store.getState().pendingUploadsByDraftKey).toEqual({});
  });

  it("keeps explicit cleared board selections and evicts boards LRU on update and hydration", () => {
    vi.setSystemTime(Date.parse("2026-11-29T10:00:00.000Z"));
    const storage = makeMemoryStorage();
    const createTestStore = () =>
      createCockpitStore({
        bootstrapLocalAuth: vi.fn(async () => ({ authenticated: true, mode: "local" as const })),
        fetchAuthSession: vi.fn(async () => ({ authenticated: true, mode: "local" as const })),
        storage,
        setDocumentTitle: vi.fn(),
      });
    const store = createTestStore();
    const { setBoardSelection } = store.getState();

    setBoardSelection("never-edited", []);
    expect("never-edited" in store.getState().boardSelectionsByKey).toBe(false);
    setBoardSelection("cleared", [{ id: "a", state: "pick" }]);
    setBoardSelection("cleared", []);
    expect(store.getState().boardSelectionsByKey["cleared"]?.items).toEqual([]);
    expect(createTestStore().getState().boardSelectionsByKey["cleared"]?.items).toEqual([]);

    for (let i = 0; i < 100; i += 1) {
      vi.advanceTimersByTime(1);
      setBoardSelection(`board-${i}`, [{ id: "a", state: "pick" }]);
    }
    const live = store.getState().boardSelectionsByKey;
    expect(Object.keys(live)).toHaveLength(100);
    expect("cleared" in live).toBe(false);
    expect("board-0" in live).toBe(true);

    // Hydration also caps at 100, keeping the most recently updated boards.
    storage.setItem(
      PERSISTENCE_KEYS.boards,
      JSON.stringify(
        Object.fromEntries(
          Array.from({ length: 150 }, (_, i) => [
            `stale-${i}`,
            { items: [{ id: "a", state: "pick" }], updatedAtMs: 150 - i },
          ]),
        ),
      ),
    );
    const hydrated = createTestStore().getState().boardSelectionsByKey;
    expect(Object.keys(hydrated)).toHaveLength(100);
    expect("stale-0" in hydrated).toBe(true);
    expect("stale-149" in hydrated).toBe(false);
  });

  it("persists streamWidth, sidebarCollapsed, settledShelfExpanded and tracks lastVisitedAtByThreadId on selectThread", () => {
    vi.setSystemTime(Date.parse("2026-11-28T10:00:00.000Z"));
    const storage = makeMemoryStorage();
    const createTestStore = () =>
      createCockpitStore({
        bootstrapLocalAuth: vi.fn(async () => ({ authenticated: true, mode: "local" as const })),
        fetchAuthSession: vi.fn(async () => ({ authenticated: true, mode: "local" as const })),
        storage,
        setDocumentTitle: vi.fn(),
      });

    const store = createTestStore();
    expect(store.getState().uiPrefs).toEqual({
      showRawDelegationTools: false,
      summarizeRoutineTools: false,
      toolGroupingMode: "turns",
      streamWidth: "comfortable",
      sidebarCollapsed: false,
      settledShelfExpanded: false,
      showClaudeVillePortraits: true,
      hudIntensity: "tactical",
    });
    expect(store.getState().synapseNarrativeFocus).toBe(true);
    expect(store.getState().toolGroupingMode).toBe("turns");

    store.getState().setStreamWidth("wide");
    store.getState().setSidebarCollapsed(true);
    store.getState().setSettledShelfExpanded(true);
    store.getState().setSynapseNarrativeFocus(true);
    expect(store.getState().synapseNarrativeFocus).toBe(true);
    expect(store.getState().toolGroupingMode).toBe("routine");
    expect(store.getState().uiPrefs).toEqual({
      showRawDelegationTools: false,
      summarizeRoutineTools: true,
      toolGroupingMode: "routine",
      streamWidth: "wide",
      sidebarCollapsed: true,
      settledShelfExpanded: true,
      showClaudeVillePortraits: true,
      hudIntensity: "tactical",
    });

    store.getState().toggleSidebarCollapsed();
    expect(store.getState().uiPrefs.sidebarCollapsed).toBe(false);
    store.getState().toggleSidebarCollapsed();
    expect(store.getState().uiPrefs.sidebarCollapsed).toBe(true);

    // Fresh store hydrates persisted v1.2 uiPrefs from storage.
    const hydrated = createTestStore();
    expect(hydrated.getState().synapseNarrativeFocus).toBe(true);
    expect(hydrated.getState().toolGroupingMode).toBe("routine");
    expect(hydrated.getState().uiPrefs).toEqual({
      showRawDelegationTools: false,
      summarizeRoutineTools: true,
      toolGroupingMode: "routine",
      streamWidth: "wide",
      sidebarCollapsed: true,
      settledShelfExpanded: true,
      showClaudeVillePortraits: true,
      hudIntensity: "tactical",
    });

    store.getState().setHudIntensity("overdrive");
    expect(store.getState().hudIntensity).toBe("overdrive");
    expect(document.documentElement.dataset.hud).toBe("overdrive");
    expect(createTestStore().getState().hudIntensity).toBe("overdrive");
    store.getState().setHudIntensity("loud" as never);
    expect(store.getState().hudIntensity).toBe("overdrive");
    store.getState().setHudIntensity("tactical");

    // selectThread stamps lastVisitedAtByThreadId for both entered and left threads.
    expect(store.getState().lastVisitedAtByThreadId).toEqual({});
    store.getState().selectThread("thread-a");
    expect(store.getState().lastVisitedAtByThreadId).toEqual({
      "thread-a": "2026-11-28T10:00:00.000Z",
    });

    vi.advanceTimersByTime(60_000);
    store.getState().selectThread("thread-b");
    expect(store.getState().lastVisitedAtByThreadId).toEqual({
      "thread-a": "2026-11-28T10:01:00.000Z",
      "thread-b": "2026-11-28T10:01:00.000Z",
    });

    vi.advanceTimersByTime(60_000);
    store.getState().selectThread(null);
    expect(store.getState().lastVisitedAtByThreadId["thread-b"]).toBe("2026-11-28T10:02:00.000Z");

    store.getState().reset();
    hydrated.getState().reset();
    expect(store.getState().synapseNarrativeFocus).toBe(true);
    expect(store.getState().toolGroupingMode).toBe("turns");
    expect(store.getState().uiPrefs).toEqual({
      showRawDelegationTools: false,
      summarizeRoutineTools: false,
      toolGroupingMode: "turns",
      streamWidth: "comfortable",
      sidebarCollapsed: false,
      settledShelfExpanded: false,
      showClaudeVillePortraits: true,
      hudIntensity: "tactical",
    });
    expect(store.getState().lastVisitedAtByThreadId).toEqual({});
  });

  it("keys command output by source thread and item, reference counts surfaces, ignores released frames, and reattaches across reconnect", async () => {
    const { createStore, initialize, sockets } = makeStoreHarness();
    const store = createStore();
    const ws1 = await initialize(store);
    const keyA = commandOutputKey("thread-a", "cmd-1");
    const keyB = commandOutputKey("thread-b", "cmd-1");
    const interrupted = (socket: FakeWebSocket, requestId: string) =>
      socket.sentFrames.some((f) => f._tag === "Interrupt" && f.requestId === requestId);

    // Two panes expand thread-a's item; a third root expands an unrelated item with the same local ID.
    store.getState().subscribeCommandOutput("thread-a", "cmd-1");
    store.getState().subscribeCommandOutput("thread-a", "cmd-1");
    store.getState().subscribeCommandOutput("thread-b", "cmd-1");
    const requests1 = ws1.findRequests("orchestration.subscribeCommandOutput");
    expect(requests1.map((request) => request.payload)).toEqual([
      { threadId: "thread-a", itemId: "cmd-1" },
      { threadId: "thread-b", itemId: "cmd-1" },
    ]);
    const [reqA, reqB] = requests1 as [(typeof requests1)[number], (typeof requests1)[number]];
    ws1.receiveJson({
      _tag: "Chunk",
      requestId: reqA.id,
      values: [{ kind: "replace", text: "alpha\r", truncated: false, running: true }],
    });
    ws1.receiveJson({
      _tag: "Chunk",
      requestId: reqB.id,
      values: [{ kind: "replace", text: "beta\n", truncated: false, running: true }],
    });
    expect(store.getState().commandOutputsByItemId[keyA]).toMatchObject({
      threadId: "thread-a",
      itemId: "cmd-1",
      text: "alpha",
    });
    expect(store.getState().commandOutputsByItemId[keyB]).toMatchObject({
      threadId: "thread-b",
      text: "beta\n",
    });

    // Collapsing one of two surfaces keeps the shared stream and tail.
    store.getState().unsubscribeCommandOutput("thread-a", "cmd-1");
    expect(interrupted(ws1, reqA.id)).toBe(false);
    expect(store.getState().commandOutputsByItemId[keyA]?.text).toBe("alpha");

    // Disconnect/reconnect reattaches each desired (thread, item) once with a fresh tail fold.
    ws1.dropConnection();
    await Promise.resolve();
    await Promise.resolve();
    vi.advanceTimersByTime(250);
    const ws2 = sockets[1]!;
    ws2.open();
    const requests2 = ws2.findRequests("orchestration.subscribeCommandOutput");
    expect(requests2.map((request) => request.payload)).toEqual([
      { threadId: "thread-a", itemId: "cmd-1" },
      { threadId: "thread-b", itemId: "cmd-1" },
    ]);
    const [reqA2, reqB2] = requests2 as [(typeof requests2)[number], (typeof requests2)[number]];
    ws2.receiveJson({
      _tag: "Chunk",
      requestId: reqA2.id,
      values: [{ kind: "replace", text: "alpha 2\n", truncated: false, running: true }],
    });
    expect(store.getState().commandOutputsByItemId[keyA]?.text).toBe("alpha 2\n");

    // The last surface releases: stream closes, cached tail goes, and late frames are ignored.
    store.getState().unsubscribeCommandOutput("thread-a", "cmd-1");
    store.getState().unsubscribeCommandOutput("thread-a", "cmd-1");
    expect(interrupted(ws2, reqA2.id)).toBe(true);
    expect(store.getState().commandOutputsByItemId[keyA]).toBeUndefined();
    ws2.receiveJson({
      _tag: "Chunk",
      requestId: reqA2.id,
      values: [{ kind: "append", text: "late\n", truncated: false, running: true }],
    });
    expect(store.getState().commandOutputsByItemId[keyA]).toBeUndefined();
    expect(store.getState().commandOutputsByItemId[keyB]?.text).toBe("beta\n");

    // A finished tail serves an extra surface from cache without a second stream.
    ws2.receiveJson({
      _tag: "Chunk",
      requestId: reqB2.id,
      values: [{ kind: "replace", text: "done\n", truncated: false, running: false }],
    });
    store.getState().subscribeCommandOutput("thread-b", "cmd-1");
    expect(ws2.findRequests("orchestration.subscribeCommandOutput")).toHaveLength(2);
    store.getState().unsubscribeCommandOutput("thread-b", "cmd-1");
    expect(store.getState().commandOutputsByItemId[keyB]?.text).toBe("done\n");

    // Full teardown closes the remaining stream and clears tails.
    store.getState().reset();
    expect(interrupted(ws2, reqB2.id)).toBe(true);
    expect(store.getState().commandOutputsByItemId).toEqual({});
  });

  it("tracks droppedLines on command output, run control bar & plan dismissal state, decoupled compare seat keys, highlightWave auto-clear, and clears navOverlayOpen on sidebar collapse", async () => {
    const { createStore, initialize } = makeStoreHarness();
    const store = createStore();

    const ws = await initialize(store);

    // 1. W5 droppedLines flows through replace and append command output frames.
    store.getState().subscribeCommandOutput("thread-1", "cmd-dropped");
    const cmdReq = ws.findRequests("orchestration.subscribeCommandOutput")[0]!;
    ws.receiveJson({
      _tag: "Chunk",
      requestId: cmdReq.id,
      values: [
        { kind: "replace", text: "tail-1\n", truncated: true, droppedLines: 120, running: true },
        { kind: "append", text: "tail-2\n", truncated: true, droppedLines: 155, running: false },
      ],
    });
    expect(
      store.getState().commandOutputsByItemId[commandOutputKey("thread-1", "cmd-dropped")],
    ).toEqual({
      itemId: "cmd-dropped",
      threadId: "thread-1",
      text: "tail-1\ntail-2\n",
      truncated: true,
      droppedLines: 155,
      running: false,
    });

    // 2. Per-thread Run Control Bar, dismissed completed plan, and wave expand overrides.
    store.getState().toggleRunControlBar("thread-1");
    expect(store.getState().runControlBarExpandedByThreadId["thread-1"]).toBe(true);
    store.getState().toggleRunControlBar("thread-1");
    expect(store.getState().runControlBarExpandedByThreadId["thread-1"]).toBe(false);
    store.getState().setRunControlBarExpanded("thread-1", true);
    expect(store.getState().runControlBarExpandedByThreadId["thread-1"]).toBe(true);
    store.getState().dismissCompletedPlan("thread-1", "plan-42");
    expect(store.getState().dismissedCompletedPlanKeyByThreadId["thread-1"]).toBe("plan-42");
    store.getState().setWaveExpandedOverride("wave-1", false);
    expect(store.getState().waveExpandedOverrideByKey["wave-1"]).toBe(false);

    // 3. P1-8: openCompareWithKeys writes ephemeral compareSeatKeysByThreadId without touching persistent pins.
    store.getState().togglePinForCompare("thread-1", "pin-a");
    store.getState().togglePinForCompare("thread-1", "pin-b");
    store.getState().openCompareWithKeys("thread-1", ["wave-x", "wave-y", "wave-x"]);
    expect(store.getState().compareOpen).toBe(true);
    expect(store.getState().compareSeatKeysByThreadId["thread-1"]).toEqual(["wave-x", "wave-y"]);
    expect(store.getState().pinnedCompareKeysByThreadId["thread-1"]).toEqual(["pin-a", "pin-b"]);

    store.getState().setCompareOpen(true);
    expect(store.getState().compareSeatKeysByThreadId).toEqual({});
    expect(store.getState().pinnedCompareKeysByThreadId["thread-1"]).toEqual(["pin-a", "pin-b"]);

    // 4. L5: highlightWave auto-clears after 2200ms and clears immediately on inspectSubagent.
    store.getState().highlightWave("run-1:wave-1");
    expect(store.getState().highlightedWaveId).toBe("run-1:wave-1");
    vi.advanceTimersByTime(2_199);
    expect(store.getState().highlightedWaveId).toBe("run-1:wave-1");
    vi.advanceTimersByTime(1);
    expect(store.getState().highlightedWaveId).toBeNull();

    store.getState().highlightWave("run-1:wave-2");
    expect(store.getState().highlightedWaveId).toBe("run-1:wave-2");
    store.getState().inspectSubagent({
      key: "child-1",
      owningThreadId: "thread-1",
      subagentId: "sub-1",
      childThreadId: "child-1",
      origin: "app_owned",
    });
    expect(store.getState().highlightedWaveId).toBeNull();

    // 5. setSidebarCollapsed and toggleSidebarCollapsed always clear navOverlayOpen.
    store.getState().setNavOverlayOpen(true);
    store.getState().setSidebarCollapsed(true);
    expect(store.getState().navOverlayOpen).toBe(false);
    expect(store.getState().uiPrefs.sidebarCollapsed).toBe(true);

    store.getState().setNavOverlayOpen(true);
    store.getState().toggleSidebarCollapsed();
    expect(store.getState().navOverlayOpen).toBe(false);
    expect(store.getState().uiPrefs.sidebarCollapsed).toBe(false);

    store.getState().reset();
    expect(store.getState().compareSeatKeysByThreadId).toEqual({});
    expect(store.getState().runControlBarExpandedByThreadId).toEqual({});
    expect(store.getState().dismissedCompletedPlanKeyByThreadId).toEqual({});
    expect(store.getState().waveExpandedOverrideByKey).toEqual({});
  });

  it("dismisses covering Fleet, Inspector, Nav, and Compare overlays on requestFocusNeedsYou and preserves per-project settled cursors", async () => {
    let viewportWidth = 900;
    const { createStore, initialize } = makeStoreHarness({
      getViewportWidth: () => viewportWidth,
    });
    const store = createStore();

    const ws = await initialize(store);

    // 1. At 900px (<= 980px), requestFocusNeedsYou dismisses Fleet, Inspector, Nav overlay, and Compare.
    store.getState().selectThread("thread-overlay");
    store.getState().setFleetRailOpen("thread-overlay", true);
    store.getState().setNavOverlayOpen(true);
    store.getState().setCompareOpen(true);
    store.getState().inspectSubagent({
      key: "child-1",
      owningThreadId: "thread-overlay",
      subagentId: "sub-1",
      childThreadId: "child-1",
      origin: "app_owned",
    });
    expect(store.getState().halfTileMode).toBe("inspect");
    expect(store.getState().inspectedChild.target?.key).toBe("child-1");

    store.getState().requestFocusNeedsYou({ childKey: "child-1", requestId: "req-1" });
    expect(store.getState().fleetOpenByThreadId["thread-overlay"]).toBe(false);
    expect(store.getState().inspectedChild.target).toBeNull();
    expect(store.getState().navOverlayOpen).toBe(false);
    expect(store.getState().compareOpen).toBe(false);
    expect(store.getState().halfTileMode).toBe("orchestrate");
    expect(store.getState().focusNeedsYouNonce).toBe(1);

    // At desktop width (> 980px), Fleet and Inspector stay docked while Nav/Compare still close.
    viewportWidth = 1440;
    store.getState().setFleetRailOpen("thread-overlay", true);
    store.getState().setNavOverlayOpen(true);
    store.getState().setCompareOpen(true);
    store.getState().inspectSubagent({
      key: "child-2",
      owningThreadId: "thread-overlay",
      subagentId: "sub-2",
      childThreadId: "child-2",
      origin: "app_owned",
    });
    store.getState().requestFocusNeedsYou();
    expect(store.getState().fleetOpenByThreadId["thread-overlay"]).toBe(true);
    expect(store.getState().inspectedChild.target?.key).toBe("child-2");
    expect(store.getState().navOverlayOpen).toBe(false);
    expect(store.getState().compareOpen).toBe(false);

    viewportWidth = 1040;
    store.getState().setSidebarCollapsed(true);
    store.getState().requestFocusNeedsYou();
    expect(store.getState().inspectedChild.target?.key).toBe("child-2");
    store.getState().setSidebarCollapsed(false);
    store.getState().requestFocusNeedsYou();
    expect(store.getState().inspectedChild.target).toBeNull();
    // Below SYNAPSE_STAGE_WITH_NAV_MIN_PX (1200px) with inline nav, Fleet also overlays the stream.
    expect(store.getState().fleetOpenByThreadId["thread-overlay"]).toBe(false);

    // 2. Per-project loadOlderSettledThreads uses each project's independent cursor.
    const shellSubReq = ws.findRequests("orchestration.subscribeShell")[0]!;
    const cut = "2026-11-26T12:00:00.000Z";
    ws.receiveJson({
      _tag: "Chunk",
      requestId: shellSubReq.id,
      values: [
        {
          kind: "snapshot",
          snapshot: {
            schemaVersion: 2,
            snapshotSequence: 5,
            projects: [],
            threads: [],
            archivedThreads: [],
            olderSettled: {
              before: cut,
              asOfSequence: 5,
              counts: [
                { projectId: "proj-a", count: 1 },
                { projectId: "proj-b", count: 1 },
              ],
            },
          },
        },
      ],
    });

    const loadA = store.getState().loadOlderSettledThreads(["proj-a"], 25);
    const reqA = ws.findRequests("orchestration.getOlderSettledThreads")[0]!;
    expect(reqA.payload).toEqual({
      before: { settledAt: cut },
      limit: 25,
      projectIds: ["proj-a"],
    });
    ws.receiveJson({
      _tag: "Exit",
      requestId: reqA.id,
      exit: {
        _tag: "Success",
        value: {
          snapshotSequence: 6,
          threads: [
            makeThreadShell("old-a", {
              projectId: "proj-a",
              settledOverride: "settled",
              settledAt: "2026-11-25T10:00:00.000Z",
            }),
          ],
          counts: [],
        },
      },
    });
    await loadA;
    expect(store.getState().shell.olderSettledCursorsByProjectId['["proj-a"]']).toBeNull();

    // Project B can still load even though Project A is exhausted!
    const loadB = store.getState().loadOlderSettledThreads(["proj-b"], 25);
    const reqB = ws.findRequests("orchestration.getOlderSettledThreads")[1]!;
    expect(reqB.payload).toEqual({
      before: { settledAt: cut },
      limit: 25,
      projectIds: ["proj-b"],
    });
    ws.receiveJson({
      _tag: "Exit",
      requestId: reqB.id,
      exit: {
        _tag: "Success",
        value: {
          snapshotSequence: 7,
          threads: [
            makeThreadShell("old-b", {
              projectId: "proj-b",
              settledOverride: "settled",
              settledAt: "2026-11-25T09:00:00.000Z",
            }),
          ],
          counts: [],
        },
      },
    });
    await loadB;
    expect(store.getState().shell.threadsById["old-b"]?.id).toBe("old-b");

    store.getState().reset();
  });

  it("auto-skips already-loaded pages on All-projects Show 25 more and advances multi-project scope cursors cleanly", async () => {
    const { createStore, initialize } = makeStoreHarness();
    const store = createStore();

    const ws = await initialize(store);

    const shellSubReq = ws.findRequests("orchestration.subscribeShell")[0]!;
    const baseMs = Date.parse("2026-11-20T00:00:00.000Z");
    const cut = new Date(baseMs + 30 * 60_000).toISOString();
    // 25 newer rows in Project A + 1 older row in Project B.
    const projARows = Array.from({ length: 25 }, (_, idx) => {
      const rank = 25 - idx;
      const ts = new Date(baseMs + (rank + 1) * 60_000).toISOString();
      return makeThreadShell(`old-a-${String(rank).padStart(2, "0")}`, {
        projectId: "proj-a",
        settledOverride: "settled",
        settledAt: ts,
        updatedAt: ts,
      });
    });
    const projBRow = makeThreadShell("old-b-01", {
      projectId: "proj-b",
      settledOverride: "settled",
      settledAt: new Date(baseMs + 60_000).toISOString(),
      updatedAt: new Date(baseMs + 60_000).toISOString(),
    });

    ws.receiveJson({
      _tag: "Chunk",
      requestId: shellSubReq.id,
      values: [
        {
          kind: "snapshot",
          snapshot: {
            schemaVersion: 2,
            snapshotSequence: 10,
            projects: [],
            threads: [],
            archivedThreads: [],
            olderSettled: {
              before: cut,
              asOfSequence: 10,
              counts: [
                { projectId: "proj-a", count: 25 },
                { projectId: "proj-b", count: 1 },
              ],
            },
          },
        },
      ],
    });

    // 1. Pre-load Project A's 25 rows via Project A scope.
    const loadA = store.getState().loadOlderSettledThreads(["proj-a"], 25);
    const reqA = ws.findRequests("orchestration.getOlderSettledThreads")[0]!;
    ws.receiveJson({
      _tag: "Exit",
      requestId: reqA.id,
      exit: {
        _tag: "Success",
        value: { snapshotSequence: 11, threads: projARows, counts: [] },
      },
    });
    await loadA;
    expect(store.getState().shell.threadsById["old-a-25"]).toBeDefined();
    expect(store.getState().shell.threadsById["old-b-01"]).toBeUndefined();

    // Skip the unreadable page and the duplicate Project A page in one load.
    const loadAll = store.getState().loadOlderSettledThreads(undefined, 25);
    const reqAll1 = ws.findRequests("orchestration.getOlderSettledThreads")[1]!;
    expect(reqAll1.payload).toEqual({ before: { settledAt: cut }, limit: 25 });
    const scanCursor = {
      settledAt: new Date(baseMs + 27 * 60_000).toISOString(),
      threadId: "unreadable",
    };
    ws.receiveJson({
      _tag: "Exit",
      requestId: reqAll1.id,
      exit: {
        _tag: "Success",
        value: { snapshotSequence: 12, threads: [], counts: [], nextCursor: scanCursor },
      },
    });
    await Promise.resolve();
    await Promise.resolve();

    const reqDuplicate = ws.findRequests("orchestration.getOlderSettledThreads")[2]!;
    expect(reqDuplicate.payload).toEqual({ before: scanCursor, limit: 25 });
    ws.receiveJson({
      _tag: "Exit",
      requestId: reqDuplicate.id,
      exit: {
        _tag: "Success",
        value: { snapshotSequence: 12, threads: projARows, counts: [] },
      },
    });
    await Promise.resolve();
    await Promise.resolve();

    const reqAll2 = ws.findRequests("orchestration.getOlderSettledThreads")[3]!;
    expect(reqAll2.payload).toEqual({
      before: { settledAt: projARows.at(-1)!.settledAt!, threadId: projARows.at(-1)!.id },
      limit: 25,
    });
    ws.receiveJson({
      _tag: "Exit",
      requestId: reqAll2.id,
      exit: {
        _tag: "Success",
        value: { snapshotSequence: 13, threads: [projBRow], counts: [] },
      },
    });
    await loadAll;

    expect(store.getState().shell.threadsById["old-b-01"]?.id).toBe("old-b-01");
    expect(store.getState().shell.olderSettledCursor).toBeNull();
    expect(store.getState().shell.olderSettledLoading).toBe(false);

    // 3. Repeated multi-project loadOlderSettledThreads(["proj-a", "proj-b"]) advances its composite scope cursor cleanly.
    const cut2 = "2026-11-27T00:00:00.000Z";
    ws.receiveJson({
      _tag: "Chunk",
      requestId: shellSubReq.id,
      values: [
        {
          kind: "snapshot",
          snapshot: {
            schemaVersion: 2,
            snapshotSequence: 20,
            projects: [],
            threads: [],
            archivedThreads: [],
            olderSettled: {
              before: cut2,
              asOfSequence: 20,
              counts: [
                { projectId: "proj-a", count: 2 },
                { projectId: "proj-b", count: 1 },
              ],
            },
          },
        },
      ],
    });

    const multi1 = store.getState().loadOlderSettledThreads(["proj-a", "proj-b"], 2);
    const reqM1 = ws.findRequests("orchestration.getOlderSettledThreads")[4]!;
    expect(reqM1.payload).toEqual({
      before: { settledAt: cut2 },
      limit: 2,
      projectIds: ["proj-a", "proj-b"],
    });
    ws.receiveJson({
      _tag: "Exit",
      requestId: reqM1.id,
      exit: {
        _tag: "Success",
        value: {
          snapshotSequence: 21,
          threads: [
            makeThreadShell("m-1", {
              projectId: "proj-a",
              settledOverride: "settled",
              settledAt: "2026-11-26T10:00:00.000Z",
            }),
            makeThreadShell("m-2", {
              projectId: "proj-b",
              settledOverride: "settled",
              settledAt: "2026-11-26T09:00:00.000Z",
            }),
          ],
          counts: [],
        },
      },
    });
    await multi1;

    const multi2 = store.getState().loadOlderSettledThreads(["proj-b", "proj-a"], 2);
    const reqM2 = ws.findRequests("orchestration.getOlderSettledThreads")[5]!;
    expect(reqM2.payload).toEqual({
      before: { settledAt: "2026-11-26T09:00:00.000Z", threadId: "m-2" },
      limit: 2,
      projectIds: ["proj-b", "proj-a"],
    });
    ws.receiveJson({
      _tag: "Exit",
      requestId: reqM2.id,
      exit: {
        _tag: "Success",
        value: {
          snapshotSequence: 22,
          threads: [
            makeThreadShell("m-3", {
              projectId: "proj-a",
              settledOverride: "settled",
              settledAt: "2026-11-26T08:00:00.000Z",
            }),
          ],
          counts: [],
        },
      },
    });
    await multi2;

    expect(store.getState().shell.olderSettledCursorsByProjectId['["proj-a","proj-b"]']).toBeNull();
    const requestCountBeforeNoop = ws.findRequests("orchestration.getOlderSettledThreads").length;
    await store.getState().loadOlderSettledThreads(["proj-a", "proj-b"], 2);
    expect(ws.findRequests("orchestration.getOlderSettledThreads")).toHaveLength(
      requestCountBeforeNoop,
    );

    store.getState().reset();
  });

  it("discards an in-flight older-settled page when a resync snapshot moves the cutoff so all 105 settled threads remain reachable", async () => {
    const { createStore, initialize } = makeStoreHarness();
    const store = createStore();

    const ws = await initialize(store);

    const shellSubReq = ws.findRequests("orchestration.subscribeShell")[0]!;
    const baseMs = Date.parse("2026-11-01T00:00:00.000Z");
    const makeAll = (count: number) =>
      Array.from({ length: count }, (_, idx) => {
        const ts = new Date(baseMs + (idx + 1) * 60_000).toISOString();
        const projectId = idx % 3 === 0 ? "proj-b" : "proj-a";
        return makeThreadShell(`settled-${String(idx + 1).padStart(3, "0")}`, {
          projectId,
          settledOverride: "settled",
          settledAt: ts,
          updatedAt: ts,
        });
      });

    const queryOlder = (
      pool: ReturnType<typeof makeAll>,
      before: { readonly settledAt: string; readonly threadId?: string },
      limit: number,
      projectIds?: ReadonlyArray<string>,
    ) => {
      const eligible = pool
        .filter((row) => {
          if (projectIds && !projectIds.includes(row.projectId)) return false;
          const ts = row.settledAt!;
          if (ts < before.settledAt) return true;
          if (ts === before.settledAt && before.threadId !== undefined) {
            return row.id < before.threadId;
          }
          return false;
        })
        .toSorted((left, right) => right.settledAt!.localeCompare(left.settledAt!));
      return eligible.slice(0, limit);
    };

    const countOlder = (pool: ReturnType<typeof makeAll>, before: string) => {
      const counts = new Map<string, number>();
      for (const row of pool) {
        if (row.settledAt! < before) {
          counts.set(row.projectId, (counts.get(row.projectId) ?? 0) + 1);
        }
      }
      return Array.from(counts, ([projectId, count]) => ({ projectId, count }));
    };

    const all105 = makeAll(105);
    const initial75 = all105.slice(0, 75);
    const snap1Recent = initial75.slice(50);
    const cut1 = snap1Recent[0]!.settledAt!;

    ws.receiveJson({
      _tag: "Chunk",
      requestId: shellSubReq.id,
      values: [
        {
          kind: "snapshot",
          snapshot: {
            schemaVersion: 2,
            snapshotSequence: 100,
            projects: [],
            threads: snap1Recent,
            archivedThreads: [],
            olderSettled: {
              before: cut1,
              asOfSequence: 100,
              counts: countOlder(initial75, cut1),
            },
          },
        },
      ],
    });

    // 1. Page 25 older rows in Project A.
    const loadA = store.getState().loadOlderSettledThreads(["proj-a"], 25);
    const reqA = ws.findRequests("orchestration.getOlderSettledThreads")[0]!;
    const pageA = queryOlder(initial75, { settledAt: cut1 }, 25, ["proj-a"]);
    ws.receiveJson({
      _tag: "Exit",
      requestId: reqA.id,
      exit: { _tag: "Success", value: { snapshotSequence: 101, threads: pageA, counts: [] } },
    });
    await loadA;

    // 2. Start an All-projects page BEFORE the resync snapshot arrives, and hold its RPC response in flight.
    const staleAllLoad = store.getState().loadOlderSettledThreads(undefined, 25);
    const staleReq = ws.findRequests("orchestration.getOlderSettledThreads")[1]!;
    const stalePage = queryOlder(initial75, { settledAt: cut1 }, 25);

    // 3. While staleAllLoad is in flight, 30 more threads settle (76..105) and an authoritative snapshot shifts cutoff to cut2.
    const snap2Recent = all105.slice(80);
    const cut2 = snap2Recent[0]!.settledAt!;
    ws.receiveJson({
      _tag: "Chunk",
      requestId: shellSubReq.id,
      values: [
        {
          kind: "snapshot",
          snapshot: {
            schemaVersion: 2,
            snapshotSequence: 200,
            projects: [],
            threads: snap2Recent,
            archivedThreads: [],
            olderSettled: {
              before: cut2,
              asOfSequence: 200,
              counts: countOlder(all105, cut2),
            },
          },
        },
      ],
    });
    expect(store.getState().shell.olderSettledCursor).toEqual({ settledAt: cut2 });

    // 4. Now release the stale in-flight All-projects RPC response: it MUST be ignored and leave olderSettledCursor at cut2!
    ws.receiveJson({
      _tag: "Exit",
      requestId: staleReq.id,
      exit: { _tag: "Success", value: { snapshotSequence: 102, threads: stalePage, counts: [] } },
    });
    await staleAllLoad;
    expect(store.getState().shell.olderSettledCursor).toEqual({ settledAt: cut2 });
    expect(store.getState().shell.olderSettledLoading).toBe(false);

    // 5. Exhaust All projects from the preserved cut2 cursor (4 pages: 56..80, 31..55, 6..30, 1..5).
    let nextSeq = 201;
    const loadNextAllPage = async () => {
      const p = store.getState().loadOlderSettledThreads(undefined, 25);
      const req = ws.findRequests("orchestration.getOlderSettledThreads").at(-1)!;
      const payload = req.payload as {
        readonly before: { readonly settledAt: string; readonly threadId?: string };
        readonly limit: number;
        readonly projectIds?: ReadonlyArray<string>;
      };
      const page = queryOlder(all105, payload.before, payload.limit, payload.projectIds);
      ws.receiveJson({
        _tag: "Exit",
        requestId: req.id,
        exit: {
          _tag: "Success",
          value: { snapshotSequence: nextSeq++, threads: page, counts: [] },
        },
      });
      await p;
    };
    await loadNextAllPage();
    await loadNextAllPage();
    await loadNextAllPage();
    await loadNextAllPage();

    const loadedIds = Object.keys(store.getState().shell.threadsById);
    expect(loadedIds).toHaveLength(105);
    expect(store.getState().shell.threadsById["settled-076"]).toBeDefined();
    expect(store.getState().shell.threadsById["settled-080"]).toBeDefined();
    expect(store.getState().shell.olderSettledCursor).toBeNull();

    store.getState().reset();
  });

  it("forces a ClaudeVille portrait status refresh on WebSocket reconnect when portraits are enabled", async () => {
    vi.useFakeTimers();
    const { resetClaudeVillePortraitCacheForTest } = await import("./claudevillePortraitCache.ts");
    resetClaudeVillePortraitCacheForTest();
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ available: true, assetVersion: "v-rec" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

    const { createStore, initialize, sockets } = makeStoreHarness(
      {},
      { initialReconnectDelayMs: 50, maxReconnectDelayMs: 50 },
    );
    const store = createStore();

    try {
      const ws1 = await initialize(store);
      expect(fetchSpy).not.toHaveBeenCalled();

      // Drop WS -> reconnect -> triggers /api/claudeville/status?force=1 when enabled.
      ws1.close(1006, "Dropped");
      await vi.advanceTimersByTimeAsync(60);
      const ws2 = sockets[1]!;
      ws2.open();
      await Promise.resolve();

      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(fetchSpy).toHaveBeenCalledWith("/api/claudeville/status?force=1", {
        credentials: "include",
      });

      // Disable portraits -> subsequent reconnect does NOT fetch status.
      store.getState().setShowClaudeVillePortraits(false);
      fetchSpy.mockClear();
      ws2.close(1006, "Dropped again");
      await vi.advanceTimersByTimeAsync(60);
      const ws3 = sockets[2]!;
      ws3.open();
      await Promise.resolve();

      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      store.getState().reset();
      resetClaudeVillePortraitCacheForTest();
      vi.useRealTimers();
    }
  });
});

describe("cockpitStore drain, build and verification RPCs", () => {
  const buildInfo = {
    commitSha: "a".repeat(40),
    artifactId: "artifact-a",
    serviceManaged: true,
  } as const;
  const drainState = {
    draining: true,
    requestedAt: T0,
    deadlineAt: null,
    stagedRelease: "b".repeat(40),
    activeCount: 1,
    blockers: [{ threadId: "thread-1", kind: "active_run" as const }],
    reason: null,
  };

  function makeConfig(overrides: Partial<WireServerConfig> = {}): WireServerConfig {
    return {
      environment: {
        environmentId: "env-local",
        label: "Local",
        platform: { os: "linux", arch: "x64" },
        serverVersion: "0.1.0",
        capabilities: {},
      },
      auth: {
        policy: "loopback-browser",
        bootstrapMethods: ["one-time-token"],
        sessionMethods: ["browser-session-cookie"],
        sessionCookieName: "hobotnica_session_13873",
      },
      cwd: "/repo",
      settingsPath: "/repo/settings.json",
      providers: [],
      availableEditors: [],
      observability: {
        logsDirectoryPath: "/tmp",
        localTracingEnabled: true,
        otlpTracesEnabled: false,
        otlpMetricsEnabled: false,
        otlpLogsEnabled: false,
      },
      settings: {} as unknown as WireServerSettings,
      ...overrides,
    };
  }

  async function connectedStore(reloadPage = vi.fn()) {
    const storage = makeMemoryStorage();
    const { createStore, initialize } = makeStoreHarness(
      {
        storage,
        reloadPage,
        setDocumentTitle: defaultSetDocumentTitle,
      },
      { url: SOCKET_URL },
    );
    const store = createStore();
    const ws = await initialize(store);
    return { store, ws, storage, reloadPage };
  }

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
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

  it("pins the first buildInfo as the loaded bundle identity", async () => {
    const { store, ws } = await connectedStore();
    const cfgReq = ws.findRequests("subscribeServerConfig")[0]!;
    ws.receiveJson({
      _tag: "Chunk",
      requestId: cfgReq.id,
      values: [{ version: 1, type: "snapshot", config: makeConfig({ buildInfo }) }],
    });
    expect(store.getState().bundleBuildInfo).toEqual(buildInfo);

    const next = { ...buildInfo, commitSha: "c".repeat(40), artifactId: "artifact-c" };
    ws.receiveJson({
      _tag: "Chunk",
      requestId: cfgReq.id,
      values: [{ version: 1, type: "snapshot", config: makeConfig({ buildInfo: next }) }],
    });
    expect(store.getState().serverConfig.config?.buildInfo).toEqual(next);
    expect(store.getState().bundleBuildInfo).toEqual(buildInfo);
  });

  it("sends drain RPCs and applies the returned drain state", async () => {
    const { store, ws } = await connectedStore();
    const cfgReq = ws.findRequests("subscribeServerConfig")[0]!;
    ws.receiveJson({
      _tag: "Chunk",
      requestId: cfgReq.id,
      values: [{ version: 1, type: "snapshot", config: makeConfig({ buildInfo }) }],
    });

    const requested = store.getState().requestDrainAndRestart({ stagedRelease: "b".repeat(40) });
    const drainReq = ws.findRequests("system.requestDrainAndRestart")[0]!;
    expect(drainReq.payload).toEqual({ stagedRelease: "b".repeat(40) });
    ws.receiveJson({
      _tag: "Exit",
      requestId: drainReq.id,
      exit: { _tag: "Success", value: drainState },
    });
    await expect(requested).resolves.toEqual(drainState);
    expect(store.getState().serverConfig.config?.drainState).toEqual(drainState);

    const cancelled = store.getState().cancelDrain();
    const cancelReq = ws.findRequests("system.cancelDrain")[0]!;
    expect(cancelReq.payload).toEqual({});
    const idle = { ...drainState, draining: false, activeCount: 0, blockers: [] };
    ws.receiveJson({
      _tag: "Exit",
      requestId: cancelReq.id,
      exit: { _tag: "Success", value: idle },
    });
    await cancelled;
    expect(store.getState().serverConfig.config?.drainState?.draining).toBe(false);
  });

  it("deletes a project with optional force, surfaces not-empty refusals, and drops a removed project filter", async () => {
    const { store, ws } = await connectedStore();
    store.getState().setSelectedProjectFilterId("proj-a");

    const refused = store.getState().deleteProject("proj-a");
    const refusedReq = ws.findRequests("projects.mutate")[0]!;
    expect(refusedReq.payload).toEqual({
      type: "project.delete",
      commandId: expect.any(String),
      projectId: "proj-a",
    });
    ws.receiveJson({
      _tag: "Exit",
      requestId: refusedReq.id,
      exit: {
        _tag: "Failure",
        cause: [
          {
            _tag: "Fail",
            error: {
              _tag: "ProjectMutationError",
              commandId: "cmd-1",
              message: "Project proj-a is not empty.",
            },
          },
        ],
      },
    });
    await expect(refused).rejects.toThrow("Project proj-a is not empty.");
    expect(store.getState().selectedProjectFilterId).toBe("proj-a");

    const forced = store.getState().deleteProject("proj-a", { force: true });
    const forcedReq = ws.findRequests("projects.mutate")[1]!;
    expect(forcedReq.payload).toMatchObject({
      type: "project.delete",
      projectId: "proj-a",
      force: true,
    });
    ws.receiveJson({
      _tag: "Exit",
      requestId: forcedReq.id,
      exit: { _tag: "Success", value: { id: "proj-a" } },
    });
    await forced;
    expect(store.getState().selectedProjectFilterId).toBeNull();

    // Another client removing the filtered project also falls back to All projects.
    const shellReq = ws.findRequests("orchestration.subscribeShell")[0]!;
    ws.receiveJson({
      _tag: "Chunk",
      requestId: shellReq.id,
      values: [
        {
          kind: "snapshot",
          snapshot: {
            schemaVersion: 2,
            snapshotSequence: 10,
            projects: [
              {
                id: "proj-b",
                title: "b",
                workspaceRoot: "/repo/b",
                defaultModelSelection: null,
                scripts: [],
                createdAt: T0,
                updatedAt: T0,
              },
            ],
            threads: [],
            archivedThreads: [],
          },
        },
        { kind: "synchronized" },
      ],
    });
    store.getState().setSelectedProjectFilterId("proj-b");
    ws.receiveJson({
      _tag: "Chunk",
      requestId: shellReq.id,
      values: [{ kind: "project.removed", projectId: "proj-b", sequence: 11 }],
    });
    expect(store.getState().shell.projectsById["proj-b"]).toBeUndefined();
    expect(store.getState().selectedProjectFilterId).toBeNull();
  });

  const projectRemovalSnapshot = (sequence: number, projectIds: ReadonlyArray<string>) => ({
    kind: "snapshot",
    snapshot: {
      schemaVersion: 2,
      snapshotSequence: sequence,
      projects: projectIds.map((id) => ({
        id,
        title: id,
        workspaceRoot: `/repo/${id}`,
        defaultModelSelection: null,
        scripts: [],
        createdAt: T0,
        updatedAt: T0,
      })),
      threads: [
        makeThreadShell("t-a", { projectId: "proj-a" }),
        makeThreadShell("t-a2", { projectId: "proj-a" }),
        makeThreadShell("t-b", { projectId: "proj-b" }),
      ].filter((thread) => projectIds.includes(thread.projectId)),
      archivedThreads: [],
    },
  });

  async function storeWithActiveProjectThread() {
    const connected = await connectedStore();
    const { store, ws } = connected;
    const shellReq = ws.findRequests("orchestration.subscribeShell")[0]!;
    ws.receiveJson({
      _tag: "Chunk",
      requestId: shellReq.id,
      values: [projectRemovalSnapshot(10, ["proj-a", "proj-b"]), { kind: "synchronized" }],
    });
    store.getState().selectThread("t-a");
    const projection = makeCommandProjection("t-a");
    ws.receiveJson({
      _tag: "Chunk",
      requestId: ws.findRequests("orchestration.subscribeThread")[0]!.id,
      values: [
        {
          kind: "snapshot",
          snapshotSequence: 10,
          projection: { ...projection, thread: { ...projection.thread, projectId: "proj-a" } },
        },
      ],
    });
    for (const threadId of ["t-a", "t-a2", "t-b"]) {
      store
        .getState()
        .updateThreadDraft(threadId, () => ({ text: `draft ${threadId}`, attachments: [] }));
      void store.getState().loadThreadSubagents(threadId);
    }
    return { ...connected, shellReq };
  }

  const expectProjectAForgotten = (store: ReturnType<typeof createCockpitStore>) => {
    const state = store.getState();
    expect(state.activeThreadId).toBeNull();
    expect(Object.keys(state.draftsByThreadId)).toEqual(["t-b"]);
    expect(Object.keys(state.threadSubagentsByThreadId)).toEqual(["t-b"]);
  };

  it("discards late upload results after draft and upload-only project cleanup", async () => {
    const { store, ws, shellReq } = await storeWithActiveProjectThread();
    const pending = Promise.withResolvers<WireChatAttachment>();
    store.setState({ uploadAttachment: () => pending.promise });
    store.getState().clearThreadDraft("t-a2");
    for (const id of ["t-a", "t-a2", "t-b"]) {
      store.getState().startDraftImageUploads(id, id, [new File(["a"], "a.png")]);
    }
    store.getState().clearThreadDraft("t-a");
    expect(store.getState().pendingUploadsByDraftKey["t-a"]).toBeUndefined();
    ws.receiveJson({
      _tag: "Chunk",
      requestId: shellReq.id,
      values: [{ kind: "thread.removed", location: "active", threadId: "t-a2", sequence: 11 }],
    });
    ws.receiveJson({
      _tag: "Chunk",
      requestId: shellReq.id,
      values: [{ kind: "project.removed", projectId: "proj-a", sequence: 12 }],
    });
    expect(Object.keys(store.getState().pendingUploadsByDraftKey)).toEqual(["t-b"]);
    pending.resolve({ type: "image", id: "a", name: "a.png", mimeType: "image/png", sizeBytes: 1 });
    await pending.promise;
    expectProjectAForgotten(store);
    expect(store.getState().draftsByThreadId["t-b"]?.attachments).toHaveLength(1);
    store.getState().reset();
  });

  it("clears the selection, drafts and subagents of a project this client removes", async () => {
    const { store, ws, storage } = await storeWithActiveProjectThread();
    expect(store.getState().activeThreadId).toBe("t-a");

    const removed = store.getState().deleteProject("proj-a", { force: true });
    const request = ws.findRequests("projects.mutate")[0]!;
    ws.receiveJson({
      _tag: "Exit",
      requestId: request.id,
      exit: { _tag: "Success", value: { id: "proj-a" } },
    });
    await removed;

    expectProjectAForgotten(store);
    expect(readPersistedNavigation(storage).activeThreadId).toBeNull();
  });

  it.each(["project.removed", "snapshot"] as const)(
    "clears the selection, drafts and subagents of a project another client removes (%s)",
    async (via) => {
      const { store, ws, shellReq, storage } = await storeWithActiveProjectThread();
      // The server deletes the project's threads before the project itself.
      ws.receiveJson({
        _tag: "Chunk",
        requestId: shellReq.id,
        values: [
          { kind: "thread.removed", threadId: "t-a", location: "active", sequence: 11 },
          { kind: "thread.removed", threadId: "t-a2", location: "active", sequence: 12 },
        ],
      });
      expect(store.getState().activeThreadId).toBe("t-a");
      ws.receiveJson({
        _tag: "Chunk",
        requestId: shellReq.id,
        values: [
          via === "snapshot"
            ? projectRemovalSnapshot(13, ["proj-b"])
            : { kind: "project.removed", projectId: "proj-a", sequence: 13 },
        ],
      });

      expect(store.getState().activeThreadId).toBeNull();
      expect(readPersistedNavigation(storage).activeThreadId).toBeNull();
      expect(store.getState().draftsByThreadId).not.toHaveProperty("t-a");
      expect(store.getState().draftsByThreadId).toHaveProperty("t-b");
      expect(store.getState().threadSubagentsByThreadId).not.toHaveProperty("t-a");
      expect(store.getState().threadSubagentsByThreadId).toHaveProperty("t-b");
    },
  );

  it("lets Escape cancel an idle Settings project removal before closing Settings", () => {
    const store = createCockpitStore({ storage: makeMemoryStorage() });
    store.getState().openSettingsModal("general");
    store.getState().setSettingsProjectRemoval({ projectId: "proj-a", pending: true });
    store.getState().closeSettingsModal();
    expect(store.getState().settingsModalOpen).toBe(true);
    expect(store.getState().settingsProjectRemoval).toEqual({ projectId: "proj-a", pending: true });

    store.getState().setSettingsProjectRemoval({ projectId: "proj-a", pending: false });
    store.getState().closeSettingsModal();
    expect(store.getState().settingsModalOpen).toBe(true);
    expect(store.getState().settingsProjectRemoval).toBeNull();

    store.getState().closeSettingsModal();
    expect(store.getState().settingsModalOpen).toBe(false);
  });

  it("flushes debounced composer drafts before reloading the UI", async () => {
    const reloadPage = vi.fn();
    const { store, storage } = await connectedStore(reloadPage);
    store.getState().updateThreadDraft("thread-1", (current) => ({ ...current, text: "unsent" }));
    expect(readPersistedDrafts(storage)).toEqual({});

    reloadPage.mockImplementation(() => {
      expect(readPersistedDrafts(storage)["thread-1"]?.text).toBe("unsent");
    });
    store.getState().reloadUi();
    expect(reloadPage).toHaveBeenCalledTimes(1);
  });

  it("inserts dictation into the selected draft or an explicit target without sending", async () => {
    const { store, ws, storage } = await connectedStore();
    const requestId = ws.findRequests("cockpit.subscribeUiCommands")[0]!.id;
    const dictate = (text: string, targetThreadId: string | null = null, mode = "append") =>
      ws.receiveJson({
        _tag: "Chunk",
        requestId,
        values: [
          {
            type: "insertDictation",
            source: "external_dictation",
            targetThreadId,
            text,
            mode,
            receivedAt: T0,
          },
        ],
      });
    const draft = (key: string) => store.getState().draftsByThreadId[key]?.text;
    dictate("New");
    expect(draft(NEW_THREAD_DRAFT_KEY)).toBe("New");
    store.getState().selectThread("one");
    dictate("Прва\u0000\u202e");
    dictate("друга\n");
    dictate("трећа\t");
    dictate("четврта");
    expect(draft("one")).toBe("Прва друга\nтрећа\tчетврта");
    dictate("original", "two");
    dictate("new text", "two", "replace");
    expect(draft("two")).toBe("new text");
    expect(store.getState().activeThreadId).toBe("one");
    expect(store.getState().lastDictationUndo).toEqual({
      draftKey: "two",
      previousText: "original",
      insertedText: "new text",
    });
    store.getState().flushUnsavedWork();
    expect(readPersistedDrafts(storage).two?.text).toBe("new text");
    expect(store.getState().undoLastDictation("one")).toBe(false);
    expect(store.getState().undoLastDictation("two")).toBe(true);
    expect(draft("two")).toBe("original");
    expect(store.getState().undoLastDictation("two")).toBe(false);
    store.getState().flushUnsavedWork();
    expect(readPersistedDrafts(storage).two?.text).toBe("original");
    expect(ws.findRequests("orchestration.dispatchCommand")).toHaveLength(0);
    expect(ws.findRequests("orchestration.launchThread")).toHaveLength(0);
    store.getState().reset();
  });

  it("validates CLI voice state before forwarding it", () => {
    const command = {
      type: "voiceStateChanged",
      source: "voice_control",
      phase: "recording",
      captureId: "abc",
      targetThreadId: "one",
      startedAtMs: 0,
      truncatedByCap: false,
    };
    expect(validateCockpitUiCommand({ ...command, errorMessage: "a\u0000b" })).toEqual({
      ...command,
      errorMessage: "ab",
    });
    for (const invalid of [
      { phase: "unknown" },
      { captureId: " " },
      { captureId: "x".repeat(257) },
      { source: "external_dictation" },
      { targetThreadId: "constructor" },
      { startedAtMs: -1 },
      { startedAtMs: Infinity },
      { errorMessage: true },
      { truncatedByCap: 1 },
    ]) {
      expect(validateCockpitUiCommand({ ...command, ...invalid })).toBeNull();
    }
  });

  it("bounds untrusted dictation and clears undo on edit, submission, discard and reset", async () => {
    const { store, ws } = await connectedStore();
    const requestId = ws.findRequests("cockpit.subscribeUiCommands")[0]!.id;
    const command = {
      type: "insertDictation",
      source: "external_dictation",
      mode: "append",
      targetThreadId: "one",
      text: "hello",
      receivedAt: T0,
    };
    const dictate = (patch: Record<string, unknown> = {}) =>
      ws.receiveJson({ _tag: "Chunk", requestId, values: [{ ...command, ...patch }] });
    for (const targetThreadId of [
      "",
      " one",
      "__proto__",
      "constructor",
      "prototype",
      "x".repeat(257),
      "bad\u202e",
      undefined,
    ]) {
      dictate({ targetThreadId });
    }
    dictate({ mode: "send" });
    dictate({ source: "githobotnica" });
    dictate({ text: " \t\u202e\u0001" });
    dictate({ text: 1 });
    dictate({ cleaned: 1 });
    dictate({ rawText: false });
    expect(store.getState().draftsByThreadId).toEqual({});
    store.getState().updateThreadDraft("one", (draft) => ({ ...draft, text: "First" }));
    dictate({ source: "voice_control", rawText: "\u0000" + "ћ".repeat(20000), cleaned: true });
    expect(store.getState().draftsByThreadId.one?.text).toBe("First hello");
    expect(store.getState().useRawDictationTranscript("two")).toBe(false);
    expect(store.getState().useRawDictationTranscript("one")).toBe(true);
    expect(store.getState().draftsByThreadId.one?.text).toBe("First " + "ћ".repeat(16384));
    expect(store.getState().useRawDictationTranscript("one")).toBe(false);
    expect(store.getState().undoLastDictation("one")).toBe(true);
    expect(store.getState().draftsByThreadId.one?.text).toBe("First");
    dictate({ text: "ћ".repeat(20000), mode: "replace" });
    expect(store.getState().draftsByThreadId.one?.text).toBe("ћ".repeat(16384));
    store.getState().updateThreadDraft("two", (draft) => ({ ...draft, text: "manual" }));
    expect(store.getState().lastDictationUndo?.draftKey).toBe("one");
    store.getState().updateThreadDraft("one", (draft) => ({ ...draft, text: "edited" }));
    expect(store.getState().undoLastDictation("one")).toBe(false);
    dictate();
    store.getState().clearSubmittedDraft("one", { text: "edited hello", attachmentIds: [] });
    expect(store.getState().lastDictationUndo).toBeNull();
    dictate();
    store.getState().clearThreadDraft("one");
    expect(store.getState().lastDictationUndo).toBeNull();
    dictate();
    store.getState().reset();
    expect(store.getState().lastDictationUndo).toBeNull();
  });

  it("handles incoming focus and insertDraft UI commands without clobbering existing drafts", async () => {
    const { store, ws } = await connectedStore();
    const uiCmdReq = ws.findRequests("cockpit.subscribeUiCommands")[0]!;

    ws.receiveJson({
      _tag: "Chunk",
      requestId: uiCmdReq.id,
      values: [
        {
          type: "focus",
          mode: "follow",
          threadId: "thread-remote",
          subagentId: null,
          childThreadId: null,
          issuedAtMs: 500,
        },
      ],
    });
    expect(store.getState().activeThreadId).toBe("thread-remote");

    // Incoming insertDraft stores handoff without switching threads or touching draftsByThreadId.
    store
      .getState()
      .updateThreadDraft("thread-remote", () => ({ text: "keep me", attachments: [] }));
    ws.receiveJson({
      _tag: "Chunk",
      requestId: uiCmdReq.id,
      values: [
        {
          type: "insertDraft",
          source: "githobotnica",
          targetThreadId: "thread-other",
          candidateThreadIds: [],
          kind: "diff_hunk",
          title: "Patch hunk",
          content: "+hello",
          untrustedExternal: false,
          receivedAt: "2026-11-29T10:00:00.000Z",
        },
      ],
    });
    expect(store.getState().activeThreadId).toBe("thread-remote");
    expect(store.getState().draftsByThreadId["thread-remote"]?.text).toBe("keep me");
    expect(store.getState().pendingGitHobotnicaDrafts).toHaveLength(1);
    expect(store.getState().pendingGitHobotnicaDrafts[0]?.targetThreadId).toBe("thread-other");

    store.getState().reset();
  });

  it("preserves active Caelestia root tokens and cache across transient WS disconnects, and clears them on explicit Nightrunner or session expiry", async () => {
    vi.useFakeTimers();
    const storage = makeMemoryStorage();
    resetThemeSyncForTest({ storage });
    try {
      const { createStore, initialize, sockets } = makeStoreHarness(
        {
          storage,
          setDocumentTitle: defaultSetDocumentTitle,
        },
        { url: SOCKET_URL },
      );
      const store = createStore();

      const caelestiaTheme: WireServerTheme = {
        active: "caelestia",
        schemeName: "Twilight",
        mode: "dark",
        updatedAt: T0,
        tokens: {
          "--surface-canvas": "#141218",
          "--surface-panel": "#1d1b20",
          "--surface-rail": "#0f0d13",
          "--ink-primary": "#e6e1e5",
          "--ink-secondary": "#cac4d0",
          "--accent-primary": "#d0bcff",
          "--accent-primary-foreground": "#381e72",
        },
        htmlRenderTheme: {
          "--background": "#141218",
          "--foreground": "#e6e1e5",
        },
      };

      const ws1 = await initialize(store);
      const cfgReq1 = ws1.findRequests("subscribeServerConfig")[0]!;
      ws1.receiveJson({
        _tag: "Chunk",
        requestId: cfgReq1.id,
        values: [
          {
            version: 1,
            type: "snapshot",
            config: makeConfig({ theme: caelestiaTheme }),
          },
        ],
      });

      expect(store.getState().serverTheme).toEqual(caelestiaTheme);
      expect(document.documentElement.style.getPropertyValue("--surface-canvas")).toBe("#141218");
      expect(storage.getItem(PERSISTENCE_KEYS.themeCache)).toContain("Twilight");

      // Transient WS disconnect must preserve root overrides, store state, and localStorage cache.
      ws1.dropConnection();
      expect(store.getState().connectionState).toBe("reconnecting");
      expect(store.getState().serverTheme).toEqual(caelestiaTheme);
      expect(document.documentElement.style.getPropertyValue("--surface-canvas")).toBe("#141218");
      expect(storage.getItem(PERSISTENCE_KEYS.themeCache)).toContain("Twilight");

      // Reconnecting stays Caelestia without flashing to Obsidian.
      await vi.advanceTimersByTimeAsync(250);
      const ws2 = sockets[1]!;
      ws2.open();
      expect(document.documentElement.style.getPropertyValue("--surface-canvas")).toBe("#141218");
      expect(storage.getItem(PERSISTENCE_KEYS.themeCache)).toContain("Twilight");

      // Explicit Nightrunner resolution from server clears root tokens and localStorage cache.
      const cfgReq2 = ws2.findRequests("subscribeServerConfig")[0]!;
      ws2.receiveJson({
        _tag: "Chunk",
        requestId: cfgReq2.id,
        values: [
          {
            version: 1,
            type: "snapshot",
            config: makeConfig({ theme: { active: "nightrunner" } }),
          },
        ],
      });
      expect(store.getState().serverTheme).toEqual({ active: "nightrunner" });
      expect(document.documentElement.style.getPropertyValue("--surface-canvas")).toBe("");
      expect(document.documentElement.dataset.theme).toBe("nightrunner");
      expect(storage.getItem(PERSISTENCE_KEYS.themeCache)).toBeNull();

      // Re-apply Caelestia, then verify auth reset (unauthenticated WS close) clears tokens + cache.
      ws2.receiveJson({
        _tag: "Chunk",
        requestId: cfgReq2.id,
        values: [
          {
            version: 1,
            type: "snapshot",
            config: makeConfig({ theme: caelestiaTheme }),
          },
        ],
      });
      expect(document.documentElement.style.getPropertyValue("--surface-canvas")).toBe("#141218");
      expect(storage.getItem(PERSISTENCE_KEYS.themeCache)).toContain("Twilight");

      ws2.close(4401, "Session expired");
      expect(store.getState().authStatus).toBe("unauthenticated");
      expect(store.getState().serverTheme).toBeNull();
      expect(document.documentElement.style.getPropertyValue("--surface-canvas")).toBe("");
      expect(storage.getItem(PERSISTENCE_KEYS.themeCache)).toBeNull();

      store.getState().reset();
    } finally {
      resetThemeSyncForTest({ storage });
      vi.useRealTimers();
    }
  });
});

describe("cockpitStore narrow overlays, Council wave continuity, and the runtime popover", () => {
  const inspectTarget = (key: string, owningThreadId = "thread-1") => ({
    key,
    owningThreadId,
    subagentId: key,
    childThreadId: key,
    origin: "app_owned" as const,
  });

  const projectionSeat = (childThreadId: string) => ({
    id: `seat-${childThreadId}`,
    threadId: "thread-1",
    runId: "run-1",
    parentNodeId: "node-1",
    origin: "app_owned" as const,
    createdBy: "agent" as const,
    driver: "codex",
    providerInstanceId: "codex",
    providerThreadId: null,
    childThreadId,
    nativeTaskRef: null,
    prompt: "Review",
    title: childThreadId,
    model: "gpt-6.2-sol",
    status: "running" as const,
    result: null,
    startedAt: T0,
    completedAt: null,
    updatedAt: T0,
  });

  it("leaves Fleet unset at 990px across projection, telemetry, and subagent-page hydration", async () => {
    let viewportWidth = 990;
    const { createStore, initialize } = makeStoreHarness({
      getViewportWidth: () => viewportWidth,
    });
    const store = createStore();
    const ws = await initialize(store);
    store.getState().selectThread("thread-1");

    const threadReq = ws
      .findRequests("orchestration.subscribeThread")
      .find((request) => request.payload.threadId === "thread-1")!;
    ws.receiveJson({
      _tag: "Chunk",
      requestId: threadReq.id,
      values: [
        {
          kind: "snapshot",
          snapshotSequence: 1,
          projection: {
            ...makeCommandProjection("thread-1"),
            subagents: [projectionSeat("child-a"), projectionSeat("child-b")],
          },
        },
      ],
    });
    expect(store.getState().activeThread.projection?.subagents).toHaveLength(2);
    expect(store.getState().fleetOpenByThreadId).not.toHaveProperty("thread-1");

    const telemetryReq = ws.findRequests("orchestration.subscribeSubagentTelemetry")[0]!;
    const sendTelemetry = () =>
      ws.receiveJson({
        _tag: "Chunk",
        requestId: telemetryReq.id,
        values: [
          {
            type: "upsert",
            serverTimeMs: 100,
            entries: [
              makeTelemetryEntry({
                key: "child-a",
                subagentId: "child-a",
                owningThreadId: "thread-1",
              }),
            ],
          },
        ],
      });
    sendTelemetry();
    expect(store.getState().subagentTelemetryByKey["child-a"]).toBeDefined();
    expect(store.getState().fleetOpenByThreadId).not.toHaveProperty("thread-1");

    const pageReq = ws.findRequests("orchestration.getThreadSubagents")[0]!;
    ws.receiveJson({
      _tag: "Exit",
      requestId: pageReq.id,
      exit: {
        _tag: "Success",
        value: {
          entries: [
            makeSubagentSummary({ key: "child-a", subagentId: "child-a", threadId: "thread-1" }),
          ],
          nextCursor: null,
        },
      },
    });
    await Promise.resolve();
    expect(store.getState().threadSubagentsByThreadId["thread-1"]?.entries).toHaveLength(1);
    expect(store.getState().fleetOpenByThreadId).not.toHaveProperty("thread-1");

    // Where the Stage docks inline, hydration still pins Fleet open.
    viewportWidth = 1440;
    sendTelemetry();
    expect(store.getState().fleetOpenByThreadId["thread-1"]).toBe(true);
    store.getState().reset();
  });

  it("never stacks the nav overlay with half-tile Fleet or Inspector drawers", async () => {
    let viewportWidth = 990;
    const { createStore, initialize } = makeStoreHarness({
      getViewportWidth: () => viewportWidth,
    });
    const store = createStore();
    await initialize(store);
    store.getState().selectThread("thread-1");

    // Open Stage, then the nav overlay: Fleet returns to its width default instead of stacking.
    store.getState().setFleetRailOpen("thread-1", true);
    store.getState().setNavOverlayOpen(true);
    expect(store.getState().navOverlayOpen).toBe(true);
    expect(store.getState().fleetOpenByThreadId).not.toHaveProperty("thread-1");

    // Opening a drawer closes the nav overlay.
    store.getState().setFleetRailOpen("thread-1", true);
    expect(store.getState().navOverlayOpen).toBe(false);
    store.getState().setFleetRailOpen("thread-1", false);

    store.getState().setNavOverlayOpen(true);
    store.getState().inspectSubagent(inspectTarget("child-a"));
    expect(store.getState().navOverlayOpen).toBe(false);
    expect(store.getState().halfTileMode).toBe("inspect");

    // The nav overlay hides the Inspector drawer as well, keeping the inspection for Alt+4.
    store.getState().setNavOverlayOpen(true);
    expect(store.getState().halfTileMode).toBe("orchestrate");
    expect(store.getState().inspectedChild.target?.key).toBe("child-a");

    store.getState().setHalfTileMode("inspect");
    expect(store.getState().navOverlayOpen).toBe(false);
    store.getState().setHalfTileMode("orchestrate");

    // Wide layouts dock the Stage inline, so the nav overlay leaves it alone.
    viewportWidth = 1440;
    store.getState().setFleetRailOpen("thread-1", true);
    store.getState().setNavOverlayOpen(true);
    expect(store.getState().fleetOpenByThreadId["thread-1"]).toBe(true);
    expect(store.getState().navOverlayOpen).toBe(true);
    store.getState().reset();
  });

  it.each(["triage", "council"] as const)(
    "returns to the exact cross-wave comparison after an inspection and %s",
    async (lens) => {
      const { createStore, initialize } = makeStoreHarness({ getViewportWidth: () => 1440 });
      const store = createStore();
      const ws = await initialize(store);
      const state = store.getState;
      const owner = "thread-1";
      state().selectThread(owner);
      store.setState((s) => ({
        shell: { ...s.shell, threadsById: { [owner]: makeThreadShell(owner) } },
      }));
      const request = ws
        .findRequests("orchestration.subscribeThread")
        .find((r) => r.payload.threadId === owner)!;
      ws.receiveJson({
        _tag: "Chunk",
        requestId: request.id,
        values: [
          {
            kind: "snapshot",
            snapshotSequence: 1,
            projection: {
              ...makeCommandProjection(owner),
              subagents: ["x", "y", "z"].map(projectionSeat),
            },
          },
        ],
      });
      state().togglePinForCompare(owner, "z");
      state().openCompareWithKeys(owner, ["x", "y"]);
      state().inspectSubagent({ ...inspectTarget("y"), subagentId: "seat-y" });
      expect(state().activeLens).toBe("synapse");
      expect(state().attentionReturnPoint?.compare?.seatKeys).toEqual(["x", "y"]);
      state().setActiveLens(lens);
      if (lens === "triage") state().returnToInterruptedWork();
      expect(state().activeLens).toBe("council");
      expect(state().compareSeatKeysByThreadId[owner]).toEqual(["x", "y"]);
      expect(state().pinnedCompareKeysByThreadId[owner]).toEqual(["z"]);
      expect(state().attentionReturnPoint).toBeNull();
      expect(state().inspectedChild.target).toBeNull();
      state().reset();
    },
  );

  it("keeps the selected wave's exact seats across Alt+C, inspecting a seat, and returning to Council", async () => {
    const { createStore, initialize } = makeStoreHarness({ getViewportWidth: () => 1440 });
    const store = createStore();
    await initialize(store);
    store.getState().selectThread("thread-1");
    const seat = (key: string, waveId: string, startedAtMs: number) =>
      makeTelemetryEntry(
        { key, subagentId: key, owningThreadId: "thread-1", waveId, title: key },
        startedAtMs,
      );
    store.setState({
      subagentTelemetryByKey: {
        "old-a": seat("old-a", "run-1:wave-0", 1_000),
        "old-b": seat("old-b", "run-1:wave-0", 2_000),
        "new-a": seat("new-a", "run-2:wave-0", 50_000),
        "new-b": seat("new-b", "run-2:wave-0", 60_000),
        solo: seat("solo", "run-3:wave-0", 90_000),
      },
      pinnedCompareKeysByThreadId: { "thread-1": ["new-a", "new-b"] },
    });
    const councilKeys = () => store.getState().compareSeatKeysByThreadId["thread-1"];

    // Without an explicit wave Council resolves pins live, as before.
    expect(resolveCouncilSeatKeys(store.getState(), "thread-1")).toEqual(["new-a", "new-b"]);
    store.getState().setCompareOpen(true);
    expect(store.getState().compareSeatKeysByThreadId).toEqual({});
    store.getState().setCompareOpen(false);

    // The wave switcher picks the older wave; pins from the newer wave no longer win.
    store.getState().setSelectedWaveIdForThread("thread-1", "run-1:wave-0");
    expect(resolveCouncilSeatKeys(store.getState(), "thread-1")).toEqual(["old-a", "old-b"]);
    store.getState().setCompareOpen(true);
    expect(store.getState().activeLens).toBe("council");
    expect(councilKeys()).toEqual(["old-a", "old-b"]);

    store.getState().inspectSubagent(inspectTarget("old-b"));
    expect(store.getState().activeLens).toBe("synapse");
    expect(store.getState().compareSeatKeysByThreadId).toEqual({});

    store.getState().setCompareOpen(true);
    expect(councilKeys()).toEqual(["old-a", "old-b"]);

    store.getState().setActiveLens("synapse");
    store.getState().setActiveLens("council");
    expect(store.getState().compareOpen).toBe(true);
    expect(councilKeys()).toEqual(["old-a", "old-b"]);

    // A selected single-seat wave cannot be compared, so pins take over again.
    store.getState().setActiveLens("synapse");
    store.getState().setSelectedWaveIdForThread("thread-1", "run-3:wave-0");
    expect(resolveCouncilSeatKeys(store.getState(), "thread-1")).toEqual(["new-a", "new-b"]);
    store.getState().reset();
  });

  it("keeps the runtime popover in the store, closes it under covering layers, and resets it", () => {
    const store = createCockpitStore({ storage: makeMemoryStorage(), getViewportWidth: () => 990 });
    expect(store.getState().runtimePopoverOpen).toBe(false);
    store.getState().setRuntimePopoverOpen(true);
    store.getState().setNavOverlayOpen(true);
    expect(store.getState().runtimePopoverOpen).toBe(false);

    store.getState().setRuntimePopoverOpen(true);
    store.getState().setFleetRailOpen("thread-1", true);
    expect(store.getState().runtimePopoverOpen).toBe(false);

    store.getState().setRuntimePopoverOpen(true);
    store.getState().reset();
    expect(store.getState().runtimePopoverOpen).toBe(false);
  });
});
