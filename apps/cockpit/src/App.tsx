import {
  cancelActiveVoiceCapture,
  handleVoiceHotkeyKeyDown,
  handleVoiceHotkeyKeyUp,
  handleVoiceWindowBlur,
  isVoiceShortcutRecorderActive,
} from "./state/voiceBridge.ts";
import { isCouncilInspection } from "./state/store/attentionSlice.ts";
import { useInterruptedFocus } from "./state/useInterruptedFocus.ts";
import { ReadingSuspended } from "./components/ReadingVisibility.ts";
import { workspaceCommand, shortcutLens } from "./state/workspaceShortcuts.ts";
import { hudSelectOwnsEscape } from "./components/hudSelectEscape.ts";
import { useT } from "./i18n/index.ts";
import { dismissTopEscapeLayer } from "./state/escapeLayers.ts";
import {
  dismissFocusPanel,
  resolveCurrentSynapsePanels,
  toggleThreadLibrary,
  toggleFleetPanel,
} from "./state/workspaceCommands.ts";
import { soloWorkspace } from "./state/chatWorkspace.ts";
import { PaneSwitcher, ReplacePaneDialog } from "./components/PaneSwitcher.tsx";
import { BoardFeedbackRoutingContext } from "./state/boardFeedbackContext.ts";
import { useThreadDispatch } from "./state/useThreadDispatch.ts";
import { AlertTriangle, PanelLeft, PanelLeftOpen, X } from "lucide-react";
import {
  Activity,
  Fragment,
  useMemo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentProps,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
  type ReactNode,
} from "react";

