import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import type {
  WireOrchestrationV2ProjectedTurnItem,
  WireOrchestrationV2Run,
  WireOrchestrationV2ThreadProjection,
  WireOrchestrationV2ThreadShell,
  WireSubagentTelemetryEntry,
  WireVcsListRefsResult,
} from "@hobotnica/contracts/cockpitWireTypes";
import { act, Profiler } from "react";
import type { Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { App } from "../App.tsx";
import { setLanguage } from "../i18n/index.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import { createInitialShellState } from "../state/shellReducer.ts";
import { closeContextMenu, useContextMenuState } from "../state/contextMenu.ts";
import { checkpoint } from "../state/threadReading.ts";
import { createInitialActiveThreadState } from "../state/threadSync.ts";
import type { ThreadContextWindowUsage } from "../state/threadSync.ts";
import { ContextBreakdownPopover } from "./ContextBreakdownPopover.tsx";
import { ContextMenu } from "./ContextMenu.tsx";
import { StreamHeader } from "./StreamHeader.tsx";
import {
  makeAutoProjection,
  makeAutoShell,
  makeLaunchShell,
  makeProject,
  makeProject as fixtureMakeProject,
  makeProjection,
  makeRepoProject,
  makeTelemetryEntry,
  makeThreadShell,
  PARENT_THREAD_ID,
  refsResult,
  setWindowWidth as fixtureSetWindowWidth,
  useCockpitTestRoot,
} from "../testUtils/cockpitFixtures.ts";

function ContextMenuHost() {
  const menu = useContextMenuState();
  return menu ? <ContextMenu key={menu.id} menu={menu} /> : null;
}

/** The body of one `@container header <query>` block in a stylesheet. */
function containerBlock(css: string, query: string): string {
  const start = css.indexOf(`@container header ${query} {`);
  if (start === -1) throw new Error(`missing @container header ${query}`);
  const open = css.indexOf("{", start);
  let depth = 0;
  for (let index = open; index < css.length; index += 1) {
    if (css[index] === "{") depth += 1;
    if (css[index] === "}") {
      depth -= 1;
      if (depth === 0) return css.slice(open + 1, index);
    }
  }
  throw new Error(`unterminated @container header ${query}`);
}

function StreamHeaderWithContextMenu() {
  const menu = useContextMenuState();
  return (
    <>
      <StreamHeader />
      {menu ? <ContextMenu key={menu.id} menu={menu} /> : null}
    </>
  );
}

const T0 = "2026-11-27T10:00:00.000Z";
const T0_MS = Date.parse(T0);

function makeHeaderThread(
  id: string,
  overrides: Partial<WireOrchestrationV2ThreadShell> = {},
): WireOrchestrationV2ThreadShell {
  return makeThreadShell(id, {
    title: "Implement single-row stream header",
    branch: "feat/single-row-header",
    worktreePath: "/workspace/hobotnica-wt",
    ...overrides,
  });
}

function makeHeaderProjection(
  threadId: string,
  overrides: Partial<WireOrchestrationV2ThreadProjection> = {},
): WireOrchestrationV2ThreadProjection {
  return makeProjection(
    threadId,
    {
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
      ...overrides,
    },
    {
      title: "Implement single-row stream header",
      branch: "feat/single-row-header",
      worktreePath: "/workspace/hobotnica-wt",
      activeProviderThreadId: "pt-1",
    },
  );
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
  let container: HTMLDivElement;
  let root: Root;

  useCockpitTestRoot((view) => ({ container, root } = view), { windowWidth: 1440 });

  afterEach(() => {
    closeContextMenu();
  });

  it("ignores unrelated shell changes and still tracks its own thread title", () => {
    const current = makeHeaderThread("current");
    const other = makeHeaderThread("other");
    const shell = { ...createInitialShellState(), threadsById: { current, other } };
    useCockpitStore.setState({ shell, activeThreadId: "current" });
    const onRender = vi.fn();
    act(() =>
      root.render(
        <Profiler id="header" onRender={onRender}>
          <StreamHeader />
        </Profiler>,
      ),
    );
    onRender.mockClear();
    act(() =>
      useCockpitStore.setState({
        shell: {
          ...shell,
          threadsById: {
            current: { ...current, itemCount: 20 },
            other: { ...other, title: "Different" },
          },
        },
      }),
    );
    expect(onRender).not.toHaveBeenCalled();
    act(() =>
      useCockpitStore.setState({
        shell: { ...shell, threadsById: { current: { ...current, title: "Renamed" }, other } },
      }),
    );
    expect(container.textContent).toContain("Renamed");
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
        threadsById: { [threadId]: makeHeaderThread(threadId) },
      },
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId,
        projection: makeHeaderProjection(threadId),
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
    expect(header?.className).toContain("h-[var(--topbar-height)]");
    expect(header?.className).toContain("@container/header");
    expect(header?.className).not.toContain("max-w-[var(--stream-measure)]");
    expect(header?.innerHTML).not.toContain("flex-wrap");
    expect(header?.innerHTML).not.toContain("max-w-[var(--stream-measure)]");
    expect(header?.querySelector(".flex-nowrap")).not.toBeNull();

    // ProjectFavicon renders ProjectMonogram inside project tooltip wrapper; project name text and branch chip are omitted.
    const monogram = header?.querySelector('[data-slot="project-monogram"]');
    expect(monogram).not.toBeNull();
    expect(monogram?.closest("[title]")?.getAttribute("title")).toBe(
      "Hobotnica · /workspace/hobotnica",
    );
    expect(header?.querySelector('[data-header-project-detail="title"]')).toBeNull();
    expect(header?.querySelector("[data-thread-checkout]")).toBeNull();
    expect(header?.querySelector("[data-narrative-focus-toggle]")).toBeNull();
    expect(header?.textContent).not.toContain("Hobotnica");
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

    // Fleet toggle is borderless (no ring-focus box) and shows live status dot + active/total count when agents exist.
    const fleetBtn = header?.querySelector<HTMLButtonElement>(
      'button[aria-label="Toggle Fleet Rail (Ctrl+D)"]',
    );
    expect(fleetBtn).not.toBeNull();
    expect(fleetBtn?.className).not.toContain("border-[var(--ring-focus)]");
    expect(fleetBtn?.className).toContain("bg-[var(--surface-active)]");
    expect(fleetBtn?.querySelector('[data-fleet-status-dot="working"]')).not.toBeNull();
    expect(fleetBtn?.textContent).toContain("2/2");

    // Compare button toggles unified setCompareOpen without boxed border.
    const compareBtn = header?.querySelector<HTMLButtonElement>(
      'button[aria-label="Toggle Council Compare (Ctrl+3)"]',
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

  it("opens the unified thread menu from the overflow trigger with Rename, Settle, run controls, editor, and copy, and restores focus on Escape", async () => {
    const threadId = "thread-overflow-1";
    const dispatchCommand = vi.fn().mockResolvedValue({ sequence: 1 });
    const forceStopThread = vi
      .fn()
      .mockResolvedValue({ outcome: "released", sharedWithThreadIds: [] });
    const openInEditor = vi.fn().mockResolvedValue(undefined);
    const selectThread = vi.fn();
    const writeText = vi.fn().mockResolvedValue(undefined);

    Object.defineProperty(globalThis.navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    const projectionWithActiveRun = makeHeaderProjection(threadId, {
      runs: [makeActiveRun(threadId, "run-live-1")],
    });

    useCockpitStore.setState({
      connectionState: "connected",
      activeThreadId: threadId,
      shell: {
        ...createInitialShellState(),
        projectsById: { "proj-1": makeProject() },
        threadsById: {
          [threadId]: makeHeaderThread(threadId),
        },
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
      root.render(<StreamHeaderWithContextMenu />);
    });

    // Routine Stop is consolidated into Composer; header omits standalone Stop and hides Force stop until stop is requested.
    expect(container.querySelector('button[aria-label="Stop active run"]')).toBeNull();
    expect(container.querySelector('button[aria-label="Force stop thread"]')).toBeNull();

    const trigger = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Thread actions"]',
    )!;
    expect(trigger).not.toBeNull();

    const openMenu = () => {
      act(() => {
        trigger.focus();
        trigger.click();
      });
      return container.querySelector<HTMLDivElement>('[data-context-menu="primary"]');
    };
    const menuLabels = () =>
      Array.from(
        container.querySelectorAll<HTMLButtonElement>(
          '[data-context-menu="primary"] [role^="menuitem"]',
        ),
      ).map((btn) => btn.textContent?.trim());

    const menu = openMenu();
    expect(menu).not.toBeNull();
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    // Shared ContextMenu uses shell radii and iconless rows instead of the old bespoke dropdown.
    expect(menu?.className).toContain("rounded-[var(--radius-card)]");
    expect(menu?.querySelectorAll('[role="menuitem"]:not([aria-haspopup]) svg')).toHaveLength(0);
    expect(menuLabels()).toEqual([
      "Settle",
      "Rename thread",
      "Regenerate title",
      "Fork thread",
      "Filter by Hobotnica",
      "Set as Project Chief of Staff",
      "Set as Global Chief of Staff",
      "Auto-settle behavior",
      "Open workspace in editor",
      "Copy",
      "Stop",
      "Force stop",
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
      expect(container.querySelector('[data-context-menu="primary"]')).toBeNull();
      expect(trigger.getAttribute("aria-expanded")).toBe("false");
      expect(document.activeElement).toBe(trigger);
      expect(bubbleEscapeSpy).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener("keydown", bubbleEscapeSpy);
    }

    // Pressing the trigger while open closes it without an immediate reopen.
    openMenu();
    act(() => {
      trigger.dispatchEvent(new Event("pointerdown", { bubbles: true }));
      document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      trigger.click();
    });
    expect(container.querySelector('[data-context-menu="primary"]')).toBeNull();

    const clickMenuItem = async (label: string) => {
      openMenu();
      const item = Array.from(
        container.querySelectorAll<HTMLButtonElement>('[role^="menuitem"]'),
      ).find((btn) => btn.textContent?.trim() === label);
      expect(item, `menu item "${label}"`).toBeDefined();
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

    await clickMenuItem("Settle");
    expect(dispatchCommand).toHaveBeenCalledWith(
      expect.objectContaining({ type: "thread.settle", threadId }),
    );

    await clickMenuItem("Stop");
    expect(dispatchCommand).toHaveBeenCalledWith(
      expect.objectContaining({ type: "run.interrupt", threadId, runId: "run-live-1" }),
    );

    await clickMenuItem("Force stop");
    expect(forceStopThread).toHaveBeenCalledWith(threadId, "run-live-1");

    await clickMenuItem("Open workspace in editor");
    expect(openInEditor).toHaveBeenCalledWith(
      expect.objectContaining({ cwd: "/workspace/hobotnica-wt" }),
    );

    openMenu();
    act(() => {
      Array.from(container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'))
        .find((btn) => btn.textContent?.trim() === "Copy")!
        .click();
    });
    const copyId = Array.from(
      container.querySelectorAll<HTMLButtonElement>(
        '[data-context-menu="submenu"] [role="menuitem"]',
      ),
    ).find((btn) => btn.textContent?.trim() === "Thread ID")!;
    act(() => {
      copyId.click();
    });
    expect(writeText).toHaveBeenCalledWith(threadId);

    // Rename routes through the header's inline title editor.
    await clickMenuItem("Rename thread");
    expect(container.querySelector('input[aria-label="Thread title"]')).not.toBeNull();
    act(() => {
      container
        .querySelector<HTMLInputElement>('input[aria-label="Thread title"]')!
        .dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });

    // Settled + idle: quiet Settled chip, Move to active, no run controls.
    const settledProjection = makeHeaderProjection(threadId, {
      runs: [],
      thread: {
        ...makeHeaderProjection(threadId).thread,
        settledAt: T0,
      },
    });
    act(() => {
      useCockpitStore.setState((state) => ({
        activeThread: { ...state.activeThread, projection: settledProjection },
        shell: {
          ...state.shell,
          threadsById: {
            ...state.shell.threadsById,
            [threadId]: makeHeaderThread(threadId, { settledAt: T0 }),
          },
        },
      }));
    });
    const chip = container.querySelector<HTMLElement>('[data-settled-chip="true"]');
    expect(chip?.textContent).toBe("Settled");
    expect(chip?.className).toContain("text-[var(--ink-muted)]");
    expect(
      container.querySelector('button[aria-label="Move thread to active"]')?.getAttribute("title"),
    ).toBe("Move to active");
    openMenu();
    expect(menuLabels()).toEqual([
      "Move to active",
      "Rename thread",
      "Regenerate title",
      "Fork thread",
      "Filter by Hobotnica",
      "Set as Project Chief of Staff",
      "Set as Global Chief of Staff",
      "Auto-settle behavior",
      "Open workspace in editor",
      "Copy",
    ]);
  });

  it("opens the same thread menu on header right-click and Shift+F10, but keeps Shift+right-click native", () => {
    const threadId = "thread-ctx-1";
    useCockpitStore.setState({
      connectionState: "connected",
      activeThreadId: threadId,
      shell: {
        ...createInitialShellState(),
        projectsById: { "proj-1": makeProject() },
        threadsById: { [threadId]: makeHeaderThread(threadId) },
      },
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId,
        projection: makeHeaderProjection(threadId),
      },
    });

    act(() => {
      root.render(<StreamHeaderWithContextMenu />);
    });
    const header = container.querySelector<HTMLElement>("header")!;
    const titleButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label^="Thread title"]',
    )!;

    const nativePress = new MouseEvent("mousedown", {
      bubbles: true,
      cancelable: true,
      shiftKey: true,
      button: 2,
    });
    const native = new MouseEvent("contextmenu", {
      bubbles: true,
      cancelable: true,
      shiftKey: true,
      button: 2,
    });
    act(() => {
      header.dispatchEvent(nativePress);
      header.dispatchEvent(native);
    });
    expect(native.defaultPrevented).toBe(false);
    expect(container.querySelector('[data-context-menu="primary"]')).toBeNull();

    // WebKitGTK reports keyboard Shift+F10 as button 2; with no secondary press it stays custom,
    // anchored to the focused title instead of the (0, 0) keyboard coordinates.
    act(() => {
      titleButton.focus();
    });
    vi.spyOn(titleButton, "getBoundingClientRect").mockReturnValue(
      DOMRect.fromRect({ x: 100, y: 10, width: 120, height: 24 }),
    );
    const webkitShiftF10 = new MouseEvent("contextmenu", {
      bubbles: true,
      cancelable: true,
      shiftKey: true,
      button: 2,
    });
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "F10", shiftKey: true }));
      titleButton.dispatchEvent(webkitShiftF10);
    });
    expect(webkitShiftF10.defaultPrevented).toBe(true);
    const anchoredMenu = container.querySelector<HTMLElement>('[data-context-menu="primary"]')!;
    expect(anchoredMenu.style.left).toBe("124px");
    expect(anchoredMenu.style.top).toBe("34px");
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
    });
    expect(container.querySelector('[data-context-menu="primary"]')).toBeNull();

    act(() => {
      titleButton.focus();
    });
    const shiftF10 = new MouseEvent("contextmenu", {
      bubbles: true,
      cancelable: true,
      shiftKey: true,
      button: 0,
    });
    act(() => {
      titleButton.dispatchEvent(shiftF10);
    });
    expect(shiftF10.defaultPrevented).toBe(true);
    const menu = container.querySelector<HTMLElement>('[data-context-menu="primary"]');
    expect(menu?.getAttribute("aria-label")).toBe("Actions for Implement single-row stream header");
    expect(menu?.textContent).toContain("Rename thread");
    expect(menu?.textContent).not.toContain("Project settings");

    // Tab dismisses instead of stranding focus behind the overlay, and focus returns to the trigger.
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", cancelable: true }));
    });
    expect(container.querySelector('[data-context-menu="primary"]')).toBeNull();
    expect(document.activeElement).toBe(titleButton);
  });

  it("hides the Fleet toggle on solo threads with 0 agents unless the rail is open, omits Compare under 2 candidates, and removes dead Split button even in narrow viewports", () => {
    setWindowWidth(900);
    const threadId = "thread-quiet-1";

    useCockpitStore.setState({
      connectionState: "connected",
      activeThreadId: threadId,
      shell: {
        ...createInitialShellState(),
        projectsById: { "proj-1": makeProject() },
        threadsById: { [threadId]: makeHeaderThread(threadId) },
      },
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId,
        projection: makeHeaderProjection(threadId),
      },
      subagentTelemetryByKey: {},
    });

    act(() => {
      root.render(<StreamHeader isHalfTile={true} fleetVisible={false} />);
    });

    expect(container.querySelector('button[aria-label="Toggle Fleet Rail (Ctrl+D)"]')).toBeNull();
    expect(container.querySelector('[data-settled-chip="true"]')).toBeNull();

    // If the rail is open anyway (Ctrl+D), the toggle stays so it can be closed again.
    act(() => {
      root.render(<StreamHeader isHalfTile={true} fleetVisible={true} />);
    });
    const fleetBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Toggle Fleet Rail (Ctrl+D)"]',
    );
    expect(fleetBtn).not.toBeNull();
    expect(fleetBtn?.textContent?.trim()).toBe("");
    act(() => {
      root.render(<StreamHeader isHalfTile={true} fleetVisible={false} />);
    });
    expect(
      container.querySelector('button[aria-label="Toggle Council Compare (Ctrl+3)"]'),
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
        threadsById: { [threadId]: makeHeaderThread(threadId) },
      },
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId,
        projection: makeHeaderProjection(threadId),
      },
      subagentTelemetryByKey: {},
    });

    await act(async () => {
      root.render(<App />);
    });
    await act(async () => {
      await vi.dynamicImportSettled();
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

  it("opens lazy ContextBreakdownPopover on context meter click (never toggling Fleet), shows threshold tick & critical styling, and restores focus on Escape", async () => {
    const threadId = "thread-ctx-1";
    const setFleetRailOpen = vi.fn();

    const projectionHighContext = makeHeaderProjection(threadId, {
      providerThreads: [
        {
          ...makeHeaderProjection(threadId).providerThreads[0]!,
          contextUsage: {
            usedTokens: 188_000,
            maxTokens: 200_000,
            inputTokens: 170_000,
            outputTokens: 18_000,
            cachedInputTokens: 90_000,
            autoCompactThreshold: 160_000,
          },
        },
      ],
    });

    useCockpitStore.setState({
      connectionState: "connected",
      activeThreadId: threadId,
      shell: {
        ...createInitialShellState(),
        projectsById: { "proj-1": makeProject() },
        threadsById: { [threadId]: makeHeaderThread(threadId) },
      },
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId,
        projection: projectionHighContext,
      },
      setFleetRailOpen,
    });

    act(() => {
      root.render(<StreamHeader fleetVisible={false} />);
    });

    const contextBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label^="Context window"]',
    )!;
    expect(contextBtn).not.toBeNull();
    expect(contextBtn.getAttribute("aria-haspopup")).toBe("dialog");
    expect(contextBtn.getAttribute("aria-expanded")).toBe("false");
    // Compact warning readout when >= 80%; critical >= 92% drives the segmented LED meter tone.
    expect(contextBtn.querySelector('[data-context-warn-badge="true"]')?.textContent).toBe("94%");
    const fullMeter = contextBtn.querySelector<SVGElement>(
      '[data-context-instrument="full"] svg[role="meter"]',
    );
    expect(fullMeter?.getAttribute("data-tone")).toBe("critical");
    expect(fullMeter?.getAttribute("aria-valuenow")).toBe("94");
    expect(fullMeter?.querySelectorAll("rect[data-cell]")).toHaveLength(24);
    expect(fullMeter?.querySelectorAll('rect[data-cell="cached"]')).toHaveLength(11);
    expect(fullMeter?.querySelector("[data-threshold]")?.getAttribute("data-threshold")).toBe("80");

    await act(async () => {
      contextBtn.click();
      await import("./ContextBreakdownPopover.tsx");
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(setFleetRailOpen).not.toHaveBeenCalled();
    expect(contextBtn.getAttribute("aria-expanded")).toBe("true");
    const popover = container.querySelector<HTMLDivElement>(
      '[data-context-breakdown-popover="true"]',
    );
    expect(popover).not.toBeNull();
    expect(popover?.textContent).toContain("Context window");
    expect(popover?.textContent).toContain("94%");
    expect(popover?.textContent).toContain("188,000");
    expect(popover?.textContent).toContain("200,000");
    expect(popover?.textContent).toContain("170,000");
    expect(popover?.textContent).toContain("90,000");
    expect(popover?.textContent).toContain("18,000");
    expect(popover?.textContent).toContain("160,000");
    expect(popover?.textContent).toContain("Type /clear in composer for fresh context.");
    expect(popover?.querySelector('[data-context-segment="input"]')).not.toBeNull();
    expect(popover?.querySelector('[data-context-segment="cached"]')).not.toBeNull();
    expect(popover?.querySelector('[data-context-segment="output"]')).not.toBeNull();
    expect(popover?.querySelector('[data-context-threshold-tick="true"]')).not.toBeNull();

    // Capture-phase Escape closes popover, stops propagation, and restores focus to trigger.
    const bubbleSpy = vi.fn();
    window.addEventListener("keydown", bubbleSpy);
    try {
      act(() => {
        window.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
        );
      });
      expect(container.querySelector('[data-context-breakdown-popover="true"]')).toBeNull();
      expect(document.activeElement).toBe(contextBtn);
      expect(bubbleSpy).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener("keydown", bubbleSpy);
    }
  });

  it("hardens title rename (double-click / Pencil, single-commit guard, Escape focus restore), shows Force stop only when stop requested, places connection banner below header, fixes 3-zone Fleet toggle, and shows collapsed Needs-You badge", async () => {
    const threadId = "thread-hardened-1";
    const otherThreadId = "thread-needs-you-2";
    const dispatchCommand = vi.fn().mockResolvedValue({ sequence: 1 });
    const forceStopThread = vi.fn().mockRejectedValue(new Error("Run superseded"));
    const inspectSubagent = vi.fn();
    const setFleetRailOpen = vi.fn();
    const returnToInterruptedWork = vi.fn();

    const needsYouAgent: WireSubagentTelemetryEntry = {
      ...makeTelemetry("child-ny", "sub-ny", threadId, "awaiting_approval"),
      pendingActions: [
        {
          kind: "approval",
          requestId: "req-1",
          summary: "Approve command",
          audience: "operator",
          targetThreadId: "child-ny",
          awaitingSinceMs: T0_MS,
        },
      ],
    };

    useCockpitStore.setState({
      globalNeedsYouCount: 1,
      connectionState: "reconnecting",
      activeThreadId: threadId,
      shell: {
        ...createInitialShellState(),
        projectsById: { "proj-1": makeProject() },
        threadsById: {
          [threadId]: makeHeaderThread(threadId, { latestRunStopRequested: true }),
          [otherThreadId]: makeHeaderThread(otherThreadId, {
            title: "Other thread needing approval",
            pendingRuntimeRequest: { id: "req-other", kind: "command", createdAt: T0 },
          }),
        },
      },
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId,
        projection: makeHeaderProjection(threadId, {
          runs: [makeActiveRun(threadId, "run-stop-1")],
        }),
      },
      subagentTelemetryByKey: {
        "child-ny": needsYouAgent,
      },
      dispatchCommand,
      forceStopThread,
      inspectSubagent,
      setFleetRailOpen,
      returnToInterruptedWork,
    });

    act(() => {
      root.render(
        <StreamHeader
          fleetVisible={false}
          inspectorVisible={true}
          showNavToggle={true}
          isSidebarCollapsed={true}
          onOpenNav={vi.fn()}
        />,
      );
    });

    // The app-level status banner owns the connection-lost notice, so the header renders none.
    expect(container.querySelector("header")).not.toBeNull();
    expect(container.querySelector('[data-connection-banner="true"]')).toBeNull();

    // Standalone Force stop surfaces when activeRun !== null && latestRunStopRequested === true.
    const forceStopBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Force stop thread"]',
    )!;
    expect(forceStopBtn).not.toBeNull();
    await act(async () => {
      forceStopBtn.click();
      await Promise.resolve();
    });
    expect(forceStopThread).toHaveBeenCalledWith(threadId, "run-stop-1");
    expect(useCockpitStore.getState().lastError).toContain(
      "Could not force stop run. Run superseded",
    );

    // Fleet pill shows amber needs_you dot + amber tint, and clicking closes Inspector AND opens Fleet.
    const fleetBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Toggle Fleet Rail (Ctrl+D)"]',
    )!;
    expect(fleetBtn.querySelector('[data-fleet-status-dot="needs_you"]')).not.toBeNull();
    expect(fleetBtn.className).toContain("bg-[var(--status-needs-you-surface)]");
    act(() => {
      fleetBtn.click();
    });
    expect(inspectSubagent).toHaveBeenCalledWith(null);
    expect(setFleetRailOpen).toHaveBeenCalledWith(threadId, true);

    // The attention badge opens the triage lens and leaves the current thread selected.
    const needsYouBadge = container.querySelector<HTMLButtonElement>(
      '[data-collapsed-needs-you-badge="true"]',
    )!;
    expect(needsYouBadge).not.toBeNull();
    expect(needsYouBadge.textContent).toContain("1");
    act(() => {
      needsYouBadge.click();
    });
    expect(useCockpitStore.getState().activeLens).toBe("triage");
    expect(useCockpitStore.getState().activeThreadId).toBe(threadId);

    act(() =>
      useCockpitStore.setState({
        attentionReturnPoint: {
          threadId: otherThreadId,
          draftKey: otherThreadId,
          scroll: null,
          inspector: null,
          compare: null,
          halfTileMode: "orchestrate",
          fleetOpen: undefined,
        },
      }),
    );
    const returnPill = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Return to Other thread needing approval"]',
    )!;
    expect(returnPill.querySelector("span")?.className).toContain("@[480px]/header:inline");
    act(() => returnPill.click());
    expect(returnToInterruptedWork).toHaveBeenCalledOnce();

    // Single-click on title button does NOT enter rename mode.
    const titleBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label^="Thread title:"]',
    )!;
    act(() => {
      titleBtn.click();
    });
    expect(container.querySelector('input[aria-label="Thread title"]')).toBeNull();

    // Double-click enters rename; Escape cancels, stops propagation, and restores focus to title button.
    act(() => {
      titleBtn.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    });
    const escapeInput = container.querySelector<HTMLInputElement>(
      'input[aria-label="Thread title"]',
    )!;
    expect(escapeInput).not.toBeNull();
    const escBubble = vi.fn();
    window.addEventListener("keydown", escBubble);
    try {
      act(() => {
        escapeInput.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
        );
      });
      expect(container.querySelector('input[aria-label="Thread title"]')).toBeNull();
      expect(document.activeElement).toBe(
        container.querySelector('button[aria-label^="Thread title:"]'),
      );
      expect(escBubble).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener("keydown", escBubble);
    }

    // Pencil button opens rename; submit + blur dispatches thread.metadata.update ONLY once.
    const pencilBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Rename thread"]',
    )!;
    act(() => {
      pencilBtn.click();
    });
    const renameInput = container.querySelector<HTMLInputElement>(
      'input[aria-label="Thread title"]',
    )!;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    act(() => {
      setter?.call(renameInput, "Renamed Header Title");
      renameInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    act(() => {
      renameInput
        .closest("form")!
        .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      renameInput.dispatchEvent(new FocusEvent("blur", { bubbles: true }));
    });
    expect(dispatchCommand).toHaveBeenCalledTimes(1);
    expect(dispatchCommand).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "thread.metadata.update",
        threadId,
        title: "Renamed Header Title",
      }),
    );
  });

  it("renders a visible warning badge with compact token count below 760px when contextWarn is true and percent is null", () => {
    const threadId = "thread-ctx-null-pct";
    const baseProjection = makeHeaderProjection(threadId);
    const projectionThresholdWarn = makeHeaderProjection(threadId, {
      providerThreads: [
        {
          ...baseProjection.providerThreads[0]!,
          contextUsage: {
            usedTokens: 165_000,
            autoCompactThreshold: 160_000,
          },
        },
      ],
    });

    useCockpitStore.setState({
      connectionState: "connected",
      activeThreadId: threadId,
      shell: {
        ...createInitialShellState(),
        projectsById: { "proj-1": makeProject() },
        threadsById: { [threadId]: makeHeaderThread(threadId) },
      },
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId,
        projection: projectionThresholdWarn,
      },
    });

    act(() => {
      root.render(<StreamHeader fleetVisible={false} />);
    });

    const contextBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label^="Context window"]',
    )!;
    expect(contextBtn).not.toBeNull();
    const warnBadge = contextBtn.querySelector<HTMLElement>('[data-context-warn-badge="true"]');
    expect(warnBadge).not.toBeNull();
    expect(warnBadge?.textContent?.trim()).toBe("165k");
    expect(warnBadge?.querySelector("svg")).not.toBeNull();
  });
});

