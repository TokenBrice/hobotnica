import type {
  WireOrchestrationV2ProjectedTurnItem,
  WireProviderStatus,
  WireSubagentTelemetryEntry,
} from "@hobotnica/contracts/cockpitWireTypes";
import { act, createRef } from "react";
import type { Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  refreshClaudeVillePortraitStatus,
  resetClaudeVillePortraitCacheForTest,
} from "../state/claudevillePortraitCache.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import { closeContextMenu, useContextMenuState } from "../state/contextMenu.ts";
import { applyOlderSettledThreadsPage, createInitialShellState } from "../state/shellReducer.ts";
import { CommandPalette } from "./CommandPalette.tsx";
import { ChiefOfStaffMissionsStrip } from "./ChiefOfStaffMissionsStrip.tsx";
import { ContextMenu } from "./ContextMenu.tsx";
import * as cardParts from "./ThreadCardParts.tsx";
import { NavRail } from "./NavRail.tsx";
import { createInitialActiveThreadState } from "../state/threadSync.ts";
import { checkpoint } from "../state/threadReading.ts";
import { NeedsYouTray } from "./NeedsYouTray.tsx";
import { StreamHeader } from "./StreamHeader.tsx";
import {
  makeNamedProject,
  makeNavThread,
  makeProject as fixtureMakeProject,
  makeProjection,
  makeProvider,
  makeTelemetryEntry as fixtureMakeTelemetryEntry,
  makeThreadShell,
  T0 as FIXTURE_T0,
  useCockpitTestRoot,
} from "../testUtils/cockpitFixtures.ts";

function NavRailWithContextMenu({
  collapsed,
  searchInputRef,
  onStartDraft,
  onOpenBeside,
}: {
  readonly collapsed?: boolean;
  readonly searchInputRef: React.RefObject<HTMLInputElement | null>;
  readonly onStartDraft: (projectId?: string | null) => void;
  readonly onOpenBeside?: (threadId: string) => void;
}) {
  const menu = useContextMenuState();
  return (
    <>
      <NavRail
        collapsed={collapsed}
        searchInputRef={searchInputRef}
        onStartDraft={onStartDraft}
        onOpenBeside={onOpenBeside}
      />
      {menu ? <ContextMenu key={menu.id} menu={menu} /> : null}
    </>
  );
}

const T0 = "2026-11-28T00:00:00.000Z";
const T1 = "2026-11-28T00:05:00.000Z";
const T2 = "2026-11-28T00:10:00.000Z";
const T3 = "2026-11-28T00:15:00.000Z";

function makeRailProvider(
  instanceId: string,
  driver: string,
  displayName: string,
  status: WireProviderStatus["status"],
  enabled = true,
): WireProviderStatus {
  return makeProvider({
    instanceId,
    driver,
    displayName,
    enabled,
    status,
    version: "1.0.0",
    checkedAt: T0,
    auth: { status: status === "ready" ? "authenticated" : "unauthenticated" },
    models: [],
  });
}

function makeTelemetryEntry(
  overrides: Partial<Omit<WireSubagentTelemetryEntry, "supersedes">> & {
    readonly key: string;
    readonly subagentId: string;
    readonly owningThreadId: string;
  },
): WireSubagentTelemetryEntry {
  return {
    origin: "app_owned",
    childThreadId: overrides.subagentId,
    parentThreadId: overrides.owningThreadId,
    waveId: "run-1:wave-0",
    role: "worker",
    title: overrides.subagentId,
    providerInstanceId: "codex",
    providerDriver: "codex",
    model: "gpt-5.4",
    cwd: null,
    projectName: null,
    phase: "thinking",
    activeToolName: null,
    currentActivityLabel: "Working",
    latestSnippet: "Inspecting code",
    planProgress: null,
    workingSet: [],
    tokenUsage: null,
    pendingActions: [],
    nativeSessionId: null,
    startedAtMs: Date.parse(T1),
    updatedAtMs: Date.parse(T2),
    completedAtMs: null,
    ...overrides,
  };
}

function makePointerEvent(
  type: string,
  init: {
    readonly clientX: number;
    readonly clientY: number;
    readonly button?: number;
    readonly pointerId?: number;
  },
): Event {
  if (typeof PointerEvent === "function") {
    return new PointerEvent(type, {
      bubbles: true,
      cancelable: true,
      button: init.button ?? 0,
      pointerId: init.pointerId ?? 1,
      pointerType: "mouse",
      clientX: init.clientX,
      clientY: init.clientY,
    });
  }
  const event = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    button: init.button ?? 0,
    clientX: init.clientX,
    clientY: init.clientY,
  });
  Object.defineProperty(event, "pointerId", { value: init.pointerId ?? 1 });
  Object.defineProperty(event, "pointerType", { value: "mouse" });
  return event;
}

function mockActiveCardRects(container: HTMLElement, topStart: number): ReadonlyArray<HTMLElement> {
  const sectionEl = container.querySelector<HTMLElement>('[data-thread-section="active"]')!;
  const cards = Array.from(sectionEl.querySelectorAll<HTMLElement>("[data-thread-card]"));
  cards.forEach((card, index) => {
    const top = topStart + index * 60;
    vi.spyOn(card, "getBoundingClientRect").mockReturnValue({
      x: 0,
      y: top,
      top,
      bottom: top + 60,
      left: 0,
      right: 240,
      width: 240,
      height: 60,
      toJSON: () => ({}),
    });
  });
  return cards;
}

