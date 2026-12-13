import type {
  WireModelSelection,
  WireProviderInteractionMode,
  WireRuntimeMode,
} from "@hobotnica/contracts/cockpitWireTypes";
import { AlertTriangle, PanelLeft, PanelLeftOpen, X } from "lucide-react";
import {
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type RefObject,
} from "react";

import { AppStatusBanner } from "./components/AppStatusBanner.tsx";
import { AuthGate } from "./components/AuthGate.tsx";
import { SynapticDock } from "./components/synaptic/SynapticDock.tsx";
import { SynapticTopbar } from "./components/synaptic/SynapticTopbar.tsx";
import {
  PanelErrorBoundary,
  PanelErrorReloadContext,
  retryableLazy,
} from "./components/PanelErrorBoundary.tsx";
import {
  buildMessageDispatch,
  type ComposerSubmitPayload,
  isEditableElement,
  matchesLetterShortcut,
  newClientId,
  resolvePreferredEditor,
  type ForwardedShortcutEvent,
  type LightboxImage,
} from "./state/cockpitHelpers.ts";

import {
  resolveCompareCandidateKeys,
  hasPausedDelegatedTask,
  selectThreadFleet,
  type FleetAgentEntry,
} from "./state/fleetReducer.ts";
import { handleModalFocusTrap, useRestoreFocus } from "./state/modalFocusTrap.ts";
import { indexChildNeedsYouCounts, isLiveShellThread } from "./state/shellReducer.ts";
import {
  hasPendingOperatorActions,
  selectVisibleStickyTodoPlan,
  selectActiveRun,
} from "./state/threadSync.ts";

function reportCommandFailure(action: string, error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  useCockpitStore.getState().setLastError(`Could not ${action}. ${message}`);
}

const loadStreamColumn = () =>
  import("./components/StreamColumn.tsx").then((mod) => ({ default: mod.StreamColumn }));
const StreamColumn = retryableLazy(loadStreamColumn);

const AddProjectModal = retryableLazy(() =>
  import("./components/AddProjectModal.tsx").then((mod) => ({ default: mod.AddProjectModal })),
);
const CommandPalette = retryableLazy(() =>
  import("./components/CommandPalette.tsx").then((mod) => ({ default: mod.CommandPalette })),
);
const ContextMenu = retryableLazy(() =>
  import("./components/ContextMenu.tsx").then((mod) => ({ default: mod.ContextMenu })),
);
const CouncilCompare = retryableLazy(() =>
  import("./components/CouncilCompare.tsx").then((mod) => ({ default: mod.CouncilCompare })),
);
const FleetRail = retryableLazy(() =>
  import("./components/FleetRail.tsx").then((mod) => ({ default: mod.FleetRail })),
);
const ImageLightbox = retryableLazy(() =>
  import("./components/ImageLightbox.tsx").then((mod) => ({ default: mod.ImageLightbox })),
);
const LiveChildInspector = retryableLazy(() =>
  import("./components/LiveChildInspector.tsx").then((mod) => ({
    default: mod.LiveChildInspector,
  })),
);
const NewThreadDraft = retryableLazy(() =>
  import("./components/NewThreadDraft.tsx").then((mod) => ({ default: mod.NewThreadDraft })),
);
const loadNavRail = () => import("./components/NavRail.tsx");
const NavRail = retryableLazy(() => loadNavRail().then((mod) => ({ default: mod.NavRail })));
const GitHobotnicaDraftBanner = retryableLazy(() =>
  import("./components/GitHobotnicaDraftUI.tsx").then((mod) => ({
    default: mod.GitHobotnicaDraftBanner,
  })),
);
const SettingsModal = retryableLazy(() =>
  import("./components/SettingsModal.tsx").then((mod) => ({ default: mod.SettingsModal })),
);
const loadAttentionInbox = () => import("./components/AttentionInboxModal.tsx");
const AttentionInboxModal = retryableLazy(() =>
  loadAttentionInbox().then((mod) => ({ default: mod.AttentionInboxModal })),
);
const ConstellationView = retryableLazy(() =>
  import("./components/synaptic/ConstellationView.tsx").then((mod) => ({
    default: mod.ConstellationView,
  })),
);
const SynapseExecutionStage = retryableLazy(() =>
  import("./components/synaptic/SynapseExecutionStage.tsx").then((mod) => ({
    default: mod.SynapseExecutionStage,
  })),
);
const AttentionTriageView = retryableLazy(() =>
  import("./components/synaptic/AttentionTriageView.tsx").then((mod) => ({
    default: mod.AttentionTriageView,
  })),
);
const NeuralGridView = retryableLazy(() =>
  import("./components/synaptic/NeuralGridView.tsx").then((mod) => ({
    default: mod.NeuralGridView,
  })),
);
import {
  BoardFeedbackRoutingContext,
  beginDraftSubmission,
  endDraftSubmission,
  hasBlockingDraftUploads,
  type BoardFeedbackRouting,
} from "./state/boardFeedbackRouting.ts";
import {
  useCockpitStore,
  type CockpitStoreState,
  type InspectedChildTarget,
  type SynapticLens,
} from "./state/cockpitStore.ts";
import {
  closeContextMenu,
  getContextMenuState,
  isNativeEditableContextTarget,
  openContextMenu,
  prefersNativeContextMenu,
  resolveContextMenuCoords,
  useContextMenuState,
} from "./state/contextMenu.ts";
import {
  HALF_TILE_BREAKPOINT_PX,
  SIDEBAR_OVERLAY_BREAKPOINT_PX,
  SYNAPSE_STAGE_WITH_NAV_MIN_PX,
  readViewportWidth,
  resolveEffectiveFleetOpen,
  resolveSpatialGridPreset,
  type SpatialLayoutState,
} from "./state/workspaceLayout.ts";

interface LightboxState {
  readonly images: ReadonlyArray<LightboxImage>;
  readonly index: number;
}

const PANEL_FOCUS_MAX_FRAMES = 30;

const NAV_RAIL_FALLBACK = (
  <div
    aria-hidden="true"
    className="h-full border-r border-[var(--hairline-subtle)] bg-[var(--surface-rail)]"
  />
);

const FLEET_RAIL_FALLBACK = (
  <div
    aria-hidden="true"
    className="h-full border-l border-[var(--hairline-subtle)] bg-[var(--surface-rail)]"
  />
);

// Lazy rails may still be fetching their chunk when Alt+1/Alt+3/Alt+4 opens them, so retry for a few frames.
function focusPanelWhenMounted(
  ref: RefObject<HTMLElement | null>,
  select = false,
  framesLeft = PANEL_FOCUS_MAX_FRAMES,
): void {
  const panel = ref.current;
  if (panel?.isConnected) {
    panel.focus();
    if (select && panel instanceof HTMLInputElement) panel.select();
    return;
  }
  if (framesLeft > 0) {
    globalThis.requestAnimationFrame?.(() => focusPanelWhenMounted(ref, select, framesLeft - 1));
  }
}

function pickDefaultInspectTarget(
  threadId: string,
  agents: ReadonlyArray<FleetAgentEntry>,
): InspectedChildTarget | null {
  if (agents.length === 0) return null;
  const active = agents.find((agent) => agent.isActive);
  const chosen =
    active ??
    agents.reduce((newest, candidate) =>
      candidate.updatedAtMs >= newest.updatedAtMs ? candidate : newest,
    );
  return {
    key: chosen.key,
    owningThreadId: threadId,
    subagentId: chosen.subagentId,
    childThreadId: chosen.childThreadId,
    origin: chosen.origin,
  };
}

// The 48px SynapticDock plus inline nav leave too little room for Stream and Stage below this width.
// On 993-1199px with inline nav, SYNAPSE_STAGE_WITH_NAV_MIN_PX overlays the right panel so the stage never clips.
const SYNAPSE_NAV_TRACK = "minmax(224px, 252px)";

interface SynapseRightPanels {
  readonly inlineStage: boolean;
  readonly overlayFleet: boolean;
  readonly overlayInspector: boolean;
}

const NO_SYNAPSE_PANELS: SynapseRightPanels = {
  inlineStage: false,
  overlayFleet: false,
  overlayInspector: false,
};