describe("StreamHeader lastError and overlay drawers", () => {
  let container: HTMLDivElement;
  let root: Root;
  useCockpitTestRoot((view) => ({ container, root } = view), { windowWidth: 1440 });

  it("renders lastError below StreamHeader with expand toggle, wires Alt+T and 3-zone Alt+3, and keeps overlay drawers accessible outside inert workspace", async () => {
    await Promise.all([import("./FleetRail.tsx"), import("./LiveChildInspector.tsx")]);

    const threadId = "thread-wave3d";
    const childThreadId = "child-wave3d";
    const initialize = vi.fn().mockResolvedValue({ authenticated: true });

    const shell = {
      ...createInitialShellState(),
      synchronized: true,
      projectsById: { "proj-1": fixtureMakeProject() },
      threadsById: {
        [threadId]: makeAutoShell(threadId, {
          title: "Wave 3D Shell",
          activeSubagentCount: 1,
        }),
        [childThreadId]: makeAutoShell(childThreadId, {
          createdBy: "agent",
          creationSource: "provider",
          title: "Inspector Worker",
          lineage: {
            parentThreadId: threadId,
            relationshipToParent: "subagent",
            rootThreadId: threadId,
          },
        }),
      },
    };

    const subagentTelemetryByKey: Record<string, WireSubagentTelemetryEntry> = {
      [childThreadId]: makeTelemetryEntry({
        key: childThreadId,
        subagentId: "sub-wave3d",
        owningThreadId: threadId,
        childThreadId,
        title: "Inspector Worker",
      }),
    };

    fixtureSetWindowWidth(1280);
    useCockpitStore.setState({
      authStatus: "authenticated",
      connectionState: "connected",
      initialize,
      shell,
      activeThreadId: threadId,
      lastError: "Long provider error message that can be expanded cleanly",
      fleetOpenByThreadId: { [threadId]: true },
      subagentTelemetryByKey,
      inspectedChild: {
        ...useCockpitStore.getState().inspectedChild,
        target: {
          key: childThreadId,
          owningThreadId: threadId,
          subagentId: "sub-wave3d",
          childThreadId,
          origin: "app_owned",
        },
      },
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId,
        projection: makeAutoProjection(threadId, {
          plans: [
            {
              id: "plan-wave3d",
              threadId,
              runId: null,
              nodeId: "node-wave3d",
              status: "active",
              kind: "todo_list",
              steps: [{ id: "step-1", text: "Review diff", status: "pending" }],
            },
          ],
        }),
      },
    });

    await act(async () => {
      root.render(<App />);
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      await vi.dynamicImportSettled();
    });

    // 1. Error banner renders BELOW the fused topbar header with role="alert", status-failed-surface, and click-to-expand.
    const main = container.querySelector("main")!;
    expect(main.querySelector("header")).toBeNull();
    const header = container.querySelector<HTMLElement>(
      '[data-slot="synaptic-topbar"] [data-fused-stream-header="true"]',
    )!;
    const alert = main.querySelector<HTMLElement>('[role="alert"]')!;
    expect(header).not.toBeNull();
    expect(alert).not.toBeNull();
    expect(header.compareDocumentPosition(alert) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);
    expect(alert.className).toContain("bg-[var(--status-failed-surface)]");
    const expandBtn = alert.querySelector<HTMLButtonElement>("button[aria-expanded]")!;
    expect(expandBtn.getAttribute("aria-expanded")).toBe("false");
    expect(expandBtn.className).toContain("line-clamp-2");
    act(() => {
      expandBtn.click();
    });
    expect(expandBtn.getAttribute("aria-expanded")).toBe("true");
    expect(expandBtn.className).not.toContain("line-clamp-2");

    // 2. Alt+T toggles runControlBarExpandedByThreadId for the active thread.
    expect(useCockpitStore.getState().runControlBarExpandedByThreadId[threadId]).toBeUndefined();
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { code: "KeyT", key: "t", altKey: true, cancelable: true }),
      );
    });
    expect(useCockpitStore.getState().runControlBarExpandedByThreadId[threadId]).toBe(true);

    // 3. At 1280px the inline Synapse Stage hosts Fleet and Inspector, so Alt+3 closes both; again reopens Fleet.
    expect(useCockpitStore.getState().inspectedChild.target).not.toBeNull();
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { code: "Digit3", key: "3", altKey: true, cancelable: true }),
      );
    });
    expect(useCockpitStore.getState().inspectedChild.target).toBeNull();
    expect(useCockpitStore.getState().fleetOpenByThreadId[threadId]).toBe(false);
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { code: "Digit3", key: "3", altKey: true, cancelable: true }),
      );
    });
    expect(useCockpitStore.getState().fleetOpenByThreadId[threadId]).toBe(true);

    // 4. At 900px, Fleet overlay drawer sits OUTSIDE the inert workspace grid and uses dialog semantics + scrim.
    await act(async () => {
      fixtureSetWindowWidth(900);
      await Promise.resolve();
      await Promise.resolve();
    });
    const workspaceGrid = container.querySelector<HTMLElement>("[data-spatial-preset]")!;
    const fleetOverlay = container.querySelector<HTMLElement>(
      '[data-right-panel-overlay="fleet"]',
    )!;
    expect(workspaceGrid.hasAttribute("inert")).toBe(true);
    expect(workspaceGrid.contains(fleetOverlay)).toBe(false);
    expect(fleetOverlay.className).toContain("bg-[var(--surface-scrim)]");
    expect(fleetOverlay.className).toContain("z-[var(--z-drawer)]");
    expect(fleetOverlay.querySelector('[role="dialog"][aria-modal="true"]')).not.toBeNull();
  });
});