function setNativeInputValue(element: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  setter?.call(element, value);
  element.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("NavRail v1.2 T3 obsidian sidebar & CommandPalette", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeAll(async () => {
    await Promise.all([import("./ProjectSwitcher.tsx"), import("./RemoveProjectConfirm.tsx")]);
  });

  // Register afterEach before useCockpitTestRoot so Vitest's LIFO teardown unmounts first.
  afterEach(() => {
    closeContextMenu();
    resetClaudeVillePortraitCacheForTest();
  });

  useCockpitTestRoot((view) => ({ container, root } = view));

  beforeEach(async () => {
    resetClaudeVillePortraitCacheForTest();
    const offlineFetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify({ available: false }), { status: 200 }));
    await refreshClaudeVillePortraitStatus();
    offlineFetchSpy.mockRestore();
  });

  it("keeps sibling pane shortcuts stable while the active shell streams", async () => {
    const { App } = await import("../App.tsx");
    const column = await import("./StreamColumn.tsx");
    const render = vi.spyOn(column, "StreamColumn").mockImplementation(() => <div />);
    const a = makeThreadShell("a");
    const b = makeThreadShell("b");
    const shell = { ...createInitialShellState(), synchronized: true, threadsById: { a, b } };
    useCockpitStore.setState({
      authStatus: "authenticated",
      connectionState: "connected",
      initialize: vi.fn().mockResolvedValue({ authenticated: true }),
      shell,
      activeThreadId: "a",
      workspace: {
        order: ["a", "b"],
        recent: ["a", "b"],
        count: 2,
        focus: false,
        replacement: null,
      },
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: "a",
        projection: makeProjection("a"),
      },
      rootThreadsById: {
        b: { ...createInitialActiveThreadState(), threadId: "b", projection: makeProjection("b") },
      },
    });
    await act(async () => {
      root.render(<App />);
    });
    await act(async () => {
      await vi.dynamicImportSettled();
    });
    await act(async () => {
      await vi.dynamicImportSettled();
    });
    const siblingShortcut = () =>
      render.mock.calls.findLast(([props]) => props.threadId === "b")?.[0].onForwardedShortcut;
    const before = siblingShortcut();
    expect(before).toBeTypeOf("function");
    act(() => {
      useCockpitStore.setState({
        shell: { ...shell, threadsById: { a: { ...a, itemCount: 1 }, b } },
      });
    });
    expect(siblingShortcut()).toBe(before);
    render.mockRestore();
  });

  it("renders only the streaming row and the two rows switching selection", async () => {
    const a = makeNavThread("a", "p");
    const b = makeNavThread("b", "p");
    const c = makeNavThread("c", "p");
    const shell = { ...createInitialShellState(), threadsById: { a, b, c } };
    const worker = makeTelemetryEntry({ key: "worker", owningThreadId: "c", subagentId: "worker" });
    const provider = makeProvider();
    useCockpitStore.setState({
      shell,
      activeThreadId: "a",
      providers: [provider],
      subagentTelemetryByKey: { worker },
    });
    const body = vi.spyOn(cardParts, "ThreadCardBody");
    const rendered = () => body.mock.calls.map(([props]) => props.thread.id).sort();
    try {
      await act(async () => {
        root.render(
          <NavRail searchInputRef={createRef<HTMLInputElement>()} onStartDraft={vi.fn()} />,
        );
        await vi.dynamicImportSettled();
      });
      expect(rendered()).toEqual(["a", "b", "c"]);
      body.mockClear();
      act(() => {
        useCockpitStore.setState({
          shell: { ...shell, threadsById: { a: { ...a, updatedAt: T2, status: "running" }, b, c } },
          providers: [{ ...provider, checkedAt: T2 }],
          subagentTelemetryByKey: { worker: { ...worker, latestSnippet: "New activity" } },
        });
      });
      expect(rendered()).toEqual(["a"]);
      body.mockClear();
      act(() => {
        useCockpitStore.setState({ activeThreadId: "b", lastVisitedAtByThreadId: { b: T3 } });
      });
      expect(rendered()).toEqual(["a", "b"]);
    } finally {
      body.mockRestore();
    }
  });

  it("renders flat statically ordered active threads without jumping on updatedAt bumps", () => {
    const shell = {
      ...createInitialShellState(),
      synchronized: true,
      projectsById: {
        "proj-alpha": makeNamedProject("proj-alpha", "Alpha Repo"),
        "proj-beta": makeNamedProject("proj-beta", "Beta Repo"),
        "proj-empty": makeNamedProject("proj-empty", "Empty Project"),
        "proj-scratch": makeNamedProject("proj-scratch", "No project"),
      },
      threadsById: {
        "t-act-old": makeNavThread("t-act-old", "proj-alpha", {
          title: "Older Active",
          createdAt: T1,
          updatedAt: "2026-11-28T01:00:00.000Z",
        }),
        "t-act-new": makeNavThread("t-act-new", "proj-beta", {
          title: "Newest Active",
          createdAt: T3,
          updatedAt: T3,
        }),
      },
    };

    useCockpitStore.setState({
      shell,
      activeThreadId: "t-act-new",
      globalNeedsYouCount: 0,
    });

    const searchRef = createRef<HTMLInputElement>();
    act(() => {
      root.render(<NavRail searchInputRef={searchRef} onStartDraft={vi.fn()} />);
    });

    const cards = Array.from(container.querySelectorAll<HTMLElement>("[data-thread-card]"));
    expect(cards.map((card) => card.dataset.threadCard)).toEqual(["t-act-new", "t-act-old"]);
    expect(container.querySelector('[data-thread-section="pinned"]')).toBeNull();
    expect(container.querySelector('button[aria-label="Pin thread"]')).toBeNull();

    expect(container.textContent).not.toContain("Empty Project");
    expect(container.textContent).not.toContain("No project");
    expect(container.querySelector('button[aria-label^="Needs You"]')).toBeNull();

    // Rows paint their opaque fill through --row-bg (nav-rail.css) so hover actions never notch.
    const selectedCard = container.querySelector<HTMLElement>('[data-thread-card="t-act-new"]');
    expect(selectedCard?.classList.contains("nav-thread")).toBe(true);
    expect(selectedCard?.dataset.selected).toBe("true");
    const idleCard = container.querySelector<HTMLElement>('[data-thread-card="t-act-old"]');
    expect(idleCard?.classList.contains("nav-thread")).toBe(true);
    expect(idleCard?.dataset.selected).toBeUndefined();
    const rowActions = idleCard?.querySelector<HTMLElement>('[data-thread-row-actions="true"]');
    expect(rowActions?.classList.contains("nav-row-actions-blade")).toBe(true);
    expect(rowActions?.className).toContain("bottom-1.5 right-1.5");
    // No translucent inner patch div sits behind the action buttons anymore.
    expect(rowActions?.querySelector(":scope > div")).toBeNull();
  });

  it("opens the owning child for a paused grandchild badge while ordinary selection stays on the root", () => {
    useCockpitStore.setState({
      activeThreadId: "origin",
      shell: {
        ...createInitialShellState(),
        threadsById: {
          origin: makeNavThread("origin", "proj-1"),
          parent: makeNavThread("parent", "proj-1"),
          child: makeNavThread("child", "proj-1", {
            lineage: {
              rootThreadId: "parent",
              parentThreadId: "parent",
              relationshipToParent: "subagent",
            },
            pendingOperatorActions: [
              { id: "nested", kind: "paused_task", createdAt: T1, summary: "Paused task" },
            ],
            pendingOperatorActionCount: 1,
          }),
        },
      },
    });
    act(() => root.render(<NavRail searchInputRef={createRef()} onStartDraft={vi.fn()} />));
    const card = container.querySelector('[data-thread-card="parent"]')!;
    const badge = card.querySelector<HTMLButtonElement>("button[data-thread-attention]")!;
    expect(badge?.textContent).toContain("Paused");
    expect(badge.parentElement?.closest("button")).toBeNull();
    act(() => badge.click());
    expect(useCockpitStore.getState().activeThreadId).toBe("child");
    expect(useCockpitStore.getState().focusNeedsYouTarget).toMatchObject({
      pausedSubagentId: "nested",
      sourceAction: { threadId: "child", kind: "paused_task" },
    });
    act(() => useCockpitStore.getState().returnToInterruptedWork());
    expect(useCockpitStore.getState().activeThreadId).toBe("origin");
    act(() => card.querySelector<HTMLButtonElement>(":scope > button")!.click());
    expect(useCockpitStore.getState().activeThreadId).toBe("parent");
    expect(useCockpitStore.getState().attentionReturnPoint).toBeNull();
  });

  it("renders Goal, Working, Approval, Input, Failed statuses with compact elapsed timers and active child counts", () => {
    vi.useFakeTimers();
    const now = Date.parse("2026-11-28T00:15:42.000Z");
    vi.setSystemTime(now);

    const started42sAgo = "2026-11-28T00:15:00.000Z";
    const started3mAgo = "2026-11-28T00:12:42.000Z";

    const shell = {
      ...createInitialShellState(),
      synchronized: true,
      projectsById: {
        "proj-1": makeNamedProject("proj-1", "Hobotnica"),
      },
      threadsById: {
        "t-goal": makeNavThread("t-goal", "proj-1", {
          title: "Goal runner",
          status: "running",
          activityRunStatus: "running",
          activityRunStartedAt: started3mAgo,
          goal: { objective: "Ship v1.2", status: "active" },
          updatedAt: T3,
          providerInstanceId: "codex",
          modelSelection: { instanceId: "codex", model: "gpt-5.4" },
          providerInstanceHistory: ["claudeAgent", "antigravity"],
          activeSubagentCount: 2,
          pullRequests: [
            {
              host: "github.com",
              repository: "acme/hobotnica",
              number: 123,
              url: "https://github.com/acme/hobotnica/pull/123",
              source: "agent",
              linkedAt: T2,
              snapshot: {
                state: "open",
                title: "v1.2 obsidian",
                headBranch: "feat/v1.2",
                baseBranch: "main",
                isDraft: false,
                updatedAt: T2,
                syncedAt: T2,
                checksState: "passing",
              },
              stack: null,
            },
          ],
        }),
        "t-working": makeNavThread("t-working", "proj-1", {
          title: "Working task",
          status: "running",
          activityRunStatus: "running",
          activityRunStartedAt: started42sAgo,
          updatedAt: T2,
          branch: "feat/sidebar",
        }),
        "t-approval": makeNavThread("t-approval", "proj-1", {
          title: "Needs approval",
          pendingRuntimeRequest: { id: "req-1", kind: "command", createdAt: T2 },
          pendingOperatorActionCount: 2,
          updatedAt: T1,
        }),
        "t-input": makeNavThread("t-input", "proj-1", {
          title: "Needs input",
          pendingRuntimeRequest: { id: "req-2", kind: "user_input", createdAt: T1 },
          pendingOperatorActionCount: 1,
          updatedAt: "2026-11-28T00:04:00.000Z",
        }),
        "t-failed": makeNavThread("t-failed", "proj-1", {
          title: "Failed build",
          status: "failed",
          lastErrorClass: "provider_error",
          updatedAt: "2026-11-28T00:03:00.000Z",
        }),
        "t-child-approval": makeNavThread("t-child-approval", "proj-1", {
          title: "Fleet child blocked",
          activeSubagentCount: 1,
          updatedAt: "2026-11-28T00:02:00.000Z",
        }),
        "sub-blocked": makeNavThread("sub-blocked", "proj-1", {
          title: "Subagent",
          lineage: {
            parentThreadId: "t-child-approval",
            relationshipToParent: "subagent",
            rootThreadId: "t-child-approval",
          },
          pendingRuntimeRequest: { id: "req-sub", kind: "command", createdAt: T1 },
          pendingOperatorActionCount: 1,
        }),
      },
    };

    const telemetry: Record<string, WireSubagentTelemetryEntry> = {
      "child-1": makeTelemetryEntry({
        key: "child-1",
        subagentId: "sub-1",
        owningThreadId: "t-goal",
      }),
      "child-2": makeTelemetryEntry({
        key: "child-2",
        subagentId: "sub-2",
        owningThreadId: "t-goal",
      }),
      "child-3": makeTelemetryEntry({
        key: "child-3",
        subagentId: "sub-3",
        owningThreadId: "t-goal",
      }),
    };

    useCockpitStore.setState({
      shell,
      subagentTelemetryByKey: telemetry,
    });

    const searchRef = createRef<HTMLInputElement>();
    act(() => {
      root.render(<NavRail searchInputRef={searchRef} onStartDraft={vi.fn()} />);
    });

    const goalCard = container.querySelector<HTMLElement>('[data-thread-card="t-goal"]')!;
    expect(goalCard.textContent).toContain("Goal");
    expect(goalCard.textContent).toContain("3m");
    expect(goalCard.textContent).toContain("#123");
    const goalChildBadge = goalCard.querySelector<HTMLElement>('[aria-label="3 active subagents"]');
    expect(goalChildBadge).not.toBeNull();
    expect(goalChildBadge?.className).toContain("text-[var(--status-working)]");
    expect(goalCard.querySelectorAll("[data-provider-icon]").length).toBe(3);

    const workingCard = container.querySelector<HTMLElement>('[data-thread-card="t-working"]')!;
    expect(workingCard.textContent).toContain("Working");
    expect(workingCard.textContent).toContain("42s");
    expect(workingCard.textContent).toContain("feat/sidebar");

    const approvalCard = container.querySelector<HTMLElement>('[data-thread-card="t-approval"]')!;
    expect(approvalCard.textContent).toContain("Approval · 2");
    // Status badges are bracketed mono tags; the brackets live in CSS so textContent stays clean.
    expect(approvalCard.querySelector(".hud-rail-tag")?.textContent).toBe("Approval · 2");
    expect(workingCard.querySelector(".hud-rail-tag")?.textContent).toBe("Working");
    expect(goalCard.querySelector(".hud-rail-tag")?.textContent).toBe("Goal");

    const inputCard = container.querySelector<HTMLElement>('[data-thread-card="t-input"]')!;
    expect(inputCard.textContent).toContain("Input");

    const failedCard = container.querySelector<HTMLElement>('[data-thread-card="t-failed"]')!;
    expect(failedCard.textContent).toContain("Failed");

    // Child-blocked card: child count badge turns amber when childNeedsApproval is true.
    const childBlockedCard = container.querySelector<HTMLElement>(
      '[data-thread-card="t-child-approval"]',
    )!;
    expect(childBlockedCard.textContent).toContain("Approval");
    const amberChildBadge = childBlockedCard.querySelector<HTMLElement>(
      '[aria-label="1 active subagents"]',
    );
    expect(amberChildBadge?.className).toContain("text-[var(--status-needs-you)]");
    expect(amberChildBadge?.getAttribute("data-agent-tone")).toBe("approval");
    act(() =>
      childBlockedCard.querySelector<HTMLButtonElement>("[data-thread-attention]")!.click(),
    );
    expect(useCockpitStore.getState().activeThreadId).toBe("t-child-approval");
    expect(useCockpitStore.getState().focusNeedsYouTarget).toMatchObject({
      childKey: "sub-blocked",
      requestId: "req-sub",
      sourceAction: { threadId: "sub-blocked", kind: "approval" },
    });
    act(() => inputCard.querySelector<HTMLButtonElement>("[data-thread-attention]")!.click());
    expect(useCockpitStore.getState().activeThreadId).toBe("t-input");
    expect(useCockpitStore.getState().focusNeedsYouTarget).toMatchObject({
      childKey: null,
      requestId: "req-2",
      sourceAction: { threadId: "t-input", kind: "question" },
    });
  });

  it("filters via project scope popover, triggers Add project, and shows empty Show all projects fallback", async () => {
    await import("./ProjectSwitcher.tsx");
    const onStartDraft = vi.fn();
    const openAddProjectModal = vi.fn();

    const shell = {
      ...createInitialShellState(),
      synchronized: true,
      projectsById: {
        "proj-alpha": makeNamedProject("proj-alpha", "Alpha Repo"),
        "proj-beta": makeNamedProject("proj-beta", "Beta Repo"),
      },
      threadsById: {
        "t-a1": makeNavThread("t-a1", "proj-alpha", {
          title: "Alpha Thread",
          updatedAt: T2,
        }),
      },
    };

    useCockpitStore.setState({
      shell,
      selectedProjectFilterId: null,
      openAddProjectModal,
    });

    const searchRef = createRef<HTMLInputElement>();
    await act(async () => {
      root.render(<NavRail searchInputRef={searchRef} onStartDraft={onStartDraft} />);
      await Promise.resolve();
      await Promise.resolve();
    });

    const scopeBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Filter by project"]',
    );
    expect(scopeBtn).not.toBeNull();
    expect(scopeBtn?.getAttribute("aria-expanded")).toBe("false");

    // Open popover -> select Beta Repo (which has 0 active threads).
    act(() => {
      scopeBtn!.click();
    });
    expect(scopeBtn?.getAttribute("aria-expanded")).toBe("true");
    const betaOption = Array.from(container.querySelectorAll('[role="option"]')).find((el) =>
      el.textContent?.includes("Beta Repo"),
    ) as HTMLButtonElement | undefined;
    expect(betaOption).toBeDefined();

    act(() => {
      betaOption!.click();
    });
    expect(useCockpitStore.getState().selectedProjectFilterId).toBe("proj-beta");
    expect(scopeBtn?.getAttribute("aria-expanded")).toBe("false");
    expect(container.textContent).toContain("No active threads in Beta Repo");

    // Expanded search bar omits the duplicate New thread button (New lives once in the bottom dock).
    expect(container.querySelector('button[aria-label="New thread"]')).toBeNull();

    // Clicking "Show all projects" clears filter and restores Alpha Thread.
    const showAllBtn = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "Show all projects",
    );
    expect(showAllBtn).toBeDefined();
    act(() => {
      showAllBtn!.click();
    });
    expect(useCockpitStore.getState().selectedProjectFilterId).toBeNull();
    expect(container.textContent).toContain("Alpha Thread");

    // Escape closes popover and restores focus to trigger; Add project opens modal.
    act(() => {
      scopeBtn!.click();
    });
    expect(
      container.querySelector('[role="dialog"][aria-label="Filter by project"]'),
    ).not.toBeNull();
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
    });
    expect(container.querySelector('[role="dialog"][aria-label="Filter by project"]')).toBeNull();
    expect(document.activeElement).toBe(scopeBtn);

    act(() => {
      scopeBtn!.click();
    });
    const addProjectBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Add project"),
    );
    expect(addProjectBtn).toBeDefined();
    act(() => {
      addProjectBtn!.click();
    });
    expect(openAddProjectModal).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[role="dialog"][aria-label="Filter by project"]')).toBeNull();
  });

  it("opens a project context menu on switcher row right-click and removes the project through the safe confirmation", async () => {
    await import("./ProjectSwitcher.tsx");
    await import("./RemoveProjectConfirm.tsx");
    const deleteProject = vi
      .fn<(projectId: string, options?: { readonly force?: boolean }) => Promise<void>>()
      .mockResolvedValue(undefined);
    useCockpitStore.setState({
      shell: {
        ...createInitialShellState(),
        synchronized: true,
        projectsById: {
          "proj-alpha": makeNamedProject("proj-alpha", "Alpha Repo"),
          "proj-beta": makeNamedProject("proj-beta", "Beta Repo"),
          "proj-scratch": makeNamedProject("proj-scratch", "Scratch"),
        },
        threadsById: { "t-a1": makeNavThread("t-a1", "proj-alpha", { title: "Alpha Thread" }) },
      },
      serverConfig: {
        ...useCockpitStore.getState().serverConfig,
        config: {
          ...useCockpitStore.getState().serverConfig.config,
          scratchWorkspaceRoot: "/workspace/proj-scratch",
        } as NonNullable<ReturnType<typeof useCockpitStore.getState>["serverConfig"]["config"]>,
      },
      selectedProjectFilterId: null,
      deleteProject,
    });
    const appContextMenu = vi.fn();
    document.body.addEventListener("contextmenu", appContextMenu);

    const searchRef = createRef<HTMLInputElement>();
    await act(async () => {
      root.render(<NavRailWithContextMenu searchInputRef={searchRef} onStartDraft={vi.fn()} />);
      await Promise.resolve();
      await Promise.resolve();
    });

    const openSwitcher = () => {
      act(() => {
        container
          .querySelector<HTMLButtonElement>('button[aria-label="Filter by project"]')!
          .click();
      });
    };
    const rightClickProject = (title: string) => {
      const option = Array.from(container.querySelectorAll<HTMLElement>('[role="option"]')).find(
        (el) => el.textContent?.includes(title),
      )!;
      const event = new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        button: 2,
        clientX: 120,
        clientY: 80,
      });
      act(() => {
        option.dispatchEvent(event);
      });
      return event;
    };
    const menu = () => container.querySelector<HTMLElement>('[data-context-menu="primary"]');
    const menuItem = (label: string) =>
      Array.from(menu()?.querySelectorAll<HTMLButtonElement>('[role^="menuitem"]') ?? []).find(
        (item) => item.textContent?.trim() === label,
      );
    const removeDialog = () =>
      document.body.querySelector<HTMLElement>('[role="dialog"][aria-label="Remove project"]');

    openSwitcher();
    const scratchEvent = rightClickProject("Scratch");
    expect(scratchEvent.defaultPrevented).toBe(true);
    expect(menuItem("Built-in workspace cannot be removed")?.disabled).toBe(true);
    expect(menuItem("Remove project")).toBeUndefined();
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
    });
    expect(menu()).toBeNull();

    // One Escape closes only the menu, not the switcher beneath it.
    expect(
      container.querySelector('[role="dialog"][aria-label="Filter by project"]'),
    ).not.toBeNull();
    const alphaEvent = rightClickProject("Alpha Repo");
    expect(alphaEvent.defaultPrevented).toBe(true);
    expect(appContextMenu).not.toHaveBeenCalled();
    expect(menu()?.textContent).not.toContain("Command palette");
    expect(menuItem("Select project")).toBeDefined();
    expect(
      container.querySelector('[role="dialog"][aria-label="Filter by project"]'),
    ).not.toBeNull();

    // Keyboard activation clicks the item with no outside mousedown to close the switcher.
    await act(async () => {
      menuItem("Remove project")!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(menu()).toBeNull();
    expect(container.querySelector('[role="dialog"][aria-label="Filter by project"]')).toBeNull();
    const dialog = removeDialog()!;
    expect(dialog).not.toBeNull();
    expect(dialog.textContent).toContain("Remove Alpha Repo from Hobotnica?");
    expect(dialog.textContent).toContain(
      "All threads in this project (including archived and older threads) will be deleted and any running work will stop. Your project folder on disk is kept",
    );
    expect(dialog.textContent).not.toMatch(/\b1 thread\b/);

    await act(async () => {
      Array.from(dialog.querySelectorAll("button"))
        .find((button) => button.textContent === "Remove project and threads")!
        .click();
      await Promise.resolve();
    });
    expect(deleteProject).toHaveBeenCalledWith("proj-alpha", { force: true });
    expect(removeDialog()).toBeNull();

    openSwitcher();
    rightClickProject("Beta Repo");
    await act(async () => {
      menuItem("Remove project")!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.querySelector('[role="dialog"][aria-label="Filter by project"]')).toBeNull();
    expect(removeDialog()?.textContent).not.toContain("deleted");
    expect(removeDialog()?.textContent).toContain("Your project folder on disk is kept.");
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
    });
    expect(removeDialog()).toBeNull();
    expect(deleteProject).toHaveBeenCalledTimes(1);

    openSwitcher();
    rightClickProject("Beta Repo");
    act(() => {
      menuItem("Select project")!.click();
    });
    expect(container.querySelector('[role="dialog"][aria-label="Filter by project"]')).toBeNull();
    expect(useCockpitStore.getState().selectedProjectFilterId).toBe("proj-beta");
    document.body.removeEventListener("contextmenu", appContextMenu);
  });

  it("manages collapsible Settled shelf, Show 25 more pagination, and active settled thread visibility", () => {
    const loadOlderSettledThreads = vi.fn().mockResolvedValue(undefined);
    const dispatchCommand = vi.fn().mockResolvedValue({ sequence: 1 });

    const shell = {
      ...createInitialShellState(),
      synchronized: true,
      projectsById: {
        "proj-1": makeNamedProject("proj-1", "Hobotnica"),
      },
      threadsById: {
        "t-active": makeNavThread("t-active", "proj-1", {
          title: "Active Work",
          updatedAt: T3,
        }),
        "t-settled-1": makeNavThread("t-settled-1", "proj-1", {
          title: "Settled Selected",
          settledAt: T2,
          updatedAt: T2,
        }),
        "t-settled-2": makeNavThread("t-settled-2", "proj-1", {
          title: "Settled Hidden Until Expanded",
          settledAt: T1,
          updatedAt: T1,
        }),
      },
      olderSettled: {
        before: T1,
        asOfSequence: 10,
        counts: [{ projectId: "proj-1", count: 5 }],
      },
      olderSettledCursor: { settledAt: T1 },
    };

    useCockpitStore.setState({
      shell,
      activeThreadId: "t-settled-1",
      uiPrefs: {
        showRawDelegationTools: false,
        streamWidth: "comfortable",
        sidebarCollapsed: false,
        settledShelfExpanded: false,
      },
      loadOlderSettledThreads,
      dispatchCommand,
    });

    const searchRef = createRef<HTMLInputElement>();
    act(() => {
      root.render(<NavRail searchInputRef={searchRef} onStartDraft={vi.fn()} />);
    });

    const settledToggle = container.querySelector<HTMLButtonElement>(
      '[data-settled-toggle="true"]',
    )!;
    // Toggle is docked outside the scrolling thread list, directly above the footer.
    expect(container.querySelector("nav")?.contains(settledToggle)).toBe(false);
    expect(settledToggle.getAttribute("aria-expanded")).toBe("false");
    expect(settledToggle.textContent).toContain("Settled");
    expect(settledToggle.textContent).toContain("7"); // 2 loaded + 5 older

    // Even while collapsed, the currently active settled thread stays cleanly visible.
    expect(container.querySelector('[data-settled-thread-row="t-settled-1"]')).not.toBeNull();
    expect(container.querySelector('[data-settled-thread-row="t-settled-2"]')).toBeNull();

    // Expand shelf -> all settled rows and "Show 25 more" become visible.
    act(() => {
      settledToggle.click();
    });
    expect(useCockpitStore.getState().uiPrefs.settledShelfExpanded).toBe(true);
    expect(settledToggle.getAttribute("aria-expanded")).toBe("true");
    expect(container.querySelector('[data-settled-thread-row="t-settled-1"]')).not.toBeNull();
    expect(container.querySelector('[data-settled-thread-row="t-settled-2"]')).not.toBeNull();

    const settledShelf = container.querySelector<HTMLElement>('[data-settled-shelf="true"]')!;
    const showMoreBtn = Array.from(settledShelf.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "Show 25 more",
    );
    expect(showMoreBtn).toBeDefined();
    act(() => {
      showMoreBtn!.click();
    });
    expect(loadOlderSettledThreads).toHaveBeenCalledTimes(1);

    // Unsettle action on settled row dispatches thread.unsettle.
    const settledRow2 = container.querySelector<HTMLElement>(
      '[data-settled-thread-row="t-settled-2"]',
    )!;
    const unsettleBtn = settledRow2.querySelector<HTMLButtonElement>(
      'button[aria-label="Move thread to active"]',
    )!;
    act(() => {
      unsettleBtn.click();
    });
    expect(dispatchCommand).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "thread.unsettle",
        threadId: "t-settled-2",
        reason: "user",
      }),
    );

    // Collapse shelf and search for "Hidden Until" -> search auto-expands matching settled thread.
    act(() => {
      settledToggle.click();
    });
    expect(container.querySelector('[data-settled-thread-row="t-settled-2"]')).toBeNull();
    const searchInput = container.querySelector<HTMLInputElement>(
      'input[aria-label="Search threads"]',
    )!;
    act(() => {
      setNativeInputValue(searchInput, "Hidden Until");
    });
    expect(container.querySelector('[data-settled-thread-row="t-settled-2"]')).not.toBeNull();
    const clearBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Clear search"]',
    );
    expect(clearBtn).not.toBeNull();
    act(() => {
      clearBtn!.click();
    });
    expect(searchInput.value).toBe("");
  });

  it("preserves focus on Delete confirmation, cancels on Escape, and dispatches thread.delete on confirm", () => {
    const dispatchCommand = vi.fn().mockResolvedValue({ sequence: 2 });
    const selectThread = vi.fn();

    const shell = {
      ...createInitialShellState(),
      synchronized: true,
      projectsById: { "proj-1": makeNamedProject("proj-1", "Hobotnica") },
      threadsById: {
        "t-del": makeNavThread("t-del", "proj-1", { title: "Delete Me", updatedAt: T2 }),
      },
    };

    useCockpitStore.setState({
      shell,
      activeThreadId: "t-del",
      dispatchCommand,
      selectThread,
    });

    const searchRef = createRef<HTMLInputElement>();
    act(() => {
      root.render(<NavRail searchInputRef={searchRef} onStartDraft={vi.fn()} />);
    });

    const trashBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Delete thread"]',
    )!;
    act(() => {
      trashBtn.focus();
      trashBtn.click();
    });

    const confirmStrip = container.querySelector<HTMLDivElement>(
      '[data-thread-delete-confirm="true"]',
    );
    expect(confirmStrip).not.toBeNull();
    expect(confirmStrip?.contains(document.activeElement)).toBe(true);
    expect(document.activeElement?.textContent?.trim()).toBe("Cancel");

    // Escape cancels and restores focus cleanly to the Delete trigger.
    act(() => {
      confirmStrip!.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
    });
    expect(container.querySelector('[data-thread-delete-confirm="true"]')).toBeNull();
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Delete thread");

    // Re-open and confirm Delete dispatches thread.delete.
    act(() => {
      container.querySelector<HTMLButtonElement>('button[aria-label="Delete thread"]')!.click();
    });
    const delBtn = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[data-thread-delete-confirm="true"] button'),
    ).find((btn) => btn.textContent?.trim() === "Delete")!;
    act(() => {
      delBtn.click();
    });
    expect(dispatchCommand).toHaveBeenCalledWith(
      expect.objectContaining({ type: "thread.delete", threadId: "t-del" }),
    );
  });

  it("keeps one header control and leaves brand, settings and palette to the shell chrome", () => {
    const toggleSidebarCollapsed = vi.fn();
    const onCloseOverlay = vi.fn();

    const shell = {
      ...createInitialShellState(),
      synchronized: true,
      projectsById: { "proj-1": makeNamedProject("proj-1", "Hobotnica") },
      threadsById: {},
    };

    useCockpitStore.setState({
      shell,
      toggleSidebarCollapsed,
    });

    const searchRef = createRef<HTMLInputElement>();
    act(() => {
      root.render(<NavRail searchInputRef={searchRef} onStartDraft={vi.fn()} />);
    });

    expect(container.querySelector(".nav-library-head")?.textContent).toContain("Threads");
    expect(container.querySelector(".cockpit-brand-wordmark")).toBeNull();
    expect(container.querySelector('button[aria-label^="Open settings"]')).toBeNull();
    expect(container.querySelector('button[aria-label="Open command palette"]')).toBeNull();

    // Inline desktop collapse button.
    const collapseBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Collapse sidebar"]',
    );
    expect(collapseBtn).not.toBeNull();
    act(() => {
      collapseBtn!.click();
    });
    expect(toggleSidebarCollapsed).toHaveBeenCalledTimes(1);

    // Overlay mode renders Close navigation button instead of Collapse sidebar.
    act(() => {
      root.render(
        <NavRail
          searchInputRef={searchRef}
          onStartDraft={vi.fn()}
          isOverlay={true}
          onCloseOverlay={onCloseOverlay}
        />,
      );
    });
    expect(container.querySelector('button[aria-label="Collapse sidebar"]')).toBeNull();
    const closeOverlayBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Close navigation"]',
    );
    expect(closeOverlayBtn).not.toBeNull();
    act(() => {
      closeOverlayBtn!.click();
    });
    expect(onCloseOverlay).toHaveBeenCalledTimes(1);
  });

  it("renders polished obsidian CommandPalette with ProjectFavicon thread rows and borderless kbd badges", () => {
    const shell = {
      ...createInitialShellState(),
      synchronized: true,
      projectsById: {
        "proj-1": makeNamedProject("proj-1", "Hobotnica"),
      },
      threadsById: {
        "t-1": makeNavThread("t-1", "proj-1", { title: "Obsidian Polish", updatedAt: T2 }),
      },
    };

    useCockpitStore.setState({
      shell,
      activeThreadId: "t-1",
      commandPaletteOpen: true,
    });

    act(() => {
      root.render(<CommandPalette onStartDraft={vi.fn()} />);
    });

    const backdrop = container.firstElementChild as HTMLElement;
    expect(backdrop.className).toContain("bg-[var(--surface-scrim)]");

    const dialog = container.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(dialog.className).toContain("rounded-[var(--radius-shell)]");
    expect(dialog.className).toContain("bg-[var(--surface-popover)]");
    expect(dialog.className).toContain("shadow-[var(--shadow-dialog)]");

    // Thread result renders ProjectFavicon.
    const threadOption = Array.from(container.querySelectorAll('[role="option"]')).find((el) =>
      el.textContent?.includes("Obsidian Polish"),
    );
    expect(threadOption).toBeDefined();
    expect(threadOption?.querySelector('[data-slot="project-favicon"]')).not.toBeNull();

    // First active option uses surface-active and rounded-[var(--radius-control)].
    const activeOption = container.querySelector<HTMLElement>(
      '[role="option"][aria-selected="true"]',
    );
    expect(activeOption?.className).toContain("bg-[var(--surface-active)]");
    expect(activeOption?.className).toContain("rounded-[var(--radius-control)]");

    // Keyboard shortcut badges use the unified cockpit-kbd class.
    const kbd = container.querySelector("kbd");
    expect(kbd?.className).toContain("cockpit-kbd");
  });

  it("pages older settled threads per project scope so exhausting Project A keeps Show 25 more available for Project B", async () => {
    const cut = T1;
    const projA = makeNamedProject("proj-a", "Alpha Repo");
    const projB = makeNamedProject("proj-b", "Beta Repo");

    const loadOlderSettledThreads = vi.fn(async (projectIds?: ReadonlyArray<string>) => {
      const current = useCockpitStore.getState().shell;
      if (projectIds?.[0] === "proj-a") {
        const nextShell = applyOlderSettledThreadsPage(
          current,
          {
            snapshotSequence: 20,
            threads: [
              makeNavThread("old-a1", "proj-a", {
                title: "Alpha Settled 1",
                settledOverride: "settled",
                settledAt: "2026-11-27T20:00:00.000Z",
              }),
              makeNavThread("old-a2", "proj-a", {
                title: "Alpha Settled 2",
                settledOverride: "settled",
                settledAt: "2026-11-27T19:00:00.000Z",
              }),
              makeNavThread("old-a3", "proj-a", {
                title: "Alpha Settled 3",
                settledOverride: "settled",
                settledAt: "2026-11-27T18:00:00.000Z",
              }),
            ],
            counts: [],
          },
          25,
          projectIds,
        );
        useCockpitStore.setState({ shell: nextShell });
      } else if (projectIds?.[0] === "proj-b") {
        const nextShell = applyOlderSettledThreadsPage(
          current,
          {
            snapshotSequence: 21,
            threads: [
              makeNavThread("old-b1", "proj-b", {
                title: "Beta Settled 1",
                settledOverride: "settled",
                settledAt: "2026-11-27T17:00:00.000Z",
              }),
              makeNavThread("old-b2", "proj-b", {
                title: "Beta Settled 2",
                settledOverride: "settled",
                settledAt: "2026-11-27T16:00:00.000Z",
              }),
            ],
            counts: [],
          },
          25,
          projectIds,
        );
        useCockpitStore.setState({ shell: nextShell });
      }
    });

    useCockpitStore.setState({
      shell: {
        ...createInitialShellState(),
        synchronized: true,
        projectsById: { "proj-a": projA, "proj-b": projB },
        threadsById: {},
        olderSettled: {
          before: cut,
          asOfSequence: 10,
          counts: [
            { projectId: "proj-a", count: 3 },
            { projectId: "proj-b", count: 2 },
          ],
        },
        olderSettledCursor: { settledAt: cut },
      },
      selectedProjectFilterId: "proj-a",
      uiPrefs: {
        showRawDelegationTools: false,
        streamWidth: "comfortable",
        sidebarCollapsed: false,
        settledShelfExpanded: true,
      },
      loadOlderSettledThreads,
    });

    const searchRef = createRef<HTMLInputElement>();
    act(() => {
      root.render(<NavRail searchInputRef={searchRef} onStartDraft={vi.fn()} />);
    });

    const findShowMore = () =>
      Array.from(container.querySelectorAll("button")).find(
        (btn) => btn.textContent?.trim() === "Show 25 more",
      );

    expect(findShowMore()).toBeDefined();
    await act(async () => {
      findShowMore()!.click();
      await Promise.resolve();
    });
    expect(loadOlderSettledThreads).toHaveBeenCalledWith(["proj-a"]);
    expect(container.querySelector('[data-settled-thread-row="old-a1"]')).not.toBeNull();
    expect(findShowMore()).toBeUndefined();

    // Switch to Project B -> "Show 25 more" MUST still be visible and load B's 2 threads!
    act(() => {
      useCockpitStore.setState({ selectedProjectFilterId: "proj-b" });
    });
    expect(findShowMore()).toBeDefined();
    await act(async () => {
      findShowMore()!.click();
      await Promise.resolve();
    });
    expect(loadOlderSettledThreads).toHaveBeenCalledWith(["proj-b"]);
    expect(container.querySelector('[data-settled-thread-row="old-b1"]')).not.toBeNull();
    expect(container.querySelector('[data-settled-thread-row="old-b2"]')).not.toBeNull();
    expect(findShowMore()).toBeUndefined();

    // Switching to "All projects" after both A and B are loaded must NOT show a dead button.
    act(() => {
      useCockpitStore.setState({ selectedProjectFilterId: null });
    });
    expect(findShowMore()).toBeUndefined();
  });

  it("searches older settled history remotely from the sidebar and retains selected remote settled threads under the collapsed shelf", async () => {
    vi.useFakeTimers();
    const selectThread = vi.fn();
    const remoteSettledThread = makeNavThread("t-remote-settled", "proj-1", {
      title: "Ancient Migration Plan",
      settledOverride: "settled",
      settledAt: "2026-11-20T00:00:00.000Z",
      updatedAt: "2026-11-20T00:00:00.000Z",
    });
    const cursor = { messages: 42, offset: 0, titles: false };
    const searchThreads = vi
      .fn()
      .mockResolvedValueOnce({
        matches: [],
        threads: [makeNavThread("t-first", "proj-1", { title: "Ancient note" })],
        incomplete: true,
        nextCursor: cursor,
      })
      .mockResolvedValue({
        matches: [
          {
            threadId: "t-remote-settled",
            projectId: "proj-1",
            source: "user" as const,
            snippet: "Ancient Migration Plan details",
            messageCreatedAt: "2026-11-20T00:00:00.000Z",
          },
        ],
        threads: [remoteSettledThread],
      });

    useCockpitStore.setState({
      shell: {
        ...createInitialShellState(),
        synchronized: true,
        projectsById: { "proj-1": makeNamedProject("proj-1", "Hobotnica") },
        threadsById: {
          "t-act": makeNavThread("t-act", "proj-1", { title: "Current Work", updatedAt: T2 }),
        },
        olderSettled: {
          before: T0,
          asOfSequence: 5,
          counts: [{ projectId: "proj-1", count: 1 }],
        },
        olderSettledCursor: { settledAt: T0 },
      },
      uiPrefs: {
        showRawDelegationTools: false,
        streamWidth: "comfortable",
        sidebarCollapsed: false,
        settledShelfExpanded: false,
      },
      searchThreads,
      selectThread,
    });

    const searchRef = createRef<HTMLInputElement>();
    act(() => {
      root.render(<NavRail searchInputRef={searchRef} onStartDraft={vi.fn()} />);
    });

    const searchInput = container.querySelector<HTMLInputElement>(
      'input[aria-label="Search threads"]',
    )!;
    act(() => {
      setNativeInputValue(searchInput, "Ancient");
    });

    await act(async () => {
      vi.advanceTimersByTime(200);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(searchThreads).toHaveBeenCalledWith({
      query: "Ancient",
      limit: 25,
      olderSettledBefore: T0,
    });
    expect(container.textContent).not.toContain("No matching threads.");

    const more = [...container.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("Continue search"),
    );
    await act(async () => more!.click());
    expect(searchThreads).toHaveBeenLastCalledWith({
      query: "Ancient",
      limit: 25,
      olderSettledBefore: T0,
      cursor,
    });
    expect(container.textContent).toContain("Ancient note");
    expect(container.textContent).not.toContain("Continue search");
    const remoteRow = container.querySelector<HTMLButtonElement>(
      '[data-remote-settled-row="t-remote-settled"]',
    );
    expect(remoteRow).not.toBeNull();
    expect(remoteRow?.textContent).toContain("Ancient Migration Plan");

    act(() => {
      remoteRow!.click();
    });
    expect(selectThread).toHaveBeenCalledWith("t-remote-settled");

    // Clear search and simulate selecting that older settled thread whose projection loaded while absent from shell.threadsById.
    act(() => {
      setNativeInputValue(searchInput, "");
      useCockpitStore.setState({
        activeThreadId: "t-remote-settled",
        activeThread: {
          ...useCockpitStore.getState().activeThread,
          threadId: "t-remote-settled",
          projection: {
            thread: {
              createdBy: "user",
              creationSource: "web",
              id: "t-remote-settled",
              projectId: "proj-1",
              title: "Ancient Migration Plan",
              providerInstanceId: "claudeAgent",
              modelSelection: { instanceId: "claudeAgent", model: "claude-opus-4-6" },
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: "main",
              worktreePath: null,
              activeProviderThreadId: null,
              lineage: {
                parentThreadId: null,
                relationshipToParent: null,
                rootThreadId: "t-remote-settled",
              },
              forkedFrom: null,
              createdAt: "2026-11-20T00:00:00.000Z",
              updatedAt: "2026-11-20T00:00:00.000Z",
              archivedAt: null,
              settledOverride: "settled",
              settledAt: "2026-11-20T00:00:00.000Z",
              lastVisitedAt: null,
              deletedAt: null,
            },
            runs: [],
            attempts: [],
            subagents: [],
            providerSessions: [],
            providerThreads: [],
            providerTurns: [],
            runtimeRequests: [],
            messages: [],
            plans: [],
            turnItems: [],
            visibleTurnItems: [],
            updatedAt: "2026-11-20T00:00:00.000Z",
          },
        },
      });
    });

    const selectedSettledRow = container.querySelector<HTMLElement>(
      '[data-settled-thread-row="t-remote-settled"]',
    );
    expect(selectedSettledRow).not.toBeNull();
    expect(selectedSettledRow?.textContent).toContain("Ancient Migration Plan");
  });

  it("distinguishes child operator Approval vs shell-level user_input vs parent-audience telemetry questions", () => {
    const shell = {
      ...createInitialShellState(),
      synchronized: true,
      projectsById: { "proj-1": makeNamedProject("proj-1", "Hobotnica") },
      threadsById: {
        "t-parent-only": makeNavThread("t-parent-only", "proj-1", {
          title: "Parent Audience Only",
          status: "running",
          activityRunStatus: "running",
          activityRunStartedAt: T2,
          updatedAt: T3,
        }),
        "t-child-input": makeNavThread("t-child-input", "proj-1", {
          title: "Shell User Input Child",
          status: "running",
          activityRunStatus: "running",
          activityRunStartedAt: T2,
          updatedAt: T2,
        }),
        "sub-child-input": makeNavThread("sub-child-input", "proj-1", {
          title: "Secret Request Subagent",
          lineage: {
            parentThreadId: "t-child-input",
            relationshipToParent: "subagent",
            rootThreadId: "t-child-input",
          },
          pendingRuntimeRequest: {
            id: "req-user-input-1",
            kind: "user_input",
            createdAt: T2,
          },
          pendingOperatorActionCount: 1,
        }),
        "t-child-approval": makeNavThread("t-child-approval", "proj-1", {
          title: "Operator Approval Child",
          status: "running",
          activityRunStatus: "running",
          activityRunStartedAt: T2,
          updatedAt: T1,
        }),
      },
    };

    const telemetry: Record<string, WireSubagentTelemetryEntry> = {
      "parent-q": makeTelemetryEntry({
        key: "parent-q",
        subagentId: "sub-parent-q",
        owningThreadId: "t-parent-only",
        phase: "awaiting_approval",
        pendingActions: [
          {
            kind: "question",
            targetThreadId: "sub-parent-q",
            audience: "parent",
            summary: "Asking parent orchestrator",
            awaitingSinceMs: Date.parse(T2),
          },
        ],
      }),
      "op-app": makeTelemetryEntry({
        key: "op-app",
        subagentId: "sub-op-app",
        owningThreadId: "t-child-approval",
        phase: "awaiting_approval",
        pendingActions: [
          {
            kind: "approval",
            targetThreadId: "sub-op-app",
            audience: "operator",
            summary: "Run shell command",
            awaitingSinceMs: Date.parse(T2),
          },
        ],
      }),
    };

    useCockpitStore.setState({
      shell,
      subagentTelemetryByKey: telemetry,
    });

    const searchRef = createRef<HTMLInputElement>();
    act(() => {
      root.render(<NavRail searchInputRef={searchRef} onStartDraft={vi.fn()} />);
    });

    const parentOnlyCard = container.querySelector<HTMLElement>(
      '[data-thread-card="t-parent-only"]',
    )!;
    expect(parentOnlyCard.textContent).toContain("Working");
    expect(parentOnlyCard.textContent).not.toContain("Approval");
    expect(parentOnlyCard.textContent).not.toContain("Input");

    const inputCard = container.querySelector<HTMLElement>('[data-thread-card="t-child-input"]')!;
    expect(inputCard.textContent).toContain("Input");
    expect(inputCard.textContent).not.toContain("Approval");

    const approvalCard = container.querySelector<HTMLElement>(
      '[data-thread-card="t-child-approval"]',
    )!;
    expect(approvalCard.textContent).toContain("Approval");
  });

  it("renders remotely matched active threads under Active (not Settled) and drops remote matches without a known thread shell", async () => {
    vi.useFakeTimers();
    const activeBodyMatch = makeNavThread("t-active-body", "proj-1", {
      title: "Deploy Pipeline",
      updatedAt: T2,
    });
    const settledMatch = makeNavThread("t-settled-body", "proj-1", {
      title: "Old Cluster Notes",
      settledOverride: "settled",
      settledAt: T0,
      updatedAt: T0,
    });
    const searchThreads = vi.fn().mockResolvedValue({
      matches: [
        {
          threadId: "t-active-body",
          projectId: "proj-1",
          source: "user" as const,
          snippet: "Check redis sentinel failover",
          messageCreatedAt: T2,
        },
        {
          threadId: "thread_orphan_no_shell",
          projectId: "proj-1",
          source: "user" as const,
          snippet: "Ghost redis match without shell",
          messageCreatedAt: T1,
        },
        {
          threadId: "t-settled-body",
          projectId: "proj-1",
          source: "user" as const,
          snippet: "Legacy redis config",
          messageCreatedAt: T0,
        },
      ],
      threads: [settledMatch],
    });

    useCockpitStore.setState({
      shell: {
        ...createInitialShellState(),
        synchronized: true,
        projectsById: { "proj-1": makeNamedProject("proj-1", "Hobotnica") },
        threadsById: {
          "t-active-body": activeBodyMatch,
        },
      },
      uiPrefs: {
        showRawDelegationTools: false,
        streamWidth: "comfortable",
        sidebarCollapsed: false,
        settledShelfExpanded: false,
      },
      searchThreads,
    });

    const searchRef = createRef<HTMLInputElement>();
    act(() => {
      root.render(<NavRail searchInputRef={searchRef} onStartDraft={vi.fn()} />);
    });

    const searchInput = container.querySelector<HTMLInputElement>(
      'input[aria-label="Search threads"]',
    )!;
    act(() => {
      setNativeInputValue(searchInput, "redis");
    });

    await act(async () => {
      vi.advanceTimersByTime(200);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.textContent).not.toContain("No matching threads.");
    // Unknown remote match without a shell must NEVER render as a raw thread_... ID.
    expect(container.textContent).not.toContain("thread_orphan_no_shell");

    // Active message match renders inside the Active section, NOT under Settled.
    const activeSection = container.querySelector('[data-thread-section="active"]');
    const settledShelf = container.querySelector('[data-settled-shelf="true"]');
    expect(activeSection?.querySelector('[data-remote-active-row="t-active-body"]')).not.toBeNull();
    expect(settledShelf?.querySelector('[data-remote-active-row="t-active-body"]')).toBeNull();
    expect(settledShelf?.querySelector('[data-remote-settled-row="t-active-body"]')).toBeNull();

    // Settled shelf contains and counts ONLY the settled remote match (1, not 2).
    expect(
      settledShelf?.querySelector('[data-remote-settled-row="t-settled-body"]'),
    ).not.toBeNull();
    const settledToggle = container.querySelector('[data-settled-toggle="true"]');
    expect(settledToggle?.textContent).toContain("Settled");
    expect(settledToggle?.textContent).toContain("1");

    const reactivated = { ...settledMatch, settledOverride: "active" as const, settledAt: null };
    act(() => {
      useCockpitStore.setState(({ shell }) => ({
        shell: { ...shell, threadsById: { ...shell.threadsById, [reactivated.id]: reactivated } },
      }));
    });
    expect(container.querySelector('[data-remote-settled-row="t-settled-body"]')).toBeNull();
    expect(
      container.querySelector('[data-remote-active-row="t-settled-body"]')?.textContent,
    ).toContain("Legacy redis config");
    act(() => {
      useCockpitStore.setState(({ shell }) => ({
        shell: {
          ...shell,
          threadsById: { [activeBodyMatch.id]: activeBodyMatch },
          archivedThreadsById: { [reactivated.id]: { ...reactivated, archivedAt: T3 } },
        },
      }));
    });
    expect(container.querySelector('[data-remote-active-row="t-settled-body"]')).toBeNull();
    expect(container.querySelector('[data-remote-settled-row="t-settled-body"]')).toBeNull();
    expect(searchThreads).toHaveBeenCalledTimes(1);
  });

  it("opens a custom context menu on thread right-click with rename, regenerate title, auto-settle, filter, and safe delete", () => {
    const dispatchCommand = vi.fn().mockResolvedValue({});
    const onStartDraft = vi.fn();
    const openSettingsModal = vi.fn();
    const activeThread = makeNavThread("t-ctx", "proj-1", {
      title: "Smooth Main Bridge",
      branch: "feat/hobotnica",
      updatedAt: T2,
    });

    useCockpitStore.setState({
      shell: {
        ...createInitialShellState(),
        synchronized: true,
        projectsById: { "proj-1": makeNamedProject("proj-1", "claude-ville") },
        threadsById: { "t-ctx": activeThread },
      },
      dispatchCommand,
      openSettingsModal,
    });

    const searchRef = createRef<HTMLInputElement>();
    act(() => {
      root.render(
        <NavRailWithContextMenu searchInputRef={searchRef} onStartDraft={onStartDraft} />,
      );
    });

    const card = container.querySelector<HTMLElement>('[data-thread-card="t-ctx"]')!;

    // Shift+Right-Click (button 2) preserves native DevTools escape hatch.
    const shiftPress = new MouseEvent("mousedown", {
      bubbles: true,
      cancelable: true,
      shiftKey: true,
      button: 2,
    });
    const shiftEvent = new MouseEvent("contextmenu", {
      bubbles: true,
      cancelable: true,
      shiftKey: true,
      button: 2,
      clientX: 40,
      clientY: 60,
    });
    act(() => {
      card.dispatchEvent(shiftPress);
      card.dispatchEvent(shiftEvent);
    });
    expect(shiftEvent.defaultPrevented).toBe(false);
    expect(container.querySelector('[data-context-menu="primary"]')).toBeNull();

    // Shift+F10 also carries shiftKey but is keyboard-initiated (button 0): it opens the custom menu
    // and Escape returns focus to the row it was opened from.
    const rowButton = card.querySelector<HTMLButtonElement>(":scope > button")!;
    act(() => {
      rowButton.focus();
    });
    const shiftF10Event = new MouseEvent("contextmenu", {
      bubbles: true,
      cancelable: true,
      shiftKey: true,
      button: 0,
    });
    act(() => {
      rowButton.dispatchEvent(shiftF10Event);
    });
    expect(shiftF10Event.defaultPrevented).toBe(true);
    expect(container.querySelector('[data-context-menu="primary"]')).not.toBeNull();
    expect(document.activeElement?.getAttribute("data-context-menu")).toBe("primary");
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
    });
    expect(container.querySelector('[data-context-menu="primary"]')).toBeNull();
    expect(document.activeElement).toBe(rowButton);

    // WebKitGTK reports keyboard Shift+F10 as button 2 at (0, 0): no secondary press preceded it,
    // so it still opens the custom menu, anchored below the focused row.
    vi.spyOn(rowButton, "getBoundingClientRect").mockReturnValue(
      DOMRect.fromRect({ x: 12, y: 100, width: 220, height: 40 }),
    );
    const webkitShiftF10 = new MouseEvent("contextmenu", {
      bubbles: true,
      cancelable: true,
      shiftKey: true,
      button: 2,
    });
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "F10", shiftKey: true }));
      rowButton.dispatchEvent(webkitShiftF10);
    });
    expect(webkitShiftF10.defaultPrevented).toBe(true);
    const anchoredMenu = container.querySelector<HTMLElement>('[data-context-menu="primary"]')!;
    expect(anchoredMenu.style.left).toBe("36px");
    expect(anchoredMenu.style.top).toBe("140px");
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
    });
    expect(container.querySelector('[data-context-menu="primary"]')).toBeNull();

    // Plain Right-Click suppresses Chrome menu and opens custom thread actions.
    const ctxEvent = new MouseEvent("contextmenu", {
      bubbles: true,
      cancelable: true,
      clientX: 40,
      clientY: 60,
    });
    act(() => {
      card.dispatchEvent(ctxEvent);
    });
    expect(ctxEvent.defaultPrevented).toBe(true);
    const primaryMenu = container.querySelector<HTMLElement>('[data-context-menu="primary"]')!;
    expect(primaryMenu).not.toBeNull();
    expect(primaryMenu.textContent).toContain("New thread in claude-ville");
    expect(primaryMenu.textContent).not.toContain("Pin thread");
    expect(primaryMenu.textContent).toContain("Settle");
    expect(primaryMenu.textContent).not.toContain("Settle thread");
    expect(primaryMenu.textContent).not.toContain("Snooze");
    expect(primaryMenu.textContent).toContain("Rename thread");
    expect(primaryMenu.textContent).toContain("Regenerate title");
    expect(primaryMenu.textContent).toContain("Filter by claude-ville");
    expect(primaryMenu.textContent).toContain("Auto-settle behavior");
    expect(primaryMenu.textContent).toContain("Copy");
    // The dead "Project settings" item is gone; a lone row offers no reorder actions.
    expect(primaryMenu.textContent).not.toContain("Project settings");
    expect(primaryMenu.textContent).not.toContain("Move up");
    expect(primaryMenu.textContent).toContain("Delete");

    // 1. Regenerate title dispatches thread.metadata.update with regenerateTitle: true.
    const clickMenuItem = (label: string, scope: ParentNode = container) => {
      const btn = Array.from(scope.querySelectorAll<HTMLButtonElement>('[role^="menuitem"]')).find(
        (item) => item.textContent?.trim() === label,
      );
      expect(btn, `menu item "${label}" should exist`).toBeDefined();
      act(() => {
        btn!.click();
      });
    };

    clickMenuItem("Regenerate title");
    expect(dispatchCommand).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "thread.metadata.update",
        threadId: "t-ctx",
        regenerateTitle: true,
      }),
    );

    // 2. Auto-settle behavior > Keep active dispatches thread.auto-settle.set (enabled: false).
    act(() => {
      card.dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          clientX: 40,
          clientY: 60,
        }),
      );
    });
    clickMenuItem("Auto-settle behavior");
    const autoSettleSubmenu = container.querySelector<HTMLElement>(
      '[data-context-menu="submenu"]',
    )!;
    // Auto-settle choices are a radio group with proper checked state.
    const radios = Array.from(
      autoSettleSubmenu.querySelectorAll<HTMLElement>('[role="menuitemradio"]'),
    );
    expect(radios.map((radio) => radio.getAttribute("aria-checked"))).toEqual(["true", "false"]);
    clickMenuItem("Keep active", autoSettleSubmenu);
    expect(dispatchCommand).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "thread.auto-settle.set",
        threadId: "t-ctx",
        enabled: false,
      }),
    );

    // 3. Rename thread opens inline input outside <button> and commits on form submit.
    act(() => {
      card.dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          clientX: 40,
          clientY: 60,
        }),
      );
    });
    clickMenuItem("Rename thread");
    const renameInput = card.querySelector<HTMLInputElement>(
      'input[aria-label="Rename thread title"]',
    );
    expect(renameInput).not.toBeNull();
    expect(renameInput!.closest("button")).toBeNull();

    act(() => {
      setNativeInputValue(renameInput!, "Renamed Bridge");
      renameInput!.form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(dispatchCommand).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "thread.metadata.update",
        threadId: "t-ctx",
        title: "Renamed Bridge",
      }),
    );

    // 4. Delete opens safe inline confirmation without immediately dispatching thread.delete.
    const deleteCallsBefore = dispatchCommand.mock.calls.filter(
      (call) => (call[0] as { type?: string }).type === "thread.delete",
    ).length;
    act(() => {
      card.dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          clientX: 40,
          clientY: 60,
        }),
      );
    });
    clickMenuItem("Delete");
    expect(card.querySelector('[data-thread-delete-confirm="true"]')).not.toBeNull();
    const deleteCallsAfter = dispatchCommand.mock.calls.filter(
      (call) => (call[0] as { type?: string }).type === "thread.delete",
    ).length;
    expect(deleteCallsAfter).toBe(deleteCallsBefore);

    closeContextMenu();
  });

  it("restores inset focus rings, supports search keyboard flow, left-aligned project filter chip, merged PR +N badge, and accessible overlay drawer", () => {
    const selectThread = vi.fn();
    const onStartDraft = vi.fn();
    const setNavOverlayOpen = vi.fn();
    const toggleSidebarCollapsed = vi.fn();

    const shell = {
      ...createInitialShellState(),
      synchronized: true,
      projectsById: {
        "proj-alpha": makeNamedProject("proj-alpha", "Alpha Repo"),
        "proj-beta": makeNamedProject("proj-beta", "Beta Repo"),
      },
      threadsById: {
        "t-merged": makeNavThread("t-merged", "proj-alpha", {
          title: "Merged PR Thread",
          createdAt: T3,
          updatedAt: T3,
          pullRequests: [
            {
              host: "github.com",
              repository: "acme/alpha",
              number: 42,
              url: "https://github.com/acme/alpha/pull/42",
              source: "agent",
              linkedAt: T2,
              snapshot: {
                state: "merged",
                title: "Merged PR",
                headBranch: "feat/a",
                baseBranch: "main",
                isDraft: false,
                updatedAt: T2,
                syncedAt: T2,
                checksState: "passing",
              },
              stack: null,
            },
            {
              host: "github.com",
              repository: "acme/alpha",
              number: 43,
              url: "https://github.com/acme/alpha/pull/43",
              source: "agent",
              linkedAt: T2,
              snapshot: null,
              stack: null,
            },
          ],
        }),
        "t-active-failed": makeNavThread("t-active-failed", "proj-beta", {
          title: "Broken Worker",
          status: "failed",
          updatedAt: T2,
        }),
        "t-settled": makeNavThread("t-settled", "proj-alpha", {
          title: "Finished Work",
          settledAt: T1,
          updatedAt: T1,
        }),
      },
    };

    useCockpitStore.setState({
      shell,
      activeThreadId: "t-active-failed",
      selectedProjectFilterId: null,
      uiPrefs: {
        showRawDelegationTools: false,
        streamWidth: "comfortable",
        sidebarCollapsed: false,
        settledShelfExpanded: true,
      },
      selectThread,
      setNavOverlayOpen,
      toggleSidebarCollapsed,
    });

    const searchRef = createRef<HTMLInputElement>();
    act(() => {
      root.render(<NavRail searchInputRef={searchRef} onStartDraft={onStartDraft} />);
    });

    // Merged PR +N suffix with --status-merged color.
    const mergedCard = container.querySelector<HTMLElement>('[data-thread-card="t-merged"]')!;
    expect(mergedCard.textContent).toContain("#42 +1");
    expect(mergedCard.innerHTML).toContain("text-[var(--status-merged)]");

    // Failed card lights the failed edge circuit.
    const failedCard = container.querySelector<HTMLElement>(
      '[data-thread-card="t-active-failed"]',
    )!;
    expect(failedCard.dataset.tone).toBe("failed");

    // Interactive thread buttons restore :focus-visible via data-focus-inset and no focus:outline-none.
    const mergedBtn = mergedCard.querySelector<HTMLButtonElement>(":scope > button")!;
    expect(mergedBtn.dataset.focusInset).toBe("true");
    expect(mergedBtn.className).not.toContain("focus:outline-none");

    const settledBtn = container.querySelector<HTMLButtonElement>(
      '[data-settled-thread-row="t-settled"] > button',
    )!;
    expect(settledBtn.dataset.focusInset).toBe("true");
    expect(settledBtn.className).not.toContain("focus:outline-none");
    expect(settledBtn.textContent).toContain("Alpha Repo");
    expect(settledBtn.querySelector("[data-provider-icon]")).not.toBeNull();

    // Settled shelf sits cleanly below active threads with a hairline divider (no mt-auto chasm).
    const settledShelf = container.querySelector<HTMLElement>('[data-settled-shelf="true"]')!;
    expect(settledShelf.className).not.toContain("mt-auto");
    expect(settledShelf.className).toContain("border-t");

    // Search keyboard flow: ArrowDown focuses first row, Enter selects first match, Escape clears query.
    const searchInput = container.querySelector<HTMLInputElement>(
      'input[aria-label="Search threads"]',
    )!;
    act(() => {
      searchInput.focus();
      searchInput.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }),
      );
    });
    expect(document.activeElement).toBe(mergedBtn);

    act(() => {
      searchInput.focus();
      setNativeInputValue(searchInput, "Broken");
    });
    act(() => {
      searchInput.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
      );
    });
    expect(selectThread).toHaveBeenCalledWith("t-active-failed");

    act(() => {
      searchInput.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
    });
    expect(searchInput.value).toBe("");

    // Project scope popover opens left-aligned (never right-0) and shows dismissible filter chip.
    const scopeBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Filter by project"]',
    )!;
    act(() => {
      scopeBtn.click();
    });
    const scopeDialog = container.querySelector<HTMLElement>(
      '[role="dialog"][aria-label="Filter by project"]',
    )!;
    expect(scopeDialog.className).toContain("left-0");
    expect(scopeDialog.className).not.toContain("right-0");

    const alphaOpt = Array.from(
      scopeDialog.querySelectorAll<HTMLButtonElement>('[role="option"]'),
    ).find((btn) => btn.textContent?.includes("Alpha Repo"))!;
    act(() => {
      alphaOpt.click();
    });
    const filterChip = container.querySelector<HTMLElement>(
      '[data-active-project-filter-chip="true"]',
    );
    expect(filterChip).not.toBeNull();
    expect(filterChip?.textContent).toContain("Alpha Repo");
    act(() => {
      filterChip!
        .querySelector<HTMLButtonElement>('button[aria-label="Clear Alpha Repo filter"]')!
        .click();
    });
    expect(useCockpitStore.getState().selectedProjectFilterId).toBeNull();

    // Collapse desktop sidebar also clears navOverlayOpen.
    const collapseBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Collapse sidebar"]',
    )!;
    act(() => {
      collapseBtn.click();
    });
    expect(setNavOverlayOpen).toHaveBeenCalledWith(false);
    expect(toggleSidebarCollapsed).toHaveBeenCalledTimes(1);

    // Overlay mode uses scrim, z-drawer, and modal dialog semantics.
    act(() => {
      root.render(
        <NavRail
          searchInputRef={searchRef}
          onStartDraft={onStartDraft}
          isOverlay={true}
          onCloseOverlay={vi.fn()}
        />,
      );
    });
    const overlay = container.querySelector<HTMLElement>('[data-nav-overlay="true"]')!;
    expect(overlay.className).toContain("bg-[var(--surface-scrim)]");
    expect(overlay.className).toContain("z-[var(--z-drawer)]");
    const overlayDialog = overlay.querySelector<HTMLElement>('[role="dialog"][aria-modal="true"]');
    expect(overlayDialog).not.toBeNull();
  });

  it("renders classic ProviderIcon layout with zero portrait requests when ClaudeVille is offline", async () => {
    resetClaudeVillePortraitCacheForTest();
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ available: false }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

    const shell = {
      ...createInitialShellState(),
      synchronized: true,
      projectsById: { "proj-1": makeNamedProject("proj-1", "Hobotnica") },
      threadsById: {
        "t-active": makeNavThread("t-active", "proj-1", {
          title: "Active Offline Card",
          updatedAt: T3,
          activeProviderThreadId: "sess-1",
        }),
        "t-settled": makeNavThread("t-settled", "proj-1", {
          title: "Settled Offline Row",
          settledAt: T2,
          updatedAt: T2,
          activeProviderThreadId: "sess-2",
        }),
      },
    };

    useCockpitStore.setState({
      shell,
      uiPrefs: {
        showRawDelegationTools: false,
        streamWidth: "comfortable",
        sidebarCollapsed: false,
        settledShelfExpanded: true,
        showClaudeVillePortraits: true,
      },
    });

    const searchRef = createRef<HTMLInputElement>();
    await act(async () => {
      root.render(<NavRail searchInputRef={searchRef} onStartDraft={vi.fn()} />);
      for (let i = 0; i < 6; i += 1) {
        await Promise.resolve();
      }
    });

    expect(fetchSpy).toHaveBeenCalledWith("/api/claudeville/status", {
      credentials: "same-origin",
    });
    expect(container.querySelectorAll("[data-agent-portrait]")).toHaveLength(0);
    expect(container.querySelectorAll('img[src*="/api/claudeville/portrait"]')).toHaveLength(0);

    const activeCard = container.querySelector<HTMLElement>('[data-thread-card="t-active"]')!;
    expect(activeCard.querySelectorAll("[data-provider-icon]")).toHaveLength(1);

    const settledRow = container.querySelector<HTMLElement>(
      '[data-settled-thread-row="t-settled"]',
    )!;
    expect(settledRow.querySelectorAll("[data-provider-icon]")).toHaveLength(1);

    const nav = container.querySelector<HTMLElement>('nav[aria-label="Threads"]')!;
    expect(nav.className).toContain("overflow-x-hidden");
    expect(nav.className).toContain("overflow-y-auto");
  });

  it("renders Option L1 ClaudeVille portraits on active and settled rows with model/effort/session params and preserves right-click context menus", async () => {
    resetClaudeVillePortraitCacheForTest();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ available: true, assetVersion: "v9" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

    const shell = {
      ...createInitialShellState(),
      synchronized: true,
      projectsById: { "proj-1": makeNamedProject("proj-1", "Hobotnica") },
      threadsById: {
        "t-active": makeNavThread("t-active", "proj-1", {
          title: "Villager Active Thread",
          status: "running",
          activityRunStatus: "running",
          activityRunStartedAt: T2,
          providerInstanceId: "claudeAgent",
          providerInstanceHistory: ["codex"],
          modelSelection: {
            instanceId: "claudeAgent",
            model: "claude-opus-4-6",
            options: [{ id: "effort", value: "max" }],
          },
          activeProviderThreadId: "native-active-1",
          updatedAt: T3,
        }),
        "t-approval": makeNavThread("t-approval", "proj-1", {
          title: "Villager Approval Thread",
          providerInstanceId: "antigravity",
          modelSelection: {
            instanceId: "antigravity",
            model: "gemini-3-pro",
            options: [{ id: "thought_level", value: "high" }],
          },
          pendingRuntimeRequest: { id: "req-1", kind: "command", createdAt: T2 },
          pendingOperatorActionCount: 1,
          activeProviderThreadId: "native-approval-3",
          updatedAt: T2,
        }),
        "t-settled": makeNavThread("t-settled", "proj-1", {
          title: "Villager Settled Thread",
          providerInstanceId: "codex-work",
          modelSelection: {
            instanceId: "codex-work",
            model: "gpt-5.4",
            options: [{ id: "reasoningEffort", value: "xhigh" }],
          },
          activeProviderThreadId: "native-settled-2",
          settledAt: T1,
          updatedAt: T1,
        }),
      },
    };

    useCockpitStore.setState({
      shell,
      activeThreadId: "t-approval",
      providers: [makeRailProvider("codex-work", "codex", "Codex Work", "ready")],
      uiPrefs: {
        showRawDelegationTools: false,
        streamWidth: "comfortable",
        sidebarCollapsed: false,
        settledShelfExpanded: true,
        showClaudeVillePortraits: true,
      },
    });

    const searchRef = createRef<HTMLInputElement>();
    await act(async () => {
      root.render(<NavRailWithContextMenu searchInputRef={searchRef} onStartDraft={vi.fn()} />);
      for (let i = 0; i < 6; i += 1) {
        await Promise.resolve();
      }
    });

    // Active ThreadCard renders 28x28 left-anchored AgentPortrait with status pip and URL params.
    const activeCard = container.querySelector<HTMLElement>('[data-thread-card="t-active"]')!;
    const activePortrait = activeCard.querySelector<HTMLSpanElement>("[data-agent-portrait]")!;
    expect(activePortrait).not.toBeNull();
    expect(activePortrait.style.width).toBe("28px");
    expect(activePortrait.style.height).toBe("28px");
    const activeStatusDot = activePortrait.querySelector<HTMLSpanElement>(
      "[data-agent-portrait-status]",
    )!;
    expect(activeStatusDot).not.toBeNull();
    expect(activeStatusDot.getAttribute("data-status-active")).toBe("true");
    expect(activeStatusDot.className).toContain("ring-[var(--row-bg)]");
    expect(activeStatusDot.style.backgroundColor).toBe("var(--status-working)");

    const activePreload = activePortrait.querySelector<HTMLImageElement>("img.hidden")!;
    expect(activePreload).not.toBeNull();
    const activeUrl = new URL(activePreload.getAttribute("src")!, "http://127.0.0.1");
    expect(activeUrl.pathname).toBe("/api/claudeville/portrait");
    expect(activeUrl.searchParams.get("provider")).toBe("claudeAgent");
    expect(activeUrl.searchParams.get("model")).toBe("claude-opus-4-6");
    expect(activeUrl.searchParams.get("effort")).toBe("max");
    expect(activeUrl.searchParams.get("project")).toBe("proj-1");
    expect(activeUrl.searchParams.get("chiefOfStaffScope")).toBeNull();
    expect(activeUrl.searchParams.get("threadId")).toBe("t-active");
    expect(activeUrl.searchParams.get("nativeSessionId")).toBeNull();
    expect(activeUrl.searchParams.get("size")).toBe("32");
    expect(activeUrl.searchParams.get("v")).toBe("v9");

    // Redundant bottom-right current ProviderIcon is already hidden while preloading (only portrait fallback + prior provider exist), avoiding duplicate icons & reflow.
    expect(activeCard.querySelectorAll('svg[data-provider-icon="claude"]')).toHaveLength(1);
    expect(activePortrait.querySelectorAll('svg[data-provider-icon="claude"]')).toHaveLength(1);
    expect(activeCard.querySelectorAll('svg[data-provider-icon="codex"]')).toHaveLength(1);

    // Once active portrait loads, portrait swaps to <img> cleanly while prior provider stays.
    act(() => {
      activePreload.dispatchEvent(new Event("load"));
    });
    expect(activePortrait.getAttribute("data-agent-portrait")).toBe("ready");
    expect(activeCard.querySelectorAll('svg[data-provider-icon="claude"]')).toHaveLength(0);
    expect(activeCard.querySelectorAll('svg[data-provider-icon="codex"]')).toHaveLength(1);

    // SettledThreadRow renders 20x20 dimmed AgentPortrait using driver kind (codex-work -> codex) and keeps inline ProjectFavicon on line 2.
    const settledRow = container.querySelector<HTMLElement>(
      '[data-settled-thread-row="t-settled"]',
    )!;
    const settledPortrait = settledRow.querySelector<HTMLSpanElement>("[data-agent-portrait]")!;
    expect(settledPortrait).not.toBeNull();
    expect(settledPortrait.style.width).toBe("20px");
    expect(settledPortrait.style.height).toBe("20px");
    expect(settledPortrait.className).toContain("opacity-65");
    expect(settledRow.querySelector('[data-slot="project-favicon"]')).not.toBeNull();

    const settledPreload = settledPortrait.querySelector<HTMLImageElement>("img.hidden")!;
    const settledUrl = new URL(settledPreload.getAttribute("src")!, "http://127.0.0.1");
    expect(settledUrl.searchParams.get("provider")).toBe("codex");
    expect(settledUrl.searchParams.get("model")).toBe("gpt-5.4");
    expect(settledUrl.searchParams.get("effort")).toBe("xhigh");
    expect(settledUrl.searchParams.get("project")).toBe("proj-1");
    expect(settledUrl.searchParams.get("threadId")).toBe("t-settled");
    expect(settledUrl.searchParams.get("nativeSessionId")).toBeNull();
    expect(settledUrl.searchParams.get("v")).toBe("v9");

    act(() => {
      settledPreload.dispatchEvent(new Event("load"));
    });
    expect(settledPortrait.getAttribute("data-agent-portrait")).toBe("ready");
    expect(settledRow.querySelectorAll("[data-provider-icon]")).toHaveLength(0);

    // Selected approval card extracts thought_level and renders full-opacity needs-you status pip ringed with the opaque row fill.
    const approvalCard = container.querySelector<HTMLElement>('[data-thread-card="t-approval"]')!;
    const approvalPortrait = approvalCard.querySelector<HTMLSpanElement>("[data-agent-portrait]")!;
    const approvalDot = approvalPortrait.querySelector<HTMLSpanElement>(
      "[data-agent-portrait-status]",
    )!;
    expect(approvalDot.style.backgroundColor).toBe("var(--status-needs-you)");
    expect(approvalDot.style.opacity).toBe("1");
    expect(approvalDot.getAttribute("data-status-active")).toBe("true");
    expect(approvalDot.className).toContain("ring-[var(--row-bg)]");
    expect(approvalCard.dataset.selected).toBe("true");
    expect(approvalCard.dataset.tone).toBe("needs");
    const approvalPreload = approvalPortrait.querySelector<HTMLImageElement>("img.hidden")!;
    const approvalUrl = new URL(approvalPreload.getAttribute("src")!, "http://127.0.0.1");
    expect(approvalUrl.searchParams.get("effort")).toBe("high");
    expect(approvalUrl.searchParams.get("project")).toBe("proj-1");
    expect(approvalUrl.searchParams.get("nativeSessionId")).toBeNull();

    // Right-click directly on active portrait opens the identical thread context menu.
    const ctxEvent = new MouseEvent("contextmenu", {
      bubbles: true,
      cancelable: true,
      clientX: 48,
      clientY: 72,
    });
    act(() => {
      activePortrait.dispatchEvent(ctxEvent);
    });
    expect(ctxEvent.defaultPrevented).toBe(true);
    const menu = container.querySelector<HTMLElement>('[data-context-menu="primary"]');
    expect(menu).not.toBeNull();
    expect(menu?.textContent).toContain("Rename thread");
    expect(menu?.textContent).toContain("Settle");
    act(() => {
      closeContextMenu();
    });

    // Disabling showClaudeVillePortraits reverts cleanly to classic ProviderIcon layout.
    act(() => {
      useCockpitStore.getState().setShowClaudeVillePortraits(false);
    });
    expect(container.querySelectorAll("[data-agent-portrait]")).toHaveLength(0);
    expect(activeCard.querySelectorAll('svg[data-provider-icon="claude"]')).toHaveLength(1);
    expect(settledRow.querySelectorAll('svg[data-provider-icon="codex"]')).toHaveLength(1);
  });

  it("forwards chiefOfStaffScope and project slugs across active cards, collapsed spine, and settled rows without internal activeProviderThreadId", async () => {
    resetClaudeVillePortraitCacheForTest();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ available: true, assetVersion: "v15" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

    const shell = {
      ...createInitialShellState(),
      synchronized: true,
      projectsById: {
        "proj-hq": makeNamedProject("proj-hq", "hq", {
          workspaceRoot: "/home/user/git/hq",
        }),
        "proj-cv": makeNamedProject("proj-cv", "ClaudeVille", {
          workspaceRoot: "/home/user/git/claude-ville",
        }),
        "proj-pw": makeNamedProject("proj-pw", "Pharos Watch", {
          workspaceRoot: "/home/user/git/pharos-watch",
        }),
      },
      threadsById: {
        "t-roger": makeNavThread("t-roger", "proj-hq", {
          title: "ROGER",
          chiefOfStaffScope: "global",
          providerInstanceId: "antigravity",
          modelSelection: {
            instanceId: "antigravity",
            model: "gemini-4-neon",
            options: [{ id: "thought_level", value: "xhigh" }],
          },
          activeProviderThreadId: "provider-thread:provider:antigravity:internal-1",
          updatedAt: T3,
        }),
        "t-cos-cv": makeNavThread("t-cos-cv", "proj-cv", {
          title: "CoS-CLAUDEVILLE",
          chiefOfStaffScope: "project",
          providerInstanceId: "antigravity",
          modelSelection: { instanceId: "antigravity", model: "gemini-4-neon" },
          activeProviderThreadId: "provider-thread:provider:antigravity:internal-2",
          updatedAt: T2,
        }),
        "t-cos-pw-settled": makeNavThread("t-cos-pw-settled", "proj-pw", {
          title: "CoS-PHAROS-WATCH",
          chiefOfStaffScope: "project",
          providerInstanceId: "antigravity",
          modelSelection: { instanceId: "antigravity", model: "gemini-4-neon" },
          activeProviderThreadId: "provider-thread:provider:antigravity:internal-3",
          settledAt: T1,
          updatedAt: T1,
        }),
      },
    };

    useCockpitStore.setState({
      shell,
      activeThreadId: "t-roger",
      uiPrefs: {
        showRawDelegationTools: false,
        streamWidth: "comfortable",
        sidebarCollapsed: false,
        settledShelfExpanded: true,
        showClaudeVillePortraits: true,
      },
    });

    const searchRef = createRef<HTMLInputElement>();
    const renderRail = async (collapsed: boolean) => {
      await act(async () => {
        root.render(
          <NavRailWithContextMenu
            collapsed={collapsed}
            searchInputRef={searchRef}
            onStartDraft={vi.fn()}
          />,
        );
        for (let i = 0; i < 6; i += 1) {
          await Promise.resolve();
        }
      });
    };

    await renderRail(false);

    const readPortraitUrl = (selector: string) => {
      const img = container.querySelector<HTMLImageElement>(
        `${selector} [data-agent-portrait] img`,
      );
      expect(img, selector).not.toBeNull();
      return new URL(img!.getAttribute("src")!, "http://127.0.0.1");
    };

    const rogerUrl = readPortraitUrl('[data-thread-card="t-roger"]');
    expect(rogerUrl.searchParams.get("chiefOfStaffScope")).toBe("global");
    expect(rogerUrl.searchParams.get("project")).toBe("hq");
    expect(rogerUrl.searchParams.get("threadId")).toBe("t-roger");
    expect(rogerUrl.searchParams.get("nativeSessionId")).toBeNull();

    const cvUrl = readPortraitUrl('[data-thread-card="t-cos-cv"]');
    expect(cvUrl.searchParams.get("chiefOfStaffScope")).toBe("project");
    expect(cvUrl.searchParams.get("project")).toBe("claude-ville");
    expect(cvUrl.searchParams.get("nativeSessionId")).toBeNull();

    const settledPwUrl = readPortraitUrl('[data-settled-thread-row="t-cos-pw-settled"]');
    expect(settledPwUrl.searchParams.get("chiefOfStaffScope")).toBe("project");
    expect(settledPwUrl.searchParams.get("project")).toBe("pharos-watch");
    expect(settledPwUrl.searchParams.get("nativeSessionId")).toBeNull();

    // Collapsed spine renders NavSpineReticle with the same CoS scope and project slug.
    await renderRail(true);
    const spineRogerUrl = readPortraitUrl('[data-nav-spine-item="t-roger"]');
    expect(spineRogerUrl.searchParams.get("chiefOfStaffScope")).toBe("global");
    expect(spineRogerUrl.searchParams.get("project")).toBe("hq");
    expect(spineRogerUrl.searchParams.get("nativeSessionId")).toBeNull();

    const spineCvUrl = readPortraitUrl('[data-nav-spine-item="t-cos-cv"]');
    expect(spineCvUrl.searchParams.get("chiefOfStaffScope")).toBe("project");
    expect(spineCvUrl.searchParams.get("project")).toBe("claude-ville");
    expect(spineCvUrl.searchParams.get("nativeSessionId")).toBeNull();
  });

  it("initializes CommandPalette selection to the first enabled item on query change and skips disabled rows with Enter and Arrow keys", () => {
    const selectThread = vi.fn();
    const setCommandPaletteOpen = vi.fn();

    const shell = {
      ...createInitialShellState(),
      synchronized: true,
      projectsById: {
        "proj-1": makeNamedProject("proj-1", "Hobotnica"),
      },
      threadsById: {
        "t-fleet-1": makeNavThread("t-fleet-1", "proj-1", {
          title: "Fleet Diagnostics Alpha",
          updatedAt: T3,
        }),
        "t-fleet-2": makeNavThread("t-fleet-2", "proj-1", {
          title: "Fleet Diagnostics Beta",
          updatedAt: T2,
        }),
      },
    };

    useCockpitStore.setState({
      shell,
      activeThreadId: null,
      commandPaletteOpen: true,
      selectThread,
      setCommandPaletteOpen,
    });

    act(() => {
      root.render(<CommandPalette onStartDraft={vi.fn()} />);
    });

    const listbox = container.querySelector<HTMLElement>('[role="listbox"]')!;
    expect(listbox.className).toContain("overflow-x-hidden");
    expect(listbox.className).toContain("overflow-y-auto");

    const input = container.querySelector<HTMLInputElement>(
      'input[aria-label="Search commands and threads"]',
    )!;
    // Typing "fleet" puts disabled "Toggle Fleet Rail" at index 0, followed by enabled thread rows.
    act(() => {
      setNativeInputValue(input, "fleet");
    });

    const options = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="option"]'));
    expect(options[0]?.disabled).toBe(true);
    expect(options[0]?.textContent).toContain("Toggle Fleet Rail");
    expect(options[0]?.getAttribute("aria-selected")).toBe("false");
    expect(options[1]?.getAttribute("aria-selected")).toBe("true");
    expect(options[1]?.textContent).toContain("Fleet Diagnostics Alpha");

    // ArrowDown moves immediately to the next enabled item (index 2), and ArrowDown again wraps past disabled index 0 back to index 1.
    act(() => {
      input.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }),
      );
    });
    expect(options[2]?.getAttribute("aria-selected")).toBe("true");

    act(() => {
      input.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }),
      );
    });
    expect(options[1]?.getAttribute("aria-selected")).toBe("true");

    // ArrowUp wraps past disabled index 0 to index 2.
    act(() => {
      input.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true, cancelable: true }),
      );
    });
    expect(options[2]?.getAttribute("aria-selected")).toBe("true");

    // Pressing Enter runs the highlighted enabled item instead of no-oping.
    act(() => {
      input.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
      );
    });
    expect(selectThread).toHaveBeenCalledWith("t-fleet-2");
    expect(setCommandPaletteOpen).toHaveBeenCalledWith(false);
  });

  it("reorders active threads via mouse drag-and-drop without switching active thread, and supports Escape cancel", async () => {
    const dispatched: Array<unknown> = [];
    const dispatchCommand = vi.fn(async (command: unknown) => {
      dispatched.push(command);
      return { sequence: dispatched.length };
    });
    const selectThread = vi.fn();

    const mockCardRects = (topStart: number) => mockActiveCardRects(container, topStart);

    const shell = {
      ...createInitialShellState(),
      synchronized: true,
      projectsById: {
        "proj-1": makeNamedProject("proj-1", "Hobotnica"),
      },
      threadsById: {
        "t-act-1": makeNavThread("t-act-1", "proj-1", {
          title: "Active 1",
          activeOrderKey: "eb",
          createdAt: T3,
        }),
        "t-act-2": makeNavThread("t-act-2", "proj-1", {
          title: "Active 2",
          activeOrderKey: "mb",
          createdAt: T2,
        }),
        "t-act-3": makeNavThread("t-act-3", "proj-1", {
          title: "Active 3",
          activeOrderKey: "tb",
          createdAt: T1,
        }),
      },
    };

    useCockpitStore.setState({
      shell,
      activeThreadId: "t-act-1",
      dispatchCommand: dispatchCommand as never,
      selectThread: selectThread as never,
    });

    const searchRef = createRef<HTMLInputElement>();
    act(() => {
      root.render(<NavRail searchInputRef={searchRef} onStartDraft={vi.fn()} />);
    });

    // 1. Drag Active 3 above Active 1.
    const activeCards = mockCardRects(200);
    const act3Card = activeCards[2]!;
    expect(act3Card.dataset.threadCard).toBe("t-act-3");

    act(() => {
      act3Card.dispatchEvent(makePointerEvent("pointerdown", { clientX: 80, clientY: 350 }));
      window.dispatchEvent(makePointerEvent("pointermove", { clientX: 80, clientY: 210 }));
    });

    expect(act3Card.dataset.threadDragging).toBe("true");
    expect(activeCards[0]?.dataset.threadDropIndicator).toBe("before");

    await act(async () => {
      window.dispatchEvent(makePointerEvent("pointerup", { clientX: 80, clientY: 210 }));
      // Synthetic trailing click right after drag release must be suppressed.
      act3Card.querySelector("button")!.click();
      await Promise.resolve();
    });

    expect(selectThread).not.toHaveBeenCalled();
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]).toMatchObject({
      type: "thread.active.reorder",
      threadId: "t-act-3",
    });
    const reorderKey = (dispatched[0] as { readonly orderKey: string }).orderKey;
    expect(reorderKey < "eb").toBe(true);

    // Optimistic reorder renders Active 3 first immediately, before the server stream echoes back.
    const activeSection = container.querySelector<HTMLElement>('[data-thread-section="active"]')!;
    expect(
      Array.from(activeSection.querySelectorAll<HTMLElement>("[data-thread-card]")).map(
        (el) => el.dataset.threadCard,
      ),
    ).toEqual(["t-act-3", "t-act-1", "t-act-2"]);

    // 2. Pressing Escape mid-drag cancels without dispatching commands.
    dispatched.length = 0;
    const activeCardsAfter = mockCardRects(200);
    act(() => {
      activeCardsAfter[2]!.dispatchEvent(
        makePointerEvent("pointerdown", { clientX: 80, clientY: 350 }),
      );
      window.dispatchEvent(makePointerEvent("pointermove", { clientX: 80, clientY: 210 }));
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      window.dispatchEvent(makePointerEvent("pointerup", { clientX: 80, clientY: 210 }));
    });
    expect(dispatched).toEqual([]);

    // 3. Normal click (< 5px movement) selects the thread; rows offer no Pin button.
    act(() => {
      const btn = activeCardsAfter[1]!.querySelector<HTMLButtonElement>("button")!;
      btn.dispatchEvent(makePointerEvent("pointerdown", { clientX: 80, clientY: 270 }));
      window.dispatchEvent(makePointerEvent("pointerup", { clientX: 81, clientY: 271 }));
      btn.click();
    });
    expect(selectThread).toHaveBeenCalledWith("t-act-1");
    expect(activeCardsAfter[1]!.querySelector('button[aria-label="Pin thread"]')).toBeNull();
    expect(dispatched).toEqual([]);
  });

  it("drops dead chrome: no empty meta row on bare portrait cards and no project labels inside a project scope", async () => {
    resetClaudeVillePortraitCacheForTest();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ available: true, assetVersion: "v9" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    useCockpitStore.setState({
      shell: {
        ...createInitialShellState(),
        synchronized: true,
        projectsById: { "proj-1": makeNamedProject("proj-1", "Hobotnica") },
        threadsById: {
          "t-bare": makeNavThread("t-bare", "proj-1", {
            title: "Bare",
            branch: null,
            updatedAt: T3,
          }),
          "t-branch": makeNavThread("t-branch", "proj-1", { title: "Branchy", updatedAt: T2 }),
          "t-settled": makeNavThread("t-settled", "proj-1", { title: "Done", settledAt: T1 }),
        },
      },
      uiPrefs: {
        showRawDelegationTools: false,
        streamWidth: "comfortable",
        sidebarCollapsed: false,
        settledShelfExpanded: true,
        showClaudeVillePortraits: true,
      },
    });

    const searchRef = createRef<HTMLInputElement>();
    await act(async () => {
      root.render(<NavRail searchInputRef={searchRef} onStartDraft={vi.fn()} />);
      for (let i = 0; i < 6; i += 1) {
        await Promise.resolve();
      }
    });

    const bareCard = container.querySelector<HTMLElement>('[data-thread-card="t-bare"]')!;
    const branchCard = container.querySelector<HTMLElement>('[data-thread-card="t-branch"]')!;
    expect(bareCard.querySelector("[data-agent-portrait]")).not.toBeNull();
    // Portrait cards with no branch / PR / agents / prior providers collapse to two lines.
    expect(bareCard.querySelector(".nav-thread-meta")).toBeNull();
    expect(branchCard.querySelector(".nav-thread-meta")?.textContent).toContain("main");

    // Unscoped: project labels identify each row.
    expect(bareCard.textContent).toContain("Hobotnica");
    const settledRow = () =>
      container.querySelector<HTMLElement>('[data-settled-thread-row="t-settled"]')!;
    expect(settledRow().textContent).toContain("Hobotnica");

    // Scoped to the project: the filter chip already names it, so rows drop the label.
    act(() => {
      useCockpitStore.getState().setSelectedProjectFilterId("proj-1");
    });
    const chip = container.querySelector('[data-active-project-filter-chip="true"]');
    expect(chip?.textContent).toContain("Hobotnica");
    const scopedBare = container.querySelector<HTMLElement>('[data-thread-card="t-bare"]')!;
    expect(scopedBare.textContent).not.toContain("Hobotnica");
    expect(settledRow().textContent).not.toContain("Hobotnica");
  });

  it("offers keyboard Move to top / Move up / Move down for reorderable rows and hides Pin on settled rows", async () => {
    const dispatched: Array<{ readonly type: string; readonly [key: string]: unknown }> = [];
    const dispatchCommand = vi.fn(async (command: { readonly type: string }) => {
      dispatched.push(command);
      return { sequence: dispatched.length };
    });
    useCockpitStore.setState({
      shell: {
        ...createInitialShellState(),
        synchronized: true,
        projectsById: { "proj-1": makeNamedProject("proj-1", "Hobotnica") },
        threadsById: {
          "t-act-1": makeNavThread("t-act-1", "proj-1", {
            title: "Active 1",
            activeOrderKey: "eb",
          }),
          "t-act-2": makeNavThread("t-act-2", "proj-1", {
            title: "Active 2",
            activeOrderKey: "mb",
          }),
          "t-act-3": makeNavThread("t-act-3", "proj-1", {
            title: "Active 3",
            activeOrderKey: "tb",
          }),
          "t-settled": makeNavThread("t-settled", "proj-1", { title: "Old", settledAt: T1 }),
        },
      },
      uiPrefs: {
        showRawDelegationTools: false,
        streamWidth: "comfortable",
        sidebarCollapsed: false,
        settledShelfExpanded: true,
      },
      dispatchCommand: dispatchCommand as never,
    });

    const searchRef = createRef<HTMLInputElement>();
    act(() => {
      root.render(<NavRailWithContextMenu searchInputRef={searchRef} onStartDraft={vi.fn()} />);
    });

    const openRowMenu = (selector: string) => {
      const row = container.querySelector<HTMLElement>(selector)!;
      act(() => {
        // A real right-click press dismisses any open menu and focuses the row before contextmenu.
        closeContextMenu();
        row.querySelector<HTMLButtonElement>(":scope > button")?.focus();
        row.dispatchEvent(
          new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 }),
        );
      });
      return Array.from(
        container.querySelectorAll<HTMLButtonElement>(
          '[data-context-menu="primary"] [role^="menuitem"]',
        ),
      ).map((item) => item.textContent?.trim());
    };

    expect(openRowMenu('[data-thread-card="t-act-1"]')).not.toContain("Move up");
    expect(openRowMenu('[data-thread-card="t-act-1"]')).toContain("Move down");
    const lastLabels = openRowMenu('[data-thread-card="t-act-3"]');
    expect(lastLabels).toEqual(expect.arrayContaining(["Move to top", "Move up"]));
    expect(lastLabels).not.toContain("Move down");

    // Settled rows offer Move to active instead of reorder actions.
    const settledLabels = openRowMenu('[data-settled-thread-row="t-settled"]');
    expect(settledLabels).not.toContain("Pin thread");
    expect(settledLabels).toContain("Move to active");
    expect(settledLabels).not.toContain("Move up");

    // Move up on the middle row lands it between nothing and Active 1 (strictly before "eb").
    openRowMenu('[data-thread-card="t-act-2"]');
    const moveUp = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
    ).find((item) => item.textContent?.trim() === "Move up")!;
    await act(async () => {
      moveUp.click();
      await Promise.resolve();
    });
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]).toMatchObject({ type: "thread.active.reorder", threadId: "t-act-2" });
    expect((dispatched[0]!.orderKey as string) < "eb").toBe(true);
    const activeIds = () =>
      Array.from(
        container.querySelectorAll<HTMLElement>(
          '[data-thread-section="active"] [data-thread-card]',
        ),
      ).map((el) => el.dataset.threadCard);
    expect(activeIds()).toEqual(["t-act-2", "t-act-1", "t-act-3"]);

    // Move to top from the bottom row reads the optimistic order, not the pre-move one.
    dispatched.length = 0;
    openRowMenu('[data-thread-card="t-act-3"]');
    const moveTop = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
    ).find((item) => item.textContent?.trim() === "Move to top")!;
    await act(async () => {
      moveTop.click();
      await Promise.resolve();
    });
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]).toMatchObject({ type: "thread.active.reorder", threadId: "t-act-3" });
    expect(activeIds()).toEqual(["t-act-3", "t-act-2", "t-act-1"]);
  });

  describe("Chief of Staff rows", () => {
    const dispatchCommand = vi.fn();
    const cardIds = (scope: ParentNode = container) =>
      Array.from(scope.querySelectorAll<HTMLElement>("[data-thread-card]")).map(
        (el) => el.dataset.threadCard,
      );
    const card = (id: string) =>
      container.querySelector<HTMLElement>(`[data-thread-card="${id}"]`)!;
    const button = (scope: ParentNode, label: string) =>
      Array.from(scope.querySelectorAll<HTMLButtonElement>("button")).find(
        (item) => item.textContent?.trim() === label,
      )!;
    const render = (collapsed = false) =>
      act(() => {
        root.render(
          <NavRailWithContextMenu
            collapsed={collapsed}
            searchInputRef={createRef()}
            onStartDraft={vi.fn()}
          />,
        );
      });
    const seedThreads = (...threads: ReadonlyArray<ReturnType<typeof makeNavThread>>) =>
      useCockpitStore.setState((state) => ({
        shell: {
          ...state.shell,
          threadsById: Object.fromEntries(threads.map((thread) => [thread.id, thread])),
        },
      }));
    const groupByProject = () =>
      click(container.querySelector<HTMLElement>('[data-nav-group-toggle="true"]')!);
    const sectors = () =>
      Array.from(container.querySelectorAll<HTMLElement>("[data-project-sector]")).map((el) => [
        el.dataset.projectSector,
        cardIds(el),
      ]);
    /** Drags `id` onto the upper half of `targetId`. */
    const dragAbove = async (id: string, targetId: string) => {
      const cards = mockActiveCardRects(container, 200);
      const middle = (cardId: string) => 230 + cards.indexOf(card(cardId)) * 60;
      const [from, to] = [middle(id), middle(targetId) - 20];
      await act(async () => {
        card(id).dispatchEvent(makePointerEvent("pointerdown", { clientX: 80, clientY: from }));
        window.dispatchEvent(makePointerEvent("pointermove", { clientX: 80, clientY: to }));
        window.dispatchEvent(makePointerEvent("pointerup", { clientX: 80, clientY: to }));
        await Promise.resolve();
      });
    };
    const openMenu = (id: string) =>
      act(() => {
        closeContextMenu();
        card(id).dispatchEvent(
          new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 }),
        );
      });
    const click = (el: HTMLElement) => act(() => el.click());
    const tier = (kind: "global" | "pinned") =>
      container.querySelector<HTMLElement>(`[data-command-tier="${kind}"]`)!;
    const dividers = () =>
      Array.from(container.querySelectorAll<HTMLElement>("[data-command-divider]")).map(
        (el) => el.dataset.commandDivider,
      );
    const makeChief = (
      id: string,
      projectId: string,
      scope: "project" | "global",
      overrides: Parameters<typeof makeNavThread>[2] = {},
    ) => makeNavThread(id, projectId, { chiefOfStaffScope: scope, ...overrides });
    const pill = (id: string) =>
      container.querySelector<HTMLButtonElement>(`[data-mission-pill="${id}"]`);
    const missionChip = () =>
      container.querySelector<HTMLElement>("[data-active-mission-filter-chip]");
    const related = () =>
      Array.from(container.querySelectorAll<HTMLElement>("[data-lineage-related]"))
        .map(
          (el) => el.dataset.threadCard ?? el.dataset.settledThreadRow ?? el.dataset.navSpineItem,
        )
        .toSorted();
    /** A Global Chief of Staff in Beta with missions in both projects, plus unrelated threads. */
    const seedMissions = () => {
      const launchedByThreadId = "global";
      seedThreads(
        makeChief("global", "proj-b", "global", { title: "Fleet command" }),
        makeChief("a-chief", "proj-a", "project", { title: "Alpha lead" }),
        makeNavThread("m-live", "proj-a", {
          title: "Live mission",
          launchedByThreadId,
          createdAt: T3,
          status: "running",
          activityRunStatus: "running",
        }),
        makeNavThread("m-wait", "proj-b", {
          title: "Blocked mission",
          launchedByThreadId,
          createdAt: T2,
          pendingOperatorActionCount: 1,
          pendingRuntimeRequest: { id: "req-1", kind: "command", createdAt: T1 },
        }),
        makeNavThread("other", "proj-a", { title: "Unrelated", createdAt: T1 }),
      );
    };

    const hover = (el: Element) =>
      act(() => {
        el.dispatchEvent(new MouseEvent("pointerover", { bubbles: true }));
      });
    const originOf = (id: string) =>
      card(id).querySelector("[data-mission-origin]")?.getAttribute("aria-label") ?? null;
    /** A Global Chief of Staff that launched one thread and watches three others. */
    const seedWatches = () => {
      const watching = (...targets: ReadonlyArray<string>) => ({
        activeThreadWatches: targets.map((targetThreadId) => ({
          watchId: `watch-${targetThreadId}`,
          targetThreadId,
        })),
      });
      const running = { status: "running", activityRunStatus: "running" } as const;
      seedThreads(
        makeChief("global", "proj-b", "global", {
          title: "Fleet command",
          ...watching("a-chief", "manual", "a-mission", "unloaded"),
        }),
        makeChief("a-chief", "proj-a", "project", { title: "Alpha lead", ...running }),
        makeNavThread("launched", "proj-b", {
          launchedByThreadId: "global",
          createdAt: T3,
          ...running,
        }),
        makeNavThread("manual", "proj-a", { createdAt: T2 }),
        makeNavThread("a-mission", "proj-a", { launchedByThreadId: "a-chief", createdAt: T1 }),
        // A watcher without the role links on hover, but names no origin.
        makeNavThread("peer", "proj-a", { createdAt: T0, ...watching("other") }),
        makeNavThread("other", "proj-a", { createdAt: T0 }),
      );
    };

    beforeEach(() => {
      window.localStorage.removeItem("hobotnica.cockpit.v1.navGroupByProject");
      dispatchCommand.mockReset().mockResolvedValue({ sequence: 1 });
      useCockpitStore.setState({
        shell: {
          ...createInitialShellState(),
          synchronized: true,
          projectsById: {
            "proj-a": makeNamedProject("proj-a", "Alpha"),
            "proj-b": makeNamedProject("proj-b", "Beta"),
          },
          threadsById: {
            "a-1": makeNavThread("a-1", "proj-a", { title: "Alpha One", activeOrderKey: "eb" }),
            "b-1": makeNavThread("b-1", "proj-b", { title: "Beta One", activeOrderKey: "hb" }),
            "a-2": makeNavThread("a-2", "proj-a", { title: "Alpha Two", activeOrderKey: "mb" }),
            "b-chief": makeNavThread("b-chief", "proj-b", {
              title: "Beta Chief",
              activeOrderKey: "tb",
              chiefOfStaffScope: "project",
            }),
          },
        },
        dispatchCommand: dispatchCommand as never,
      });
    });

    afterEach(() => {
      window.localStorage.removeItem("hobotnica.cockpit.v1.navGroupByProject");
    });

    it("pins the row inside its project without reordering project sectors", () => {
      render();
      expect(cardIds()).toEqual(["b-chief", "a-1", "b-1", "a-2"]);
      groupByProject();
      expect(sectors()).toEqual([
        ["proj-a", ["a-1", "a-2"]],
        ["proj-b", ["b-chief", "b-1"]],
      ]);
      act(() => useCockpitStore.getState().setSelectedProjectFilterId("proj-b"));
      expect(cardIds()).toEqual(["b-chief", "b-1"]);
    });

    it.each([
      ["unkeyed", [undefined, undefined, undefined]],
      ["keyed", ["eb", "hb", "mb"]],
    ])("keeps All Projects pins in place when %s threads are reordered", async (_, keys) => {
      const [first, second, third] = keys.map((key) => (key ? { activeOrderKey: key } : {}));
      seedThreads(
        makeNavThread("global", "proj-b", { createdAt: T0, chiefOfStaffScope: "global" }),
        makeNavThread("a-chief", "proj-a", { createdAt: T2, chiefOfStaffScope: "project" }),
        makeNavThread("b-chief", "proj-b", { activeOrderKey: "jb", chiefOfStaffScope: "project" }),
        makeNavThread("one", "proj-a", { createdAt: T3, ...first }),
        makeNavThread("two", "proj-b", { createdAt: T2, ...second }),
        makeNavThread("three", "proj-a", { createdAt: T1, ...third }),
      );
      render();
      const pinned = ["global", "a-chief", "b-chief"];
      expect(cardIds()).toEqual([...pinned, "one", "two", "three"]);

      await dragAbove("three", "two");
      expect(cardIds()).toEqual([...pinned, "one", "three", "two"]);
      // The drop swallows the next click unless a new press comes first.
      window.dispatchEvent(makePointerEvent("pointerdown", { clientX: 80, clientY: 0, button: 2 }));
      openMenu("two");
      await act(async () => button(container, "Move to top").click());
      expect(cardIds()).toEqual([...pinned, "two", "one", "three"]);
      const moved = dispatchCommand.mock.calls.map(([command]) => command.threadId);
      expect(moved.filter((id) => pinned.includes(id))).toEqual([]);
    });

    it("keeps sector order when a reorder keys threads around an unkeyed project role", async () => {
      seedThreads(
        makeNavThread("b1", "proj-b", { createdAt: T3 }),
        makeNavThread("b2", "proj-b", { createdAt: T2 }),
        makeNavThread("cosA", "proj-a", { createdAt: T1, chiefOfStaffScope: "project" }),
        makeNavThread("a1", "proj-a", { createdAt: T0 }),
      );
      render();
      groupByProject();
      expect(sectors()).toEqual([
        ["proj-b", ["b1", "b2"]],
        ["proj-a", ["cosA", "a1"]],
      ]);
      await dragAbove("b2", "b1");
      expect(dispatchCommand).toHaveBeenCalled();
      expect(sectors()).toEqual([
        ["proj-b", ["b2", "b1"]],
        ["proj-a", ["cosA", "a1"]],
      ]);
    });

    it("lifts the global role above all sectors and keeps role-only sectors last by project title", () => {
      useCockpitStore.setState((state) => ({
        shell: {
          ...state.shell,
          projectsById: {
            ...state.shell.projectsById,
            "proj-c": makeNamedProject("proj-c", "Aardvark"),
            "proj-d": makeNamedProject("proj-d", "Delta"),
          },
        },
      }));
      seedThreads(
        makeNavThread("b-chief", "proj-b", { createdAt: T3, chiefOfStaffScope: "project" }),
        makeNavThread("c-chief", "proj-c", { createdAt: T1, chiefOfStaffScope: "project" }),
        makeNavThread("a1", "proj-a", { createdAt: T2 }),
        makeNavThread("d-chief", "proj-d", { createdAt: T3, chiefOfStaffScope: "project" }),
        makeNavThread("d-global", "proj-d", { createdAt: T0, chiefOfStaffScope: "global" }),
      );
      render();
      groupByProject();
      expect(cardIds(tier("global"))).toEqual(["d-global"]);
      expect(cardIds()[0]).toBe("d-global");
      expect(sectors()).toEqual([
        ["proj-a", ["a1"]],
        ["proj-c", ["c-chief"]],
        ["proj-b", ["b-chief"]],
        ["proj-d", ["d-chief"]],
      ]);
    });

    it("separates the command tier from other threads only when both exist", () => {
      const sectionHeaders = () =>
        Array.from(container.querySelectorAll<HTMLElement>("[data-nav-section-header]")).map(
          (el) => el.dataset.navSectionHeader,
        );
      const sectionCount = (name: "chief-of-staff" | "sessions") =>
        container.querySelector<HTMLElement>(
          `[data-nav-section-header="${name}"] .nav-section-count`,
        )?.textContent ?? null;
      render();
      expect(cardIds(tier("pinned"))).toEqual(["b-chief"]);
      expect(sectionHeaders()).toEqual(["chief-of-staff", "sessions"]);
      expect(sectionCount("chief-of-staff")).toBe("1");
      expect(sectionCount("sessions")).toBe("3");
      expect(
        container.querySelector('[data-nav-section-header="chief-of-staff"]')?.textContent,
      ).toContain("Chief of Staff");
      expect(
        container.querySelector('[data-nav-section-header="sessions"]')?.textContent,
      ).toContain("Sessions");
      const chiefHeaderId = container.querySelector(
        '[data-nav-section-header="chief-of-staff"]',
      )?.id;
      const sessionsHeaderId = container.querySelector('[data-nav-section-header="sessions"]')?.id;
      expect(tier("pinned").getAttribute("role")).toBe("group");
      expect(tier("pinned").getAttribute("aria-labelledby")).toBe(chiefHeaderId);
      const sessionsGroup = container.querySelector<HTMLElement>('[data-sessions-group="true"]')!;
      expect(sessionsGroup.getAttribute("role")).toBe("group");
      expect(sessionsGroup.getAttribute("aria-labelledby")).toBe(sessionsHeaderId);
      expect(cardIds(sessionsGroup)).toEqual(["a-1", "b-1", "a-2"]);
      expect(dividers()).toEqual(["rail"]);

      groupByProject();
      expect(tier("global")).toBeNull();
      expect(sectionHeaders()).toEqual([]);
      expect(container.querySelector('[data-sessions-group="true"]')).toBeNull();
      expect(dividers()).toEqual(["sector"]);

      // Global CoS in grouped mode gets the Chief of Staff header above sectors, with no Sessions header or count.
      act(() =>
        seedThreads(
          makeChief("global", "proj-b", "global"),
          makeChief("b-chief", "proj-b", "project"),
          makeNavThread("a-1", "proj-a"),
        ),
      );
      expect(cardIds(tier("global"))).toEqual(["global"]);
      expect(sectionHeaders()).toEqual(["chief-of-staff"]);
      expect(sectionCount("chief-of-staff")).toBeNull();
      expect(dividers()).toEqual([]);

      act(() => seedThreads(makeChief("b-chief", "proj-b", "project")));
      expect(sectionHeaders()).toEqual([]);
      expect(dividers()).toEqual([]);
      groupByProject();
      expect(cardIds(tier("pinned"))).toEqual(["b-chief"]);
      expect(sectionHeaders()).toEqual(["chief-of-staff"]);
      expect(sectionCount("chief-of-staff")).toBe("1");
      expect(dividers()).toEqual([]);

      // Zero CoS threads: zero extra section chrome.
      act(() => seedThreads(makeNavThread("a-1", "proj-a")));
      expect(tier("pinned")).toBeNull();
      expect(sectionHeaders()).toEqual([]);
      expect(container.querySelector('[data-sessions-group="true"]')).toBeNull();
      expect(dividers()).toEqual([]);
    });

    it("keeps a foreign Global Chief of Staff pinned under a project filter with its own project named", () => {
      const sectionHeaders = () =>
        Array.from(container.querySelectorAll<HTMLElement>("[data-nav-section-header]")).map(
          (el) => el.dataset.navSectionHeader,
        );
      seedThreads(
        makeChief("global", "proj-b", "global"),
        makeChief("a-chief", "proj-a", "project"),
        makeNavThread("a-1", "proj-a"),
      );
      act(() => useCockpitStore.getState().setSelectedProjectFilterId("proj-a"));
      render();
      expect(cardIds()).toEqual(["global", "a-chief", "a-1"]);
      expect(sectionHeaders()).toEqual(["chief-of-staff", "sessions"]);
      expect(
        container.querySelector('[data-nav-section-header="chief-of-staff"] .nav-section-count')
          ?.textContent,
      ).toBe("2");
      expect(
        container.querySelector('[data-nav-section-header="sessions"] .nav-section-count')
          ?.textContent,
      ).toBe("1");
      const projectOf = (id: string) =>
        card(id).querySelector("[data-thread-project]")?.textContent;
      expect(projectOf("global")).toBe("Beta");
      expect(projectOf("a-1")).toBeUndefined();
      expect(container.textContent).not.toContain("No active threads in Alpha");

      act(() => seedThreads(makeChief("global", "proj-b", "global")));
      expect(cardIds()).toEqual(["global"]);
      expect(sectionHeaders()).toEqual(["chief-of-staff"]);
      expect(container.textContent).toContain("No active threads in Alpha");
    });

    it("hides section headers when a search query matches only regular threads", () => {
      render();
      const input = container.querySelector<HTMLInputElement>("input")!;
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
          input,
          "Alpha One",
        );
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      expect(cardIds()).toEqual(["a-1"]);
      expect(container.querySelectorAll("[data-nav-section-header]")).toHaveLength(0);
      expect(dividers()).toEqual([]);
    });

    it("routes remote active Chief of Staff search hits into the Chief of Staff tier above Sessions", async () => {
      vi.useFakeTimers();
      try {
        const selectThread = vi.fn();
        const remoteGlobal = makeChief("remote-global", "proj-b", "global", {
          title: "Headquarters",
        });
        const localProjectChief = makeChief("b-chief", "proj-b", "project", {
          title: "Needle Project Lead",
        });
        const remoteRegular = makeNavThread("remote-reg", "proj-a", {
          title: "Regular Session",
        });
        const searchThreads = vi
          .fn()
          .mockResolvedValueOnce({
            matches: [
              {
                threadId: remoteGlobal.id,
                snippet: "found needle in global message body",
                messageCreatedAt: T3,
              },
            ],
            threads: [],
            incomplete: false,
            nextCursor: null,
          })
          .mockResolvedValueOnce({
            matches: [
              {
                threadId: remoteGlobal.id,
                snippet: "only remote global hit",
                messageCreatedAt: T3,
              },
              {
                threadId: remoteRegular.id,
                snippet: "remote regular hit",
                messageCreatedAt: T2,
              },
            ],
            threads: [],
            incomplete: false,
            nextCursor: null,
          });
        useCockpitStore.setState((state) => ({
          shell: {
            ...state.shell,
            threadsById: {
              [remoteGlobal.id]: remoteGlobal,
              [localProjectChief.id]: localProjectChief,
              [remoteRegular.id]: remoteRegular,
            },
          },
          searchThreads: searchThreads as never,
          selectThread: selectThread as never,
        }));
        render();

        const input = container.querySelector<HTMLInputElement>("input")!;
        const search = async (value: string) => {
          act(() => {
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
              input,
              value,
            );
            input.dispatchEvent(new Event("input", { bubbles: true }));
          });
          await act(async () => {
            vi.advanceTimersByTime(220);
            await Promise.resolve();
            await Promise.resolve();
          });
        };

        await search("Needle");
        // Remote Global CoS + local Project CoS both sit inside Chief of Staff (Global first), with no Sessions header.
        const tierOrder = Array.from(
          tier("pinned").querySelectorAll<HTMLElement>(
            "[data-thread-card],[data-remote-active-row]",
          ),
        ).map((el) => el.dataset.threadCard ?? el.dataset.remoteActiveRow);
        expect(tierOrder).toEqual(["remote-global", "b-chief"]);
        expect(
          container.querySelector('[data-nav-section-header="chief-of-staff"] .nav-section-count')
            ?.textContent,
        ).toBe("2");
        expect(container.querySelector('[data-nav-section-header="sessions"]')).toBeNull();
        expect(dividers()).toEqual([]);

        act(() => {
          input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
        });
        expect(selectThread).toHaveBeenLastCalledWith("remote-global");

        // Remote-only matches split cleanly into Chief of Staff (1) + Sessions (1).
        await search("OnlyRemote");
        expect(
          tier("pinned").querySelector('[data-remote-active-row="remote-global"]'),
        ).not.toBeNull();
        expect(
          container.querySelector(
            '[data-sessions-group="true"] [data-remote-active-row="remote-reg"]',
          ),
        ).not.toBeNull();
        expect(
          container.querySelector('[data-nav-section-header="chief-of-staff"] .nav-section-count')
            ?.textContent,
        ).toBe("1");
        expect(
          container.querySelector('[data-nav-section-header="sessions"] .nav-section-count')
            ?.textContent,
        ).toBe("1");
        expect(dividers()).toEqual(["rail"]);
      } finally {
        vi.useRealTimers();
      }
    });

    it("keeps a project role on the spine when other threads overflow it", () => {
      seedThreads(
        ...Array.from({ length: 13 }, (_, index) =>
          makeNavThread(`t-${index}`, "proj-a", { activeOrderKey: `0${"bcdefghijklmn"[index]}` }),
        ),
        makeNavThread("b-chief", "proj-b", { createdAt: T0, chiefOfStaffScope: "project" }),
      );
      render(true);
      expect(container.querySelector('[data-nav-spine-item="b-chief"]')).not.toBeNull();
      expect(container.querySelector('[data-nav-spine-item="t-12"]')).toBeNull();
    });

    it("never drops a role or an open thread from an overflowing spine", () => {
      useCockpitStore.setState({
        activeThreadId: "t-12",
        workspace: {
          count: 2,
          focus: false,
          order: ["t-12", "t-11"],
          recent: [],
          replacement: null,
        },
      });
      seedThreads(
        ...Array.from({ length: 13 }, (_, index) =>
          makeNavThread(`t-${index}`, "proj-a", { activeOrderKey: `0${"bcdefghijklmn"[index]}` }),
        ),
        makeChief("a-chief", "proj-a", "project"),
        makeChief("b-chief", "proj-b", "project"),
        makeChief("global", "proj-b", "global"),
      );
      render(true);
      const items = Array.from(
        container.querySelectorAll<HTMLElement>("[data-nav-spine-item],[data-command-divider]"),
      ).map((el) => el.dataset.navSpineItem ?? "divider");
      expect(items).toHaveLength(13);
      expect(items.slice(0, 4)).toEqual(["global", "a-chief", "b-chief", "divider"]);
      expect(items.slice(-2)).toEqual(["t-11", "t-12"]);
      expect(items).not.toContain("t-10");
    });

    it("frames global and project reticles apart and divides them from the rest only when both exist", () => {
      seedThreads(
        makeChief("global", "proj-b", "global"),
        makeChief("a-chief", "proj-a", "project"),
        makeNavThread("a-1", "proj-a"),
      );
      render(true);
      const reticle = (id: string) =>
        container.querySelector<HTMLElement>(`[data-nav-spine-item="${id}"]`)!;
      const pip = (id: string) =>
        reticle(id).querySelector<HTMLElement>("[data-spine-chief-pip]")?.textContent ?? null;
      expect(reticle("global").dataset.spineChiefScope).toBe("global");
      expect(reticle("a-chief").dataset.spineChiefScope).toBe("project");
      expect(reticle("a-1").dataset.spineChiefScope).toBeUndefined();
      expect([pip("global"), pip("a-chief"), pip("a-1")]).toEqual(["G", "CoS", null]);
      expect(reticle("global").getAttribute("aria-label")).toContain("Global Chief of Staff");
      expect(dividers()).toEqual(["spine"]);

      act(() => seedThreads(makeChief("global", "proj-b", "global")));
      expect(dividers()).toEqual([]);
    });

    it("expands a collapsed sector to confirm a replacement asked for on the spine", () => {
      render();
      groupByProject();
      click(container.querySelector<HTMLElement>('[data-project-sector="proj-b"] button')!);
      expect(card("b-1")).toBeNull();

      render(true);
      openMenu("b-1");
      click(button(container, "Set as Project Chief of Staff"));
      render();
      expect(
        card("b-1").querySelector('[data-chief-of-staff-confirm="project"]')?.textContent,
      ).toContain("Replace Beta Chief as Project Chief of Staff?");
      expect(dispatchCommand).not.toHaveBeenCalled();
    });

    it("reclaims project-name space in flat Chief of Staff rows while keeping Global cues, grouped sector badges, settled badges, and spine reticles", () => {
      const shell = useCockpitStore.getState().shell;
      useCockpitStore.setState((state) => ({
        uiPrefs: { ...state.uiPrefs, settledShelfExpanded: true },
        shell: {
          ...shell,
          threadsById: {
            ...shell.threadsById,
            global: makeNavThread("global", "proj-a", {
              title: "Command Global",
              chiefOfStaffScope: "global",
            }),
            old: makeNavThread("old", "proj-a", { settledAt: T1, chiefOfStaffScope: "global" }),
          },
        },
      }));
      render();
      const badge = (el: Element) =>
        el.querySelector("[data-chief-of-staff-badge]")?.textContent ?? null;
      // Expanded flat rail: section header owns "Chief of Staff", so Project CoS omits the inline pill
      // and Global CoS renders a dedicated micro-cue outside the project-name row, while preserving
      // full screen-reader role names on non-layered select buttons.
      expect(badge(card("b-chief"))).toBeNull();
      expect(badge(card("global"))).toBe("Global");
      const globalCue = card("global").querySelector(
        ".nav-global-cue-row [data-chief-of-staff-badge='global']",
      )!;
      expect(globalCue).not.toBeNull();
      expect(globalCue.getAttribute("aria-hidden")).toBe("true");
      expect(card("b-chief").querySelector(":scope > button")?.textContent).toContain(
        "Project Chief of Staff",
      );
      expect(card("global").querySelector(":scope > button")?.textContent).toContain(
        "Global Chief of Staff",
      );
      expect(badge(card("a-1"))).toBeNull();
      expect(badge(container.querySelector('[data-settled-thread-row="old"]')!)).toBe("GLOBAL CoS");
      expect(card("b-chief").dataset.chiefScope).toBe("project");
      expect(card("global").dataset.chiefScope).toBe("global");
      expect(card("a-1").dataset.chiefScope).toBeUndefined();
      expect(
        card("global").querySelector(".nav-thread-meta [data-chief-of-staff-badge]"),
      ).toBeNull();

      // Grouped by project: Project CoS sits inside its sector (which hides the project name) so it keeps "CoS".
      groupByProject();
      expect(badge(card("b-chief"))).toBe("CoS");
      expect(badge(card("global"))).toBe("Global");
      expect(card("b-chief").querySelector("[data-thread-project]")).toBeNull();
      groupByProject();

      // Collapsed 44px spine: no section headers, G/CoS reticles intact.
      render(true);
      expect(container.querySelectorAll("[data-nav-section-header]")).toHaveLength(0);
      const reticle = container.querySelector('[data-nav-spine-item="b-chief"]')!;
      expect(reticle.getAttribute("aria-label")).toContain("Project Chief of Staff");
      expect(reticle.querySelector("[data-spine-chief-pip]")?.textContent).toBe("CoS");
      expect(
        container.querySelector('[data-nav-spine-item="global"] [data-spine-chief-pip]')
          ?.textContent,
      ).toBe("G");
      expect(
        container.querySelector('[data-nav-spine-item="a-1"] [data-spine-chief-pip]'),
      ).toBeNull();
    });

    it("cannot be dragged, moved, or given a new key by another thread's reorder", async () => {
      act(() => useCockpitStore.getState().setSelectedProjectFilterId("proj-b"));
      const shell = useCockpitStore.getState().shell;
      useCockpitStore.setState({
        shell: {
          ...shell,
          // Unkeyed neighbors force a spread of the whole visible order.
          threadsById: {
            ...shell.threadsById,
            "b-1": makeNavThread("b-1", "proj-b", { createdAt: T3 }),
            "b-2": makeNavThread("b-2", "proj-b", { createdAt: T2 }),
            "b-3": makeNavThread("b-3", "proj-b", { createdAt: T1 }),
          },
        },
      });
      render();
      const cards = mockActiveCardRects(container, 200);
      expect(cardIds()).toEqual(["b-chief", "b-1", "b-2", "b-3"]);

      const drag = async (from: HTMLElement, startY: number, endY: number) =>
        act(async () => {
          from.dispatchEvent(makePointerEvent("pointerdown", { clientX: 80, clientY: startY }));
          window.dispatchEvent(makePointerEvent("pointermove", { clientX: 80, clientY: endY }));
          window.dispatchEvent(makePointerEvent("pointerup", { clientX: 80, clientY: endY }));
          await Promise.resolve();
        });
      act(() => {
        cards[0]!.dispatchEvent(makePointerEvent("pointerdown", { clientX: 80, clientY: 230 }));
        window.dispatchEvent(makePointerEvent("pointermove", { clientX: 80, clientY: 440 }));
      });
      expect(container.querySelector("[data-thread-dragging]")).toBeNull();
      act(() => {
        window.dispatchEvent(makePointerEvent("pointerup", { clientX: 80, clientY: 440 }));
      });
      expect(dispatchCommand).not.toHaveBeenCalled();

      openMenu("b-chief");
      const menuText = container.querySelector('[data-context-menu="primary"]')!.textContent;
      expect(menuText).toContain("Remove Chief of Staff");
      expect(menuText).not.toContain("Move down");
      expect(menuText).not.toContain("Auto-settle");
      act(() => closeContextMenu());

      // Dropping onto the pinned row lands right below it.
      await drag(cards[2]!, 350, 210);
      const reordered = dispatchCommand.mock.calls.map(([command]) => command);
      expect(reordered.length).toBeGreaterThan(0);
      expect(reordered.every((command) => command.type === "thread.active.reorder")).toBe(true);
      expect(reordered.map((command) => command.threadId)).not.toContain("b-chief");
      expect(cardIds()).toEqual(["b-chief", "b-2", "b-1", "b-3"]);
    });

    it("confirms before replacing a holder and dispatches a free role at once", () => {
      render();
      const confirm = () =>
        card("b-1").querySelector<HTMLElement>('[data-chief-of-staff-confirm="project"]');

      openMenu("b-1");
      click(button(container, "Set as Project Chief of Staff"));
      expect(dispatchCommand).not.toHaveBeenCalled();
      expect(confirm()!.textContent).toContain("Replace Beta Chief as Project Chief of Staff?");
      expect(document.activeElement?.textContent?.trim()).toBe("Cancel");

      act(() => {
        confirm()!.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
        );
      });
      expect(confirm()).toBeNull();
      expect(document.activeElement).toBe(card("b-1").querySelector(":scope > button"));
      expect(dispatchCommand).not.toHaveBeenCalled();

      openMenu("b-1");
      click(button(container, "Set as Project Chief of Staff"));
      click(button(confirm()!, "Confirm"));
      expect(confirm()).toBeNull();
      expect(dispatchCommand.mock.calls).toEqual([
        [
          {
            type: "thread.chief-of-staff.set",
            commandId: expect.any(String),
            threadId: "b-1",
            scope: "project",
          },
        ],
      ]);

      // Another project's slot is free, and so is the global one.
      dispatchCommand.mockClear();
      openMenu("a-1");
      click(button(container, "Set as Project Chief of Staff"));
      openMenu("a-1");
      click(button(container, "Set as Global Chief of Staff"));
      expect(container.querySelector("[data-chief-of-staff-confirm]")).toBeNull();
      expect(dispatchCommand.mock.calls.map(([command]) => command.scope)).toEqual([
        "project",
        "global",
      ]);
    });

    it("counts live, blocked, failed and settled missions on the launcher's card", () => {
      seedMissions();
      render();
      expect(pill("global")!.textContent).toBe("1 LIVE · 1 BLOCKED");
      expect(pill("a-chief")).toBeNull();
      expect(pill("m-live")).toBeNull();

      const launched = (id: string, overrides: Parameters<typeof makeNavThread>[2]) =>
        makeNavThread(id, "proj-a", { launchedByThreadId: "global", ...overrides });
      act(() =>
        seedThreads(
          makeChief("global", "proj-b", "global"),
          launched("run-1", { status: "running", activityRunStatus: "running" }),
          launched("run-2", { status: "running", activityRunStatus: "running" }),
          launched("broke", { status: "failed" }),
          launched("gone", { status: "running", activityRunStatus: "running", archivedAt: T1 }),
        ),
      );
      expect(pill("global")!.textContent).toBe("2 LIVE · 1 FAILED");

      act(() =>
        seedThreads(
          makeChief("global", "proj-b", "global"),
          launched("old-1", { settledAt: T1 }),
          launched("old-2", { settledAt: T1 }),
        ),
      );
      expect(pill("global")!.textContent).toBe("2 MISSIONS");
    });

    it("isolates a role's missions from its pill and clears from the pill or the chip", () => {
      seedMissions();
      render();
      const all = ["global", "a-chief", "m-live", "m-wait", "other"];
      const selectThread = vi.fn();
      useCockpitStore.setState({ selectThread: selectThread as never });
      expect(cardIds()).toEqual(all);

      click(pill("global")!);
      expect(cardIds()).toEqual(["global", "m-live", "m-wait"]);
      expect(pill("global")!.getAttribute("aria-pressed")).toBe("true");
      expect(missionChip()!.textContent).toBe("Missions from Fleet command");
      expect(selectThread).not.toHaveBeenCalled();
      // The view already names the launcher, so its missions do not repeat it.
      expect(card("m-live").querySelector("[data-mission-origin]")).toBeNull();

      click(pill("global")!);
      expect(cardIds()).toEqual(all);
      expect(missionChip()).toBeNull();

      click(pill("global")!);
      click(missionChip()!.querySelector<HTMLElement>('[aria-label="Clear missions filter"]')!);
      expect(cardIds()).toEqual(all);
    });

    it("stacks the missions pill above the select button that covers the card", () => {
      seedMissions();
      render();
      const selectThread = vi.fn();
      useCockpitStore.setState({ selectThread: selectThread as never });
      const chief = card("global");
      const select = chief.querySelector<HTMLElement>(":scope > button")!;
      expect(select.className).toMatch(/\babsolute inset-0\b/);
      expect(select.className).not.toMatch(/(^|\s)-?z-/);
      /**
       * What a pointer over `el` hits. Without layout this follows the utilities that decide it: only
       * a positioned layer after the select button paints over it, and it must accept pointers.
       */
      const hit = (el: Element): Element => {
        const layer = el.closest(".relative, .absolute")!;
        const isAbove =
          layer !== chief &&
          (select.compareDocumentPosition(layer) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
        const events = el.closest(".pointer-events-auto, .pointer-events-none");
        return isAbove && !events?.classList.contains("pointer-events-none") ? el : select;
      };

      click(hit(pill("global")!) as HTMLElement);
      expect(cardIds()).toEqual(["global", "m-live", "m-wait"]);
      expect(selectThread).not.toHaveBeenCalled();
      click(hit(chief.querySelector("[data-thread-title]")!) as HTMLElement);
      expect(selectThread.mock.calls).toEqual([["global"]]);

      // Tab reaches the card, its pill, then the row actions.
      const [first, second] = chief.querySelectorAll("button");
      expect([first, second]).toEqual([select, pill("global")]);
      expect(chief.querySelector("[tabindex]")).toBeNull();
    });

    it("counts missions of other projects but filters them within the selected project", () => {
      seedMissions();
      act(() => useCockpitStore.getState().setSelectedProjectFilterId("proj-a"));
      render();
      expect(pill("global")!.textContent).toBe("1 LIVE · 1 BLOCKED");
      click(pill("global")!);
      expect(cardIds()).toEqual(["global", "m-live"]);
      expect(missionChip()).not.toBeNull();
    });

    it("offers every project when the filtered missions all sit outside the selected one", () => {
      const launchedByThreadId = "global";
      seedThreads(
        makeChief("global", "proj-b", "global", { title: "Fleet command" }),
        makeNavThread("m-wait", "proj-b", { launchedByThreadId, createdAt: T2 }),
        makeNavThread("other", "proj-a", { createdAt: T1 }),
      );
      act(() => useCockpitStore.getState().setSelectedProjectFilterId("proj-a"));
      render();
      expect(button(container, "Show all projects")).toBeUndefined();
      expect(
        container.querySelector('[data-nav-section-header="chief-of-staff"] .nav-section-count')
          ?.textContent,
      ).toBe("1");
      expect(
        container.querySelector('[data-nav-section-header="sessions"] .nav-section-count')
          ?.textContent,
      ).toBe("1");
      click(pill("global")!);
      expect(cardIds()).toEqual(["global"]);
      expect(
        container.querySelector('[data-nav-section-header="chief-of-staff"] .nav-section-count')
          ?.textContent,
      ).toBe("1");
      expect(container.querySelector('[data-nav-section-header="sessions"]')).toBeNull();
      expect(dividers()).toEqual([]);
      expect(container.textContent).toContain("No missions in Alpha");
      expect(container.textContent).not.toContain("No active threads in Alpha");

      click(button(container, "Show all projects"));
      expect(cardIds()).toEqual(["global", "m-wait"]);
      expect(
        container.querySelector('[data-nav-section-header="sessions"] .nav-section-count')
          ?.textContent,
      ).toBe("1");
      expect(missionChip()).not.toBeNull();
      expect(container.textContent).not.toContain("No missions in");
    });

    it("agrees with the header pill and the missions strip on every mission count", () => {
      const launched = (id: string, overrides: Parameters<typeof makeNavThread>[2] = {}) =>
        makeNavThread(id, "proj-a", { launchedByThreadId: "global", ...overrides });
      const child = (
        missionId: string,
        overrides: Partial<Omit<WireSubagentTelemetryEntry, "supersedes">> = {},
      ) =>
        makeTelemetryEntry({
          key: `child-${missionId}`,
          subagentId: `child-${missionId}`,
          owningThreadId: missionId,
          ...overrides,
        });
      const chief = makeChief("global", "proj-b", "global");
      const counts = () => [
        pill("global")?.textContent,
        container.querySelector("[data-cos-missions-pill]")?.textContent,
        Array.from(container.querySelectorAll("[data-count]"), (el) => el.textContent).join(" · "),
      ];
      const agreeOn = (text: string) => expect(counts()).toEqual([text, text, text]);

      seedThreads(chief, launched("quota", { status: "failed", lastErrorClass: "usage_limit" }));
      act(() =>
        root.render(
          <>
            <NavRail searchInputRef={createRef()} onStartDraft={vi.fn()} />
            <StreamHeader threadId="global" />
            <ChiefOfStaffMissionsStrip
              threadId="global"
              scope="global"
              expanded={false}
              onToggle={vi.fn()}
            />
          </>,
        ),
      );
      agreeOn("1 FAILED");

      // Telemetry can lead the shell row, which still reads as idle here.
      act(() => {
        seedThreads(chief, launched("busy"), launched("stuck"));
        useCockpitStore.setState({ subagentTelemetryByKey: { busy: child("busy") } });
      });
      agreeOn("1 LIVE");
      act(() =>
        useCockpitStore.setState({
          subagentTelemetryByKey: {
            busy: child("busy"),
            stuck: child("stuck", { phase: "awaiting_approval" }),
          },
        }),
      );
      agreeOn("1 LIVE · 1 BLOCKED");

      act(() =>
        useCockpitStore.setState(({ shell }) => ({
          subagentTelemetryByKey: {},
          shell: {
            ...shell,
            threadsById: {
              global: chief,
              here: makeNavThread("here", "proj-b", {
                launchedByThreadId: "global",
                status: "failed",
              }),
              busy: launched("busy", { status: "running", activityRunStatus: "running" }),
            },
          },
        })),
      );
      agreeOn("1 LIVE · 1 FAILED");
      act(() =>
        useCockpitStore.setState(({ shell }) => ({
          shell: {
            ...shell,
            threadsById: {
              ...shell.threadsById,
              global: makeChief("global", "proj-b", "global", {
                activeThreadWatches: ["busy", "manual", "calm"].map((targetThreadId) => ({
                  watchId: `watch-${targetThreadId}`,
                  targetThreadId,
                })),
              }),
              manual: makeNavThread("manual", "proj-a", {
                status: "running",
                activityRunStatus: "running",
              }),
              calm: makeNavThread("calm", "proj-a"),
            },
          },
        })),
      );
      agreeOn("2 LIVE · 1 FAILED · 1 WATCHING");
      // Archiving a project hides its missions without touching any thread.
      act(() =>
        useCockpitStore.setState(({ shell }) => ({
          shell: {
            ...shell,
            projectsById: {
              ...shell.projectsById,
              "proj-a": { ...makeNamedProject("proj-a", "Alpha"), archivedAt: T1 },
            },
          },
        })),
      );
      agreeOn("1 FAILED");
    });

    it("toggles the missions filter from the row menu and drops it when the role ends", () => {
      seedMissions();
      render();
      openMenu("a-chief");
      expect(button(container, "Remove Chief of Staff")).toBeDefined();
      expect(button(container, "Filter to missions from Alpha lead")).toBeUndefined();
      act(() => closeContextMenu());
      openMenu("global");
      click(button(container, "Filter to missions from Fleet command"));
      expect(cardIds()).toEqual(["global", "m-live", "m-wait"]);
      openMenu("global");
      expect(button(container, "Clear missions filter")).toBeDefined();
      act(() => closeContextMenu());

      const { threadsById } = useCockpitStore.getState().shell;
      const { chiefOfStaffScope: _, ...demoted } = threadsById.global!;
      act(() => seedThreads(...Object.values({ ...threadsById, global: demoted })));
      expect(missionChip()).toBeNull();
      expect(cardIds()).toHaveLength(5);
    });

    it("expands the spine to show a missions filter chosen there", () => {
      seedMissions();
      act(() => useCockpitStore.getState().setSidebarCollapsed(true));
      render(true);
      act(() => {
        container
          .querySelector<HTMLElement>('[data-nav-spine-item="global"]')!
          .dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
      });
      click(button(container, "Filter to missions from Fleet command"));
      expect(useCockpitStore.getState().uiPrefs.sidebarCollapsed).toBe(false);
      // With no chip to clear it, the spine itself keeps every thread.
      expect(container.querySelector('[data-nav-spine-item="other"]')).not.toBeNull();
      render();
      expect(cardIds()).toEqual(["global", "m-live", "m-wait"]);
    });

    it("never starts a drag from the missions pill", () => {
      seedMissions();
      render();
      mockActiveCardRects(container, 200);
      act(() => {
        pill("global")!.dispatchEvent(
          makePointerEvent("pointerdown", { clientX: 80, clientY: 230 }),
        );
        window.dispatchEvent(makePointerEvent("pointermove", { clientX: 80, clientY: 440 }));
      });
      expect(container.querySelector("[data-thread-dragging]")).toBeNull();
      act(() => {
        window.dispatchEvent(makePointerEvent("pointerup", { clientX: 80, clientY: 440 }));
      });
      expect(dispatchCommand).not.toHaveBeenCalled();
    });

    it("names the launcher on a launched card", () => {
      seedMissions();
      render();
      const origin = (id: string) => card(id).querySelector("[data-mission-origin]");
      expect(origin("m-live")!.getAttribute("aria-label")).toBe("Launched by Fleet command");
      expect(origin("m-live")!.textContent).toBe("Fleet command");
      expect(origin("other")).toBeNull();
      expect(origin("global")).toBeNull();
    });

    it("links a launcher and its missions on hover and focus, on cards and the spine", () => {
      seedMissions();
      render();
      hover(card("global"));
      expect(related()).toEqual(["m-live", "m-wait"]);
      hover(card("m-live"));
      expect(related()).toEqual(["global"]);
      hover(card("other"));
      expect(related()).toEqual([]);

      const focusTarget = card("m-wait").querySelector<HTMLElement>("button")!;
      act(() => focusTarget.focus());
      expect(related()).toEqual(["global"]);
      act(() => focusTarget.blur());
      expect(related()).toEqual([]);

      render(true);
      const reticle = container.querySelector<HTMLElement>('[data-nav-spine-item="global"]')!;
      act(() => reticle.focus());
      expect(related()).toEqual(["m-live", "m-wait"]);
    });

    it("counts watched threads with launched ones and filters to both", () => {
      seedWatches();
      render();
      expect(pill("global")!.textContent).toBe("2 LIVE · 2 WATCHING");
      expect(pill("a-chief")!.textContent).toBe("1 MISSION");
      expect(pill("peer")).toBeNull();
      click(pill("global")!);
      expect(cardIds()).toEqual(["global", "a-chief", "launched", "manual", "a-mission"]);
      click(pill("global")!);
      click(pill("a-chief")!);
      expect(cardIds()).toEqual(["a-chief", "a-mission"]);
    });

    it("names the watching role on a card no launcher already names", () => {
      seedWatches();
      render();
      expect(["a-chief", "manual", "a-mission", "launched", "other"].map(originOf)).toEqual([
        "Watched by Fleet command",
        "Watched by Fleet command",
        "Launched by Alpha lead",
        "Launched by Fleet command",
        null,
      ]);
      // The missions view already names its own role.
      click(pill("global")!);
      expect(originOf("manual")).toBeNull();
      expect(originOf("a-mission")).toBe("Launched by Alpha lead");
    });

    it("links a watcher and its watched threads in both directions", () => {
      seedWatches();
      render();
      hover(card("global"));
      expect(related()).toEqual(["a-chief", "a-mission", "launched", "manual"]);
      hover(card("manual"));
      expect(related()).toEqual(["global"]);
      hover(card("a-mission"));
      expect(related()).toEqual(["a-chief", "global"]);
      hover(card("other"));
      expect(related()).toEqual(["peer"]);

      const target = card("a-chief").querySelector<HTMLElement>("button")!;
      act(() => target.focus());
      expect(related()).toEqual(["a-mission", "global"]);
    });

    it("drops a stale replacement question once its view changes", () => {
      render();
      const question = () => container.querySelector("[data-chief-of-staff-confirm]");
      const ask = () => {
        openMenu("b-1");
        click(button(container, "Set as Project Chief of Staff"));
        expect(question()).not.toBeNull();
      };
      const searchFor = (value: string) =>
        act(() => {
          const input = container.querySelector<HTMLInputElement>("input")!;
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
            input,
            value,
          );
          input.dispatchEvent(new Event("input", { bubbles: true }));
        });

      ask();
      act(() => useCockpitStore.setState({ activeThreadId: "a-1" }));
      expect(question()).toBeNull();

      ask();
      searchFor("Beta");
      expect(question()).toBeNull();
      searchFor("");
      expect(question()).toBeNull();

      ask();
      act(() => useCockpitStore.getState().setSelectedProjectFilterId("proj-b"));
      expect(question()).toBeNull();
      act(() => useCockpitStore.getState().setSelectedProjectFilterId(null));
      expect(question()).toBeNull();

      ask();
      render(true);
      render();
      expect(question()).toBeNull();
      expect(dispatchCommand).not.toHaveBeenCalled();
    });

    it("drops a replacement question when the missions filter changes", () => {
      seedMissions();
      render();
      openMenu("m-live");
      click(button(container, "Set as Project Chief of Staff"));
      expect(container.querySelector("[data-chief-of-staff-confirm]")).not.toBeNull();
      click(pill("global")!);
      expect(card("m-live")).not.toBeNull();
      expect(container.querySelector("[data-chief-of-staff-confirm]")).toBeNull();
    });
  });

  it("rebuilds visibleIds at drop time after a background shell update lands mid-drag", async () => {
    const dispatched: Array<{ readonly type: string; readonly [key: string]: unknown }> = [];
    const dispatchCommand = vi.fn(async (command: { readonly type: string }) => {
      dispatched.push(command);
      return { sequence: dispatched.length };
    });
    const baseThreads = {
      "t-a": makeNavThread("t-a", "proj-1", { title: "A", activeOrderKey: "eb" }),
      "t-b": makeNavThread("t-b", "proj-1", { title: "B", activeOrderKey: "mb" }),
      "t-c": makeNavThread("t-c", "proj-1", { title: "C", activeOrderKey: "tb" }),
    };
    const shell = {
      ...createInitialShellState(),
      synchronized: true,
      projectsById: { "proj-1": makeNamedProject("proj-1", "Hobotnica") },
      threadsById: baseThreads,
    };
    useCockpitStore.setState({ shell, dispatchCommand: dispatchCommand as never });

    const searchRef = createRef<HTMLInputElement>();
    act(() => {
      root.render(<NavRail searchInputRef={searchRef} onStartDraft={vi.fn()} />);
    });

    const cards = mockActiveCardRects(container, 200);
    act(() => {
      cards[2]!.dispatchEvent(makePointerEvent("pointerdown", { clientX: 80, clientY: 410 }));
      window.dispatchEvent(makePointerEvent("pointermove", { clientX: 80, clientY: 300 }));
    });
    expect(cards[2]!.dataset.threadDragging).toBe("true");

    // Another client inserts X between B and C while the pointer is still down.
    act(() => {
      useCockpitStore.setState({
        shell: {
          ...shell,
          threadsById: {
            ...baseThreads,
            "t-x": makeNavThread("t-x", "proj-1", { title: "X", activeOrderKey: "pb" }),
          },
        },
      });
    });
    const freshCards = mockActiveCardRects(container, 200);
    expect(freshCards.map((card) => card.dataset.threadCard)).toEqual(["t-a", "t-b", "t-x", "t-c"]);

    await act(async () => {
      window.dispatchEvent(makePointerEvent("pointermove", { clientX: 80, clientY: 300 }));
      window.dispatchEvent(makePointerEvent("pointerup", { clientX: 80, clientY: 300 }));
      await Promise.resolve();
    });

    // Drop "before X" only resolves against the fresh list; stale [A, B, C] would treat it as a no-op.
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]).toMatchObject({ type: "thread.active.reorder", threadId: "t-c" });
    const key = dispatched[0]!.orderKey as string;
    expect(key > "mb" && key < "pb").toBe(true);
  });

  it("resolves the drop target from the pointerup position when a shell update lands without a further pointermove", async () => {
    const dispatched: Array<{ readonly type: string; readonly [key: string]: unknown }> = [];
    const dispatchCommand = vi.fn(async (command: { readonly type: string }) => {
      dispatched.push(command);
      return { sequence: dispatched.length };
    });
    const baseThreads = {
      "t-a": makeNavThread("t-a", "proj-1", { title: "A", activeOrderKey: "eb" }),
      "t-b": makeNavThread("t-b", "proj-1", { title: "B", activeOrderKey: "mb" }),
      "t-c": makeNavThread("t-c", "proj-1", { title: "C", activeOrderKey: "tb" }),
    };
    const shell = {
      ...createInitialShellState(),
      synchronized: true,
      projectsById: { "proj-1": makeNamedProject("proj-1", "Hobotnica") },
      threadsById: baseThreads,
    };
    useCockpitStore.setState({ shell, dispatchCommand: dispatchCommand as never });

    const searchRef = createRef<HTMLInputElement>();
    act(() => {
      root.render(<NavRail searchInputRef={searchRef} onStartDraft={vi.fn()} />);
    });

    // Hovering C's own upper half is a no-op target against [A, B, C].
    const cards = mockActiveCardRects(container, 200);
    act(() => {
      cards[2]!.dispatchEvent(makePointerEvent("pointerdown", { clientX: 80, clientY: 410 }));
      window.dispatchEvent(makePointerEvent("pointermove", { clientX: 80, clientY: 300 }));
    });
    expect(cards[2]!.dataset.threadDragging).toBe("true");

    act(() => {
      useCockpitStore.setState({
        shell: {
          ...shell,
          threadsById: {
            ...baseThreads,
            "t-x": makeNavThread("t-x", "proj-1", { title: "X", activeOrderKey: "pb" }),
          },
        },
      });
    });
    mockActiveCardRects(container, 200);

    // The pointer never moved again: the drop must still land "before X" under the cursor.
    await act(async () => {
      window.dispatchEvent(makePointerEvent("pointerup", { clientX: 80, clientY: 300 }));
      await Promise.resolve();
    });

    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]).toMatchObject({ type: "thread.active.reorder", threadId: "t-c" });
    const key = dispatched[0]!.orderKey as string;
    expect(key > "mb" && key < "pb").toBe(true);
  });

  it("tears down window drag listeners and body drag styles when NavRail unmounts mid-drag", () => {
    const dispatchCommand = vi.fn().mockResolvedValue({ sequence: 1 });
    useCockpitStore.setState({
      shell: {
        ...createInitialShellState(),
        synchronized: true,
        projectsById: { "proj-1": makeNamedProject("proj-1", "Hobotnica") },
        threadsById: {
          "t-a": makeNavThread("t-a", "proj-1", { title: "A", activeOrderKey: "eb" }),
          "t-b": makeNavThread("t-b", "proj-1", { title: "B", activeOrderKey: "mb" }),
        },
      },
      dispatchCommand,
    });

    const searchRef = createRef<HTMLInputElement>();
    act(() => {
      root.render(<NavRail searchInputRef={searchRef} onStartDraft={vi.fn()} />);
    });
    const cards = mockActiveCardRects(container, 200);
    const removeSpy = vi.spyOn(window, "removeEventListener");
    act(() => {
      cards[1]!.dispatchEvent(makePointerEvent("pointerdown", { clientX: 80, clientY: 290 }));
      window.dispatchEvent(makePointerEvent("pointermove", { clientX: 80, clientY: 205 }));
    });
    expect(document.body.style.cursor).toBe("grabbing");

    act(() => {
      root.render(<></>);
    });

    expect(document.body.style.cursor).toBe("");
    expect(document.body.style.userSelect).toBe("");
    const removed = removeSpy.mock.calls.map(([type]) => type);
    expect(removed).toEqual(expect.arrayContaining(["pointermove", "pointerup", "pointercancel"]));
    act(() => {
      window.dispatchEvent(makePointerEvent("pointerup", { clientX: 80, clientY: 205 }));
    });
    expect(dispatchCommand).not.toHaveBeenCalled();
  });

  it("shows two-line titles with a visible branch and opens a thread beside from the row and its menu", () => {
    const onOpenBeside = vi.fn();
    const selectThread = vi.fn();
    const longTitle = "Refactor the wave scheduler so parked panes restore in their original order";
    useCockpitStore.setState({
      shell: {
        ...createInitialShellState(),
        synchronized: true,
        projectsById: { "proj-1": makeNamedProject("proj-1", "claude-ville") },
        threadsById: {
          "t-long": makeNavThread("t-long", "proj-1", {
            title: longTitle,
            branch: "feat/nightrunner-wave-scheduler",
            updatedAt: T2,
            pullRequests: [
              {
                host: "github.com",
                repository: "acme/hobotnica",
                number: 77,
                url: "https://github.com/acme/hobotnica/pull/77",
                source: "agent",
                linkedAt: T2,
                snapshot: {
                  state: "open",
                  title: "Wave scheduler",
                  headBranch: "feat/nightrunner-wave-scheduler",
                  baseBranch: "main",
                  isDraft: false,
                  updatedAt: T2,
                  syncedAt: T2,
                  checksState: "passing",
                },
                stack: null,
              },
            ],
          }),
          "t-old": makeNavThread("t-old", "proj-1", {
            title: "Settled audit",
            branch: "fix/audit",
            settledAt: T1,
            updatedAt: T1,
          }),
        },
      },
      activeThreadId: "t-old",
      selectThread,
    });

    const searchRef = createRef<HTMLInputElement>();
    act(() => {
      root.render(
        <NavRailWithContextMenu
          searchInputRef={searchRef}
          onStartDraft={vi.fn()}
          onOpenBeside={onOpenBeside}
        />,
      );
    });

    const card = container.querySelector<HTMLElement>('[data-thread-card="t-long"]')!;
    const title = card.querySelector<HTMLElement>('[data-thread-title="true"]')!;
    expect(title.textContent).toBe(longTitle);
    expect(title.className).toContain("line-clamp-2");
    expect(title.className).not.toContain("truncate");
    expect(title.getAttribute("title")).toBe(longTitle);
    // The branch stays visible next to the pull request badge.
    expect(card.textContent).toContain("#77");
    expect(card.querySelector('[data-thread-branch="true"]')?.textContent).toBe(
      "feat/nightrunner-wave-scheduler",
    );

    const settledRow = container.querySelector<HTMLElement>('[data-settled-thread-row="t-old"]')!;
    expect(settledRow.querySelector('[data-thread-branch="true"]')?.textContent).toBe("fix/audit");
    expect(settledRow.querySelector('[data-thread-title="true"]')?.className).toContain(
      "line-clamp-2",
    );

    // Visible row affordance, reachable by keyboard like settle and delete.
    act(() => {
      card.querySelector<HTMLButtonElement>('[data-thread-open-beside="true"]')!.click();
    });
    expect(onOpenBeside).toHaveBeenCalledWith("t-long");
    expect(selectThread).not.toHaveBeenCalled();
    act(() => {
      settledRow.querySelector<HTMLButtonElement>('[data-thread-open-beside="true"]')!.click();
    });
    expect(onOpenBeside).toHaveBeenLastCalledWith("t-old");

    act(() => {
      card.dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          clientX: 40,
          clientY: 60,
        }),
      );
    });
    const menu = container.querySelector<HTMLElement>('[data-context-menu="primary"]')!;
    const labels = Array.from(menu.querySelectorAll('[role^="menuitem"]'), (item) =>
      item.textContent?.trim(),
    );
    expect(labels[0]).toBe("Open beside");
    expect(labels).toContain("Rename thread");
    expect(labels).toContain("Delete");
    act(() => {
      Array.from(menu.querySelectorAll<HTMLButtonElement>('[role^="menuitem"]'))
        .find((item) => item.textContent?.trim() === "Open beside")!
        .click();
    });
    expect(onOpenBeside).toHaveBeenCalledTimes(3);
    expect(onOpenBeside).toHaveBeenLastCalledWith("t-long");
    closeContextMenu();
  });

  it("omits Open beside when the shell does not offer it", () => {
    useCockpitStore.setState({
      shell: {
        ...createInitialShellState(),
        synchronized: true,
        projectsById: { "proj-1": makeNamedProject("proj-1", "claude-ville") },
        threadsById: { "t-a": makeNavThread("t-a", "proj-1", { title: "Alpha" }) },
      },
    });
    act(() => {
      root.render(
        <NavRailWithContextMenu
          searchInputRef={createRef<HTMLInputElement>()}
          onStartDraft={vi.fn()}
        />,
      );
    });
    const card = container.querySelector<HTMLElement>('[data-thread-card="t-a"]')!;
    expect(card.querySelector('[data-thread-open-beside="true"]')).toBeNull();
    act(() => {
      card.dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          clientX: 40,
          clientY: 60,
        }),
      );
    });
    const menu = container.querySelector<HTMLElement>('[data-context-menu="primary"]')!;
    expect(menu.textContent).not.toContain("Open beside");
    expect(menu.textContent).toContain("Rename thread");
    act(() => {
      closeContextMenu();
    });
  });
});