import { AppStatusBanner } from "./components/AppStatusBanner.tsx";
import { SynapticDock } from "./components/synaptic/SynapticDock.tsx";
import { SynapticTopbar } from "./components/synaptic/SynapticTopbar.tsx";
import {
  PanelErrorBoundary,
  PanelErrorReloadContext,
  mountLazy,
} from "./components/PanelErrorBoundary.tsx";
import { jumpToOldestAttention } from "./state/attentionInbox.ts";
import {
  hasBlockingModal,
  isEditableElement,
  isImeKeyEvent,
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
import { triggerHudImpulse } from "./state/hudImpulse.ts";
import { handleModalFocusTrap, useRestoreFocus } from "./state/modalFocusTrap.ts";
import { deriveShellPosture } from "./state/neuralTape.ts";
import { indexChildNeedsYouCounts } from "./state/shellReducer.ts";
import { resolveCouncilSeatKeys } from "./state/store/uiSlice.ts";
import { hasPendingOperatorActions, selectVisibleStickyTodoPlan } from "./state/threadSync.ts";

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

function LensLoading({ lens }: { lens: "constellation" | "grid" | "triage" }) {
  const t = useT("shell");
  return (
    <div className="flex flex-1 items-center justify-center text-xs text-[var(--ink-muted)]">
      {lens === "constellation"
        ? t("Loading Constellation...")
        : lens === "grid"
          ? t("Loading Neural Grid...")
          : t("Loading Attention Triage...")}
    </div>
  );
}

const ChatPane = mountLazy(
  () => import("./components/ChatPane.tsx").then((mod) => ({ default: mod.ChatPane })),
  <div className="flex-1" />,
);

const AddProjectModal = mountLazy(() =>
  import("./components/AddProjectModal.tsx").then((mod) => ({ default: mod.AddProjectModal })),
);
const CommandPalette = mountLazy(() =>
  import("./components/CommandPalette.tsx").then((mod) => ({ default: mod.CommandPalette })),
);
const ContextMenu = mountLazy(() =>
  import("./components/ContextMenu.tsx").then((mod) => ({ default: mod.ContextMenu })),
);
const CouncilCompare = mountLazy(() =>
  import("./components/CouncilCompare.tsx").then((mod) => ({ default: mod.CouncilCompare })),
);
const FleetRail = mountLazy(() =>
  import("./components/FleetRail.tsx").then((mod) => ({ default: mod.FleetRail })),
);
const ImageLightbox = mountLazy(() =>
  import("./components/ImageLightbox.tsx").then((mod) => ({ default: mod.ImageLightbox })),
);
const LiveChildInspector = mountLazy(() =>
  import("./components/LiveChildInspector.tsx").then((mod) => ({
    default: mod.LiveChildInspector,
  })),
);
const NewThreadDraft = mountLazy(
  () => import("./components/NewThreadDraft.tsx").then((mod) => ({ default: mod.NewThreadDraft })),
  <div className="flex-1 bg-[var(--surface-canvas)]" />,
);
const NavRail = mountLazy(
  () => import("./components/NavRail.tsx").then((mod) => ({ default: mod.NavRail })),
  (props) => (props.isOverlay ? null : NAV_RAIL_FALLBACK),
);
const GitHobotnicaDraftBanner = mountLazy(() =>
  import("./components/GitHobotnicaDraftUI.tsx").then((mod) => ({
    default: mod.GitHobotnicaDraftBanner,
  })),
);
const SaveRosterDialog = mountLazy(() =>
  import("./components/SaveRosterDialog.tsx").then((mod) => ({ default: mod.SaveRosterDialog })),
);
const SettingsModal = mountLazy(() =>
  import("./components/SettingsModal.tsx").then((mod) => ({ default: mod.SettingsModal })),
);
const ConstellationView = mountLazy(
  () =>
    import("./components/synaptic/ConstellationView.tsx").then((mod) => ({
      default: mod.ConstellationView,
    })),
  <LensLoading lens="constellation" />,
);
const SynapseExecutionStage = mountLazy(
  () =>
    import("./components/synaptic/SynapseExecutionStage.tsx").then((mod) => ({
      default: mod.SynapseExecutionStage,
    })),
  FLEET_RAIL_FALLBACK,
);
const AttentionTriageView = mountLazy(
  () =>
    import("./components/synaptic/AttentionTriageView.tsx").then((mod) => ({
      default: mod.AttentionTriageView,
    })),
  <LensLoading lens="triage" />,
);
const NeuralGridView = mountLazy(
  () =>
    import("./components/synaptic/NeuralGridView.tsx").then((mod) => ({
      default: mod.NeuralGridView,
    })),
  <LensLoading lens="grid" />,
);
const CouncilLensPicker = mountLazy(() =>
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
  DEFAULT_SPLIT_RATIOS,
  HALF_TILE_BREAKPOINT_PX,
  PANE_GAP_PX,
  adjustSplitRatios,
  canPinLibrary,
  visiblePanes,
  TOPBAR_COMPACT_BREAKPOINT_PX,
  readPersistedSplitRatios,
  readViewportWidth,
  resolveCompactMonitorVisible,
  resolveEffectiveFleetOpen,
  resolveSpatialGridPreset,
  splitGridTemplateColumns,
  splitStageWidth,
  resolveSynapseRightPanels,
  writePersistedSplitRatios,
  type SplitRatiosMap,
} from "./state/workspaceLayout.ts";

interface LightboxState {
  readonly openId: number;
  readonly images: ReadonlyArray<LightboxImage>;
  readonly index: number;
}

const PANEL_FOCUS_MAX_FRAMES = 30;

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

function activatePane(id: string | null) {
  const state = useCockpitStore.getState();
  if (state.activeThreadId === id || !state.workspace.order.includes(id)) return false;
  state.selectThread(id);
  return true;
}

function WorkspaceChatPane({
  threadId,
  onForwardedShortcut,
  ...props
}: ComponentProps<typeof ChatPane>) {
  const forward = useCallback(
    (event: ForwardedShortcutEvent) => {
      activatePane(threadId);
      if (useCockpitStore.getState().activeThreadId === threadId) onForwardedShortcut?.(event);
    },
    [threadId, onForwardedShortcut],
  );
  return <ChatPane {...props} threadId={threadId} onForwardedShortcut={forward} />;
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
  const disarmPaletteRef = useRef<(() => void) | null>(null);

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
  const [paneFindThreadId, setPaneFindThreadId] = useState<string | null>(null);
  const [paneFindFocusNonce, setPaneFindFocusNonce] = useState(0);
  const paneFindThreadIdRef = useRef<string | null>(null);
  const changePaneFindThreadId = useCallback((nextId: string | null) => {
    paneFindThreadIdRef.current = nextId;
    setPaneFindThreadId(nextId);
  }, []);
  const [splitRatios, setSplitRatios] = useState<SplitRatiosMap>(readPersistedSplitRatios);
  const splitRatiosRef = useRef(splitRatios);
  const [draggingSplitterIndex, setDraggingSplitterIndex] = useState<number | null>(null);
  const splitGridRef = useRef<HTMLDivElement | null>(null);
  const [expandedErrorText, setExpandedErrorText] = useState<string | null>(null);
  const lightboxOpenId = useRef(0);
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

  // Every deferred focus shares one slot, so a newer request always retires the older one.
  const cancelScheduledFocusRef = useRef<(() => void) | null>(null);
  const cancelPendingFocus = useCallback(() => {
    pendingComposerFocusRef.current = null;
    cancelScheduledFocusRef.current?.();
    cancelScheduledFocusRef.current = null;
  }, []);
  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- releases the scheduled focus frame or timer when the workspace unmounts
  useEffect(() => cancelPendingFocus, [cancelPendingFocus]);

  const focusOnNextFrame = useCallback((focus: () => void) => {
    const frame = globalThis.requestAnimationFrame?.(() => {
      cancelScheduledFocusRef.current = null;
      focus();
    });
    if (frame === undefined) return;
    cancelScheduledFocusRef.current = () => globalThis.cancelAnimationFrame?.(frame);
  }, []);

  // Lazy rails may still be fetching their chunk when search, Fleet or Inspect opens them, so retry for a few frames.
  const focusPanelWhenMounted = useCallback(
    (ref: RefObject<HTMLElement | null>, select = false) => {
      cancelPendingFocus();
      const attempt = (framesLeft: number) => {
        const panel = ref.current;
        if (panel?.isConnected) {
          panel.focus();
          if (select && panel instanceof HTMLInputElement) panel.select();
        } else if (framesLeft > 0) {
          focusOnNextFrame(() => attempt(framesLeft - 1));
        }
      };
      attempt(PANEL_FOCUS_MAX_FRAMES);
    },
    [cancelPendingFocus, focusOnNextFrame],
  );

  const focusComposerAfterRender = useCallback(
    (threadId: string | null) => {
      cancelPendingFocus();
      pendingComposerFocusRef.current = threadId;
      const timer = setTimeout(() => {
        cancelScheduledFocusRef.current = null;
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
      cancelScheduledFocusRef.current = () => clearTimeout(timer);
    },
    [cancelPendingFocus],
  );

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
    void ChatPane.preload();
  }, [activeThreadId]);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- prefetches the lazy nav rail so Ctrl+F can focus its search while the sidebar starts collapsed
  useEffect(() => {
    void NavRail.preload();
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
  const hasBlockingModalOpen = hasBlockingModal({
    settingsModalOpen,
    addProjectModalOpen,
    commandPaletteOpen,
    saveRosterTarget: savingRoster ? true : null,
  });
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
  const lightboxOpenRef = useRef(false);
  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- mirrors lightbox visibility for the mount-once window key listeners
  useLayoutEffect(() => {
    lightboxOpenRef.current = lightbox !== null;
  }, [lightbox]);

  const triggerShortcut = useCallback(
    (shortcut: ForwardedShortcutEvent) => {
      const currentState = useCockpitStore.getState();
      if (lightboxOpenRef.current) {
        return false;
      }
      if (currentState.workspace.replacement || currentState.saveRosterTarget !== null)
        return false;

      const command = workspaceCommand(shortcut);
      if (!command) return false;
      if (command === "palette") {
        if (currentState.settingsModalOpen || currentState.addProjectModalOpen) {
          return false;
        }
        currentState.setCommandPaletteOpen(!currentState.commandPaletteOpen);
        return true;
      }

      if (command === "settings") {
        if (currentState.addProjectModalOpen || currentState.commandPaletteOpen) {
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

      if (hasBlockingModal(currentState)) {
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

      const openLibrarySearch = () => {
        cancelPendingFocus();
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
      };

      if (command === "search") {
        // Alt+1 opens the Threads library search directly; Ctrl+F opens active-pane Find first,
        // and a second Ctrl+F escalates to the Threads library search.
        const canOpenPaneFind =
          !shortcut.altKey &&
          currentState.activeLens === "synapse" &&
          !currentState.compareOpen &&
          currentThreadId !== null;
        if (canOpenPaneFind && paneFindThreadIdRef.current !== currentThreadId) {
          changePaneFindThreadId(currentThreadId);
          setPaneFindFocusNonce((prev) => prev + 1);
          return true;
        }
        if (paneFindThreadIdRef.current !== null) {
          changePaneFindThreadId(null);
        }
        openLibrarySearch();
        return true;
      }

      if (command === "nextPane" || command === "prevPane") {
        if (currentState.activeLens !== "synapse" || currentState.workspace.order.length < 2) {
          return false;
        }
        const items = currentState.workspace.order;
        const delta = command === "nextPane" ? 1 : -1;
        const nextId =
          items[
            (items.indexOf(currentState.activeThreadId) + delta + items.length) % items.length
          ] ?? null;
        const activeEl = document.activeElement;
        const inTimeline =
          activeEl instanceof Element && activeEl.closest("[data-thread-timeline]") !== null;
        currentState.selectThread(nextId);
        if (inTimeline && nextId !== null) {
          cancelPendingFocus();
          focusOnNextFrame(() => {
            const pane = Array.from(
              document.querySelectorAll<HTMLElement>("[data-chat-pane]"),
            ).find((el) => el.getAttribute("data-chat-pane") === nextId);
            pane?.querySelector<HTMLElement>('[data-thread-timeline] [role="region"]')?.focus();
          });
        } else {
          focusComposerAfterRender(nextId);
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
        cancelPendingFocus();
        if (toggleFleetPanel(currentState)) focusPanelWhenMounted(fleetRailRef);
        return true;
      }

      if (command === "inspector") {
        cancelPendingFocus();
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

      if (command === "oldest") {
        jumpToOldestAttention(currentState);
        return true;
      }
      if (command === "inbox") {
        if (currentState.authStatus === "authenticated") {
          currentState.setActiveLens("triage");
        }
        return true;
      }
      if (command === "back" && currentState.attentionReturnPoint) {
        currentState.returnToInterruptedWork();
        return true;
      }
      return false;
    },
    [
      cancelPendingFocus,
      changePaneFindThreadId,
      focusComposerAfterRender,
      focusOnNextFrame,
      focusPanelWhenMounted,
      openModelPicker,
      toggleFocus,
    ],
  );

  // Single topmost-layer Escape order shared by window keydown and Escape forwarded from a focused render frame.
  const arbitrateEscape = useCallback(
    (tier: "overlays" | "panels" | "all", target: EventTarget | null): boolean => {
      const currentState = useCockpitStore.getState();
      if (isVoiceShortcutRecorderActive()) return false;
      if (tier !== "panels") {
        if (getContextMenuState() !== null) {
          closeContextMenu({ restoreFocus: true });
          return true;
        }
        if (lightboxOpenRef.current) {
          setLightbox(null);
          return true;
        }
        if (currentState.saveRosterTarget !== null) {
          // The mounted dialog is the newest layer and refuses mid-save; the store closes one still loading.
          if (!dismissTopEscapeLayer()) currentState.openSaveRosterDialog(null);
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
          if (disarmPaletteRef.current !== null) disarmPaletteRef.current();
          else currentState.setCommandPaletteOpen(false);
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
        if (dismissTopEscapeLayer()) return true;
        if (tier === "overlays") return false;
      }
      if (currentState.navOverlayOpen) {
        setAdding(false);
        currentState.setNavOverlayOpen(false);
        return true;
      }
      if (cancelActiveVoiceCapture()) return true;
      if (paneFindThreadIdRef.current !== null) {
        const closingId = paneFindThreadIdRef.current;
        changePaneFindThreadId(null);
        const pane = Array.from(document.querySelectorAll<HTMLElement>("[data-chat-pane]")).find(
          (el) => el.getAttribute("data-chat-pane") === closingId,
        );
        pane?.querySelector<HTMLElement>('[data-thread-timeline] [role="region"]')?.focus({
          preventScroll: true,
        });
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
        if (currentState.activeLens === "triage" && currentState.attentionReturnPoint !== null) {
          currentState.returnToInterruptedWork();
          return true;
        }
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
    [changeFanOpen, changePaneFindThreadId, setLightbox],
  );

  // Registered once at mount so this window capture listener runs before layer-local Escape
  // handlers and closes only the topmost overlay.
  useEffect(() => {
    const handleEscapeCapture = (event: KeyboardEvent) => {
      if (
        event.key !== "Escape" ||
        event.defaultPrevented ||
        isImeKeyEvent(event) ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey
      ) {
        return;
      }
      // Repeats must not reach the overlay's own key listener either.
      if (
        hudSelectOwnsEscape(event.target) ||
        (!event.repeat && !arbitrateEscape("overlays", event.target))
      )
        return;
      event.preventDefault();
      event.stopImmediatePropagation();
    };
    globalThis.window?.addEventListener("keydown", handleEscapeCapture, true);
    return () => {
      globalThis.window?.removeEventListener("keydown", handleEscapeCapture, true);
    };
  }, [arbitrateEscape]);

  useEffect(() => {
    const handleVoice = (event: KeyboardEvent) => {
      const { settings, activeThreadId } = useCockpitStore.getState();
      if (!handleVoiceHotkeyKeyDown(event, settings, activeThreadId)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (
        isVoiceShortcutRecorderActive() ||
        event.defaultPrevented ||
        isImeKeyEvent(event) ||
        event.repeat
      )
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
    globalThis.window?.addEventListener("keydown", handleVoice, true);
    globalThis.window?.addEventListener("keyup", handleVoiceHotkeyKeyUp, true);
    globalThis.window?.addEventListener("blur", handleVoiceWindowBlur);
    globalThis.window?.addEventListener("keydown", handleKeyDown);
    return () => {
      globalThis.window?.removeEventListener("keydown", handleVoice, true);
      globalThis.window?.removeEventListener("keyup", handleVoiceHotkeyKeyUp, true);
      globalThis.window?.removeEventListener("blur", handleVoiceWindowBlur);
      globalThis.window?.removeEventListener("keydown", handleKeyDown);
    };
  }, [arbitrateEscape, triggerShortcut]);

  const handleOpenImage = useCallback(
    (images: ReadonlyArray<LightboxImage>, index: number) => {
      setLightbox({ openId: ++lightboxOpenId.current, images, index });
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
    [focusPanelWhenMounted, handleCloseNav],
  );
  const showPanes = useCallback(
    (count: 2 | 3) => {
      const state = useCockpitStore.getState();
      state.setActiveLens("synapse");
      state.setPaneCount(count);
      if (state.workspace.order.length < count) {
        setAdding(true);
        state.setNavOverlayOpen(true);
        focusPanelWhenMounted(navSearchRef, true);
      }
    },
    [focusPanelWhenMounted],
  );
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
  const closePaneFind = useCallback(() => {
    const closingId = paneFindThreadIdRef.current;
    changePaneFindThreadId(null);
    if (closingId !== null) {
      const pane = Array.from(document.querySelectorAll<HTMLElement>("[data-chat-pane]")).find(
        (el) => el.getAttribute("data-chat-pane") === closingId,
      );
      pane?.querySelector<HTMLElement>('[data-thread-timeline] [role="region"]')?.focus({
        preventScroll: true,
      });
    }
  }, [changePaneFindThreadId]);

  const openAllThreadsSearch = useCallback(() => {
    changePaneFindThreadId(null);
    const state = useCockpitStore.getState();
    const width = readViewportWidth();
    cancelPendingFocus();
    if (!canPinLibrary(width, state.workspace)) {
      state.setNavOverlayOpen(true);
      focusPanelWhenMounted(navSearchRef, true);
    } else {
      if (state.activeLens !== "synapse") state.setActiveLens("synapse");
      if (state.uiPrefs.sidebarCollapsed || state.workspace.order.length > 1) {
        state.setSidebarCollapsed(false);
        if (state.navOverlayOpen) state.setNavOverlayOpen(false);
      }
      focusPanelWhenMounted(navSearchRef, true);
    }
  }, [cancelPendingFocus, changePaneFindThreadId, focusPanelWhenMounted]);

  const changeSplitRatios = useCallback((next: SplitRatiosMap) => {
    splitRatiosRef.current = next;
    setSplitRatios(next);
  }, []);

  const updateSplitTuple = useCallback(
    (count: 2 | 3, leftIndex: number, deltaPx: number) => {
      const gridWidth = splitGridRef.current?.clientWidth || readViewportWidth();
      const previous = splitRatiosRef.current;
      const nextTuple = adjustSplitRatios(previous[count], leftIndex, deltaPx, gridWidth);
      changeSplitRatios(
        count === 2
          ? { ...previous, 2: [nextTuple[0]!, nextTuple[1]!] as const }
          : { ...previous, 3: [nextTuple[0]!, nextTuple[1]!, nextTuple[2]!] as const },
      );
    },
    [changeSplitRatios],
  );

  const nudgeSplitTuple = useCallback(
    (count: 2 | 3, leftIndex: number, deltaPx: number) => {
      updateSplitTuple(count, leftIndex, deltaPx);
      writePersistedSplitRatios(splitRatiosRef.current);
    },
    [updateSplitTuple],
  );

  const resetSplitTuple = useCallback(
    (count: 2 | 3) => {
      const previous = splitRatiosRef.current;
      changeSplitRatios(
        count === 2
          ? { ...previous, 2: DEFAULT_SPLIT_RATIOS[2] }
          : { ...previous, 3: DEFAULT_SPLIT_RATIOS[3] },
      );
      writePersistedSplitRatios(splitRatiosRef.current);
    },
    [changeSplitRatios],
  );

  const endSplitDragRef = useRef<(() => void) | null>(null);
  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- ends a pane drag whose workspace unmounts before the pointer is released
  useEffect(() => () => endSplitDragRef.current?.(), []);

  const handleSplitterPointerDown = useCallback(
    (count: 2 | 3, leftIndex: number, event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.button !== 0 || endSplitDragRef.current !== null) return;
      event.preventDefault();
      const splitter = event.currentTarget;
      const { pointerId } = event;
      const ratiosAtStart = splitRatiosRef.current;
      let lastX = event.clientX;
      const handleMove = (moveEvent: PointerEvent) => {
        if (moveEvent.pointerId !== pointerId) return;
        const delta = moveEvent.clientX - lastX;
        if (delta === 0) return;
        lastX = moveEvent.clientX;
        updateSplitTuple(count, leftIndex, delta);
      };
      const endDrag = () => {
        endSplitDragRef.current = null;
        window.removeEventListener("pointermove", handleMove);
        window.removeEventListener("pointerup", handleRelease);
        window.removeEventListener("pointercancel", handleRelease);
        window.removeEventListener("lostpointercapture", handleRelease);
        window.removeEventListener("blur", endDrag);
        if (splitter.hasPointerCapture?.(pointerId)) splitter.releasePointerCapture(pointerId);
        setDraggingSplitterIndex(null);
        if (splitRatiosRef.current !== ratiosAtStart) {
          writePersistedSplitRatios(splitRatiosRef.current);
        }
      };
      const handleRelease = (releaseEvent: PointerEvent) => {
        if (releaseEvent.pointerId === pointerId) endDrag();
      };
      endSplitDragRef.current = endDrag;
      setDraggingSplitterIndex(leftIndex);
      window.addEventListener("pointermove", handleMove);
      window.addEventListener("pointerup", handleRelease);
      window.addEventListener("pointercancel", handleRelease);
      window.addEventListener("lostpointercapture", handleRelease);
      window.addEventListener("blur", endDrag);
      // Capture keeps the drag alive while the pointer crosses a render iframe.
      splitter.setPointerCapture?.(pointerId);
    },
    [updateSplitTuple],
  );

  const handleOpenStage = useCallback(() => {
    const state = useCockpitStore.getState();
    if (state.activeThreadId === null) return;
    state.setFleetRailOpen(state.activeThreadId, true);
    focusPanelWhenMounted(fleetRailRef);
  }, [focusPanelWhenMounted]);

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
      {hasPendingGitHobotnicaDrafts ? <GitHobotnicaDraftBanner /> : null}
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
        <SynapseExecutionStage
          threadId={activeThreadId}
          pinned={workspace.stagePinned === true}
          onTogglePin={
            split &&
            splitStageWidth(viewportWidth, workspace, layout.showNavInline, layout.showNavSpine) > 0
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
                <ConstellationView
                  onStartDraft={handleStartDraft}
                  onOpenBeside={openBeside}
                  onOpenProvider={openProvider}
                  locateWave={locateWave}
                  dismissInspectorRef={dismissConstellationInspectorRef}
                />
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
                <NeuralGridView
                  onStartDraft={handleStartDraft}
                  initialProviderId={gridProvider?.id ?? null}
                  providerRequest={gridProvider}
                  onOpenBeside={openBeside}
                  onOpenSettingsTab={(tab) => openSettingsModal(tab)}
                />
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
                  <AttentionTriageView onOpenThread={(targetId) => selectThread(targetId)} />
                </PanelErrorBoundary>
              ) : (
                <PanelErrorBoundary panelName={t("Council")} placement="main">
                  <CouncilLensPicker
                    onOpenThread={handleOpenCouncilCandidate}
                    onOpenLens={setActiveLens}
                  />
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
              {layout.showNavInline || layout.showNavSpine ? (
                <PanelErrorBoundary panelName={t("Navigation")} placement="left-rail">
                  <NavRail
                    collapsed={layout.showNavSpine}
                    onOpenBeside={openBeside}
                    searchInputRef={navSearchRef}
                    onStartDraft={handleStartDraft}
                  />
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
                    <CouncilCompare
                      threadId={activeThreadId}
                      defaultViewMode="observatory"
                      showNavToggle={!layout.showNavInline && !layout.showNavSpine}
                      isSidebarCollapsed={isDesktopSidebarCollapsed}
                      onOpenNav={handleOpenNav}
                      onOpenImage={handleOpenImage}
                      onForwardedShortcut={handleForwardedShortcut}
                    />
                  </PanelErrorBoundary>
                </main>
              ) : null}

              <VisitedLens visible={layout.showStream} suspended={isWorkspaceInert}>
                <main className="flex h-full min-h-0 min-w-0 flex-col bg-[var(--surface-canvas)]">
                  {!isFullLensActive && layout.showStream ? topBanners : null}
                  <div
                    ref={splitGridRef}
                    className="grid min-h-0 min-w-0 flex-1"
                    data-thread-panes={visible.length}
                    style={{
                      gridTemplateColumns: splitGridTemplateColumns(visible.length, splitRatios),
                      gridTemplateRows: "minmax(0,1fr)",
                      ...(visible.length > 1 ? { padding: PANE_GAP_PX } : {}),
                    }}
                  >
                    {workspace.order.map((id, index) => {
                      const active = activeThreadId === id;
                      const visibleIndex = visible.indexOf(id);
                      const showSplitterAfter =
                        (visible.length === 2 || visible.length === 3) &&
                        visibleIndex >= 0 &&
                        visibleIndex < visible.length - 1;
                      const activate = (event: {
                        target: EventTarget;
                        currentTarget: HTMLElement;
                      }) => {
                        if (
                          event.target instanceof Element &&
                          event.target.closest("[data-pane-close]")
                        )
                          return;
                        const activated = activatePane(id);
                        if (activated && split && !focusing) {
                          triggerHudImpulse(event.currentTarget, "cyan", "flash");
                        }
                      };
                      return (
                        <Fragment key={id === null ? "draft" : "thread:" + id}>
                          <Activity mode={visible.includes(id) ? "visible" : "hidden"}>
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
                                  <NewThreadDraft
                                    preferredProjectId={draftProjectId}
                                    preferredProjectNonce={draftSelectionNonce}
                                    composerTextareaRef={
                                      active ? composerTextareaRef : backgroundDraftRef
                                    }
                                    showNavToggle={!layout.showNavInline && !layout.showNavSpine}
                                    isSidebarCollapsed={isDesktopSidebarCollapsed}
                                    onOpenNav={handleOpenNav}
                                    modelPickerOpenNonce={active ? modelPickerOpenNonce : 0}
                                  />
                                </PanelErrorBoundary>
                              ) : active &&
                                !split &&
                                (!thread || unavailable || reconnectingThread) ? (
                                <>
                                  {!layout.showNavInline && !layout.showNavSpine ? (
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
                                              unavailable
                                                ? "Thread unavailable"
                                                : "Reconnecting...",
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
                                  <WorkspaceChatPane
                                    threadId={id}
                                    active={active}
                                    errorBanner={null}
                                    pendingComposerFocusRef={pendingComposerFocusRef}
                                    header={{
                                      isHalfTile: layout.isHalfTile,
                                      inspectorVisible: active && layout.showInspector,
                                      synapseStageInline: active && showInlineSynapseStage,
                                      showNavToggle:
                                        !layout.showNavInline && !layout.showNavSpine && !split,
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
                                    onForwardedShortcut={handleForwardedShortcut}
                                    focusComposer={focusComposerAfterRender}
                                    activeRef={composerTextareaRef}
                                    onQuoteTarget={quoteInto}
                                    modelPickerOpenNonce={modelPickerOpenNonce}
                                    findOpen={paneFindThreadId === id}
                                    findFocusNonce={
                                      paneFindThreadId === id ? paneFindFocusNonce : 0
                                    }
                                    onCloseFind={closePaneFind}
                                    onOpenAllThreadsSearch={openAllThreadsSearch}
                                  />
                                </PanelErrorBoundary>
                              )}
                            </section>
                          </Activity>
                          {showSplitterAfter ? (
                            <div
                              role="separator"
                              tabIndex={0}
                              aria-orientation="vertical"
                              aria-label={t("Resize pane {left} and pane {right}", {
                                left: visibleIndex + 1,
                                right: visibleIndex + 2,
                              })}
                              title={t("Drag to resize panes; double-click to reset")}
                              data-pane-splitter={visibleIndex}
                              data-dragging={
                                draggingSplitterIndex === visibleIndex ? "true" : undefined
                              }
                              className="pane-splitter"
                              onPointerDown={(event) =>
                                handleSplitterPointerDown(
                                  visible.length as 2 | 3,
                                  visibleIndex,
                                  event,
                                )
                              }
                              onDoubleClick={() => resetSplitTuple(visible.length as 2 | 3)}
                              onKeyDown={(event) => {
                                if (event.key === "ArrowLeft") {
                                  event.preventDefault();
                                  nudgeSplitTuple(visible.length as 2 | 3, visibleIndex, -24);
                                } else if (event.key === "ArrowRight") {
                                  event.preventDefault();
                                  nudgeSplitTuple(visible.length as 2 | 3, visibleIndex, 24);
                                } else if (event.key === "Home" || event.key === "Enter") {
                                  event.preventDefault();
                                  resetSplitTuple(visible.length as 2 | 3);
                                }
                              }}
                            />
                          ) : null}
                        </Fragment>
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
          {focusing ? null : (
            <PaneSwitcher
              workspace={workspace}
              activeId={activeThreadId}
              visible={visible}
              inWorkspace={activeLens === "synapse"}
              onCount={showPanes}
              onFocus={toggleFocus}
            />
          )}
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
            />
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
                <FleetRail threadId={activeThreadId} railRef={fleetRailRef} />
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
        </PanelErrorBoundary>
      ) : null}

      {settingsModalOpen ? (
        <PanelErrorBoundary panelName={t("Settings")} overlay={true} onDismiss={closeSettingsModal}>
          <SettingsModal
            open={settingsModalOpen}
            tab={settingsModalTab}
            onTabChange={setSettingsModalTab}
            onClose={closeSettingsModal}
          />
        </PanelErrorBoundary>
      ) : null}

      {savingRoster ? (
        <PanelErrorBoundary
          panelName={t("Save as roster")}
          overlay
          onDismiss={() => useCockpitStore.getState().openSaveRosterDialog(null)}
        >
          <SaveRosterDialog />
        </PanelErrorBoundary>
      ) : null}

      {commandPaletteOpen ? (
        <PanelErrorBoundary
          panelName={t("Command Palette")}
          overlay={true}
          onDismiss={() => useCockpitStore.getState().setCommandPaletteOpen(false)}
        >
          <CommandPalette
            disarmRef={disarmPaletteRef}
            workspaceActions={workspaceActions}
            onStartDraft={handleStartDraft}
            onOpenModelPicker={openModelPicker}
          />
        </PanelErrorBoundary>
      ) : null}

      {lightbox ? (
        <PanelErrorBoundary
          panelName={t("Image Lightbox")}
          overlay={true}
          onDismiss={() => setLightbox(null)}
        >
          <ImageLightbox
            key={lightbox.openId}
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
        </PanelErrorBoundary>
      ) : null}
      {contextMenu ? (
        <PanelErrorBoundary
          panelName={t("Menu")}
          overlay={true}
          onDismiss={closeContextMenu}
          resetKey={contextMenu.id}
        >
          <ContextMenu key={contextMenu.id} menu={contextMenu} />
        </PanelErrorBoundary>
      ) : null}
    </BoardFeedbackRoutingContext.Provider>
  );
}

const handleAppReload = () => useCockpitStore.getState().reloadUi();

export function App() {
  return (
    <PanelErrorReloadContext.Provider value={handleAppReload}>
      <CockpitWorkspace />
    </PanelErrorReloadContext.Provider>
  );
}
