import type {
  WireOrchestrationProjectShell,
  WireOrchestrationV2Run,
  WireOrchestrationV2ThreadProjection,
  WireOrchestrationV2ThreadShell,
  WireSubagentTelemetryEntry,
} from "@hobotnica/contracts/cockpitWireTypes";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { App } from "../App.tsx";
import { useCockpitStore } from "../state/cockpitStore.ts";
import { createInitialShellState } from "../state/shellReducer.ts";
import { createInitialActiveThreadState } from "../state/threadSync.ts";
import { StreamHeader } from "./StreamHeader.tsx";

const T0 = "2026-11-27T10:00:00.000Z";
const T0_MS = Date.parse(T0);

function makeProject(
  overrides: Partial<WireOrchestrationProjectShell> = {},
): WireOrchestrationProjectShell {
  return {
    id: "proj-1",
    title: "Hobotnica",
    workspaceRoot: "/workspace/hobotnica",
    defaultModelSelection: { instanceId: "claudeAgent", model: "claude-opus-4-6" },
    scripts: [],
    createdAt: T0,
    updatedAt: T0,
    ...overrides,
  };
}

function makeThreadShell(
  id: string,
  overrides: Partial<WireOrchestrationV2ThreadShell> = {},
): WireOrchestrationV2ThreadShell {
  return {
    createdBy: "user",
    creationSource: "web",
    id,
    projectId: "proj-1",
    title: "Implement single-row stream header",
    providerInstanceId: "claudeAgent",
    modelSelection: { instanceId: "claudeAgent", model: "claude-opus-4-6" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: "feat/single-row-header",
    worktreePath: "/workspace/hobotnica-wt",
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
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
    pinnedAt: null,
    deletedAt: null,
    ...overrides,
  };
}

function makeProjection(
  threadId: string,
  overrides: Partial<WireOrchestrationV2ThreadProjection> = {},
): WireOrchestrationV2ThreadProjection {
  return {
    thread: {
      createdBy: "user",
      creationSource: "web",
      id: threadId,
      projectId: "proj-1",
      title: "Implement single-row stream header",
      providerInstanceId: "claudeAgent",
      modelSelection: { instanceId: "claudeAgent", model: "claude-opus-4-6" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: "feat/single-row-header",
      worktreePath: "/workspace/hobotnica-wt",
      activeProviderThreadId: "pt-1",
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
      forkedFrom: null,
      createdAt: T0,
      updatedAt: T0,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      pinnedAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    },
    runs: [],
    attempts: [],
    nodes: [],
    subagents: [],
    providerSessions: [],
    providerThreads: [
      {
        id: "pt-1",
        driver: "claudeAgent",
        providerInstanceId: "claudeAgent",
        providerSessionId: null,
        appThreadId: threadId,
        ownerNodeId: null,
        nativeThreadRef: null,
        nativeConversationHeadRef: null,
        status: "active",
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        handoffIds: [],
        forkedFrom: null,
        createdAt: T0,
        updatedAt: T0,
        contextUsage: {
          usedTokens: 35_000,
          maxTokens: 475_000,
          inputTokens: 30_000,
          outputTokens: 5_000,
          cachedInputTokens: 12_000,
        },
      },
    ],
    providerTurns: [],
    runtimeRequests: [],
    messages: [],
    plans: [],
    turnItems: [],
    checkpointScopes: [],
    contextHandoffs: [],
    contextTransfers: [],
    visibleTurnItems: [],
    updatedAt: T0,
    ...overrides,
  };
}

function makeActiveRun(threadId: string, runId = "run-active-1"): WireOrchestrationV2Run {
  return {
    id: runId,
    threadId,
    ordinal: 1,
    status: "running",
    providerInstanceId: "claudeAgent",
    modelSelection: { instanceId: "claudeAgent", model: "claude-opus-4-6" },
    providerThreadId: "pt-1",
    userMessageId: "msg-1",
    rootNodeId: "node-1",
    activeAttemptId: "att-1",
    queuePosition: null,
    requestedAt: T0,
    startedAt: T0,
    completedAt: null,
    contextHandoffId: null,
  };
}

function makeTelemetry(
  key: string,
  subagentId: string,
  owningThreadId: string,
  phase: WireSubagentTelemetryEntry["phase"] = "thinking",
): WireSubagentTelemetryEntry {
  return {
    key,
    subagentId,
    owningThreadId,
    parentThreadId: owningThreadId,
    childThreadId: key,
    origin: "app_owned",
    waveId: "run-1:wave-0",
    role: "reviewer",
    title: `Agent ${subagentId}`,
    providerDriver: "codex",
    providerInstanceId: "codex",
    model: "gpt-5.4",
    nativeSessionId: null,
    cwd: "/workspace/hobotnica",
    projectName: "Hobotnica",
    phase,
    activeToolName: null,
    currentActivityLabel: "Working",
    latestSnippet: null,
    workingSet: [],
    planProgress: null,
    tokenUsage: null,
    pendingActions: [],
    startedAtMs: T0_MS,
    updatedAtMs: T0_MS + 1_000,
    completedAtMs: null,
  };
}

function setWindowWidth(width: number): void {
  Object.defineProperty(window, "innerWidth", {
    value: width,
    configurable: true,
    writable: true,
  });
}

describe("StreamHeader single-row layout, overflow menu, and half-tile split behavior", () => {
  const originalStoreState = useCockpitStore.getState();
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    setWindowWidth(1440);
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    useCockpitStore.setState(originalStoreState, true);
    useCockpitStore.getState().reset();
    localStorage.clear();
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    useCockpitStore.setState(originalStoreState, true);
    useCockpitStore.getState().reset();
    vi.restoreAllMocks();
  });

  it("renders a guaranteed single-row h-12 breadcrumb header with ProjectFavicon monogram, borderless controls, zero flex-wrap, no Split button, and responsive container query classes", () => {
    const onOpenNav = vi.fn();
    const setCompareOpen = vi.fn();
    const threadId = "thread-header-1";

    useCockpitStore.setState({
      connectionState: "connected",
      activeThreadId: threadId,
      shell: {
        ...createInitialShellState(),
        projectsById: { "proj-1": makeProject() },
        threadsById: { [threadId]: makeThreadShell(threadId) },
      },
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId,
        projection: makeProjection(threadId),
      },
      subagentTelemetryByKey: {
        "child-1": makeTelemetry("child-1", "sub-1", threadId),
        "child-2": makeTelemetry("child-2", "sub-2", threadId),
      },
      setCompareOpen,
    });

    act(() => {
      root.render(
        <StreamHeader
          isHalfTile={false}
          fleetVisible={true}
          showNavToggle={true}
          isSidebarCollapsed={true}
          onOpenNav={onOpenNav}
        />,
      );
    });

    const header = container.querySelector("header");
    expect(header).not.toBeNull();
    expect(header?.className).toContain("h-12");
    expect(header?.className).toContain("@container/header");
    expect(header?.className).not.toContain("max-w-[var(--stream-measure)]");
    expect(header?.innerHTML).not.toContain("flex-wrap");
    expect(header?.innerHTML).not.toContain("max-w-[var(--stream-measure)]");
    expect(header?.querySelector(".flex-nowrap")).not.toBeNull();

    // ProjectFavicon renders ProjectMonogram inside workspaceRoot tooltip wrapper and breadcrumb shows project / title.
    const monogram = header?.querySelector('[data-slot="project-monogram"]');
    expect(monogram).not.toBeNull();
    expect(monogram?.closest("[title]")?.getAttribute("title")).toBe("/workspace/hobotnica");
    expect(header?.textContent).toContain("Hobotnica");
    expect(header?.textContent).toContain("/");
    expect(header?.textContent).toContain("Implement single-row stream header");

    // Nav opener works when showNavToggle && onOpenNav are passed.
    const navBtn = header?.querySelector<HTMLButtonElement>('button[aria-label="Open navigation"]');
    expect(navBtn).not.toBeNull();
    expect(navBtn?.className).not.toContain("border ");
    act(() => {
      navBtn!.click();
    });
    expect(onOpenNav).toHaveBeenCalledTimes(1);

    // Context meter renders as a borderless button with compact tokens + breakdown tooltip.
    const contextMeter = header?.querySelector<HTMLButtonElement>(
      'button[aria-label^="Context window"]',
    );
    expect(contextMeter).not.toBeNull();
    expect(contextMeter?.textContent).toContain("35.0k/475k");
    expect(contextMeter?.getAttribute("title")).toContain("35,000 / 475,000");
    expect(contextMeter?.getAttribute("title")).toContain("Input: 30,000");

    // Fleet toggle is borderless (no ring-focus box) and shows active/total count when agents exist.
    const fleetBtn = header?.querySelector<HTMLButtonElement>(
      'button[aria-label="Toggle Fleet Rail (Alt+3)"]',
    );
    expect(fleetBtn).not.toBeNull();
    expect(fleetBtn?.className).not.toContain("border-[var(--ring-focus)]");
    expect(fleetBtn?.className).toContain("bg-[var(--surface-active)]");
    expect(fleetBtn?.textContent).toContain("2/2");

    // Compare button toggles unified setCompareOpen without boxed border.
    const compareBtn = header?.querySelector<HTMLButtonElement>(
      'button[aria-label="Toggle Council Compare (Alt+C)"]',
    );
    expect(compareBtn).not.toBeNull();
    expect(compareBtn?.className).not.toContain("border-[var(--ring-focus)]");
    act(() => {
      compareBtn!.click();
    });
    expect(setCompareOpen).toHaveBeenCalledWith(true);

    // Dead Split button and ModelPicker are both absent from StreamHeader.
    expect(header?.querySelector('button[aria-label*="half-tile split"]')).toBeNull();
    expect(header?.querySelector('button[aria-label*="model"]')).toBeNull();
    expect(header?.textContent).not.toContain("Claude Opus 4.6");
  });

  it("opens the overflow menu with Fork, Settle/Unsettle, Pin/Unpin, Force stop (when active), Open workspace, and Copy thread ID, and restores focus on Escape", async () => {
    const threadId = "thread-overflow-1";
    const dispatchCommand = vi.fn().mockResolvedValue({ sequence: 1 });
    const forceStopThread = vi.fn().mockResolvedValue({ stopped: true });
    const openInEditor = vi.fn().mockResolvedValue(undefined);
    const selectThread = vi.fn();
    const writeText = vi.fn().mockResolvedValue(undefined);

    Object.defineProperty(globalThis.navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    const projectionWithActiveRun = makeProjection(threadId, {
      runs: [makeActiveRun(threadId, "run-live-1")],
    });

    useCockpitStore.setState({
      connectionState: "connected",
      activeThreadId: threadId,
      shell: {
        ...createInitialShellState(),
        projectsById: { "proj-1": makeProject() },
        threadsById: { [threadId]: makeThreadShell(threadId) },
      },
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId,
        projection: projectionWithActiveRun,
      },
      dispatchCommand,
      forceStopThread,
      openInEditor,
      selectThread,
    });

    act(() => {
      root.render(<StreamHeader />);
    });

    // Header shows single Stop button when activeRun !== null, and NO standalone Force button.
    expect(container.querySelector('button[aria-label="Stop active run"]')).not.toBeNull();
    expect(container.querySelector('button[aria-label="Force stop thread"]')).toBeNull();

    const trigger = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Thread actions"]',
    )!;
    expect(trigger).not.toBeNull();

    // Open overflow menu.
    act(() => {
      trigger.click();
    });

    const menu = container.querySelector<HTMLDivElement>('[role="menu"]');
    expect(menu).not.toBeNull();
    expect(menu?.className).toContain("w-52");

    const itemTexts = Array.from(
      menu!.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
    ).map((btn) => btn.textContent?.trim());
    expect(itemTexts).toEqual([
      "Fork thread",
      "Settle thread",
      "Pin thread",
      "Force stop",
      "Open workspace in editor",
      "Copy thread ID",
    ]);

    // Escape closes the menu, stops propagation, and restores focus to trigger!
    const bubbleEscapeSpy = vi.fn();
    window.addEventListener("keydown", bubbleEscapeSpy);
    try {
      act(() => {
        window.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
        );
      });
      expect(container.querySelector('[role="menu"]')).toBeNull();
      expect(document.activeElement).toBe(trigger);
      expect(bubbleEscapeSpy).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener("keydown", bubbleEscapeSpy);
    }

    // Reopen and verify actions dispatch properly.
    const clickMenuItem = async (label: string) => {
      act(() => {
        trigger.click();
      });
      const item = Array.from(
        container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
      ).find((btn) => btn.textContent?.trim() === label);
      expect(item).toBeDefined();
      await act(async () => {
        item!.click();
        await Promise.resolve();
      });
    };

    await clickMenuItem("Fork thread");
    expect(dispatchCommand).toHaveBeenCalledWith(
      expect.objectContaining({ type: "thread.fork", sourceThreadId: threadId }),
    );
    expect(selectThread).toHaveBeenCalledTimes(1);

    await clickMenuItem("Settle thread");
    expect(dispatchCommand).toHaveBeenCalledWith(
      expect.objectContaining({ type: "thread.settle", threadId }),
    );

    await clickMenuItem("Pin thread");
    expect(dispatchCommand).toHaveBeenCalledWith(
      expect.objectContaining({ type: "thread.pin", threadId }),
    );

    await clickMenuItem("Force stop");
    expect(forceStopThread).toHaveBeenCalledWith(threadId, "run-live-1");

    await clickMenuItem("Open workspace in editor");
    expect(openInEditor).toHaveBeenCalledWith(
      expect.objectContaining({ cwd: "/workspace/hobotnica-wt" }),
    );

    await clickMenuItem("Copy thread ID");
    expect(writeText).toHaveBeenCalledWith(threadId);

    // When settled, pinned, and idle: labels flip to Unsettle/Unpin and Force stop disappears.
    const settledProjection = makeProjection(threadId, {
      runs: [],
      thread: {
        ...makeProjection(threadId).thread,
        settledAt: T0,
        pinnedAt: T0,
      },
    });
    act(() => {
      useCockpitStore.setState((state) => ({
        activeThread: { ...state.activeThread, projection: settledProjection },
      }));
    });
    act(() => {
      trigger.click();
    });
    const idleItemTexts = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
    ).map((btn) => btn.textContent?.trim());
    expect(idleItemTexts).toEqual([
      "Fork thread",
      "Unsettle thread",
      "Unpin thread",
      "Open workspace in editor",
      "Copy thread ID",
    ]);
  });

  it("renders icon-only quiet Fleet toggle when 0 subagents exist, omits Compare under 2 candidates, and removes dead Split button even in narrow viewports", () => {
    setWindowWidth(900);
    const threadId = "thread-quiet-1";

    useCockpitStore.setState({
      connectionState: "connected",
      activeThreadId: threadId,
      shell: {
        ...createInitialShellState(),
        projectsById: { "proj-1": makeProject() },
        threadsById: { [threadId]: makeThreadShell(threadId) },
      },
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId,
        projection: makeProjection(threadId),
      },
      subagentTelemetryByKey: {},
    });

    act(() => {
      root.render(<StreamHeader isHalfTile={true} fleetVisible={false} />);
    });

    const fleetBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Toggle Fleet Rail (Alt+3)"]',
    );
    expect(fleetBtn).not.toBeNull();
    expect(fleetBtn?.textContent?.trim()).toBe("");
    expect(
      container.querySelector('button[aria-label="Toggle Council Compare (Alt+C)"]'),
    ).toBeNull();
    expect(container.querySelector('button[aria-label*="half-tile split"]')).toBeNull();
  });

  it("App syncs streamWidth onto documentElement, handles Ctrl+B sidebar collapse, auto-hides empty Fleet rail, and renders <=980px right panels as slide-over overlays", async () => {
    await import("./FleetRail.tsx");
    const initialize = vi.fn().mockResolvedValue({ authenticated: true });
    const threadId = "thread-shell-1";

    useCockpitStore.setState({
      authStatus: "authenticated",
      connectionState: "connected",
      initialize,
      activeThreadId: threadId,
      shell: {
        ...createInitialShellState(),
        synchronized: true,
        projectsById: { "proj-1": makeProject() },
        threadsById: { [threadId]: makeThreadShell(threadId) },
      },
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId,
        projection: makeProjection(threadId),
      },
      subagentTelemetryByKey: {},
    });

    await act(async () => {
      root.render(<App />);
      await Promise.resolve();
    });

    // Stream width preference syncs onto document root dataset.
    expect(document.documentElement.dataset.streamWidth).toBe("comfortable");
    act(() => {
      useCockpitStore.getState().setStreamWidth("wide");
    });
    expect(document.documentElement.dataset.streamWidth).toBe("wide");

    // Empty fleet rail stays hidden by default.
    expect(
      container.querySelector("[data-spatial-preset]")?.getAttribute("data-spatial-preset"),
    ).toBe("solo");

    // Ctrl+B collapses the desktop sidebar and surfaces the 1-click Open navigation button.
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { code: "KeyB", key: "b", ctrlKey: true, cancelable: true }),
      );
    });
    expect(useCockpitStore.getState().uiPrefs.sidebarCollapsed).toBe(true);
    const expandBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Open navigation"]',
    );
    expect(expandBtn).not.toBeNull();

    // Clicking Open navigation expands the desktop sidebar right back in 1 click.
    act(() => {
      expandBtn!.click();
    });
    expect(useCockpitStore.getState().uiPrefs.sidebarCollapsed).toBe(false);

    // At <=980px, explicitly opening the Fleet rail renders it as a right-side overlay closed by Escape.
    act(() => {
      setWindowWidth(900);
      window.dispatchEvent(new Event("resize"));
    });
    await act(async () => {
      useCockpitStore.getState().setFleetRailOpen(threadId, true);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.querySelector('[data-right-panel-overlay="fleet"]')).not.toBeNull();

    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
    });
    expect(useCockpitStore.getState().fleetOpenByThreadId[threadId]).toBe(false);
    expect(container.querySelector('[data-right-panel-overlay="fleet"]')).toBeNull();
  });
});
