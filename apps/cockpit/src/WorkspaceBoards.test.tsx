import type {
  WireOrchestrationV2ProjectedTurnItem,
  WireOrchestrationV2TurnItem,
} from "@hobotnica/contracts/cockpitWireTypes";
import { act } from "react";
import type { Root } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";
import { App } from "./App.tsx";
import { useCockpitStore as store } from "./state/cockpitStore.ts";
import { createInitialShellState } from "./state/shellReducer.ts";
import { createInitialActiveThreadState } from "./state/threadSync.ts";
import {
  T0,
  makeClaudeProvider,
  makeProject,
  makeProjection,
  makeThreadShell,
  setNativeValue,
  useCockpitTestRoot,
} from "./testUtils/cockpitFixtures.ts";

function boardItem(threadId: string): WireOrchestrationV2TurnItem {
  return {
    id: "item-board-" + threadId,
    type: "dynamic_tool",
    threadId,
    runId: "run-" + threadId,
    nodeId: "node-" + threadId,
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
    toolName: "html_render",
    input: {},
    output: { htmlRender: { attachmentId: "att-" + threadId, title: "Board", height: 300 } },
  };
}

describe("split workspace HTML board shortcuts", () => {
  let root: Root;
  let container: HTMLElement;
  useCockpitTestRoot((view) => ({ root, container } = view), {
    windowWidth: 2006,
    hidePortraits: true,
    restoreWindowWidth: true,
  });

  function seed() {
    const ids = ["alpha", "beta"];
    const projectsById = Object.fromEntries(
      ids.map((id) => [id, makeProject({ id, title: id, workspaceRoot: "/repo/" + id })]),
    );
    const threadsById = Object.fromEntries(
      ids.map((id) => [
        id,
        makeThreadShell(id, { projectId: id, title: "Review", branch: "fix/" + id }),
      ]),
    );
    const session = (threadId: string) => {
      const item = boardItem(threadId);
      const row: WireOrchestrationV2ProjectedTurnItem = {
        position: 0,
        visibility: "local",
        sourceThreadId: threadId,
        sourceItemId: item.id,
        item,
      };
      return {
        ...createInitialActiveThreadState(),
        threadId,
        synchronized: true,
        projection: makeProjection(
          threadId,
          { turnItems: [item], visibleTurnItems: [row] },
          threadsById[threadId],
        ),
      };
    };
    const dispatchCommand = vi.fn().mockResolvedValue({});
    store.setState({
      authStatus: "authenticated",
      connectionState: "connected",
      initialize: vi.fn().mockResolvedValue({ authenticated: true }),
      dispatchCommand,
      mintAssetUrl: vi.fn().mockResolvedValue({
        relativeUrl: "/api/assets/tok/board.html",
        expiresAt: 1_900_000_000_000,
      }),
      shell: { ...createInitialShellState(), synchronized: true, projectsById, threadsById },
      providers: [makeClaudeProvider()],
      activeThreadId: "alpha",
      activeThread: session("alpha"),
      workspace: { order: ids, recent: ids, count: 2, focus: false, replacement: null },
      rootThreadsById: { beta: session("beta") },
    });
    return dispatchCommand;
  }

  async function mount() {
    await Promise.all([
      import("./components/ChatPane.tsx"),
      import("./components/HtmlRenderFrame.tsx"),
    ]);
    await act(async () => {
      root.render(<App />);
      await vi.dynamicImportSettled();
    });
  }

  const pane = (id: string) => container.querySelector<HTMLElement>(`[data-chat-pane="${id}"]`)!;
  const composer = (id: string) =>
    pane(id).querySelector<HTMLTextAreaElement>("[data-composer-card] textarea")!;

  /** Gives each pane's board its own frame window, as distinct sandboxed documents would. */
  function frames() {
    const byPane = new Map<string, { readonly iframe: HTMLIFrameElement; readonly win: Window }>();
    for (const id of ["alpha", "beta"]) {
      const iframe = pane(id).querySelector("iframe");
      expect(iframe, `board iframe in ${id}`).not.toBeNull();
      const win = { postMessage: vi.fn() } as unknown as Window;
      Object.defineProperty(iframe!, "contentWindow", { value: win, configurable: true });
      byPane.set(id, { iframe: iframe!, win });
    }
    return byPane;
  }

  // Browsers move focus into a frame document without delivering focus events or a parent pointerdown, so the pane's capture handlers must not see it.
  function focusFrameSilently(iframe: HTMLIFrameElement) {
    const swallow = (event: Event) => {
      if (event.target === iframe) event.stopImmediatePropagation();
    };
    window.addEventListener("focus", swallow, true);
    window.addEventListener("focusin", swallow, true);
    try {
      act(() => iframe.focus());
    } finally {
      window.removeEventListener("focus", swallow, true);
      window.removeEventListener("focusin", swallow, true);
    }
    expect(document.activeElement).toBe(iframe);
  }

  async function forwardComposer(win: Window, legacy = false) {
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent("message", {
          source: win,
          data: {
            jsonrpc: "2.0",
            method: "hobotnica/notifications/keydown",
            params: legacy
              ? { key: "2", code: "Digit2", altKey: true }
              : { key: " ", code: "Space", ctrlKey: true },
          },
        }),
      );
      await vi.dynamicImportSettled();
    });
    act(() => vi.runOnlyPendingTimers());
  }

  async function typeAndSubmit(text: string) {
    const focused = document.activeElement;
    expect(focused).toBeInstanceOf(HTMLTextAreaElement);
    act(() => setNativeValue(focused as HTMLTextAreaElement, text));
    await act(async () => {
      focused!.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          code: "Enter",
          bubbles: true,
          cancelable: true,
        }),
      );
    });
  }

  it("releases the picker before a board takes keyboard ownership without a parent pointer event", async () => {
    seed();
    await mount();
    const frame = frames().get("alpha")!;
    await act(async () => {
      pane("alpha").querySelector<HTMLButtonElement>("[data-model-trigger]")!.click();
      await vi.dynamicImportSettled();
    });
    expect(container.querySelector("[data-model-picker-popover]")).not.toBeNull();
    focusFrameSilently(frame.iframe);
    act(() => {
      window.dispatchEvent(new FocusEvent("blur"));
    });
    expect(container.querySelector("[data-model-picker-popover]")).toBeNull();
    expect(document.activeElement).toBe(frame.iframe);
  });

  it("lights the pane under a focused board without stealing keyboard focus or dispatching", async () => {
    const dispatch = seed();
    await mount();
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const { iframe } = frames().get("beta")!;
    focusFrameSilently(iframe);
    await act(async () => {
      window.dispatchEvent(new FocusEvent("blur"));
    });
    expect(store.getState().activeThreadId).toBe("beta");
    expect(pane("beta").dataset.paneActive).toBe("true");
    expect(document.activeElement).toBe(iframe);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("targets the board's own chat when Ctrl+Space or Alt+2 is forwarded from a frame in an inactive split pane", async () => {
    const dispatch = seed();
    await mount();
    expect(container.querySelector("[data-thread-panes]")?.getAttribute("data-thread-panes")).toBe(
      "2",
    );
    const byPane = frames();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

    focusFrameSilently(byPane.get("beta")!.iframe);
    expect(store.getState().activeThreadId).toBe("alpha");

    await forwardComposer(byPane.get("beta")!.win);
    expect(store.getState().activeThreadId).toBe("beta");
    expect(pane("beta").getAttribute("data-pane-active")).toBe("true");
    expect(document.activeElement).toBe(composer("beta"));

    await typeAndSubmit("from beta board");
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "message.dispatch",
        threadId: "beta",
        text: "from beta board",
      }),
    );
    expect(dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ threadId: "alpha" }));

    dispatch.mockClear();
    focusFrameSilently(byPane.get("alpha")!.iframe);
    await forwardComposer(byPane.get("alpha")!.win, true);
    expect(store.getState().activeThreadId).toBe("alpha");
    expect(document.activeElement).toBe(composer("alpha"));

    await typeAndSubmit("from alpha board");
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "message.dispatch",
        threadId: "alpha",
        text: "from alpha board",
      }),
    );
    expect(dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ threadId: "beta" }));
  });
});
