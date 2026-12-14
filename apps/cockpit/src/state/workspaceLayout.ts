import type { ChatWorkspace, PaneId } from "./chatWorkspace.ts";
export type SpatialPreset = "solo" | "fleet" | "inspect" | "compare";

export type HalfTileMode = "orchestrate" | "inspect";

export const MIN_MAIN_WIDTH_PX = 480;
export const RIGHT_PANEL_OVERLAY_BREAKPOINT_PX = 992;
export const HALF_TILE_BREAKPOINT_PX = 992;
/** Half-tile widths overlay the nav rail by default so the stream keeps the whole workspace. */
const SIDEBAR_OVERLAY_BREAKPOINT_PX = HALF_TILE_BREAKPOINT_PX + 1;
/** Below this width an inline nav rail plus the Stage would squeeze the stream, so the Stage overlays. */
export const SYNAPSE_STAGE_WITH_NAV_MIN_PX = 1200;
/** Below this width the 44px topbar folds the host into the runtime popover. */
export const TOPBAR_COMPACT_BREAKPOINT_PX = 1100;

export function readViewportWidth(): number {
  if (typeof globalThis.window === "undefined") return 1440;
  const width = globalThis.window.innerWidth;
  return Number.isFinite(width) && width > 0 ? width : 1440;
}

export function readIsHalfTileViewport(): boolean {
  if (typeof globalThis.window?.innerWidth === "number") {
    return globalThis.window.innerWidth <= HALF_TILE_BREAKPOINT_PX;
  }
  return false;
}

export function resolveEffectiveFleetOpen(
  viewportWidth: number,
  fleetAgentCount: number,
  explicitOpen: boolean | undefined,
): boolean {
  return explicitOpen ?? (viewportWidth > RIGHT_PANEL_OVERLAY_BREAKPOINT_PX && fleetAgentCount > 0);
}

const NAV_TRACK = "224px";
export const NAV_SPINE_WIDTH_PX = 44;
const NAV_SPINE_TRACK = `${NAV_SPINE_WIDTH_PX}px`;
const STREAM_WITH_STAGE_TRACK = `minmax(${MIN_MAIN_WIDTH_PX}px, 1fr)`;
const SYNAPSE_STAGE_TRACK = "clamp(380px, calc(25vw + 80px), 640px)";

export interface SpatialLayoutInput {
  readonly workspace?: ChatWorkspace;
  readonly viewportWidth: number;
  readonly hasActiveThread: boolean;
  readonly fleetVisible: boolean;
  readonly hasInspectedChild: boolean;
  readonly compareOpen: boolean;
  readonly halfTileMode: HalfTileMode;
  readonly navOverlayOpen: boolean;
  readonly sidebarCollapsed?: boolean;
}

export interface SpatialLayoutState {
  readonly preset: SpatialPreset;
  readonly isHalfTile: boolean;
  readonly showNavInline: boolean;
  readonly showNavSpine: boolean;
  readonly showNavOverlay: boolean;
  readonly showStream: boolean;
  readonly showFleet: boolean;
  readonly showInspector: boolean;
  readonly showRightColumn: boolean;
  readonly showCompare: boolean;
  /** Fleet and Inspector render as a drawer; otherwise they share one inline Synapse Stage track. */
  readonly rightPanelAsOverlay: boolean;
  readonly gridTemplateColumns: string;
}

export type SpatialLayoutOutput = SpatialLayoutState;

export const PANE_GAP_PX = 8;
const PINNED_LIBRARY_PX = 256;

function paneGridWidth(count: number, minWidth = MIN_MAIN_WIDTH_PX) {
  return count * minWidth + (count + 1) * PANE_GAP_PX;
}

export function visiblePanes(workspace: ChatWorkspace, width: number): readonly PaneId[] {
  const capacity = width >= paneGridWidth(3) ? 3 : width >= paneGridWidth(2) ? 2 : 1;
  const limit = workspace.focus ? 1 : Math.min(workspace.count, capacity);
  const shown = workspace.recent.slice(0, limit);
  return workspace.order.filter((id) => shown.includes(id));
}

export function canPinLibrary(width: number, workspace: ChatWorkspace) {
  if (workspace.focus || width < SIDEBAR_OVERLAY_BREAKPOINT_PX) return false;
  const count = Math.min(workspace.order.length, workspace.count);
  return count < 2 || width >= PINNED_LIBRARY_PX + paneGridWidth(count);
}