describe("StreamHeader destination and PR checkout drift", () => {
  let container: HTMLDivElement;
  let root: Root;
  useCockpitTestRoot((view) => ({ container, root } = view), {
    hidePortraits: true,
    restoreWindowWidth: true,
    currentRoot: () => root,
  });

  async function renderHeader(
    listVcsRefs: (cwd: string) => Promise<WireVcsListRefsResult>,
    shellOverrides: Partial<WireOrchestrationV2ThreadShell> = {},
  ) {
    useCockpitStore.setState({
      connectionState: "connected",
      activeThreadId: PARENT_THREAD_ID,
      shell: {
        ...createInitialShellState(),
        projectsById: { "proj-1": makeRepoProject() },
        threadsById: { [PARENT_THREAD_ID]: makeLaunchShell(PARENT_THREAD_ID, shellOverrides) },
      },
      listVcsRefs,
    });
    await act(async () => {
      root.render(<StreamHeader fleetVisible={false} />);
      await Promise.resolve();
    });
  }

  it("omits project name text, branch chip, and routine tools toggle from the header and skips VCS ref checks when no PR is linked", async () => {
    const listVcsRefs = vi.fn().mockResolvedValue(
      refsResult({
        refs: [{ name: "feat/launch", current: true, isDefault: false, worktreePath: "/repo" }],
      }),
    );
    await renderHeader(listVcsRefs);
    expect(listVcsRefs).not.toHaveBeenCalled();
    expect(container.querySelector('[data-header-project-detail="favicon"]')).not.toBeNull();
    expect(container.querySelector('[data-header-project-detail="title"]')).toBeNull();
    expect(container.querySelector("[data-thread-checkout]")).toBeNull();
    expect(container.querySelector("[data-narrative-focus-toggle]")).toBeNull();
    expect(container.querySelector("header")?.textContent).not.toContain("feat/launch");
    expect(container.querySelector("header")?.textContent).not.toContain("Hobotnica");
  });

  it("still checks live VCS refs for PR drift when a pull request is linked and re-reads after reconnect", async () => {
    const listVcsRefs = vi
      .fn()
      .mockResolvedValueOnce(
        refsResult({
          refs: [{ name: "main", current: true, isDefault: true, worktreePath: "/repo" }],
        }),
      )
      .mockResolvedValue(refsResult({ refs: [] }));
    await renderHeader(listVcsRefs, {
      pullRequests: [
        {
          host: "github.com",
          repository: "owner/hobotnica",
          number: 42,
          url: "https://github.com/owner/hobotnica/pull/42",
          source: "manual",
          linkedAt: "2026-11-27T10:00:00.000Z",
          snapshot: null,
          stack: null,
        },
      ],
    });
    expect(listVcsRefs).toHaveBeenCalledWith("/repo", { refKind: "local", limit: 1 });
    expect(container.querySelector("[data-thread-checkout]")).toBeNull();

    await act(async () => {
      useCockpitStore.setState({ connectionState: "reconnecting" });
    });
    await act(async () => {
      useCockpitStore.setState({ connectionState: "connected" });
      await Promise.resolve();
    });
    expect(listVcsRefs).toHaveBeenCalledTimes(2);
  });
});

