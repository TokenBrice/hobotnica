import type {
  WireOrchestrationProjectShell,
  WireOrchestrationV2ProjectedTurnItem,
  WireOrchestrationV2ThreadProjection,
  WireOrchestrationV2ThreadShell,
} from "@hobotnica/contracts/cockpitWireTypes";
import { act } from "react";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { registerVoiceBridge, setVoiceShortcutRecorderActive } from "./state/voiceBridge.ts";
import { App } from "./App.tsx";
import { AuthGate } from "./components/AuthGate.tsx";
import { buildMessageDispatch } from "./state/cockpitHelpers.ts";
import { beginDraftSubmission, endDraftSubmission } from "./state/boardFeedbackRouting.ts";
import { useCockpitStore } from "./state/cockpitStore.ts";
import { pushEscapeLayer } from "./state/escapeLayers.ts";
import { getContextMenuState, openContextMenu } from "./state/contextMenu.ts";
import { createInitialShellState } from "./state/shellReducer.ts";
import { createInitialActiveThreadState } from "./state/threadSync.ts";
import {
  makeActiveRun,
  makeRunningTurn,
  useCockpitTestRoot,
  makeThreadShell,
  makeProjection,
  makeTelemetryEntry,
  setNativeValue,
} from "./testUtils/cockpitFixtures.ts";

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

const threadShell: WireOrchestrationV2ThreadShell = makeThreadShell("thread-1", {
  title: "Escape Thread",
  runtimeMode: "auto",
  branch: "main",
});

const imageRow = {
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
} satisfies WireOrchestrationV2ProjectedTurnItem;

const projection: WireOrchestrationV2ThreadProjection = makeProjection(
  "thread-1",
  { turnItems: [], visibleTurnItems: [] },
  { title: "Escape Thread", runtimeMode: "auto", branch: "main" },
);

const imageProjection: WireOrchestrationV2ThreadProjection = makeProjection(
  "thread-1",
  { turnItems: [imageRow.item], visibleTurnItems: [imageRow] },
  { title: "Escape Thread", runtimeMode: "auto", branch: "main" },
);

function pressEscape(repeat = false, init: KeyboardEventInit = {}): void {
  act(() => {
    window.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", cancelable: true, repeat, ...init }),
    );
  });
}

