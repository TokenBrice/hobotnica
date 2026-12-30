import type {
  WireServerConfig,
  WireServerSettings,
  WireServerTheme,
} from "@hobotnica/contracts/cockpitWireTypes";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { FakeWebSocket } from "../testUtils/FakeWebSocket.ts";
import {
  T0,
  SOCKET_URL,
  makeStoreProvider,
  makeThreadShell,
  makeCommandProjection,
  makeCmd,
  socketRpcClient,
  makeStoreHarness,
  syncLaunchShell,
  makeServerConfig as makeConfig,
  makeConnectedStore as connectedStore,
} from "../testUtils/cockpitStoreHarness.ts";
import { makeMemoryStorage } from "../testUtils/cockpitDataFixtures.ts";
import { CockpitHttpError, fetchAuthSession } from "../wire/httpClient.ts";
import { createTestCockpitStore as createCockpitStore } from "../testUtils/cockpitStoreHarness.ts";
import { registerSessionTeardown } from "./cockpitStore.ts";
import { PERSISTENCE_KEYS } from "./localPersistence.ts";
import { commandOutputKey } from "./store/commandOutput.ts";
import type { CockpitStoreDependencies } from "./store/types.ts";
import { defaultSetDocumentTitle } from "./store/storeHelpers.ts";
import { resetThemeSyncForTest } from "./themeSync.ts";

describe("cockpitStore auth, bootstrap, themes, and lifecycle RPCs", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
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

  it("runs registered session teardowns before publishing a sign-out and a reset", async () => {
    const { createStore, initialize } = makeStoreHarness();
    const store = createStore();
    const seen: string[] = [];
    const unregister = registerSessionTeardown(() => seen.push(store.getState().authStatus));
    try {
      const ws = await initialize(store);
      ws.dropConnection(4401);
      expect(store.getState().authStatus).toBe("unauthenticated");
      expect(seen).toEqual(["authenticated"]);
      store.getState().reset();
      expect(seen).toEqual(["authenticated", "unauthenticated"]);
    } finally {
      unregister();
    }
    store.getState().reset();
    expect(seen).toHaveLength(2);
  });

  it("runs session teardown exactly once on failed authenticated bootstrap transitions", async () => {
    const seen: string[] = [];
    const bootstrapLocalAuth = vi
      .fn<() => Promise<{ readonly authenticated: boolean; readonly mode: "local" }>>()
      // Initial cold unauthenticated bootstrap does not tear down an active session.
      .mockResolvedValueOnce({ authenticated: false, mode: "local" })
      // Authenticated -> bootstrap returns { authenticated: false }.
      .mockResolvedValueOnce({ authenticated: true, mode: "local" })
      .mockResolvedValueOnce({ authenticated: false, mode: "local" })
      // Authenticated -> bootstrap rejects with non-401 error.
      .mockResolvedValueOnce({ authenticated: true, mode: "local" })
      .mockRejectedValueOnce(new Error("Gateway timeout"))
      // Authenticated -> bootstrap rejects with 401 CockpitHttpError.
      .mockResolvedValueOnce({ authenticated: true, mode: "local" })
      .mockRejectedValueOnce(new CockpitHttpError({ status: 401, message: "Expired" }));

    const { createStore, initialize } = makeStoreHarness({ bootstrapLocalAuth });
    const store = createStore();
    const unregister = registerSessionTeardown(() => seen.push(store.getState().authStatus));
    try {
      await store.getState().initialize();
      expect(store.getState().authStatus).toBe("unauthenticated");
      expect(seen).toEqual([]);

      await initialize(store);
      await store.getState().initialize();
      expect(store.getState().authStatus).toBe("unauthenticated");
      expect(seen).toEqual(["authenticated"]);

      await initialize(store);
      await expect(store.getState().initialize()).rejects.toThrow("Gateway timeout");
      expect(store.getState().authStatus).toBe("unauthenticated");
      expect(store.getState().lastError).toBe("Gateway timeout");
      expect(seen).toEqual(["authenticated", "authenticated"]);

      await initialize(store);
      await expect(store.getState().initialize()).rejects.toThrow("Expired");
      expect(store.getState().authStatus).toBe("unauthenticated");
      expect(store.getState().lastError).toBe("Expired");
      expect(seen).toEqual(["authenticated", "authenticated", "authenticated"]);
    } finally {
      unregister();
      store.getState().reset();
    }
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
        credentials: "same-origin",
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

  it("clears session state on reset", async () => {
    const { store } = await connectedStore();
    store.setState({
      bundleBuildInfo: buildInfo,
      resumingTaskIds: { task: true },
      saveRosterSaving: true,
      lastError: "Old error",
    });
    store.getState().reset();
    expect(store.getState()).toMatchObject({
      bundleBuildInfo: null,
      chunkReloadRequired: null,
      resumingTaskIds: {},
      saveRosterSaving: false,
      failedLaunches: [],
      pendingLaunch: null,
      lastError: null,
    });
  });

  it("does not let a task resume from before a reset clear the next session's marker", async () => {
    const { store } = await connectedStore();
    const resume = store.getState().resumeDelegatedTask("parent", "task", "run-1");
    const settled = expect(resume).rejects.toMatchObject({ kind: "disconnected" });
    store.getState().reset();
    store.setState({ resumingTaskIds: { task: true } });
    await settled;
    expect(store.getState().resumingTaskIds).toEqual({ task: true });
  });
});
