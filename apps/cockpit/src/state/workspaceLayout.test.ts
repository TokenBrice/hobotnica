import { describe, expect, it } from "vite-plus/test";

import {
  HALF_TILE_BREAKPOINT_PX,
  RIGHT_PANEL_OVERLAY_BREAKPOINT_PX,
  SIDEBAR_OVERLAY_BREAKPOINT_PX,
  readViewportWidth,
  resolveEffectiveFleetOpen,
  resolveSpatialGridPreset,
  type SpatialLayoutInput,
  type SpatialLayoutState,
} from "./workspaceLayout.ts";

function countInlineZones(layout: SpatialLayoutState): number {
  const inlineRightZones = layout.rightPanelAsOverlay
    ? 0
    : Number(layout.showFleet) + Number(layout.showInspector);
  return (
    Number(layout.showNavInline) +
    Number(layout.showStream) +
    Number(layout.showCompare) +
    inlineRightZones
  );
}

function countCssGridTracks(template: string): number {
  // Match top-level whitespace-separated tokens (respecting parentheses inside minmax(...)).
  let depth = 0;
  let tracks = 0;
  let inToken = false;
  for (const ch of template.trim()) {
    if (ch === "(") {
      depth += 1;
      inToken = true;
    } else if (ch === ")") {
      depth -= 1;
    } else if (/\s/u.test(ch) && depth === 0) {
      if (inToken) {
        tracks += 1;
        inToken = false;
      }
    } else {
      inToken = true;
    }
  }
  if (inToken) tracks += 1;
  return tracks;
}

