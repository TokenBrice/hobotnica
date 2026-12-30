import type {
  WireChatAttachment,
  WireProjectCloneSnapshot,
  WireProviderAuthState,
  WireServerConfig,
  WireServerSettings,
} from "@hobotnica/contracts/cockpitWireTypes";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
  T0,
  makeStoreProvider,
  makeThreadShell,
  makeCommandProjection,
  makeStoreHarness,
  makeConnectedStore as connectedStore,
} from "../testUtils/cockpitStoreHarness.ts";
import { makeMemoryStorage } from "../testUtils/cockpitDataFixtures.ts";
import { createTestCockpitStore as createCockpitStore } from "../testUtils/cockpitStoreHarness.ts";
import { readPersistedNavigation } from "./localPersistence.ts";

describe("cockpitStore projects, clones, favorites, and removal", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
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

  it("drops background drafts of a project whose threads left the shell in an earlier frame", async () => {
    const { store, ws, shellReq } = await storeWithActiveProjectThread();
    const receive = (...values: ReadonlyArray<object>) =>
      ws.receiveJson({ _tag: "Chunk", requestId: shellReq.id, values });
    receive({ kind: "thread.removed", threadId: "t-a2", location: "active", sequence: 11 });
    // The thread may only have moved to the archive, so its draft stays for now.
    expect(store.getState().draftsByThreadId).toHaveProperty("t-a2");
    receive({ kind: "project.removed", projectId: "proj-a", sequence: 12 });
    expectProjectAForgotten(store);
  });

  it("keeps the draft of a thread that only leaves the shell", async () => {
    const { store, ws, shellReq } = await storeWithActiveProjectThread();
    ws.receiveJson({
      _tag: "Chunk",
      requestId: shellReq.id,
      values: [
        { kind: "thread.removed", threadId: "t-a2", location: "active", sequence: 11 },
        { kind: "project.removed", projectId: "proj-b", sequence: 12 },
      ],
    });
    expect(Object.keys(store.getState().draftsByThreadId).toSorted()).toEqual(["t-a", "t-a2"]);
  });

  it.each(["finished", "refused"] as const)(
    "releases the clone progress stream once a clone has %s",
    async (outcome) => {
      const { store, ws } = await connectedStore();
      const start = store.getState().startProjectClone({
        projectId: "p",
        createdAt: T0,
        title: "A",
        destinationPath: "/p",
        remoteUrl: "https://example.com/a.git",
      });
      const settled = start.catch(() => undefined);
      const stream = ws.findRequests("subscribeProjectClones")[0]!;
      const request = ws.findRequests("projectClone.start")[0]!;
      const released = () =>
        ws.sentFrames.some((frame) => frame._tag === "Interrupt" && frame.requestId === stream.id);
      if (outcome === "refused") {
        ws.receiveJson({
          _tag: "Exit",
          requestId: request.id,
          exit: { _tag: "Failure", cause: [{ _tag: "Fail", error: { message: "Refused" } }] },
        });
        await settled;
        expect(released()).toBe(true);
        return;
      }
      ws.receiveJson({
        _tag: "Exit",
        requestId: request.id,
        exit: {
          _tag: "Success",
          value: {
            projectId: "p",
            cwd: "/p",
            remoteUrl: "https://example.com/a.git",
            repository: null,
          },
        },
      });
      await settled;
      const push = (phase: string) =>
        ws.receiveJson({
          _tag: "Chunk",
          requestId: stream.id,
          values: [[{ projectId: "p", phase, sequence: 2 }]],
        });
      push("running");
      expect(released()).toBe(false);
      push("done");
      expect(released()).toBe(true);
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
});