describe("StreamHeader Chief of Staff badge and origin chip", () => {
  const threadId = "thread-launched";
  const launcherId = "thread-cos";
  let container: HTMLDivElement;
  let root: Root;
  useCockpitTestRoot((view) => ({ container, root } = view), { windowWidth: 1440 });

  afterEach(async () => {
    closeContextMenu();
    await act(async () => setLanguage("en"));
  });

  function seed(
    overrides: Partial<WireOrchestrationV2ThreadShell>,
    launcher?: Partial<WireOrchestrationV2ThreadShell>,
  ) {
    const selectThread = vi.fn();
    const openThreadBeside = vi.fn();
    useCockpitStore.setState({
      connectionState: "connected",
      activeThreadId: threadId,
      shell: {
        ...createInitialShellState(),
        projectsById: { "proj-1": makeProject() },
        threadsById: {
          [threadId]: makeHeaderThread(threadId, overrides),
          ...(launcher
            ? { [launcherId]: makeHeaderThread(launcherId, { title: "Pharos CoS", ...launcher }) }
            : {}),
        },
      },
      selectThread,
      openThreadBeside,
    });
    return { selectThread, openThreadBeside };
  }
  const badge = () => container.querySelector<HTMLElement>("[data-cos-badge]");
  const chip = () => container.querySelector<HTMLElement>("[data-origin-chip]");

  it("tags project and global Chief of Staff threads and leaves other threads untagged", () => {
    seed({ chiefOfStaffScope: "project" });
    act(() => root.render(<StreamHeader />));
    expect(badge()?.textContent).toBe("CoS");
    expect(badge()?.title).toBe("Project Chief of Staff");
    expect(badge()?.dataset.tone).toBe("brand");
    expect(badge()?.classList.contains("hud-tag")).toBe(true);
    expect(chip()).toBeNull();

    act(() => void seed({ chiefOfStaffScope: "global" }));
    expect(badge()?.textContent).toBe("Global CoS");
    expect(badge()?.title).toBe("Global Chief of Staff");

    act(() => void seed({}));
    expect(badge()).toBeNull();
    expect(chip()).toBeNull();
  });

  it("opens the launcher on click, beside on Shift+click, and follows its title", () => {
    const { selectThread, openThreadBeside } = seed({ launchedByThreadId: launcherId }, {});
    act(() => root.render(<StreamHeader />));
    const button = chip()!.querySelector("button")!;
    expect(button.textContent).toBe("From Pharos CoS");
    expect(button.title).toBe(
      "Click to open Pharos CoS, Shift+click to open it beside this thread",
    );

    act(() => button.click());
    expect(selectThread.mock.calls).toEqual([[launcherId]]);
    expect(openThreadBeside).not.toHaveBeenCalled();

    act(
      () => void button.dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey: true })),
    );
    expect(openThreadBeside.mock.calls).toEqual([[launcherId]]);
    expect(selectThread).toHaveBeenCalledTimes(1);

    act(() => void seed({ launchedByThreadId: launcherId }, { title: "Renamed CoS" }));
    expect(chip()?.textContent).toBe("From Renamed CoS");
  });

  it("still opens a launcher this client has not loaded", () => {
    const { selectThread, openThreadBeside } = seed({ launchedByThreadId: launcherId });
    act(() => root.render(<StreamHeader />));
    const button = chip()!.querySelector("button")!;
    expect(button.textContent).toBe("From Chief of Staff");

    act(() => button.click());
    expect(selectThread.mock.calls).toEqual([[launcherId]]);
    act(
      () => void button.dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey: true })),
    );
    expect(openThreadBeside.mock.calls).toEqual([[launcherId]]);
  });

  it("keeps an inert muted chip when the launcher was deleted", () => {
    seed({ launchedByThreadId: launcherId }, { deletedAt: T0 });
    act(() => root.render(<StreamHeader />));
    expect(chip()?.textContent).toBe("From Chief of Staff");
    expect(chip()?.querySelector("button")).toBeNull();
    expect(chip()?.querySelector<HTMLElement>(".hud-tag")?.dataset.tone).toBe("muted");
  });

  it("reads both fields from the live projection and shows them in split and fused headers", async () => {
    seed({}, {});
    const projection = makeHeaderProjection(threadId);
    useCockpitStore.setState({
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId,
        projection: {
          ...projection,
          thread: {
            ...projection.thread,
            chiefOfStaffScope: "project",
            launchedByThreadId: launcherId,
          },
        },
      },
    });
    const slot = document.createElement("div");
    container.after(slot);
    try {
      await act(async () => root.render(<StreamHeader threadId={threadId} paneSlot={2} />));
      const title = container.querySelector("header.night-identity .night-title");
      expect(title?.querySelector("[data-cos-badge]")?.textContent).toBe("CoS");
      expect(title?.querySelector("[data-origin-chip]")?.textContent).toBe("From Pharos CoS");

      await act(async () => root.render(<StreamHeader topbarSlot={slot} />));
      expect(slot.querySelector("[data-cos-badge]")).not.toBeNull();
      expect(slot.querySelector("[data-origin-chip] button")).not.toBeNull();
    } finally {
      slot.remove();
    }
  });

  it("folds the chip into the overflow menu in narrow slots", () => {
    const { selectThread } = seed(
      { launchedByThreadId: launcherId, chiefOfStaffScope: "project" },
      {},
    );
    act(() =>
      root.render(
        <>
          <StreamHeader />
          <ContextMenuHost />
        </>,
      ),
    );
    const css = NodeFS.readFileSync(
      NodePath.resolve(import.meta.dirname, "../styles/hud-header.css"),
      "utf8",
    );
    // jsdom has no container queries, so apply the narrow slot's rules directly.
    const narrowSlot = document.createElement("style");
    narrowSlot.textContent = containerBlock(css, "(width < 560px)");
    const openOverflow = () =>
      act(() =>
        container.querySelector<HTMLButtonElement>('button[aria-label="Thread actions"]')!.click(),
      );
    const launcherItem = () =>
      Array.from(container.querySelectorAll<HTMLButtonElement>('[role^="menuitem"]')).find(
        (item) => item.textContent === "Open thread Pharos CoS",
      );
    openOverflow();
    expect(launcherItem()).toBeUndefined();
    act(() => closeContextMenu());

    document.head.append(narrowSlot);
    try {
      expect(getComputedStyle(chip()!).display).toBe("none");
      openOverflow();
      act(() => launcherItem()!.click());
      expect(selectThread).toHaveBeenCalledWith(launcherId);
    } finally {
      narrowSlot.remove();
    }
  });

  function seedMissions(
    missions: ReadonlyArray<Partial<WireOrchestrationV2ThreadShell>>,
    chief: Partial<WireOrchestrationV2ThreadShell> = { chiefOfStaffScope: "project" },
  ) {
    seed(chief);
    useCockpitStore.setState((state) => ({
      shell: {
        ...state.shell,
        threadsById: {
          ...state.shell.threadsById,
          ...Object.fromEntries(
            missions.map((mission, index) => [
              `mission-${index}`,
              makeHeaderThread(`mission-${index}`, { launchedByThreadId: threadId, ...mission }),
            ]),
          ),
        },
      },
    }));
  }
  const pill = () => container.querySelector<HTMLButtonElement>("[data-cos-missions-pill]");
  const blockedMission: Partial<WireOrchestrationV2ThreadShell> = {
    status: "running",
    pendingRuntimeRequest: { id: "request-1", kind: "command", createdAt: T0 },
  };

  it("counts a Chief of Staff's launched missions once each and tones the pill by urgency", () => {
    const failed: Partial<WireOrchestrationV2ThreadShell> = { status: "failed" };
    seedMissions([
      { status: "running" },
      { activeSubagentCount: 2 },
      blockedMission,
      failed,
      { status: "failed", settledOverride: "settled" },
      {},
      { ...blockedMission, deletedAt: T0 },
      { ...blockedMission, archivedAt: T0 },
      { ...blockedMission, launchedByThreadId: "another-chief" },
    ]);
    act(() => root.render(<StreamHeader />));
    expect(pill()?.textContent).toBe("2 LIVE · 1 BLOCKED · 1 FAILED");
    expect(pill()?.getAttribute("aria-label")).toBe("Missions: 2 LIVE · 1 BLOCKED · 1 FAILED");
    expect(pill()?.dataset.tone).toBe("warn");
    expect(badge()?.nextElementSibling).toBe(pill());

    act(() => seedMissions([{ status: "running" }, failed]));
    expect(pill()?.textContent).toBe("1 LIVE · 1 FAILED");
    expect(pill()?.dataset.tone).toBe("fail");

    act(() => seedMissions([{ status: "preparing" }]));
    expect(pill()?.textContent).toBe("1 LIVE");
    expect(pill()?.dataset.tone).toBe("cyan");

    act(() => seedMissions([{}, { settledOverride: "settled" }]));
    expect(pill()?.textContent).toBe("2 missions");
    expect(pill()?.dataset.tone).toBe("muted");

    act(() => seedMissions([{}]));
    expect(pill()?.textContent).toBe("1 mission");

    act(() => seedMissions([]));
    expect(pill()).toBeNull();
    // A thread without the role keeps no pill for threads it once launched.
    act(() => seedMissions([blockedMission], {}));
    expect(pill()).toBeNull();
  });

  it("counts watched threads with the launched ones, whoever launched them", () => {
    const watching = (...targets: ReadonlyArray<string>) => ({
      chiefOfStaffScope: "global" as const,
      activeThreadWatches: targets.map((targetThreadId) => ({
        watchId: `watch-${targetThreadId}`,
        targetThreadId,
      })),
    });
    const projectChief: Partial<WireOrchestrationV2ThreadShell> = {
      launchedByThreadId: "operator",
      chiefOfStaffScope: "project",
    };
    seedMissions([{ ...projectChief, status: "running" }], watching("mission-0"));
    act(() => root.render(<StreamHeader />));
    expect(pill()?.textContent).toBe("1 LIVE");

    // The launched and watched mission counts once.
    act(() =>
      seedMissions(
        [{ ...projectChief, status: "running" }, { status: "running" }],
        watching("mission-0", "mission-1"),
      ),
    );
    expect(pill()?.textContent).toBe("2 LIVE");

    act(() => seedMissions([projectChief, {}], watching("mission-0")));
    expect(pill()?.textContent).toBe("1 WATCHING");
    expect(pill()?.dataset.tone).toBe("brand");
    expect(pill()?.title).toBe("Show the missions this Chief of Staff launched or watches");

    act(() => seedMissions([projectChief, { status: "failed" }], watching("mission-0")));
    expect(pill()?.getAttribute("aria-label")).toBe("Missions: 1 FAILED · 1 WATCHING");
    expect(pill()?.dataset.tone).toBe("fail");

    act(() => seedMissions([projectChief], { chiefOfStaffScope: "global" }));
    expect(pill()).toBeNull();
  });

  it("counts a mission as blocked when only its subagent waits for the operator", () => {
    seedMissions([{ status: "running" }]);
    const subagent = makeHeaderThread("subagent", {
      ...blockedMission,
      lineage: {
        parentThreadId: "mission-0",
        relationshipToParent: "subagent",
        rootThreadId: "mission-0",
      },
    });
    useCockpitStore.setState((state) => ({
      shell: { ...state.shell, threadsById: { ...state.shell.threadsById, subagent } },
    }));
    act(() => root.render(<StreamHeader />));
    expect(pill()?.textContent).toBe("1 BLOCKED");
  });

  it("toggles its own state standalone and defers to an owner that tracks it", () => {
    seedMissions([{ status: "running" }]);
    act(() => root.render(<StreamHeader />));
    expect(pill()?.getAttribute("aria-expanded")).toBe("false");
    act(() => pill()!.click());
    expect(pill()?.getAttribute("aria-expanded")).toBe("true");
    // No strip renders under a standalone header, so there is no panel to name.
    expect(pill()?.hasAttribute("aria-controls")).toBe(false);

    const onToggleMissions = vi.fn();
    act(() =>
      root.render(<StreamHeader missionsExpanded={false} onToggleMissions={onToggleMissions} />),
    );
    expect(pill()?.getAttribute("aria-expanded")).toBe("false");
    expect(pill()?.hasAttribute("aria-controls")).toBe(false);
    act(() => pill()!.click());
    expect(onToggleMissions).toHaveBeenCalledOnce();
    expect(pill()?.getAttribute("aria-expanded")).toBe("false");
    act(() => root.render(<StreamHeader missionsExpanded onToggleMissions={onToggleMissions} />));
    expect(pill()?.getAttribute("aria-controls")).toBe(`cos-missions-${threadId}`);
  });

  it("keeps the badge and the most urgent count in the narrowest slots", () => {
    seedMissions([{ status: "running" }, blockedMission]);
    act(() => root.render(<StreamHeader />));
    const css = NodeFS.readFileSync(
      NodePath.resolve(import.meta.dirname, "../styles/hud-header.css"),
      "utf8",
    );
    const panes = NodeFS.readFileSync(
      NodePath.resolve(import.meta.dirname, "../styles/night-panes.css"),
      "utf8",
    );
    // jsdom has no container queries, so apply every narrow slot's rules directly.
    const narrowSlot = document.createElement("style");
    narrowSlot.textContent = [
      ...["760px", "560px", "520px", "480px", "360px"].map((width) =>
        containerBlock(css, `(width < ${width})`),
      ),
      containerBlock(panes, "(width < 520px)"),
    ].join("\n");
    document.head.append(narrowSlot);
    container.dataset.split = "";
    try {
      const shown = (element: Element) => getComputedStyle(element).display !== "none";
      expect(shown(container.querySelector('[data-header-project-detail="favicon"]')!)).toBe(false);
      expect(shown(badge()!)).toBe(true);
      expect(shown(pill()!)).toBe(true);
      const segments = Array.from(pill()!.querySelectorAll<HTMLElement>(".hud-cos-segment"));
      expect(segments.map((segment) => [segment.dataset.short, shown(segment)])).toEqual([
        ["1", false],
        ["1", true],
      ]);
      expect(segments[1]!.dataset.segmentTone).toBe("warn");
      expect(badge()!.dataset.short).toBe("CoS");
      act(() => seedMissions([blockedMission], { chiefOfStaffScope: "global" }));
      expect(badge()!.dataset.short).toBe("G CoS");
    } finally {
      delete container.dataset.split;
      narrowSlot.remove();
    }
  });

  it("translates the badge and chip but not the launcher title", async () => {
    seed({ launchedByThreadId: launcherId, chiefOfStaffScope: "global" }, {});
    act(() => root.render(<StreamHeader />));
    await act(async () => setLanguage("sr-Cyrl"));
    expect(badge()?.textContent).toBe("Глобални ШК");
    expect(badge()?.dataset.short).toBe("Г ШК");
    expect(chip()?.textContent).toBe("Од: Pharos CoS");
  });
});