/** Fleet and Inspector belong to the Synapse lens: inline as one Stage when it fits, else a drawer. */
function resolveSynapseRightPanels(
  layout: SpatialLayoutState,
  viewportWidth: number,
  onSynapseWithThread: boolean,
): SynapseRightPanels {
  if (!onSynapseWithThread || !(layout.showFleet || layout.showInspector)) {
    return NO_SYNAPSE_PANELS;
  }
  const asOverlay =
    layout.rightPanelAsOverlay ||
    (layout.showNavInline && viewportWidth < SYNAPSE_STAGE_WITH_NAV_MIN_PX);
  if (!asOverlay) return { inlineStage: true, overlayFleet: false, overlayInspector: false };
  return {
    inlineStage: false,
    overlayFleet: layout.showFleet && !layout.showInspector,
    overlayInspector: layout.showInspector,
  };
}

function resolveCurrentSynapsePanels(state: CockpitStoreState, viewportWidth: number) {
  const threadId = state.activeThreadId;
  const fleetVisible =
    threadId !== null &&
    resolveEffectiveFleetOpen(
      viewportWidth,
      selectThreadFleet(state, threadId).length,
      state.fleetOpenByThreadId[threadId],
    );
  const layout = resolveSpatialGridPreset({
    viewportWidth,
    hasActiveThread: threadId !== null,
    fleetVisible,
    hasInspectedChild: state.inspectedChild.target !== null,
    compareOpen: state.compareOpen,
    halfTileMode: state.halfTileMode,
    navOverlayOpen: state.navOverlayOpen,
    sidebarCollapsed: state.uiPrefs.sidebarCollapsed ?? false,
  });
  const panels = resolveSynapseRightPanels(
    layout,
    viewportWidth,
    state.activeLens === "synapse" && threadId !== null,
  );
  return { layout, fleetVisible, panels };
}

interface CouncilCandidate {
  readonly id: string;
  readonly title: string;
  readonly seatCount: number;
  readonly updatedAt: string;
}

