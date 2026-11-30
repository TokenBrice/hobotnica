import type {
  WireDelegatedTaskPause,
  WireOrchestrationProjectShell,
  WireOrchestrationV2Subagent,
  WireOrchestrationV2ThreadProjection,
  WireOrchestrationV2ThreadShell,
  WireProviderStatus,
  WireRunLedgerRollup,
  WireServerSettings,
  WireSubagentTelemetryEntry,
  WireVcsListRefsResult,
} from "@hobotnica/contracts/cockpitWireTypes";
import { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { resetClaudeVillePortraitCacheForTest } from "../state/claudevillePortraitCache.ts";
import { deriveAttentionInbox } from "../state/attentionInbox.ts";
import { createCockpitStore, useCockpitStore } from "../state/cockpitStore.ts";
import {
  groupFleetAgentsByWave,
  hasPausedDelegatedTask,
  selectPausedTaskParentThreadIds,
  selectThreadFleet,
} from "../state/fleetReducer.ts";
import {
  createInitialShellState,
  selectChildPendingOperatorActionsForRoot,
  selectFlatNavThreads,
  selectGlobalNeedsYouCount,
} from "../state/shellReducer.ts";
import { describeAgentStatus, formatRunLedger } from "../state/subagentFormat.ts";
import { applyThreadStreamItem, createInitialActiveThreadState } from "../state/threadSync.ts";
import type { CockpitRpcClient } from "../wire/rpcClient.ts";
import { Composer } from "./Composer.tsx";
import { ContextBreakdownPopover } from "./ContextBreakdownPopover.tsx";
import { CouncilCompare } from "./CouncilCompare.tsx";
import { DelegationWaveCard } from "./DelegationWaveCard.tsx";
import { FleetRail } from "./FleetRail.tsx";
import { LiveChildInspector } from "./LiveChildInspector.tsx";
import { NeedsYouTray } from "./NeedsYouTray.tsx";
import { NewThreadDraft } from "./NewThreadDraft.tsx";
import { SettingsModal } from "./SettingsModal.tsx";
import { StreamHeader } from "./StreamHeader.tsx";

const T0 = "2026-11-27T10:00:00.000Z";
const T0_MS = Date.parse(T0);
const THREAD_ID = "thread-parent";
const WAVE_ID = "run-1:wave-0";

function makeProject(overrides: Partial<WireOrchestrationProjectShell> = {}) {
  return {
    id: "proj-1",
    title: "Hobotnica",
    workspaceRoot: "/repo",
    defaultModelSelection: null,
    scripts: [],
    createdAt: T0,
    updatedAt: T0,
    ...overrides,
  } satisfies WireOrchestrationProjectShell;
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
    providerInstanceId: "codex",
    modelSelection: { instanceId: "codex", model: "gpt-6.2-astra" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: "feat/launch",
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
    pinnedAt: null,
    deletedAt: null,
    ...overrides,
  };
}

function makeProjection(
  overrides: Partial<WireOrchestrationV2ThreadProjection> = {},
  threadOverrides: Partial<WireOrchestrationV2ThreadProjection["thread"]> = {},
): WireOrchestrationV2ThreadProjection {
  return {
    thread: {
      createdBy: "user",
      creationSource: "web",
      id: THREAD_ID,
      projectId: "proj-1",
      title: "Parent thread",
      providerInstanceId: "codex",
      modelSelection: { instanceId: "codex", model: "gpt-6.2-astra" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: "feat/launch",
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: THREAD_ID },
      forkedFrom: null,
      createdAt: T0,
      updatedAt: T0,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
      ...threadOverrides,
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

function makePause(overrides: Partial<WireDelegatedTaskPause> = {}): WireDelegatedTaskPause {
  return {
    sourceRunId: "child-run-1",
    reason: "turn_limit",
    partialSummary: "Audited 4 of 6 handlers; remaining: ws.ts and http.ts.",
    requiredNativeSessionId: "native-1",
    canContinueInSession: true,
    remainingContinuations: 2,
    ...overrides,
  };
}

function makeTelemetry(
  key: string,
  overrides: Partial<WireSubagentTelemetryEntry> = {},
): WireSubagentTelemetryEntry {
  return {
    key,
    subagentId: `sub-${key}`,
    owningThreadId: THREAD_ID,
    parentThreadId: THREAD_ID,
    childThreadId: key,
    origin: "app_owned",
    waveId: WAVE_ID,
    role: "reviewer",
    title: `Seat ${key}`,
    providerDriver: "codex",
    providerInstanceId: "codex",
    model: "gpt-6.2-astra",
    nativeSessionId: null,
    cwd: "/repo",
    projectName: "Hobotnica",
    phase: "completed",
    activeToolName: null,
    currentActivityLabel: null,
    latestSnippet: null,
    workingSet: [],
    planProgress: null,
    tokenUsage: null,
    pendingActions: [],
    startedAtMs: T0_MS,
    updatedAtMs: T0_MS + 60_000,
    completedAtMs: T0_MS + 60_000,
    ...overrides,
  };
}

function makePausedTelemetry(key: string, pause: WireDelegatedTaskPause) {
  return makeTelemetry(key, {
    phase: "interrupted",
    completedAtMs: null,
    workState: "paused",
    pause,
  });
}

function makeProvider(overrides: Partial<WireProviderStatus> = {}): WireProviderStatus {
  return {
    instanceId: "codex",
    driver: "codex",
    displayName: "Codex",
    enabled: true,
    installed: true,
    version: "0.42.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: T0,
    models: [
      {
        slug: "gpt-6.2-astra",
        name: "GPT 6.2 Astra",
        isCustom: false,
        isDefault: true,
        capabilities: null,
      },
    ],
    slashCommands: [],
    skills: [],
    ...overrides,
  };
}

function setNativeInputValue(element: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto =
    element instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(element, value);
  element.dispatchEvent(new Event("input", { bubbles: true }));
}

function findButton(root: ParentNode, text: string): HTMLButtonElement | undefined {
  return Array.from(root.querySelectorAll<HTMLButtonElement>("button")).find(
    (button) => button.textContent?.trim() === text,
  );
}

function refsResult(overrides: Partial<WireVcsListRefsResult>): WireVcsListRefsResult {
  return {
    refs: [],
    isRepo: true,
    hasPrimaryRemote: true,
    nextCursor: null,
    totalCount: 0,
    ...overrides,
  };
}

describe("Phase 2.2 cockpit guardrails", () => {
  const originalStoreState = useCockpitStore.getState();
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    resetClaudeVillePortraitCacheForTest();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    useCockpitStore.setState(originalStoreState, true);
    useCockpitStore.getState().reset();
    useCockpitStore.getState().setShowClaudeVillePortraits(false);
    localStorage.clear();
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    Object.defineProperty(window, "innerWidth", {
      value: 1024,
      configurable: true,
      writable: true,
    });
    resetClaudeVillePortraitCacheForTest();
    useCockpitStore.setState(originalStoreState, true);
    useCockpitStore.getState().reset();
    vi.restoreAllMocks();
  });

  describe("StreamHeader destination and checkout drift", () => {
    async function renderHeader(
      listVcsRefs: (cwd: string) => Promise<WireVcsListRefsResult>,
      shellOverrides: Partial<WireOrchestrationV2ThreadShell> = {},
    ) {
      useCockpitStore.setState({
        connectionState: "connected",
        activeThreadId: THREAD_ID,
        shell: {
          ...createInitialShellState(),
          projectsById: { "proj-1": makeProject() },
          threadsById: { [THREAD_ID]: makeThreadShell(THREAD_ID, shellOverrides) },
        },
        listVcsRefs,
      });
      await act(async () => {
        root.render(<StreamHeader fleetVisible={false} />);
        await Promise.resolve();
      });
      return container.querySelector<HTMLButtonElement>(
        'button[aria-label="Open thread workspace in editor"]',
      );
    }

    it("keeps project name and branch chip visible at every header width and stays calm when the checkout matches", async () => {
      const listVcsRefs = vi.fn().mockResolvedValue(
        refsResult({
          refs: [{ name: "feat/launch", current: true, isDefault: false, worktreePath: "/repo" }],
        }),
      );
      const chip = await renderHeader(listVcsRefs);
      expect(listVcsRefs).toHaveBeenCalledWith("/repo", { refKind: "local", limit: 1 });
      expect(chip?.className).toContain("inline-flex");
      expect(chip?.className).not.toContain("hidden");
      expect(chip?.className).not.toContain("@[640px]/header");
      expect(chip?.textContent).toBe("feat/launch");
      expect(chip?.hasAttribute("data-checkout-drift")).toBe(false);
      const projectName = Array.from(container.querySelectorAll("header span")).find(
        (span) => span.textContent === "Hobotnica",
      );
      expect(projectName?.className).not.toContain("hidden");
    });

    it("shows an amber drift indicator when the live checkout moved to another branch", async () => {
      const chip = await renderHeader(
        vi.fn().mockResolvedValue(
          refsResult({
            refs: [{ name: "main", current: true, isDefault: true, worktreePath: "/repo" }],
          }),
        ),
      );
      expect(chip?.getAttribute("data-checkout-drift")).toBe("true");
      expect(chip?.getAttribute("title")).toBe("Launched on feat/launch");
      expect(chip?.className).toContain("text-[var(--status-needs-you)]");
      expect(chip?.textContent).toBe("main");
    });

    it("reports detached HEAD as drift and labels an unrecorded detached checkout", async () => {
      const detached = vi.fn().mockResolvedValue(
        refsResult({
          refs: [{ name: "main", current: false, isDefault: true, worktreePath: null }],
        }),
      );
      const chip = await renderHeader(detached);
      expect(chip?.getAttribute("title")).toBe("Launched on feat/launch");
      expect(chip?.textContent).toBe("detached HEAD");

      act(() => {
        root.unmount();
      });
      root = createRoot(container);
      const unrecorded = await renderHeader(detached, { branch: null });
      expect(unrecorded?.textContent).toBe("detached HEAD");
      expect(unrecorded?.hasAttribute("data-checkout-drift")).toBe(false);
    });

    it("drops a stale observed branch when a later read lists no refs", async () => {
      const listVcsRefs = vi
        .fn()
        .mockResolvedValueOnce(
          refsResult({
            refs: [{ name: "main", current: true, isDefault: true, worktreePath: "/repo" }],
          }),
        )
        .mockResolvedValue(refsResult({ refs: [] }));
      const drifted = await renderHeader(listVcsRefs);
      expect(drifted?.getAttribute("data-checkout-drift")).toBe("true");

      await act(async () => {
        useCockpitStore.setState({ connectionState: "reconnecting" });
      });
      await act(async () => {
        useCockpitStore.setState({ connectionState: "connected" });
        await Promise.resolve();
      });
      expect(listVcsRefs).toHaveBeenCalledTimes(2);
      const chip = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Open thread workspace in editor"]',
      );
      expect(chip?.hasAttribute("data-checkout-drift")).toBe(false);
      expect(chip?.textContent).toBe("feat/launch");
    });

    it("never flags drift for non-Git projects and hides the chip when nothing was recorded", async () => {
      const nonGit = vi
        .fn()
        .mockResolvedValue(refsResult({ isRepo: false, hasPrimaryRemote: false }));
      const chip = await renderHeader(nonGit);
      expect(chip?.textContent).toBe("feat/launch");
      expect(chip?.hasAttribute("data-checkout-drift")).toBe(false);

      act(() => {
        root.unmount();
      });
      root = createRoot(container);
      expect(await renderHeader(nonGit, { branch: null })).toBeNull();
    });
  });

  describe("default interaction mode", () => {
    async function launchFromDraft(
      settings: Partial<WireServerSettings>,
      options: {
        readonly toggle?: boolean;
        readonly project?: Partial<WireOrchestrationProjectShell>;
      } = {},
    ) {
      const launchThread = vi.fn().mockResolvedValue({ sequence: 1, threadId: "t", runId: "r" });
      useCockpitStore.setState({
        shell: {
          ...createInitialShellState(),
          projectsById: { "proj-1": makeProject(options.project) },
        },
        providers: [makeProvider()],
        settings: { defaultRuntimeMode: "auto", ...settings } as unknown as WireServerSettings,
        launchThread,
      });
      const textareaRef = createRef<HTMLTextAreaElement>();
      act(() => {
        root.render(
          <NewThreadDraft preferredProjectId="proj-1" composerTextareaRef={textareaRef} />,
        );
      });
      const planToggle = () =>
        container.querySelector<HTMLButtonElement>(
          'button[aria-label="Plan mode active, click to switch to Default"], button[aria-label="Plan mode"]',
        );
      const initiallyPressed = planToggle()?.getAttribute("aria-pressed") === "true";
      if (options.toggle) {
        act(() => {
          planToggle()!.click();
        });
      }
      const planPill = container.querySelector(
        'button[aria-label="Plan mode active, click to switch to Default"]',
      );
      const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;
      act(() => {
        setNativeInputValue(textarea, "Plan the migration");
      });
      await act(async () => {
        textarea.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
        );
        await Promise.resolve();
      });
      expect(launchThread).toHaveBeenCalledTimes(1);
      return {
        initiallyPressed,
        planPill,
        payload: launchThread.mock.calls[0]![0] as Record<string, unknown>,
      };
    }

    it("shows the global default and leaves project-file resolution to the server", async () => {
      const { planPill, payload } = await launchFromDraft({ defaultInteractionMode: "plan" });
      expect(planPill?.getAttribute("aria-pressed")).toBe("true");
      expect("interactionMode" in payload).toBe(false);
    });

    it("shows a project-file default over a conflicting global default", async () => {
      const fileDefault = await launchFromDraft(
        { defaultInteractionMode: "plan" },
        { project: { fileDefaultInteractionMode: "default" } },
      );
      expect(fileDefault.planPill).toBeNull();
      expect("interactionMode" in fileDefault.payload).toBe(false);

      act(() => {
        root.unmount();
      });
      root = createRoot(container);
      const filePlan = await launchFromDraft(
        { defaultInteractionMode: "default" },
        { project: { fileDefaultInteractionMode: "plan" } },
      );
      expect(filePlan.planPill?.getAttribute("aria-pressed")).toBe("true");
      expect("interactionMode" in filePlan.payload).toBe(false);
    });

    it("sends an explicit Plan pick even when the global default is already Plan", async () => {
      const { initiallyPressed, planPill, payload } = await launchFromDraft(
        { defaultInteractionMode: "plan" },
        { project: { fileDefaultInteractionMode: "default" }, toggle: true },
      );
      expect(initiallyPressed).toBe(false);
      expect(planPill).not.toBeNull();
      expect(payload.interactionMode).toBe("plan");
    });

    it("lets a saved project override beat the project-file and global defaults", async () => {
      const { planPill, payload } = await launchFromDraft(
        {
          defaultInteractionMode: "default",
          projectSettingsOverrides: { "proj-1": { defaultInteractionMode: "plan" } },
        },
        { project: { fileDefaultInteractionMode: "default" } },
      );
      expect(planPill).not.toBeNull();
      expect(payload.interactionMode).toBe("plan");
    });

    it("keeps an explicit pick over every default", async () => {
      const { planPill, payload } = await launchFromDraft(
        {
          defaultInteractionMode: "plan",
          projectSettingsOverrides: { "proj-1": { defaultInteractionMode: "plan" } },
        },
        { project: { fileDefaultInteractionMode: "plan" }, toggle: true },
      );
      expect(planPill).toBeNull();
      expect(payload.interactionMode).toBe("default");
    });

    it("renders an icon-only ghost Plan toggle when Plan mode is off and the Plan pill when on", () => {
      const onChangeInteractionMode = vi.fn();
      const textareaRef = createRef<HTMLTextAreaElement>();
      const renderComposer = (interactionMode: "default" | "plan") =>
        act(() => {
          root.render(
            <Composer
              draftKey="thread-1"
              threadId="thread-1"
              providers={[makeProvider()]}
              modelSelection={{ instanceId: "codex", model: "gpt-6.2-astra" }}
              interactionMode={interactionMode}
              hasActiveRun={false}
              textareaRef={textareaRef}
              onChangeModelSelection={vi.fn()}
              onChangeInteractionMode={onChangeInteractionMode}
              onSubmitMessage={vi.fn()}
            />,
          );
        });

      renderComposer("default");
      const ghost = container.querySelector<HTMLButtonElement>('button[aria-label="Plan mode"]')!;
      expect(ghost.getAttribute("aria-pressed")).toBe("false");
      expect(ghost.getAttribute("title")).toBe("Plan mode");
      expect(ghost.textContent).toBe("");
      expect(ghost.closest("[class*='@container/composer']")).not.toBeNull();
      act(() => {
        ghost.click();
      });
      expect(onChangeInteractionMode).toHaveBeenCalledWith("plan");

      renderComposer("plan");
      expect(container.querySelector('button[aria-label="Plan mode"]')).toBeNull();
      const pill = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Plan mode active, click to switch to Default"]',
      )!;
      expect(pill.getAttribute("aria-pressed")).toBe("true");
      expect(pill.textContent).toBe("Plan");
    });

    it("saves Default interaction mode from Settings General", async () => {
      const updateSettings = vi.fn().mockResolvedValue({});
      useCockpitStore.setState({
        settings: { defaultInteractionMode: "default" } as unknown as WireServerSettings,
        updateSettings,
      });
      act(() => {
        root.render(<SettingsModal open tab="general" onTabChange={vi.fn()} onClose={vi.fn()} />);
      });
      expect(container.textContent).toContain("Default interaction mode");
      expect(findButton(container, "Default")?.getAttribute("aria-pressed")).toBe("true");
      await act(async () => {
        findButton(container, "Plan")!.click();
        await Promise.resolve();
      });
      expect(updateSettings).toHaveBeenCalledWith({ patch: { defaultInteractionMode: "plan" } });
    });
  });

  describe("model refresh diagnostics", () => {
    it("shows per-instance refresh failures from the provider and the latest refresh response", () => {
      useCockpitStore.setState({
        providers: [
          makeProvider({ modelRefreshError: "Catalog request timed out" }),
          makeProvider({ instanceId: "claudeAgent", driver: "claudeAgent", displayName: "Claude" }),
        ],
        modelRefreshErrors: { claudeAgent: "Model list unavailable" },
      });
      act(() => {
        root.render(<SettingsModal open tab="providers" onTabChange={vi.fn()} onClose={vi.fn()} />);
      });
      const codexNote = container.querySelector(
        '[data-provider-card="codex"] [data-model-refresh-error]',
      );
      const claudeNote = container.querySelector(
        '[data-provider-card="claude"] [data-model-refresh-error]',
      );
      expect(codexNote?.textContent).toBe("Model refresh failed: Catalog request timed out");
      expect(claudeNote?.textContent).toBe("Model refresh failed: Model list unavailable");
    });

    it("stores bulk refresh errors and clears a targeted instance on its next successful refresh", async () => {
      const callUnary = vi
        .fn()
        .mockResolvedValueOnce({
          providers: [],
          modelRefreshErrors: { codex: "boom", claudeAgent: "nope" },
        })
        .mockResolvedValueOnce({ providers: [] });
      const store = createCockpitStore({
        createRpcClient: () => ({ callUnary }) as unknown as CockpitRpcClient,
      });
      await store.getState().refreshProviders({ fresh: true, refreshModels: true });
      expect(store.getState().modelRefreshErrors).toEqual({ codex: "boom", claudeAgent: "nope" });
      await store.getState().refreshProviders({ instanceId: "codex", refreshModels: true });
      expect(store.getState().modelRefreshErrors).toEqual({ claudeAgent: "nope" });
    });
  });

  describe("paused delegated tasks", () => {
    function seedPaused(pauses: Readonly<Record<string, WireDelegatedTaskPause>>, extra = {}) {
      const resumeDelegatedTask = vi.fn().mockResolvedValue(undefined);
      const telemetry: Record<string, WireSubagentTelemetryEntry> = {
        done: makeTelemetry("done"),
      };
      for (const [key, pause] of Object.entries(pauses)) {
        telemetry[key] = makePausedTelemetry(key, pause);
      }
      useCockpitStore.setState({
        connectionState: "connected",
        activeThreadId: THREAD_ID,
        shell: {
          ...createInitialShellState(),
          projectsById: { "proj-1": makeProject() },
          threadsById: { [THREAD_ID]: makeThreadShell(THREAD_ID) },
        },
        activeThread: {
          ...createInitialActiveThreadState(),
          threadId: THREAD_ID,
          projection: makeProjection(extra),
        },
        subagentTelemetryByKey: telemetry,
        threadSubagentsByThreadId: {
          [THREAD_ID]: { entries: [], nextCursor: null, loading: false, loaded: true },
        },
        resumeDelegatedTask,
      });
      return resumeDelegatedTask;
    }

    it("treats paused children as needing attention without counting them as running, done or failed", () => {
      seedPaused({ p1: makePause() });
      const state = useCockpitStore.getState();
      const paused = selectThreadFleet(state, THREAD_ID).find((agent) => agent.key === "p1")!;
      expect(paused.isPaused).toBe(true);
      expect(paused.isActive).toBe(false);
      const status = describeAgentStatus(paused);
      expect(status.kind).toBe("paused");
      expect(status.label).toBe("Paused");
      expect(status.needsOperatorAttention).toBe(true);
      const [wave] = groupFleetAgentsByWave(selectThreadFleet(state, THREAD_ID));
      expect(wave?.pausedCount).toBe(1);
      expect(wave?.activeCount).toBe(0);
      expect(wave?.failedCount).toBe(0);
      expect(wave?.completedCount).toBe(1);
      expect(hasPausedDelegatedTask(state, THREAD_ID)).toBe(true);
    });

    it("resolves pause state from the most recently updated source", () => {
      const projectedTask = (
        overrides: Partial<WireOrchestrationV2Subagent>,
      ): WireOrchestrationV2Subagent => ({
        id: "sub-p1",
        threadId: THREAD_ID,
        runId: "run-1",
        parentNodeId: "node-1",
        origin: "app_owned",
        createdBy: "user",
        driver: "codex",
        providerInstanceId: "codex",
        providerThreadId: null,
        childThreadId: "p1",
        nativeTaskRef: null,
        prompt: "Audit handlers",
        title: "Seat p1",
        model: "gpt-6.2-astra",
        waveId: WAVE_ID,
        status: "running",
        result: null,
        startedAt: T0,
        completedAt: null,
        updatedAt: new Date(T0_MS + 120_000).toISOString(),
        ...overrides,
      });
      const agentFor = () =>
        selectThreadFleet(useCockpitStore.getState(), THREAD_ID).find(
          (agent) => agent.subagentId === "sub-p1",
        )!;

      seedPaused({ p1: makePause() }, { subagents: [projectedTask({})] });
      expect(agentFor().pause).toBeNull();
      expect(agentFor().isPaused).toBe(false);
      expect(agentFor().isActive).toBe(true);
      expect(agentFor().isStopped).toBe(false);
      expect(describeAgentStatus(agentFor()).kind).not.toBe("paused");

      const paused = makePause();
      seedPaused(
        { p1: paused },
        { subagents: [projectedTask({ status: "waiting", workState: "paused", pause: paused })] },
      );
      expect(agentFor().pause).toEqual(paused);
      expect(agentFor().isPaused).toBe(true);
      expect(agentFor().isActive).toBe(false);
      expect(agentFor().isStopped).toBe(false);
      expect(describeAgentStatus(agentFor()).kind).toBe("paused");

      seedPaused(
        { p1: paused },
        { subagents: [projectedTask({ status: "cancelled", completedAt: T0 })] },
      );
      expect(agentFor().pause).toBeNull();
      expect(agentFor().isPaused).toBe(false);
      expect(agentFor().isStopped).toBe(true);
      expect(describeAgentStatus(agentFor()).kind).toBe("stopped");

      const projectedPause = makePause({ sourceRunId: "child-run-2" });
      seedPaused(
        {},
        { subagents: [projectedTask({ workState: "paused", pause: projectedPause })] },
      );
      useCockpitStore.setState((state) => ({
        subagentTelemetryByKey: {
          ...state.subagentTelemetryByKey,
          p1: makeTelemetry("p1", { phase: "thinking", completedAtMs: null }),
        },
      }));
      expect(agentFor().pause).toEqual(projectedPause);
      expect(describeAgentStatus(agentFor()).kind).toBe("paused");
      expect(
        selectPausedTaskParentThreadIds(useCockpitStore.getState().subagentTelemetryByKey).size,
      ).toBe(0);
      expect(hasPausedDelegatedTask(useCockpitStore.getState(), THREAD_ID)).toBe(true);
    });

    it("counts a server paused_task once across the inbox, the global badge and the nav row", () => {
      seedPaused({ p1: makePause() });
      const pausedAction = {
        kind: "paused_task" as const,
        id: "p1",
        summary: "Delegated task paused",
        createdAt: T0,
      };
      const shell = {
        ...createInitialShellState(),
        threadsById: {
          [THREAD_ID]: makeThreadShell(THREAD_ID, {
            pendingOperatorActionCount: 1,
            pendingOperatorActions: [pausedAction],
          }),
          other: makeThreadShell("other"),
          child: makeThreadShell("child", {
            lineage: {
              parentThreadId: "other",
              relationshipToParent: "subagent",
              rootThreadId: "other",
            },
            pendingOperatorActionCount: 1,
            pendingOperatorActions: [{ ...pausedAction, id: "nested" }],
          }),
        },
      };
      expect(
        selectPausedTaskParentThreadIds(useCockpitStore.getState().subagentTelemetryByKey).has(
          THREAD_ID,
        ),
      ).toBe(true);
      expect(
        deriveAttentionInbox(shell).map(({ destination, focus }) => [
          destination,
          focus?.pausedSubagentId,
        ]),
      ).toEqual([
        ["child", "nested"],
        [THREAD_ID, "p1"],
      ]);
      expect(selectGlobalNeedsYouCount(shell)).toBe(2);
      const rows = selectFlatNavThreads(shell).active;
      expect(rows.find((row) => row.thread.id === THREAD_ID)?.pendingOperatorActionCount).toBe(1);
      expect(rows.find((row) => row.thread.id === "other")?.pendingOperatorActionCount).toBe(1);
      expect(selectChildPendingOperatorActionsForRoot(shell, "other")).toEqual([]);
    });

    it("disables every visible Continue for a task while one resume is in flight", async () => {
      seedPaused({ p1: makePause() });
      let finish: () => void = () => undefined;
      const dispatchCommand = vi.fn(
        () =>
          new Promise<{ sequence: number }>((resolve) => {
            finish = () => resolve({ sequence: 1 });
          }),
      );
      useCockpitStore.setState({
        resumeDelegatedTask: originalStoreState.resumeDelegatedTask,
        dispatchCommand,
      });
      const [wave] = groupFleetAgentsByWave(
        selectThreadFleet(useCockpitStore.getState(), THREAD_ID),
      );
      act(() => {
        root.render(
          <>
            <NeedsYouTray threadId={THREAD_ID} />
            <DelegationWaveCard threadId={THREAD_ID} wave={wave!} fleetVisible={false} />
          </>,
        );
      });
      const continueButtons = () =>
        Array.from(
          container.querySelectorAll<HTMLButtonElement>('[data-paused-continue="true"] button'),
        );
      expect(continueButtons()).toHaveLength(2);
      await act(async () => {
        continueButtons()[0]!.click();
        await Promise.resolve();
      });
      expect(continueButtons().map((button) => [button.disabled, button.textContent])).toEqual([
        [true, "Continuing..."],
        [true, "Continuing..."],
      ]);
      await act(async () => {
        continueButtons()[1]!.click();
        await Promise.resolve();
      });
      expect(dispatchCommand).toHaveBeenCalledTimes(1);
      await act(async () => {
        finish();
        await Promise.resolve();
      });
      expect(continueButtons().every((button) => !button.disabled)).toBe(true);
      expect(useCockpitStore.getState().resumingTaskIds).toEqual({});
    });

    it("lists paused tasks in Needs You with summary and a Continue that resumes the source run", async () => {
      const resume = seedPaused({ p1: makePause() });
      act(() => {
        root.render(<NeedsYouTray threadId={THREAD_ID} />);
      });
      const card = container.querySelector('[data-action-kind="paused"]')!;
      expect(card).not.toBeNull();
      expect(card.textContent).toContain("Seat p1");
      expect(card.textContent).toContain("Turn limit reached");
      expect(card.textContent).toContain("Audited 4 of 6 handlers");
      const continueButton = findButton(card, "Continue")!;
      expect(continueButton.disabled).toBe(false);
      await act(async () => {
        continueButton.click();
        await Promise.resolve();
      });
      expect(resume).toHaveBeenCalledWith(THREAD_ID, "sub-p1", "child-run-1", "");
    });

    it("disables Continue with an inline reason when the session cannot continue or no continuations remain, and allows stopping the paused task", async () => {
      seedPaused({
        p1: makePause({ canContinueInSession: false }),
        p2: makePause({ sourceRunId: "child-run-2", remainingContinuations: 0 }),
      });
      const stopSubagent = vi.fn().mockResolvedValue(undefined);
      useCockpitStore.setState({ stopSubagent });
      act(() => {
        root.render(<NeedsYouTray threadId={THREAD_ID} />);
      });
      act(() => {
        findButton(container, "Show all")!.click();
      });
      const [first, second] = Array.from(container.querySelectorAll('[data-action-kind="paused"]'));
      expect(findButton(first!, "Continue")?.disabled).toBe(true);
      expect(first?.textContent).toContain("Its original session can no longer continue.");
      expect(findButton(second!, "Continue")?.disabled).toBe(true);
      expect(second?.textContent).toContain("No continuations left for this task.");
      await act(async () => {
        findButton(first!, "Stop")!.click();
        await Promise.resolve();
      });
      expect(stopSubagent).toHaveBeenCalledWith(THREAD_ID, { subagentId: "sub-p1" });
    });

    it("FleetRail shows a Paused badge, N paused in the clipped wave counts, and turn progress only with an explicit limit", () => {
      seedPaused({
        p1: makePause({ turnCount: 17, turnLimit: 20 }),
        p2: makePause({ sourceRunId: "child-run-2", turnCount: 16, turnLimit: 20 }),
        p3: makePause({ sourceRunId: "child-run-3", turnCount: 5 }),
        p4: makePause({ sourceRunId: "child-run-4", turnCount: 3, turnLimit: 0 }),
      });
      act(() => {
        root.render(<FleetRail threadId={THREAD_ID} />);
      });
      const counts = container.querySelector("[data-wave-counts]")!;
      expect(counts.querySelector("[data-wave-paused-count]")?.textContent).toBe("4 paused");
      expect(counts.className).toContain("overflow-hidden");
      expect(container.querySelectorAll("[data-fleet-paused-badge]")).toHaveLength(4);
      const attentionTab = Array.from(container.querySelectorAll('[role="tab"]')).find((tab) =>
        tab.textContent?.includes("Attention"),
      );
      expect(attentionTab?.textContent).toContain("4");
      expect(container.querySelectorAll('button[aria-label^="Stop Seat "]')).toHaveLength(4);
      const progress = Array.from(container.querySelectorAll("[data-turn-progress]"));
      expect(
        progress.map((node) => [node.textContent, node.getAttribute("data-turn-progress")]),
      ).toEqual([
        ["17/20 turns", "warn"],
        ["16/20 turns", "ok"],
      ]);
    });

    it("LiveChildInspector header shows the paused banner, turn progress and a Continue with follow-up prompt", async () => {
      const resume = seedPaused({ p1: makePause({ turnCount: 20, turnLimit: 20 }) });
      useCockpitStore.setState({
        inspectedChild: {
          target: {
            key: "p1",
            owningThreadId: THREAD_ID,
            subagentId: "sub-p1",
            childThreadId: "p1",
            origin: "app_owned",
          },
          activeThread: { ...createInitialActiveThreadState(), threadId: "p1" },
          nativeWork: null,
          nativeLoading: false,
          nativeError: null,
          nativeRefreshedAtMs: null,
        },
      });
      act(() => {
        root.render(<LiveChildInspector />);
      });
      const header = container.querySelector("header")!;
      expect(header.querySelector('[data-inspector-status-pill="true"]')?.textContent).toBe(
        "Paused",
      );
      expect(header.querySelector('[data-turn-progress="warn"]')?.textContent).toBe("20/20 turns");
      const banner = header.querySelector('[data-inspector-paused-banner="true"]')!;
      expect(banner.textContent).toContain("Audited 4 of 6 handlers");
      act(() => {
        setNativeInputValue(
          banner.querySelector<HTMLInputElement>('input[aria-label="Continue follow-up prompt"]')!,
          "Finish ws.ts first",
        );
      });
      await act(async () => {
        findButton(banner, "Continue")!.click();
        await Promise.resolve();
      });
      expect(resume).toHaveBeenCalledWith(THREAD_ID, "sub-p1", "child-run-1", "Finish ws.ts first");
    });

    it("DelegationWaveCard shows paused seats with Continue and the wave run ledger", async () => {
      const ledger: WireRunLedgerRollup = {
        runs: 6,
        wallMs: 134_000,
        turnCount: 40,
        inputTokens: 40_000,
        cachedInputTokens: 10_000,
        outputTokens: 1_200,
        usageStatus: "complete",
        pausedCount: 1,
        ackRuns: 0,
      };
      const resume = seedPaused({ p1: makePause() }, { waveRunLedgers: { [WAVE_ID]: ledger } });
      const [wave] = groupFleetAgentsByWave(
        selectThreadFleet(useCockpitStore.getState(), THREAD_ID),
      );
      act(() => {
        root.render(<DelegationWaveCard threadId={THREAD_ID} wave={wave!} fleetVisible={false} />);
      });
      expect(container.querySelector("[data-wave-run-ledger]")?.textContent).toBe(
        "6 runs · 2m 14s · 41.2k tok · 1 paused",
      );
      const row = container.querySelector('[data-wave-child-key="p1"]')!;
      expect(row.querySelector("[data-wave-paused-badge]")?.textContent).toBe("Paused");
      await act(async () => {
        findButton(row, "Continue")!.click();
        await Promise.resolve();
      });
      expect(resume).toHaveBeenCalledWith(THREAD_ID, "sub-p1", "child-run-1", "");
    });
  });

  describe("live run-ledger frames", () => {
    it("re-renders DelegationWaveCard when a run-ledger frame lands after the snapshot", () => {
      const ledger = (runs: number): WireRunLedgerRollup => ({
        runs,
        wallMs: 60_000,
        turnCount: null,
        inputTokens: 1_000,
        cachedInputTokens: null,
        outputTokens: 0,
        usageStatus: "complete",
        pausedCount: 0,
        ackRuns: 0,
      });
      useCockpitStore.setState({
        activeThreadId: THREAD_ID,
        activeThread: {
          ...createInitialActiveThreadState(),
          threadId: THREAD_ID,
          lastSequence: 42,
          projection: makeProjection({ waveRunLedgers: { [WAVE_ID]: ledger(1) } }),
        },
        subagentTelemetryByKey: { done: makeTelemetry("done") },
      });
      const [wave] = groupFleetAgentsByWave(
        selectThreadFleet(useCockpitStore.getState(), THREAD_ID),
      );
      act(() => {
        root.render(<DelegationWaveCard threadId={THREAD_ID} wave={wave!} fleetVisible={false} />);
      });
      expect(container.querySelector("[data-wave-run-ledger]")?.textContent).toBe(
        "1 run · 1m 00s · 1.0k tok",
      );

      act(() => {
        useCockpitStore.setState((state) => ({
          activeThread: applyThreadStreamItem(state.activeThread, THREAD_ID, {
            kind: "run-ledger",
            runLedger: ledger(3),
            waveRunLedgers: { [WAVE_ID]: ledger(2) },
          }),
        }));
      });
      expect(container.querySelector("[data-wave-run-ledger]")?.textContent).toBe(
        "2 runs · 1m 00s · 1.0k tok",
      );
      const { activeThread } = useCockpitStore.getState();
      expect(activeThread.lastSequence).toBe(42);
      expect(activeThread.projection?.runLedger?.runs).toBe(3);
    });
  });

  describe("paused seats in compare and store dispatch", () => {
    it("CouncilCompare shows paused seats as Paused with their partial summary, never Failed", () => {
      Object.defineProperty(window, "innerWidth", {
        value: 1440,
        configurable: true,
        writable: true,
      });
      useCockpitStore.setState({
        activeThreadId: THREAD_ID,
        compareOpen: true,
        compareSeatKeysByThreadId: { [THREAD_ID]: ["p1", "done"] },
        activeThread: {
          ...createInitialActiveThreadState(),
          threadId: THREAD_ID,
          projection: makeProjection(),
        },
        subagentTelemetryByKey: {
          p1: makePausedTelemetry("p1", makePause()),
          done: makeTelemetry("done"),
        },
      });
      act(() => {
        root.render(<CouncilCompare threadId={THREAD_ID} />);
      });
      const column = container.querySelector('article[data-compare-column-key="p1"]')!;
      expect(column).not.toBeNull();
      expect(column.textContent).toContain("Paused");
      expect(column.textContent).not.toContain("Failed");
      expect(column.querySelector('[data-compare-paused="true"]')?.textContent).toContain(
        "Audited 4 of 6 handlers",
      );
    });

    it("resumeDelegatedTask dispatches thread.delegatedTask.resume on the parent thread", async () => {
      const dispatchCommandWithRetry = vi.fn().mockResolvedValue({ sequence: 1 });
      const store = createCockpitStore({
        createRpcClient: () => ({ dispatchCommandWithRetry }) as unknown as CockpitRpcClient,
      });
      await store.getState().resumeDelegatedTask(THREAD_ID, "sub-p1", "child-run-1", "  ");
      await store.getState().resumeDelegatedTask(THREAD_ID, "sub-p1", "child-run-1", " go on ");
      expect(dispatchCommandWithRetry.mock.calls.map(([command]) => command)).toEqual([
        {
          type: "thread.delegatedTask.resume",
          commandId: expect.any(String),
          threadId: THREAD_ID,
          taskId: "sub-p1",
          expectedSourceRunId: "child-run-1",
        },
        {
          type: "thread.delegatedTask.resume",
          commandId: expect.any(String),
          threadId: THREAD_ID,
          taskId: "sub-p1",
          expectedSourceRunId: "child-run-1",
          prompt: "go on",
        },
      ]);
    });
  });

  describe("run ledger metadata", () => {
    const base: WireRunLedgerRollup = {
      runs: 1,
      wallMs: 9_400,
      turnCount: null,
      inputTokens: 800,
      cachedInputTokens: null,
      outputTokens: 100,
      usageStatus: "complete",
      pausedCount: 0,
      ackRuns: 0,
    };

    it("formats complete, partial and unknown usage without em-dashes", () => {
      expect(formatRunLedger(base)).toBe("1 run · 9s · 900 tok");
      expect(formatRunLedger({ ...base, runs: 3, usageStatus: "partial" })).toBe(
        "3 runs · 9s · 900 tok (partial)",
      );
      expect(formatRunLedger({ ...base, usageStatus: "unknown" })).toBe("1 run · 9s");
      expect(formatRunLedger({ ...base, inputTokens: null, outputTokens: null })).toBe(
        "1 run · 9s",
      );
      expect(formatRunLedger({ ...base, runs: 0 })).toBeNull();
      expect(formatRunLedger(undefined)).toBeNull();
    });

    it("ContextBreakdownPopover shows the thread run ledger only when present", () => {
      const usage = { usedTokens: 1_000, maxTokens: 10_000, percent: 10 };
      act(() => {
        root.render(
          <ContextBreakdownPopover
            usage={usage}
            runLedger={{ ...base, usageStatus: "partial", pausedCount: 2 }}
            onClose={vi.fn()}
          />,
        );
      });
      expect(container.querySelector("[data-run-ledger]")?.textContent).toBe(
        "1 run · 9s · 900 tok (partial) · 2 paused",
      );
      act(() => {
        root.render(<ContextBreakdownPopover usage={usage} onClose={vi.fn()} />);
      });
      expect(container.querySelector("[data-run-ledger]")).toBeNull();
    });
  });
});
