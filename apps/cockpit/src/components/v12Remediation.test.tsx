import type {
  WireOrchestrationProjectShell,
  WireOrchestrationV2ProjectedTurnItem,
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
import { CommandPalette } from "./CommandPalette.tsx";
import { FleetRail } from "./FleetRail.tsx";
import { StreamHeader } from "./StreamHeader.tsx";

const T0 = "2026-11-27T10:00:00.000Z";
const T0_MS = Date.parse(T0);

function makeProject(id = "proj-1", title = "Hobotnica"): WireOrchestrationProjectShell {
  return {
    id,
    title,
    workspaceRoot: "/workspace/hobotnica",
    defaultModelSelection: { instanceId: "claudeAgent", model: "claude-opus-4-6" },
    scripts: [],
    createdAt: T0,
    updatedAt: T0,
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
    title: `Thread ${id}`,
    providerInstanceId: "claudeAgent",
    modelSelection: { instanceId: "claudeAgent", model: "claude-opus-4-6" },
    runtimeMode: "auto",
    interactionMode: "default",
    branch: "feat/cockpit",
    worktreePath: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
    forkedFrom: null,
    activeProviderThreadId: null,
    latestRunId: null,
    activeRunId: null,
    status: "idle",
    pendingRuntimeRequest: null,
    pendingOperatorActionCount: 0,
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
      title: `Thread ${threadId}`,
      providerInstanceId: "claudeAgent",
      modelSelection: { instanceId: "claudeAgent", model: "claude-opus-4-6" },
      runtimeMode: "auto",
      interactionMode: "default",
      branch: "feat/cockpit",
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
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
    turnItems: [],
    checkpointScopes: [],
    contextHandoffs: [],
    contextTransfers: [],
    visibleTurnItems: [],
    updatedAt: T0,
    ...overrides,
  };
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
    role: "reviewer",
    title: overrides.subagentId,
    providerInstanceId: "codex",
    providerDriver: "codex",
    model: "gpt-5.4",
    cwd: null,
    projectName: null,
    phase: "thinking",
    activeToolName: null,
    currentActivityLabel: "Reviewing diff",
    latestSnippet: "Analyzing architecture",
    planProgress: null,
    workingSet: [],
    tokenUsage: null,
    pendingActions: [],
    nativeSessionId: null,
    startedAtMs: T0_MS,
    updatedAtMs: T0_MS + 10_000,
    completedAtMs: null,
    ...overrides,
  };
}

function setWindowWidth(width: number): void {
  Object.defineProperty(window, "innerWidth", {
    value: width,
    configurable: true,
    writable: true,
  });
  window.dispatchEvent(new Event("resize"));
}

