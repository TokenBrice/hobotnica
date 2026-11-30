import type {
  WireOrchestrationProjectShell,
  WireOrchestrationV2ProjectedTurnItem,
  WireOrchestrationV2ThreadProjection,
  WireOrchestrationV2ThreadShell,
} from "@hobotnica/contracts/cockpitWireTypes";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { App, buildMessageDispatch } from "./App.tsx";
import { beginDraftSubmission, endDraftSubmission } from "./state/boardFeedbackRouting.ts";
import { useCockpitStore } from "./state/cockpitStore.ts";
import { getContextMenuState, openContextMenu } from "./state/contextMenu.ts";
import { createInitialShellState } from "./state/shellReducer.ts";
import { createInitialActiveThreadState } from "./state/threadSync.ts";

const T0 = "2026-11-27T10:00:00.000Z";
const T1 = "2026-11-27T10:05:00.000Z";

const project: WireOrchestrationProjectShell = {
  id: "proj-1",
  title: "Hobotnica",
  workspaceRoot: "/workspace/hobotnica",
  defaultModelSelection: { instanceId: "claudeAgent", model: "claude-opus-4-6" },
  scripts: [],
  createdAt: T0,
  updatedAt: T0,
};

const threadShell: WireOrchestrationV2ThreadShell = {
  createdBy: "user",
  creationSource: "web",
  id: "thread-1",
  projectId: "proj-1",
  title: "Escape Thread",
  providerInstanceId: "claudeAgent",
  modelSelection: { instanceId: "claudeAgent", model: "claude-opus-4-6" },
  runtimeMode: "auto",
  interactionMode: "default",
  branch: "main",
  worktreePath: null,
  lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: "thread-1" },
  forkedFrom: null,
  activeProviderThreadId: null,
  latestRunId: null,
  activeRunId: null,
  status: "idle",
  pendingRuntimeRequest: null,
  latestVisibleMessage: null,
  latestUserMessageAt: null,
  hasActionableProposedPlan: false,
  itemCount: 0,
  visibleItemCount: 0,
  createdAt: T0,
  updatedAt: T0,
  archivedAt: null,
  settledOverride: null,
  settledAt: null,
  deletedAt: null,
};

const imageRow: WireOrchestrationV2ProjectedTurnItem = {
  position: 1,
  visibility: "local",
  sourceThreadId: "thread-1",
  sourceItemId: "item-img-1",
  item: {
    id: "item-img-1",
    type: "user_message",
    threadId: "thread-1",
    runId: "run-1",
    nodeId: "node-1",
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: "completed",
    title: null,
    startedAt: T0,
    completedAt: T0,
    updatedAt: T0,
    createdBy: "user",
    creationSource: "web",
    messageId: "msg-img-1",
    inputIntent: "turn_start",
    text: "Inspect screenshot",
    attachments: [
      {
        type: "image",
        id: "att-img-1",
        name: "preview.png",
        mimeType: "image/png",
        sizeBytes: 128,
      },
    ],
  },
};

const projection: WireOrchestrationV2ThreadProjection = {
  thread: {
    createdBy: "user",
    creationSource: "web",
    id: "thread-1",
    projectId: "proj-1",
    title: "Escape Thread",
    providerInstanceId: "claudeAgent",
    modelSelection: { instanceId: "claudeAgent", model: "claude-opus-4-6" },
    runtimeMode: "auto",
    interactionMode: "default",
    branch: "main",
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: "thread-1" },
    forkedFrom: null,
    createdAt: T0,
    updatedAt: T0,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  },
  runs: [],
  attempts: [],
  nodes: [],
  subagents: [],
  providerSessions: [],
  providerThreads: [],
  providerTurns: [],
  runtimeRequests: [],
  messages: [],
  plans: [],
  turnItems: [imageRow.item],
  checkpointScopes: [],
  contextHandoffs: [],
  contextTransfers: [],
  visibleTurnItems: [imageRow],
  updatedAt: T0,
};

function pressEscape(): void {
  act(() => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
  });
}