describe("StreamHeader fused instrument header and context instrument", () => {
  let container: HTMLDivElement;
  let root: Root;
  useCockpitTestRoot((view) => ({ container, root } = view), { windowWidth: 1440 });

  afterEach(() => {
    vi.useRealTimers();
  });

  function seedHeader(
    threadId: string,
    contextUsage: NonNullable<
      WireOrchestrationV2ThreadProjection["providerThreads"][number]["contextUsage"]
    >,
  ): void {
    const base = makeHeaderProjection(threadId);
    useCockpitStore.setState({
      connectionState: "connected",
      activeThreadId: threadId,
      shell: {
        ...createInitialShellState(),
        projectsById: { "proj-1": makeProject() },
        threadsById: { [threadId]: makeHeaderThread(threadId) },
      },
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId,
        projection: makeHeaderProjection(threadId, {
          providerThreads: [{ ...base.providerThreads[0]!, contextUsage }],
        }),
      },
    });
  }

  function instrumentMeter(variant: "full" | "micro"): SVGElement | null {
    return container.querySelector<SVGElement>(
      `button[aria-label^="Context window"] [data-context-instrument="${variant}"] svg[role="meter"]`,
    );
  }

  it("portals the controls into the topbar slot when fused and waits while the slot is unmounted", () => {
    const threadId = "thread-fused-1";
    seedHeader(threadId, { usedTokens: 35_000, maxTokens: 475_000 });
    const slot = document.createElement("div");
    document.body.append(slot);
    try {
      act(() => {
        root.render(<StreamHeader topbarSlot={slot} />);
      });
      // No standalone 40px header remains; the controls live in the topbar's 44px slot.
      expect(container.querySelector("header")).toBeNull();
      expect(container.childElementCount).toBe(0);
      const fused = slot.querySelector<HTMLElement>('[data-fused-stream-header="true"]');
      expect(fused?.getAttribute("role")).toBe("group");
      expect(fused?.getAttribute("aria-label")).toBe("Mission controls");
      expect(fused?.className).toContain("@container/header");
      expect(fused?.textContent).toContain("Implement single-row stream header");
      expect(fused?.querySelector('button[aria-label^="Context window"]')).not.toBeNull();
      // Action triggers keep their accessible names under the HUD bracket styling.
      const actionsBtn = fused?.querySelector<HTMLButtonElement>(
        'button[aria-label="Thread actions"]',
      );
      expect(actionsBtn?.className).toContain("hud-hdr-bracket");

      act(() => {
        root.render(<StreamHeader topbarSlot={null} />);
      });
      expect(slot.childElementCount).toBe(0);
      expect(container.childElementCount).toBe(0);

      act(() => {
        root.render(<StreamHeader />);
      });
      expect(container.querySelector("header")?.className).toContain("@container/header");
      expect(slot.childElementCount).toBe(0);
    } finally {
      slot.remove();
    }
  });

  it("keeps a 390px header with a live wave, pending attention, and force stop inside its slot by folding secondary actions into the overflow menu", () => {
    const threadId = "thread-narrow-1";
    const setCompareOpen = vi.fn();
    seedHeader(threadId, { usedTokens: 160_000, maxTokens: 200_000 });
    useCockpitStore.setState((state) => ({
      shell: {
        ...state.shell,
        threadsById: {
          [threadId]: makeHeaderThread(threadId, {
            latestRunStopRequested: true,
            pendingRuntimeRequest: { id: "req-narrow", kind: "command", createdAt: T0 },
          }),
        },
      },
      activeThread: {
        ...state.activeThread,
        projection: { ...state.activeThread.projection!, runs: [makeActiveRun(threadId)] },
      },
      subagentTelemetryByKey: {
        "child-1": makeTelemetry("child-1", "sub-1", threadId),
        "child-2": makeTelemetry("child-2", "sub-2", threadId),
      },
      setCompareOpen,
    }));
    act(() => {
      root.render(
        <>
          <StreamHeader fleetVisible={true} showNavToggle={true} onOpenNav={vi.fn()} />
          <ContextMenuHost />
        </>,
      );
    });

    const header = container.querySelector("header")!;
    const button = (label: string) =>
      header.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
    const titleButton = header.querySelector('button[aria-label^="Thread title:"]')!;
    expect(titleButton.parentElement?.className).toContain("hud-hdr-title");
    expect(header.innerHTML).not.toContain("min-w-[140px]");
    expect(header.querySelector('[data-header-project-detail="title"]')).toBeNull();
    expect(header.querySelector('[data-header-project-detail="favicon"]')?.className).toContain(
      "hud-hdr-tight",
    );
    expect(button("Toggle Council Compare (Ctrl+3)").className).toContain("hud-hdr-fold");
    expect(header.querySelector("[data-narrative-focus-toggle]")).toBeNull();
    expect(button("Toggle Fleet Rail (Ctrl+D)").className).toContain("hud-hdr-tight");
    const forceStop = button("Force stop thread");
    expect(forceStop.querySelector(".hud-hdr-stop-label")?.textContent).toBe("Force stop");

    // The rename form shrinks with the slot too.
    act(() => button("Rename thread").click());
    expect(header.querySelector("form")?.className).toContain("hud-hdr-title");
    act(() => {
      header
        .querySelector("input")!
        .dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });

    const css = NodeFS.readFileSync(
      NodePath.resolve(import.meta.dirname, "../styles/hud-header.css"),
      "utf8",
    );
    const narrowRules = [
      containerBlock(css, "(width < 480px)"),
      containerBlock(css, "(width < 360px)"),
    ].join("\n");

    // jsdom has no container queries, so apply the sub-360px slot rules a 390px viewport reaches.
    const narrowSlot = document.createElement("style");
    narrowSlot.textContent = narrowRules;
    document.head.append(narrowSlot);
    try {
      const shown = (element: Element) => getComputedStyle(element).display !== "none";
      expect(shown(button("Toggle Council Compare (Ctrl+3)"))).toBe(false);
      expect(shown(button("Toggle Fleet Rail (Ctrl+D)"))).toBe(false);
      expect(shown(forceStop)).toBe(true);
      expect(shown(forceStop.querySelector(".hud-hdr-stop-label")!)).toBe(false);
      expect(shown(button("Thread actions"))).toBe(true);

      act(() => button("Thread actions").click());
      expect(button("Thread actions").getAttribute("aria-expanded")).toBe("true");
      const labels = Array.from(
        container.querySelectorAll('[data-context-menu="primary"] [role^="menuitem"] > span'),
      )
        .filter((span) => span.className.includes("truncate"))
        .map((span) => span.textContent);
      expect(labels.slice(0, 2)).toEqual(["Hide Fleet", "Council Compare"]);
      expect(labels).toContain("Rename thread");
      expect(labels).toContain("Force stop");

      const compareItem = Array.from(
        container.querySelectorAll<HTMLButtonElement>('[role^="menuitem"]'),
      ).find((item) => item.textContent?.startsWith("Council Compare"));
      act(() => compareItem!.click());
      expect(setCompareOpen).toHaveBeenCalledWith(true);
    } finally {
      narrowSlot.remove();
    }

    // Wide slots keep the plain thread menu.
    act(() => button("Thread actions").click());
    const wideLabels = Array.from(
      container.querySelectorAll('[data-context-menu="primary"] [role^="menuitem"]'),
    ).map((item) => item.textContent);
    expect(wideLabels).not.toContain("Council Compare");
    expect(wideLabels[0]).toBe("Settle");
    closeContextMenu();
  });

  it("always shows the segmented LED gauge with honest tones, cached cells, and a hollow track for unknown windows", () => {
    const threadId = "thread-led-1";
    seedHeader(threadId, {
      usedTokens: 35_000,
      maxTokens: 475_000,
      inputTokens: 30_000,
      outputTokens: 5_000,
      cachedInputTokens: 12_000,
    });
    act(() => {
      root.render(<StreamHeader />);
    });

    // Healthy context still renders both gauges: 24 cells at 96x12, and a micro meter below 760px.
    const full = instrumentMeter("full");
    expect(full?.getAttribute("width")).toBe("96");
    expect(full?.getAttribute("height")).toBe("12");
    expect(full?.querySelectorAll("rect[data-cell]")).toHaveLength(24);
    expect(full?.getAttribute("data-tone")).toBe("default");
    expect(full?.getAttribute("aria-valuenow")).toBe("7");
    expect(full?.querySelectorAll('rect[data-cell="cached"]')).toHaveLength(1);
    expect(full?.querySelector("[data-threshold]")).toBeNull();
    const micro = instrumentMeter("micro");
    expect(micro?.querySelectorAll("rect[data-cell]")).toHaveLength(10);
    expect(micro?.parentElement?.className).toContain("@[760px]/header:hidden");
    expect(micro?.parentElement?.className).not.toMatch(/(^| )hidden/);
    expect(container.querySelector('[data-context-instrument="micro"]')?.textContent?.trim()).toBe(
      "7%",
    );

    // At or above the auto-compact threshold warns even below 80%.
    seedHeader(threadId, {
      usedTokens: 300_000,
      maxTokens: 475_000,
      autoCompactThreshold: 285_000,
    });
    act(() => {
      root.render(<StreamHeader />);
    });
    expect(instrumentMeter("full")?.getAttribute("data-tone")).toBe("warn");
    expect(
      instrumentMeter("full")?.querySelector("[data-threshold]")?.getAttribute("data-threshold"),
    ).toBe("60");
    expect(
      container
        .querySelector('button[aria-label^="Context window"]')
        ?.getAttribute("data-context-instrument-tone"),
    ).toBe("warn");

    // 80% warns, 92% goes critical.
    seedHeader(threadId, { usedTokens: 160_000, maxTokens: 200_000 });
    act(() => {
      root.render(<StreamHeader />);
    });
    expect(instrumentMeter("full")?.getAttribute("data-tone")).toBe("warn");
    seedHeader(threadId, { usedTokens: 184_000, maxTokens: 200_000 });
    act(() => {
      root.render(<StreamHeader />);
    });
    expect(instrumentMeter("micro")?.getAttribute("data-tone")).toBe("critical");

    // Unknown max: no fabricated fill, the raw count stands in.
    seedHeader(threadId, { usedTokens: 42_000 });
    act(() => {
      root.render(<StreamHeader />);
    });
    expect(instrumentMeter("full")).toBeNull();
    const hollow = container.querySelector<SVGElement>(
      'button[aria-label^="Context window"] [data-context-instrument="full"] svg[role="img"]',
    );
    expect(hollow?.getAttribute("aria-label")).toMatch(/: No data$/u);
    expect(hollow?.hasAttribute("aria-valuenow")).toBe(false);
    expect(hollow?.querySelectorAll('rect[data-cell="lit"]')).toHaveLength(0);
    expect(hollow?.querySelectorAll('rect[data-cell="unlit"]')).toHaveLength(24);
    expect(container.querySelector('[data-context-instrument="micro"]')?.textContent?.trim()).toBe(
      "42.0k",
    );
  });

  it("carries pane slot number, cuts, and branch drift warning across split and Focus fused headers", async () => {
    const threadId = "thread-dest-header";
    seedHeader(threadId, { usedTokens: 12_000, maxTokens: 200_000 });
    useCockpitStore.setState((state) => ({
      connectionState: "connected",
      listVcsRefs: vi.fn().mockResolvedValue({
        isRepo: true,
        refs: [{ name: "hotfix/drift", current: true }],
      }),
      shell: {
        ...state.shell,
        threadsById: {
          ...state.shell.threadsById,
          [threadId]: {
            ...state.shell.threadsById[threadId]!,
            title: "Release check",
            branch: "main",
          },
        },
      },
      activeThread: {
        ...state.activeThread,
        projection: {
          ...state.activeThread.projection!,
          thread: {
            ...state.activeThread.projection!.thread,
            title: "Release check",
            branch: "main",
          },
        },
      },
    }));

    // Split single-row unified header: slot 02, 2 strong cuts, drift warning, and stream controls inside one .night-identity <header>.
    useCockpitStore.setState((state) => ({
      shell: {
        ...state.shell,
        threadsById: {
          ...state.shell.threadsById,
          [threadId]: {
            ...state.shell.threadsById[threadId]!,
            latestRunStopRequested: true,
          },
        },
      },
      activeThread: {
        ...state.activeThread,
        projection: {
          ...state.activeThread.projection!,
          runs: [makeActiveRun(threadId, "run-split-1")],
        },
      },
      subagentTelemetryByKey: {
        "child-split-1": makeTelemetry("child-split-1", "sub-split-1", threadId),
      },
    }));
    await act(async () => {
      root.render(<StreamHeader threadId={threadId} paneSlot={2} paneWorking={true} />);
      await Promise.resolve();
    });
    expect(container.querySelectorAll("header")).toHaveLength(1);
    const identity = container.querySelector<HTMLElement>("header.night-identity")!;
    expect(identity).not.toBeNull();
    expect(identity.dataset.paneNumber).toBe("2");
    expect(identity.querySelector(".night-slot b")?.textContent).toBe("02");
    expect(
      Array.from(identity.querySelectorAll<HTMLElement>("[data-pane-cuts] > span"), (cut) =>
        cut.hasAttribute("data-lit"),
      ),
    ).toEqual([true, true, false]);
    expect(identity.querySelector('[data-header-project-detail="favicon"]')).not.toBeNull();
    expect(identity.querySelector(".night-project")).toBeNull();
    expect(identity.querySelector("[data-thread-checkout]")).toBeNull();
    expect(identity.querySelector("[data-narrative-focus-toggle]")).toBeNull();
    expect(identity.querySelector(".hud-hdr-title")?.textContent).toContain("Release check");
    expect(identity.querySelector('button[aria-label^="Context window"]')).not.toBeNull();
    expect(
      identity.querySelector('button[aria-label="Toggle Fleet Rail (Ctrl+D)"]'),
    ).not.toBeNull();
    expect(identity.querySelector('button[aria-label="Force stop thread"]')).not.toBeNull();
    expect(identity.querySelector('button[aria-label="Thread actions"]')).not.toBeNull();
    expect(identity.querySelector('button[aria-label="Close pane 2"]')).not.toBeNull();

    // Inline rename works directly inside the unified split PaneHeading row.
    act(() => {
      identity.querySelector<HTMLButtonElement>('button[aria-label="Rename thread"]')!.click();
    });
    const splitTitleInput = identity.querySelector<HTMLInputElement>(
      'input[aria-label="Thread title"]',
    );
    expect(splitTitleInput).not.toBeNull();
    act(() => {
      splitTitleInput!.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
      );
    });
    expect(identity.querySelector('input[aria-label="Thread title"]')).toBeNull();

    // Focus fused header: soft slot 02 + 2 cuts, favicon without project name text or branch chip.
    const slot = document.createElement("div");
    container.appendChild(slot);
    await act(async () => {
      root.render(<StreamHeader threadId={threadId} focusPaneSlot={2} topbarSlot={slot} />);
      await Promise.resolve();
    });
    const fused = slot.querySelector<HTMLElement>('[data-fused-stream-header="true"]')!;
    expect(fused.dataset.paneNumber).toBe("2");
    const focusBadge = fused.querySelector<HTMLElement>('[data-focus-pane-slot="2"]')!;
    expect(focusBadge.querySelector("b")?.textContent).toBe("02");
    expect(
      Array.from(focusBadge.querySelectorAll<HTMLElement>("[data-pane-cuts] > span"), (cut) =>
        cut.hasAttribute("data-lit"),
      ),
    ).toEqual([true, true, false]);
    expect(fused.querySelector('[data-header-project-detail="title"]')).toBeNull();
    expect(fused.querySelector("[data-thread-checkout]")).toBeNull();
    expect(fused.querySelector("[data-narrative-focus-toggle]")).toBeNull();
  });

  it("omits failure status and away failure or update counts from split PaneHeading headers", async () => {
    const project = makeProject({
      id: "proj-hdr",
      title: "Hobotnica",
      workspaceRoot: "/workspace/hobotnica",
    });
    const threadId = "thread-hdr-clean";
    const baseRow = {
      position: 0,
      sourceThreadId: threadId,
      sourceItemId: "item-base",
      visibility: "local" as const,
      item: {
        id: "item-base",
        type: "assistant_message" as const,
        ordinal: 1,
        status: "completed" as const,
        streaming: false,
        text: "Ready",
        createdAt: "2026-11-27T10:00:00.000Z",
        updatedAt: "2026-11-27T10:00:00.000Z",
      },
    } as unknown as WireOrchestrationV2ProjectedTurnItem;
    const failedCmdRow = {
      position: 1,
      sourceThreadId: threadId,
      sourceItemId: "item-fail",
      visibility: "local" as const,
      item: {
        id: "item-fail",
        type: "command_execution" as const,
        ordinal: 2,
        status: "failed" as const,
        command: "false",
        exitCode: 1,
        outputIndicatesFailure: true,
        createdAt: "2026-11-27T10:01:00.000Z",
        updatedAt: "2026-11-27T10:01:00.000Z",
      },
    } as unknown as WireOrchestrationV2ProjectedTurnItem;
    const replyRow = {
      position: 1,
      sourceThreadId: threadId,
      sourceItemId: "item-reply",
      visibility: "local" as const,
      item: {
        id: "item-reply",
        type: "assistant_message" as const,
        ordinal: 2,
        status: "completed" as const,
        streaming: false,
        text: "Finished the change",
        createdAt: "2026-11-27T10:01:00.000Z",
        updatedAt: "2026-11-27T10:01:00.000Z",
      },
    } as unknown as WireOrchestrationV2ProjectedTurnItem;
    const updateRow = {
      position: 1,
      sourceThreadId: threadId,
      sourceItemId: "item-update",
      visibility: "local" as const,
      item: {
        id: "item-update",
        type: "command_execution" as const,
        ordinal: 2,
        status: "completed" as const,
        command: "ls",
        exitCode: 0,
        createdAt: "2026-11-27T10:01:00.000Z",
        updatedAt: "2026-11-27T10:01:00.000Z",
      },
    } as unknown as WireOrchestrationV2ProjectedTurnItem;

    const seedHeader = (
      status: WireOrchestrationV2ThreadShell["status"],
      rows: ReadonlyArray<WireOrchestrationV2ProjectedTurnItem>,
      activeThreadId: string = threadId,
    ) => {
      const shellThread = makeThreadShell(threadId, {
        projectId: project.id,
        title: "Test Opti",
        status,
      });
      const projection = makeProjection(threadId, {
        visibleTurnItems: rows,
      });
      useCockpitStore.setState({
        shell: {
          ...createInitialShellState(),
          synchronized: true,
          projectsById: { [project.id]: project },
          threadsById: { [threadId]: shellThread },
        },
        activeThreadId,
        rootThreadsById: {
          [threadId]: {
            ...createInitialActiveThreadState(),
            threadId,
            synchronized: true,
            projection,
          },
        },
        readingByThreadId: {
          [threadId]: {
            away: checkpoint([baseRow], Date.parse("2026-11-27T10:00:00.000Z")),
          },
        },
      });
    };

    // Away failure counts never appear in the split thread header, and Idle/Working stay pill-free.
    await act(async () => {
      seedHeader("idle", [baseRow, failedCmdRow]);
      root.render(<StreamHeader threadId={threadId} paneSlot={2} paneWorking={false} />);
      await Promise.resolve();
    });
    const identityEl = () => container.querySelector<HTMLElement>("header.night-identity")!;
    expect(identityEl().querySelector(".night-state")).toBeNull();
    expect(identityEl().querySelector(".night-slot-dot")).toBeNull();
    expect(identityEl().querySelector("[data-thread-changes]")).toBeNull();

    // Inactive split pane headers omit away reply and update summary pills.
    await act(async () => {
      seedHeader("running", [baseRow, failedCmdRow, replyRow], "thread-other");
      root.render(<StreamHeader threadId={threadId} paneSlot={1} paneWorking={true} />);
      await Promise.resolve();
    });
    expect(identityEl().querySelector("[data-pane-change-badge]")).toBeNull();
    expect(identityEl().querySelector("[data-thread-changes]")).toBeNull();
    expect(identityEl().querySelector(".night-state")).toBeNull();
    expect(identityEl().textContent).not.toMatch(/Since |new repl|update|failure/i);

    // Active runs show a compact live signal dot inside the slot badge rather than a redundant pill.
    await act(async () => {
      seedHeader("running", [baseRow, updateRow]);
      root.render(<StreamHeader threadId={threadId} paneSlot={2} paneWorking={true} />);
      await Promise.resolve();
    });
    expect(identityEl().querySelector(".night-state")).toBeNull();
    expect(identityEl().querySelector(".night-slot-dot")).not.toBeNull();
    expect(identityEl().dataset.working).toBe("true");
    expect(identityEl().querySelector("[data-thread-changes]")).toBeNull();

    // Thread failed status does not display "Failed" in the split thread header.
    await act(async () => {
      seedHeader("failed", [baseRow]);
      root.render(<StreamHeader threadId={threadId} paneSlot={2} paneWorking={false} />);
      await Promise.resolve();
    });
    expect(identityEl().querySelector(".night-state")).toBeNull();
    expect(identityEl().querySelector("[data-thread-changes]")).toBeNull();
  });
});