describe("workspaceLayout", () => {
  it("exports the v1.2 two-threshold breakpoints and HALF_TILE_BREAKPOINT_PX alias", () => {
    expect(SIDEBAR_OVERLAY_BREAKPOINT_PX).toBe(768);
    expect(RIGHT_PANEL_OVERLAY_BREAKPOINT_PX).toBe(980);
    expect(HALF_TILE_BREAKPOINT_PX).toBe(980);
  });

  it("renders nav and right panels as overlays below 768px (750px) so chat is never squeezed", () => {
    const base: SpatialLayoutInput = {
      viewportWidth: 750,
      hasActiveThread: true,
      fleetVisible: false,
      hasInspectedChild: false,
      compareOpen: false,
      halfTileMode: "orchestrate",
      navOverlayOpen: false,
    };

    const solo = resolveSpatialGridPreset(base);
    expect(solo).toEqual({
      preset: "solo",
      isHalfTile: true,
      showNavInline: false,
      showNavOverlay: false,
      showStream: true,
      showFleet: false,
      showInspector: false,
      showCompare: false,
      rightPanelAsOverlay: true,
      gridTemplateColumns: "minmax(0, 1fr)",
    });

    const fleetOverlay = resolveSpatialGridPreset({
      ...base,
      fleetVisible: true,
      navOverlayOpen: true,
    });
    expect(fleetOverlay.preset).toBe("fleet");
    expect(fleetOverlay.showNavInline).toBe(false);
    expect(fleetOverlay.showNavOverlay).toBe(true);
    expect(fleetOverlay.showStream).toBe(true);
    expect(fleetOverlay.showFleet).toBe(true);
    expect(fleetOverlay.rightPanelAsOverlay).toBe(true);
    expect(fleetOverlay.gridTemplateColumns).toBe("minmax(0, 1fr)");

    const inspectOverlay = resolveSpatialGridPreset({
      ...base,
      fleetVisible: true,
      hasInspectedChild: true,
      halfTileMode: "inspect",
    });
    expect(inspectOverlay.preset).toBe("inspect");
    expect(inspectOverlay.showStream).toBe(true);
    expect(inspectOverlay.showFleet).toBe(false);
    expect(inspectOverlay.showInspector).toBe(true);
    expect(inspectOverlay.rightPanelAsOverlay).toBe(true);
    expect(inspectOverlay.gridTemplateColumns).toBe("minmax(0, 1fr)");

    const compare = resolveSpatialGridPreset({ ...base, compareOpen: true });
    expect(compare.preset).toBe("compare");
    expect(compare.showNavInline).toBe(false);
    expect(compare.showCompare).toBe(true);
    expect(compare.gridTemplateColumns).toBe("minmax(0, 1fr)");
  });

  it("keeps sidebar inline (collapsible) and right panel as overlay in 768px..980px band (900px)", () => {
    const base: SpatialLayoutInput = {
      viewportWidth: 900,
      hasActiveThread: true,
      fleetVisible: true,
      hasInspectedChild: false,
      compareOpen: false,
      halfTileMode: "orchestrate",
      navOverlayOpen: false,
    };

    const expandedSidebar = resolveSpatialGridPreset(base);
    expect(expandedSidebar.preset).toBe("fleet");
    expect(expandedSidebar.showNavInline).toBe(true);
    expect(expandedSidebar.showNavOverlay).toBe(false);
    expect(expandedSidebar.showStream).toBe(true);
    expect(expandedSidebar.showFleet).toBe(true);
    expect(expandedSidebar.rightPanelAsOverlay).toBe(true);
    expect(expandedSidebar.gridTemplateColumns).toBe("minmax(224px, 252px) minmax(0, 1fr)");

    const collapsedSidebar = resolveSpatialGridPreset({
      ...base,
      sidebarCollapsed: true,
      navOverlayOpen: true,
    });
    expect(collapsedSidebar.showNavInline).toBe(false);
    expect(collapsedSidebar.showNavOverlay).toBe(true);
    expect(collapsedSidebar.rightPanelAsOverlay).toBe(true);
    expect(collapsedSidebar.gridTemplateColumns).toBe("minmax(0, 1fr)");

    const compareInlineNav = resolveSpatialGridPreset({ ...base, compareOpen: true });
    expect(compareInlineNav.preset).toBe("compare");
    expect(compareInlineNav.showNavInline).toBe(true);
    expect(compareInlineNav.showCompare).toBe(true);
    expect(compareInlineNav.gridTemplateColumns).toBe("minmax(224px, 252px) minmax(0, 1fr)");
  });

  it("renders inline right panels above 980px across 1250px, 1920px, and 2508px with collapsible sidebar", () => {
    const base1250: SpatialLayoutInput = {
      viewportWidth: 1250,
      hasActiveThread: true,
      fleetVisible: false,
      hasInspectedChild: false,
      compareOpen: false,
      halfTileMode: "orchestrate",
      navOverlayOpen: false,
    };

    const solo1250 = resolveSpatialGridPreset(base1250);
    expect(solo1250).toEqual({
      preset: "solo",
      isHalfTile: false,
      showNavInline: true,
      showNavOverlay: false,
      showStream: true,
      showFleet: false,
      showInspector: false,
      showCompare: false,
      rightPanelAsOverlay: false,
      gridTemplateColumns: "minmax(236px, 268px) minmax(0, 1fr)",
    });

    const fleet1250 = resolveSpatialGridPreset({ ...base1250, fleetVisible: true });
    expect(fleet1250.preset).toBe("fleet");
    expect(fleet1250.showNavInline).toBe(true);
    expect(fleet1250.showFleet).toBe(true);
    expect(fleet1250.rightPanelAsOverlay).toBe(false);
    expect(fleet1250.gridTemplateColumns).toBe(
      "minmax(236px, 268px) minmax(0, 1fr) minmax(280px, 340px)",
    );

    const inspect1250 = resolveSpatialGridPreset({
      ...base1250,
      fleetVisible: true,
      hasInspectedChild: true,
    });
    expect(inspect1250.preset).toBe("inspect");
    expect(inspect1250.showNavInline).toBe(true);
    expect(inspect1250.showStream).toBe(true);
    expect(inspect1250.showFleet).toBe(false);
    expect(inspect1250.showInspector).toBe(true);
    expect(inspect1250.rightPanelAsOverlay).toBe(false);
    expect(inspect1250.gridTemplateColumns).toBe(
      "minmax(236px, 268px) minmax(0, 1fr) minmax(340px, 44%)",
    );

    const inspect1250Collapsed = resolveSpatialGridPreset({
      ...base1250,
      hasInspectedChild: true,
      sidebarCollapsed: true,
    });
    expect(inspect1250Collapsed.showNavInline).toBe(false);
    expect(inspect1250Collapsed.gridTemplateColumns).toBe("minmax(0, 1fr) minmax(340px, 44%)");

    // 1920px and 2508px support all 4 zones simultaneously when Fleet + Inspector are both open.
    for (const width of [1920, 2508]) {
      const fourZone = resolveSpatialGridPreset({
        ...base1250,
        viewportWidth: width,
        fleetVisible: true,
        hasInspectedChild: true,
      });
      expect(fourZone.preset).toBe("inspect");
      expect(fourZone.showNavInline).toBe(true);
      expect(fourZone.showStream).toBe(true);
      expect(fourZone.showFleet).toBe(true);
      expect(fourZone.showInspector).toBe(true);
      expect(fourZone.rightPanelAsOverlay).toBe(false);
      expect(fourZone.gridTemplateColumns).toBe(
        "minmax(236px, 268px) minmax(0, 1fr) minmax(280px, 340px) minmax(340px, 36%)",
      );

      const compareWide = resolveSpatialGridPreset({
        ...base1250,
        viewportWidth: width,
        compareOpen: true,
      });
      expect(compareWide.preset).toBe("compare");
      expect(compareWide.showNavInline).toBe(true);
      expect(compareWide.showCompare).toBe(true);
      expect(compareWide.gridTemplateColumns).toBe("minmax(236px, 268px) minmax(0, 1fr)");

      const compareCollapsed = resolveSpatialGridPreset({
        ...base1250,
        viewportWidth: width,
        compareOpen: true,
        sidebarCollapsed: true,
      });
      expect(compareCollapsed.showNavInline).toBe(false);
      expect(compareCollapsed.gridTemplateColumns).toBe("minmax(0, 1fr)");
    }
  });

  it("keeps grid track counts equal to visible inline zones across all input combinations", () => {
    const widths = [640, 750, 767, 768, 900, 980, 981, 1250, 1440, 1599, 1600, 1920, 2508];
    const booleans = [false, true];
    const modes: ReadonlyArray<"orchestrate" | "inspect"> = ["orchestrate", "inspect"];

    for (const viewportWidth of widths) {
      for (const hasActiveThread of booleans) {
        for (const fleetVisible of booleans) {
          for (const hasInspectedChild of booleans) {
            for (const compareOpen of booleans) {
              for (const halfTileMode of modes) {
                for (const navOverlayOpen of booleans) {
                  for (const sidebarCollapsed of booleans) {
                    const state = resolveSpatialGridPreset({
                      viewportWidth,
                      hasActiveThread,
                      fleetVisible,
                      hasInspectedChild,
                      compareOpen,
                      halfTileMode,
                      navOverlayOpen,
                      sidebarCollapsed,
                    });
                    expect(countCssGridTracks(state.gridTemplateColumns)).toBe(
                      countInlineZones(state),
                    );
                    if (!hasActiveThread) {
                      expect(state.showFleet).toBe(false);
                      expect(state.showInspector).toBe(false);
                      expect(state.showCompare).toBe(false);
                      expect(state.showStream).toBe(true);
                    }
                  }
                }
              }
            }
          }
        }
      }
    }
  });

  it("resolveEffectiveFleetOpen shares one default visibility rule across overlay and desktop breakpoints", () => {
    // At <= 980px, Fleet stays closed by default even when agents are active unless explicitly opened.
    expect(resolveEffectiveFleetOpen(900, 2, undefined)).toBe(false);
    expect(resolveEffectiveFleetOpen(980, 2, undefined)).toBe(false);
    expect(resolveEffectiveFleetOpen(900, 2, true)).toBe(true);
    expect(resolveEffectiveFleetOpen(900, 2, false)).toBe(false);

    // Above 980px, Fleet auto-opens only when at least one agent exists, and respects explicit overrides.
    expect(resolveEffectiveFleetOpen(981, 0, undefined)).toBe(false);
    expect(resolveEffectiveFleetOpen(981, 1, undefined)).toBe(true);
    expect(resolveEffectiveFleetOpen(1280, 3, undefined)).toBe(true);
    expect(resolveEffectiveFleetOpen(1280, 3, false)).toBe(false);
    expect(resolveEffectiveFleetOpen(1280, 0, true)).toBe(true);

    expect(readViewportWidth()).toBeGreaterThan(0);
  });
});