describe("App topmost-layer Escape arbiter", () => {
  const originalStoreState = useCockpitStore.getState();
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    Object.defineProperty(window, "innerWidth", {
      value: 1440,
      configurable: true,
      writable: true,
    });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    useCockpitStore.setState(originalStoreState, true);
    useCockpitStore.getState().reset();
    localStorage.clear();
    useCockpitStore.setState({
      authStatus: "authenticated",
      connectionState: "connected",
      initialize: vi.fn().mockResolvedValue({ authenticated: true }),
      mintAssetUrl: vi
        .fn()
        .mockResolvedValue({ relativeUrl: "/api/assets/preview.png", expiresAt: T1 }),
      shell: {
        ...createInitialShellState(),
        synchronized: true,
        projectsById: { "proj-1": project },
        threadsById: { "thread-1": threadShell },
      },
      activeThreadId: "thread-1",
      activeThread: { ...createInitialActiveThreadState(), threadId: "thread-1", projection },
    });
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    useCockpitStore.setState(originalStoreState, true);
    useCockpitStore.getState().reset();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const composerTextarea = () =>
    container.querySelector<HTMLTextAreaElement>("[data-composer-card] textarea")!;

  function enterComposerText(text: string) {
    const textarea = composerTextarea();
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(
      textarea,
      text,
    );
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  }

  async function runSlashCommand(name: string) {
    act(() => enterComposerText(`/${name}`));
    await act(async () => {
      composerTextarea().dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
      );
    });
  }

  it("opens the latest warm thread link after auth bootstrap and shell synchronization", async () => {
    const bootstrap = Promise.withResolvers<Response>();
    const fetchAuth = vi.fn(() => bootstrap.promise);
    vi.stubGlobal("fetch", fetchAuth);
    const socket = Object.assign(new EventTarget(), {
      readyState: 0,
      send: vi.fn<(data: string) => void>(),
      close: vi.fn(),
    });
    vi.stubGlobal("WebSocket", function () {
      return socket;
    });
    useCockpitStore.setState({
      authStatus: "unknown",
      connectionState: "idle",
      initialize: originalStoreState.initialize,
      shell: createInitialShellState(),
      activeThreadId: null,
      activeThread: createInitialActiveThreadState(),
    });
    const originalUrl = window.location.href;
    const latestId = "thread-2";
    try {
      window.history.replaceState(null, "", "#thread=thread-1");
      act(() => root.render(<App />));
      expect(fetchAuth).toHaveBeenCalledWith("/api/auth/session", expect.anything());
      act(() => {
        window.history.replaceState(null, "", `#thread=${latestId}`);
        window.dispatchEvent(new HashChangeEvent("hashchange"));
      });
      expect(window.location.hash).toBe("");
      expect(useCockpitStore.getState().authStatus).toBe("unknown");

      await act(async () => {
        bootstrap.resolve(Response.json({ authenticated: true, mode: "local" }));
        await useCockpitStore.getState().initialize();
        socket.readyState = 1;
        socket.dispatchEvent(new Event("open"));
      });
      expect(useCockpitStore.getState().activeThreadId).toBeNull();
      const shellRequest = socket.send.mock.calls
        .map(([frame]) => JSON.parse(frame))
        .find((frame) => frame.tag === "orchestration.subscribeShell");
      await act(async () => {
        socket.dispatchEvent(
          new MessageEvent("message", {
            data: JSON.stringify({
              _tag: "Chunk",
              requestId: shellRequest.id,
              values: [
                {
                  kind: "snapshot",
                  snapshot: {
                    schemaVersion: 2,
                    snapshotSequence: 1,
                    projects: [project],
                    threads: [threadShell, { ...threadShell, id: latestId }],
                    archivedThreads: [],
                  },
                },
                { kind: "synchronized" },
              ],
            }),
          }),
        );
        await vi.dynamicImportSettled();
      });
      expect(useCockpitStore.getState().activeThreadId).toBe(latestId);
    } finally {
      window.history.replaceState(null, "", originalUrl);
    }
  });

  it("preserves /clear for its own thread across composer remounts until send succeeds", async () => {
    await import("./components/StreamColumn.tsx");
    const dispatchCommand = vi
      .fn()
      .mockResolvedValueOnce({ sequence: 1 })
      .mockRejectedValueOnce(new Error("Message rejected"))
      .mockResolvedValueOnce({ sequence: 2 });
    const otherId = "thread-2";
    useCockpitStore.setState((state) => ({
      dispatchCommand,
      shell: {
        ...state.shell,
        threadsById: { ...state.shell.threadsById, [otherId]: { ...threadShell, id: otherId } },
      },
    }));
    await act(async () => {
      root.render(<App />);
      await vi.dynamicImportSettled();
    });
    const freshContextChip = () => container.querySelector('[aria-label="Cancel fresh context"]');
    const send = async (text: string) => {
      act(() => enterComposerText(text));
      await act(async () => {
        container.querySelector<HTMLButtonElement>('[aria-label="Send message (Enter)"]')!.click();
      });
    };
    const select = (id: string) => act(() => useCockpitStore.getState().selectThread(id));

    const firstTextarea = composerTextarea();
    await runSlashCommand("clear");
    expect(freshContextChip()).not.toBeNull();

    select(otherId);
    expect(composerTextarea()).not.toBe(firstTextarea);
    expect(freshContextChip()).toBeNull();
    await send("continue");
    expect(dispatchCommand.mock.calls[0]?.[0]).toMatchObject({
      threadId: otherId,
      text: "continue",
    });
    expect(dispatchCommand.mock.calls[0]?.[0]).not.toHaveProperty("freshContext");

    select(threadShell.id);
    expect(freshContextChip()).not.toBeNull();
    await send("restart");
    expect(dispatchCommand.mock.calls[1]?.[0]).toMatchObject({
      threadId: threadShell.id,
      freshContext: true,
    });
    expect(freshContextChip()).not.toBeNull();
    expect(container.textContent).toContain("Message rejected");

    select(otherId);
    expect(container.textContent).not.toContain("Message rejected");
    select(threadShell.id);
    await send("restart");
    expect(dispatchCommand.mock.calls[2]?.[0]).toMatchObject({
      threadId: threadShell.id,
      freshContext: true,
    });
    expect(freshContextChip()).toBeNull();
  });

  it("reports a rejected Stop command in the existing alert and leaves the run active", async () => {
    const dispatchCommand = vi.fn().mockRejectedValue(new Error("Server rejected interruption"));
    const run = {
      id: "run-live",
      threadId: threadShell.id,
      ordinal: 1,
      providerInstanceId: threadShell.providerInstanceId,
      modelSelection: threadShell.modelSelection,
      providerThreadId: null,
      userMessageId: "msg-live",
      rootNodeId: "node-live",
      activeAttemptId: "attempt-live",
      status: "running" as const,
      requestedAt: T0,
      startedAt: T0,
      completedAt: null,
      contextHandoffId: null,
    };
    useCockpitStore.setState((state) => ({
      dispatchCommand,
      activeThread: { ...state.activeThread, projection: { ...projection, runs: [run] } },
    }));
    await act(async () => {
      root.render(<App />);
      await vi.dynamicImportSettled();
    });
    const stop = () => container.querySelector<HTMLButtonElement>('[aria-label="Stop active run"]');
    await act(async () => stop()!.click());
    expect(dispatchCommand).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ type: "run.interrupt", threadId: threadShell.id, runId: run.id }),
    );
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "Could not stop run. Server rejected interruption",
    );
    expect(stop()).not.toBeNull();
  });

  it.each([
    ["fork", "thread.fork", "fork thread"],
    ["settle", "thread.settle", "settle thread"],
    ["plan", "thread.interaction-mode.set", "change interaction mode"],
  ])("reports a rejected /%s command in the existing alert", async (name, type, label) => {
    const dispatchCommand = vi.fn().mockRejectedValue(new Error("Request rejected"));
    useCockpitStore.setState({ dispatchCommand });
    await act(async () => {
      root.render(<App />);
      await vi.dynamicImportSettled();
    });
    await runSlashCommand(name);
    expect(dispatchCommand).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ type }));
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      `Could not ${label}. Request rejected`,
    );
    expect(useCockpitStore.getState().activeThreadId).toBe(threadShell.id);
  });

  it("reports a rejected permissions change in the existing alert", async () => {
    const dispatchCommand = vi.fn().mockRejectedValue(new Error("Request rejected"));
    useCockpitStore.setState({ dispatchCommand });
    await act(async () => {
      root.render(<App />);
      await vi.dynamicImportSettled();
    });
    act(() => {
      container.querySelector<HTMLButtonElement>('[data-runtime-mode="auto"]')!.click();
    });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[aria-label="Permissions mode"] [aria-checked="false"]')!
        .click();
    });
    expect(dispatchCommand).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ type: "thread.runtime-mode.set" }),
    );
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "Could not change permissions. Request rejected",
    );
  });

  it("closes only the lightbox when it sits above an open inspector", async () => {
    await Promise.all([
      import("./components/StreamColumn.tsx"),
      import("./components/ImageLightbox.tsx"),
      import("./components/LiveChildInspector.tsx"),
    ]);
    await act(async () => {
      root.render(<App />);
      await vi.dynamicImportSettled();
    });

    const imageButton = container.querySelector('img[alt="preview.png"]')?.closest("button");
    expect(imageButton).toBeTruthy();
    await act(async () => {
      imageButton!.click();
      await vi.dynamicImportSettled();
    });
    const lightbox = () => container.querySelector('[role="dialog"][aria-label="preview.png"]');
    expect(lightbox()).not.toBeNull();
    await act(async () => {
      useCockpitStore.getState().inspectSubagent({
        key: "child-1",
        owningThreadId: "thread-1",
        subagentId: "sub-1",
        childThreadId: "child-1",
        origin: "app_owned",
      });
      await vi.dynamicImportSettled();
    });
    expect(container.querySelector('[aria-label="Live child inspector"]')).not.toBeNull();

    pressEscape();
    expect(lightbox()).toBeNull();
    expect(useCockpitStore.getState().inspectedChild.target).not.toBeNull();

    pressEscape();
    expect(useCockpitStore.getState().inspectedChild.target).toBeNull();
  });

  it("closes a context menu before the modal underneath it", async () => {
    await act(async () => {
      root.render(<App />);
      await vi.dynamicImportSettled();
    });
    await act(async () => {
      useCockpitStore.getState().openSettingsModal();
      await vi.dynamicImportSettled();
    });
    act(() => {
      openContextMenu(24, 24, {
        kind: "custom",
        label: "Test menu",
        items: [{ kind: "action", id: "noop", label: "Noop", onSelect: vi.fn() }],
      });
    });
    expect(getContextMenuState()).not.toBeNull();

    pressEscape();
    expect(getContextMenuState()).toBeNull();
    expect(useCockpitStore.getState().settingsModalOpen).toBe(true);

    pressEscape();
    expect(useCockpitStore.getState().settingsModalOpen).toBe(false);
  });

  it("revalidates an inbox item at click time before interrupting the current thread", async () => {
    await import("./components/AttentionInboxModal.tsx");
    const action = {
      kind: "secret" as const,
      id: "secret-1",
      summary: "Registry token",
      createdAt: T0,
    };
    const waitingThread = {
      ...threadShell,
      id: "thread-2",
      title: "Publishing",
      pendingOperatorActionCount: 1,
      pendingOperatorActions: [action],
    };
    const setPending = (pending: boolean) =>
      useCockpitStore.setState((state) => ({
        shell: {
          ...state.shell,
          threadsById: {
            ...state.shell.threadsById,
            [waitingThread.id]: {
              ...waitingThread,
              pendingOperatorActionCount: Number(pending),
              pendingOperatorActions: pending ? [action] : [],
            },
          },
        },
      }));

    await act(async () => {
      setPending(true);
      useCockpitStore.getState().setAttentionInboxOpen(true);
      root.render(<App />);
      await vi.dynamicImportSettled();
    });
    const actionButton = () =>
      Array.from(container.querySelectorAll("button")).find((button) =>
        button.textContent?.includes(action.summary),
      )!;
    const staleButton = actionButton();
    act(() => {
      setPending(false);
      staleButton.click();
    });
    expect(container.textContent).toContain("This item no longer needs attention.");
    expect(useCockpitStore.getState().attentionReturnPoint).toBeNull();

    act(() => setPending(true));
    act(() => actionButton().click());
    expect(useCockpitStore.getState().activeThreadId).toBe(waitingThread.id);
    expect(useCockpitStore.getState().focusNeedsYouTarget).toMatchObject({ requestId: action.id });
    expect(useCockpitStore.getState().attentionReturnPoint?.threadId).toBe(threadShell.id);
    expect(useCockpitStore.getState().attentionInboxOpen).toBe(false);
  });

  it("guards attention shortcuts while the verification diff is open", async () => {
    await act(async () => {
      root.render(<App />);
      await vi.dynamicImportSettled();
    });
    const pressAlt = (key: string, beforeLoad?: () => void) =>
      act(async () => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key, altKey: true, cancelable: true }));
        beforeLoad?.();
        await vi.dynamicImportSettled();
      });
    const review = {
      ...threadShell,
      id: "thread-review",
      pendingRuntimeRequest: { id: "approval-1", kind: "file-change" as const, createdAt: T0 },
    };
    const openVerifyDiff = () =>
      useCockpitStore
        .getState()
        .openVerifyGateDiff({ threadId: threadShell.id, gate: "typecheck", treeOid: "oid-1" });
    act(() => {
      useCockpitStore.setState(({ shell }) => ({
        shell: { ...shell, threadsById: { ...shell.threadsById, [review.id]: review } },
      }));
      const state = useCockpitStore.getState();
      state.jumpToAttention(threadShell.id);
      openVerifyDiff();
    });
    await pressAlt("i");
    expect(useCockpitStore.getState().attentionInboxOpen).toBe(false);
    await pressAlt("u");
    expect(useCockpitStore.getState().activeThreadId).toBe(threadShell.id);
    await pressAlt("r");
    expect(useCockpitStore.getState().attentionReturnPoint).not.toBeNull();

    act(() => useCockpitStore.getState().setVerifyGateConfirming(true));
    pressEscape();
    expect(useCockpitStore.getState().verifyGateConfirming).toBe(false);
    expect(useCockpitStore.getState().verifyGateDiffTarget).not.toBeNull();
    pressEscape();
    expect(useCockpitStore.getState().verifyGateDiffTarget).toBeNull();
    await pressAlt("r");
    expect(useCockpitStore.getState().attentionReturnPoint).toBeNull();

    await pressAlt("i", openVerifyDiff);
    expect(useCockpitStore.getState().attentionInboxOpen).toBe(false);
    pressEscape();
    await pressAlt("u", openVerifyDiff);
    expect(useCockpitStore.getState().activeThreadId).toBe(threadShell.id);
  });

  it("guards shortcuts and closes the turn diff after the attention inbox", async () => {
    const firstTarget = { threadId: threadShell.id, runId: "run-1" };
    const firstRequest =
      Promise.withResolvers<Awaited<ReturnType<typeof originalStoreState.fetchTurnDiff>>>();
    useCockpitStore.setState({
      fetchTurnDiff: vi.fn<typeof originalStoreState.fetchTurnDiff>((input) =>
        input.runId === "run-1"
          ? firstRequest.promise
          : Promise.resolve({
              repositories: [{ id: "repository-1", name: "Current repository", state: "changed" }],
              files: [],
              patch: "",
              truncated: false,
            }),
      ),
    });
    await act(async () => {
      root.render(<App />);
      await vi.dynamicImportSettled();
      useCockpitStore.getState().openTurnDiff(firstTarget);
    });
    await act(async () => {
      await vi.dynamicImportSettled();
    });
    const dialog = () => container.querySelector('[role="dialog"][aria-label="Turn changes"]');
    expect(dialog()).not.toBeNull();
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Close turn diff");

    await act(async () => {
      useCockpitStore.getState().openTurnDiff({ ...firstTarget, runId: "run-2" });
    });
    await act(async () => {
      firstRequest.resolve({
        repositories: [{ id: "old", name: "Stale repository", state: "changed" }],
        files: [],
        patch: "",
        truncated: false,
      });
    });
    expect(dialog()?.textContent).toContain("Current repository");
    expect(dialog()?.textContent).not.toContain("Stale repository");

    act(() =>
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "i", altKey: true, cancelable: true }),
      ),
    );
    expect(useCockpitStore.getState().attentionInboxOpen).toBe(false);
    await act(async () => {
      useCockpitStore.getState().setAttentionInboxOpen(true);
      await vi.dynamicImportSettled();
    });
    pressEscape();
    expect(useCockpitStore.getState().attentionInboxOpen).toBe(false);
    expect(dialog()).not.toBeNull();
    pressEscape();
    expect(useCockpitStore.getState().turnDiffTarget).toBeNull();
    expect(dialog()).toBeNull();
  });

  it("closes a context menu opened over the image lightbox before the lightbox", async () => {
    await Promise.all([
      import("./components/StreamColumn.tsx"),
      import("./components/ImageLightbox.tsx"),
    ]);
    await act(async () => {
      root.render(<App />);
      await vi.dynamicImportSettled();
    });
    const imageButton = container.querySelector('img[alt="preview.png"]')?.closest("button");
    await act(async () => {
      imageButton!.click();
      await vi.dynamicImportSettled();
    });
    const lightbox = () => container.querySelector('[role="dialog"][aria-label="preview.png"]');
    expect(lightbox()).not.toBeNull();
    act(() => {
      openContextMenu(24, 24, {
        kind: "custom",
        label: "Image menu",
        items: [{ kind: "action", id: "noop", label: "Noop", onSelect: vi.fn() }],
      });
    });
    expect(getContextMenuState()).not.toBeNull();

    pressEscape();
    expect(getContextMenuState()).toBeNull();
    expect(lightbox()).not.toBeNull();

    pressEscape();
    expect(lightbox()).toBeNull();
  });

  it("closes the nav overlay above Council Compare without also closing Compare", async () => {
    await import("./components/CouncilCompare.tsx");
    useCockpitStore.setState((state) => ({
      uiPrefs: { ...state.uiPrefs, sidebarCollapsed: true },
    }));
    await act(async () => {
      root.render(<App />);
      await vi.dynamicImportSettled();
    });
    await act(async () => {
      useCockpitStore.getState().setCompareOpen(true);
      await vi.dynamicImportSettled();
    });
    act(() => {
      useCockpitStore.getState().setNavOverlayOpen(true);
    });
    expect(useCockpitStore.getState().compareOpen).toBe(true);
    expect(useCockpitStore.getState().navOverlayOpen).toBe(true);

    pressEscape();
    expect(useCockpitStore.getState().navOverlayOpen).toBe(false);
    expect(useCockpitStore.getState().compareOpen).toBe(true);

    pressEscape();
    expect(useCockpitStore.getState().compareOpen).toBe(false);
  });

  it("asks before discarding dirty Teams roster edits on Escape, and Escape dismisses the prompt", async () => {
    useCockpitStore.setState({ providers: [], updateSettings: vi.fn() });
    await act(async () => {
      root.render(<App />);
      await vi.dynamicImportSettled();
    });
    await act(async () => {
      useCockpitStore.getState().openSettingsModal("teams");
      await vi.dynamicImportSettled();
    });
    const newRoster = Array.from(container.querySelectorAll("button")).find((button) =>
      button.textContent?.includes("New roster"),
    )!;
    act(() => {
      newRoster.click();
    });
    expect(useCockpitStore.getState().settingsDirty).toBe(false);
    act(() => {
      const name = container.querySelector<HTMLInputElement>('[aria-label="Roster name"]')!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(
        name,
        "Review Council",
      );
      name.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(useCockpitStore.getState().settingsDirty).toBe(true);
    const prompt = () => container.querySelector('[role="alertdialog"]');

    pressEscape();
    expect(useCockpitStore.getState().settingsModalOpen).toBe(true);
    expect(prompt()?.textContent).toContain("Discard unsaved roster edits?");

    pressEscape();
    expect(prompt()).toBeNull();
    expect(useCockpitStore.getState().settingsModalOpen).toBe(true);

    pressEscape();
    const discard = Array.from(prompt()!.querySelectorAll("button")).find(
      (button) => button.textContent === "Discard",
    )!;
    act(() => {
      discard.click();
    });
    expect(useCockpitStore.getState().settingsModalOpen).toBe(false);
    expect(useCockpitStore.getState().settingsDirty).toBe(false);

    await act(async () => {
      useCockpitStore.getState().openSettingsModal("teams");
      await vi.dynamicImportSettled();
    });
    act(() => {
      Array.from(container.querySelectorAll("button"))
        .find((button) => button.textContent?.includes("New roster"))!
        .click();
    });
    pressEscape();
    expect(prompt()).toBeNull();
    expect(useCockpitStore.getState().settingsModalOpen).toBe(false);
  });

  it("closes a context menu, then the Save as roster dialog, then the settings modal beneath", async () => {
    await act(async () => {
      root.render(<App />);
      await vi.dynamicImportSettled();
    });
    await act(async () => {
      useCockpitStore.getState().openSettingsModal();
      useCockpitStore.getState().openSaveRosterDialog({ threadId: "thread-1", waveId: "wave-1" });
      await vi.dynamicImportSettled();
    });
    act(() => {
      openContextMenu(24, 24, {
        kind: "custom",
        label: "Test menu",
        items: [{ kind: "action", id: "noop", label: "Noop", onSelect: vi.fn() }],
      });
    });

    pressEscape();
    expect(getContextMenuState()).toBeNull();
    expect(useCockpitStore.getState().saveRosterTarget).not.toBeNull();

    pressEscape();
    expect(useCockpitStore.getState().saveRosterTarget).toBeNull();
    expect(useCockpitStore.getState().settingsModalOpen).toBe(true);

    pressEscape();
    expect(useCockpitStore.getState().settingsModalOpen).toBe(false);
  });
  async function mountVisualCompare() {
    await Promise.all([
      import("./components/StreamColumn.tsx"),
      import("./components/ImageLightbox.tsx"),
      import("./components/VisualRoundCompare.tsx"),
      import("./components/HtmlRenderFrame.tsx"),
    ]);
    act(() => {
      const state = useCockpitStore.getState();
      state.pinVisualReference("thread-1", {
        kind: "html",
        producingThreadId: "thread-1",
        meta: { attachmentId: "att-html-1", title: "Board", height: 300 },
      });
      state.openVisualCompare();
    });
    await act(async () => {
      root.render(<App />);
      await vi.dynamicImportSettled();
    });
    const iframe = container.querySelector<HTMLIFrameElement>(
      '[aria-label="Visual compare"] iframe',
    );
    expect(iframe).not.toBeNull();
    const frameWindow = { postMessage: vi.fn() } as unknown as Window;
    Object.defineProperty(iframe!, "contentWindow", { value: frameWindow, configurable: true });
    vi.spyOn(document, "activeElement", "get").mockReturnValue(iframe);
    const post = async (method: string, params: Record<string, unknown>) => {
      await act(async () => {
        window.dispatchEvent(
          new MessageEvent("message", {
            source: frameWindow,
            data: { jsonrpc: "2.0", method, params },
          }),
        );
        await vi.dynamicImportSettled();
      });
    };
    const forwardEscape = () =>
      post("hobotnica/notifications/keydown", {
        key: "Escape",
        code: "Escape",
        altKey: false,
        ctrlKey: false,
        metaKey: false,
        shiftKey: false,
      });
    return { post, forwardEscape };
  }

  it("closes Visual Compare on Escape forwarded from a focused render frame", async () => {
    const { forwardEscape } = await mountVisualCompare();
    expect(container.querySelector('[data-spatial-preset="visual-compare"]')).not.toBeNull();

    await forwardEscape();
    expect(useCockpitStore.getState().visualCompareOpen).toBe(false);
    expect(container.querySelector('[aria-label="Visual compare"]')).toBeNull();
  });

  it("closes a lightbox stacked over Visual Compare before the studio", async () => {
    const { post, forwardEscape } = await mountVisualCompare();
    await post("hobotnica/notifications/open-image", {
      src: "/api/assets/tok/shot.png",
      name: "shot.png",
    });
    const lightbox = () => container.querySelector('[role="dialog"][aria-label="shot.png"]');
    expect(lightbox()).not.toBeNull();

    await forwardEscape();
    expect(lightbox()).toBeNull();
    expect(useCockpitStore.getState().visualCompareOpen).toBe(true);

    pressEscape();
    expect(useCockpitStore.getState().visualCompareOpen).toBe(false);
  });

  it("closes Visual Compare before an inspector it is mutually exclusive with", async () => {
    await mountVisualCompare();
    act(() => {
      useCockpitStore.setState((state) => ({
        inspectedChild: {
          ...state.inspectedChild,
          target: {
            key: "child-1",
            owningThreadId: "thread-1",
            subagentId: "sub-1",
            childThreadId: "child-1",
            origin: "app_owned",
          },
        },
      }));
    });
    pressEscape();
    expect(useCockpitStore.getState().visualCompareOpen).toBe(false);
    expect(useCockpitStore.getState().inspectedChild.target).not.toBeNull();
  });
  it("routes board Send through the composer's guarded submission without touching the draft", async () => {
    const dispatchCommand = vi.fn().mockResolvedValue(undefined);
    useCockpitStore.setState({
      dispatchCommand,
      boardSelectionsByKey: {
        "thread-1::att-html-1": { items: [{ id: "a", state: "pick", label: "A" }], updatedAtMs: 0 },
      },
    });
    useCockpitStore.getState().updateThreadDraft("thread-1", (current) => ({
      ...current,
      text: "Unsent operator draft",
    }));
    const { post } = await mountVisualCompare();
    const iframe = container.querySelector<HTMLIFrameElement>(
      '[aria-label="Visual compare"] iframe',
    )!;
    const port = {
      onmessage: null as ((event: MessageEvent) => void) | null,
      postMessage(data: Record<string, unknown>) {
        if ("alive" in data) {
          queueMicrotask(() => port.onmessage?.({ data: { alive: data.alive } } as MessageEvent));
        }
      },
      close: vi.fn(),
    };
    await act(async () => {
      const event = new MessageEvent("message", {
        source: iframe.contentWindow,
        data: { t3: "t3-mcp-app-document" },
      });
      Object.defineProperty(event, "ports", { value: [port] });
      window.dispatchEvent(event);
      await vi.dynamicImportSettled();
    });
    await post("hobotnica/notifications/board-ready", {});
    const send = () =>
      Array.from(container.querySelectorAll("button")).find(
        (candidate) => candidate.textContent === "Send feedback",
      )!;
    const clickSend = async () => {
      await act(async () => {
        send().click();
        await vi.dynamicImportSettled();
      });
    };

    useCockpitStore.setState({
      pendingUploadsByDraftKey: {
        "thread-1": [
          {
            id: "up-1",
            name: "shot.png",
            mimeType: "image/png",
            status: "uploading",
            file: new File([], "shot.png"),
          },
        ],
      },
    });
    await clickSend();
    expect(dispatchCommand).not.toHaveBeenCalled();
    expect(useCockpitStore.getState().lastError).toContain("finish uploading");

    useCockpitStore.setState({ pendingUploadsByDraftKey: {} });
    expect(beginDraftSubmission("thread-1")).toBe(true);
    await clickSend();
    expect(dispatchCommand).not.toHaveBeenCalled();
    expect(useCockpitStore.getState().lastError).toContain("already sending");
    endDraftSubmission("thread-1");

    await clickSend();
    expect(dispatchCommand).toHaveBeenCalledTimes(1);
    expect(dispatchCommand.mock.calls[0]![0]).toMatchObject({
      type: "message.dispatch",
      threadId: "thread-1",
      dispatchMode: { type: "start_immediately" },
    });
    expect(useCockpitStore.getState().draftsByThreadId["thread-1"]?.text).toBe(
      "Unsent operator draft",
    );
    expect(beginDraftSubmission("thread-1")).toBe(true);
    endDraftSubmission("thread-1");
  });
});

