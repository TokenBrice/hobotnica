import type {
  WireOrchestrationProjectShell,
  WireOrchestrationV2ProjectedTurnItem,
  WireOrchestrationV2ThreadProjection,
  WireOrchestrationV2ThreadShell,
  WireProviderStatus,
  WirePullRequestChecks,
  WirePullRequestSummary,
  WireSubagentTelemetryEntry,
} from "@hobotnica/contracts/cockpitWireTypes";
import { act, createRef, lazy, Suspense } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { App, PanelErrorBoundary } from "../App.tsx";
import { loadWordsMarkdown } from "../markdown/wordsBridge.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import { createInitialShellState } from "../state/shellReducer.ts";
import { createInitialActiveThreadState } from "../state/threadSync.ts";
import { CommandPalette } from "./CommandPalette.tsx";
import { MarkdownContent } from "./MarkdownContent.tsx";
import { MermaidDiagram } from "./MermaidDiagram.tsx";
import { NavRail } from "./NavRail.tsx";
import { NeedsYouTray } from "./NeedsYouTray.tsx";
import { PullRequestPill } from "./PullRequestPill.tsx";
import { Timeline } from "./Timeline.tsx";

const T0 = "2026-11-27T10:00:00.000Z";
const T1 = "2026-11-27T10:05:00.000Z";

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
    runtimeMode: "full-access",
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
      runtimeMode: "full-access",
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
    startedAtMs: 1_700_000_000_000,
    updatedAtMs: 1_700_000_010_000,
    completedAtMs: null,
    ...overrides,
  };
}

function setNativeInputValue(element: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  setter?.call(element, value);
  element.dispatchEvent(new Event("input", { bubbles: true }));
}

function setWindowWidth(width: number): void {
  Object.defineProperty(window, "innerWidth", {
    value: width,
    configurable: true,
    writable: true,
  });
  window.dispatchEvent(new Event("resize"));
}

