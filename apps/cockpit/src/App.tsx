import { isCouncilInspection } from "./state/store/attentionSlice.ts";
import { useInterruptedFocus } from "./state/useInterruptedFocus.ts";
import { ReadingSuspended } from "./components/ReadingVisibility.ts";
import { workspaceCommand, shortcutLens } from "./state/workspaceShortcuts.ts";
import { hudSelectOwnsEscape } from "./components/hudSelectEscape.ts";
import { useT } from "./i18n/index.ts";
import {
  dismissFocusPanel,
  resolveCurrentSynapsePanels,
  toggleThreadLibrary,
  toggleFleetPanel,
} from "./state/workspaceCommands.ts";
import { soloWorkspace } from "./state/chatWorkspace.ts";
import { PaneSwitcher, ReplacePaneDialog } from "./components/PaneSwitcher.tsx";
import { BoardFeedbackRoutingContext } from "./state/boardFeedbackRouting.ts";
import { useThreadDispatch, reportCommandFailure } from "./state/useThreadDispatch.ts";
import { AlertTriangle, PanelLeft, PanelLeftOpen, X } from "lucide-react";
import {
  Activity,
  Suspense,
  useMemo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type RefObject,
  type ReactNode,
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
  isEditableElement,
  matchesLetterShortcut,
  resolvePreferredEditor,
  type ForwardedShortcutEvent,
  type LightboxImage,
} from "./state/cockpitHelpers.ts";

import {
  hasPausedDelegatedTask,
  selectThreadFleet,
  type FleetAgentEntry,
} from "./state/fleetReducer.ts";
import { handleModalFocusTrap, useRestoreFocus } from "./state/modalFocusTrap.ts";
import { deriveShellPosture } from "./state/neuralTape.ts";
import { indexChildNeedsYouCounts } from "./state/shellReducer.ts";
import { resolveCouncilSeatKeys } from "./state/store/uiSlice.ts";
import { hasPendingOperatorActions, selectVisibleStickyTodoPlan } from "./state/threadSync.ts";

const loadStreamColumn = () =>
  import("./components/ChatPane.tsx").then((mod) => ({ default: mod.ChatPane }));