describe("buildMessageDispatch", () => {
  it.each([
    { intent: "send", activeRunId: null, mode: { type: "start_immediately" }, extras: {} },
    {
      intent: "queue",
      activeRunId: "active",
      mode: { type: "queue_after_active" },
      extras: { explicitQueue: true },
    },
    {
      intent: "steer",
      activeRunId: "active",
      mode: { type: "steer_active", targetRunId: "active" },
      extras: { deliveryIntent: "steer" },
    },
    { intent: "queue", activeRunId: null, mode: { type: "start_immediately" }, extras: {} },
    { intent: "steer", activeRunId: null, mode: { type: "start_immediately" }, extras: {} },
  ] as const)(
    "builds $intent with active run $activeRunId",
    ({ intent, activeRunId, mode, extras }) => {
      const optional =
        activeRunId === null
          ? {}
          : {
              modelSelection: threadShell.modelSelection,
              freshContext: true,
              suppressedRosterIds: ["roster"],
            };
      const attachments = [
        { type: "image", id: "img", name: "preview.png", mimeType: "image/png", sizeBytes: 128 },
      ] as const;
      expect(
        buildMessageDispatch("thread-1", activeRunId, {
          intent,
          text: "hello",
          attachments,
          modelSelection: null,
          freshContext: false,
          ...optional,
        }),
      ).toEqual({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        threadId: "thread-1",
        commandId: expect.stringMatching(/^cmd/),
        messageId: expect.stringMatching(/^msg/),
        text: "hello",
        attachments,
        dispatchMode: mode,
        ...optional,
        ...extras,
      });
    },
  );
});
