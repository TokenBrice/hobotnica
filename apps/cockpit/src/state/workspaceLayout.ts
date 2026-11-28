export type SpatialPreset = "solo" | "fleet" | "inspect" | "compare";

export type HalfTileMode = "orchestrate" | "inspect";

export const SIDEBAR_OVERLAY_BREAKPOINT_PX = 768;
export const RIGHT_PANEL_OVERLAY_BREAKPOINT_PX = 980;
export const HALF_TILE_BREAKPOINT_PX = RIGHT_PANEL_OVERLAY_BREAKPOINT_PX;

export function readViewportWidth(): number {
  if (typeof globalThis.window === "undefined") return 1440;
  const width = globalThis.window.innerWidth;
  return Number.isFinite(width) && width > 0 ? width : 1440;
}

export function resolveEffectiveFleetOpen(
  viewportWidth: number,
  fleetAgentCount: number,
  explicitOpen: boolean | undefined,
): boolean {
  return explicitOpen ?? (viewportWidth > RIGHT_PANEL_OVERLAY_BREAKPOINT_PX && fleetAgentCount > 0);
}

const FOUR_ZONE_INSPECT_BREAKPOINT_PX = 1600;
const MEDIUM_NAV_TRACK = "minmax(224px, 252px)";
const WIDE_NAV_TRACK = "minmax(236px, 268px)";
const FLEET_TRACK = "minmax(280px, 340px)";
const INSPECTOR_THREE_ZONE_TRACK = "minmax(340px, 44%)";
const INSPECTOR_FOUR_ZONE_TRACK = "minmax(340px, 36%)";

export interface SpatialLayoutInput {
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
  readonly showNavOverlay: boolean;
  readonly showStream: boolean;
  readonly showFleet: boolean;
  readonly showInspector: boolean;
  readonly showCompare: boolean;
  readonly rightPanelAsOverlay: boolean;
  readonly gridTemplateColumns: string;
}

export type SpatialLayoutOutput = SpatialLayoutState;

export function resolveSpatialGridPreset(input: SpatialLayoutInput): SpatialLayoutState {
  const sidebarCollapsed = input.sidebarCollapsed === true;
  const canShowNavInline = input.viewportWidth >= SIDEBAR_OVERLAY_BREAKPOINT_PX;
  const showNavInline = canShowNavInline && !sidebarCollapsed;
  const showNavOverlay = !showNavInline && input.navOverlayOpen;
  const rightPanelAsOverlay = input.viewportWidth <= RIGHT_PANEL_OVERLAY_BREAKPOINT_PX;
  const isHalfTile = rightPanelAsOverlay;

  const navTrack = rightPanelAsOverlay ? MEDIUM_NAV_TRACK : WIDE_NAV_TRACK;
  const withNav = (tracks: string) => (showNavInline ? `${navTrack} ${tracks}` : tracks);

  if (input.compareOpen && input.hasActiveThread) {
    return {
      preset: "compare",
      isHalfTile,
      showNavInline,
      showNavOverlay,
      showStream: false,
      showFleet: false,
      showInspector: false,
      showCompare: true,
      rightPanelAsOverlay,
      gridTemplateColumns: withNav("minmax(0, 1fr)"),
    };
  }

  if (rightPanelAsOverlay) {
    const showInspector =
      input.hasActiveThread && input.hasInspectedChild && input.halfTileMode === "inspect";
    const showFleet = !showInspector && input.hasActiveThread && input.fleetVisible;
    const preset: SpatialPreset = showInspector ? "inspect" : showFleet ? "fleet" : "solo";

    return {
      preset,
      isHalfTile: true,
      showNavInline,
      showNavOverlay,
      showStream: true,
      showFleet,
      showInspector,
      showCompare: false,
      rightPanelAsOverlay: true,
      gridTemplateColumns: withNav("minmax(0, 1fr)"),
    };
  }

  if (input.hasInspectedChild && input.hasActiveThread) {
    const showFleet = input.fleetVisible && input.viewportWidth >= FOUR_ZONE_INSPECT_BREAKPOINT_PX;
    const mainAndRight = showFleet
      ? `minmax(0, 1fr) ${FLEET_TRACK} ${INSPECTOR_FOUR_ZONE_TRACK}`
      : `minmax(0, 1fr) ${INSPECTOR_THREE_ZONE_TRACK}`;

    return {
      preset: "inspect",
      isHalfTile: false,
      showNavInline,
      showNavOverlay,
      showStream: true,
      showFleet,
      showInspector: true,
      showCompare: false,
      rightPanelAsOverlay: false,
      gridTemplateColumns: withNav(mainAndRight),
    };
  }

  if (input.fleetVisible && input.hasActiveThread) {
    return {
      preset: "fleet",
      isHalfTile: false,
      showNavInline,
      showNavOverlay,
      showStream: true,
      showFleet: true,
      showInspector: false,
      showCompare: false,
      rightPanelAsOverlay: false,
      gridTemplateColumns: withNav(`minmax(0, 1fr) ${FLEET_TRACK}`),
    };
  }

  return {
    preset: "solo",
    isHalfTile: false,
    showNavInline,
    showNavOverlay,
    showStream: true,
    showFleet: false,
    showInspector: false,
    showCompare: false,
    rightPanelAsOverlay: false,
    gridTemplateColumns: withNav("minmax(0, 1fr)"),
  };
}