describe("ContextBreakdownPopover diagnostics", () => {
  let container: HTMLDivElement;
  let root: Root;
  useCockpitTestRoot((view) => ({ container, root } = view), { windowWidth: 1440 });

  afterEach(() => {
    vi.useRealTimers();
  });

  const NOW = Date.parse("2026-12-01T09:00:00.000Z");

  function usage(overrides: Partial<ThreadContextWindowUsage> = {}): ThreadContextWindowUsage {
    return {
      usedTokens: 120_000,
      maxTokens: 200_000,
      percent: 60,
      inputTokens: 100_000,
      outputTokens: 20_000,
      cachedInputTokens: 60_000,
      autoCompactThreshold: 160_000,
      cacheWriteTokens: 8_000,
      reasoningTokens: 5_000,
      lastTurnDurationMs: 4_200,
      cost: 0.4321,
      promptCacheExpiresAt: new Date(NOW + 65_000).toISOString(),
      ...overrides,
    };
  }

  it("reads out the 32-cell strip, headroom, compact distance, and last-turn diagnostics", () => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    vi.setSystemTime(NOW);
    act(() => {
      root.render(<ContextBreakdownPopover usage={usage()} onClose={vi.fn()} />);
    });

    const popover = container.querySelector<HTMLElement>(
      '[data-context-breakdown-popover="true"]',
    )!;
    expect(popover.getAttribute("data-tone")).toBe("default");
    const strip = popover.querySelector('[data-context-strip="true"]')!;
    expect(strip.querySelectorAll("rect:not([data-context-threshold-tick])")).toHaveLength(32);
    // 40k uncached input, 60k cached, 20k output out of 200k: 6 + 10 + 3 cells.
    expect(strip.querySelectorAll('[data-context-segment="input"]')).toHaveLength(6);
    expect(strip.querySelectorAll('[data-context-segment="cached"]')).toHaveLength(10);
    expect(strip.querySelectorAll('[data-context-segment="output"]')).toHaveLength(3);
    expect(strip.querySelector('[data-context-threshold-tick="true"]')).not.toBeNull();

    expect(popover.querySelector("[data-context-occupancy]")?.textContent).toBe("60%");
    expect(popover.querySelector("[data-context-headroom]")?.textContent).toBe("80.0k");
    const toCompact = popover.querySelector("[data-context-to-compact]");
    expect(toCompact?.textContent).toBe("▸ 40.0k to compact");
    expect(toCompact?.getAttribute("data-due")).toBe("false");

    const readout = (key: string) =>
      popover.querySelector(`[data-turn-readout="${key}"]`)?.textContent ?? null;
    expect(readout("cache-read")).toBe("Cache read60%");
    expect(readout("cache-write")).toBe("Cache write8%");
    expect(readout("reasoning")).toBe("Reasoning25%");
    expect(readout("duration")).toContain("4");
    expect(readout("cost")).toBe("Cost$0.432");
    const cache = popover.querySelector("[data-cache-state]");
    expect(cache?.getAttribute("data-cache-state")).toBe("hot");
    expect(cache?.textContent).toBe("CACHE HOT · 01:05");

    // Over the threshold the strip flags a due compaction.
    act(() => {
      root.render(
        <ContextBreakdownPopover
          usage={usage({ usedTokens: 170_000, percent: 85 })}
          onClose={vi.fn()}
        />,
      );
    });
    expect(popover.getAttribute("data-tone")).toBe("warn");
    expect(popover.querySelector("[data-context-to-compact]")?.textContent).toBe("▸ compact due");
    expect(popover.querySelector("[data-context-to-compact]")?.getAttribute("data-due")).toBe(
      "true",
    );
  });

  it("counts the prompt cache down on a shared tick that stops once cold or closed", () => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    vi.setSystemTime(NOW);
    act(() => {
      root.render(<ContextBreakdownPopover usage={usage()} onClose={vi.fn()} />);
    });
    const cache = () => container.querySelector("[data-cache-state]");
    expect(vi.getTimerCount()).toBe(1);
    expect(cache()?.textContent).toBe("CACHE HOT · 01:05");

    act(() => {
      vi.advanceTimersByTime(6_000);
    });
    expect(cache()?.textContent).toBe("CACHE HOT · 00:59");
    expect(cache()?.getAttribute("data-cache-state")).toBe("cooling");

    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    expect(cache()?.textContent).toBe("CACHE COLD");
    expect(cache()?.getAttribute("data-cache-state")).toBe("cold");
    expect(vi.getTimerCount()).toBe(0);

    // A warm cache ticks while open, and closing the popover releases the shared interval.
    act(() => {
      root.render(
        <ContextBreakdownPopover
          usage={usage({ promptCacheExpiresAt: new Date(NOW + 66_000 + 120_000).toISOString() })}
          onClose={vi.fn()}
        />,
      );
    });
    expect(vi.getTimerCount()).toBe(1);
    act(() => {
      root.render(<></>);
    });
    expect(vi.getTimerCount()).toBe(0);

    // No cache expiry reported: no chip, no tick.
    act(() => {
      root.render(
        <ContextBreakdownPopover usage={usage({ promptCacheExpiresAt: null })} onClose={vi.fn()} />,
      );
    });
    expect(cache()).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("surfaces failed StreamHeader and contextMenuBuilders thread commands via lastError", async () => {
    const dispatchCommand = vi.fn().mockRejectedValue(new Error("Write failed"));
    const threadId = "thread-fail-hdr";
    useCockpitStore.setState({
      shell: {
        ...createInitialShellState(),
        synchronized: true,
        projectsById: {
          "proj-1": {
            id: "proj-1",
            title: "Hobotnica",
            workspaceRoot: "/work/hobotnica",
            defaultModelSelection: null,
            scripts: [],
            createdAt: T0,
            updatedAt: T0,
          },
        },
        threadsById: {
          [threadId]: makeThreadShell(threadId, {
            projectId: "proj-1",
            title: "Original Title",
          }),
        },
      },
      activeThreadId: threadId,
      activeThread: {
        ...createInitialActiveThreadState(),
        synchronized: true,
        threadId,
        projection: makeProjection(threadId, {}, { title: "Original Title" }),
      },
      lastError: null,
      dispatchCommand,
    });

    act(() => {
      root.render(
        <>
          <StreamHeader />
          <ContextMenuHost />
        </>,
      );
    });

    // Header settle button failure surfaces in lastError.
    const settleBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Settle thread"]',
    )!;
    await act(async () => {
      settleBtn.click();
      await Promise.resolve();
    });
    expect(useCockpitStore.getState().lastError).toBe("Could not settle thread. Write failed");

    // Header inline rename failure surfaces in lastError.
    useCockpitStore.setState({ lastError: null });
    act(() => {
      container.querySelector<HTMLButtonElement>('button[aria-label="Rename thread"]')!.click();
    });
    const titleInput = container.querySelector<HTMLInputElement>(
      'input[aria-label="Thread title"]',
    )!;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    await act(async () => {
      setter?.call(titleInput, "Updated Title");
      titleInput.dispatchEvent(new Event("input", { bubbles: true }));
      titleInput
        .closest("form")!
        .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await Promise.resolve();
    });
    expect(useCockpitStore.getState().lastError).toBe("Could not rename thread. Write failed");

    // Context menu fork failure surfaces in lastError.
    useCockpitStore.setState({ lastError: null });
    act(() => {
      container.querySelector<HTMLButtonElement>('button[aria-label="Thread actions"]')!.click();
    });
    const forkItem = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[role^="menuitem"]'),
    ).find((item) => item.textContent === "Fork thread")!;
    await act(async () => {
      forkItem.click();
      await Promise.resolve();
    });
    expect(useCockpitStore.getState().lastError).toBe("Could not fork thread. Write failed");
    closeContextMenu();
  });
});
