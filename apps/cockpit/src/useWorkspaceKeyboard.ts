import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";

import { hudSelectOwnsEscape } from "./components/hudSelectEscape.ts";
import { jumpToOldestAttention } from "./state/attentionInbox.ts";
import {
  hasBlockingModal,
  isEditableElement,
  isImeKeyEvent,
  matchesLetterShortcut,
  type ForwardedShortcutEvent,
} from "./state/cockpitHelpers.ts";
import { useCockpitStore, type InspectedChildTarget } from "./state/cockpitStore.ts";
import { closeContextMenu, getContextMenuState } from "./state/contextMenu.ts";
import { dismissTopEscapeLayer } from "./state/escapeLayers.ts";
import { selectThreadFleet, type FleetAgentEntry } from "./state/fleetReducer.ts";
import { isCouncilInspection } from "./state/store/attentionSlice.ts";
import { selectVisibleStickyTodoPlan } from "./state/threadSync.ts";
import {
  cancelActiveVoiceCapture,
  handleVoiceHotkeyKeyDown,
  handleVoiceHotkeyKeyUp,
  handleVoiceWindowBlur,
  isVoiceShortcutRecorderActive,
} from "./state/voiceBridge.ts";
import {
  dismissFocusPanel,
  resolveCurrentSynapsePanels,
  toggleFleetPanel,
  toggleThreadLibrary,
} from "./state/workspaceCommands.ts";
import {
  HALF_TILE_BREAKPOINT_PX,
  canPinLibrary,
  readViewportWidth,
} from "./state/workspaceLayout.ts";
import { shortcutLens, workspaceCommand } from "./state/workspaceShortcuts.ts";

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

export interface UseWorkspaceKeyboardOptions {
  readonly activeThreadId: string | null;
  readonly lightboxOpen: boolean;
  readonly onCloseLightbox: () => void;
  readonly fanOpenRef: RefObject<boolean>;
  readonly changeFanOpen: (open: boolean) => void;
  readonly setAdding: (adding: boolean) => void;
  readonly navSearchRef: RefObject<HTMLInputElement | null>;
  readonly composerTextareaRef: RefObject<HTMLTextAreaElement | null>;
  readonly fleetRailRef: RefObject<HTMLElement | null>;
  readonly inspectorRef: RefObject<HTMLElement | null>;
  readonly dismissConstellationInspectorRef: RefObject<(() => boolean) | null>;
  readonly disarmPaletteRef: RefObject<(() => void) | null>;
}

export function useWorkspaceKeyboard({
  activeThreadId,
  lightboxOpen,
  onCloseLightbox,
  fanOpenRef,
  changeFanOpen,
  setAdding,
  navSearchRef,
  composerTextareaRef,
  fleetRailRef,
  inspectorRef,
  dismissConstellationInspectorRef,
  disarmPaletteRef,
}: UseWorkspaceKeyboardOptions) {
  const [modelPickerOpenNonce, setModelPickerOpenNonce] = useState(0);
  const [paneFindThreadId, setPaneFindThreadId] = useState<string | null>(null);
  const [paneFindFocusNonce, setPaneFindFocusNonce] = useState(0);
  const paneFindThreadIdRef = useRef<string | null>(null);
  const changePaneFindThreadId = useCallback((nextId: string | null) => {
    paneFindThreadIdRef.current = nextId;
    setPaneFindThreadId(nextId);
  }, []);

  const pendingComposerFocusRef = useRef<string | null>(null);

  // Every deferred focus shares one slot, so a newer request always retires the older one.
  const cancelScheduledFocusRef = useRef<(() => void) | null>(null);
  const cancelPendingFocus = useCallback(() => {
    pendingComposerFocusRef.current = null;
    cancelScheduledFocusRef.current?.();
    cancelScheduledFocusRef.current = null;
  }, []);
  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- releases the scheduled focus frame or timer when the workspace unmounts
  useEffect(() => cancelPendingFocus, [cancelPendingFocus]);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- cancels stale delayed composer focus requests if the user switches away to another thread
  useEffect(() => {
    if (
      pendingComposerFocusRef.current !== null &&
      pendingComposerFocusRef.current !== activeThreadId
    ) {
      pendingComposerFocusRef.current = null;
    }
  }, [activeThreadId]);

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
    [cancelPendingFocus, composerTextareaRef],
  );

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

  const lightboxOpenRef = useRef(lightboxOpen);
  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- mirrors lightbox visibility for the mount-once window key listeners
  useLayoutEffect(() => {
    lightboxOpenRef.current = lightboxOpen;
  }, [lightboxOpen]);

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
      composerTextareaRef,
      fleetRailRef,
      focusComposerAfterRender,
      focusOnNextFrame,
      focusPanelWhenMounted,
      inspectorRef,
      navSearchRef,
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
          onCloseLightbox();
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
    [
      changeFanOpen,
      changePaneFindThreadId,
      disarmPaletteRef,
      dismissConstellationInspectorRef,
      fanOpenRef,
      onCloseLightbox,
      setAdding,
    ],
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
      const { settings, activeThreadId: currentThreadId } = useCockpitStore.getState();
      if (!handleVoiceHotkeyKeyDown(event, settings, currentThreadId)) return;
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
  }, [cancelPendingFocus, changePaneFindThreadId, focusPanelWhenMounted, navSearchRef]);

  return {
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
  };
}