describe("v1.2 Council remediation — overlays, shared Fleet visibility, and lazy error boundaries", () => {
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

  it("at 900px with Fleet overlay open and pending approvals, Alt+U and Fleet Review both close Fleet overlay and focus the visible Approve button", async () => {
    await Promise.all([
      import("./FleetRail.tsx"),
      import("./NeedsYouTray.tsx"),
      import("./StreamColumn.tsx"),
    ]);

    const threadId = "thread-overlay-needs-you";
    const childThreadId = "child-approval-1";
    const childRequestId = "req-child-approve-1";
    const initialize = vi.fn().mockResolvedValue({ authenticated: true });
    const getTurnItem = vi.fn().mockResolvedValue({
      item: {
        id: `turn-item:runtime-request:${childRequestId}`,
        type: "approval_request" as const,
        threadId: childThreadId,
        runId: "run-child-1",
        nodeId: "node-child-1",
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "waiting" as const,
        title: "Approve child shell step",
        startedAt: T0,
        completedAt: null,
        updatedAt: T0,
        requestId: childRequestId,
        requestKind: "command" as const,
        prompt: "vp test",
      },
    });

    const shell = {
      ...createInitialShellState(),
      synchronized: true,
      projectsById: { "proj-1": makeProject() },
      threadsById: {
        [threadId]: makeThreadShell(threadId, {
          title: "Overlay Approval Thread",
          pendingOperatorActionCount: 1,
          activeSubagentCount: 1,
        }),
        [childThreadId]: makeThreadShell(childThreadId, {
          createdBy: "agent",
          creationSource: "provider",
          title: "Codex Worker",
          status: "waiting",
          lineage: {
            parentThreadId: threadId,
            relationshipToParent: "subagent",
            rootThreadId: threadId,
          },
          pendingRuntimeRequest: {
            id: childRequestId,
            kind: "command",
            createdAt: T0,
          },
        }),
      },
    };

    const projection = makeProjection(threadId, {
      runtimeRequests: [
        {
          id: "req-root-approve-1",
          nodeId: "node-root-1",
          providerTurnId: null,
          nativeRequestRef: null,
          kind: "command",
          status: "pending",
          responseCapability: { type: "live", providerSessionId: "sess-1" },
          createdAt: T0,
          resolvedAt: null,
        },
      ],
      turnItems: [
        {
          id: "item-root-approve-1",
          type: "approval_request",
          threadId,
          runId: "run-1",
          nodeId: "node-root-1",
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "waiting",
          title: "Approve root command",
          startedAt: T0,
          completedAt: null,
          updatedAt: T0,
          requestId: "req-root-approve-1",
          requestKind: "command",
          prompt: "git status",
        },
      ],
    });

    const subagentTelemetryByKey: Record<string, WireSubagentTelemetryEntry> = {
      [childThreadId]: makeTelemetryEntry({
        key: childThreadId,
        subagentId: "sub-worker-1",
        owningThreadId: threadId,
        childThreadId,
        title: "Codex Worker",
        phase: "awaiting_approval",
        pendingActions: [
          {
            kind: "approval",
            targetThreadId: childThreadId,
            requestId: childRequestId,
            audience: "operator",
            summary: "Approve child shell step",
            awaitingSinceMs: T0_MS,
          },
        ],
      }),
    };

    setWindowWidth(900);
    useCockpitStore.setState({
      authStatus: "authenticated",
      connectionState: "connected",
      initialize,
      getTurnItem,
      shell,
      activeThreadId: threadId,
      fleetOpenByThreadId: { [threadId]: true },
      subagentTelemetryByKey,
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId,
        projection,
      },
    });

    await act(async () => {
      root.render(<App />);
      await Promise.resolve();
      await Promise.resolve();
    });

    // Fleet renders as a covering overlay at 900px.
    expect(container.querySelector('[data-right-panel-overlay="fleet"]')).not.toBeNull();

    // 1. Alt+U dismisses the covering Fleet overlay AND focuses the visible Approve button.
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { code: "KeyU", key: "u", altKey: true, cancelable: true }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(useCockpitStore.getState().fleetOpenByThreadId[threadId]).toBe(false);
    expect(container.querySelector('[data-right-panel-overlay="fleet"]')).toBeNull();
    const trayAfterAltU = container.querySelector('[aria-label="Needs You action tray"]');
    expect(trayAfterAltU).not.toBeNull();
    expect(trayAfterAltU?.contains(document.activeElement)).toBe(true);
    expect(document.activeElement?.textContent).toContain("Approve");

    // 2. Re-open Fleet overlay and click Fleet's amber Review button -> closes overlay AND focuses Approve.
    await act(async () => {
      useCockpitStore.getState().setFleetRailOpen(threadId, true);
      await Promise.resolve();
      await Promise.resolve();
    });
    const fleetOverlay = container.querySelector('[data-right-panel-overlay="fleet"]');
    expect(fleetOverlay).not.toBeNull();

    const reviewBtn = Array.from(fleetOverlay!.querySelectorAll<HTMLButtonElement>("button")).find(
      (btn) => btn.textContent?.trim() === "Review",
    );
    expect(reviewBtn).toBeDefined();

    await act(async () => {
      reviewBtn!.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(useCockpitStore.getState().fleetOpenByThreadId[threadId]).toBe(false);
    expect(container.querySelector('[data-right-panel-overlay="fleet"]')).toBeNull();
    const childCard = container.querySelector(`[data-request-id="${childRequestId}"]`);
    expect(childCard).not.toBeNull();
    expect(childCard?.contains(document.activeElement)).toBe(true);
    expect(document.activeElement?.textContent).toContain("Approve");
  });

  it("FleetRail Review closes Fleet overlay in <=980px mode even when requestFocusNeedsYou is mocked", () => {
    const threadId = "thread-fleet-mocked";
    const setFleetRailOpen = vi.fn();
    const requestFocusNeedsYou = vi.fn();

    setWindowWidth(900);
    useCockpitStore.setState({
      activeThreadId: threadId,
      subagentTelemetryByKey: {
        "child-1": makeTelemetryEntry({
          key: "child-1",
          subagentId: "sub-1",
          owningThreadId: threadId,
          childThreadId: "child-1",
          phase: "awaiting_approval",
          pendingActions: [
            {
              kind: "approval",
              targetThreadId: "child-1",
              requestId: "req-mock-1",
              audience: "operator",
              summary: "Approve",
              awaitingSinceMs: T0_MS,
            },
          ],
        }),
      },
      setFleetRailOpen,
      requestFocusNeedsYou,
    });

    act(() => {
      root.render(<FleetRail threadId={threadId} />);
    });

    const reviewBtn = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
      (btn) => btn.textContent?.trim() === "Review",
    );
    expect(reviewBtn).toBeDefined();

    act(() => {
      reviewBtn!.click();
    });

    expect(setFleetRailOpen).toHaveBeenCalledWith(threadId, false);
    expect(requestFocusNeedsYou).toHaveBeenCalledWith({
      childKey: "child-1",
      requestId: "req-mock-1",
    });
    expect(setFleetRailOpen.mock.invocationCallOrder[0]).toBeLessThan(
      requestFocusNeedsYou.mock.invocationCallOrder[0]!,
    );
  });

  it("at 900px with active children and explicit fleet state undefined, CommandPalette Toggle Fleet Rail opens Fleet on the VERY FIRST press and StreamHeader toggles via setFleetRailOpen", () => {
    const threadId = "thread-toggle-900";
    const setFleetRailOpen = vi.fn();
    const setCommandPaletteOpen = vi.fn();

    setWindowWidth(900);
    useCockpitStore.setState({
      activeThreadId: threadId,
      fleetOpenByThreadId: {},
      shell: {
        ...createInitialShellState(),
        synchronized: true,
        projectsById: { "proj-1": makeProject() },
        threadsById: {
          [threadId]: makeThreadShell(threadId, { activeSubagentCount: 2 }),
        },
      },
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId,
        projection: makeProjection(threadId),
      },
      subagentTelemetryByKey: {
        "child-a": makeTelemetryEntry({
          key: "child-a",
          subagentId: "sub-a",
          owningThreadId: threadId,
        }),
        "child-b": makeTelemetryEntry({
          key: "child-b",
          subagentId: "sub-b",
          owningThreadId: threadId,
        }),
      },
      setFleetRailOpen,
      setCommandPaletteOpen,
    });

    act(() => {
      root.render(<CommandPalette onStartDraft={vi.fn()} />);
    });

    const toggleFleetOption = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button[role="option"]'),
    ).find((btn) => btn.textContent?.includes("Toggle Fleet Rail"));
    expect(toggleFleetOption).toBeDefined();

    act(() => {
      toggleFleetOption!.click();
    });

    expect(setFleetRailOpen).toHaveBeenCalledTimes(1);
    expect(setFleetRailOpen).toHaveBeenCalledWith(threadId, true);
    expect(setCommandPaletteOpen).toHaveBeenCalledWith(false);

    // StreamHeader standalone (no fleetVisible prop) uses the exact same shared helper at 900px.
    setFleetRailOpen.mockClear();
    act(() => {
      root.render(<StreamHeader />);
    });
    const headerFleetBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Toggle Fleet Rail (Alt+3)"]',
    )!;
    expect(headerFleetBtn.getAttribute("aria-pressed")).toBe("false");
    act(() => {
      headerFleetBtn.click();
    });
    expect(setFleetRailOpen).toHaveBeenCalledWith(threadId, true);
  });

  it("isolates a rejected NewThreadDraft lazy import inside App's PanelErrorBoundary while keeping NavRail mounted, and Retry re-invokes the loader and recovers", async () => {
    vi.resetModules();
    let loadAttempts = 0;
    vi.doMock("./NewThreadDraft.tsx", () => ({
      get NewThreadDraft() {
        loadAttempts += 1;
        if (loadAttempts === 1) {
          throw new Error("NewThreadDraft chunk download failed");
        }
        return function RecoveredNewThreadDraft() {
          return <div data-recovered-draft="true">New Thread Draft Recovered</div>;
        };
      },
    }));

    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const [
        { App: IsolatedApp },
        { useCockpitStore: isolatedStore },
        { createInitialShellState: makeShell },
      ] = await Promise.all([
        import("../App.tsx"),
        import("../state/cockpitStore.ts"),
        import("../state/shellReducer.ts"),
      ]);

      const initialize = vi.fn().mockResolvedValue({ authenticated: true });
      isolatedStore.setState({
        authStatus: "authenticated",
        connectionState: "connected",
        initialize,
        activeThreadId: null,
        shell: {
          ...makeShell(),
          synchronized: true,
          projectsById: { "proj-1": makeProject("proj-1", "Hobotnica") },
        },
      });

      await act(async () => {
        root.render(<IsolatedApp />);
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(loadAttempts).toBe(1);
      const alert = container.querySelector('[role="alert"]');
      expect(alert).not.toBeNull();
      expect(alert?.textContent).toContain("Panel failed to load");
      expect(alert?.textContent).toContain("New Thread");
      expect(alert?.textContent).toContain("NewThreadDraft chunk download failed");
      const retryBtn = Array.from(alert!.querySelectorAll("button")).find(
        (btn) => btn.textContent?.trim() === "Retry",
      );
      expect(retryBtn).toBeDefined();

      // Workspace shell and NavRail remain mounted instead of blanking the React root.
      expect(container.querySelector('[aria-label="Workspace navigation"]')).not.toBeNull();
      expect(container.querySelector('button[aria-label="New thread"]')).not.toBeNull();

      // Clicking Retry re-invokes the dynamic loader a 2nd time and renders NewThreadDraft cleanly.
      await act(async () => {
        retryBtn!.click();
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(loadAttempts).toBe(2);
      expect(container.querySelector('[role="alert"]')).toBeNull();
      expect(container.querySelector('[data-recovered-draft="true"]')?.textContent).toBe(
        "New Thread Draft Recovered",
      );
    } finally {
      consoleErrorSpy.mockRestore();
      vi.doUnmock("./NewThreadDraft.tsx");
      vi.resetModules();
    }
  });

  it("focuses the composer when the stream loads after Alt+2", async () => {
    vi.resetModules();
    const streamReady = Promise.withResolvers<void>();
    vi.doMock("./StreamColumn.tsx", async (importOriginal) => {
      await streamReady.promise;
      return importOriginal();
    });

    try {
      const [{ App: IsolatedApp }, { useCockpitStore: isolatedStore }] = await Promise.all([
        import("../App.tsx"),
        import("../state/cockpitStore.ts"),
      ]);
      const threadId = "thread-cold-stream";
      isolatedStore.setState({
        authStatus: "authenticated",
        connectionState: "connected",
        initialize: vi.fn().mockResolvedValue({ authenticated: true }),
        activeThreadId: threadId,
        shell: {
          ...createInitialShellState(),
          synchronized: true,
          projectsById: { "proj-1": makeProject() },
          threadsById: { [threadId]: makeThreadShell(threadId) },
        },
      });

      await act(async () => root.render(<IsolatedApp />));
      expect(container.querySelector('[aria-label="Workspace navigation"]')).not.toBeNull();
      expect(container.querySelector("main textarea")).toBeNull();

      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      act(() => {
        window.dispatchEvent(
          new KeyboardEvent("keydown", {
            code: "Digit2",
            key: "2",
            altKey: true,
            cancelable: true,
          }),
        );
        vi.runOnlyPendingTimers();
      });
      vi.useRealTimers();

      await act(async () => {
        streamReady.resolve();
        await vi.dynamicImportSettled();
      });
      const textarea = container.querySelector("main textarea");
      expect(textarea).not.toBeNull();
      expect(document.activeElement).toBe(textarea);
    } finally {
      streamReady.resolve();
      vi.useRealTimers();
      vi.doUnmock("./StreamColumn.tsx");
      vi.resetModules();
    }
  });

  it("cancels pending composer focus if Alt+1 moves focus before StreamColumn resolves", async () => {
    vi.resetModules();
    const streamReady = Promise.withResolvers<void>();
    vi.doMock("./StreamColumn.tsx", async (importOriginal) => {
      await streamReady.promise;
      return importOriginal();
    });

    try {
      const [{ App: IsolatedApp }, { useCockpitStore: isolatedStore }] = await Promise.all([
        import("../App.tsx"),
        import("../state/cockpitStore.ts"),
      ]);
      const threadId = "thread-focus-cancel";
      isolatedStore.setState({
        authStatus: "authenticated",
        connectionState: "connected",
        initialize: vi.fn().mockResolvedValue({ authenticated: true }),
        activeThreadId: threadId,
        shell: {
          ...createInitialShellState(),
          synchronized: true,
          projectsById: { "proj-1": makeProject() },
          threadsById: { [threadId]: makeThreadShell(threadId) },
        },
      });

      await act(async () => root.render(<IsolatedApp />));
      const navSearch = container.querySelector<HTMLInputElement>(
        '[aria-label="Workspace navigation"] input',
      );
      expect(navSearch).not.toBeNull();

      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      act(() => {
        window.dispatchEvent(
          new KeyboardEvent("keydown", {
            code: "Digit2",
            key: "2",
            altKey: true,
            cancelable: true,
          }),
        );
        window.dispatchEvent(
          new KeyboardEvent("keydown", {
            code: "Digit1",
            key: "1",
            altKey: true,
            cancelable: true,
          }),
        );
        vi.runOnlyPendingTimers();
      });
      vi.useRealTimers();

      await act(async () => {
        streamReady.resolve();
        await vi.dynamicImportSettled();
      });
      expect(container.querySelector("main textarea")).not.toBeNull();
      expect(document.activeElement).toBe(navSearch);
    } finally {
      streamReady.resolve();
      vi.useRealTimers();
      vi.doUnmock("./StreamColumn.tsx");
      vi.resetModules();
    }
  });

  it("isolates a rejected DelegationWaveCard lazy import inside Timeline's PanelErrorBoundary while keeping surrounding messages mounted", async () => {
    vi.resetModules();
    vi.doMock("./DelegationWaveCard.tsx", () => ({
      get DelegationWaveCard() {
        throw new Error("DelegationWaveCard chunk failed");
      },
    }));

    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const [
        { Timeline: IsolatedTimeline },
        { useCockpitStore: isolatedStore },
        { createInitialActiveThreadState: makeActiveThread },
      ] = await Promise.all([
        import("./Timeline.tsx"),
        import("../state/cockpitStore.ts"),
        import("../state/threadSync.ts"),
      ]);

      const threadId = "thread-wave-boundary";
      const userRow: WireOrchestrationV2ProjectedTurnItem = {
        position: 0,
        visibility: "local",
        sourceThreadId: threadId,
        sourceItemId: "item-user-1",
        item: {
          id: "item-user-1",
          type: "user_message",
          threadId,
          runId: "run-1",
          nodeId: null,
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
          messageId: "msg-1",
          inputIntent: "turn_start",
          text: "Keep this user prompt visible",
          attachments: [],
        },
      };
      const subRow: WireOrchestrationV2ProjectedTurnItem = {
        position: 1,
        visibility: "local",
        sourceThreadId: threadId,
        sourceItemId: "item-sub-1",
        item: {
          id: "item-sub-1",
          type: "subagent",
          threadId,
          runId: "run-1",
          nodeId: "node-1",
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 2,
          status: "running",
          title: "Reviewer A",
          startedAt: T0,
          completedAt: null,
          updatedAt: T0,
          subagentId: "sub-a",
          childThreadId: "child-a",
          origin: "app_owned",
          providerInstanceId: "codex",
          driver: "codex",
          prompt: "Review",
          progress: "Working",
          result: null,
        },
      };

      isolatedStore.setState({
        activeThreadId: threadId,
        activeThread: {
          ...makeActiveThread(),
          threadId,
          projection: makeProjection(threadId, {
            visibleTurnItems: [userRow, subRow],
            turnItems: [userRow.item, subRow.item],
          }),
        },
      });

      await act(async () => {
        root.render(<IsolatedTimeline threadId={threadId} onOpenImage={vi.fn()} />);
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(container.textContent).toContain("Keep this user prompt visible");
      const alert = container.querySelector('[role="alert"]');
      expect(alert).not.toBeNull();
      expect(alert?.textContent).toContain("Delegation Wave");
      expect(alert?.textContent).toContain("DelegationWaveCard chunk failed");
    } finally {
      consoleErrorSpy.mockRestore();
      vi.doUnmock("./DelegationWaveCard.tsx");
      vi.resetModules();
    }
  });

  it("renders lastError below StreamHeader with expand toggle, wires Alt+T and 3-zone Alt+3, and keeps overlay drawers accessible outside inert workspace", async () => {
    await Promise.all([import("./FleetRail.tsx"), import("./LiveChildInspector.tsx")]);

    const threadId = "thread-wave3d";
    const childThreadId = "child-wave3d";
    const initialize = vi.fn().mockResolvedValue({ authenticated: true });

    const shell = {
      ...createInitialShellState(),
      synchronized: true,
      projectsById: { "proj-1": makeProject() },
      threadsById: {
        [threadId]: makeThreadShell(threadId, {
          title: "Wave 3D Shell",
          activeSubagentCount: 1,
        }),
        [childThreadId]: makeThreadShell(childThreadId, {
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

    setWindowWidth(1280);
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
        projection: makeProjection(threadId, {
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

    // 1. Error banner renders BELOW StreamHeader with role="alert", status-failed-surface, and click-to-expand.
    const main = container.querySelector("main")!;
    const header = main.querySelector("header")!;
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

    // 3. In 3-zone inspect mode (1280px: !showFleet && showInspector), Alt+3 closes Inspector and opens Fleet!
    expect(useCockpitStore.getState().inspectedChild.target).not.toBeNull();
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { code: "Digit3", key: "3", altKey: true, cancelable: true }),
      );
    });
    expect(useCockpitStore.getState().inspectedChild.target).toBeNull();
    expect(useCockpitStore.getState().fleetOpenByThreadId[threadId]).toBe(true);

    // 4. At 900px, Fleet overlay drawer sits OUTSIDE the inert workspace grid and uses dialog semantics + scrim.
    await act(async () => {
      setWindowWidth(900);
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