function CouncilLensPicker({
  onOpenThread,
  onOpenLens,
}: {
  readonly onOpenThread: (threadId: string) => void;
  readonly onOpenLens: (lens: SynapticLens) => void;
}) {
  const threadsById = useCockpitStore((state) => state.shell.threadsById);
  const activeThread = useCockpitStore((state) => state.activeThread);
  const subagentTelemetryByKey = useCockpitStore((state) => state.subagentTelemetryByKey);
  const threadSubagentsByThreadId = useCockpitStore((state) => state.threadSubagentsByThreadId);

  const candidates = useMemo(() => {
    const fleetState = { activeThread, subagentTelemetryByKey, threadSubagentsByThreadId };
    const result: CouncilCandidate[] = [];
    for (const thread of Object.values(threadsById)) {
      if (!isLiveShellThread(thread) || thread.lineage.relationshipToParent === "subagent") {
        continue;
      }
      // Completed waves have no active seats left, so the fleet roster counts them too.
      const seatCount = Math.max(
        selectThreadFleet(fleetState, thread.id).length,
        thread.activeSubagentCount ?? 0,
      );
      if (seatCount < 2) continue;
      result.push({
        id: thread.id,
        title: thread.title,
        seatCount,
        updatedAt: thread.updatedAt,
      });
    }
    return result.toSorted((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  }, [activeThread, subagentTelemetryByKey, threadSubagentsByThreadId, threadsById]);

  return (
    <main className="syn-topo-canvas flex min-h-0 flex-1 items-center justify-center p-6">
      <section className="syn-surface-rim flex max-h-full w-full max-w-lg flex-col gap-4 rounded-[var(--radius-shell)] p-6">
        <div className="space-y-1">
          <p className="font-mono text-2xs tracking-wider text-[var(--syn-cyan)] uppercase">
            Council Verdict Matrix
          </p>
          <h1 className="text-base font-semibold text-[var(--ink-primary)]">
            Select a multi-seat mission to compare
          </h1>
          <p className="text-xs text-[var(--ink-secondary)]">
            Open any thread with two or more parallel subagent seats to compare verdicts, inspect
            divergences, and synthesize a remediation wave.
          </p>
        </div>
        {candidates.length > 0 ? (
          <div
            aria-label="Council candidates"
            className="min-h-0 space-y-1.5 overflow-x-hidden overflow-y-auto"
          >
            {candidates.map((candidate) => (
              <button
                key={candidate.id}
                type="button"
                data-council-candidate={candidate.id}
                onClick={() => onOpenThread(candidate.id)}
                className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-[var(--radius-card)] border border-[var(--hairline-subtle)] bg-[var(--surface-canvas)] px-3 py-2 text-left text-xs transition-colors hover:border-[var(--syn-cyan-border)]"
              >
                <span className="truncate font-medium text-[var(--ink-primary)]">
                  {candidate.title || "Untitled mission"}
                </span>
                <span className="shrink-0 font-mono text-2xs text-[var(--syn-cyan)]">
                  {candidate.seatCount} seats
                </span>
              </button>
            ))}
          </div>
        ) : null}
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => onOpenLens("constellation")}
            className="cursor-pointer rounded-[var(--radius-control)] bg-[var(--accent-primary)] px-3 py-1.5 text-xs font-medium text-[var(--accent-primary-foreground)] hover:bg-[var(--accent-primary-hover)]"
          >
            Open Constellation
          </button>
          <button
            type="button"
            onClick={() => onOpenLens("synapse")}
            className="cursor-pointer rounded-[var(--radius-control)] border border-[var(--hairline-strong)] px-3 py-1.5 text-xs text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]"
          >
            Return to Synapse
          </button>
        </div>
      </section>
    </main>
  );
}

function CockpitWorkspace() {
  const activeThreadId = useCockpitStore((state) => state.activeThreadId);
  const shellThread = useCockpitStore((state) =>
    state.activeThreadId ? (state.shell.threadsById[state.activeThreadId] ?? null) : null,
  );
  const projectedThread = useCockpitStore((state) => state.activeThread.projection?.thread ?? null);
  const thread = projectedThread ?? shellThread;
  const unavailable = useCockpitStore((state) => state.activeThread.unavailable);
  const threadError = useCockpitStore((state) => state.activeThread.error);
  const synchronized = useCockpitStore((state) => state.activeThread.synchronized);
  const activeRunId = useCockpitStore(
    (state) => selectActiveRun(state.activeThread.projection)?.id ?? null,
  );
  const providers = useCockpitStore((state) => state.providers);
  const cwd = useCockpitStore((state) =>
    thread
      ? (thread.worktreePath ?? state.shell.projectsById[thread.projectId]?.workspaceRoot ?? null)
      : null,
  );
  const availableEditors = useCockpitStore((state) => state.serverConfig.config?.availableEditors);
  const fleetCount = useCockpitStore(
    (state) => selectThreadFleet(state, state.activeThreadId).length,
  );
  const inspectedChildTarget = useCockpitStore((state) => state.inspectedChild.target);
  const fleetOpen = useCockpitStore((state) =>
    state.activeThreadId === null ? undefined : state.fleetOpenByThreadId[state.activeThreadId],
  );
  const compareOpen = useCockpitStore((state) => state.compareOpen);
  const activeLens = useCockpitStore((state) => state.activeLens);
  const activeThreadCompareCount = useCockpitStore((state) =>
    state.activeLens !== "council" || state.activeThreadId === null
      ? 0
      : resolveCompareCandidateKeys(
          selectThreadFleet(state, state.activeThreadId),
          state.pinnedCompareKeysByThreadId[state.activeThreadId] ?? [],
        ).length,
  );
  const setActiveLens = useCockpitStore((state) => state.setActiveLens);
  const openSettingsModal = useCockpitStore((state) => state.openSettingsModal);
  const toggleSidebarCollapsed = useCockpitStore((state) => state.toggleSidebarCollapsed);
  const halfTileMode = useCockpitStore((state) => state.halfTileMode);
  const navOverlayOpen = useCockpitStore((state) => state.navOverlayOpen);
  const streamWidth = useCockpitStore((state) => state.uiPrefs.streamWidth);
  const sidebarCollapsed = useCockpitStore((state) => state.uiPrefs.sidebarCollapsed ?? false);
  const commandPaletteOpen = useCockpitStore((state) => state.commandPaletteOpen);
  const attentionInboxOpen = useCockpitStore((state) => state.attentionInboxOpen);
  const addProjectModalOpen = useCockpitStore((state) => state.addProjectModalOpen);
  const settingsModalOpen = useCockpitStore((state) => state.settingsModalOpen);
  const settingsModalTab = useCockpitStore((state) => state.settingsModalTab);
  const lastError = useCockpitStore((state) => state.lastError);
  const hasPendingGitHobotnicaDrafts = useCockpitStore(
    (state) => state.pendingGitHobotnicaDrafts.length > 0,
  );
  const setLastError = useCockpitStore((state) => state.setLastError);
  const selectThread = useCockpitStore((state) => state.selectThread);
  const dispatchCommand = useCockpitStore((state) => state.dispatchCommand);
  const openInEditor = useCockpitStore((state) => state.openInEditor);
  const setNavOverlayOpen = useCockpitStore((state) => state.setNavOverlayOpen);
  const setSidebarCollapsed = useCockpitStore((state) => state.setSidebarCollapsed);
  const setCompareOpen = useCockpitStore((state) => state.setCompareOpen);
  const setSelectedProjectFilterId = useCockpitStore((state) => state.setSelectedProjectFilterId);
  const closeAddProjectModal = useCockpitStore((state) => state.closeAddProjectModal);
  const closeSettingsModal = useCockpitStore((state) => state.closeSettingsModal);
  const setSettingsModalTab = useCockpitStore((state) => state.setSettingsModalTab);
  const updateThreadDraft = useCockpitStore((state) => state.updateThreadDraft);
  const focusNeedsYouNonce = useCockpitStore((state) => state.focusNeedsYouNonce);
  const consumedFocusNeedsYouNonce = useCockpitStore((state) => state.consumedFocusNeedsYouNonce);
  const attentionFocusPending = useCockpitStore(
    (state) =>
      state.focusNeedsYouTarget.sourceAction !== undefined &&
      state.focusNeedsYouTarget.nonce > state.consumedFocusNeedsYouNonce,
  );
  const clearFocusNeedsYou = useCockpitStore((state) => state.clearFocusNeedsYou);

  const [viewportWidth, setViewportWidth] = useState<number>(readViewportWidth);
  const [draftProjectId, setDraftProjectId] = useState<string | null>(null);
  const [draftSelectionNonce, setDraftSelectionNonce] = useState(0);
  const [modelPickerOpenNonce, setModelPickerOpenNonce] = useState(0);
  const [expandedErrorText, setExpandedErrorText] = useState<string | null>(null);
  const [lightbox, setLightbox] = useState<LightboxState | null>(null);
  const contextMenu = useContextMenuState();

  const navSearchRef = useRef<HTMLInputElement | null>(null);
  const composerTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const pendingComposerFocusRef = useRef<string | null>(null);
  const fleetRailRef = useRef<HTMLElement | null>(null);
  const inspectorRef = useRef<HTMLElement | null>(null);
  const fleetOverlayDialogRef = useRef<HTMLDivElement | null>(null);
  const inspectorOverlayDialogRef = useRef<HTMLDivElement | null>(null);

  const focusComposerAfterRender = useCallback((threadId: string | null) => {
    pendingComposerFocusRef.current = threadId;
    setTimeout(() => {
      if (
        pendingComposerFocusRef.current !== threadId ||
        useCockpitStore.getState().activeThreadId !== threadId
      ) {
        return;
      }
      const textarea = composerTextareaRef.current;
      if (textarea) {
        pendingComposerFocusRef.current = null;
        textarea.focus();
      }
    }, 0);
  }, []);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- synchronizes document presence with the connected Cockpit
  useEffect(() => {
    const { markWindowPresence } = useCockpitStore.getState();
    window.addEventListener("focus", markWindowPresence);
    document.addEventListener("visibilitychange", markWindowPresence);
    return () => {
      window.removeEventListener("focus", markWindowPresence);
      document.removeEventListener("visibilitychange", markWindowPresence);
    };
  }, []);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- prefetches the lazy stream column once authenticated with an active thread so it overlaps WS hydration
  useEffect(() => {
    if (activeThreadId === null) return;
    void loadStreamColumn().catch(() => undefined);
  }, [activeThreadId]);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- prefetches the lazy nav rail so Alt+1 can focus its search while the sidebar starts collapsed
  useEffect(() => {
    void loadNavRail().catch(() => undefined);
  }, []);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- cancels stale delayed composer focus requests if the user switches away to another thread
  useEffect(() => {
    if (
      pendingComposerFocusRef.current !== null &&
      pendingComposerFocusRef.current !== activeThreadId
    ) {
      pendingComposerFocusRef.current = null;
    }
  }, [activeThreadId]);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- syncs persisted stream width preference onto document root data attribute for CSS custom property
  useEffect(() => {
    if (typeof globalThis.document === "undefined") return;
    globalThis.document.documentElement.dataset.streamWidth = streamWidth;
  }, [streamWidth]);

  useEffect(() => {
    const handleResize = () => {
      setViewportWidth(readViewportWidth());
    };
    globalThis.window?.addEventListener("resize", handleResize);
    return () => {
      globalThis.window?.removeEventListener("resize", handleResize);
    };
  }, []);

  const reconnectingThread = projectedThread === null && !unavailable && threadError !== null;
  const hasActiveThread = Boolean(activeThreadId && thread);
  const hasNeedsYou = useCockpitStore(
    (state) =>
      state.activeThreadId !== null &&
      (indexChildNeedsYouCounts(state.shell.threadsById).has(state.activeThreadId) ||
        hasPendingOperatorActions(state.activeThread.projection) ||
        hasPausedDelegatedTask(state, state.activeThreadId)),
  );
  const hasBlockingModalOpen =
    settingsModalOpen || addProjectModalOpen || commandPaletteOpen || attentionInboxOpen;
  const hasPendingInUnloadedActiveThread = Boolean(
    activeThreadId &&
    projectedThread?.id !== activeThreadId &&
    (!synchronized ||
      shellThread?.pendingRuntimeRequest != null ||
      (shellThread?.pendingOperatorActionCount ?? 0) > 0),
  );
  const fleetVisible = Boolean(
    activeThreadId && resolveEffectiveFleetOpen(viewportWidth, fleetCount, fleetOpen),
  );

  const layout = resolveSpatialGridPreset({
    viewportWidth,
    hasActiveThread,
    fleetVisible,
    hasInspectedChild: inspectedChildTarget !== null,
    compareOpen,
    halfTileMode,
    navOverlayOpen,
    sidebarCollapsed,
  });
  const isDesktopSidebarCollapsed =
    viewportWidth >= SIDEBAR_OVERLAY_BREAKPOINT_PX && sidebarCollapsed;
  const synapsePanels = resolveSynapseRightPanels(
    layout,
    viewportWidth,
    activeLens === "synapse" && activeThreadId !== null,
  );
  const showInlineSynapseStage = synapsePanels.inlineStage;
  const showFleetOverlay = synapsePanels.overlayFleet;
  const showInspectorOverlay = synapsePanels.overlayInspector;
  const hasRightPanelOverlay = showFleetOverlay || showInspectorOverlay;
  const isModalOverlayOpen = hasBlockingModalOpen || lightbox !== null;
  const isWorkspaceInert = isModalOverlayOpen || layout.showNavOverlay || hasRightPanelOverlay;
  const isErrorExpanded = lastError !== null && expandedErrorText === lastError;

  useRestoreFocus(showFleetOverlay, fleetOverlayDialogRef);
  useRestoreFocus(showInspectorOverlay, inspectorOverlayDialogRef);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- expires stale Needs You focus target when no pending requests remain
  useEffect(() => {
    if (
      !attentionFocusPending &&
      !hasNeedsYou &&
      !hasPendingInUnloadedActiveThread &&
      focusNeedsYouNonce > consumedFocusNeedsYouNonce
    ) {
      clearFocusNeedsYou();
    }
  }, [
    attentionFocusPending,
    clearFocusNeedsYou,
    consumedFocusNeedsYouNonce,
    focusNeedsYouNonce,
    hasNeedsYou,
    hasPendingInUnloadedActiveThread,
  ]);

  const openModelPicker = useCallback(() => {
    const currentState = useCockpitStore.getState();
    const viewportWidthNow = readViewportWidth();
    const isHalfTileNow = viewportWidthNow <= HALF_TILE_BREAKPOINT_PX;
    const currentThreadId = currentState.activeThreadId;
    if (currentState.compareOpen) {
      currentState.setCompareOpen(false);
    }
    if (currentState.activeLens !== "synapse") {
      currentState.setActiveLens("synapse");
    }
    if (currentState.navOverlayOpen) {
      currentState.setNavOverlayOpen(false);
    }
    const { panels: currentPanels } = resolveCurrentSynapsePanels(
      useCockpitStore.getState(),
      viewportWidthNow,
    );
    if (isHalfTileNow || currentPanels.overlayFleet || currentPanels.overlayInspector) {
      if (currentState.halfTileMode === "inspect") {
        currentState.setHalfTileMode("orchestrate");
      }
      if (currentThreadId) {
        currentState.setFleetRailOpen(currentThreadId, false);
      }
      if (currentState.inspectedChild.target !== null) {
        currentState.inspectSubagent(null);
      }
    }
    setModelPickerOpenNonce((prev) => prev + 1);
  }, []);

  const triggerShortcut = useCallback(
    (shortcut: ForwardedShortcutEvent) => {
      const currentState = useCockpitStore.getState();
      if (lightbox !== null) {
        return false;
      }
      const modalOpen =
        currentState.settingsModalOpen ||
        currentState.addProjectModalOpen ||
        currentState.commandPaletteOpen ||
        currentState.attentionInboxOpen;

      if (
        (shortcut.ctrlKey || shortcut.metaKey) &&
        !shortcut.altKey &&
        !shortcut.shiftKey &&
        matchesLetterShortcut(shortcut, "k", "KeyK")
      ) {
        if (
          currentState.settingsModalOpen ||
          currentState.addProjectModalOpen ||
          currentState.attentionInboxOpen
        ) {
          return false;
        }
        currentState.setCommandPaletteOpen(!currentState.commandPaletteOpen);
        return true;
      }

      if (
        (shortcut.ctrlKey || shortcut.metaKey) &&
        !shortcut.altKey &&
        !shortcut.shiftKey &&
        matchesLetterShortcut(shortcut, ",", "Comma")
      ) {
        if (
          currentState.addProjectModalOpen ||
          currentState.commandPaletteOpen ||
          currentState.attentionInboxOpen
        ) {
          return false;
        }
        if (currentState.settingsModalOpen) {
          currentState.closeSettingsModal();
        } else {
          currentState.openSettingsModal();
        }
        return true;
      }

      if (modalOpen) {
        return false;
      }

      if (
        (shortcut.ctrlKey || shortcut.metaKey) &&
        !shortcut.altKey &&
        !shortcut.shiftKey &&
        matchesLetterShortcut(shortcut, "b", "KeyB")
      ) {
        if (readViewportWidth() >= SIDEBAR_OVERLAY_BREAKPOINT_PX) {
          if (currentState.activeLens !== "synapse") {
            // The thread sidebar lives in Synapse, so the shortcut reveals it there.
            currentState.setActiveLens("synapse");
            if (currentState.uiPrefs.sidebarCollapsed) currentState.setSidebarCollapsed(false);
            return true;
          }
          if (currentState.uiPrefs.sidebarCollapsed && currentState.navOverlayOpen) {
            currentState.setNavOverlayOpen(false);
          }
          currentState.toggleSidebarCollapsed();
        } else {
          currentState.setNavOverlayOpen(!currentState.navOverlayOpen);
        }
        return true;
      }

      if (shortcut.altKey && shortcut.shiftKey && !shortcut.ctrlKey && !shortcut.metaKey) {
        const lensByCode: Readonly<Record<string, SynapticLens>> = {
          Digit1: "constellation",
          Digit2: "synapse",
          Digit3: "council",
          Digit4: "triage",
          Digit5: "grid",
        };
        const targetLens = shortcut.code ? lensByCode[shortcut.code] : undefined;
        if (targetLens) {
          currentState.setActiveLens(targetLens);
          return true;
        }
      }

      if (shortcut.altKey && !shortcut.ctrlKey && !shortcut.metaKey && !shortcut.shiftKey) {
        const viewportWidthNow = readViewportWidth();
        const isHalfTileNow = viewportWidthNow <= HALF_TILE_BREAKPOINT_PX;
        const currentThreadId = currentState.activeThreadId;
        const resolveCurrentAgents = () => {
          if (!currentThreadId) return [];
          return selectThreadFleet(currentState, currentThreadId);
        };

        if (matchesLetterShortcut(shortcut, "m", "KeyM")) {
          openModelPicker();
          return true;
        }

        if (shortcut.code === "Digit1") {
          pendingComposerFocusRef.current = null;
          if (viewportWidthNow < SIDEBAR_OVERLAY_BREAKPOINT_PX) {
            const nextOpen = !currentState.navOverlayOpen;
            currentState.setNavOverlayOpen(nextOpen);
            if (nextOpen) focusPanelWhenMounted(navSearchRef, true);
          } else {
            if (currentState.activeLens !== "synapse") currentState.setActiveLens("synapse");
            if (currentState.uiPrefs.sidebarCollapsed) {
              currentState.setSidebarCollapsed(false);
              if (currentState.navOverlayOpen) currentState.setNavOverlayOpen(false);
            }
            focusPanelWhenMounted(navSearchRef, true);
          }
          return true;
        }

        if (shortcut.code === "Digit2") {
          if (currentState.compareOpen) {
            currentState.setCompareOpen(false);
          }
          if (currentState.activeLens !== "synapse") {
            currentState.setActiveLens("synapse");
          }
          if (currentState.navOverlayOpen) {
            currentState.setNavOverlayOpen(false);
          }
          const { panels: currentPanels } = resolveCurrentSynapsePanels(
            useCockpitStore.getState(),
            viewportWidthNow,
          );
          if (isHalfTileNow || currentPanels.overlayFleet || currentPanels.overlayInspector) {
            if (currentState.halfTileMode === "inspect") {
              currentState.setHalfTileMode("orchestrate");
            }
            if (currentThreadId) {
              currentState.setFleetRailOpen(currentThreadId, false);
            }
            if (currentState.inspectedChild.target !== null) {
              currentState.inspectSubagent(null);
            }
          }
          composerTextareaRef.current?.focus();
          focusComposerAfterRender(currentThreadId);
          return true;
        }

        if (shortcut.code === "Digit3") {
          pendingComposerFocusRef.current = null;
          if (currentThreadId) {
            const {
              layout: currentLayout,
              fleetVisible: currentlyVisible,
              panels: currentPanels,
            } = resolveCurrentSynapsePanels(currentState, viewportWidthNow);
            if (currentState.activeLens !== "synapse") {
              currentState.setActiveLens("synapse");
              currentState.setFleetRailOpen(currentThreadId, true);
              focusPanelWhenMounted(fleetRailRef);
            } else if (currentPanels.inlineStage) {
              // The inline Stage hosts Fleet and Inspector together, so one toggle closes both.
              currentState.setFleetRailOpen(currentThreadId, false);
              currentState.inspectSubagent(null);
            } else if (!currentLayout.showFleet && currentLayout.showInspector) {
              currentState.inspectSubagent(null);
              if (currentState.halfTileMode === "inspect") {
                currentState.setHalfTileMode("orchestrate");
              }
              currentState.setFleetRailOpen(currentThreadId, true);
              focusPanelWhenMounted(fleetRailRef);
            } else {
              currentState.setFleetRailOpen(currentThreadId, !currentlyVisible);
              if (!currentlyVisible) {
                focusPanelWhenMounted(fleetRailRef);
              }
            }
          }
          return true;
        }

        if (shortcut.code === "Digit4") {
          pendingComposerFocusRef.current = null;
          if (currentState.inspectedChild.target !== null) {
            if (currentState.activeLens !== "synapse") {
              currentState.setActiveLens("synapse");
              if (isHalfTileNow) {
                currentState.setHalfTileMode("inspect");
              }
              focusPanelWhenMounted(inspectorRef);
              return true;
            }
            const activeEl = globalThis.document?.activeElement ?? null;
            const inspectorHasFocus = Boolean(
              inspectorRef.current && activeEl && inspectorRef.current.contains(activeEl),
            );
            if (isHalfTileNow) {
              if (currentState.halfTileMode !== "inspect") {
                currentState.setHalfTileMode("inspect");
                focusPanelWhenMounted(inspectorRef);
              } else if (inspectorHasFocus) {
                currentState.setHalfTileMode("orchestrate");
              } else {
                inspectorRef.current?.focus();
              }
            } else if (inspectorHasFocus) {
              currentState.inspectSubagent(null);
            } else {
              inspectorRef.current?.focus();
            }
          } else if (currentThreadId) {
            const target = pickDefaultInspectTarget(currentThreadId, resolveCurrentAgents());
            if (target !== null) {
              currentState.inspectSubagent(target);
              if (isHalfTileNow) {
                currentState.setHalfTileMode("inspect");
              }
              focusPanelWhenMounted(inspectorRef);
            }
          }
          return true;
        }

        if (shortcut.code === "BracketRight" || shortcut.key === "]") {
          const nextMode = currentState.halfTileMode === "inspect" ? "orchestrate" : "inspect";
          if (
            nextMode === "inspect" &&
            currentState.inspectedChild.target === null &&
            currentThreadId
          ) {
            const target = pickDefaultInspectTarget(currentThreadId, resolveCurrentAgents());
            if (target !== null) {
              currentState.inspectSubagent(target);
            }
          }
          currentState.setHalfTileMode(nextMode);
          return true;
        }

        if (matchesLetterShortcut(shortcut, "c", "KeyC")) {
          if (currentThreadId) {
            if (currentState.compareOpen) {
              currentState.setCompareOpen(false);
            } else {
              const pinnedKeys = currentState.pinnedCompareKeysByThreadId[currentThreadId] ?? [];
              const candidateKeys = resolveCompareCandidateKeys(resolveCurrentAgents(), pinnedKeys);
              if (candidateKeys.length >= 2) {
                currentState.setCompareOpen(true);
              }
            }
          }
          return true;
        }

        if (matchesLetterShortcut(shortcut, "p", "KeyP")) {
          if (currentThreadId && currentState.inspectedChild.target !== null) {
            currentState.togglePinForCompare(
              currentThreadId,
              currentState.inspectedChild.target.key,
            );
          }
          return true;
        }

        if (matchesLetterShortcut(shortcut, "t", "KeyT")) {
          if (currentThreadId !== null) {
            const visiblePlan = selectVisibleStickyTodoPlan(
              currentState.activeThread.projection,
              currentState.dismissedCompletedPlanKeyByThreadId[currentThreadId] ?? null,
            );
            if (visiblePlan === null) {
              return false;
            }
            currentState.toggleRunControlBar(currentThreadId);
            return true;
          }
          return false;
        }

        const jumpToOldest = matchesLetterShortcut(shortcut, "u", "KeyU");
        if (jumpToOldest || matchesLetterShortcut(shortcut, "i", "KeyI")) {
          void loadAttentionInbox()
            .then(({ jumpToOldestAttention, openAttentionInbox }) =>
              jumpToOldest ? jumpToOldestAttention() : openAttentionInbox(),
            )
            .catch((error: unknown) => reportCommandFailure("open Needs You", error));
          return true;
        }
        if (matchesLetterShortcut(shortcut, "r", "KeyR") && currentState.attentionReturnPoint) {
          currentState.returnToInterruptedWork();
          return true;
        }
      }
      return false;
    },
    [focusComposerAfterRender, lightbox, openModelPicker],
  );

  const lightboxOpenRef = useRef(false);
  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- mirrors lightbox visibility for the mount-once capture-phase Escape arbiter
  useLayoutEffect(() => {
    lightboxOpenRef.current = lightbox !== null;
  }, [lightbox]);

  // Single topmost-layer Escape order shared by window keydown and Escape forwarded from a focused render frame.
  const arbitrateEscape = useCallback(
    (tier: "overlays" | "panels" | "all", target: EventTarget | null): boolean => {
      const currentState = useCockpitStore.getState();
      if (tier !== "panels") {
        if (getContextMenuState() !== null) {
          closeContextMenu({ restoreFocus: true });
          return true;
        }
        if (lightboxOpenRef.current) {
          setLightbox(null);
          return true;
        }
        if (currentState.attentionInboxOpen) {
          currentState.setAttentionInboxOpen(false);
          return true;
        }
        if (currentState.saveRosterTarget !== null) {
          currentState.openSaveRosterDialog(null);
          return true;
        }
        if (currentState.settingsModalOpen) {
          currentState.closeSettingsModal();
          return true;
        }
        if (currentState.addProjectModalOpen) {
          currentState.closeAddProjectModal();
          return true;
        }
        if (currentState.commandPaletteOpen) {
          currentState.setCommandPaletteOpen(false);
          return true;
        }
        if (tier === "overlays") return false;
      }
      if (currentState.navOverlayOpen) {
        currentState.setNavOverlayOpen(false);
        return true;
      }
      if (isEditableElement(target)) return false;
      if (currentState.compareOpen) {
        currentState.setCompareOpen(false);
        return true;
      }
      if (currentState.activeLens !== "synapse") {
        if (currentState.activeThreadId !== null) {
          currentState.setActiveLens("synapse");
          return true;
        }
        if (currentState.activeLens !== "constellation") {
          currentState.setActiveLens("constellation");
          return true;
        }
        return false;
      }
      if (currentState.inspectedChild.target !== null) {
        currentState.inspectSubagent(null);
        return true;
      }
      const currentThreadId = currentState.activeThreadId;
      if (
        currentThreadId !== null &&
        resolveCurrentSynapsePanels(currentState, readViewportWidth()).panels.overlayFleet
      ) {
        currentState.setFleetRailOpen(currentThreadId, false);
        return true;
      }
      return false;
    },
    [],
  );

  // Registered once at mount so this window capture listener runs before layer-local Escape
  // handlers and closes only the topmost overlay.
  useEffect(() => {
    const handleEscapeCapture = (event: KeyboardEvent) => {
      if (
        event.key !== "Escape" ||
        event.defaultPrevented ||
        event.isComposing ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey
      ) {
        return;
      }
      if (!arbitrateEscape("overlays", event.target)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
    };
    globalThis.window?.addEventListener("keydown", handleEscapeCapture, true);
    return () => {
      globalThis.window?.removeEventListener("keydown", handleEscapeCapture, true);
    };
  }, [arbitrateEscape]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.repeat) return;
      if (
        triggerShortcut({
          key: event.key,
          code: event.code,
          altKey: event.altKey,
          ctrlKey: event.ctrlKey,
          metaKey: event.metaKey,
          shiftKey: event.shiftKey,
        })
      ) {
        closeContextMenu();
        event.preventDefault();
        return;
      }

      if (
        (event.ctrlKey || event.metaKey) &&
        !event.altKey &&
        !event.shiftKey &&
        (matchesLetterShortcut(event, "s", "KeyS") ||
          matchesLetterShortcut(event, "p", "KeyP") ||
          matchesLetterShortcut(event, "u", "KeyU"))
      ) {
        event.preventDefault();
        return;
      }

      if (
        event.key === "Escape" &&
        !event.altKey &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.shiftKey &&
        arbitrateEscape("panels", event.target)
      ) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    };
    globalThis.window?.addEventListener("keydown", handleKeyDown);
    return () => {
      globalThis.window?.removeEventListener("keydown", handleKeyDown);
    };
  }, [arbitrateEscape, triggerShortcut]);

  const handleOpenImage = useCallback((images: ReadonlyArray<LightboxImage>, index: number) => {
    setLightbox({ images, index });
  }, []);

  const handleForwardedShortcut = useCallback(
    (shortcut: ForwardedShortcutEvent) => {
      if (
        shortcut.key === "Escape" &&
        !shortcut.altKey &&
        !shortcut.ctrlKey &&
        !shortcut.metaKey &&
        !shortcut.shiftKey
      ) {
        arbitrateEscape("all", null);
        return;
      }
      triggerShortcut(shortcut);
    },
    [arbitrateEscape, triggerShortcut],
  );

  const handleStartDraft = useCallback(
    (projectId?: string | null) => {
      setDraftProjectId(projectId ?? null);
      setDraftSelectionNonce((n) => n + 1);
      selectThread(null);
      setTimeout(() => composerTextareaRef.current?.focus(), 0);
    },
    [selectThread],
  );

  const handleInsertCompareDigest = useCallback(
    (digestMarkdown: string) => {
      if (!activeThreadId) return;
      updateThreadDraft(activeThreadId, (current) => {
        const existing = current.text.trimEnd();
        const nextText = existing.length > 0 ? `${existing}\n\n${digestMarkdown}` : digestMarkdown;
        return { ...current, text: nextText };
      });
      setCompareOpen(false);
      focusComposerAfterRender(activeThreadId);
    },
    [activeThreadId, focusComposerAfterRender, setCompareOpen, updateThreadDraft],
  );

  const handleActiveThreadSubmit = useCallback(
    async (payload: ComposerSubmitPayload) => {
      if (!activeThreadId) return;
      const command = buildMessageDispatch(activeThreadId, activeRunId, payload);
      await dispatchCommand(command);
      return command.messageId;
    },
    [activeRunId, activeThreadId, dispatchCommand],
  );

  const hasActiveRun = activeRunId !== null;
  const boardRouting = useMemo<BoardFeedbackRouting | null>(() => {
    if (!activeThreadId) return null;
    return {
      threadId: activeThreadId,
      insert: (markdown) => {
        updateThreadDraft(activeThreadId, (current) => {
          const existing = current.text.trimEnd();
          return {
            ...current,
            text: existing.length > 0 ? `${existing}\n\n${markdown}` : markdown,
          };
        });
        focusComposerAfterRender(activeThreadId);
      },
      send: async (markdown) => {
        if (hasBlockingDraftUploads(activeThreadId)) {
          throw new Error("Wait for composer attachments to finish uploading before sending");
        }
        if (!beginDraftSubmission(activeThreadId)) {
          throw new Error("A message is already sending for this thread");
        }
        try {
          await handleActiveThreadSubmit({
            text: markdown,
            attachments: [],
            intent: hasActiveRun ? "queue" : "send",
            modelSelection: null,
            freshContext: false,
          });
        } finally {
          endDraftSubmission(activeThreadId);
        }
      },
    };
  }, [
    activeThreadId,
    focusComposerAfterRender,
    handleActiveThreadSubmit,
    hasActiveRun,
    updateThreadDraft,
  ]);

  const handleModelSelectionChange = useCallback(
    (next: WireModelSelection) => {
      if (!activeThreadId || !thread) return;
      const switchingProvider = next.instanceId !== thread.modelSelection.instanceId;
      void dispatchCommand({
        type: switchingProvider ? "provider.switch" : "thread.model-selection.set",
        commandId: newClientId("cmd"),
        threadId: activeThreadId,
        modelSelection: next,
      }).catch((error) => reportCommandFailure("change model", error));
    },
    [activeThreadId, dispatchCommand, thread],
  );

  const handleInteractionModeChange = useCallback(
    (mode: WireProviderInteractionMode) => {
      if (!activeThreadId) return;
      void dispatchCommand({
        type: "thread.interaction-mode.set",
        commandId: newClientId("cmd"),
        threadId: activeThreadId,
        interactionMode: mode,
      }).catch((error) => reportCommandFailure("change interaction mode", error));
    },
    [activeThreadId, dispatchCommand],
  );

  const handleRuntimeModeChange = useCallback(
    (mode: WireRuntimeMode) => {
      if (!activeThreadId) return;
      void dispatchCommand({
        type: "thread.runtime-mode.set",
        commandId: newClientId("cmd"),
        threadId: activeThreadId,
        runtimeMode: mode,
      }).catch((error) => reportCommandFailure("change permissions", error));
    },
    [activeThreadId, dispatchCommand],
  );

  const handleOpenNav = useCallback(() => {
    if (
      readViewportWidth() >= SIDEBAR_OVERLAY_BREAKPOINT_PX &&
      useCockpitStore.getState().uiPrefs.sidebarCollapsed
    ) {
      setSidebarCollapsed(false);
      setNavOverlayOpen(false);
      return;
    }
    setNavOverlayOpen(true);
  }, [setNavOverlayOpen, setSidebarCollapsed]);

  const stopRun = useCockpitStore((state) => state.stopRun);
  const handleStopActiveRun = useCallback(() => {
    if (!activeThreadId || activeRunId === null) return;
    void stopRun(activeThreadId, activeRunId);
  }, [activeRunId, activeThreadId, stopRun]);

  const handleForkThread = useCallback(() => {
    if (!activeThreadId) return;
    const targetThreadId = newClientId("thread");
    void dispatchCommand({
      type: "thread.fork",
      createdBy: "user",
      creationSource: "web",
      commandId: newClientId("cmd"),
      sourceThreadId: activeThreadId,
      targetThreadId,
      sourcePoint: { type: "latest_stable" },
    })
      .then(() => selectThread(targetThreadId))
      .catch((error) => reportCommandFailure("fork thread", error));
  }, [activeThreadId, dispatchCommand, selectThread]);

  const handleSettleThread = useCallback(() => {
    if (!activeThreadId) return;
    void dispatchCommand({
      type: "thread.settle",
      commandId: newClientId("cmd"),
      threadId: activeThreadId,
    }).catch((error) => reportCommandFailure("settle thread", error));
  }, [activeThreadId, dispatchCommand]);

  const handleToggleNavFromDock = useCallback(() => {
    const state = useCockpitStore.getState();
    if (state.activeLens !== "synapse") {
      state.setActiveLens("synapse");
      if (readViewportWidth() >= SIDEBAR_OVERLAY_BREAKPOINT_PX) {
        if (state.uiPrefs.sidebarCollapsed) setSidebarCollapsed(false);
      } else {
        setNavOverlayOpen(true);
      }
      return;
    }
    if (readViewportWidth() >= SIDEBAR_OVERLAY_BREAKPOINT_PX) {
      toggleSidebarCollapsed();
    } else {
      setNavOverlayOpen(!state.navOverlayOpen);
    }
  }, [setNavOverlayOpen, setSidebarCollapsed, toggleSidebarCollapsed]);

  const handleCloseNav = useCallback(() => setNavOverlayOpen(false), [setNavOverlayOpen]);

  const handleWorkspaceContextMenu = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (
      event.defaultPrevented ||
      prefersNativeContextMenu(event) ||
      isNativeEditableContextTarget(event.target)
    ) {
      return;
    }
    event.preventDefault();
    const target = event.target instanceof Element ? event.target : null;
    const { x, y } = resolveContextMenuCoords(event, target);
    openContextMenu(x, y, {
      kind: "workspace",
      target,
      isDesktopSidebarCollapsed,
      onStartDraft: handleStartDraft,
    });
  };

  const errorBanner = lastError ? (
    <div
      role="alert"
      className="flex shrink-0 items-start justify-between gap-2 border-b border-[var(--status-failed)]/40 bg-[var(--status-failed-surface)] px-4 py-1.5 text-xs text-[var(--status-failed)]"
    >
      <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
      <button
        type="button"
        onClick={() => setExpandedErrorText(isErrorExpanded ? null : lastError)}
        aria-expanded={isErrorExpanded}
        className={
          isErrorExpanded
            ? "min-w-0 flex-1 cursor-pointer text-left break-words whitespace-pre-wrap"
            : "line-clamp-2 min-w-0 flex-1 cursor-pointer text-left break-words"
        }
      >
        {lastError}
      </button>
      <button
        type="button"
        onClick={() => {
          setExpandedErrorText(null);
          setLastError(null);
        }}
        aria-label="Dismiss error banner"
        className="shrink-0 cursor-pointer rounded-[var(--radius-chip)] p-0.5 text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
      >
        <X className="h-3.5 w-3.5" />
      </button>
    </div>
  ) : null;

  const topBanners = (
    <>
      <AppStatusBanner />
      {hasPendingGitHobotnicaDrafts ? (
        <Suspense fallback={null}>
          <GitHobotnicaDraftBanner />
        </Suspense>
      ) : null}
      {errorBanner}
    </>
  );

  const synapseGridColumns = showInlineSynapseStage
    ? layout.showNavInline
      ? `${SYNAPSE_NAV_TRACK} minmax(440px, 1.15fr) minmax(380px, 0.95fr)`
      : "minmax(440px, 1.05fr) minmax(380px, 0.95fr)"
    : activeLens === "synapse" && hasRightPanelOverlay && !layout.rightPanelAsOverlay
      ? `${layout.showNavInline ? `${SYNAPSE_NAV_TRACK} ` : ""}minmax(0, 1fr)`
      : layout.gridTemplateColumns;
  const showCouncilPicker =
    activeLens === "council" &&
    (activeThreadId === null ||
      !hasActiveThread ||
      activeThreadCompareCount < 2 ||
      !layout.showCompare);
  const isFullLensActive =
    activeLens === "constellation" ||
    activeLens === "triage" ||
    activeLens === "grid" ||
    showCouncilPicker;
  const handleOpenCouncilCandidate = (threadId: string) => {
    selectThread(threadId, { keepLens: true });
    setCompareOpen(true);
  };

  return (
    <BoardFeedbackRoutingContext.Provider value={boardRouting}>
      <div
        data-synaptic-lens={activeLens}
        inert={isWorkspaceInert}
        aria-hidden={isWorkspaceInert || undefined}
        onContextMenu={handleWorkspaceContextMenu}
        className="relative flex h-full w-full overflow-hidden bg-[var(--surface-canvas)] text-[var(--ink-primary)]"
      >
        <SynapticDock
          onStartDraft={() => handleStartDraft()}
          onToggleNav={handleToggleNavFromDock}
          navOpen={activeLens === "synapse" && (layout.showNavInline || layout.showNavOverlay)}
        />

        <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          <SynapticTopbar />

          {isFullLensActive ? (
            <div
              data-spatial-preset={activeLens}
              data-half-tile={layout.isHalfTile ? "true" : "false"}
              inert={isWorkspaceInert}
              aria-hidden={isWorkspaceInert || undefined}
              className="flex min-h-0 flex-1 flex-col overflow-hidden bg-[var(--surface-canvas)]"
            >
              {topBanners}
              {activeLens === "constellation" ? (
                <PanelErrorBoundary panelName="Constellation" placement="main">
                  <Suspense
                    fallback={
                      <div className="flex flex-1 items-center justify-center text-xs text-[var(--ink-muted)]">
                        Loading Constellation...
                      </div>
                    }
                  >
                    <ConstellationView onStartDraft={handleStartDraft} />
                  </Suspense>
                </PanelErrorBoundary>
              ) : activeLens === "triage" ? (
                <PanelErrorBoundary panelName="Attention Triage" placement="main">
                  <Suspense
                    fallback={
                      <div className="flex flex-1 items-center justify-center text-xs text-[var(--ink-muted)]">
                        Loading Attention Triage...
                      </div>
                    }
                  >
                    <AttentionTriageView onOpenThread={(targetId) => selectThread(targetId)} />
                  </Suspense>
                </PanelErrorBoundary>
              ) : activeLens === "grid" ? (
                <PanelErrorBoundary panelName="Neural Grid" placement="main">
                  <Suspense
                    fallback={
                      <div className="flex flex-1 items-center justify-center text-xs text-[var(--ink-muted)]">
                        Loading Neural Grid...
                      </div>
                    }
                  >
                    <NeuralGridView onOpenSettingsTab={(tab) => openSettingsModal(tab)} />
                  </Suspense>
                </PanelErrorBoundary>
              ) : (
                <CouncilLensPicker
                  onOpenThread={handleOpenCouncilCandidate}
                  onOpenLens={setActiveLens}
                />
              )}
            </div>
          ) : (
            <div
              data-spatial-preset={layout.preset}
              data-half-tile={layout.isHalfTile ? "true" : "false"}
              inert={isWorkspaceInert}
              aria-hidden={isWorkspaceInert || undefined}
              style={{ gridTemplateColumns: synapseGridColumns }}
              className="relative grid min-h-0 flex-1 overflow-hidden bg-[var(--surface-canvas)]"
            >
              {layout.showNavInline ? (
                <PanelErrorBoundary panelName="Navigation" placement="left-rail">
                  <Suspense fallback={NAV_RAIL_FALLBACK}>
                    <NavRail
                      searchInputRef={navSearchRef}
                      onStartDraft={handleStartDraft}
                      compactShellHeader={true}
                    />
                  </Suspense>
                </PanelErrorBoundary>
              ) : null}

              {layout.showCompare && activeThreadId ? (
                <main className="flex h-full min-h-0 min-w-0 flex-col bg-[var(--surface-canvas)]">
                  {topBanners}
                  <PanelErrorBoundary
                    panelName="Council Compare"
                    placement="main"
                    onDismiss={() => setCompareOpen(false)}
                  >
                    <Suspense fallback={null}>
                      <CouncilCompare
                        threadId={activeThreadId}
                        defaultViewMode="matrix"
                        showNavToggle={!layout.showNavInline}
                        isSidebarCollapsed={isDesktopSidebarCollapsed}
                        onOpenNav={handleOpenNav}
                        onInsertIntoComposer={handleInsertCompareDigest}
                        onOpenImage={handleOpenImage}
                        onForwardedShortcut={handleForwardedShortcut}
                      />
                    </Suspense>
                  </PanelErrorBoundary>
                </main>
              ) : null}

              {layout.showStream ? (
                <main className="flex h-full min-h-0 min-w-0 flex-col bg-[var(--surface-canvas)]">
                  {activeThreadId !== null &&
                  thread !== null &&
                  !unavailable &&
                  !reconnectingThread ? (
                    <PanelErrorBoundary
                      panelName="Stream"
                      placement="main"
                      resetKey={activeThreadId}
                    >
                      <Suspense
                        fallback={
                          <div className="flex h-full min-h-0 flex-1 flex-col bg-[var(--surface-canvas)]" />
                        }
                      >
                        <StreamColumn
                          threadId={activeThreadId}
                          errorBanner={topBanners}
                          hasNeedsYou={hasNeedsYou || attentionFocusPending}
                          fleetVisible={showInlineSynapseStage || layout.showFleet}
                          showSynapticPlanStrip={true}
                          pendingComposerFocusRef={pendingComposerFocusRef}
                          header={{
                            isHalfTile: layout.isHalfTile,
                            inspectorVisible: layout.showInspector,
                            synapseStageInline: showInlineSynapseStage,
                            showNavToggle: !layout.showNavInline,
                            isSidebarCollapsed: isDesktopSidebarCollapsed,
                            onOpenNav: handleOpenNav,
                          }}
                          rightColumnVisible={layout.showRightColumn}
                          onOpenImage={handleOpenImage}
                          onForwardedShortcut={handleForwardedShortcut}
                          composer={{
                            providers,
                            modelSelection: thread.modelSelection,
                            interactionMode: thread.interactionMode,
                            runtimeMode: thread.runtimeMode,
                            cwd,
                            hasActiveRun: activeRunId !== null,
                            textareaRef: composerTextareaRef,
                            modelPickerOpenNonce,
                            onChangeModelSelection: handleModelSelectionChange,
                            onChangeInteractionMode: handleInteractionModeChange,
                            onChangeRuntimeMode: handleRuntimeModeChange,
                            onSubmitMessage: handleActiveThreadSubmit,
                            onStopActiveRun: handleStopActiveRun,
                            onForkThread: handleForkThread,
                            onSettleThread: handleSettleThread,
                          }}
                        />
                      </Suspense>
                    </PanelErrorBoundary>
                  ) : activeThreadId !== null ? (
                    <>
                      {topBanners}
                      {!layout.showNavInline ? (
                        <header className="flex h-[var(--topbar-height)] shrink-0 items-center px-3.5">
                          <button
                            type="button"
                            onClick={handleOpenNav}
                            aria-label="Open navigation"
                            className="inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-[var(--radius-control)] text-[var(--ink-muted)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
                          >
                            {isDesktopSidebarCollapsed ? (
                              <PanelLeftOpen className="h-4 w-4" aria-hidden="true" />
                            ) : (
                              <PanelLeft className="h-4 w-4" aria-hidden="true" />
                            )}
                          </button>
                        </header>
                      ) : null}
                      <div className="flex min-h-0 flex-1 items-start justify-center overflow-y-auto scrollbar-gutter-both p-4">
                        {unavailable || reconnectingThread ? (
                          <section className="w-full max-w-lg space-y-3 rounded-[var(--radius-card)] border border-[var(--hairline-subtle)] bg-[var(--surface-panel)] p-4">
                            <div role={unavailable ? "alert" : "status"} className="space-y-1">
                              <h1 className="text-sm font-semibold">
                                {unavailable ? "Thread unavailable" : "Reconnecting..."}
                              </h1>
                              {unavailable ? (
                                <p className="text-xs break-words text-[var(--ink-secondary)]">
                                  {threadError}
                                </p>
                              ) : null}
                            </div>
                            <div className="flex flex-wrap gap-1.5">
                              <button
                                type="button"
                                onClick={() => selectThread(activeThreadId)}
                                className="cursor-pointer rounded-[var(--radius-control)] border border-[var(--hairline-strong)] bg-[var(--surface-elevated)] px-2.5 py-1 text-xs font-medium hover:border-[var(--ink-secondary)]"
                              >
                                Retry
                              </button>
                              {unavailable ? (
                                <button
                                  type="button"
                                  onClick={() => selectThread(null)}
                                  className="cursor-pointer rounded-[var(--radius-control)] px-2.5 py-1 text-xs text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
                                >
                                  New thread
                                </button>
                              ) : null}
                            </div>
                          </section>
                        ) : (
                          <p role="status" className="text-xs text-[var(--ink-muted)]">
                            Loading thread...
                          </p>
                        )}
                      </div>
                    </>
                  ) : (
                    <>
                      {topBanners}
                      <PanelErrorBoundary panelName="New Thread" inline={true}>
                        <Suspense fallback={<div className="flex-1 bg-[var(--surface-canvas)]" />}>
                          <NewThreadDraft
                            preferredProjectId={draftProjectId}
                            preferredProjectNonce={draftSelectionNonce}
                            composerTextareaRef={composerTextareaRef}
                            showNavToggle={!layout.showNavInline}
                            isSidebarCollapsed={isDesktopSidebarCollapsed}
                            onOpenNav={handleOpenNav}
                            modelPickerOpenNonce={modelPickerOpenNonce}
                          />
                        </Suspense>
                      </PanelErrorBoundary>
                    </>
                  )}
                </main>
              ) : null}

              {showInlineSynapseStage && activeThreadId ? (
                <PanelErrorBoundary
                  panelName="Live Execution Stage"
                  placement="rail"
                  onDismiss={() => {
                    const state = useCockpitStore.getState();
                    state.setFleetRailOpen(activeThreadId, false);
                    state.inspectSubagent(null);
                  }}
                >
                  <Suspense fallback={FLEET_RAIL_FALLBACK}>
                    <SynapseExecutionStage
                      threadId={activeThreadId}
                      stageRef={fleetRailRef}
                      inspectorRef={inspectorRef}
                      onOpenImage={handleOpenImage}
                      onForwardedShortcut={handleForwardedShortcut}
                      onClose={() => {
                        const state = useCockpitStore.getState();
                        state.setFleetRailOpen(activeThreadId, false);
                        state.inspectSubagent(null);
                      }}
                    />
                  </Suspense>
                </PanelErrorBoundary>
              ) : null}
            </div>
          )}
        </div>
      </div>

      {layout.showNavOverlay ? (
        <div
          inert={isModalOverlayOpen}
          aria-hidden={isModalOverlayOpen || undefined}
          onContextMenu={handleWorkspaceContextMenu}
        >
          <PanelErrorBoundary
            panelName="Navigation"
            placement="left-rail"
            overlay={true}
            onDismiss={() => setNavOverlayOpen(false)}
          >
            <Suspense fallback={null}>
              <NavRail
                searchInputRef={navSearchRef}
                onStartDraft={handleStartDraft}
                isOverlay={true}
                onCloseOverlay={handleCloseNav}
                compactShellHeader={true}
              />
            </Suspense>
          </PanelErrorBoundary>
        </div>
      ) : null}

      {showFleetOverlay && activeThreadId ? (
        <div
          data-right-panel-overlay="fleet"
          inert={isModalOverlayOpen}
          aria-hidden={isModalOverlayOpen || undefined}
          onContextMenu={handleWorkspaceContextMenu}
          className="fixed inset-0 z-[var(--z-drawer)] flex justify-end bg-[var(--surface-scrim)]"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) {
              useCockpitStore.getState().setFleetRailOpen(activeThreadId, false);
            }
          }}
          onKeyDown={(event) => {
            handleModalFocusTrap(event, fleetOverlayDialogRef.current);
          }}
        >
          <div
            ref={fleetOverlayDialogRef}
            role="dialog"
            aria-modal="true"
            aria-label="Fleet rail"
            tabIndex={-1}
            className="flex h-full w-[min(92vw,380px)] flex-col border-l border-[var(--hairline-strong)] bg-[var(--surface-rail)] shadow-[var(--shadow-dialog)] focus:outline-none"
          >
            <PanelErrorBoundary
              panelName="Fleet Rail"
              placement="rail"
              onDismiss={() => useCockpitStore.getState().setFleetRailOpen(activeThreadId, false)}
            >
              <Suspense fallback={null}>
                <FleetRail threadId={activeThreadId} railRef={fleetRailRef} />
              </Suspense>
            </PanelErrorBoundary>
          </div>
        </div>
      ) : null}

      {showInspectorOverlay ? (
        <div
          data-right-panel-overlay="inspector"
          inert={isModalOverlayOpen}
          aria-hidden={isModalOverlayOpen || undefined}
          onContextMenu={handleWorkspaceContextMenu}
          className="fixed inset-0 z-[var(--z-drawer)] flex justify-end bg-[var(--surface-scrim)]"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) {
              const state = useCockpitStore.getState();
              state.inspectSubagent(null);
              if (state.halfTileMode === "inspect") {
                state.setHalfTileMode("orchestrate");
              }
              if (layout.isHalfTile && activeThreadId) {
                state.setFleetRailOpen(activeThreadId, false);
              }
            }
          }}
          onKeyDown={(event) => {
            handleModalFocusTrap(event, inspectorOverlayDialogRef.current);
          }}
        >
          <div
            ref={inspectorOverlayDialogRef}
            role="dialog"
            aria-modal="true"
            aria-label="Live child inspector"
            tabIndex={-1}
            className="flex h-full w-[min(92vw,380px)] flex-col border-l border-[var(--hairline-strong)] bg-[var(--surface-rail)] shadow-[var(--shadow-dialog)] focus:outline-none"
          >
            <PanelErrorBoundary
              panelName="Live Child Inspector"
              placement="rail"
              onDismiss={() => useCockpitStore.getState().inspectSubagent(null)}
            >
              <Suspense fallback={null}>
                <LiveChildInspector
                  inspectorRef={inspectorRef}
                  showNavToggle={false}
                  onOpenNav={handleOpenNav}
                  backLabel={fleetVisible ? "Fleet" : "Chat"}
                  onBack={() => {
                    const state = useCockpitStore.getState();
                    state.inspectSubagent(null);
                    if (state.halfTileMode === "inspect") {
                      state.setHalfTileMode("orchestrate");
                    }
                  }}
                  onOpenImage={handleOpenImage}
                  onForwardedShortcut={handleForwardedShortcut}
                />
              </Suspense>
            </PanelErrorBoundary>
          </div>
        </div>
      ) : null}

      {addProjectModalOpen ? (
        <PanelErrorBoundary panelName="Add Project" overlay={true} onDismiss={closeAddProjectModal}>
          <Suspense fallback={null}>
            <AddProjectModal
              open={addProjectModalOpen}
              onClose={closeAddProjectModal}
              onProjectCreated={(projectId) => {
                setSelectedProjectFilterId(projectId);
                setDraftProjectId(projectId);
                setDraftSelectionNonce((n) => n + 1);
                selectThread(null);
                setTimeout(() => composerTextareaRef.current?.focus(), 0);
              }}
            />
          </Suspense>
        </PanelErrorBoundary>
      ) : null}

      {settingsModalOpen ? (
        <PanelErrorBoundary panelName="Settings" overlay={true} onDismiss={closeSettingsModal}>
          <Suspense fallback={null}>
            <SettingsModal
              open={settingsModalOpen}
              tab={settingsModalTab}
              onTabChange={setSettingsModalTab}
              onClose={closeSettingsModal}
            />
          </Suspense>
        </PanelErrorBoundary>
      ) : null}

      {attentionInboxOpen ? (
        <PanelErrorBoundary
          panelName="Attention Inbox"
          overlay={true}
          onDismiss={() => useCockpitStore.getState().setAttentionInboxOpen(false)}
        >
          <Suspense fallback={null}>
            <AttentionInboxModal />
          </Suspense>
        </PanelErrorBoundary>
      ) : null}

      {commandPaletteOpen ? (
        <PanelErrorBoundary
          panelName="Command Palette"
          overlay={true}
          onDismiss={() => useCockpitStore.getState().setCommandPaletteOpen(false)}
        >
          <Suspense fallback={null}>
            <CommandPalette onStartDraft={handleStartDraft} onOpenModelPicker={openModelPicker} />
          </Suspense>
        </PanelErrorBoundary>
      ) : null}

      {lightbox ? (
        <PanelErrorBoundary
          panelName="Image Lightbox"
          overlay={true}
          onDismiss={() => setLightbox(null)}
        >
          <Suspense fallback={null}>
            <ImageLightbox
              images={lightbox.images}
              initialIndex={lightbox.index}
              onClose={() => setLightbox(null)}
              onOpenInEditor={(sourcePath) => {
                const editor = resolvePreferredEditor(availableEditors);
                void openInEditor({
                  editor,
                  cwd: sourcePath,
                  ...(cwd ? { projectRoot: cwd } : {}),
                }).catch(() => undefined);
              }}
            />
          </Suspense>
        </PanelErrorBoundary>
      ) : null}
      {contextMenu ? (
        <PanelErrorBoundary
          panelName="Menu"
          overlay={true}
          onDismiss={closeContextMenu}
          resetKey={contextMenu.id}
        >
          <Suspense fallback={null}>
            <ContextMenu key={contextMenu.id} menu={contextMenu} />
          </Suspense>
        </PanelErrorBoundary>
      ) : null}
    </BoardFeedbackRoutingContext.Provider>
  );
}

const handleAppReload = () => useCockpitStore.getState().reloadUi();

export function App() {
  return (
    <PanelErrorReloadContext.Provider value={handleAppReload}>
      <AuthGate>
        <CockpitWorkspace />
      </AuthGate>
    </PanelErrorReloadContext.Provider>
  );
}