const ChatPane = retryableLazy(loadStreamColumn);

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
const SaveRosterDialog = retryableLazy(() =>
  import("./components/SaveRosterDialog.tsx").then((mod) => ({ default: mod.SaveRosterDialog })),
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
const CouncilLensPicker = retryableLazy(() =>
  import("./components/synaptic/CouncilLensPicker.tsx").then((mod) => ({
    default: mod.CouncilLensPicker,
  })),
);
import { useCockpitStore, type InspectedChildTarget } from "./state/cockpitStore.ts";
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
  PANE_GAP_PX,
  canPinLibrary,
  visiblePanes,
  TOPBAR_COMPACT_BREAKPOINT_PX,
  readViewportWidth,
  resolveCompactMonitorVisible,
  resolveEffectiveFleetOpen,
  resolveSpatialGridPreset,
  splitStageWidth,
  resolveSynapseRightPanels,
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

// Lazy rails may still be fetching their chunk when search, Fleet or Inspect opens them, so retry for a few frames.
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

function composerForPane(textarea: HTMLTextAreaElement | null, threadId: string | null) {
  return textarea?.closest("[data-chat-pane]")?.getAttribute("data-chat-pane") ===
    (threadId ?? "draft")
    ? textarea
    : null;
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

// Keep an edited roster and spatial selection across detours. Hidden activities drop their subscriptions.
function VisitedLens({
  visible,
  suspended = false,
  children,
}: {
  readonly visible: boolean;
  readonly suspended?: boolean;
  readonly children: ReactNode;
}) {
  const [visited, setVisited] = useState(visible);
  if (visible && !visited) setVisited(true);
  if (!visited && !visible) return null;
  return (
    <Activity mode={visible ? "visible" : "hidden"}>
      <ReadingSuspended value={suspended}>{children}</ReadingSuspended>
    </Activity>
  );
}

function CockpitWorkspace() {
  useInterruptedFocus();
  const t = useT("shell");
  const activeThreadId = useCockpitStore((state) => state.activeThreadId);
  const shellThread = useCockpitStore((state) =>
    state.activeThreadId ? (state.shell.threadsById[state.activeThreadId] ?? null) : null,
  );
  const projectedThread = useCockpitStore((state) => state.activeThread.projection?.thread ?? null);
  const thread = projectedThread ?? shellThread;
  const unavailable = useCockpitStore((state) => state.activeThread.unavailable);
  const threadError = useCockpitStore((state) => state.activeThread.error);
  const synchronized = useCockpitStore((state) => state.activeThread.synchronized);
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
  const councilInspection = useCockpitStore(isCouncilInspection);
  const activeLens = useCockpitStore((state) => state.activeLens);
  const shellPosture = useCockpitStore(deriveShellPosture);
  const activeThreadCompareCount = useCockpitStore((state) =>
    state.activeLens !== "council" || state.activeThreadId === null
      ? 0
      : (
          state.compareSeatKeysByThreadId[state.activeThreadId] ??
          resolveCouncilSeatKeys(state, state.activeThreadId)
        ).length,
  );
  const setActiveLens = useCockpitStore((state) => state.setActiveLens);
  const openSettingsModal = useCockpitStore((state) => state.openSettingsModal);

  const halfTileMode = useCockpitStore((state) => state.halfTileMode);
  const navOverlayOpen = useCockpitStore((state) => state.navOverlayOpen);
  const streamWidth = useCockpitStore((state) => state.uiPrefs.streamWidth);
  const sidebarCollapsed = useCockpitStore((state) => state.uiPrefs.sidebarCollapsed ?? false);
  const commandPaletteOpen = useCockpitStore((state) => state.commandPaletteOpen);
  const attentionInboxOpen = useCockpitStore((state) => state.attentionInboxOpen);
  const addProjectModalOpen = useCockpitStore((state) => state.addProjectModalOpen);
  const savingRoster = useCockpitStore((state) => state.saveRosterTarget !== null);
  const settingsModalOpen = useCockpitStore((state) => state.settingsModalOpen);
  const settingsModalTab = useCockpitStore((state) => state.settingsModalTab);
  const lastError = useCockpitStore((state) => state.lastError);
  const hasPendingGitHobotnicaDrafts = useCockpitStore(
    (state) => state.pendingGitHobotnicaDrafts.length > 0,
  );
  const setLastError = useCockpitStore((state) => state.setLastError);
  const selectThread = useCockpitStore((state) => state.selectThread);

  const openInEditor = useCockpitStore((state) => state.openInEditor);
  const setNavOverlayOpen = useCockpitStore((state) => state.setNavOverlayOpen);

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
  const [fanOpen, setFanOpen] = useState(false);
  const fanOpenRef = useRef(false);
  const changeFanOpen = useCallback((open: boolean) => {
    fanOpenRef.current = open;
    setFanOpen(open);
  }, []);
  const [adding, setAdding] = useState(false);
  if (adding && !navOverlayOpen) setAdding(false);
  const [gridProvider, setGridProvider] = useState<{ id: string } | null>(null);
  const openProvider = useCallback(
    (id: string) => {
      setGridProvider({ id });
      setActiveLens("grid");
    },
    [setActiveLens],
  );
  const [locateWave, setLocateWave] = useState<{ threadId: string; waveId: string } | null>(null);
  const dismissConstellationInspectorRef = useRef<(() => boolean) | null>(null);

  if (locateWave !== null && activeLens !== "constellation") setLocateWave(null);
  const storedWorkspace = useCockpitStore((s) => s.workspace);
  const workspace = useMemo(
    () =>
      storedWorkspace.order.includes(activeThreadId)
        ? storedWorkspace
        : soloWorkspace(activeThreadId),
    [storedWorkspace, activeThreadId],
  );
  const split = workspace.order.length > 1 && !workspace.focus;
  const focusing = workspace.focus && activeLens === "synapse";
  const visible = visiblePanes(workspace, viewportWidth);
  const openBeside = useCallback((id: string | null) => {
    const state = useCockpitStore.getState();
    if (state.navOverlayOpen) state.setNavOverlayOpen(false);
    state.openThreadBeside(id);
  }, []);
  const [topbarStreamSlot, setTopbarStreamSlot] = useState<HTMLDivElement | null>(null);
  const [draftProjectId, setDraftProjectId] = useState<string | null>(null);
  const [draftSelectionNonce, setDraftSelectionNonce] = useState(0);
  const [modelPickerOpenNonce, setModelPickerOpenNonce] = useState(0);
  const [expandedErrorText, setExpandedErrorText] = useState<string | null>(null);
  const [lightbox, setLightbox] = useState<LightboxState | null>(null);
  const contextMenu = useContextMenuState();

  const navSearchRef = useRef<HTMLInputElement | null>(null);
  const backgroundDraftRef = useRef<HTMLTextAreaElement | null>(null);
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
      const textarea = composerForPane(composerTextareaRef.current, threadId);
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

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- window blur signals focus entering an embedded board without a parent pointer event
  useEffect(() => {
    let disposed = false;
    const followBoard = () => {
      queueMicrotask(() => {
        const frame = document.activeElement;
        if (disposed || !document.hasFocus() || !(frame instanceof HTMLIFrameElement)) return;
        const pane = frame.closest<HTMLElement>("[data-chat-pane]");
        const id = pane?.dataset.chatPane;
        if (!id || pane?.closest('[inert], [aria-hidden="true"]') || pane?.style.display === "none")
          return;
        const state = useCockpitStore.getState();
        if (
          state.activeThreadId !== id &&
          state.activeLens === "synapse" &&
          !state.compareOpen &&
          visiblePanes(state.workspace, readViewportWidth()).includes(id)
        ) {
          state.selectThread(id);
        }
      });
    };
    window.addEventListener("blur", followBoard);
    return () => {
      disposed = true;
      window.removeEventListener("blur", followBoard);
    };
  }, []);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- prefetches the lazy stream column once authenticated with an active thread so it overlaps WS hydration
  useEffect(() => {
    if (activeThreadId === null) return;
    void loadStreamColumn().catch(() => undefined);
  }, [activeThreadId]);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- prefetches the lazy nav rail so Ctrl+F can focus its search while the sidebar starts collapsed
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

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- mirrors the shell posture onto the document root so portaled drawers and popovers share the alert tint
  useEffect(() => {
    const documentRoot = globalThis.document?.documentElement;
    if (!documentRoot) return;
    documentRoot.dataset.posture = shellPosture;
    return () => {
      delete documentRoot.dataset.posture;
    };
  }, [shellPosture]);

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
    settingsModalOpen ||
    addProjectModalOpen ||
    commandPaletteOpen ||
    attentionInboxOpen ||
    savingRoster;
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
    workspace,
    fleetVisible,
    hasInspectedChild: inspectedChildTarget !== null,
    compareOpen,
    halfTileMode,
    navOverlayOpen,
    sidebarCollapsed,
  });
  const isDesktopSidebarCollapsed =
    canPinLibrary(viewportWidth, workspace) && !layout.showNavInline;
  const synapsePanels = resolveSynapseRightPanels(
    layout,
    activeLens === "synapse" && activeThreadId !== null,
  );
  const showInlineSynapseStage = synapsePanels.inlineStage;
  // The store hides drawers when the nav overlay opens; a resize into half-tile with both
  // still set shows only the nav overlay rather than stacking two modals.
  const showFleetOverlay = synapsePanels.overlayFleet && !layout.showNavOverlay;
  const showInspectorOverlay = synapsePanels.overlayInspector && !layout.showNavOverlay;
  const hasRightPanelOverlay = showFleetOverlay || showInspectorOverlay;
  const isModalOverlayOpen = hasBlockingModalOpen || lightbox !== null;
  const isWorkspaceInert =
    workspace.replacement !== null ||
    isModalOverlayOpen ||
    layout.showNavOverlay ||
    hasRightPanelOverlay;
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

  const toggleFocus = useCallback(() => {
    const state = useCockpitStore.getState();
    if (state.activeLens !== "synapse") {
      state.setActiveLens("synapse");
      if (state.workspace.focus) return;
    }
    state.toggleFocus();
  }, []);
  const triggerShortcut = useCallback(
    (shortcut: ForwardedShortcutEvent) => {
      const currentState = useCockpitStore.getState();
      if (lightbox !== null) {
        return false;
      }
      if (currentState.workspace.replacement || currentState.saveRosterTarget !== null)
        return false;
      const modalOpen =
        currentState.settingsModalOpen ||
        currentState.addProjectModalOpen ||
        currentState.commandPaletteOpen ||
        currentState.attentionInboxOpen;

      const command = workspaceCommand(shortcut);
      if (!command) return false;
      if (command === "palette") {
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

      if (command === "settings") {
        if (
          currentState.addProjectModalOpen ||
          currentState.commandPaletteOpen ||
          currentState.attentionInboxOpen
        ) {
          return false;
        }
        if (currentState.settingsModalOpen) {
          // A habitual save chord must never start a discard flow. Escape and Ctrl+, still close.
          if (
            currentState.settingsDirty &&
            shortcut.ctrlKey &&
            matchesLetterShortcut(shortcut, "s", "KeyS")
          )
            return true;
          currentState.closeSettingsModal();
        } else {
          currentState.openSettingsModal();
        }
        return true;
      }

      if (modalOpen) {
        return false;
      }

      if (command === "threads") {
        toggleThreadLibrary(currentState);
        return true;
      }
      const lens = shortcutLens(command, shortcut, currentState.activeLens);
      if (lens) {
        currentState.setActiveLens(lens);
        return true;
      }
      if (command === "focus" && currentState.activeThreadId !== null) {
        toggleFocus();
        return true;
      }
      const viewportWidthNow = readViewportWidth();
      const isHalfTileNow = viewportWidthNow <= HALF_TILE_BREAKPOINT_PX;
      const currentThreadId = currentState.activeThreadId;
      const resolveCurrentAgents = () => {
        if (!currentThreadId) return [];
        const agents = selectThreadFleet(currentState, currentThreadId);
        const waveId = currentState.selectedWaveIdByThreadId[currentThreadId];
        const selected = waveId ? agents.filter((agent) => agent.waveId === waveId) : [];
        return selected.length ? selected : agents;
      };

      if (command === "model") {
        openModelPicker();
        return true;
      }

      if (command === "search") {
        pendingComposerFocusRef.current = null;
        if (!canPinLibrary(viewportWidthNow, currentState.workspace)) {
          const nextOpen = !currentState.navOverlayOpen;
          currentState.setNavOverlayOpen(nextOpen);
          if (nextOpen) focusPanelWhenMounted(navSearchRef, true);
        } else {
          if (currentState.activeLens !== "synapse") currentState.setActiveLens("synapse");
          if (currentState.uiPrefs.sidebarCollapsed || currentState.workspace.order.length > 1) {
            currentState.setSidebarCollapsed(false);
            if (currentState.navOverlayOpen) currentState.setNavOverlayOpen(false);
          }
          focusPanelWhenMounted(navSearchRef, true);
        }
        return true;
      }

      if (command === "composer") {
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
        // A shortcut forwarded by a board can change the selected pane before its ref has committed.
        composerForPane(composerTextareaRef.current, currentThreadId)?.focus();
        focusComposerAfterRender(currentThreadId);
        return true;
      }

      if (command === "fleet") {
        pendingComposerFocusRef.current = null;
        if (toggleFleetPanel(currentState)) focusPanelWhenMounted(fleetRailRef);
        return true;
      }

      if (command === "inspector") {
        pendingComposerFocusRef.current = null;
        if (currentState.inspectedChild.target !== null) {
          const revealFocusStage =
            currentState.workspace.focus && !currentState.workspace.focusStageOpen;
          if (revealFocusStage) currentState.revealFocusInspector();
          if (currentState.activeLens !== "synapse" || revealFocusStage) {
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

      if (command === "halfTile") {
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

      if (command === "pin") {
        if (currentThreadId && currentState.inspectedChild.target !== null) {
          const target = currentState.inspectedChild.target;
          currentState.togglePinForCompare(target.owningThreadId, target.key);
        }
        return true;
      }

      if (command === "plan") {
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

      const jumpToOldest = command === "oldest";
      if (jumpToOldest || command === "inbox") {
        void loadAttentionInbox()
          .then(({ jumpToOldestAttention, openAttentionInbox }) =>
            jumpToOldest ? jumpToOldestAttention() : openAttentionInbox(),
          )
          .catch((error: unknown) => reportCommandFailure("open Needs You", error));
        return true;
      }
      if (command === "back" && currentState.attentionReturnPoint) {
        currentState.returnToInterruptedWork();
        return true;
      }
      return false;
    },
    [focusComposerAfterRender, lightbox, openModelPicker, toggleFocus],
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
        if (currentState.runtimePopoverOpen) {
          currentState.setRuntimePopoverOpen(false);
          return true;
        }
        if (currentState.workspace.replacement) {
          currentState.dismissReplacement();
          return true;
        }
        if (fanOpenRef.current) {
          changeFanOpen(false);
          return true;
        }
        if (tier === "overlays") return false;
      }
      if (currentState.navOverlayOpen) {
        setAdding(false);
        currentState.setNavOverlayOpen(false);
        return true;
      }
      if (isEditableElement(target)) return false;
      if (currentState.compareOpen) {
        currentState.setCompareOpen(false);
        return true;
      }
      if (
        currentState.activeLens === "constellation" &&
        dismissConstellationInspectorRef.current?.() === true
      ) {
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
      const currentThreadId = currentState.activeThreadId;
      if (
        currentThreadId !== null &&
        currentState.runControlBarExpandedByThreadId[currentThreadId] &&
        selectVisibleStickyTodoPlan(
          currentState.activeThread.projection,
          currentState.dismissedCompletedPlanKeyByThreadId[currentThreadId] ?? null,
        )
      ) {
        const { panels } = resolveCurrentSynapsePanels(currentState, readViewportWidth());
        if (!panels.overlayFleet && !panels.overlayInspector) {
          currentState.setRunControlBarExpanded(currentThreadId, false);
          return true;
        }
      }
      if (
        isCouncilInspection(currentState) &&
        resolveCurrentSynapsePanels(currentState, readViewportWidth()).layout.showInspector
      ) {
        currentState.returnToInterruptedWork();
        return true;
      }
      if (currentState.workspace.focus) {
        if (!dismissFocusPanel(currentState)) currentState.toggleFocus();
        return true;
      }
      if (currentState.inspectedChild.target !== null) {
        currentState.inspectSubagent(null);
        return true;
      }
      if (
        currentThreadId !== null &&
        resolveCurrentSynapsePanels(currentState, readViewportWidth()).panels.overlayFleet
      ) {
        currentState.setFleetRailOpen(currentThreadId, false);
        return true;
      }
      return false;
    },
    [changeFanOpen, setLightbox],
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
      if (hudSelectOwnsEscape(event.target) || !arbitrateEscape("overlays", event.target)) return;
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
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.repeat)
        return;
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

  const handleOpenImage = useCallback(
    (images: ReadonlyArray<LightboxImage>, index: number) => {
      setLightbox({ images, index });
    },
    [setLightbox],
  );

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
      focusComposerAfterRender(null);
    },
    [focusComposerAfterRender, selectThread, setDraftProjectId, setDraftSelectionNonce],
  );

  const handleInsertCompareDigest = useCallback(
    (digestMarkdown: string) => {
      if (!activeThreadId || useCockpitStore.getState().activeThreadId !== activeThreadId) return;
      updateThreadDraft(activeThreadId, (current) => {
        const existing = current.text;
        const nextText = existing.length > 0 ? `${existing}\n\n${digestMarkdown}` : digestMarkdown;
        return { ...current, text: nextText };
      });
      setCompareOpen(false);
      focusComposerAfterRender(activeThreadId);
    },
    [activeThreadId, focusComposerAfterRender, setCompareOpen, updateThreadDraft],
  );

  const { boardRouting } = useThreadDispatch(activeThreadId, focusComposerAfterRender);
  const handleOpenNav = useCallback(() => {
    const state = useCockpitStore.getState();
    setAdding(false);
    if (canPinLibrary(readViewportWidth(), state.workspace)) state.setSidebarCollapsed(false);
    else state.setNavOverlayOpen(true);
  }, []);
  const handleToggleNavFromDock = useCallback(() => {
    setAdding(false);
    toggleThreadLibrary(useCockpitStore.getState());
  }, []);
  const handleCloseNav = useCallback(() => {
    setAdding(false);
    setNavOverlayOpen(false);
  }, [setNavOverlayOpen]);
  const pickPane = useCallback(
    (id: string | null) => {
      const state = useCockpitStore.getState();
      if (!state.workspace.order.includes(id)) state.openThreadBeside(id);
      const { order, count } = useCockpitStore.getState().workspace;
      if (order.length >= count) handleCloseNav();
      else focusPanelWhenMounted(navSearchRef, true);
    },
    [handleCloseNav],
  );
  const showPanes = useCallback((count: 2 | 3) => {
    const state = useCockpitStore.getState();
    state.setActiveLens("synapse");
    state.setPaneCount(count);
    if (state.workspace.order.length < count) {
      setAdding(true);
      state.setNavOverlayOpen(true);
      focusPanelWhenMounted(navSearchRef, true);
    }
  }, []);
  const cyclePane = useCallback(
    (direction: 1 | -1) => {
      const state = useCockpitStore.getState();
      const items = state.workspace.order;
      const id =
        items[(items.indexOf(state.activeThreadId) + direction + items.length) % items.length] ??
        null;
      state.selectThread(id);
      focusComposerAfterRender(id);
    },
    [focusComposerAfterRender],
  );
  const workspaceActions = useMemo(
    () => ({ toggleFocus, focusMode: focusing, setPaneCount: showPanes, cyclePane, openBeside }),
    [toggleFocus, focusing, showPanes, cyclePane, openBeside],
  );
  const quoteInto = useCallback(
    (id: string) => {
      const state = useCockpitStore.getState();
      if (!state.workspace.order.includes(id)) return;
      state.selectThread(id);
      focusComposerAfterRender(id);
    },
    [focusComposerAfterRender],
  );
  const handleOpenStage = useCallback(() => {
    const state = useCockpitStore.getState();
    if (state.activeThreadId === null) return;
    state.setFleetRailOpen(state.activeThreadId, true);
    focusPanelWhenMounted(fleetRailRef);
  }, []);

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
        aria-label={t("Dismiss error banner")}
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
  // Synapse fuses the stream header into the shell topbar whenever the live stream column renders.
  const streamColumnReady =
    !isFullLensActive &&
    layout.showStream &&
    activeThreadId !== null &&
    thread !== null &&
    !unavailable &&
    !reconnectingThread;
  const streamFused = activeLens === "synapse" && streamColumnReady && (!split || focusing);
  const showCompactMonitor = resolveCompactMonitorVisible(
    viewportWidth,
    streamFused,
    synapsePanels,
  );

  const stage =
    activeThreadId && (showInlineSynapseStage || (showFleetOverlay && split)) ? (
      <PanelErrorBoundary
        panelName={t("Live Execution Stage")}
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
            pinned={workspace.stagePinned === true}
            onTogglePin={
              split && splitStageWidth(viewportWidth, workspace, layout.showNavInline) > 0
                ? () => {
                    useCockpitStore.setState((s) => ({
                      workspace: {
                        ...s.workspace,
                        stagePinned: !s.workspace.stagePinned,
                        fleetDrawer: true,
                      },
                    }));
                  }
                : undefined
            }
            onLocateWave={(threadId, waveId) => {
              setLocateWave({ threadId, waveId });
              setActiveLens("constellation");
            }}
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
    ) : null;
  return (
    <BoardFeedbackRoutingContext.Provider value={boardRouting}>
      <div
        data-synaptic-lens={activeLens}
        data-chat-focus={focusing || undefined}
        data-posture={shellPosture}
        inert={isWorkspaceInert}
        aria-hidden={isWorkspaceInert || undefined}
        onContextMenu={handleWorkspaceContextMenu}
        className="relative flex h-full w-full flex-col overflow-hidden bg-[var(--surface-canvas)] text-[var(--ink-primary)]"
      >
        <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          <SynapticTopbar
            fusedStream={streamFused}
            streamSlotRef={setTopbarStreamSlot}
            compact={viewportWidth < TOPBAR_COMPACT_BREAKPOINT_PX}
          />

          <VisitedLens visible={activeLens === "constellation"}>
            <div
              data-spatial-preset="constellation"
              data-half-tile={layout.isHalfTile ? "true" : "false"}
              className="flex min-h-0 flex-1 flex-col overflow-hidden bg-[var(--surface-canvas)]"
            >
              {activeLens === "constellation" ? topBanners : null}
              <PanelErrorBoundary panelName={t("Constellation")} placement="main">
                <Suspense
                  fallback={
                    <div className="flex flex-1 items-center justify-center text-xs text-[var(--ink-muted)]">
                      {t("Loading Constellation...")}
                    </div>
                  }
                >
                  <ConstellationView
                    onStartDraft={handleStartDraft}
                    onOpenBeside={openBeside}
                    onOpenProvider={openProvider}
                    locateWave={locateWave}
                    dismissInspectorRef={dismissConstellationInspectorRef}
                  />
                </Suspense>
              </PanelErrorBoundary>
            </div>
          </VisitedLens>
          <VisitedLens visible={activeLens === "grid"}>
            <div
              data-spatial-preset="grid"
              data-half-tile={layout.isHalfTile ? "true" : "false"}
              className="flex min-h-0 flex-1 flex-col overflow-hidden bg-[var(--surface-canvas)]"
            >
              {activeLens === "grid" ? topBanners : null}
              <PanelErrorBoundary panelName={t("Neural Grid")} placement="main">
                <Suspense
                  fallback={
                    <div className="flex flex-1 items-center justify-center text-xs text-[var(--ink-muted)]">
                      {t("Loading Neural Grid...")}
                    </div>
                  }
                >
                  <NeuralGridView
                    onStartDraft={handleStartDraft}
                    initialProviderId={gridProvider?.id ?? null}
                    providerRequest={gridProvider}
                    onOpenBeside={openBeside}
                    onOpenSettingsTab={(tab) => openSettingsModal(tab)}
                  />
                </Suspense>
              </PanelErrorBoundary>
            </div>
          </VisitedLens>
          {activeLens === "grid" || activeLens === "constellation" ? null : isFullLensActive ? (
            <div
              data-spatial-preset={activeLens}
              data-half-tile={layout.isHalfTile ? "true" : "false"}
              inert={isWorkspaceInert}
              aria-hidden={isWorkspaceInert || undefined}
              className="flex min-h-0 flex-1 flex-col overflow-hidden bg-[var(--surface-canvas)]"
            >
              {topBanners}

              {activeLens === "triage" ? (
                <PanelErrorBoundary panelName={t("Attention Triage")} placement="main">
                  <Suspense
                    fallback={
                      <div className="flex flex-1 items-center justify-center text-xs text-[var(--ink-muted)]">
                        {t("Loading Attention Triage...")}
                      </div>
                    }
                  >
                    <AttentionTriageView onOpenThread={(targetId) => selectThread(targetId)} />
                  </Suspense>
                </PanelErrorBoundary>
              ) : (
                <PanelErrorBoundary panelName={t("Council")} placement="main">
                  <Suspense fallback={null}>
                    <CouncilLensPicker
                      onOpenThread={handleOpenCouncilCandidate}
                      onOpenLens={setActiveLens}
                    />
                  </Suspense>
                </PanelErrorBoundary>
              )}
            </div>
          ) : null}
          <VisitedLens visible={!isFullLensActive}>
            <div
              data-spatial-preset={layout.preset}
              data-half-tile={layout.isHalfTile ? "true" : "false"}
              inert={isWorkspaceInert}
              aria-hidden={isWorkspaceInert || undefined}
              style={{ gridTemplateColumns: layout.gridTemplateColumns }}
              className="relative grid min-h-0 flex-1 overflow-hidden bg-[var(--surface-canvas)]"
            >
              {layout.showNavInline ? (
                <PanelErrorBoundary panelName={t("Navigation")} placement="left-rail">
                  <Suspense fallback={NAV_RAIL_FALLBACK}>
                    <NavRail
                      onOpenBeside={openBeside}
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
                    panelName={t("Council Compare")}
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

              <VisitedLens visible={layout.showStream} suspended={isWorkspaceInert}>
                <main className="flex h-full min-h-0 min-w-0 flex-col bg-[var(--surface-canvas)]">
                  {!isFullLensActive && layout.showStream ? topBanners : null}
                  <div
                    className="grid min-h-0 min-w-0 flex-1"
                    data-thread-panes={visible.length}
                    style={{
                      gridTemplateColumns: `repeat(${visible.length}, minmax(0,1fr))`,
                      gridTemplateRows: "minmax(0,1fr)",
                      ...(visible.length > 1 ? { padding: PANE_GAP_PX, gap: PANE_GAP_PX } : {}),
                    }}
                  >
                    {workspace.order.map((id, index) => {
                      const active = activeThreadId === id;
                      const activate = (event?: { target: EventTarget | null }) => {
                        if (
                          event?.target instanceof Element &&
                          event.target.closest("[data-pane-close]")
                        )
                          return;
                        const state = useCockpitStore.getState();
                        if (state.activeThreadId !== id && state.workspace.order.includes(id))
                          state.selectThread(id);
                      };
                      return (
                        <Activity
                          key={id === null ? "draft" : "thread:" + id}
                          mode={visible.includes(id) ? "visible" : "hidden"}
                        >
                          <section
                            data-chat-pane={id ?? "draft"}
                            data-pane-number={index + 1}
                            data-pane-active={active}
                            data-split={(split && !focusing) || undefined}
                            aria-label={t("Conversation {count}", { count: index + 1 })}
                            onFocusCapture={activate}
                            onPointerDownCapture={activate}
                            onClickCapture={activate}
                            className="relative flex min-h-0 min-w-0 flex-col"
                          >
                            {id === null ? (
                              <PanelErrorBoundary panelName={t("New Thread")} inline={true}>
                                <Suspense
                                  fallback={<div className="flex-1 bg-[var(--surface-canvas)]" />}
                                >
                                  <NewThreadDraft
                                    preferredProjectId={draftProjectId}
                                    preferredProjectNonce={draftSelectionNonce}
                                    composerTextareaRef={
                                      active ? composerTextareaRef : backgroundDraftRef
                                    }
                                    showNavToggle={!layout.showNavInline}
                                    isSidebarCollapsed={isDesktopSidebarCollapsed}
                                    onOpenNav={handleOpenNav}
                                    modelPickerOpenNonce={active ? modelPickerOpenNonce : 0}
                                  />
                                </Suspense>
                              </PanelErrorBoundary>
                            ) : active &&
                              !split &&
                              (!thread || unavailable || reconnectingThread) ? (
                              <>
                                {!layout.showNavInline ? (
                                  <header className="flex h-[var(--topbar-height)] shrink-0 items-center px-3.5">
                                    <button
                                      type="button"
                                      onClick={handleOpenNav}
                                      aria-label={t("Open navigation")}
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
                                      <div
                                        role={unavailable ? "alert" : "status"}
                                        className="space-y-1"
                                      >
                                        <h1 className="text-sm font-semibold">
                                          {t(
                                            unavailable ? "Thread unavailable" : "Reconnecting...",
                                          )}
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
                                          {t("Retry")}
                                        </button>
                                        {unavailable ? (
                                          <button
                                            type="button"
                                            onClick={() => selectThread(null)}
                                            className="cursor-pointer rounded-[var(--radius-control)] px-2.5 py-1 text-xs text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
                                          >
                                            {t("New thread")}
                                          </button>
                                        ) : null}
                                      </div>
                                    </section>
                                  ) : (
                                    <p role="status" className="text-xs text-[var(--ink-muted)]">
                                      {t("Loading thread...")}
                                    </p>
                                  )}
                                </div>
                              </>
                            ) : (
                              <PanelErrorBoundary
                                panelName={t("Stream")}
                                placement="main"
                                resetKey={id}
                              >
                                <Suspense fallback={<div className="flex-1" />}>
                                  <ChatPane
                                    threadId={id}
                                    active={active}
                                    errorBanner={null}
                                    pendingComposerFocusRef={pendingComposerFocusRef}
                                    header={{
                                      isHalfTile: layout.isHalfTile,
                                      inspectorVisible: active && layout.showInspector,
                                      synapseStageInline: active && showInlineSynapseStage,
                                      showNavToggle: !layout.showNavInline && !split,
                                      isSidebarCollapsed: isDesktopSidebarCollapsed,
                                      onOpenNav: handleOpenNav,
                                      topbarSlot:
                                        active && streamFused ? topbarStreamSlot : undefined,
                                    }}
                                    fleetVisible={
                                      active && (showInlineSynapseStage || layout.showFleet)
                                    }
                                    onOpenCompactStage={
                                      active && !focusing && showCompactMonitor
                                        ? handleOpenStage
                                        : undefined
                                    }
                                    rightColumnVisible={active && layout.showRightColumn}
                                    onOpenImage={handleOpenImage}
                                    onForwardedShortcut={(event) => {
                                      activate();
                                      if (useCockpitStore.getState().activeThreadId === id)
                                        handleForwardedShortcut(event);
                                    }}
                                    focusComposer={focusComposerAfterRender}
                                    activeRef={composerTextareaRef}
                                    onQuoteTarget={quoteInto}
                                    modelPickerOpenNonce={modelPickerOpenNonce}
                                  />
                                </Suspense>
                              </PanelErrorBoundary>
                            )}
                          </section>
                        </Activity>
                      );
                    })}
                  </div>
                </main>
              </VisitedLens>

              {showInlineSynapseStage ? stage : null}
            </div>
          </VisitedLens>
        </div>
        <SynapticDock
          onStartDraft={() => handleStartDraft()}
          onToggleNav={handleToggleNavFromDock}
          navOpen={activeLens === "synapse" && (layout.showNavInline || layout.showNavOverlay)}
          posture={shellPosture}
          fanOpen={fanOpen}
          onFanOpenChange={changeFanOpen}
          onToggleFocus={activeThreadId ? toggleFocus : undefined}
          focusMode={focusing}
        >
          {activeLens === "synapse" && !focusing ? (
            <PaneSwitcher
              workspace={workspace}
              activeId={activeThreadId}
              visible={visible}
              onCount={showPanes}
              onFocus={toggleFocus}
            />
          ) : null}
        </SynapticDock>
      </div>
      {workspace.replacement ? <ReplacePaneDialog workspace={workspace} /> : null}

      {layout.showNavOverlay ? (
        <div
          inert={isModalOverlayOpen}
          aria-hidden={isModalOverlayOpen || undefined}
          onContextMenu={handleWorkspaceContextMenu}
        >
          <PanelErrorBoundary
            panelName={t("Navigation")}
            placement="left-rail"
            overlay={true}
            onDismiss={() => setNavOverlayOpen(false)}
          >
            <Suspense fallback={null}>
              <NavRail
                onOpenBeside={adding ? pickPane : openBeside}
                choosingPane={adding}
                searchInputRef={navSearchRef}
                onStartDraft={
                  adding
                    ? (projectId) => {
                        if (!workspace.order.includes(null)) {
                          setDraftProjectId(projectId ?? null);
                          setDraftSelectionNonce((n) => n + 1);
                        }
                        pickPane(null);
                      }
                    : handleStartDraft
                }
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
            aria-label={t("Fleet rail")}
            style={split ? { width: "min(94vw, 600px)" } : undefined}
            tabIndex={-1}
            className="flex h-full w-[min(92vw,380px)] flex-col border-l border-[var(--hairline-strong)] bg-[var(--surface-rail)] shadow-[var(--shadow-dialog)] focus:outline-none"
          >
            {stage ?? (
              <PanelErrorBoundary
                panelName={t("Fleet Rail")}
                placement="rail"
                onDismiss={() => useCockpitStore.getState().setFleetRailOpen(activeThreadId, false)}
              >
                <Suspense fallback={null}>
                  <FleetRail threadId={activeThreadId} railRef={fleetRailRef} />
                </Suspense>
              </PanelErrorBoundary>
            )}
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
              if (isCouncilInspection(state)) return state.returnToInterruptedWork();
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
            aria-label={t("Live child inspector")}
            tabIndex={-1}
            className="flex h-full w-[min(92vw,380px)] flex-col border-l border-[var(--hairline-strong)] bg-[var(--surface-rail)] shadow-[var(--shadow-dialog)] focus:outline-none"
          >
            <PanelErrorBoundary
              panelName={t("Live Child Inspector")}
              placement="rail"
              onDismiss={() => useCockpitStore.getState().inspectSubagent(null)}
            >
              <Suspense fallback={null}>
                <LiveChildInspector
                  inspectorRef={inspectorRef}
                  showNavToggle={false}
                  onOpenNav={handleOpenNav}
                  backLabel={
                    councilInspection
                      ? t("Council")
                      : (
                            focusing
                              ? workspace.focusFleetOpen
                              : split
                                ? workspace.fleetDrawer
                                : fleetVisible
                          )
                        ? t("Fleet")
                        : t("Chat")
                  }
                  onBack={() => {
                    const state = useCockpitStore.getState();
                    if (isCouncilInspection(state)) return state.returnToInterruptedWork();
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
        <PanelErrorBoundary
          panelName={t("Add Project")}
          overlay={true}
          onDismiss={closeAddProjectModal}
        >
          <Suspense fallback={null}>
            <AddProjectModal
              open={addProjectModalOpen}
              onClose={closeAddProjectModal}
              onProjectCreated={(projectId) => {
                setSelectedProjectFilterId(projectId);
                setDraftProjectId(projectId);
                setDraftSelectionNonce((n) => n + 1);
                selectThread(null);
                focusComposerAfterRender(null);
              }}
            />
          </Suspense>
        </PanelErrorBoundary>
      ) : null}

      {settingsModalOpen ? (
        <PanelErrorBoundary panelName={t("Settings")} overlay={true} onDismiss={closeSettingsModal}>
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

      {savingRoster ? (
        <PanelErrorBoundary
          panelName={t("Save as roster")}
          overlay
          onDismiss={() => useCockpitStore.getState().openSaveRosterDialog(null)}
        >
          <Suspense fallback={null}>
            <SaveRosterDialog />
          </Suspense>
        </PanelErrorBoundary>
      ) : null}

      {attentionInboxOpen ? (
        <PanelErrorBoundary
          panelName={t("Attention Inbox")}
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
          panelName={t("Command Palette")}
          overlay={true}
          onDismiss={() => useCockpitStore.getState().setCommandPaletteOpen(false)}
        >
          <Suspense fallback={null}>
            <CommandPalette
              workspaceActions={workspaceActions}
              onStartDraft={handleStartDraft}
              onOpenModelPicker={openModelPicker}
            />
          </Suspense>
        </PanelErrorBoundary>
      ) : null}

      {lightbox ? (
        <PanelErrorBoundary
          panelName={t("Image Lightbox")}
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
          panelName={t("Menu")}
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
