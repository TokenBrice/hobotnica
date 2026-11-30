import type {
  WireModelSelection,
  WirePublicMessageDispatchCommand,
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

import { consumeLaunchFragment } from "./wire/httpClient.ts";
import { AppStatusBanner } from "./components/AppStatusBanner.tsx";
import { AuthGate } from "./components/AuthGate.tsx";
import type { ComposerSubmitPayload } from "./components/Composer.tsx";
import { GitHobotnicaDraftBanner } from "./components/GitHobotnicaDraftUI.tsx";
import { NavRail } from "./components/NavRail.tsx";
import {
  PanelErrorBoundary,
  PanelErrorReloadContext,
  retryableLazy,
  type PanelErrorBoundaryProps,
} from "./components/PanelErrorBoundary.tsx";

export { PanelErrorBoundary, type PanelErrorBoundaryProps };
import { resolveCompareCandidateKeys } from "./state/fleetReducer.ts";
import { handleModalFocusTrap, useRestoreFocus } from "./state/modalFocusTrap.ts";
import { indexChildNeedsYouCounts } from "./state/shellReducer.ts";
import { hasPendingOperatorActions, selectVisibleStickyTodoPlan } from "./state/threadSync.ts";

export function buildMessageDispatch(
  threadId: string,
  activeRunId: string | null,
  payload: ComposerSubmitPayload,
): WirePublicMessageDispatchCommand {
  const common = {
    type: "message.dispatch",
    createdBy: "user",
    creationSource: "web",
    commandId: newClientId("cmd"),
    threadId,
    messageId: newClientId("msg"),
    text: payload.text,
    attachments: payload.attachments,
    ...(payload.modelSelection ? { modelSelection: payload.modelSelection } : {}),
    ...(payload.freshContext ? { freshContext: true } : {}),
    ...(payload.suppressedRosterIds ? { suppressedRosterIds: payload.suppressedRosterIds } : {}),
  } as const;

  if (activeRunId !== null && payload.intent === "steer") {
    return {
      ...common,
      deliveryIntent: "steer",
      dispatchMode: { type: "steer_active", targetRunId: activeRunId },
    };
  }
  if (activeRunId !== null && payload.intent === "queue") {
    return { ...common, explicitQueue: true, dispatchMode: { type: "queue_after_active" } };
  }
  return { ...common, dispatchMode: { type: "start_immediately" } };
}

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
const SettingsModal = retryableLazy(() =>
  import("./components/SettingsModal.tsx").then((mod) => ({ default: mod.SettingsModal })),
);
const loadAttentionInbox = () => import("./components/AttentionInboxModal.tsx");
const AttentionInboxModal = retryableLazy(() =>
  loadAttentionInbox().then((mod) => ({ default: mod.AttentionInboxModal })),
);
const TurnCheckpointModal = retryableLazy(() =>
  import("./components/TurnCheckpointModal.tsx").then((mod) => ({
    default: mod.TurnCheckpointModal,
  })),
);
const VerifyGateDiffModal = retryableLazy(() =>
  import("./components/VerifyGateDiffModal.tsx").then((mod) => ({
    default: mod.VerifyGateDiffModal,
  })),
);
const VisualRoundCompare = retryableLazy(() =>
  import("./components/VisualRoundCompare.tsx").then((mod) => ({
    default: mod.VisualRoundCompare,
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
  matchesLetterShortcut,
  newClientId,
  resolveComposerSendIntent,
  resolvePreferredEditor,
  type ForwardedShortcutEvent,
  type LightboxImage,
} from "./state/cockpitHelpers.ts";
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
  hasPausedDelegatedTask,
  selectThreadFleet,
  type FleetAgentEntry,
} from "./state/fleetReducer.ts";
import { selectActiveRun } from "./state/threadSync.ts";
import {
  HALF_TILE_BREAKPOINT_PX,
  INSPECTOR_INLINE_WITH_NAV_BREAKPOINT_PX,
  RIGHT_PANEL_OVERLAY_BREAKPOINT_PX,
  SIDEBAR_OVERLAY_BREAKPOINT_PX,
  readViewportWidth,
  resolveEffectiveFleetOpen,
  resolveSpatialGridPreset,
} from "./state/workspaceLayout.ts";

interface LightboxState {
  readonly images: ReadonlyArray<LightboxImage>;
  readonly index: number;
}

const PANEL_FOCUS_MAX_FRAMES = 30;

const FLEET_RAIL_FALLBACK = (
  <div
    aria-hidden="true"
    className="h-full border-l border-[var(--hairline-subtle)] bg-[var(--surface-rail)]"
  />
);

const INSPECTOR_RAIL_FALLBACK = (
  <div
    aria-hidden="true"
    className="h-full border-l border-[var(--hairline-subtle)] bg-[var(--surface-canvas)]"
  />
);

// Lazy rails may still be fetching their chunk when Alt+3/Alt+4 opens them, so retry for a few frames.
function focusPanelWhenMounted(
  ref: RefObject<HTMLElement | null>,
  framesLeft = PANEL_FOCUS_MAX_FRAMES,
): void {
  const panel = ref.current;
  if (panel?.isConnected) {
    panel.focus();
    return;
  }
  if (framesLeft > 0) {
    globalThis.requestAnimationFrame?.(() => focusPanelWhenMounted(ref, framesLeft - 1));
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

function isEditableKeyboardTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName.toLowerCase();
  return tag === "input" || tag === "textarea" || tag === "select" || target.isContentEditable;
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
  const visualCompareOpen = useCockpitStore((state) => state.visualCompareOpen);
  const halfTileMode = useCockpitStore((state) => state.halfTileMode);
  const navOverlayOpen = useCockpitStore((state) => state.navOverlayOpen);
  const streamWidth = useCockpitStore((state) => state.uiPrefs.streamWidth);
  const sidebarCollapsed = useCockpitStore((state) => state.uiPrefs.sidebarCollapsed ?? false);
  const commandPaletteOpen = useCockpitStore((state) => state.commandPaletteOpen);
  const attentionInboxOpen = useCockpitStore((state) => state.attentionInboxOpen);
  const addProjectModalOpen = useCockpitStore((state) => state.addProjectModalOpen);
  const settingsModalOpen = useCockpitStore((state) => state.settingsModalOpen);
  const settingsModalTab = useCockpitStore((state) => state.settingsModalTab);
  const turnDiffTarget = useCockpitStore((state) => state.turnDiffTarget);
  const verifyGateDiffTarget = useCockpitStore((state) => state.verifyGateDiffTarget);
  const lastError = useCockpitStore((state) => state.lastError);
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

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- synchronizes native launch fragments and document presence with the connected Cockpit
  useEffect(() => {
    const onHashChange = () => {
      const { nonce, threadId } = consumeLaunchFragment();
      if (nonce === null && threadId !== null) useCockpitStore.getState().openThreadLink(threadId);
    };
    const { markWindowPresence } = useCockpitStore.getState();
    window.addEventListener("hashchange", onHashChange);
    window.addEventListener("focus", markWindowPresence);
    document.addEventListener("visibilitychange", markWindowPresence);
    return () => {
      window.removeEventListener("hashchange", onHashChange);
      window.removeEventListener("focus", markWindowPresence);
      document.removeEventListener("visibilitychange", markWindowPresence);
    };
  }, []);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- prefetches the lazy stream column once authenticated with an active thread so it overlaps WS hydration
  useEffect(() => {
    if (activeThreadId === null) return;
    void loadStreamColumn().catch(() => undefined);
  }, [activeThreadId]);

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

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- tracks browser viewport width for responsive spatial grid presets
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
    verifyGateDiffTarget !== null ||
    turnDiffTarget !== null;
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
    visualCompareOpen,
    halfTileMode,
    navOverlayOpen,
    sidebarCollapsed,
  });
  const isDesktopSidebarCollapsed =
    viewportWidth >= SIDEBAR_OVERLAY_BREAKPOINT_PX && sidebarCollapsed;
  const hasRightPanelOverlay =
    layout.rightPanelAsOverlay &&
    ((layout.showFleet && activeThreadId !== null) || layout.showInspector);
  const isModalOverlayOpen = hasBlockingModalOpen || lightbox !== null;
  const isWorkspaceInert = isModalOverlayOpen || layout.showNavOverlay || hasRightPanelOverlay;
  const isErrorExpanded = lastError !== null && expandedErrorText === lastError;

  useRestoreFocus(
    layout.showFleet && activeThreadId !== null && layout.rightPanelAsOverlay,
    fleetOverlayDialogRef,
  );
  useRestoreFocus(layout.showInspector && layout.rightPanelAsOverlay, inspectorOverlayDialogRef);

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
    if (currentState.navOverlayOpen) {
      currentState.setNavOverlayOpen(false);
    }
    const inspectorAsOverlay =
      isHalfTileNow ||
      (viewportWidthNow < INSPECTOR_INLINE_WITH_NAV_BREAKPOINT_PX &&
        !currentState.uiPrefs.sidebarCollapsed);
    if (isHalfTileNow) {
      if (currentState.halfTileMode === "inspect") {
        currentState.setHalfTileMode("orchestrate");
      }
      if (currentThreadId) {
        currentState.setFleetRailOpen(currentThreadId, false);
      }
    } else if (inspectorAsOverlay && currentState.inspectedChild.target !== null) {
      currentState.inspectSubagent(null);
    }
    setModelPickerOpenNonce((prev) => prev + 1);
  }, []);

  const triggerShortcut = useCallback(
    (shortcut: ForwardedShortcutEvent) => {
      const currentState = useCockpitStore.getState();
      if (lightbox !== null) {
        return false;
      }
      const turnDiffOpen = currentState.turnDiffTarget !== null;
      const modalOpen =
        currentState.settingsModalOpen ||
        currentState.addProjectModalOpen ||
        currentState.commandPaletteOpen ||
        currentState.attentionInboxOpen ||
        turnDiffOpen;

      if (
        (shortcut.ctrlKey || shortcut.metaKey) &&
        !shortcut.altKey &&
        !shortcut.shiftKey &&
        matchesLetterShortcut(shortcut, "k", "KeyK")
      ) {
        if (
          currentState.settingsModalOpen ||
          currentState.addProjectModalOpen ||
          currentState.attentionInboxOpen ||
          turnDiffOpen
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
          currentState.attentionInboxOpen ||
          turnDiffOpen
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
          if (currentState.uiPrefs.sidebarCollapsed && currentState.navOverlayOpen) {
            currentState.setNavOverlayOpen(false);
          }
          currentState.toggleSidebarCollapsed();
        } else {
          currentState.setNavOverlayOpen(!currentState.navOverlayOpen);
        }
        return true;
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
            if (nextOpen) {
              setTimeout(() => {
                navSearchRef.current?.focus();
                navSearchRef.current?.select();
              }, 0);
            }
          } else if (currentState.uiPrefs.sidebarCollapsed) {
            currentState.setSidebarCollapsed(false);
            if (currentState.navOverlayOpen) {
              currentState.setNavOverlayOpen(false);
            }
            setTimeout(() => {
              navSearchRef.current?.focus();
              navSearchRef.current?.select();
            }, 0);
          } else {
            navSearchRef.current?.focus();
            navSearchRef.current?.select();
          }
          return true;
        }

        if (shortcut.code === "Digit2") {
          if (currentState.compareOpen) {
            currentState.setCompareOpen(false);
          }
          if (currentState.navOverlayOpen) {
            currentState.setNavOverlayOpen(false);
          }
          const inspectorAsOverlay =
            isHalfTileNow ||
            (viewportWidthNow < INSPECTOR_INLINE_WITH_NAV_BREAKPOINT_PX &&
              !currentState.uiPrefs.sidebarCollapsed);
          if (isHalfTileNow) {
            if (currentState.halfTileMode === "inspect") {
              currentState.setHalfTileMode("orchestrate");
            }
            if (currentThreadId) {
              currentState.setFleetRailOpen(currentThreadId, false);
            }
          } else if (inspectorAsOverlay && currentState.inspectedChild.target !== null) {
            currentState.inspectSubagent(null);
          }
          composerTextareaRef.current?.focus();
          focusComposerAfterRender(currentThreadId);
          return true;
        }

        if (shortcut.code === "Digit3") {
          pendingComposerFocusRef.current = null;
          if (currentThreadId) {
            const currentAgents = resolveCurrentAgents();
            const currentlyVisible = resolveEffectiveFleetOpen(
              viewportWidthNow,
              currentAgents.length,
              currentState.fleetOpenByThreadId[currentThreadId],
            );
            const currentLayout = resolveSpatialGridPreset({
              viewportWidth: viewportWidthNow,
              hasActiveThread: true,
              fleetVisible: currentlyVisible,
              hasInspectedChild: currentState.inspectedChild.target !== null,
              compareOpen: currentState.compareOpen,
              halfTileMode: currentState.halfTileMode,
              navOverlayOpen: currentState.navOverlayOpen,
              sidebarCollapsed: currentState.uiPrefs.sidebarCollapsed ?? false,
            });
            if (!currentLayout.showFleet && currentLayout.showInspector) {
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

        if (currentState.verifyGateDiffTarget !== null) return false;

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
        if (currentState.turnDiffTarget !== null) {
          currentState.openTurnDiff(null);
          return true;
        }
        if (currentState.verifyGateDiffTarget !== null) {
          if (currentState.verifyGateConfirming) currentState.setVerifyGateConfirming(false);
          else currentState.openVerifyGateDiff(null);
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
      if (isEditableKeyboardTarget(target)) return false;
      if (currentState.visualCompareOpen) {
        currentState.closeVisualCompare();
        return true;
      }
      if (currentState.compareOpen) {
        currentState.setCompareOpen(false);
        return true;
      }
      if (currentState.inspectedChild.target !== null) {
        currentState.inspectSubagent(null);
        return true;
      }
      const viewportWidthNow = readViewportWidth();
      if (viewportWidthNow <= RIGHT_PANEL_OVERLAY_BREAKPOINT_PX && currentState.activeThreadId) {
        const currentThreadId = currentState.activeThreadId;
        const currentAgents = selectThreadFleet(currentState, currentThreadId);
        if (
          resolveEffectiveFleetOpen(
            viewportWidthNow,
            currentAgents.length,
            currentState.fleetOpenByThreadId[currentThreadId],
          )
        ) {
          currentState.setFleetRailOpen(currentThreadId, false);
          return true;
        }
      }
      return false;
    },
    [],
  );

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- registers once at mount so this window capture listener runs before layer-local Escape handlers and closes only the topmost overlay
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

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- registers global keyboard shortcuts (event.code for digits, event.key for letters/punctuation) and the bubble-phase panel Escape cascade on window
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
      await dispatchCommand(buildMessageDispatch(activeThreadId, activeRunId, payload));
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
            intent: resolveComposerSendIntent({ hasActiveRun, ctrlOrMeta: false }),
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

  const handleStopActiveRun = useCallback(() => {
    if (!activeThreadId || activeRunId === null) return;
    void dispatchCommand({
      type: "run.interrupt",
      commandId: newClientId("cmd"),
      threadId: activeThreadId,
      runId: activeRunId,
    }).catch((error) => reportCommandFailure("stop run", error));
  }, [activeRunId, activeThreadId, dispatchCommand]);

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
      <GitHobotnicaDraftBanner />
      {errorBanner}
    </>
  );

  const visualCompare =
    layout.visualCompare !== "off" && activeThreadId ? (
      <PanelErrorBoundary
        panelName="Visual Compare"
        placement="rail"
        onDismiss={() => useCockpitStore.getState().closeVisualCompare()}
      >
        <Suspense fallback={null}>
          <VisualRoundCompare
            threadId={activeThreadId}
            stacked={layout.visualCompare === "stacked"}
            onOpenImage={handleOpenImage}
            onForwardedShortcut={handleForwardedShortcut}
          />
        </Suspense>
      </PanelErrorBoundary>
    ) : null;

  return (
    <BoardFeedbackRoutingContext.Provider value={boardRouting}>
      <div
        data-spatial-preset={layout.preset}
        data-half-tile={layout.isHalfTile ? "true" : "false"}
        inert={isWorkspaceInert}
        aria-hidden={isWorkspaceInert || undefined}
        onContextMenu={handleWorkspaceContextMenu}
        style={{ gridTemplateColumns: layout.gridTemplateColumns }}
        className="relative grid h-full overflow-hidden bg-[var(--surface-canvas)] text-[var(--ink-primary)]"
      >
        {layout.showNavInline ? (
          <PanelErrorBoundary panelName="Navigation" placement="left-rail">
            <NavRail searchInputRef={navSearchRef} onStartDraft={handleStartDraft} />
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
            {activeThreadId !== null && thread !== null && !unavailable && !reconnectingThread ? (
              <PanelErrorBoundary panelName="Stream" placement="main" resetKey={activeThreadId}>
                <Suspense
                  fallback={
                    <div className="flex h-full min-h-0 flex-1 flex-col bg-[var(--surface-canvas)]" />
                  }
                >
                  <StreamColumn
                    threadId={activeThreadId}
                    errorBanner={topBanners}
                    hasNeedsYou={hasNeedsYou || attentionFocusPending}
                    fleetVisible={layout.showFleet}
                    pendingComposerFocusRef={pendingComposerFocusRef}
                    header={{
                      isHalfTile: layout.isHalfTile,
                      inspectorVisible: layout.showInspector,
                      showNavToggle: !layout.showNavInline,
                      isSidebarCollapsed: isDesktopSidebarCollapsed,
                      onOpenNav: handleOpenNav,
                    }}
                    rightColumnVisible={layout.showRightColumn}
                    onOpenImage={handleOpenImage}
                    onForwardedShortcut={handleForwardedShortcut}
                    aboveComposer={layout.visualCompare === "stacked" ? visualCompare : null}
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

        {layout.visualCompare === "side" ? visualCompare : null}

        {layout.showFleet && activeThreadId && !layout.rightPanelAsOverlay ? (
          <PanelErrorBoundary
            panelName="Fleet Rail"
            placement="rail"
            onDismiss={() => useCockpitStore.getState().setFleetRailOpen(activeThreadId, false)}
          >
            <Suspense fallback={FLEET_RAIL_FALLBACK}>
              <FleetRail threadId={activeThreadId} railRef={fleetRailRef} />
            </Suspense>
          </PanelErrorBoundary>
        ) : null}

        {layout.showInspector && !layout.rightPanelAsOverlay ? (
          <PanelErrorBoundary
            panelName="Live Child Inspector"
            placement="rail"
            onDismiss={() => useCockpitStore.getState().inspectSubagent(null)}
          >
            <Suspense fallback={INSPECTOR_RAIL_FALLBACK}>
              <LiveChildInspector
                inspectorRef={inspectorRef}
                showNavToggle={false}
                onOpenNav={handleOpenNav}
                backLabel={fleetVisible ? "Fleet" : "Chat"}
                onBack={
                  !layout.showFleet && fleetVisible
                    ? () => useCockpitStore.getState().inspectSubagent(null)
                    : undefined
                }
                onOpenImage={handleOpenImage}
                onForwardedShortcut={handleForwardedShortcut}
              />
            </Suspense>
          </PanelErrorBoundary>
        ) : null}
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
            <NavRail
              searchInputRef={navSearchRef}
              onStartDraft={handleStartDraft}
              isOverlay={true}
              onCloseOverlay={handleCloseNav}
            />
          </PanelErrorBoundary>
        </div>
      ) : null}

      {layout.showFleet && activeThreadId && layout.rightPanelAsOverlay ? (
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

      {layout.showInspector && layout.rightPanelAsOverlay ? (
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

      {verifyGateDiffTarget !== null ? (
        <PanelErrorBoundary
          panelName="Verification diff"
          overlay={true}
          onDismiss={() => useCockpitStore.getState().openVerifyGateDiff(null)}
        >
          <Suspense fallback={null}>
            <VerifyGateDiffModal target={verifyGateDiffTarget} />
          </Suspense>
        </PanelErrorBoundary>
      ) : null}

      {turnDiffTarget !== null ? (
        <PanelErrorBoundary
          panelName="Turn changes"
          overlay={true}
          onDismiss={() => useCockpitStore.getState().openTurnDiff(null)}
        >
          <Suspense fallback={null}>
            <TurnCheckpointModal target={turnDiffTarget} />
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
