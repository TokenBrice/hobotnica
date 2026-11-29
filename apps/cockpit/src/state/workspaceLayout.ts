export type SpatialPreset = "solo" | "fleet" | "inspect" | "compare" | "visual-compare";

export type HalfTileMode = "orchestrate" | "inspect";

export const MIN_MAIN_WIDTH_PX = 480;
export const SIDEBAR_OVERLAY_BREAKPOINT_PX = 768;
export const RIGHT_PANEL_OVERLAY_BREAKPOINT_PX = 992;
export const HALF_TILE_BREAKPOINT_PX = 992;
export const INSPECTOR_INLINE_WITH_NAV_BREAKPOINT_PX = 1120;
export const FOUR_ZONE_INSPECT_BREAKPOINT_PX = 1680;
export const VISUAL_COMPARE_SIDE_BREAKPOINT_PX = 1280;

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

const MEDIUM_NAV_TRACK = "minmax(224px, 252px)";
const WIDE_NAV_TRACK = "minmax(236px, 268px)";
const MAIN_INLINE_RIGHT_TRACK = `minmax(${MIN_MAIN_WIDTH_PX}px, 1fr)`;
const FLEET_TRACK = "minmax(276px, 320px)";
const INSPECTOR_THREE_ZONE_TRACK = "clamp(340px, 34vw, 500px)";
const INSPECTOR_FOUR_ZONE_TRACK = "minmax(340px, min(500px, 30vw))";
const VISUAL_COMPARE_TRACK = "minmax(0, 1.25fr)";

export interface SpatialLayoutInput {
  readonly viewportWidth: number;
  readonly hasActiveThread: boolean;
  readonly fleetVisible: boolean;
  readonly hasInspectedChild: boolean;
  readonly compareOpen: boolean;
  readonly visualCompareOpen?: boolean;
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
  readonly showRightColumn: boolean;
  readonly showCompare: boolean;
  /** "side" mounts the studio as its own grid track; "stacked" renders it above the Composer. */
  readonly visualCompare: "off" | "side" | "stacked";
  readonly rightPanelAsOverlay: boolean;
  readonly gridTemplateColumns: string;
}

export type SpatialLayoutOutput = SpatialLayoutState;

export function resolveSpatialGridPreset(input: SpatialLayoutInput): SpatialLayoutState {
  const sidebarCollapsed = input.sidebarCollapsed === true;
  const canShowNavInline = input.viewportWidth >= SIDEBAR_OVERLAY_BREAKPOINT_PX;
  const showNavInline = canShowNavInline && !sidebarCollapsed;
  const showNavOverlay = !showNavInline && input.navOverlayOpen;
  const isHalfTile = input.viewportWidth <= RIGHT_PANEL_OVERLAY_BREAKPOINT_PX;
  // Auto-overlay Inspector when inline nav + Inspector would squeeze the main stream below 480px.
  const inspectorNeedsOverlay =
    !isHalfTile &&
    showNavInline &&
    input.hasActiveThread &&
    input.hasInspectedChild &&
    !input.compareOpen &&
    input.viewportWidth < INSPECTOR_INLINE_WITH_NAV_BREAKPOINT_PX;
  const rightPanelAsOverlay = isHalfTile || inspectorNeedsOverlay;

  const navTrack = isHalfTile ? MEDIUM_NAV_TRACK : WIDE_NAV_TRACK;
  const withNav = (tracks: string) => (showNavInline ? `${navTrack} ${tracks}` : tracks);

  if (input.visualCompareOpen === true && input.hasActiveThread) {
    const side = input.viewportWidth >= VISUAL_COMPARE_SIDE_BREAKPOINT_PX;
    return {
      preset: "visual-compare",
      isHalfTile,
      showNavInline,
      showNavOverlay,
      showStream: true,
      showFleet: false,
      showInspector: false,
      showRightColumn: false,
      showCompare: false,
      visualCompare: side ? "side" : "stacked",
      rightPanelAsOverlay: false,
      gridTemplateColumns: withNav(
        side ? `${MAIN_INLINE_RIGHT_TRACK} ${VISUAL_COMPARE_TRACK}` : "minmax(0, 1fr)",
      ),
    };
  }

  if (input.compareOpen && input.hasActiveThread) {
    return {
      preset: "compare",
      isHalfTile,
      showNavInline,
      showNavOverlay,
      showStream: false,
      showFleet: false,
      showInspector: false,
      showRightColumn: false,
      showCompare: true,
      visualCompare: "off",
      rightPanelAsOverlay: isHalfTile,
      gridTemplateColumns: withNav("minmax(0, 1fr)"),
    };
  }

  if (rightPanelAsOverlay) {
    const showInspector = inspectorNeedsOverlay
      ? true
      : input.hasActiveThread && input.hasInspectedChild && input.halfTileMode === "inspect";
    const showFleet = !showInspector && input.hasActiveThread && input.fleetVisible;
    const preset: SpatialPreset = showInspector ? "inspect" : showFleet ? "fleet" : "solo";

    return {
      preset,
      isHalfTile,
      showNavInline,
      showNavOverlay,
      showStream: true,
      showFleet,
      showInspector,
      showRightColumn: showFleet || showInspector,
      showCompare: false,
      visualCompare: "off",
      rightPanelAsOverlay: true,
      gridTemplateColumns: withNav("minmax(0, 1fr)"),
    };
  }

  if (input.hasInspectedChild && input.hasActiveThread) {
    const showFleet = input.fleetVisible && input.viewportWidth >= FOUR_ZONE_INSPECT_BREAKPOINT_PX;
    const mainAndRight = showFleet
      ? `${MAIN_INLINE_RIGHT_TRACK} ${FLEET_TRACK} ${INSPECTOR_FOUR_ZONE_TRACK}`
      : `${MAIN_INLINE_RIGHT_TRACK} ${INSPECTOR_THREE_ZONE_TRACK}`;

    return {
      preset: "inspect",
      isHalfTile: false,
      showNavInline,
      showNavOverlay,
      showStream: true,
      showFleet,
      showInspector: true,
      showRightColumn: true,
      showCompare: false,
      visualCompare: "off",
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
      showRightColumn: true,
      showCompare: false,
      visualCompare: "off",
      rightPanelAsOverlay: false,
      gridTemplateColumns: withNav(`${MAIN_INLINE_RIGHT_TRACK} ${FLEET_TRACK}`),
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
    showRightColumn: false,
    showCompare: false,
    visualCompare: "off",
    rightPanelAsOverlay: false,
    gridTemplateColumns: withNav("minmax(0, 1fr)"),
  };
}
