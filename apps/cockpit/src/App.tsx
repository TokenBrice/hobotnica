import { AlertTriangle, PanelLeft, PanelLeftOpen, X } from "lucide-react";
import {
  Activity,
  Fragment,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";

import { AppStatusBanner } from "./components/AppStatusBanner.tsx";
import { PaneSwitcher } from "./components/PaneSwitcher.tsx";
import {
  PanelErrorBoundary,
  PanelErrorReloadContext,
  mountLazy,
} from "./components/PanelErrorBoundary.tsx";
import { ReadingSuspended } from "./components/ReadingVisibility.ts";
import { SynapticDock } from "./components/synaptic/SynapticDock.tsx";
import { SynapticTopbar } from "./components/synaptic/SynapticTopbar.tsx";
import { useT } from "./i18n/index.ts";
import { BoardFeedbackRoutingContext } from "./state/boardFeedbackContext.ts";
import { soloWorkspace } from "./state/chatWorkspace.ts";
import {
  hasBlockingModal,
  type ForwardedShortcutEvent,
  type LightboxImage,
} from "./state/cockpitHelpers.ts";
import { useCockpitStore } from "./state/cockpitStore.ts";
import {
  isNativeEditableContextTarget,
  openContextMenu,
  prefersNativeContextMenu,
  resolveContextMenuCoords,
} from "./state/contextMenu.ts";
import { hasPausedDelegatedTask, selectThreadFleet } from "./state/fleetReducer.ts";
import { triggerHudImpulse } from "./state/hudImpulse.ts";
import { deriveShellPosture } from "./state/neuralTape.ts";
import { indexChildNeedsYouCounts } from "./state/shellReducer.ts";
import { resolveCouncilSeatKeys } from "./state/store/uiSlice.ts";
import { hasPendingOperatorActions } from "./state/threadSync.ts";
import { useInterruptedFocus } from "./state/useInterruptedFocus.ts";
import { useThreadDispatch } from "./state/useThreadDispatch.ts";
import { toggleThreadLibrary } from "./state/workspaceCommands.ts";
import {
  PANE_GAP_PX,
  TOPBAR_COMPACT_BREAKPOINT_PX,
  canPinLibrary,
  readViewportWidth,
  resolveCompactMonitorVisible,
  resolveEffectiveFleetOpen,
  resolveSpatialGridPreset,
  resolveSynapseRightPanels,
  splitGridTemplateColumns,
  splitStageWidth,
  visiblePanes,
} from "./state/workspaceLayout.ts";
import { useSplitPaneResize } from "./useSplitPaneResize.ts";
import { useWorkspaceKeyboard } from "./useWorkspaceKeyboard.ts";
import { NavRail, WorkspaceOverlays, type LightboxState } from "./WorkspaceOverlays.tsx";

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
const CouncilCompare = mountLazy(() =>
  import("./components/CouncilCompare.tsx").then((mod) => ({ default: mod.CouncilCompare })),
);
const NewThreadDraft = mountLazy(
  () => import("./components/NewThreadDraft.tsx").then((mod) => ({ default: mod.NewThreadDraft })),
  <div className="flex-1 bg-[var(--surface-canvas)]" />,
);
const GitHobotnicaDraftBanner = mountLazy(() =>
  import("./components/GitHobotnicaDraftUI.tsx").then((mod) => ({
    default: mod.GitHobotnicaDraftBanner,
  })),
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
  const fleetCount = useCockpitStore(
    (state) => selectThreadFleet(state, state.activeThreadId).length,
  );
  const inspectedChildTarget = useCockpitStore((state) => state.inspectedChild.target);
  const fleetOpen = useCockpitStore((state) =>
    state.activeThreadId === null ? undefined : state.fleetOpenByThreadId[state.activeThreadId],
  );
  const compareOpen = useCockpitStore((state) => state.compareOpen);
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
  const lastError = useCockpitStore((state) => state.lastError);
  const hasPendingGitHobotnicaDrafts = useCockpitStore(
    (state) => state.pendingGitHobotnicaDrafts.length > 0,
  );
  const setLastError = useCockpitStore((state) => state.setLastError);
  const selectThread = useCockpitStore((state) => state.selectThread);
  const setNavOverlayOpen = useCockpitStore((state) => state.setNavOverlayOpen);
  const setCompareOpen = useCockpitStore((state) => state.setCompareOpen);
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
  const selectDraftProject = useCallback((projectId: string | null) => {
    setDraftProjectId(projectId);
    setDraftSelectionNonce((n) => n + 1);
  }, []);
  const [expandedErrorText, setExpandedErrorText] = useState<string | null>(null);
  const lightboxOpenId = useRef(0);
  const [lightbox, setLightbox] = useState<LightboxState | null>(null);
  const closeLightbox = useCallback(() => setLightbox(null), []);

  const navSearchRef = useRef<HTMLInputElement | null>(null);
  const backgroundDraftRef = useRef<HTMLTextAreaElement | null>(null);
  const composerTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fleetRailRef = useRef<HTMLElement | null>(null);
  const inspectorRef = useRef<HTMLElement | null>(null);

  const {
    modelPickerOpenNonce,
    paneFindThreadId,
    paneFindFocusNonce,
    pendingComposerFocusRef,
    focusPanelWhenMounted,
    focusComposerAfterRender,
    openModelPicker,
    toggleFocus,
    handleForwardedShortcut,
    closePaneFind,
    openAllThreadsSearch,
  } = useWorkspaceKeyboard({
    activeThreadId,
    lightboxOpen: lightbox !== null,
    onCloseLightbox: closeLightbox,
    fanOpenRef,
    changeFanOpen,
    setAdding,
    navSearchRef,
    composerTextareaRef,
    fleetRailRef,
    inspectorRef,
    dismissConstellationInspectorRef,
    disarmPaletteRef,
  });

  const {
    splitRatios,
    draggingSplitterIndex,
    splitGridRef,
    handleSplitterPointerDown,
    handleSplitterKeyDown,
    resetSplitTuple,
  } = useSplitPaneResize();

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

  const handleOpenImage = useCallback(
    (images: ReadonlyArray<LightboxImage>, index: number) => {
      setLightbox({ openId: ++lightboxOpenId.current, images, index });
    },
    [setLightbox],
  );

  const handleStartDraft = useCallback(
    (projectId?: string | null) => {
      selectDraftProject(projectId ?? null);
      selectThread(null);
      focusComposerAfterRender(null);
    },
    [focusComposerAfterRender, selectDraftProject, selectThread],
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
                              onKeyDown={(event) =>
                                handleSplitterKeyDown(visible.length as 2 | 3, visibleIndex, event)
                              }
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
      <WorkspaceOverlays
        activeThreadId={activeThreadId}
        workspace={workspace}
        split={split}
        focusing={focusing}
        fleetVisible={fleetVisible}
        isHalfTile={layout.isHalfTile}
        showNavOverlay={layout.showNavOverlay}
        showFleetOverlay={showFleetOverlay}
        showInspectorOverlay={showInspectorOverlay}
        isModalOverlayOpen={isModalOverlayOpen}
        adding={adding}
        stage={stage}
        addProjectModalOpen={addProjectModalOpen}
        settingsModalOpen={settingsModalOpen}
        savingRoster={savingRoster}
        commandPaletteOpen={commandPaletteOpen}
        lightbox={lightbox}
        navSearchRef={navSearchRef}
        fleetRailRef={fleetRailRef}
        inspectorRef={inspectorRef}
        disarmPaletteRef={disarmPaletteRef}
        workspaceActions={workspaceActions}
        onWorkspaceContextMenu={handleWorkspaceContextMenu}
        onOpenNav={handleOpenNav}
        onCloseNav={handleCloseNav}
        onOpenBeside={openBeside}
        onPickPane={pickPane}
        onStartDraft={handleStartDraft}
        onSelectDraftProject={selectDraftProject}
        onOpenModelPicker={openModelPicker}
        onOpenImage={handleOpenImage}
        onCloseLightbox={closeLightbox}
        onForwardedShortcut={handleForwardedShortcut}
        onFocusComposerAfterRender={focusComposerAfterRender}
      />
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