describe("NavRail ArmMeter, ProjectSwitcher, and Needs You badge", () => {
  let container: HTMLDivElement;
  let root: Root;
  useCockpitTestRoot((view) => ({ container, root } = view), {
    windowWidth: 1440,
    hidePortraits: true,
  });

  it("NavRail colors ArmMeter segments per active child provider and NeedsYouTray auto-expands on focusNeedsYouNonce", async () => {
    const shell = {
      ...createInitialShellState(),
      synchronized: true,
      projectsById: { "proj-1": fixtureMakeProject() },
      threadsById: {
        "thread-1": makeThreadShell("thread-1", {
          title: "Multi-provider fleet",
          activeSubagentCount: 2,
        }),
      },
    };
    const subagentTelemetryByKey: Record<string, WireSubagentTelemetryEntry> = {
      "child-codex": fixtureMakeTelemetryEntry(
        {
          key: "child-codex",
          subagentId: "sub-codex",
          owningThreadId: "thread-1",
          providerDriver: "codex",
          providerInstanceId: "codex",
          startedAtMs: 1_700_000_001_000,
        },
        1_700_000_000_000,
      ),
      "child-claude": fixtureMakeTelemetryEntry(
        {
          key: "child-claude",
          subagentId: "sub-claude",
          owningThreadId: "thread-1",
          providerDriver: "claudeAgent",
          providerInstanceId: "claudeAgent",
          startedAtMs: 1_700_000_002_000,
        },
        1_700_000_000_000,
      ),
    };

    useCockpitStore.setState({
      shell,
      activeThreadId: "thread-1",
      subagentTelemetryByKey,
    });

    const searchRef = createRef<HTMLInputElement>();
    act(() => {
      root.render(<NavRail searchInputRef={searchRef} onStartDraft={vi.fn()} />);
    });

    const activeBadge = container.querySelector('[aria-label="2 active subagents"]');
    expect(activeBadge).not.toBeNull();
    // Agent count reads as a labelled value, never as bars that could pass for plan progress.
    expect(activeBadge?.textContent).toBe("Agents2");
    expect(activeBadge?.getAttribute("data-agent-tone")).toBe("working");
    expect(container.querySelector("[data-seat-pips]")).toBeNull();
    expect(container.querySelector("[data-thread-plan]")).toBeNull();

    // NeedsYouTray expands and focuses when focusNeedsYouNonce increments.
    const projection = makeProjection("thread-1", {
      runtimeRequests: [
        {
          id: "req-focus-1",
          nodeId: "node-1",
          providerTurnId: null,
          nativeRequestRef: null,
          kind: "command",
          status: "pending",
          responseCapability: { type: "live", providerSessionId: "sess-1" },
          createdAt: FIXTURE_T0,
          resolvedAt: null,
        },
      ],
      turnItems: [
        {
          id: "item-focus-1",
          type: "approval_request",
          threadId: "thread-1",
          runId: "run-1",
          nodeId: "node-1",
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "waiting",
          title: "Approve build step",
          startedAt: FIXTURE_T0,
          completedAt: null,
          updatedAt: FIXTURE_T0,
          requestId: "req-focus-1",
          requestKind: "command",
          prompt: "vp build",
        },
      ],
    });

    useCockpitStore.setState({
      activeThreadId: "thread-1",
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: "thread-1",
        projection,
      },
      focusNeedsYouNonce: 0,
    });

    act(() => {
      root.render(<NeedsYouTray threadId="thread-1" />);
    });

    const collapseBtn = container.querySelector<HTMLButtonElement>(
      'button[data-tray-collapse="true"]',
    );
    expect(collapseBtn).not.toBeNull();
    act(() => {
      collapseBtn!.click();
    });
    expect(collapseBtn?.getAttribute("aria-expanded")).toBe("false");
    expect(container.textContent).not.toContain("Approve build step");

    vi.useFakeTimers();
    await act(async () => {
      useCockpitStore.getState().requestFocusNeedsYou();
      vi.runAllTimers();
      await Promise.resolve();
    });

    expect(collapseBtn?.getAttribute("aria-expanded")).toBe("true");
    expect(container.textContent).toContain("Approve build step");
  });

  it("NavRail renders ProjectSwitcher filter, ProjectMonogram headers and ProviderIcon rows", async () => {
    await import("./ProjectSwitcher.tsx");
    const onStartDraft = vi.fn();
    const openAddProjectModal = vi.fn();

    const fixtureMakeProvider = (
      instanceId: string,
      driver: string,
      displayName: string,
      status: WireProviderStatus["status"],
      enabled = true,
    ): WireProviderStatus => ({
      instanceId,
      driver,
      displayName,
      enabled,
      status,
      installed: true,
      version: "1.0.0",
      checkedAt: FIXTURE_T0,
      auth: { status: status === "ready" ? "authenticated" : "unauthenticated" },
      models: [],
      slashCommands: [],
      skills: [],
    });

    const shell = {
      ...createInitialShellState(),
      synchronized: true,
      projectsById: {
        "proj-alpha": fixtureMakeProject({ id: "proj-alpha", title: "Alpha Repo" }),
        "proj-beta": fixtureMakeProject({ id: "proj-beta", title: "Beta Repo" }),
      },
      threadsById: {
        "thread-a1": makeThreadShell("thread-a1", {
          projectId: "proj-alpha",
          title: "Alpha Active",
          providerInstanceId: "codex",
          modelSelection: { instanceId: "codex", model: "gpt-5.4" },
        }),
        "thread-a2": makeThreadShell("thread-a2", {
          projectId: "proj-alpha",
          title: "Alpha Settled",
          settledAt: FIXTURE_T0,
        }),
        "thread-b1": makeThreadShell("thread-b1", {
          projectId: "proj-beta",
          title: "Beta Active",
          providerInstanceId: "claudeAgent",
          modelSelection: { instanceId: "claudeAgent", model: "claude-opus-4-6" },
        }),
      },
    };

    useCockpitStore.setState({
      shell,
      selectedProjectFilterId: null,
      providers: [
        fixtureMakeProvider("codex", "codex", "Codex", "ready"),
        fixtureMakeProvider("claudeAgent", "claudeAgent", "Claude", "ready"),
        fixtureMakeProvider("antigravity", "antigravity", "Antigravity", "warning"),
        fixtureMakeProvider("glm-acp", "acpRegistry", "GLM", "disabled", false),
      ],
      openAddProjectModal,
    });

    const searchRef = createRef<HTMLInputElement>();
    await act(async () => {
      root.render(<NavRail searchInputRef={searchRef} onStartDraft={onStartDraft} />);
      await Promise.resolve();
      await Promise.resolve();
    });

    // Thread rows render ProjectFavicon/ProjectMonogram and crisp ProviderIcon SVGs in a flat list.
    expect(
      container.querySelectorAll('[data-slot="project-monogram"]').length,
    ).toBeGreaterThanOrEqual(2);
    expect(container.querySelector('[data-provider-icon="codex"]')).not.toBeNull();
    expect(container.querySelector('[data-provider-icon="claude"]')).not.toBeNull();

    // Project scope popover exposes "+ Add project" and scopes active/settled lists to Alpha Repo.
    const filterTrigger = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Filter by project"]',
    );
    expect(filterTrigger).not.toBeNull();
    act(() => {
      filterTrigger!.click();
    });
    const addProjectOption = Array.from(container.querySelectorAll("button")).find((el) =>
      el.textContent?.includes("Add project"),
    ) as HTMLButtonElement | undefined;
    expect(addProjectOption).toBeDefined();
    act(() => {
      addProjectOption!.click();
    });
    expect(openAddProjectModal).toHaveBeenCalledTimes(1);

    act(() => {
      filterTrigger!.click();
    });
    const alphaOption = Array.from(container.querySelectorAll('[role="option"]')).find((el) =>
      el.textContent?.includes("Alpha Repo"),
    ) as HTMLButtonElement | undefined;
    expect(alphaOption).toBeDefined();
    act(() => {
      alphaOption!.click();
    });
    expect(useCockpitStore.getState().selectedProjectFilterId).toBe("proj-alpha");
    expect(container.textContent).toContain("Alpha Active");
    expect(container.textContent).not.toContain("Beta Active");

    // Expanded search bar omits the duplicate New thread button while preserving project scope.
    expect(container.querySelector('button[aria-label="New thread"]')).toBeNull();

    // Expanding bottom Settled shelf keeps Alpha Repo scope active.
    const settledToggle = Array.from(container.querySelectorAll("button")).find((el) =>
      el.textContent?.includes("Settled"),
    ) as HTMLButtonElement | undefined;
    expect(settledToggle).toBeDefined();
    act(() => {
      settledToggle!.click();
    });
    expect(useCockpitStore.getState().selectedProjectFilterId).toBe("proj-alpha");
    expect(container.textContent).toContain("Alpha Settled");
  });

  it("NavRail keeps Needs You badge clear of bottom-right hover actions and preserves focus when toggling Delete confirmation", () => {
    const shell = {
      ...createInitialShellState(),
      synchronized: true,
      projectsById: { "proj-1": fixtureMakeProject() },
      threadsById: {
        "thread-1": makeThreadShell("thread-1", {
          title: "Blocked Thread",
          pendingOperatorActionCount: 2,
          pendingRuntimeRequest: { id: "req-1", kind: "command", createdAt: FIXTURE_T0 },
        }),
      },
    };
    useCockpitStore.setState({
      shell,
      activeThreadId: "thread-1",
    });

    const searchRef = createRef<HTMLInputElement>();
    act(() => {
      root.render(<NavRail searchInputRef={searchRef} onStartDraft={vi.fn()} />);
    });

    const actionsStrip = container.querySelector<HTMLDivElement>(
      '[data-thread-row-actions="true"]',
    );
    expect(actionsStrip).not.toBeNull();
    expect(actionsStrip?.className).toContain("focus-within:opacity-100");
    expect(actionsStrip?.className).toContain("focus-within:pointer-events-auto");
    expect(actionsStrip?.className).not.toContain("group-focus-within");
    expect(actionsStrip?.className).toContain("bottom-1.5");
    expect(actionsStrip?.className).not.toContain("top-1/2");

    // Clicking Trash moves focus into the delete confirmation controls instead of dropping to document.body.
    const trashBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Delete thread"]',
    );
    expect(trashBtn).not.toBeNull();
    act(() => {
      trashBtn!.focus();
      trashBtn!.click();
    });
    const confirmStrip = container.querySelector<HTMLDivElement>(
      '[data-thread-delete-confirm="true"]',
    );
    expect(confirmStrip).not.toBeNull();
    expect(confirmStrip?.className).toContain("bottom-1.5");
    expect(confirmStrip?.contains(document.activeElement)).toBe(true);
    expect(document.activeElement?.textContent?.trim()).toBe("Cancel");

    // Cancelling delete returns focus cleanly back to the Trash trigger.
    act(() => {
      (document.activeElement as HTMLButtonElement).click();
    });
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Delete thread");
  });

  it("renders the 44px collapsed cybernetic spine with reticles, pane pips, overflow pill, and expand action", () => {
    const projectsById = {
      "proj-alpha": makeNamedProject("proj-alpha", "Alpha Repo"),
      "proj-beta": makeNamedProject("proj-beta", "Beta Repo"),
    };
    const threadsById: Record<string, ReturnType<typeof makeNavThread>> = {};
    for (let idx = 1; idx <= 14; idx += 1) {
      const id = `t-spine-${String(idx).padStart(2, "0")}`;
      const ts = new Date(Date.parse(T0) + idx * 60_000).toISOString();
      threadsById[id] = makeNavThread(id, idx % 2 === 0 ? "proj-beta" : "proj-alpha", {
        title: `Spine Thread ${idx}`,
        createdAt: ts,
        updatedAt: ts,
        ...(idx === 14
          ? {
              pendingOperatorActionCount: 1,
              pendingRuntimeRequest: { id: "req-14", kind: "command", createdAt: ts },
            }
          : {}),
      });
    }

    const selectThread = vi.fn();
    const onStartDraft = vi.fn();
    const onOpenBeside = vi.fn();
    useCockpitStore.setState({
      shell: {
        ...createInitialShellState(),
        synchronized: true,
        projectsById,
        threadsById,
      },
      activeThreadId: "t-spine-14",
      workspace: {
        count: 2,
        order: ["t-spine-14", "t-spine-01"],
        recent: ["t-spine-14", "t-spine-01"],
        focus: false,
        libraryPinned: false,
        stagePinned: false,
        fleetDrawer: false,
        focusFleetOpen: false,
        focusStageOpen: false,
        replacement: null,
      },
      uiPrefs: { ...useCockpitStore.getState().uiPrefs, sidebarCollapsed: true },
      selectThread,
    });

    act(() => {
      root.render(
        <NavRail
          collapsed={true}
          searchInputRef={createRef()}
          onStartDraft={onStartDraft}
          onOpenBeside={onOpenBeside}
        />,
      );
    });

    const aside = container.querySelector<HTMLElement>('[data-nav-collapsed="true"]');
    expect(aside).not.toBeNull();
    expect(aside?.classList.contains("nav-spine")).toBe(true);

    const items = Array.from(
      container.querySelectorAll<HTMLButtonElement>("[data-nav-spine-item]"),
    );
    expect(items).toHaveLength(12);
    // Open pane 2 (t-spine-01, oldest) is preserved in the visible reticles alongside active pane 1 (t-spine-14).
    const activeItem = container.querySelector<HTMLButtonElement>(
      '[data-nav-spine-item="t-spine-14"]',
    )!;
    const paneTwoItem = container.querySelector<HTMLButtonElement>(
      '[data-nav-spine-item="t-spine-01"]',
    )!;
    expect(activeItem.dataset.selected).toBe("true");
    expect(activeItem.dataset.tone).toBe("needs");
    expect(activeItem.querySelector("[data-spine-pane-pip]")?.textContent).toBe("01");
    expect(activeItem.getAttribute("title")).toBe("Beta Repo · Spine Thread 14 · Approval");
    expect(paneTwoItem.querySelector("[data-spine-pane-pip]")?.textContent).toBe("02");

    // Clicking selects thread; Shift+click opens beside.
    act(() => {
      paneTwoItem.click();
    });
    expect(selectThread).toHaveBeenCalledWith("t-spine-01");

    act(() => {
      paneTwoItem.dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey: true }));
    });
    expect(onOpenBeside).toHaveBeenCalledWith("t-spine-01");

    // Overflow pill shows the remaining 2 active threads and expands the sidebar on click.
    const overflowBtn = container.querySelector<HTMLButtonElement>(
      '[data-nav-spine-overflow="true"]',
    )!;
    expect(overflowBtn.textContent).toBe("+2");

    // New thread button works directly from the spine.
    const newThreadBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="New thread"]',
    )!;
    act(() => {
      newThreadBtn.click();
    });
    expect(onStartDraft).toHaveBeenCalledTimes(1);

    // Expand button restores the full sidebar immediately.
    const expandBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Open navigation"]',
    )!;
    act(() => {
      expandBtn.click();
    });
    expect(useCockpitStore.getState().workspace.libraryPinned).toBe(true);
  });

  it("toggles sticky project sector headers, persists preference, collapses sectors, and reorders within a sector", async () => {
    window.localStorage.removeItem("hobotnica.cockpit.v1.navGroupByProject");
    const dispatchCommand = vi.fn().mockResolvedValue(undefined);
    useCockpitStore.setState({
      shell: {
        ...createInitialShellState(),
        synchronized: true,
        projectsById: {
          "proj-alpha": makeNamedProject("proj-alpha", "Alpha Repo"),
          "proj-beta": makeNamedProject("proj-beta", "Beta Repo"),
        },
        threadsById: {
          "t-a1": makeNavThread("t-a1", "proj-alpha", {
            title: "Alpha First",
            createdAt: T3,
            updatedAt: T3,
            pendingOperatorActionCount: 1,
            pendingRuntimeRequest: { id: "req-a1", kind: "command", createdAt: T3 },
          }),
          "t-b1": makeNavThread("t-b1", "proj-beta", {
            title: "Beta Only",
            createdAt: T2,
            updatedAt: T2,
            status: "running",
            activityRunStatus: "running",
          }),
          "t-a2": makeNavThread("t-a2", "proj-alpha", {
            title: "Alpha Second",
            createdAt: T1,
            updatedAt: T1,
          }),
        },
      },
      activeThreadId: "t-a1",
      dispatchCommand,
    });

    const searchRef = createRef<HTMLInputElement>();
    act(() => {
      root.render(<NavRail searchInputRef={searchRef} onStartDraft={vi.fn()} />);
    });

    // Grouping starts off by default so flat drag-reorder stays intact.
    const toggle = container.querySelector<HTMLButtonElement>('[data-nav-group-toggle="true"]')!;
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    expect(container.querySelector("[data-project-sector]")).toBeNull();

    act(() => {
      toggle.click();
    });
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    expect(window.localStorage.getItem("hobotnica.cockpit.v1.navGroupByProject")).toBe("1");

    const sectors = Array.from(container.querySelectorAll<HTMLElement>("[data-project-sector]"));
    expect(sectors.map((el) => el.dataset.projectSector)).toEqual(["proj-alpha", "proj-beta"]);

    const alphaHeader = sectors[0]!.querySelector<HTMLButtonElement>(".nav-sector-head")!;
    expect(alphaHeader.querySelector(".nav-sector-title")?.textContent).toBe("Alpha Repo");
    expect(alphaHeader.querySelector(".nav-sector-count")?.textContent).toBe("02");
    expect(alphaHeader.querySelector("[data-sector-pip]")?.getAttribute("data-sector-pip")).toBe(
      "needs",
    );

    const betaHeader = sectors[1]!.querySelector<HTMLButtonElement>(".nav-sector-head")!;
    expect(betaHeader.querySelector(".nav-sector-count")?.textContent).toBe("01");
    expect(betaHeader.querySelector("[data-sector-pip]")?.getAttribute("data-sector-pip")).toBe(
      "working",
    );

    // Drag-reorder inside Alpha sector moves t-a1 after t-a2.
    const alphaCards = Array.from(sectors[0]!.querySelectorAll<HTMLElement>("[data-thread-card]"));
    expect(alphaCards.map((el) => el.dataset.threadCard)).toEqual(["t-a1", "t-a2"]);
    alphaCards.forEach((card, index) => {
      const top = 100 + index * 60;
      vi.spyOn(card, "getBoundingClientRect").mockReturnValue({
        x: 0,
        y: top,
        top,
        bottom: top + 60,
        left: 0,
        right: 240,
        width: 240,
        height: 60,
        toJSON: () => ({}),
      });
    });
    await act(async () => {
      alphaCards[0]!.dispatchEvent(makePointerEvent("pointerdown", { clientX: 40, clientY: 120 }));
      window.dispatchEvent(makePointerEvent("pointermove", { clientX: 40, clientY: 210 }));
      window.dispatchEvent(makePointerEvent("pointerup", { clientX: 40, clientY: 210 }));
      await Promise.resolve();
    });
    expect(dispatchCommand).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "thread.active.reorder",
        threadId: "t-a1",
      }),
    );

    // Collapsing a sector hides its threads while keeping its header visible.
    const selectThread = vi.fn();
    act(() => {
      useCockpitStore.setState({ selectThread });
    });
    const searchInput = searchRef.current!;
    act(() => {
      alphaHeader.dispatchEvent(makePointerEvent("pointerdown", { clientX: 20, clientY: 80 }));
      alphaHeader.click();
    });
    expect(alphaHeader.getAttribute("aria-expanded")).toBe("false");
    expect(sectors[0]!.querySelector("[data-sector-threads]")).toBeNull();

    // Pressing Enter in search skips the collapsed Alpha sector and opens the first visible thread (t-b1).
    act(() => {
      searchInput.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
      );
    });
    expect(selectThread).toHaveBeenCalledWith("t-b1");

    // Collapsing all sectors prevents Enter from selecting any hidden active thread.
    selectThread.mockClear();
    act(() => {
      betaHeader.dispatchEvent(makePointerEvent("pointerdown", { clientX: 20, clientY: 140 }));
      betaHeader.click();
    });
    act(() => {
      searchInput.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
      );
    });
    expect(selectThread).not.toHaveBeenCalled();

    window.localStorage.removeItem("hobotnica.cockpit.v1.navGroupByProject");
  });

  it("restores keyboard focus to the counterpart toggle when collapsing to and expanding from the 44px spine", () => {
    useCockpitStore.setState((state) => ({
      shell: {
        ...createInitialShellState(),
        synchronized: true,
        projectsById: { "proj-1": makeNamedProject("proj-1", "Hobotnica") },
        threadsById: {
          "t-1": makeNavThread("t-1", "proj-1", { title: "Focus Handshake", updatedAt: T2 }),
        },
      },
      activeThreadId: "t-1",
      workspace: { ...state.workspace, libraryPinned: true },
    }));

    function SpineToggleHarness() {
      const collapsed = useCockpitStore((s) => Boolean(s.uiPrefs.sidebarCollapsed));
      return <NavRail searchInputRef={createRef()} onStartDraft={vi.fn()} collapsed={collapsed} />;
    }

    act(() => {
      root.render(<SpineToggleHarness />);
    });

    const collapseBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Collapse sidebar"]',
    )!;
    act(() => {
      collapseBtn.focus();
      collapseBtn.click();
    });
    const expandBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Open navigation"]',
    )!;
    expect(document.activeElement).toBe(expandBtn);

    act(() => {
      expandBtn.click();
    });
    const reopenedCollapseBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Collapse sidebar"]',
    )!;
    expect(document.activeElement).toBe(reopenedCollapseBtn);
  });

  it("omits away reply and update counters from sidebar cards", () => {
    const baseRow = {
      position: 0,
      sourceThreadId: "t-away",
      sourceItemId: "item-base",
      visibility: "local" as const,
      item: {
        id: "item-base",
        type: "assistant_message" as const,
        ordinal: 1,
        status: "completed" as const,
        streaming: false,
        text: "Ready",
        createdAt: T0,
        updatedAt: T0,
      },
    } as unknown as WireOrchestrationV2ProjectedTurnItem;
    const failedCmdRow = {
      position: 1,
      sourceThreadId: "t-away",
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
        createdAt: T1,
        updatedAt: T1,
      },
    } as unknown as WireOrchestrationV2ProjectedTurnItem;

    useCockpitStore.setState((state) => ({
      shell: {
        ...createInitialShellState(),
        synchronized: true,
        projectsById: { "proj-1": makeNamedProject("proj-1", "Hobotnica") },
        threadsById: {
          "t-away": makeNavThread("t-away", "proj-1", {
            title: "Background Audit",
            status: "running",
            updatedAt: T2,
          }),
        },
      },
      activeThreadId: "t-other",
      workspace: { ...state.workspace, libraryPinned: true },
      rootThreadsById: {
        "t-away": {
          ...createInitialActiveThreadState(),
          threadId: "t-away",
          synchronized: true,
          projection: makeProjection("t-away", {
            visibleTurnItems: [baseRow, failedCmdRow],
          }),
        },
      },
      readingByThreadId: {
        "t-away": { away: checkpoint([baseRow], Date.parse(T0)) },
      },
    }));

    act(() => {
      root.render(<NavRail searchInputRef={createRef()} onStartDraft={vi.fn()} />);
    });

    const card = container.querySelector<HTMLElement>('[data-thread-card="t-away"]')!;
    expect(card.querySelector("[data-thread-changes]")).toBeNull();
    expect(card.textContent).not.toMatch(/new repl|update|failure/i);
  });

  it("surfaces failed settle, rename, and delete commands via lastError without closing the thread on failed delete", async () => {
    const dispatchCommand = vi.fn().mockRejectedValue(new Error("RPC rejected"));
    const closePane = vi.fn();
    const selectThread = vi.fn();
    useCockpitStore.setState({
      shell: {
        ...createInitialShellState(),
        synchronized: true,
        projectsById: { "proj-1": makeNamedProject("proj-1", "Hobotnica") },
        threadsById: {
          "t-err": makeNavThread("t-err", "proj-1", { title: "Error Thread", updatedAt: T2 }),
        },
      },
      activeThreadId: "t-err",
      lastError: null,
      dispatchCommand,
      closePane,
      selectThread,
    });

    act(() => {
      root.render(<NavRailWithContextMenu searchInputRef={createRef()} onStartDraft={vi.fn()} />);
    });

    const settleBtn = container.querySelector<HTMLButtonElement>(
      '[data-thread-card="t-err"] button[aria-label="Settle thread"]',
    )!;
    await act(async () => {
      settleBtn.click();
      await Promise.resolve();
    });
    expect(useCockpitStore.getState().lastError).toBe("Could not settle thread. RPC rejected");

    useCockpitStore.setState({ lastError: null });
    const card = container.querySelector<HTMLElement>('[data-thread-card="t-err"]')!;
    act(() => {
      card.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    });
    const renameMenuItem = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
    ).find((item) => item.textContent === "Rename thread")!;
    act(() => renameMenuItem.click());
    const renameInput = container.querySelector<HTMLInputElement>(
      'input[aria-label="Rename thread title"]',
    )!;
    await act(async () => {
      renameInput.value = "Renamed Title";
      renameInput
        .closest("form")!
        .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await Promise.resolve();
    });
    expect(useCockpitStore.getState().lastError).toBe("Could not rename thread. RPC rejected");

    useCockpitStore.setState({ lastError: null });
    const deleteBtn = container.querySelector<HTMLButtonElement>(
      '[data-thread-card="t-err"] button[aria-label="Delete thread"]',
    )!;
    act(() => deleteBtn.click());
    const confirmDelete = container.querySelector<HTMLButtonElement>(
      '[data-thread-delete-confirm="true"] button',
    )!;
    await act(async () => {
      confirmDelete.click();
      await Promise.resolve();
    });
    expect(useCockpitStore.getState().lastError).toBe("Could not delete thread. RPC rejected");
    expect(closePane).not.toHaveBeenCalled();
    expect(selectThread).not.toHaveBeenCalled();
  });

  it("permanently clears settled reorder overrides after shell echo so restoring the previous key does not resurrect them", async () => {
    const pendingResolvers: Array<() => void> = [];
    const dispatchCommand = vi.fn(
      (_cmd: unknown) =>
        new Promise<{ readonly sequence: number }>((resolve) => {
          pendingResolvers.push(() => resolve({ sequence: 1 }));
        }),
    );
    const makeOrderedShell = (orderA: string, orderB: string) => ({
      ...createInitialShellState(),
      synchronized: true,
      projectsById: { "proj-1": makeNamedProject("proj-1", "Hobotnica") },
      threadsById: {
        "t-a": makeNavThread("t-a", "proj-1", {
          title: "Alpha",
          activeOrderKey: orderA,
          updatedAt: T2,
        }),
        "t-b": makeNavThread("t-b", "proj-1", {
          title: "Beta",
          activeOrderKey: orderB,
          updatedAt: T1,
        }),
      },
    });
    useCockpitStore.setState({
      shell: makeOrderedShell("a0", "b0"),
      activeThreadId: "t-a",
      dispatchCommand,
    });

    act(() => {
      root.render(<NavRailWithContextMenu searchInputRef={createRef()} onStartDraft={vi.fn()} />);
    });

    const renderedOrder = () =>
      Array.from(container.querySelectorAll<HTMLElement>("[data-thread-card]")).map(
        (el) => el.dataset.threadCard,
      );
    expect(renderedOrder()).toEqual(["t-a", "t-b"]);

    // Reorder t-b above t-a via context menu; dispatch acks BEFORE the shell echo arrives.
    const betaCard = container.querySelector<HTMLElement>('[data-thread-card="t-b"]')!;
    act(() => {
      betaCard.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    });
    const moveUp = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
    ).find((item) => item.textContent === "Move up")!;
    act(() => {
      moveUp.click();
    });
    expect(renderedOrder()).toEqual(["t-b", "t-a"]);

    // Ack all reorder RPCs while shell still holds the old keys ("a0", "b0") -> settled: true.
    await act(async () => {
      for (const resolve of pendingResolvers) resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(renderedOrder()).toEqual(["t-b", "t-a"]);

    // Shell echoes the new order keys for every updated thread, permanently pruning settled overrides.
    const nextOrder = { "t-a": "a0", "t-b": "b0" };
    for (const [cmd] of dispatchCommand.mock.calls) {
      const reorder = cmd as { readonly threadId: "t-a" | "t-b"; readonly orderKey: string };
      nextOrder[reorder.threadId] = reorder.orderKey;
    }
    act(() => {
      useCockpitStore.setState({ shell: makeOrderedShell(nextOrder["t-a"], nextOrder["t-b"]) });
    });
    expect(renderedOrder()).toEqual(["t-b", "t-a"]);

    // Later external reorder restores ("a0", "b0"); stale overrides must NOT resurrect.
    act(() => {
      useCockpitStore.setState({ shell: makeOrderedShell("a0", "b0") });
    });
    expect(renderedOrder()).toEqual(["t-a", "t-b"]);
  });
});