describe("App topmost-layer Escape arbiter", () => {
  const { initialize } = useCockpitStore.getState();
  let container: HTMLDivElement;
  let root: Root;

  useCockpitTestRoot((view) => ({ container, root } = view), {
    windowWidth: 1440,
    hidePortraits: true,
  });

  beforeEach(() => {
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
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: "thread-1",
        projection,
      },
    });
  });

  afterEach(() => {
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
      initialize,
      shell: createInitialShellState(),
      activeThreadId: null,
      activeThread: createInitialActiveThreadState(),
    });
    const originalUrl = window.location.href;
    const latestId = "thread-2";
    try {
      window.history.replaceState(null, "", "#thread=thread-1");
      act(() =>
        root.render(
          <AuthGate>
            <App />
          </AuthGate>,
        ),
      );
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
                    threads: [
                      {
                        ...threadShell,
                        pendingOperatorActionCount: 1,
                        pendingOperatorActions: [
                          { id: "check", kind: "approval", summary: "Review", createdAt: T0 },
                        ],
                      },
                      { ...threadShell, id: latestId },
                    ],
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
      await act(async () => {
        window.history.replaceState(null, "", "#attention=oldest");
        window.dispatchEvent(new HashChangeEvent("hashchange"));
        await vi.dynamicImportSettled();
      });
      expect(window.location.hash).toBe("");
      expect(useCockpitStore.getState().activeThreadId).toBe(threadShell.id);
      expect(useCockpitStore.getState().focusNeedsYouTarget.requestId).toBe("check");
    } finally {
      window.history.replaceState(null, "", originalUrl);
    }
  });

  it("preserves /clear for its own thread across composer remounts until send succeeds", async () => {
    await import("./components/ChatPane.tsx");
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

  const active = {
    ...makeActiveRun(threadShell.id, "run-live"),
    providerInstanceId: threadShell.providerInstanceId,
    modelSelection: threadShell.modelSelection,
  };

  function projectThread(overrides: Partial<WireOrchestrationV2ThreadProjection>) {
    act(() =>
      useCockpitStore.setState((state) => ({
        activeThread: { ...state.activeThread, projection: { ...projection, ...overrides } },
      })),
    );
  }

  it("binds the action button and shortcut to the displayed run and reports the projected outcome", async () => {
    const dispatchCommand = vi.fn().mockResolvedValue({ sequence: 3 });
    useCockpitStore.setState({ dispatchCommand });
    const turn = makeRunningTurn(active, {
      supportsActiveSteering: false,
      supportsSteeringByInterruptRestart: true,
    });
    projectThread(turn);
    act(() => root.render(<App />));
    await act(() => vi.dynamicImportSettled());
    const submitKey = async (ctrlKey: boolean) => {
      await act(async () => {
        composerTextarea().dispatchEvent(
          new KeyboardEvent("keydown", { key: "Enter", ctrlKey, bubbles: true }),
        );
      });
    };
    expect(composerTextarea().placeholder).toContain("Interrupt & restart");
    act(() => enterComposerText("queue safely"));
    await submitKey(false);
    expect(dispatchCommand.mock.calls[0]![0]).toMatchObject({
      explicitQueue: true,
      dispatchMode: { type: "queue_after_active" },
    });
    act(() => enterComposerText("restart now"));
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('[aria-label^="Interrupt & restart active run"]')!
        .click(),
    );
    act(() => enterComposerText("restart again"));
    await submitKey(true);
    for (const [command] of dispatchCommand.mock.calls.slice(1)) {
      expect(command.dispatchMode).toEqual({ type: "restart_active", targetRunId: active.id });
    }
    expect(dispatchCommand).toHaveBeenCalledTimes(3);
    expect(container.querySelector("[data-composer-feedback]")).toBeNull();

    await runSlashCommand("clear");
    act(() => enterComposerText("fresh turn"));
    expect(container.querySelector('[aria-label^="Interrupt & restart active run"]')).toBeNull();
    await submitKey(true);
    expect(dispatchCommand.mock.calls[3]![0]).toMatchObject({
      freshContext: true,
      explicitQueue: true,
      dispatchMode: { type: "queue_after_active" },
    });
  });

  it("keeps Stop pending across acknowledgement, reports unresponsive providers and isolates the next run", async () => {
    const pending = Promise.withResolvers<{ sequence: number }>();
    const dispatchCommand = vi.fn(() => pending.promise);
    useCockpitStore.setState({ dispatchCommand });
    const turn = makeRunningTurn(active);
    projectThread(turn);
    act(() => root.render(<App />));
    await act(() => vi.dynamicImportSettled());
    act(() =>
      container.querySelector<HTMLButtonElement>('[aria-label="Stop active run"]')!.click(),
    );
    expect(
      container.querySelector<HTMLButtonElement>('[aria-label="Stopping active run"]')?.disabled,
    ).toBe(true);
    await runSlashCommand("stop");
    expect(dispatchCommand).toHaveBeenCalledTimes(1);
    await act(async () => pending.resolve({ sequence: 5 }));
    expect(container.textContent).toContain("Waiting for provider");
    act(() => enterComposerText("next"));
    expect(container.querySelector('[aria-label^="Steer active run"]')).toBeNull();
    const request = {
      ...imageRow.item,
      type: "run_interrupt_request" as const,
      message: "Stopped by user",
      runId: active.id,
      unresponsiveAt: T1,
    };
    projectThread({
      ...turn,
      turnItems: [request],
      visibleTurnItems: [{ ...imageRow, item: request }],
    });
    expect(container.textContent).toContain("Stop unconfirmed");
    expect(container.textContent).not.toContain("Stopped by user");
    projectThread({ ...turn, turnItems: [request], runs: [{ ...turn.runs[0]!, id: "next" }] });
    expect(container.querySelector('[aria-label="Stop active run"]')).not.toBeNull();
    expect(container.querySelector('[aria-label^="Steer active run"]')).not.toBeNull();
  });

  it("keeps the Force stop receipt when the original Stop resolves later", async () => {
    const pending = Promise.withResolvers<{ sequence: number }>();
    const forceStopThread = vi
      .fn()
      .mockResolvedValue({ outcome: "shared", sharedWithThreadIds: ["other"] });
    useCockpitStore.setState({ dispatchCommand: () => pending.promise, forceStopThread });
    projectThread(makeRunningTurn(active));
    await act(async () => {
      root.render(<App />);
      await vi.dynamicImportSettled();
    });
    act(() =>
      container.querySelector<HTMLButtonElement>('[aria-label="Stop active run"]')!.click(),
    );
    await act(async () => useCockpitStore.getState().stopRun(threadShell.id, active.id, "force"));
    await act(async () => pending.resolve({ sequence: 9 }));
    expect(useCockpitStore.getState().stopReceipt).toEqual({
      threadId: threadShell.id,
      runId: active.id,
      outcome: "shared",
    });
    expect(container.querySelector("[data-composer-feedback]")).toBeNull();
  });

  it("reports a rejected Stop command in the existing alert and leaves the run active", async () => {
    const dispatchCommand = vi.fn().mockRejectedValue(new Error("Server rejected interruption"));
    useCockpitStore.setState({ dispatchCommand });
    projectThread(makeRunningTurn(active));
    await act(async () => {
      root.render(<App />);
      await vi.dynamicImportSettled();
    });
    const stop = () => container.querySelector<HTMLButtonElement>('[aria-label="Stop active run"]');
    await act(async () => stop()!.click());
    expect(dispatchCommand).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        type: "run.interrupt",
        threadId: threadShell.id,
        runId: active.id,
      }),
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
      import("./components/ChatPane.tsx"),
      import("./components/ImageLightbox.tsx"),
      import("./components/LiveChildInspector.tsx"),
    ]);
    useCockpitStore.setState({
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: "thread-1",
        projection: imageProjection,
      },
    });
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
    pressEscape(true);
    expect(useCockpitStore.getState().settingsModalOpen).toBe(true);

    pressEscape();
    expect(useCockpitStore.getState().settingsModalOpen).toBe(false);
  });

  it("routes the inbox shortcut to the Triage lens and returns to interrupted work on Escape", async () => {
    await import("./components/synaptic/AttentionTriageView.tsx");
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
    useCockpitStore.setState((state) => ({
      shell: {
        ...state.shell,
        threadsById: {
          ...state.shell.threadsById,
          [waitingThread.id]: waitingThread,
        },
      },
    }));

    await act(async () => {
      root.render(<App />);
      await vi.dynamicImportSettled();
    });

    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "i", code: "KeyI", altKey: true, cancelable: true }),
      );
      await vi.dynamicImportSettled();
    });
    expect(useCockpitStore.getState().activeLens).toBe("triage");
    expect(useCockpitStore.getState().attentionReturnPoint?.threadId).toBe(threadShell.id);

    pressEscape();
    expect(useCockpitStore.getState().activeLens).toBe("synapse");
    expect(useCockpitStore.getState().activeThreadId).toBe(threadShell.id);
    expect(useCockpitStore.getState().attentionReturnPoint).toBeNull();
  });

  it("closes a context menu opened over the image lightbox before the lightbox", async () => {
    await Promise.all([
      import("./components/ChatPane.tsx"),
      import("./components/ImageLightbox.tsx"),
    ]);
    useCockpitStore.setState({
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: "thread-1",
        projection: imageProjection,
      },
    });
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

  it("leaves Settings open for the voice recorder to consume Escape", async () => {
    await act(async () => {
      root.render(<App />);
      useCockpitStore.getState().openSettingsModal("voice");
      await vi.dynamicImportSettled();
    });
    setVoiceShortcutRecorderActive(true);
    try {
      pressEscape();
      expect(useCockpitStore.getState().settingsModalOpen).toBe(true);
    } finally {
      setVoiceShortcutRecorderActive(false);
    }
    pressEscape();
    expect(useCockpitStore.getState().settingsModalOpen).toBe(false);
  });

  it("closes overlays before cancelling voice even with the composer focused", async () => {
    await act(async () => {
      root.render(<App />);
      await vi.dynamicImportSettled();
    });
    const cancelActive = vi.fn(() => true);
    const unregister = registerVoiceBridge({ cancelActive, onRuntimeReset: vi.fn() });
    try {
      await act(async () => {
        useCockpitStore.getState().setCommandPaletteOpen(true);
        await vi.dynamicImportSettled();
      });
      pressEscape();
      expect(useCockpitStore.getState().commandPaletteOpen).toBe(false);
      act(() => useCockpitStore.getState().setNavOverlayOpen(true));
      pressEscape();
      expect(useCockpitStore.getState().navOverlayOpen).toBe(false);
      expect(cancelActive).not.toHaveBeenCalled();
      const field = composerTextarea();
      const event = new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      });
      act(() => {
        field.focus();
        field.dispatchEvent(event);
      });
      expect(event.defaultPrevented).toBe(true);
      expect(cancelActive).toHaveBeenCalledOnce();
    } finally {
      unregister();
    }
  });

  it("closes the runtime popover from the single arbiter, beneath modals and one layer per Escape", async () => {
    await import("./components/CommandPalette.tsx");
    await import("./components/CouncilCompare.tsx");
    await act(async () => {
      root.render(<App />);
      await vi.dynamicImportSettled();
    });
    await act(async () => {
      useCockpitStore.getState().setCompareOpen(true);
      await vi.dynamicImportSettled();
    });
    const trigger = container.querySelector<HTMLButtonElement>(
      '[data-slot="synaptic-runtime-trigger"]',
    )!;
    act(() => trigger.click());
    const popover = () => container.querySelector('[data-topmost-layer="runtime-popover"]');
    expect(useCockpitStore.getState().runtimePopoverOpen).toBe(true);
    expect(popover()?.getAttribute("role")).toBe("dialog");
    expect(trigger.getAttribute("aria-expanded")).toBe("true");

    await act(async () => {
      useCockpitStore.getState().setCommandPaletteOpen(true);
      await vi.dynamicImportSettled();
    });

    pressEscape();
    expect(useCockpitStore.getState().commandPaletteOpen).toBe(false);
    expect(popover()).not.toBeNull();

    pressEscape();
    expect(popover()).toBeNull();
    expect(useCockpitStore.getState().runtimePopoverOpen).toBe(false);
    expect(useCockpitStore.getState().compareOpen).toBe(true);
    expect(document.activeElement).toBe(trigger);

    pressEscape();
    expect(useCockpitStore.getState().compareOpen).toBe(false);
  });

  it("disarms a pending >stop wave confirmation before closing the palette", async () => {
    await import("./components/CommandPalette.tsx");
    const stopSubagentWave = vi.fn();
    useCockpitStore.setState({
      stopSubagentWave,
      subagentTelemetryByKey: Object.fromEntries(
        ["a", "b"].map((key) => [
          key,
          makeTelemetryEntry({ key, subagentId: `sub-${key}`, owningThreadId: threadShell.id }),
        ]),
      ),
    });
    await act(async () => {
      root.render(<App />);
      useCockpitStore.getState().setCommandPaletteOpen(true);
      await vi.dynamicImportSettled();
    });
    const palette = () => container.querySelector('[role="dialog"][aria-label="Command palette"]');
    const armed = () => palette()?.textContent?.includes("will be interrupted") === true;
    act(() => setNativeValue(palette()!.querySelector("input")!, ">stop wave"));
    act(() =>
      Array.from(palette()!.querySelectorAll<HTMLElement>('[role="option"]'))
        .find((option) => option.textContent?.includes("Stop wave"))!
        .click(),
    );
    expect(armed()).toBe(true);

    pressEscape(false, { isComposing: true });
    expect(armed()).toBe(true);
    pressEscape();
    expect(armed()).toBe(false);
    expect(useCockpitStore.getState().commandPaletteOpen).toBe(true);
    pressEscape();
    expect(useCockpitStore.getState().commandPaletteOpen).toBe(false);
    expect(stopSubagentWave).not.toHaveBeenCalled();
  });

  it.each(["settings", "add project"])(
    "leaves the %s dialog open while an IME composition owns Escape",
    async (dialog) => {
      const open = () => {
        const state = useCockpitStore.getState();
        return dialog === "settings" ? state.settingsModalOpen : state.addProjectModalOpen;
      };
      await act(async () => {
        root.render(<App />);
        const state = useCockpitStore.getState();
        if (dialog === "settings") state.openSettingsModal();
        else state.openAddProjectModal();
        await vi.dynamicImportSettled();
      });
      pressEscape(false, { isComposing: true });
      expect(open()).toBe(true);
      pressEscape();
      expect(open()).toBe(false);
    },
  );

  it("closes popovers newest first, above panels and beneath modals", async () => {
    await import("./components/CommandPalette.tsx");
    await act(async () => {
      root.render(<App />);
      await vi.dynamicImportSettled();
    });
    const closed: string[] = [];
    const layer = (name: string) => {
      const pop = pushEscapeLayer(() => {
        closed.push(name);
        pop();
      });
      return pop;
    };
    const cleanups = [layer("outer"), layer("inner")];
    try {
      await act(async () => {
        useCockpitStore.setState({ navOverlayOpen: true });
        useCockpitStore.getState().setCommandPaletteOpen(true);
        await vi.dynamicImportSettled();
      });
      pressEscape();
      expect(useCockpitStore.getState().commandPaletteOpen).toBe(false);
      expect(closed).toEqual([]);
      pressEscape(false, { isComposing: true });
      expect(closed).toEqual([]);
      pressEscape();
      expect(closed).toEqual(["inner"]);
      pressEscape();
      expect(closed).toEqual(["inner", "outer"]);
      expect(useCockpitStore.getState().navOverlayOpen).toBe(true);
      pressEscape();
      expect(useCockpitStore.getState().navOverlayOpen).toBe(false);
    } finally {
      for (const cleanup of cleanups) cleanup();
    }
  });

  it("closes the runtime popover when the nav overlay covers the topbar", async () => {
    useCockpitStore.setState((state) => ({
      uiPrefs: { ...state.uiPrefs, sidebarCollapsed: true },
    }));
    await act(async () => {
      root.render(<App />);
      await vi.dynamicImportSettled();
    });
    act(() =>
      container.querySelector<HTMLButtonElement>('[data-slot="synaptic-runtime-trigger"]')!.click(),
    );
    expect(useCockpitStore.getState().runtimePopoverOpen).toBe(true);
    act(() => {
      useCockpitStore.getState().setNavOverlayOpen(true);
    });
    expect(useCockpitStore.getState().runtimePopoverOpen).toBe(false);
    expect(container.querySelector('[data-topmost-layer="runtime-popover"]')).toBeNull();

    pressEscape();
    expect(useCockpitStore.getState().navOverlayOpen).toBe(false);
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
    const field = container.querySelector<HTMLInputElement>('[aria-label="Roster name"]')!;
    const save = new KeyboardEvent("keydown", {
      key: "s",
      code: "KeyS",
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      field.focus();
      field.dispatchEvent(save);
    });
    expect(save.defaultPrevented).toBe(true);
    expect(prompt()).toBeNull();
    expect(document.activeElement).toBe(field);
    expect(field.value).toBe("Review Council");
    pressEscape();
    expect(useCockpitStore.getState().settingsModalOpen).toBe(true);
    expect(prompt()?.textContent).toContain("Discard unsaved edits?");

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
      useCockpitStore.getState().openSaveRosterDialog({
        threadId: "thread-1",
        waveId: "wave-1",
        agents: [],
        defaultName: "",
      });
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

  it("keeps the Save as roster dialog and its error when Escape arrives mid-save", async () => {
    const save = Promise.withResolvers<never>();
    useCockpitStore.setState({
      providers: [],
      settings: { teamRosters: [] } as unknown as NonNullable<
        ReturnType<typeof useCockpitStore.getState>["settings"]
      >,
      updateSettings: vi.fn(() => save.promise),
    });
    await act(async () => {
      root.render(<App />);
      await vi.dynamicImportSettled();
    });
    await act(async () => {
      useCockpitStore.getState().openSaveRosterDialog({
        threadId: "thread-1",
        waveId: "wave-1",
        agents: [{ providerInstanceId: null, model: null, effort: null }],
        defaultName: "Review",
      });
      await vi.dynamicImportSettled();
    });
    const dialog = () => document.querySelector('[role="dialog"][aria-label="Save as roster"]');
    act(() =>
      setNativeValue(
        dialog()!.querySelector<HTMLInputElement>('[aria-label="Roster keywords"]')!,
        "design review",
      ),
    );
    act(() =>
      Array.from(dialog()!.querySelectorAll("button"))
        .find((button) => button.textContent === "Save roster")!
        .click(),
    );
    expect(useCockpitStore.getState().updateSettings).toHaveBeenCalledOnce();

    pressEscape();
    expect(dialog()).not.toBeNull();
    await act(async () => save.reject(new Error("Disk full")));
    expect(dialog()?.textContent).toContain("Disk full");

    pressEscape(true);
    expect(dialog()).not.toBeNull();
    pressEscape();
    expect(dialog()).toBeNull();
  });

  it("cancels voice before closing Council Compare, and ignores a held Escape", async () => {
    await import("./components/CouncilCompare.tsx");
    await act(async () => {
      root.render(<App />);
      await vi.dynamicImportSettled();
    });
    await act(async () => {
      useCockpitStore.getState().setCompareOpen(true);
      await vi.dynamicImportSettled();
    });
    const cancelActive = vi.fn(() => true);
    const unregister = registerVoiceBridge({ cancelActive, onRuntimeReset: vi.fn() });
    try {
      pressEscape();
      expect(cancelActive).toHaveBeenCalledOnce();
      expect(useCockpitStore.getState().compareOpen).toBe(true);
    } finally {
      unregister();
    }
    pressEscape(true);
    expect(useCockpitStore.getState().compareOpen).toBe(true);
    pressEscape();
    expect(useCockpitStore.getState().compareOpen).toBe(false);
  });

  async function mountHtmlBoard() {
    await Promise.all([
      import("./components/ChatPane.tsx"),
      import("./components/HtmlRenderFrame.tsx"),
    ]);
    const boardRow: WireOrchestrationV2ProjectedTurnItem = {
      position: 2,
      visibility: "local",
      sourceThreadId: "thread-1",
      sourceItemId: "item-html-1",
      item: {
        id: "item-html-1",
        type: "dynamic_tool",
        threadId: "thread-1",
        runId: "run-1",
        nodeId: "node-1",
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 2,
        status: "completed",
        title: null,
        startedAt: T0,
        completedAt: T0,
        updatedAt: T0,
        toolName: "html_render",
        input: {},
        output: { htmlRender: { attachmentId: "att-html-1", title: "Board", height: 300 } },
      },
    };
    act(() => {
      useCockpitStore.setState((state) => ({
        activeThread: {
          ...state.activeThread,
          projection: {
            ...projection,
            turnItems: [...projection.turnItems, boardRow.item],
            visibleTurnItems: [...projection.visibleTurnItems, boardRow],
          },
        },
      }));
    });
    await act(async () => {
      root.render(<App />);
      await vi.dynamicImportSettled();
    });
    const iframe = container.querySelector<HTMLIFrameElement>("iframe");
    expect(iframe).not.toBeNull();
    const frameWindow = { postMessage: vi.fn() } as unknown as Window;
    Object.defineProperty(iframe!, "contentWindow", { value: frameWindow, configurable: true });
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
    return { iframe: iframe!, post };
  }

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
    const { iframe, post } = await mountHtmlBoard();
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

    act(() => {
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
    });
    await clickSend();
    expect(dispatchCommand).not.toHaveBeenCalled();
    expect(useCockpitStore.getState().lastError).toContain("finish uploading");

    act(() => {
      useCockpitStore.setState({ pendingUploadsByDraftKey: {} });
    });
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

  it("dismisses Constellation floating inspector on first Escape before leaving the lens on second Escape", async () => {
    using _canvasContext = vi
      .spyOn(HTMLCanvasElement.prototype, "getContext")
      .mockReturnValue(null);
    await import("./components/synaptic/ConstellationView.tsx");
    useCockpitStore.setState({ activeLens: "constellation" });
    await act(async () => {
      root.render(<App />);
      await vi.dynamicImportSettled();
    });

    const star = container.querySelector<HTMLButtonElement>('[data-star-id="thread:thread-1"]')!;
    expect(star).not.toBeNull();
    expect(container.querySelector('[data-slot="constellation-inspector"]')).toBeNull();

    act(() => star.click());
    expect(container.querySelector('[data-slot="constellation-inspector"]')).not.toBeNull();
    expect(useCockpitStore.getState().activeLens).toBe("constellation");

    // Focus inside the inspector card so Escape verifies focus returns to the star trigger.
    const closeBtn = container.querySelector<HTMLButtonElement>(
      '[data-slot="constellation-inspector-close"]',
    )!;
    act(() => closeBtn.focus());
    expect(document.activeElement).toBe(closeBtn);

    // First Escape closes only the floating inspector card, keeps Constellation open, and restores focus.
    pressEscape();
    expect(container.querySelector('[data-slot="constellation-inspector"]')).toBeNull();
    expect(useCockpitStore.getState().activeLens).toBe("constellation");
    expect(document.activeElement).toBe(star);

    // Second Escape exits Constellation back to Synapse.
    pressEscape();
    expect(useCockpitStore.getState().activeLens).toBe("synapse");
  });

  it("switches from Constellation with an open inspector to Synapse composer in one Ctrl+Space press", async () => {
    using _canvasContext = vi
      .spyOn(HTMLCanvasElement.prototype, "getContext")
      .mockReturnValue(null);
    await Promise.all([
      import("./components/ChatPane.tsx"),
      import("./components/synaptic/ConstellationView.tsx"),
    ]);
    useCockpitStore.setState({ activeLens: "constellation" });
    await act(async () => {
      root.render(<App />);
      await vi.dynamicImportSettled();
    });

    act(() => {
      container.querySelector<HTMLButtonElement>('[data-star-id="thread:thread-1"]')!.click();
    });
    expect(container.querySelector('[data-slot="constellation-inspector"]')).not.toBeNull();

    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: " ",
          code: "Space",
          ctrlKey: true,
          cancelable: true,
        }),
      );
      await vi.dynamicImportSettled();
    });

    expect(useCockpitStore.getState().activeLens).toBe("synapse");
    expect(document.activeElement).toBe(composerTextarea());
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
      extras: {},
    },
    {
      intent: "restart",
      activeRunId: "active",
      mode: { type: "restart_active", targetRunId: "active" },
      extras: {},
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
              ...(intent === "queue" ? { freshContext: true } : {}),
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