describe("Stage 3 Track 3C polish, PR pill, Command Palette, Mermaid, and spatial presets", () => {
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
    vi.useRealTimers();
    act(() => {
      root.unmount();
    });
    container.remove();
    useCockpitStore.setState(originalStoreState, true);
    useCockpitStore.getState().reset();
    vi.restoreAllMocks();
  });

  it("PullRequestPill loads summary/checks, re-fetches on prRefreshGeneration, requires confirmation before merge with expectedHeadSha, and opens external URLs", async () => {
    const initialSummary: WirePullRequestSummary = {
      provider: "github",
      projectId: "proj-1",
      repository: "acme/hobotnica",
      number: 42,
      title: "Add cockpit Stage 3 spatial layout",
      url: "https://github.com/acme/hobotnica/pull/42",
      state: "open",
      isDraft: false,
      headBranch: "feat/stage3",
      baseBranch: "main",
      updatedAt: T0,
      additions: 412,
      deletions: 38,
      changedFiles: 9,
      reviewDecision: "approved",
      checksState: "passing",
      mergeability: "mergeable",
      headSha: "abc123def456",
    };
    const refreshedSummary: WirePullRequestSummary = {
      ...initialSummary,
      title: "Add cockpit Stage 3 spatial layout (updated)",
      headSha: "deadbeef9999",
    };
    const checksPayload: WirePullRequestChecks = {
      state: "open",
      checks: [
        {
          name: "CI / typecheck",
          status: "success",
          description: "Passed in 18s",
          url: "https://github.com/acme/hobotnica/actions/runs/99",
          required: true,
        },
      ],
    };

    const getPullRequestSummary = vi
      .fn()
      .mockResolvedValueOnce(initialSummary)
      .mockResolvedValueOnce(refreshedSummary)
      .mockResolvedValueOnce({ ...refreshedSummary, state: "merged" });
    const getPullRequestChecks = vi.fn().mockResolvedValue(checksPayload);
    const runPullRequestAction = vi
      .fn()
      .mockResolvedValue({ ...refreshedSummary, state: "merged" });
    const openExternal = vi.fn().mockResolvedValue(undefined);

    useCockpitStore.setState({
      getPullRequestSummary,
      getPullRequestChecks,
      runPullRequestAction,
      openExternal,
      prRefreshGeneration: 0,
    });

    const thread = makeThreadShell("thread-pr", {
      pullRequests: [
        {
          host: "github.com",
          repository: "acme/hobotnica",
          number: 42,
          url: "https://github.com/acme/hobotnica/pull/42",
          source: "agent",
          linkedAt: T0,
          snapshot: {
            state: "open",
            title: "Add cockpit Stage 3 spatial layout",
            headBranch: "feat/stage3",
            baseBranch: "main",
            isDraft: false,
            updatedAt: T0,
            syncedAt: T0,
            checksState: "passing",
          },
          stack: null,
        },
        {
          host: "github.com",
          repository: "acme/hobotnica",
          number: 41,
          url: "https://github.com/acme/hobotnica/pull/41",
          source: "manual",
          linkedAt: T0,
          snapshot: {
            state: "merged",
            title: "Stage 2 foundation",
            headBranch: "feat/stage2",
            baseBranch: "main",
            isDraft: false,
            updatedAt: T0,
            syncedAt: T0,
          },
          stack: null,
        },
      ],
    });

    act(() => {
      root.render(<PullRequestPill thread={thread} />);
    });

    const pillButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label*="Pull request #42"]',
    );
    expect(pillButton).not.toBeNull();
    expect(pillButton?.textContent).toContain("#42");
    expect(pillButton?.textContent).toContain("open");
    expect(pillButton?.textContent).toContain("+1");

    await import("./PullRequestPopover.tsx");
    await act(async () => {
      pillButton!.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(getPullRequestSummary).toHaveBeenCalledTimes(1);
    expect(getPullRequestSummary).toHaveBeenCalledWith({
      projectId: "proj-1",
      host: "github.com",
      repository: "acme/hobotnica",
      number: 42,
    });
    expect(getPullRequestChecks).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain("Add cockpit Stage 3 spatial layout");
    expect(container.textContent).toContain("feat/stage3 -> main");
    expect(container.textContent).toContain("+412");
    expect(container.textContent).toContain("-38");
    expect(container.textContent).toContain("9 files");
    expect(container.textContent).toContain("CI / typecheck");
    expect(container.textContent).toContain("required");

    // Re-fetches automatically when prRefreshGeneration increments while open.
    await act(async () => {
      useCockpitStore.setState({ prRefreshGeneration: 1 });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(getPullRequestSummary).toHaveBeenCalledTimes(2);
    expect(getPullRequestChecks).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain("(updated)");

    // External URLs open via openExternal.
    const openGitHubBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Open on GitHub"),
    );
    const checkLinkBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Open check CI / typecheck"]',
    );
    expect(openGitHubBtn).toBeDefined();
    expect(checkLinkBtn).not.toBeNull();

    await act(async () => {
      openGitHubBtn!.click();
      checkLinkBtn!.click();
      await Promise.resolve();
    });
    expect(openExternal).toHaveBeenCalledWith("https://github.com/acme/hobotnica/pull/42");
    expect(openExternal).toHaveBeenCalledWith("https://github.com/acme/hobotnica/actions/runs/99");

    // First click on Merge asks for confirmation rather than merging immediately.
    const mergeBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Merge (Squash)"),
    );
    expect(mergeBtn).toBeDefined();
    act(() => {
      mergeBtn!.click();
    });
    expect(runPullRequestAction).not.toHaveBeenCalled();

    const confirmBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Confirm Squash"),
    );
    expect(confirmBtn).toBeDefined();
    await act(async () => {
      confirmBtn!.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(runPullRequestAction).toHaveBeenCalledWith({
      projectId: "proj-1",
      host: "github.com",
      repository: "acme/hobotnica",
      number: 42,
      action: "merge",
      mergeMethod: "squash",
      expectedHeadSha: "deadbeef9999",
      replyWithSummary: true,
    });
  });

  it("CommandPalette filters quick actions, debounces orchestration.searchThreads for settled threads, and selects on Enter", async () => {
    vi.useFakeTimers();
    const selectThread = vi.fn();
    const setCommandPaletteOpen = vi.fn();
    const onStartDraft = vi.fn();
    const searchThreads = vi.fn().mockResolvedValue({
      matches: [
        {
          threadId: "thread-settled-99",
          projectId: "proj-1",
          source: "assistant",
          snippet: "Migrated <script>alert(1)</script> settled auth pipeline",
          messageCreatedAt: T0,
        },
      ],
      threads: [
        makeThreadShell("thread-settled-99", {
          title: "Auth migration archive",
          settledAt: T0,
          updatedAt: T0,
        }),
      ],
    });

    const shell = {
      ...createInitialShellState(),
      synchronized: true,
      projectsById: { "proj-1": makeProject() },
      threadsById: {
        "thread-active-1": makeThreadShell("thread-active-1", {
          title: "Active feature build",
          updatedAt: T1,
        }),
      },
    };

    useCockpitStore.setState({
      shell,
      activeThreadId: "thread-active-1",
      commandPaletteOpen: true,
      selectThread,
      setCommandPaletteOpen,
      searchThreads,
    });

    act(() => {
      root.render(<CommandPalette onStartDraft={onStartDraft} />);
    });

    const input = container.querySelector<HTMLInputElement>(
      'input[aria-label="Search commands and threads"]',
    );
    expect(input).not.toBeNull();
    expect(container.textContent).toContain("Toggle Fleet Rail");
    expect(container.textContent).toContain("New thread");

    // Filter to a quick action and verify live filtering.
    act(() => {
      setNativeInputValue(input!, "Council");
    });
    expect(container.textContent).toContain("Toggle Council Compare");
    expect(container.textContent).not.toContain("Refresh Providers");

    // Query for a settled thread not present in local active shell state.
    act(() => {
      setNativeInputValue(input!, "migration");
    });
    expect(searchThreads).not.toHaveBeenCalled();

    await act(async () => {
      vi.advanceTimersByTime(160);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(searchThreads).toHaveBeenCalledWith({ query: "migration", limit: 25 });
    expect(container.textContent).toContain("Auth migration archive");
    expect(container.textContent).toContain("settled");
    expect(container.querySelector("script")).toBeNull();

    // Press Enter to select the matched settled thread.
    const dialogHost = container.firstElementChild as HTMLElement;
    act(() => {
      dialogHost.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
      );
    });

    expect(selectThread).toHaveBeenCalledWith("thread-settled-99");
    expect(setCommandPaletteOpen).toHaveBeenCalledWith(false);
  });

  it("MermaidDiagram renders lazy sanitized SVG in MarkdownContent and toggles Source cleanly", async () => {
    const markdown = ["```mermaid", "flowchart LR", "  A[Orchestrator] --> B[Fleet]", "```"].join(
      "\n",
    );

    act(() => {
      root.render(<MarkdownContent markdown={markdown} />);
    });

    await act(async () => {
      await loadWordsMarkdown();
      const pele = await import("pele/lazy");
      await pele.load("flowchart");
      for (let step = 0; step < 8; step += 1) {
        await Promise.resolve();
      }
    });

    expect(container.textContent).toContain("mermaid");
    const diagramHost = container.querySelector<HTMLDivElement>('[data-mermaid-diagram="true"]');
    expect(diagramHost).not.toBeNull();
    const svg = diagramHost?.querySelector("svg");
    expect(svg).not.toBeNull();
    expect(diagramHost?.querySelector("script")).toBeNull();
    expect(diagramHost?.querySelector("a")).toBeNull();

    const toggleBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Show Mermaid source"]',
    );
    expect(toggleBtn).not.toBeNull();
    act(() => {
      toggleBtn!.click();
    });
    expect(container.textContent).toContain("flowchart LR");
    expect(container.textContent).toContain("A[Orchestrator] --> B[Fleet]");

    // Standalone MermaidDiagram handles parse failures gracefully without throwing.
    act(() => {
      root.render(<MermaidDiagram source="unknownDiagramType %%%" />);
    });
    await act(async () => {
      await import("pele/lazy");
      for (let step = 0; step < 8; step += 1) {
        await Promise.resolve();
      }
    });
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "Mermaid render failed",
    );
    expect(container.textContent).toContain("unknownDiagramType %%%");
  });

  it("NavRail colors ArmMeter segments per active child provider and NeedsYouTray auto-expands on focusNeedsYouNonce", async () => {
    const shell = {
      ...createInitialShellState(),
      synchronized: true,
      projectsById: { "proj-1": makeProject() },
      threadsById: {
        "thread-1": makeThreadShell("thread-1", {
          title: "Multi-provider fleet",
          activeSubagentCount: 2,
        }),
      },
    };
    const subagentTelemetryByKey: Record<string, WireSubagentTelemetryEntry> = {
      "child-codex": makeTelemetryEntry({
        key: "child-codex",
        subagentId: "sub-codex",
        owningThreadId: "thread-1",
        providerDriver: "codex",
        providerInstanceId: "codex",
        startedAtMs: 1_700_000_001_000,
      }),
      "child-claude": makeTelemetryEntry({
        key: "child-claude",
        subagentId: "sub-claude",
        owningThreadId: "thread-1",
        providerDriver: "claudeAgent",
        providerInstanceId: "claudeAgent",
        startedAtMs: 1_700_000_002_000,
      }),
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
    expect(activeBadge?.textContent).toContain("2");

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
          createdAt: T0,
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
          startedAt: T0,
          completedAt: null,
          updatedAt: T0,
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

  it("Timeline collapses consecutive subagent turn items of the same wave into a single DelegationWaveCard", async () => {
    await import("./DelegationWaveCard.tsx");
    const subRow1: WireOrchestrationV2ProjectedTurnItem = {
      position: 0,
      visibility: "local",
      sourceThreadId: "thread-wave",
      sourceItemId: "item-sub-1",
      item: {
        id: "item-sub-1",
        type: "subagent",
        threadId: "thread-wave",
        runId: "run-w1",
        nodeId: "node-1",
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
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
        prompt: "Review security",
        progress: "Scanning files",
        result: null,
      },
    };
    const subRow2: WireOrchestrationV2ProjectedTurnItem = {
      position: 1,
      visibility: "local",
      sourceThreadId: "thread-wave",
      sourceItemId: "item-sub-2",
      item: {
        id: "item-sub-2",
        type: "subagent",
        threadId: "thread-wave",
        runId: "run-w1",
        nodeId: "node-2",
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 2,
        status: "running",
        title: "Reviewer B",
        startedAt: T0,
        completedAt: null,
        updatedAt: T0,
        subagentId: "sub-b",
        childThreadId: "child-b",
        origin: "app_owned",
        providerInstanceId: "claudeAgent",
        driver: "claudeAgent",
        prompt: "Review performance",
        progress: "Checking loops",
        result: null,
      },
    };

    const projection = makeProjection("thread-wave", {
      visibleTurnItems: [subRow1, subRow2],
      turnItems: [subRow1.item, subRow2.item],
    });

    useCockpitStore.setState({
      activeThreadId: "thread-wave",
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: "thread-wave",
        projection,
      },
    });

    await act(async () => {
      root.render(<Timeline threadId="thread-wave" fleetVisible={true} onOpenImage={vi.fn()} />);
      await Promise.resolve();
      await Promise.resolve();
    });

    // Two consecutive subagent rows in run-w1:wave-0 collapse into exactly ONE wave anchor.
    const timelineItems = container.querySelectorAll(".timeline-item");
    expect(timelineItems.length).toBe(1);
    expect(container.textContent).toContain("Wave 1");
  });

  it("App resolves spatial grid presets and handles AZERTY event.code shortcuts across desktop and 1250px half-tile", async () => {
    const initialize = vi.fn().mockResolvedValue({ authenticated: true });
    const shell = {
      ...createInitialShellState(),
      synchronized: true,
      projectsById: { "proj-1": makeProject() },
      threadsById: {
        "thread-1": makeThreadShell("thread-1", {
          title: "Orchestrator Main",
          activeSubagentCount: 2,
        }),
        "thread-2": makeThreadShell("thread-2", {
          title: "Blocked Thread",
          pendingOperatorActionCount: 1,
          pendingRuntimeRequest: { id: "req-2", kind: "command", createdAt: T0 },
        }),
      },
    };
    const projection = makeProjection("thread-1");
    const subagentTelemetryByKey: Record<string, WireSubagentTelemetryEntry> = {
      "child-1": makeTelemetryEntry({
        key: "child-1",
        subagentId: "sub-1",
        owningThreadId: "thread-1",
        childThreadId: "child-1",
        title: "Codex Reviewer",
        providerDriver: "codex",
      }),
      "child-2": makeTelemetryEntry({
        key: "child-2",
        subagentId: "sub-2",
        owningThreadId: "thread-1",
        childThreadId: "child-2",
        title: "Claude Reviewer",
        providerDriver: "claudeAgent",
        startedAtMs: 1_700_000_005_000,
      }),
    };

    const selectThread = vi.fn((nextId: string | null) => {
      useCockpitStore.setState({ activeThreadId: nextId });
    });

    useCockpitStore.setState({
      authStatus: "authenticated",
      connectionState: "connected",
      initialize,
      selectThread,
      shell,
      activeThreadId: "thread-1",
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: "thread-1",
        projection,
      },
      subagentTelemetryByKey,
      fleetOpenByThreadId: { "thread-1": false },
    });

    await act(async () => {
      root.render(<App />);
      await Promise.resolve();
    });

    const getWorkspaceRoot = () => container.querySelector<HTMLDivElement>("[data-spatial-preset]");
    expect(getWorkspaceRoot()?.getAttribute("data-spatial-preset")).toBe("solo");

    // Alt+Digit3 toggles Fleet Rail open -> "fleet" preset.
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { code: "Digit3", key: '"', altKey: true, cancelable: true }),
      );
    });
    expect(getWorkspaceRoot()?.getAttribute("data-spatial-preset")).toBe("fleet");

    // Alt+KeyC toggles Council Compare takeover -> "compare" preset.
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { code: "KeyC", key: "c", altKey: true, cancelable: true }),
      );
    });
    expect(getWorkspaceRoot()?.getAttribute("data-spatial-preset")).toBe("compare");

    // Escape closes Compare back to "fleet".
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
    });
    expect(getWorkspaceRoot()?.getAttribute("data-spatial-preset")).toBe("fleet");

    // Alt+Digit4 inspects first active agent -> "inspect" preset, then Alt+KeyP pins it for compare.
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { code: "Digit4", key: "'", altKey: true, cancelable: true }),
      );
    });
    expect(getWorkspaceRoot()?.getAttribute("data-spatial-preset")).toBe("inspect");
    expect(useCockpitStore.getState().inspectedChild.target?.key).toBe("child-1");

    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { code: "KeyP", key: "p", altKey: true, cancelable: true }),
      );
    });
    expect(useCockpitStore.getState().pinnedCompareKeysByThreadId["thread-1"]).toContain("child-1");

    // Ctrl+KeyK toggles Command Palette.
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { code: "KeyK", key: "k", ctrlKey: true, cancelable: true }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(useCockpitStore.getState().commandPaletteOpen).toBe(true);
    expect(container.querySelector('[role="dialog"][aria-label="Command palette"]')).not.toBeNull();

    // Escape closes Command Palette without closing Inspector underneath.
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
    });
    expect(useCockpitStore.getState().commandPaletteOpen).toBe(false);
    expect(useCockpitStore.getState().inspectedChild.target?.key).toBe("child-1");

    // At 1250px (desktop inline > 980px), Ctrl+B collapses & expands the inline sidebar cleanly.
    act(() => {
      setWindowWidth(1250);
    });
    expect(getWorkspaceRoot()?.getAttribute("data-half-tile")).toBe("false");
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { code: "KeyB", key: "b", ctrlKey: true, cancelable: true }),
      );
    });
    expect(useCockpitStore.getState().uiPrefs.sidebarCollapsed).toBe(true);
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { code: "KeyB", key: "b", ctrlKey: true, cancelable: true }),
      );
    });
    expect(useCockpitStore.getState().uiPrefs.sidebarCollapsed).toBe(false);

    // Resize to 900px (right-panel overlay <= 980px).
    act(() => {
      setWindowWidth(900);
    });
    expect(getWorkspaceRoot()?.getAttribute("data-half-tile")).toBe("true");
    expect(getWorkspaceRoot()?.getAttribute("data-spatial-preset")).toBe("fleet");

    // Alt+BracketRight switches narrow-tile Orchestrate -> Inspect overlay.
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          code: "BracketRight",
          key: "$",
          altKey: true,
          cancelable: true,
        }),
      );
    });
    expect(useCockpitStore.getState().halfTileMode).toBe("inspect");
    expect(getWorkspaceRoot()?.getAttribute("data-spatial-preset")).toBe("inspect");

    // Resize to 720px (< 768px): Alt+Digit1 toggles Nav overlay sheet.
    act(() => {
      setWindowWidth(720);
    });
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { code: "Digit1", key: "&", altKey: true, cancelable: true }),
      );
    });
    expect(useCockpitStore.getState().navOverlayOpen).toBe(true);
    expect(container.querySelector('[data-nav-overlay="true"]')).not.toBeNull();

    // Alt+KeyU jumps to next Needs You thread and bumps focusNeedsYouNonce.
    const prevNonce = useCockpitStore.getState().focusNeedsYouNonce;
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { code: "KeyU", key: "u", altKey: true, cancelable: true }),
      );
    });
    expect(selectThread).toHaveBeenCalledWith("thread-2");
    expect(useCockpitStore.getState().focusNeedsYouNonce).toBe(prevNonce + 1);
  });

  it("PullRequestPill disables merge until headSha loads, invalidates confirmation across PR switch, avoids re-fetching on unrelated thread updates, and stops Escape cascade", async () => {
    let resolveSummary42: ((value: WirePullRequestSummary) => void) | null = null;
    const summary42: WirePullRequestSummary = {
      provider: "github",
      projectId: "proj-1",
      repository: "acme/hobotnica",
      number: 42,
      title: "PR 42",
      url: "https://github.com/acme/hobotnica/pull/42",
      state: "open",
      isDraft: false,
      headBranch: "feat/pr-42",
      baseBranch: "main",
      updatedAt: T0,
      checksState: "passing",
      mergeability: "mergeable",
      headSha: "sha-pr-42",
    };
    const summary43: WirePullRequestSummary = {
      ...summary42,
      number: 43,
      title: "PR 43",
      url: "https://github.com/acme/hobotnica/pull/43",
      headBranch: "feat/pr-43",
      headSha: "sha-pr-43",
    };

    const getPullRequestSummary = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<WirePullRequestSummary>((resolve) => {
            resolveSummary42 = resolve;
          }),
      )
      .mockResolvedValueOnce(summary43);
    const getPullRequestChecks = vi.fn().mockResolvedValue({ state: "open", checks: [] });
    const runPullRequestAction = vi.fn().mockResolvedValue(summary42);

    useCockpitStore.setState({
      getPullRequestSummary,
      getPullRequestChecks,
      runPullRequestAction,
      prRefreshGeneration: 0,
    });

    const makePrThread = (updatedAt: string) =>
      makeThreadShell("thread-pr-guard", {
        updatedAt,
        pullRequests: [
          {
            host: "github.com",
            repository: "acme/hobotnica",
            number: 42,
            url: "https://github.com/acme/hobotnica/pull/42",
            source: "agent",
            linkedAt: T0,
            snapshot: {
              state: "open",
              title: "PR 42",
              headBranch: "feat/pr-42",
              baseBranch: "main",
              isDraft: false,
              updatedAt: T0,
              syncedAt: T0,
            },
            stack: null,
          },
          {
            host: "github.com",
            repository: "acme/hobotnica",
            number: 43,
            url: "https://github.com/acme/hobotnica/pull/43",
            source: "agent",
            linkedAt: T0,
            snapshot: {
              state: "open",
              title: "PR 43",
              headBranch: "feat/pr-43",
              baseBranch: "main",
              isDraft: false,
              updatedAt: T0,
              syncedAt: T0,
            },
            stack: null,
          },
        ],
      });

    act(() => {
      root.render(<PullRequestPill thread={makePrThread(T0)} />);
    });

    const pillButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label*="Pull request #42"]',
    )!;
    await import("./PullRequestPopover.tsx");
    await act(async () => {
      pillButton.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    // While summary / headSha has not loaded yet, Merge is disabled and shows Loading head SHA...
    const loadingMergeBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Loading head SHA"),
    );
    expect(loadingMergeBtn).toBeDefined();
    expect(loadingMergeBtn?.disabled).toBe(true);
    act(() => {
      loadingMergeBtn!.click();
    });
    expect(runPullRequestAction).not.toHaveBeenCalled();

    // Resolve summary #42 -> Merge unlocks.
    await act(async () => {
      resolveSummary42!(summary42);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(getPullRequestSummary).toHaveBeenCalledTimes(1);

    // Unrelated thread streaming updates (new object + updatedAt) do NOT re-fetch summary/checks.
    await act(async () => {
      root.render(<PullRequestPill thread={makePrThread(T1)} />);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(getPullRequestSummary).toHaveBeenCalledTimes(1);

    // Open Confirm on PR #42, then switch to PR #43 -> confirmation MUST reset and NEVER merge #43.
    const mergeBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Merge (Squash)"),
    )!;
    act(() => {
      mergeBtn.click();
    });
    expect(container.textContent).toContain("Confirm Squash");

    const pr43Tab = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "#43",
    )!;
    await act(async () => {
      pr43Tab.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.textContent).not.toContain("Confirm Squash");
    expect(runPullRequestAction).not.toHaveBeenCalled();

    // Switching to PR #43 when summary lacks headSha disables merge with "Head SHA unavailable".
    getPullRequestSummary.mockResolvedValueOnce({ ...summary43, headSha: undefined });
    const refreshBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Refresh pull request"]',
    )!;
    await act(async () => {
      refreshBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    const unavailableMergeBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Head SHA unavailable"),
    );
    expect(unavailableMergeBtn).toBeDefined();
    expect(unavailableMergeBtn?.disabled).toBe(true);

    // Escape closes ONLY the popover in capture phase and stops propagation to window bubble listeners.
    const bubbleEscapeListener = vi.fn();
    window.addEventListener("keydown", bubbleEscapeListener);
    try {
      act(() => {
        window.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
        );
      });
      expect(container.querySelector('[role="dialog"]')).toBeNull();
      expect(bubbleEscapeListener).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener("keydown", bubbleEscapeListener);
    }
  });

  it("CommandPalette enforces [2..200] remote query bounds, forwards olderSettledBefore, and prevents stale remote results from executing on Enter", async () => {
    vi.useFakeTimers();
    const selectThread = vi.fn();
    const setCommandPaletteOpen = vi.fn();
    const searchThreads = vi.fn().mockResolvedValue({
      matches: [
        {
          threadId: "thread-stale-remote",
          projectId: "proj-1",
          source: "assistant",
          snippet: "Matched old query alpha",
          messageCreatedAt: T0,
        },
      ],
      threads: [
        makeThreadShell("thread-stale-remote", {
          title: "Alpha remote match",
          settledAt: T0,
          updatedAt: T0,
        }),
      ],
    });

    const shell = {
      ...createInitialShellState(),
      synchronized: true,
      projectsById: { "proj-1": makeProject() },
      olderSettled: {
        asOfSequence: 1,
        before: T0,
        counts: [{ projectId: "proj-1", count: 5 }],
      },
      threadsById: {},
    };

    useCockpitStore.setState({
      shell,
      activeThreadId: null,
      commandPaletteOpen: true,
      selectThread,
      setCommandPaletteOpen,
      searchThreads,
    });

    act(() => {
      root.render(<CommandPalette onStartDraft={vi.fn()} />);
    });

    const input = container.querySelector<HTMLInputElement>(
      'input[aria-label="Search commands and threads"]',
    )!;

    // 1-char query must NOT trigger remote searchThreads.
    act(() => {
      setNativeInputValue(input, "a");
    });
    await act(async () => {
      vi.advanceTimersByTime(300);
      await Promise.resolve();
    });
    expect(searchThreads).not.toHaveBeenCalled();

    // 250-char query is capped to 200 chars and forwards olderSettledBefore.
    const longQuery = "q".repeat(250);
    act(() => {
      setNativeInputValue(input, longQuery);
    });
    await act(async () => {
      vi.advanceTimersByTime(160);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(searchThreads).toHaveBeenCalledTimes(1);
    expect(searchThreads).toHaveBeenCalledWith({
      query: "q".repeat(200),
      limit: 25,
      olderSettledBefore: T0,
    });
    expect(container.textContent).toContain("Alpha remote match");

    // Typing a new query immediately hides stale remote matches so pressing Enter NEVER opens them.
    act(() => {
      setNativeInputValue(input, "zzzz-no-match");
    });
    expect(container.textContent).not.toContain("Alpha remote match");
    const dialogHost = container.firstElementChild as HTMLElement;
    act(() => {
      dialogHost.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
      );
    });
    expect(selectThread).not.toHaveBeenCalled();
  });

  it("App ignores keydown event.repeat, switches half-tile inspect back to orchestrate on Alt+Digit2, and PanelErrorBoundary isolates panel failures", async () => {
    const initialize = vi.fn().mockResolvedValue({ authenticated: true });
    const shell = {
      ...createInitialShellState(),
      synchronized: true,
      projectsById: { "proj-1": makeProject() },
      threadsById: {
        "thread-1": makeThreadShell("thread-1", { title: "Main Orchestrator" }),
      },
    };
    useCockpitStore.setState({
      authStatus: "authenticated",
      connectionState: "connected",
      initialize,
      shell,
      activeThreadId: "thread-1",
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: "thread-1",
        projection: makeProjection("thread-1"),
      },
      commandPaletteOpen: false,
      halfTileMode: "inspect",
      inspectedChild: {
        target: {
          key: "child-1",
          owningThreadId: "thread-1",
          subagentId: "sub-1",
          childThreadId: "child-1",
          origin: "app_owned",
        },
        activeThread: createInitialActiveThreadState(),
        nativeWork: null,
        nativeLoading: false,
        nativeError: null,
        nativeRefreshedAtMs: null,
      },
    });

    setWindowWidth(900);
    await act(async () => {
      root.render(<App />);
      await Promise.resolve();
    });

    // event.repeat: true on Ctrl+KeyK is ignored.
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          code: "KeyK",
          key: "k",
          ctrlKey: true,
          repeat: true,
          cancelable: true,
        }),
      );
    });
    expect(useCockpitStore.getState().commandPaletteOpen).toBe(false);

    // In overlay inspect mode (<= 980px), Alt+Digit2 dismisses the Inspector overlay and focuses the main composer.
    expect(useCockpitStore.getState().halfTileMode).toBe("inspect");
    expect(container.querySelector('[data-right-panel-overlay="inspector"]')).not.toBeNull();
    vi.useFakeTimers();
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          code: "Digit2",
          key: "é",
          altKey: true,
          cancelable: true,
        }),
      );
    });
    act(() => {
      vi.runAllTimers();
    });
    vi.useRealTimers();
    expect(useCockpitStore.getState().halfTileMode).toBe("orchestrate");
    expect(container.querySelector('[data-right-panel-overlay="inspector"]')).toBeNull();
    const composerTextarea = container.querySelector("main textarea");
    expect(composerTextarea).not.toBeNull();
    expect(document.activeElement).toBe(composerTextarea);

    // PanelErrorBoundary catches a rejecting React.lazy panel while preserving the main workspace and supports Retry.
    const RejectingLazyPanel = lazy(() => Promise.reject(new Error("Chunk download failed")));
    let shouldFail = true;
    function RecoverablePanel() {
      if (shouldFail) {
        return <RejectingLazyPanel />;
      }
      return <div>Recovered panel body</div>;
    }

    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await act(async () => {
        root.render(
          <div>
            <main>Main conversation stays mounted</main>
            <PanelErrorBoundary panelName="Fleet Rail">
              <Suspense fallback={null}>
                <RecoverablePanel />
              </Suspense>
            </PanelErrorBoundary>
          </div>,
        );
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(container.textContent).toContain("Main conversation stays mounted");
      expect(container.textContent).toContain("Panel failed to load");
      expect(container.textContent).toContain("Chunk download failed");
      expect(container.textContent).toContain("Reload app");

      shouldFail = false;
      const retryBtn = Array.from(container.querySelectorAll("button")).find(
        (btn) => btn.textContent?.trim() === "Retry",
      )!;
      act(() => {
        retryBtn.click();
      });
      expect(container.textContent).toContain("Recovered panel body");
      expect(container.textContent).toContain("Main conversation stays mounted");
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });

  it("NavRail renders ProjectSwitcher filter, ProjectMonogram headers, ProviderIcon rows, and compact 2-button Footer Dock", async () => {
    await import("./ProjectSwitcher.tsx");
    const onStartDraft = vi.fn();
    const openAddProjectModal = vi.fn();
    const openSettingsModal = vi.fn();

    const makeProvider = (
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
      checkedAt: T0,
      auth: { status: status === "ready" ? "authenticated" : "unauthenticated" },
      models: [],
      slashCommands: [],
      skills: [],
    });

    const shell = {
      ...createInitialShellState(),
      synchronized: true,
      projectsById: {
        "proj-alpha": makeProject("proj-alpha", "Alpha Repo"),
        "proj-beta": makeProject("proj-beta", "Beta Repo"),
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
          settledAt: T0,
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
      activeNavTab: "active",
      selectedProjectFilterId: null,
      providers: [
        makeProvider("codex", "codex", "Codex", "ready"),
        makeProvider("claudeAgent", "claudeAgent", "Claude", "ready"),
        makeProvider("antigravity", "antigravity", "Antigravity", "warning"),
        makeProvider("glm-acp", "acpRegistry", "GLM", "disabled", false),
      ],
      openAddProjectModal,
      openSettingsModal,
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

    // Compose button forwards scoped project ID to onStartDraft.
    const composeBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="New thread"]',
    );
    expect(composeBtn).not.toBeNull();
    act(() => {
      composeBtn!.click();
    });
    expect(onStartDraft).toHaveBeenCalledWith("proj-alpha");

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

    // Borderless footer dock: Providers opens Settings(providers), Settings opens Settings(general).
    const providersBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Providers (2/4 ready)"]',
    );
    expect(providersBtn).not.toBeNull();
    act(() => {
      providersBtn!.click();
    });
    expect(openSettingsModal).toHaveBeenCalledWith("providers");

    const settingsBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Open settings"]',
    );
    expect(settingsBtn).not.toBeNull();
    act(() => {
      settingsBtn!.click();
    });
    expect(openSettingsModal).toHaveBeenCalledWith("general");
  });

  it("CommandPalette routes settings/project actions, passes selectedProjectFilterId on New thread, avoids half-tile double-toggle, and restores focus", () => {
    const onStartDraft = vi.fn();
    const openAddProjectModal = vi.fn();
    const openSettingsModal = vi.fn();

    const shell = {
      ...createInitialShellState(),
      synchronized: true,
      projectsById: { "proj-scoped": makeProject("proj-scoped", "Scoped Project") },
      threadsById: {
        "thread-1": makeThreadShell("thread-1", { projectId: "proj-scoped" }),
      },
    };
    const subagentTelemetryByKey: Record<string, WireSubagentTelemetryEntry> = {
      "child-1": makeTelemetryEntry({
        key: "child-1",
        subagentId: "sub-1",
        owningThreadId: "thread-1",
        childThreadId: "child-1",
      }),
    };

    const launcher = document.createElement("button");
    launcher.textContent = "Launcher";
    document.body.appendChild(launcher);
    launcher.focus();
    expect(document.activeElement).toBe(launcher);

    try {
      setWindowWidth(1250);
      useCockpitStore.setState({
        shell,
        activeThreadId: "thread-1",
        selectedProjectFilterId: "proj-scoped",
        subagentTelemetryByKey,
        halfTileMode: "orchestrate",
        commandPaletteOpen: true,
        openAddProjectModal,
        openSettingsModal,
      });

      act(() => {
        root.render(<CommandPalette onStartDraft={onStartDraft} />);
      });

      const clickAction = (label: string) => {
        const option = Array.from(container.querySelectorAll('[role="option"]')).find((el) =>
          el.textContent?.includes(label),
        ) as HTMLButtonElement | undefined;
        expect(option, `expected palette action ${label}`).toBeDefined();
        act(() => {
          option!.click();
        });
      };

      clickAction("New thread");
      expect(onStartDraft).toHaveBeenCalledWith("proj-scoped");

      clickAction("Add project");
      expect(openAddProjectModal).toHaveBeenCalledTimes(1);

      clickAction("Open Settings");
      expect(openSettingsModal).toHaveBeenCalledWith("general");
      clickAction("Configure Providers");
      expect(openSettingsModal).toHaveBeenCalledWith("providers");
      clickAction("Keyboard Shortcuts");
      expect(openSettingsModal).toHaveBeenCalledWith("keybindings");
      clickAction("ClaudeVille Bridge");
      expect(openSettingsModal).toHaveBeenCalledWith("bridge");

      // Wave 2C double-toggle regression: at 1250px with no inspected child, Toggle Half-Tile Split enters inspect cleanly.
      expect(useCockpitStore.getState().inspectedChild.target).toBeNull();
      clickAction("Toggle Half-Tile Split");
      expect(useCockpitStore.getState().inspectedChild.target?.key).toBe("child-1");
      expect(useCockpitStore.getState().halfTileMode).toBe("inspect");

      // Unmounting CommandPalette restores focus back to the launcher.
      act(() => {
        root.render(null);
      });
      expect(document.activeElement).toBe(launcher);
    } finally {
      launcher.remove();
    }
  });

  it("App handles Ctrl+, SettingsModal toggle, Alt+] without half-tile double-toggle, Alt+C candidate gating, Alt+M, and lazy AddProjectModal creation", async () => {
    await Promise.all([import("./SettingsModal.tsx"), import("./AddProjectModal.tsx")]);

    const initialize = vi.fn().mockResolvedValue({ authenticated: true });
    const createNewProject = vi.fn().mockResolvedValue({
      projectId: "proj-fresh",
      workspaceRoot: "/workspace/fresh",
      commitError: null,
    });
    const shell = {
      ...createInitialShellState(),
      synchronized: true,
      projectsById: { "proj-1": makeProject() },
      threadsById: {
        "thread-1": makeThreadShell("thread-1", { title: "Main Orchestrator" }),
      },
    };
    const subagentTelemetryByKey: Record<string, WireSubagentTelemetryEntry> = {
      "child-only": makeTelemetryEntry({
        key: "child-only",
        subagentId: "sub-only",
        owningThreadId: "thread-1",
        childThreadId: "child-only",
      }),
    };

    useCockpitStore.setState({
      authStatus: "authenticated",
      connectionState: "connected",
      initialize,
      createNewProject,
      shell,
      activeThreadId: "thread-1",
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: "thread-1",
        projection: makeProjection("thread-1"),
      },
      subagentTelemetryByKey,
      halfTileMode: "orchestrate",
    });

    setWindowWidth(900);
    await act(async () => {
      root.render(<App />);
      await Promise.resolve();
      await Promise.resolve();
    });

    // Alt+C does NOT open Compare when fewer than 2 candidates exist.
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { code: "KeyC", key: "c", altKey: true, cancelable: true }),
      );
    });
    expect(useCockpitStore.getState().compareOpen).toBe(false);

    // Wave 2C regression: Alt+] at 1250px with inspectedChild.target === null enters inspect without double-toggling back.
    expect(useCockpitStore.getState().inspectedChild.target).toBeNull();
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          code: "BracketRight",
          key: "$",
          altKey: true,
          cancelable: true,
        }),
      );
    });
    expect(useCockpitStore.getState().inspectedChild.target?.key).toBe("child-only");
    expect(useCockpitStore.getState().halfTileMode).toBe("inspect");

    // Alt+M (AZERTY event.key === "m", physical Semicolon) switches half-tile inspect back to orchestrate so docked Model Picker can open.
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          code: "Semicolon",
          key: "m",
          altKey: true,
          cancelable: true,
        }),
      );
    });
    expect(useCockpitStore.getState().halfTileMode).toBe("orchestrate");

    // Ctrl+, (AZERTY-safe event.key === ",") toggles SettingsModal open and closed.
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          code: "Comma",
          key: ",",
          ctrlKey: true,
          cancelable: true,
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(useCockpitStore.getState().settingsModalOpen).toBe(true);
    expect(container.querySelector('[role="dialog"][aria-label="Settings"]')).not.toBeNull();

    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          code: "Comma",
          key: ",",
          ctrlKey: true,
          cancelable: true,
        }),
      );
    });
    expect(useCockpitStore.getState().settingsModalOpen).toBe(false);
    expect(container.querySelector('[role="dialog"][aria-label="Settings"]')).toBeNull();

    // Opening AddProjectModal lazily mounts it and creating a project selects it as active scope.
    await act(async () => {
      useCockpitStore.getState().openAddProjectModal();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.querySelector('[role="dialog"][aria-label="Add project"]')).not.toBeNull();

    const newProjectOption = Array.from(container.querySelectorAll('[role="option"]')).find((el) =>
      el.textContent?.includes("New project"),
    ) as HTMLButtonElement | undefined;
    expect(newProjectOption).toBeDefined();
    act(() => {
      newProjectOption!.click();
    });
    const nameInput = container.querySelector<HTMLInputElement>("input#add-project-new-name");
    expect(nameInput).not.toBeNull();
    act(() => {
      setNativeInputValue(nameInput!, "Fresh App");
    });
    const createBtn = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "Create project",
    ) as HTMLButtonElement | undefined;
    expect(createBtn).toBeDefined();
    await act(async () => {
      createBtn!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(createNewProject).toHaveBeenCalledWith({ name: "Fresh App" });
    expect(useCockpitStore.getState().selectedProjectFilterId).toBe("proj-fresh");
    expect(useCockpitStore.getState().addProjectModalOpen).toBe(false);
  });

  it("App blocks workspace shortcuts and marks background workspace inert while SettingsModal or AddProjectModal is open", async () => {
    await Promise.all([
      import("./SettingsModal.tsx"),
      import("./AddProjectModal.tsx"),
      import("./ModelPickerPopover.tsx"),
    ]);

    const initialize = vi.fn().mockResolvedValue({ authenticated: true });
    const shell = {
      ...createInitialShellState(),
      synchronized: true,
      projectsById: { "proj-1": makeProject() },
      threadsById: {
        "thread-1": makeThreadShell("thread-1", { title: "Main Orchestrator" }),
      },
    };
    const readyProvider: WireProviderStatus = {
      instanceId: "claudeAgent",
      driver: "claudeAgent",
      displayName: "Claude",
      enabled: true,
      status: "ready",
      installed: true,
      version: "1.0.0",
      checkedAt: T0,
      auth: { status: "authenticated" },
      models: [
        {
          slug: "claude-opus-4-6",
          name: "Claude Opus 4.6",
          shortName: "Opus 4.6",
          isDefault: true,
          isCustom: false,
          capabilities: null,
        },
      ],
      slashCommands: [],
      skills: [],
    };

    useCockpitStore.setState({
      authStatus: "authenticated",
      connectionState: "connected",
      initialize,
      providers: [readyProvider],
      shell,
      activeThreadId: "thread-1",
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: "thread-1",
        projection: makeProjection("thread-1"),
      },
    });

    await act(async () => {
      root.render(<App />);
      await Promise.resolve();
      await Promise.resolve();
    });

    const getWorkspaceRoot = () => container.querySelector<HTMLDivElement>("[data-spatial-preset]");
    const composerTextarea = container.querySelector<HTMLTextAreaElement>("main textarea")!;
    const modelPickerTrigger = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Select provider, model, and runtime mode"]',
    )!;
    expect(composerTextarea).not.toBeNull();
    expect(modelPickerTrigger).not.toBeNull();
    expect(getWorkspaceRoot()?.hasAttribute("inert")).toBe(false);
    expect(getWorkspaceRoot()?.getAttribute("aria-hidden")).toBeNull();

    // Open SettingsModal -> workspace is inert & aria-hidden, dialog stays outside inert root, Alt+2 / Alt+M / Ctrl+K blocked.
    await act(async () => {
      useCockpitStore.getState().openSettingsModal("general");
      await Promise.resolve();
      await Promise.resolve();
    });
    const settingsDialog = container.querySelector('[role="dialog"][aria-label="Settings"]');
    expect(settingsDialog).not.toBeNull();
    expect(getWorkspaceRoot()?.hasAttribute("inert")).toBe(true);
    expect(getWorkspaceRoot()?.getAttribute("aria-hidden")).toBe("true");
    expect(getWorkspaceRoot()?.contains(settingsDialog)).toBe(false);

    vi.useFakeTimers();
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { code: "Digit2", key: "é", altKey: true, cancelable: true }),
      );
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          code: "Semicolon",
          key: "m",
          altKey: true,
          cancelable: true,
        }),
      );
      window.dispatchEvent(
        new KeyboardEvent("keydown", { code: "KeyK", key: "k", ctrlKey: true, cancelable: true }),
      );
      vi.runAllTimers();
    });
    vi.useRealTimers();

    expect(document.activeElement).not.toBe(composerTextarea);
    expect(modelPickerTrigger.getAttribute("aria-expanded")).toBe("false");
    expect(useCockpitStore.getState().commandPaletteOpen).toBe(false);

    // Ctrl+, (AZERTY event.key === ",") still closes SettingsModal and clears inert.
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { code: "KeyM", key: ",", ctrlKey: true, cancelable: true }),
      );
    });
    expect(useCockpitStore.getState().settingsModalOpen).toBe(false);
    expect(getWorkspaceRoot()?.hasAttribute("inert")).toBe(false);

    // Open AddProjectModal -> workspace is inert, Alt+2 / Alt+M / Ctrl+, / Ctrl+K all blocked.
    await act(async () => {
      useCockpitStore.getState().openAddProjectModal();
      await Promise.resolve();
      await Promise.resolve();
    });
    const addProjectDialog = container.querySelector('[role="dialog"][aria-label="Add project"]');
    expect(addProjectDialog).not.toBeNull();
    expect(getWorkspaceRoot()?.hasAttribute("inert")).toBe(true);
    expect(getWorkspaceRoot()?.getAttribute("aria-hidden")).toBe("true");
    expect(getWorkspaceRoot()?.contains(addProjectDialog)).toBe(false);

    vi.useFakeTimers();
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { code: "Digit2", key: "é", altKey: true, cancelable: true }),
      );
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          code: "Semicolon",
          key: "m",
          altKey: true,
          cancelable: true,
        }),
      );
      window.dispatchEvent(
        new KeyboardEvent("keydown", { code: "KeyM", key: ",", ctrlKey: true, cancelable: true }),
      );
      window.dispatchEvent(
        new KeyboardEvent("keydown", { code: "KeyK", key: "k", ctrlKey: true, cancelable: true }),
      );
      vi.runAllTimers();
    });
    vi.useRealTimers();

    expect(document.activeElement).not.toBe(composerTextarea);
    expect(modelPickerTrigger.getAttribute("aria-expanded")).toBe("false");
    expect(useCockpitStore.getState().settingsModalOpen).toBe(false);
    expect(useCockpitStore.getState().commandPaletteOpen).toBe(false);
  });

  it("App handles AZERTY event.key for Alt+M (opening ModelPicker on first press from quarter-tile Inspector) and Ctrl+,", async () => {
    await Promise.all([import("./SettingsModal.tsx"), import("./ModelPickerPopover.tsx")]);

    const initialize = vi.fn().mockResolvedValue({ authenticated: true });
    const shell = {
      ...createInitialShellState(),
      synchronized: true,
      projectsById: { "proj-1": makeProject() },
      threadsById: {
        "thread-1": makeThreadShell("thread-1", { title: "Quarter-tile Thread" }),
      },
    };
    const readyProvider: WireProviderStatus = {
      instanceId: "claudeAgent",
      driver: "claudeAgent",
      displayName: "Claude",
      enabled: true,
      status: "ready",
      installed: true,
      version: "1.0.0",
      checkedAt: T0,
      auth: { status: "authenticated" },
      models: [
        {
          slug: "claude-opus-4-6",
          name: "Claude Opus 4.6",
          shortName: "Opus 4.6",
          isDefault: true,
          isCustom: false,
          capabilities: null,
        },
      ],
      slashCommands: [],
      skills: [],
    };

    useCockpitStore.setState({
      authStatus: "authenticated",
      connectionState: "connected",
      initialize,
      providers: [readyProvider],
      shell,
      activeThreadId: "thread-1",
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: "thread-1",
        projection: makeProjection("thread-1"),
      },
      halfTileMode: "inspect",
      inspectedChild: {
        target: {
          key: "child-1",
          owningThreadId: "thread-1",
          subagentId: "sub-1",
          childThreadId: "child-1",
          origin: "app_owned",
        },
        activeThread: createInitialActiveThreadState(),
        nativeWork: null,
        nativeLoading: false,
        nativeError: null,
        nativeRefreshedAtMs: null,
      },
    });

    setWindowWidth(750);
    await act(async () => {
      root.render(<App />);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(useCockpitStore.getState().halfTileMode).toBe("inspect");
    expect(container.querySelector('[data-right-panel-overlay="inspector"]')).not.toBeNull();

    // AZERTY comma key on physical KeyM must NOT trigger Alt+M.
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { code: "KeyM", key: ",", altKey: true, cancelable: true }),
      );
    });
    expect(useCockpitStore.getState().halfTileMode).toBe("inspect");

    // AZERTY M key on physical Semicolon opens ModelPicker on the VERY FIRST press from quarter-tile Inspector!
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          code: "Semicolon",
          key: "m",
          altKey: true,
          cancelable: true,
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(useCockpitStore.getState().halfTileMode).toBe("orchestrate");
    const modelPickerTrigger = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Select provider, model, and runtime mode"]',
    );
    expect(modelPickerTrigger).not.toBeNull();
    expect(modelPickerTrigger?.getAttribute("aria-expanded")).toBe("true");

    // Close ModelPicker before testing Ctrl+,.
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
    });
    expect(modelPickerTrigger?.getAttribute("aria-expanded")).toBe("false");

    // AZERTY semicolon key on physical Comma must NOT open Settings.
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { code: "Comma", key: ";", ctrlKey: true, cancelable: true }),
      );
    });
    expect(useCockpitStore.getState().settingsModalOpen).toBe(false);

    // AZERTY comma key on physical KeyM opens Settings.
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { code: "KeyM", key: ",", ctrlKey: true, cancelable: true }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(useCockpitStore.getState().settingsModalOpen).toBe(true);
    expect(container.querySelector('[role="dialog"][aria-label="Settings"]')).not.toBeNull();
  });

  it("Alt+U while Compare is open on the current thread closes Compare and focuses NeedsYouTray", async () => {
    await Promise.all([import("./NeedsYouTray.tsx"), import("./CouncilCompare.tsx")]);

    const initialize = vi.fn().mockResolvedValue({ authenticated: true });
    const pendingProjection = makeProjection("thread-1", {
      runtimeRequests: [
        {
          id: "req-compare-1",
          nodeId: "node-1",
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
          id: "item-compare-1",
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
          title: "Approve migration",
          startedAt: T0,
          completedAt: null,
          updatedAt: T0,
          requestId: "req-compare-1",
          requestKind: "command",
          prompt: "vp run migrate",
        },
      ],
    });
    const shell = {
      ...createInitialShellState(),
      synchronized: true,
      projectsById: { "proj-1": makeProject() },
      threadsById: {
        "thread-1": makeThreadShell("thread-1", {
          title: "Compare Thread",
          pendingOperatorActionCount: 1,
          pendingRuntimeRequest: { id: "req-compare-1", kind: "command", createdAt: T0 },
        }),
      },
    };
    const subagentTelemetryByKey: Record<string, WireSubagentTelemetryEntry> = {
      "child-1": makeTelemetryEntry({
        key: "child-1",
        subagentId: "sub-1",
        owningThreadId: "thread-1",
        childThreadId: "child-1",
      }),
      "child-2": makeTelemetryEntry({
        key: "child-2",
        subagentId: "sub-2",
        owningThreadId: "thread-1",
        childThreadId: "child-2",
        startedAtMs: 1_700_000_005_000,
      }),
    };

    useCockpitStore.setState({
      authStatus: "authenticated",
      connectionState: "connected",
      initialize,
      shell,
      activeThreadId: "thread-1",
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: "thread-1",
        projection: pendingProjection,
      },
      subagentTelemetryByKey,
      compareOpen: true,
    });

    await act(async () => {
      root.render(<App />);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(
      container.querySelector("[data-spatial-preset]")?.getAttribute("data-spatial-preset"),
    ).toBe("compare");
    expect(container.querySelector('[aria-label="Needs You action tray"]')).toBeNull();

    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { code: "KeyU", key: "u", altKey: true, cancelable: true }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(useCockpitStore.getState().compareOpen).toBe(false);
    const tray = container.querySelector('[aria-label="Needs You action tray"]');
    expect(tray).not.toBeNull();
    expect(tray?.contains(document.activeElement)).toBe(true);
    expect(document.activeElement?.textContent).toContain("Approve");
  });

  it("does not replay an old focusNeedsYou request onto a later-arriving approval after NeedsYouTray unmounts and Composer has focus", async () => {
    await import("./NeedsYouTray.tsx");

    const initialize = vi.fn().mockResolvedValue({ authenticated: true });
    const makeApprovalProjection = (requestId: string, title: string) =>
      makeProjection("thread-1", {
        runtimeRequests: [
          {
            id: requestId,
            nodeId: "node-1",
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
            id: `item-${requestId}`,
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
            title,
            startedAt: T0,
            completedAt: null,
            updatedAt: T0,
            requestId,
            requestKind: "command",
            prompt: "vp test",
          },
        ],
      });

    const baseShell = {
      ...createInitialShellState(),
      synchronized: true,
      projectsById: { "proj-1": makeProject() },
      threadsById: {
        "thread-1": makeThreadShell("thread-1", {
          title: "Approval Focus Thread",
          pendingOperatorActionCount: 1,
          pendingRuntimeRequest: { id: "req-first", kind: "command", createdAt: T0 },
        }),
      },
    };

    useCockpitStore.setState({
      authStatus: "authenticated",
      connectionState: "connected",
      initialize,
      shell: baseShell,
      activeThreadId: "thread-1",
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: "thread-1",
        projection: makeApprovalProjection("req-first", "Approve first step"),
      },
    });

    await act(async () => {
      root.render(<App />);
      await Promise.resolve();
      await Promise.resolve();
    });

    // 1. Focus first approval via requestFocusNeedsYou.
    await act(async () => {
      useCockpitStore.getState().requestFocusNeedsYou();
      await Promise.resolve();
      await Promise.resolve();
    });
    const firstTray = container.querySelector('[aria-label="Needs You action tray"]');
    expect(firstTray).not.toBeNull();
    expect(firstTray?.contains(document.activeElement)).toBe(true);

    // 2. Resolve approval -> lazy NeedsYouTray unmounts.
    await act(async () => {
      useCockpitStore.setState({
        shell: {
          ...baseShell,
          threadsById: {
            "thread-1": makeThreadShell("thread-1", {
              title: "Approval Focus Thread",
              pendingOperatorActionCount: 0,
              pendingRuntimeRequest: null,
            }),
          },
        },
        activeThread: {
          ...createInitialActiveThreadState(),
          threadId: "thread-1",
          projection: makeProjection("thread-1"),
        },
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.querySelector('[aria-label="Needs You action tray"]')).toBeNull();

    // 3. Focus Composer textarea.
    const composerTextarea = container.querySelector<HTMLTextAreaElement>("main textarea")!;
    expect(composerTextarea).not.toBeNull();
    act(() => {
      composerTextarea.focus();
    });
    expect(document.activeElement).toBe(composerTextarea);

    // 4. Deliver brand new approval -> NeedsYouTray remounts, focus MUST stay on Composer textarea!
    await act(async () => {
      useCockpitStore.setState({
        shell: {
          ...baseShell,
          threadsById: {
            "thread-1": makeThreadShell("thread-1", {
              title: "Approval Focus Thread",
              pendingOperatorActionCount: 1,
              pendingRuntimeRequest: { id: "req-second", kind: "command", createdAt: T1 },
            }),
          },
        },
        activeThread: {
          ...createInitialActiveThreadState(),
          threadId: "thread-1",
          projection: makeApprovalProjection("req-second", "Approve second step"),
        },
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    const remountedTray = container.querySelector('[aria-label="Needs You action tray"]');
    expect(remountedTray).not.toBeNull();
    expect(remountedTray?.textContent).toContain("Approve second step");
    expect(document.activeElement).toBe(composerTextarea);

    // 5. An unconsumed requestFocusNeedsYou fired while nothing is pending expires cleanly via clearFocusNeedsYou().
    await act(async () => {
      useCockpitStore.setState({
        shell: {
          ...baseShell,
          threadsById: {
            "thread-1": makeThreadShell("thread-1", {
              title: "Approval Focus Thread",
              pendingOperatorActionCount: 0,
              pendingRuntimeRequest: null,
            }),
          },
        },
        activeThread: {
          ...createInitialActiveThreadState(),
          threadId: "thread-1",
          projection: makeProjection("thread-1"),
        },
      });
      useCockpitStore.getState().requestFocusNeedsYou();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(useCockpitStore.getState().consumedFocusNeedsYouNonce).toBe(
      useCockpitStore.getState().focusNeedsYouNonce,
    );

    act(() => {
      composerTextarea.focus();
    });
    await act(async () => {
      useCockpitStore.setState({
        shell: {
          ...baseShell,
          threadsById: {
            "thread-1": makeThreadShell("thread-1", {
              title: "Approval Focus Thread",
              pendingOperatorActionCount: 1,
              pendingRuntimeRequest: { id: "req-third", kind: "command", createdAt: T1 },
            }),
          },
        },
        activeThread: {
          ...createInitialActiveThreadState(),
          threadId: "thread-1",
          projection: makeApprovalProjection("req-third", "Approve third step"),
        },
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.querySelector('[aria-label="Needs You action tray"]')?.textContent).toContain(
      "Approve third step",
    );
    expect(document.activeElement).toBe(composerTextarea);
  });

  it("NavRail keeps Needs You badge clear of bottom-right hover actions and preserves focus when toggling Delete confirmation", () => {
    const shell = {
      ...createInitialShellState(),
      synchronized: true,
      projectsById: { "proj-1": makeProject() },
      threadsById: {
        "thread-1": makeThreadShell("thread-1", {
          title: "Blocked Thread",
          pendingOperatorActionCount: 2,
          pendingRuntimeRequest: { id: "req-1", kind: "command", createdAt: T0 },
        }),
      },
    };
    useCockpitStore.setState({
      shell,
      activeNavTab: "active",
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
    expect(actionsStrip?.className).toContain("top-2");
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
    expect(confirmStrip?.className).toContain("top-2");
    expect(confirmStrip?.contains(document.activeElement)).toBe(true);
    expect(document.activeElement?.textContent?.trim()).toBe("No");

    // Cancelling delete returns focus cleanly back to the Trash trigger.
    act(() => {
      (document.activeElement as HTMLButtonElement).click();
    });
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Delete thread");
  });

  it("handles macOS Option+M (µ / KeyM) from quarter-tile Inspector and forwards Alt+M from HtmlRenderFrame shortcuts", async () => {
    await import("./ModelPickerPopover.tsx");
    const { matchesLetterShortcut } = await import("../state/cockpitHelpers.ts");
    const { buildCockpitHtmlRenderShortcutsMessage, isForwardedCockpitShortcut } =
      await import("../state/htmlRenderBridge.ts");

    // Full printable ASCII range (including space, '{', '}') must match strictly by logical key, never physical code.
    for (const asciiKey of [" ", "{", "}", ",", ";"]) {
      expect(
        matchesLetterShortcut(
          {
            key: asciiKey,
            code: "KeyM",
            altKey: true,
            ctrlKey: false,
            metaKey: false,
            shiftKey: false,
          },
          "m",
          "KeyM",
        ),
      ).toBe(false);
    }
    expect(
      matchesLetterShortcut(
        {
          key: "ь",
          code: "KeyM",
          altKey: true,
          ctrlKey: false,
          metaKey: false,
          shiftKey: false,
        },
        "m",
        "KeyM",
      ),
    ).toBe(true);

    expect(
      isForwardedCockpitShortcut({
        key: "m",
        code: "Semicolon",
        altKey: true,
        ctrlKey: false,
        metaKey: false,
        shiftKey: false,
      }),
    ).toBe(true);
    expect(
      isForwardedCockpitShortcut({
        key: "µ",
        code: "KeyM",
        altKey: true,
        ctrlKey: false,
        metaKey: false,
        shiftKey: false,
      }),
    ).toBe(true);
    expect(
      buildCockpitHtmlRenderShortcutsMessage().params.shortcuts.some(
        (s) => s.key === "m" && s.altKey,
      ),
    ).toBe(true);

    const readyProvider: WireProviderStatus = {
      instanceId: "claudeAgent",
      driver: "claudeAgent",
      displayName: "Claude",
      enabled: true,
      status: "ready",
      installed: true,
      version: "1.0.0",
      checkedAt: T0,
      auth: { status: "authenticated" },
      models: [
        {
          slug: "claude-opus-4-6",
          name: "Claude Opus 4.6",
          shortName: "Opus 4.6",
          isDefault: true,
          isCustom: false,
          capabilities: null,
        },
      ],
      slashCommands: [],
      skills: [],
    };
    const shell = {
      ...createInitialShellState(),
      synchronized: true,
      projectsById: { "proj-1": makeProject() },
      threadsById: { "thread-1": makeThreadShell("thread-1", { title: "Mac Option+M Thread" }) },
    };
    const initialize = vi.fn().mockResolvedValue({ authenticated: true });
    useCockpitStore.setState({
      authStatus: "authenticated",
      connectionState: "connected",
      initialize,
      shell,
      providers: [readyProvider],
      activeThreadId: "thread-1",
      halfTileMode: "inspect",
      inspectedChild: {
        target: {
          key: "child-1",
          owningThreadId: "thread-1",
          subagentId: "sub-1",
          childThreadId: "child-1",
          origin: "app_owned",
        },
        activeThread: createInitialActiveThreadState(),
        nativeWork: null,
        nativeLoading: false,
        nativeError: null,
        nativeRefreshedAtMs: null,
      },
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: "thread-1",
        projection: makeProjection("thread-1"),
      },
    });

    setWindowWidth(750);
    await act(async () => {
      root.render(<App />);
      await Promise.resolve();
      await Promise.resolve();
    });

    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "µ",
          code: "KeyM",
          altKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(useCockpitStore.getState().halfTileMode).toBe("orchestrate");
    const trigger = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Select provider, model, and runtime mode"]',
    );
    expect(trigger?.getAttribute("aria-expanded")).toBe("true");
    expect(
      container.querySelector('[role="dialog"][aria-label="Model and execution settings"]'),
    ).not.toBeNull();
  });

  it("blocks Ctrl+, and Ctrl+K global shortcuts while ImageLightbox is open", async () => {
    await import("./ImageLightbox.tsx");
    const shell = {
      ...createInitialShellState(),
      synchronized: true,
      projectsById: { "proj-1": makeProject() },
      threadsById: { "thread-1": makeThreadShell("thread-1", { title: "Lightbox Thread" }) },
    };
    const imageTurnItem = {
      id: "item-img-1",
      type: "user_message" as const,
      threadId: "thread-1",
      runId: "run-1",
      nodeId: "node-1",
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "completed" as const,
      title: null,
      startedAt: T0,
      completedAt: T0,
      updatedAt: T0,
      createdBy: "user" as const,
      creationSource: "web" as const,
      messageId: "msg-img-1",
      inputIntent: "turn_start" as const,
      text: "Inspect screenshot",
      attachments: [
        {
          type: "image" as const,
          id: "att-img-1",
          name: "preview.png",
          mimeType: "image/png",
          sizeBytes: 128,
        },
      ],
    };
    const projectionWithImage = makeProjection("thread-1", {
      turnItems: [imageTurnItem],
      visibleTurnItems: [
        {
          position: 1,
          visibility: "local",
          sourceThreadId: "thread-1",
          sourceItemId: "item-img-1",
          item: imageTurnItem,
        },
      ],
    });
    const initialize = vi.fn().mockResolvedValue({ authenticated: true });
    const mintAssetUrl = vi.fn().mockResolvedValue({
      relativeUrl: "/api/assets/preview.png",
      expiresAt: T1,
    });
    useCockpitStore.setState({
      authStatus: "authenticated",
      connectionState: "connected",
      initialize,
      mintAssetUrl,
      shell,
      activeThreadId: "thread-1",
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: "thread-1",
        projection: projectionWithImage,
      },
    });

    await act(async () => {
      root.render(<App />);
      await Promise.resolve();
      await Promise.resolve();
    });

    const imgBtn = container
      .querySelector<HTMLImageElement>('img[alt="preview.png"]')
      ?.closest("button");
    expect(imgBtn).not.toBeNull();
    await act(async () => {
      imgBtn!.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.querySelector('[role="dialog"][aria-label="preview.png"]')).not.toBeNull();

    // Global shortcuts must be blocked while the lightbox is open.
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: ",", code: "Comma", ctrlKey: true, cancelable: true }),
      );
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "k", code: "KeyK", ctrlKey: true, cancelable: true }),
      );
    });
    expect(useCockpitStore.getState().settingsModalOpen).toBe(false);
    expect(useCockpitStore.getState().commandPaletteOpen).toBe(false);

    // Escape closes the lightbox cleanly.
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
    });
    expect(container.querySelector('[role="dialog"][aria-label="preview.png"]')).toBeNull();
  });
});
