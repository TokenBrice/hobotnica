import type {
  WireOrchestrationV2ProjectedTurnItem,
  WireOrchestrationV2ThreadProjection,
  WireOrchestrationV2ThreadShell,
  WireOrchestrationV2TurnItem,
} from "@hobotnica/contracts/cockpitWireTypes";
import { act, type ComponentProps, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { App } from "../App.tsx";
import { loadWordsMarkdown } from "../markdown/wordsBridge.ts";
import { installChunkReloadGuard } from "../state/chunkReloadGuard.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import { closeContextMenu, getContextMenuState, openContextMenu } from "../state/contextMenu.ts";
import { createInitialActiveThreadState } from "../state/threadSync.ts";
import { CommandRow } from "./CommandRow.tsx";
import { MarkdownContent } from "./MarkdownContent.tsx";
import { Timeline } from "./Timeline.tsx";

const faults = vi.hoisted(() => ({
  auth: vi.fn(),
  navigation: vi.fn(),
  stream: vi.fn<(threadId: string) => void>(),
  mermaidImport: vi.fn(),
}));

vi.mock("react-dom/client", async (importOriginal) => {
  const original = await importOriginal<typeof import("react-dom/client")>();
  return { ...original, createRoot: vi.fn(original.createRoot) };
});

vi.mock("./AuthGate.tsx", () => ({
  AuthGate({ children }: { readonly children: ReactNode }) {
    faults.auth();
    return children;
  },
}));

vi.mock("./NavRail.tsx", () => ({
  NavRail() {
    faults.navigation();
    return <nav aria-label="Workspace navigation" />;
  },
}));

vi.mock("./StreamColumn.tsx", () => ({
  StreamColumn({ threadId }: { readonly threadId: string }) {
    faults.stream(threadId);
    return <div>Stream for {threadId}</div>;
  },
}));

vi.mock("./NewThreadDraft.tsx", () => ({
  NewThreadDraft: () => <div>New thread draft</div>,
}));

vi.mock("./ContextMenu.tsx", () => ({
  ContextMenu() {
    throw new Error("Menu render failed");
  },
}));

vi.mock("./RunControlBar.tsx", () => ({
  get RunControlBar() {
    throw new Error("Unable to preload run controls");
  },
}));

vi.mock("./CommandRow.tsx", async (importOriginal) => {
  const original = await importOriginal<typeof import("./CommandRow.tsx")>();
  return {
    CommandRow(props: ComponentProps<typeof original.CommandRow>) {
      if (props.item.id === "broken-row" && props.item.updatedAt === AT) {
        throw new Error("Row render failed");
      }
      return <original.CommandRow {...props} />;
    },
  };
});

vi.mock("./HtmlRenderFrame.tsx", () => ({
  HtmlRenderFrame() {
    throw new Error("HTML preview render failed");
  },
}));

vi.mock("./MermaidDiagram.tsx", () => ({
  get MermaidDiagram() {
    faults.mermaidImport();
    return () => <div>Recovered diagram</div>;
  },
}));

const AT = "2026-11-27T10:00:00.000Z";
const ITEM_BASE = {
  threadId: "history",
  runId: "run-1",
  nodeId: null,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  status: "completed",
  startedAt: AT,
  completedAt: AT,
  updatedAt: AT,
} as const;

function makeProjection(
  threadId: string,
  visibleTurnItems: ReadonlyArray<WireOrchestrationV2ProjectedTurnItem> = [],
): WireOrchestrationV2ThreadProjection {
  return {
    thread: {
      createdBy: "user",
      creationSource: "web",
      id: threadId,
      projectId: "proj-1",
      title: "Settled thread",
      providerInstanceId: "codex",
      modelSelection: { instanceId: "codex", model: "gpt-5.4" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: "main",
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
      forkedFrom: null,
      createdAt: AT,
      updatedAt: AT,
      archivedAt: null,
      settledOverride: null,
      settledAt: AT,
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
    turnItems: visibleTurnItems.map((row) => row.item),
    checkpointScopes: [],
    contextHandoffs: [],
    contextTransfers: [],
    visibleTurnItems,
    updatedAt: AT,
  };
}

function showThread(threadId: string, projection: WireOrchestrationV2ThreadProjection | null) {
  useCockpitStore.setState({
    activeThreadId: threadId,
    activeThread: {
      ...createInitialActiveThreadState(),
      threadId,
      projection,
      synchronized: projection !== null,
    },
  });
}

function cacheShellThread(threadId: string) {
  const shellThread: WireOrchestrationV2ThreadShell = {
    ...makeProjection(threadId).thread,
    status: "idle",
    latestRunId: null,
    activeRunId: null,
    pendingRuntimeRequest: null,
    activeSubagentCount: 0,
    pendingOperatorActionCount: 0,
    latestVisibleMessage: null,
    latestUserMessageAt: null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
  };
  useCockpitStore.setState(({ shell }) => ({
    shell: { ...shell, threadsById: { ...shell.threadsById, [threadId]: shellThread } },
  }));
}

function projectRow(item: WireOrchestrationV2TurnItem): WireOrchestrationV2ProjectedTurnItem {
  return {
    item,
    position: item.ordinal,
    visibility: "local",
    sourceThreadId: item.threadId,
    sourceItemId: item.id,
  };
}

function dispatchPreloadError(target: EventTarget): Event {
  const event = new Event("vite:preloadError", { cancelable: true });
  target.dispatchEvent(event);
  return event;
}

describe("stale-chunk reload guard", () => {
  it("persists the reload across page loads and lets errors through during the cooldown", () => {
    const storage = new Map<string, string>();
    const reload = vi.fn();
    let at = 0;
    const mount = () => {
      const target = new EventTarget();
      installChunkReloadGuard({
        target,
        storage: {
          getItem: (key) => storage.get(key) ?? null,
          setItem: (key, value) => storage.set(key, value),
        },
        reload,
        now: () => at,
      });
      return target;
    };

    expect(dispatchPreloadError(mount()).defaultPrevented).toBe(true);
    expect(storage.get("hobotnica:chunk-reload-at")).toBe("0");
    expect(reload).toHaveBeenCalledTimes(1);

    const target = mount();
    at = 29_999;
    expect(dispatchPreloadError(target).defaultPrevented).toBe(false);
    expect(reload).toHaveBeenCalledTimes(1);

    at = 30_000;
    expect(dispatchPreloadError(target).defaultPrevented).toBe(true);
    expect(storage.get("hobotnica:chunk-reload-at")).toBe("30000");
    expect(reload).toHaveBeenCalledTimes(2);
  });

  it("lets the error reach the boundary if storage cannot persist the cooldown", () => {
    const target = new EventTarget();
    const reload = vi.fn();
    installChunkReloadGuard({
      target,
      storage: {
        getItem: () => null,
        setItem: () => {
          throw new Error("Storage blocked");
        },
      },
      reload,
      now: () => 30_000,
    });

    expect(dispatchPreloadError(target).defaultPrevented).toBe(false);
    expect(reload).not.toHaveBeenCalled();
  });
});

describe("cockpit crash containment", () => {
  const originalStore = useCockpitStore.getState();
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.stubGlobal("innerWidth", 1440);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.mocked(createRoot).mockClear();
    useCockpitStore.getState().reset();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      for (const result of vi.mocked(createRoot).mock.results) {
        if (result.type === "return") result.value.unmount();
      }
    });
    container.remove();
    closeContextMenu();
    sessionStorage.clear();
    useCockpitStore.setState(originalStore, true);
    vi.resetAllMocks();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function clickButton(label: string, within: Element = container) {
    const button = Array.from(within.querySelectorAll("button")).find(
      (element) => element.getAttribute("aria-label") === label || element.textContent === label,
    );
    if (!button) throw new Error(`Missing button: ${label}`);
    return act(async () => button.click());
  }

  it("keeps the root mounted after an App crash and records the caught error", async () => {
    faults.auth.mockImplementation(() => {
      throw new Error("Root render failed");
    });
    container.id = "root";
    act(() => root.unmount());
    vi.mocked(createRoot).mockClear();

    await act(async () => {
      await import("../main.tsx");
    });

    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "Cockpit: Root render failed",
    );
    expect(JSON.parse(sessionStorage.getItem("hobotnica:last-crash")!)).toEqual({
      message: "Root render failed",
      componentStack: expect.stringContaining("AuthGate"),
      at: expect.any(Number),
    });
    expect(console.error).toHaveBeenCalledWith(
      "Cockpit render error",
      expect.objectContaining({ message: "Root render failed" }),
      expect.stringContaining("AuthGate"),
    );

    faults.auth.mockReset();
    await clickButton("Retry");
    expect(container.querySelector('nav[aria-label="Workspace navigation"]')).not.toBeNull();
  });

  it("keeps navigation when the stream crashes and clears its fallback on a thread switch", async () => {
    faults.stream.mockImplementation((threadId) => {
      if (threadId === "broken-stream") throw new Error("Stream render failed");
    });
    showThread("broken-stream", makeProjection("broken-stream"));
    await act(async () => root.render(<App />));

    expect(container.querySelector("main")?.textContent).toContain("Stream: Stream render failed");
    const navigation = container.querySelector("nav");
    expect(navigation).not.toBeNull();

    act(() => showThread("history", makeProjection("history")));
    expect(container.querySelector("main")?.textContent).toBe("Stream for history");
    expect(container.querySelector("nav")).toBe(navigation);
  });

  it.each([false, true])("contains navigation crashes with overlay=%s", async (overlay) => {
    if (overlay) {
      vi.stubGlobal("innerWidth", 600);
      useCockpitStore.setState({ navOverlayOpen: true });
    }
    faults.navigation.mockImplementation(() => {
      throw new Error("Navigation render failed");
    });
    await act(async () => root.render(<App />));

    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "Navigation: Navigation render failed",
    );
    expect(container.querySelector("main")?.textContent).toBe("New thread draft");
    if (overlay) {
      expect(
        container.querySelector('[role="dialog"][aria-label="Navigation error"]'),
      ).not.toBeNull();
      await clickButton("Close Navigation");
      expect(container.querySelector('[role="alert"]')).toBeNull();
    }
  });

  it("keeps the workspace mounted and dismisses a crashed context menu", async () => {
    await act(async () => root.render(<App />));
    const navigation = container.querySelector("nav");
    await act(async () => openContextMenu(1, 1, { kind: "custom", label: "Test menu", items: [] }));

    expect(navigation).not.toBeNull();
    expect(container.querySelector("nav")).toBe(navigation);
    expect(
      container.querySelector('[role="dialog"][aria-label="Menu error"]')?.textContent,
    ).toContain("Menu: Menu render failed");

    act(() =>
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true })),
    );
    expect(getContextMenuState()).toBeNull();
    expect(container.querySelector('[role="dialog"]')).toBeNull();
  });

  it("loads an omitted settled thread until its projection arrives", async () => {
    showThread("history", null);
    expect(useCockpitStore.getState().shell.threadsById.history).toBeUndefined();
    await act(async () => root.render(<App />));

    expect(container.querySelector("main [role='status']")?.textContent).toBe("Loading thread...");
    expect(container.textContent).not.toContain("New thread draft");

    await act(async () => showThread("history", makeProjection("history")));
    expect(container.querySelector("main")?.textContent).toBe("Stream for history");
  });

  it("offers retry, new thread, and mobile navigation for an unavailable thread", async () => {
    vi.stubGlobal("innerWidth", 600);
    showThread("history", null);
    cacheShellThread("history");
    const selectThread = vi.fn(originalStore.selectThread);
    useCockpitStore.setState({ selectThread });
    const failThreadLoad = () =>
      useCockpitStore.setState((state) => ({
        activeThread: { ...state.activeThread, unavailable: true, error: "Thread was deleted" },
      }));
    failThreadLoad();
    await act(async () => root.render(<App />));

    const main = container.querySelector("main")!;
    expect(main.querySelector('[role="alert"]')?.textContent).toContain("Thread unavailable");
    expect(main.textContent).toContain("Thread was deleted");
    expect(main.textContent).not.toContain("New thread draft");

    await clickButton("Open navigation", main);
    expect(container.querySelector("nav")).not.toBeNull();
    act(() => useCockpitStore.getState().setNavOverlayOpen(false));
    await clickButton("Retry", main);
    expect(selectThread).toHaveBeenCalledWith("history");
    expect(main.textContent).toContain("Stream for history");
    act(failThreadLoad);
    await clickButton("New thread", main);
    expect(main.textContent).toBe("New thread draft");
  });

  it("shows reconnect status and the error banner while retrying the first snapshot", async () => {
    showThread("history", null);
    cacheShellThread("history");
    useCockpitStore.setState(({ activeThread }) => ({
      activeThread: { ...activeThread, error: "Connection lost" },
      lastError: "Connection lost",
    }));
    await act(async () => root.render(<App />));

    const main = container.querySelector("main")!;
    expect(main.querySelector('[role="status"]')?.textContent).toContain("Reconnecting...");
    expect(main.querySelector('[role="alert"]')?.textContent).toContain("Connection lost");
    expect(main.textContent).not.toContain("Thread unavailable");
    await clickButton("Retry", main);
    expect(main.textContent).toContain("Stream for history");
  });

  it.each([false, true])(
    "recovers a Timeline row after an update with grouped=%s",
    async (grouped) => {
      const broken = projectRow({
        ...ITEM_BASE,
        id: "broken-row",
        type: "command_execution",
        ordinal: 1,
        title: "Broken command",
        input: "pwd",
      });
      const projection = makeProjection("history", [
        broken,
        ...(grouped
          ? [
              projectRow({
                ...broken.item,
                id: "other-command",
                ordinal: 2,
                updatedAt: "2026-11-27T10:00:30.000Z",
              }),
            ]
          : []),
        projectRow({
          ...ITEM_BASE,
          id: "good-row",
          type: "user_message",
          ordinal: 3,
          title: null,
          createdBy: "user",
          creationSource: "web",
          messageId: "msg-1",
          inputIntent: "turn_start",
          text: "Keep this message visible",
          attachments: [],
        }),
      ]);
      showThread("history", {
        ...projection,
        plans: [
          {
            id: "todo",
            kind: "todo_list",
            threadId: "history",
            runId: "run-1",
            nodeId: "todo-node",
            status: "active",
            explanation: "",
            steps: [{ id: "step", text: "Check recovery", status: "running" }],
          },
        ],
      });

      await act(async () => root.render(<Timeline threadId="history" onOpenImage={vi.fn()} />));
      const expandGroup = () => {
        const button = container.querySelector<HTMLButtonElement>("[data-work-log-group] button")!;
        return act(async () => button.click());
      };
      if (grouped) await expandGroup();

      expect(container.textContent).toContain("Keep this message visible");
      const [runControls, message] = container.querySelectorAll('[role="alert"]');
      expect(runControls?.textContent).toContain("Hobotnica was updated");
      expect(runControls?.textContent).toContain("Run controls: Unable to preload run controls");
      expect(
        Array.from(runControls!.querySelectorAll("button"), (button) => button.textContent),
      ).toEqual(["Reload app", "Retry"]);
      const error = `${grouped ? "Tool group" : "Message"}: Row render failed`;
      expect(message?.textContent).toContain(error);

      await act(async () =>
        useCockpitStore.setState(({ activeThread }) => {
          const current = activeThread.projection!;
          return {
            activeThread: {
              ...activeThread,
              projection: {
                ...current,
                visibleTurnItems: current.visibleTurnItems.map((row) =>
                  row.item.id === "broken-row"
                    ? { ...row, item: { ...row.item, updatedAt: "2026-11-27T10:01:00.000Z" } }
                    : row,
                ),
              },
            },
          };
        }),
      );
      expect(container.textContent).not.toContain(error);
      if (grouped) await expandGroup();
      expect(container.textContent).toContain("Broken command");
      expect(container.textContent).toContain("Keep this message visible");
    },
  );

  it("treats an ordinary fetch failure as a render error", async () => {
    faults.navigation.mockImplementation(() => {
      throw new Error("Failed to fetch");
    });
    await act(async () => root.render(<App />));
    const fallback = container.querySelector('[role="alert"]')!;
    expect(fallback.textContent).toContain("Navigation: Failed to fetch");
    expect(fallback.textContent).not.toContain("Hobotnica was updated");
  });

  it("keeps another tool result visible when the HTML preview crashes", async () => {
    await act(async () => {
      root.render(
        <CommandRow
          threadId="history"
          onOpenImage={vi.fn()}
          item={{
            ...ITEM_BASE,
            id: "html",
            ordinal: 1,
            type: "dynamic_tool",
            title: null,
            toolName: "html_render",
            input: {},
            output: {
              htmlRender: { attachmentId: "attachment" },
              sentMessage: "Keep this tool result visible",
            },
          }}
        />,
      );
      await loadWordsMarkdown();
    });

    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "HTML preview: HTML preview render failed",
    );
    expect(container.textContent).toContain("Keep this tool result visible");
  });

  it("contains a Mermaid import failure and retries the diagram in place", async () => {
    faults.mermaidImport.mockImplementationOnce(() => {
      throw new Error("Importing a module script failed");
    });
    await loadWordsMarkdown();
    await act(async () => {
      root.render(
        <MarkdownContent markdown={"Keep this paragraph.\n\n```mermaid\ngraph TD; A-->B\n```"} />,
      );
    });

    expect(container.querySelector('[role="alert"]')?.textContent).toContain("Mermaid diagram");
    const paragraph = container.querySelector("p");
    expect(paragraph?.textContent).toBe("Keep this paragraph.");

    await clickButton("Retry");
    expect(faults.mermaidImport).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.textContent).toContain("Recovered diagram");
    expect(container.querySelector("p")).toBe(paragraph);
  });
});
