import { useCockpitStore, type CockpitStoreState } from "./cockpitStore.ts";
import { selectThreadFleet } from "./fleetReducer.ts";
import {
  canPinLibrary,
  readViewportWidth,
  resolveEffectiveFleetOpen,
  resolveSpatialGridPreset,
  resolveSynapseRightPanels,
} from "./workspaceLayout.ts";

export function resolveCurrentSynapsePanels(state: CockpitStoreState, viewportWidth: number) {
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
    workspace: state.workspace,
    fleetVisible,
    hasInspectedChild: state.inspectedChild.target !== null,
    compareOpen: state.compareOpen,
    halfTileMode: state.halfTileMode,
    navOverlayOpen: state.navOverlayOpen,
    sidebarCollapsed: state.uiPrefs.sidebarCollapsed ?? false,
  });
  const panels = resolveSynapseRightPanels(
    layout,
    state.activeLens === "synapse" && threadId !== null,
  );
  return { layout, fleetVisible: layout.showFleet, panels };
}

export function toggleThreadLibrary(state: CockpitStoreState) {
  const canPin = canPinLibrary(readViewportWidth(), state.workspace);
  if (state.navOverlayOpen) state.setNavOverlayOpen(false);
  else if (state.activeLens !== "synapse") {
    state.setActiveLens("synapse");
    if (canPin) state.setSidebarCollapsed(false);
    else state.setNavOverlayOpen(true);
  } else if (canPin) state.toggleSidebarCollapsed();
  else state.setNavOverlayOpen(true);
}

/** Returns true when the newly opened Fleet should receive keyboard focus. */
export function toggleFleetPanel(state: CockpitStoreState): boolean {
  const id = state.activeThreadId;
  if (id === null) return false;
  const returning = state.activeLens !== "synapse";
  if (returning) state.setActiveLens("synapse");
  const { panels } = resolveCurrentSynapsePanels(useCockpitStore.getState(), readViewportWidth());
  if (!returning && (panels.inlineStage || panels.overlayFleet)) {
    state.setFleetRailOpen(id, false);
    if (panels.inlineStage) state.inspectSubagent(null);
    return false;
  }
  if (panels.overlayInspector || (state.inspectedChild.target && state.workspace.focus)) {
    state.inspectSubagent(null);
    if (state.halfTileMode === "inspect") state.setHalfTileMode("orchestrate");
  }
  state.setFleetRailOpen(id, true);
  return true;
}

/** Escape in Focus closes the Focus panel on screen, Inspector first; false when none is visible. */
export function dismissFocusPanel(state: CockpitStoreState): boolean {
  const id = state.activeThreadId;
  if (!state.workspace.focus || id === null) return false;
  const { layout } = resolveCurrentSynapsePanels(state, readViewportWidth());
  if (layout.showInspector) state.inspectSubagent(null);
  else if (layout.showFleet) state.setFleetRailOpen(id, false);
  else return false;
  return true;
}