export function splitStageWidth(
  width: number,
  workspace: ChatWorkspace,
  navInline: boolean,
  navSpine = false,
) {
  const count = Math.min(workspace.count, workspace.order.length);
  const navPx = navInline ? PINNED_LIBRARY_PX : navSpine ? NAV_SPINE_WIDTH_PX : 0;
  const remaining = width - navPx - paneGridWidth(count, 560);
  return count > 1 && remaining >= 380 ? Math.min(remaining, 600) : 0;
}

export function resolveSpatialGridPreset(input: SpatialLayoutInput): SpatialLayoutState {
  const ws = input.workspace;
  const quiet = ws?.focus === true;
  const multi = !quiet && ws !== undefined && ws.order.length > 1;
  const sidebarCollapsed = multi ? !ws.libraryPinned : input.sidebarCollapsed === true;
  const isHalfTile = input.viewportWidth <= HALF_TILE_BREAKPOINT_PX;
  const canShowNavInline = input.viewportWidth >= SIDEBAR_OVERLAY_BREAKPOINT_PX;
  const canPin = !ws || canPinLibrary(input.viewportWidth, ws);
  const showNavInline = canShowNavInline && !sidebarCollapsed && canPin && !input.navOverlayOpen;
  const showNavSpine =
    !showNavInline && !isHalfTile && !quiet && sidebarCollapsed && canPin && !input.navOverlayOpen;
  const showNavOverlay = !showNavInline && input.navOverlayOpen;
  const pinnedWidth =
    multi && ws.stagePinned
      ? splitStageWidth(input.viewportWidth, ws, showNavInline, showNavSpine)
      : 0;
  const rightPanelAsOverlay = multi
    ? pinnedWidth === 0
    : isHalfTile || (showNavInline && input.viewportWidth < SYNAPSE_STAGE_WITH_NAV_MIN_PX);
  const withNav = (tracks: string) =>
    showNavInline
      ? `${multi ? `${PINNED_LIBRARY_PX}px` : NAV_TRACK} ${tracks}`
      : showNavSpine
        ? `${NAV_SPINE_TRACK} ${tracks}`
        : tracks;
  const base = { isHalfTile, showNavInline, showNavSpine, showNavOverlay } as const;

  if (input.compareOpen && input.hasActiveThread) {
    return {
      ...base,
      preset: "compare",
      showStream: false,
      showFleet: false,
      showInspector: false,
      showRightColumn: false,
      showCompare: true,
      rightPanelAsOverlay: isHalfTile,
      gridTemplateColumns: withNav("minmax(0, 1fr)"),
    };
  }

  // Half-tile Inspect mode trades the stream for the Inspector; wider drawers follow selection.
  const showInspector =
    input.hasActiveThread &&
    (!quiet || ws.focusStageOpen === true) &&
    input.hasInspectedChild &&
    (!isHalfTile || input.halfTileMode === "inspect");
  const showFleet =
    input.hasActiveThread &&
    (quiet ? ws.focusFleetOpen : multi ? ws.fleetDrawer : input.fleetVisible) === true &&
    !(rightPanelAsOverlay && showInspector);
  const preset: SpatialPreset = showInspector ? "inspect" : showFleet ? "fleet" : "solo";
  const showRightColumn = showFleet || showInspector;
  const stageInline = showRightColumn && !rightPanelAsOverlay;

  return {
    ...base,
    preset,
    showStream: true,
    showFleet,
    showInspector,
    showRightColumn,
    showCompare: false,
    rightPanelAsOverlay,
    gridTemplateColumns: withNav(
      stageInline
        ? `${STREAM_WITH_STAGE_TRACK} ${pinnedWidth > 0 ? `${pinnedWidth}px` : SYNAPSE_STAGE_TRACK}`
        : "minmax(0, 1fr)",
    ),
  };
}

export interface SynapseRightPanels {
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
export function resolveSynapseRightPanels(
  layout: SpatialLayoutState,
  onSynapseWithThread: boolean,
): SynapseRightPanels {
  if (!onSynapseWithThread || !layout.showRightColumn) return NO_SYNAPSE_PANELS;
  if (!layout.rightPanelAsOverlay) {
    return { inlineStage: true, overlayFleet: false, overlayInspector: false };
  }
  return {
    inlineStage: false,
    overlayFleet: layout.showFleet && !layout.showInspector,
    overlayInspector: layout.showInspector,
  };
}

/** The compact live monitor stands in for a Stage that has no room inline and is not open as a drawer. */
export function resolveCompactMonitorVisible(
  viewportWidth: number,
  onSynapseWithThread: boolean,
  panels: SynapseRightPanels,
): boolean {
  return (
    onSynapseWithThread &&
    viewportWidth < SYNAPSE_STAGE_WITH_NAV_MIN_PX &&
    !panels.inlineStage &&
    !panels.overlayFleet &&
    !panels.overlayInspector
  );
}
