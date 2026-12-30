import type { WireOrchestrationV2CommandExecutionTurnItem } from "@hobotnica/contracts/cockpitWireTypes";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { FakeWebSocket } from "../testUtils/FakeWebSocket.ts";
import {
  T0,
  makeThreadShell,
  makeCommandProjection,
  makeCmd,
  makeStoreHarness,
  makeLaunchHarness,
  launchInput,
  syncLaunchShell,
  failLaunch,
  finishLaunch,
  makeConnectedStore as connectedStore,
} from "../testUtils/cockpitStoreHarness.ts";
import {
  makeMemoryStorage,
  makeSubagentSummary,
  makeTelemetryEntry,
} from "../testUtils/cockpitDataFixtures.ts";
import { createTestCockpitStore as createCockpitStore } from "../testUtils/cockpitStoreHarness.ts";
import {
  PERSISTENCE_KEYS,
  readPersistedBoardOperatorNotes,
  readPersistedBoardSelections,
  readPersistedDrafts,
  readPersistedUiPrefs,
} from "./localPersistence.ts";
import { commandOutputKey } from "./store/commandOutput.ts";
import { resolveCouncilSeatKeys } from "./store/uiSlice.ts";

describe("cockpitStore workspace launches, drafts, persistence, command output, and overlays", () => {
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

  it("keeps board selections and preferences another window saved", () => {
    const { createStore, storage } = makeStoreHarness();
    const first = createStore();
    const second = createStore();
    first.getState().setBoardSelection("a", [{ id: "a", state: "pick" }]);
    second.getState().setBoardSelection("b", [{ id: "b", state: "pick" }]);
    second.getState().flushUnsavedWork();
    first.getState().flushUnsavedWork();
    expect(Object.keys(readPersistedBoardSelections(storage)).toSorted()).toEqual(["a", "b"]);

    first.getState().setStreamWidth("full");
    second.getState().setSidebarCollapsed(true);
    expect(readPersistedUiPrefs(storage)).toMatchObject({
      streamWidth: "full",
      sidebarCollapsed: true,
    });
  });

  it("retries board selections and preferences that storage refused", () => {
    const { createStore, storage } = makeStoreHarness();
    const { getState } = createStore();
    const setItem = storage.setItem.bind(storage);
    const writes = vi.spyOn(storage, "setItem").mockImplementation(() => {
      throw new DOMException("Full", "QuotaExceededError");
    });
    getState().setBoardSelection("a", [{ id: "a", state: "pick" }]);
    getState().setStreamWidth("full");
    writes.mockImplementation(setItem);
    getState().flushUnsavedWork();
    getState().setSidebarCollapsed(true);
    expect(readPersistedBoardSelections(storage).a?.items).toEqual([{ id: "a", state: "pick" }]);
    expect(readPersistedUiPrefs(storage)).toMatchObject({
      streamWidth: "full",
      sidebarCollapsed: true,
    });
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
      expect(store.getState().pendingLaunch).toEqual({
        ...original,
        mayHaveCommitted: true,
        rejection: "Failed to launch thread",
      });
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
    expect(store.getState().pendingLaunch).toEqual({
      ...original,
      mayHaveCommitted: true,
      rejection: "Failed to launch thread",
    });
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
    storage.data.clear();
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
