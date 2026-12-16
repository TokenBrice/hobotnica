import { soloWorkspace } from "./chatWorkspace.ts";
import { describe, expect, it } from "vite-plus/test";

import {
  DEFAULT_SPLIT_RATIOS,
  HALF_TILE_BREAKPOINT_PX,
  MIN_MAIN_WIDTH_PX,
  NAV_SPINE_WIDTH_PX,
  RIGHT_PANEL_OVERLAY_BREAKPOINT_PX,
  adjustSplitRatios,
  canPinLibrary,
  SYNAPSE_STAGE_WITH_NAV_MIN_PX,
  TOPBAR_COMPACT_BREAKPOINT_PX,
  readViewportWidth,
  resolveCompactMonitorVisible,
  resolveEffectiveFleetOpen,
  resolveSpatialGridPreset,
  resolveSynapseRightPanels,
  splitGridTemplateColumns,
  type SpatialLayoutInput,
  type SpatialLayoutState,
} from "./workspaceLayout.ts";

// Fleet and Inspector share one inline Synapse Stage track.
function countInlineZones(layout: SpatialLayoutState): number {
  const inlineRightZones = layout.rightPanelAsOverlay ? 0 : Number(layout.showRightColumn);
  return (
    Number(layout.showNavInline || layout.showNavSpine) +
    Number(layout.showStream) +
    Number(layout.showCompare) +
    inlineRightZones
  );
}

function splitCssGridTracks(template: string): string[] {
  const tracks: string[] = [];
  let depth = 0;
  let start = -1;
  const trimmed = template.trim();
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!;
    if (ch === "(") {
      if (start === -1) start = i;
      depth += 1;
    } else if (ch === ")") {
      depth -= 1;
    } else if (/\s/u.test(ch) && depth === 0) {
      if (start !== -1) {
        tracks.push(trimmed.slice(start, i));
        start = -1;
      }
    } else if (start === -1) {
      start = i;
    }
  }
  if (start !== -1) tracks.push(trimmed.slice(start));
  return tracks;
}

function countCssGridTracks(template: string): number {
  return splitCssGridTracks(template).length;
}

function evalCssLength(expr: string, viewportWidth: number): number {
  const trimmed = expr.trim();
  if (trimmed === "0") return 0;
  if (trimmed.endsWith("px")) return Number(trimmed.slice(0, -2));
  if (trimmed.endsWith("vw")) return (Number(trimmed.slice(0, -2)) / 100) * viewportWidth;
  if (trimmed.endsWith("%")) return (Number(trimmed.slice(0, -1)) / 100) * viewportWidth;
  if (trimmed.startsWith("calc(") && trimmed.endsWith(")")) {
    return trimmed
      .slice(5, -1)
      .split("+")
      .reduce((sum, term) => sum + evalCssLength(term, viewportWidth), 0);
  }
  if (trimmed.startsWith("min(") && trimmed.endsWith(")")) {
    const args = splitTopLevelArgs(trimmed.slice(4, -1));
    return Math.min(...args.map((arg) => evalCssLength(arg, viewportWidth)));
  }
  if (trimmed.startsWith("clamp(") && trimmed.endsWith(")")) {
    const [minExpr, prefExpr, maxExpr] = splitTopLevelArgs(trimmed.slice(6, -1));
    const minVal = evalCssLength(minExpr!, viewportWidth);
    const prefVal = evalCssLength(prefExpr!, viewportWidth);
    const maxVal = evalCssLength(maxExpr!, viewportWidth);
    return Math.max(minVal, Math.min(prefVal, maxVal));
  }
  throw new Error(`Unsupported CSS length expression: ${expr}`);
}

function splitTopLevelArgs(body: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i]!;
    if (ch === "(") depth += 1;
    else if (ch === ")") depth -= 1;
    else if (ch === "," && depth === 0) {
      parts.push(body.slice(start, i).trim());
      start = i + 1;
    }
  }
  parts.push(body.slice(start).trim());
  return parts;
}

function resolveTrackWidthsPx(layout: SpatialLayoutState, viewportWidth: number): number[] {
  const tracks = splitCssGridTracks(layout.gridTemplateColumns);
  const parsed = tracks.map((track) => {
    if (track.startsWith("minmax(") && track.endsWith(")")) {
      const [minArg, maxArg] = splitTopLevelArgs(track.slice(7, -1));
      const min = evalCssLength(minArg!, viewportWidth);
      if (maxArg!.trim().endsWith("fr")) {
        return { min, max: Number.POSITIVE_INFINITY, isFr: true };
      }
      const max = Math.max(min, evalCssLength(maxArg!, viewportWidth));
      return { min, max, isFr: false };
    }
    const fixed = evalCssLength(track, viewportWidth);
    return { min: fixed, max: fixed, isFr: false };
  });

  // CSS Grid track sizing: start at min, grow non-fr tracks up to max within free space, then give remainder to 1fr.
  const sizes = parsed.map((t) => t.min);
  let remaining = Math.max(0, viewportWidth - sizes.reduce((sum, v) => sum + v, 0));

  const growable = parsed
    .map((track, idx) => ({ track, idx }))
    .filter(({ track }) => !track.isFr && track.max > track.min);
  while (remaining > 0.001 && growable.length > 0) {
    const active = growable.filter(({ track, idx }) => sizes[idx]! < track.max - 0.001);
    if (active.length === 0) break;
    const share = remaining / active.length;
    let consumed = 0;
    for (const { track, idx } of active) {
      const add = Math.min(share, track.max - sizes[idx]!);
      sizes[idx] = sizes[idx]! + add;
      consumed += add;
    }
    remaining -= consumed;
    if (consumed <= 0.001) break;
  }

  const frIdx = parsed.findIndex((t) => t.isFr);
  if (frIdx !== -1 && remaining > 0) {
    sizes[frIdx] = sizes[frIdx]! + remaining;
  }
  return sizes;
}

function resolveMainStreamWidthPx(layout: SpatialLayoutState, viewportWidth: number): number {
  return resolveTrackWidthsPx(layout, viewportWidth)[
    layout.showNavInline || layout.showNavSpine ? 1 : 0
  ]!;
}

function resolveTotalGridWidthPx(layout: SpatialLayoutState, viewportWidth: number): number {
  const tracks = splitCssGridTracks(layout.gridTemplateColumns);
  const parsed = tracks.map((track) => {
    if (track.startsWith("minmax(") && track.endsWith(")")) {
      const [minArg, maxArg] = splitTopLevelArgs(track.slice(7, -1));
      const min = evalCssLength(minArg!, viewportWidth);
      if (maxArg!.trim().endsWith("fr")) {
        return { min, max: Number.POSITIVE_INFINITY, isFr: true };
      }
      const max = Math.max(min, evalCssLength(maxArg!, viewportWidth));
      return { min, max, isFr: false };
    }
    const fixed = evalCssLength(track, viewportWidth);
    return { min: fixed, max: fixed, isFr: false };
  });
  return parsed.reduce((sum, track) => sum + track.min, 0);
}

describe("workspaceLayout", () => {
  const base: SpatialLayoutInput = {
    viewportWidth: 1440,
    hasActiveThread: true,
    fleetVisible: false,
    hasInspectedChild: false,
    compareOpen: false,
    halfTileMode: "orchestrate",
    navOverlayOpen: false,
  };

  it("uses drawers for both Threads and Stage at half-tile widths", () => {
    expect(MIN_MAIN_WIDTH_PX).toBe(480);
    expect(RIGHT_PANEL_OVERLAY_BREAKPOINT_PX).toBe(992);
    expect(HALF_TILE_BREAKPOINT_PX).toBe(992);
    expect(canPinLibrary(992, soloWorkspace("a"))).toBe(false);
    expect(canPinLibrary(993, soloWorkspace("a"))).toBe(true);
    expect(SYNAPSE_STAGE_WITH_NAV_MIN_PX).toBe(1200);
    expect(TOPBAR_COMPACT_BREAKPOINT_PX).toBe(1100);
  });

  it("splits the full 1440px into 224 nav, 776 stream, and a 440 Stage", () => {
    const layout = resolveSpatialGridPreset({ ...base, fleetVisible: true });
    expect(layout.preset).toBe("fleet");
    expect(layout.rightPanelAsOverlay).toBe(false);
    expect(layout.gridTemplateColumns).toBe(
      "224px minmax(480px, 1fr) clamp(380px, calc(25vw + 80px), 640px)",
    );
    const [nav, stream, stage] = resolveTrackWidthsPx(layout, 1440);
    expect([nav, stream, stage]).toEqual([224, 776, 440]);
    expect(nav! + stream! + stage!).toBe(1440);

    // At 1200px the Stage bottoms out at 380px and the stream still keeps 596px.
    expect(
      resolveTrackWidthsPx(
        resolveSpatialGridPreset({ ...base, viewportWidth: 1200, fleetVisible: true }),
        1200,
      ),
    ).toEqual([224, 596, 380]);
    // Wide screens grow the Stage to its 640px cap.
    expect(
      resolveTrackWidthsPx(
        resolveSpatialGridPreset({ ...base, viewportWidth: 2508, fleetVisible: true }),
        2508,
      )[2],
    ).toBe(640);
  });

  it("overlays the nav rail and every right panel at 990px half-tile so the stream keeps the whole workspace", () => {
    const solo = resolveSpatialGridPreset({ ...base, viewportWidth: 990 });
    expect(solo).toEqual({
      preset: "solo",
      isHalfTile: true,
      showNavInline: false,
      showNavSpine: false,
      showNavOverlay: false,
      showStream: true,
      showFleet: false,
      showInspector: false,
      showRightColumn: false,
      showCompare: false,
      rightPanelAsOverlay: true,
      gridTemplateColumns: "minmax(0, 1fr)",
    });
    expect(resolveMainStreamWidthPx(solo, 990)).toBe(990);

    const navOpened = resolveSpatialGridPreset({
      ...base,
      viewportWidth: 990,
      navOverlayOpen: true,
    });
    expect(navOpened.showNavOverlay).toBe(true);
    expect(navOpened.gridTemplateColumns).toBe("minmax(0, 1fr)");

    const fleetOverlay = resolveSpatialGridPreset({
      ...base,
      viewportWidth: 900,
      fleetVisible: true,
    });
    expect(fleetOverlay.preset).toBe("fleet");
    expect(fleetOverlay.showFleet).toBe(true);
    expect(fleetOverlay.rightPanelAsOverlay).toBe(true);
    expect(fleetOverlay.gridTemplateColumns).toBe("minmax(0, 1fr)");

    // Half-tile Inspect mode swaps the drawer to the Inspector; orchestrate mode keeps Fleet.
    const orchestrate = resolveSpatialGridPreset({
      ...base,
      viewportWidth: 750,
      fleetVisible: true,
      hasInspectedChild: true,
    });
    expect(orchestrate.preset).toBe("fleet");
    expect(orchestrate.showInspector).toBe(false);
    const inspect = resolveSpatialGridPreset({
      ...base,
      viewportWidth: 750,
      fleetVisible: true,
      hasInspectedChild: true,
      halfTileMode: "inspect",
    });
    expect(inspect.preset).toBe("inspect");
    expect(inspect.showFleet).toBe(false);
    expect(inspect.showInspector).toBe(true);

    const compare = resolveSpatialGridPreset({ ...base, viewportWidth: 900, compareOpen: true });
    expect(compare.preset).toBe("compare");
    expect(compare.showNavInline).toBe(false);
    expect(compare.showRightColumn).toBe(false);
    expect(compare.gridTemplateColumns).toBe("minmax(0, 1fr)");
  });

  it("overlays the Stage below 1200px with an inline nav rail and inlines it once the nav collapses", () => {
    const withNav = resolveSpatialGridPreset({ ...base, viewportWidth: 1100, fleetVisible: true });
    expect(withNav.showNavInline).toBe(true);
    expect(withNav.rightPanelAsOverlay).toBe(true);
    expect(withNav.gridTemplateColumns).toBe("224px minmax(0, 1fr)");
    expect(resolveSynapseRightPanels(withNav, true)).toEqual({
      inlineStage: false,
      overlayFleet: true,
      overlayInspector: false,
    });

    const inspectWithNav = resolveSpatialGridPreset({
      ...base,
      viewportWidth: 1100,
      fleetVisible: true,
      hasInspectedChild: true,
    });
    expect(inspectWithNav.preset).toBe("inspect");
    expect(resolveSynapseRightPanels(inspectWithNav, true)).toEqual({
      inlineStage: false,
      overlayFleet: false,
      overlayInspector: true,
    });

    const collapsed = resolveSpatialGridPreset({
      ...base,
      viewportWidth: 1100,
      fleetVisible: true,
      hasInspectedChild: true,
      sidebarCollapsed: true,
    });
    expect(collapsed.showNavInline).toBe(false);
    expect(collapsed.showNavSpine).toBe(true);
    expect(collapsed.rightPanelAsOverlay).toBe(false);
    expect(collapsed.showFleet).toBe(true);
    expect(collapsed.showInspector).toBe(true);
    expect(collapsed.gridTemplateColumns).toBe(
      `${NAV_SPINE_WIDTH_PX}px minmax(480px, 1fr) clamp(380px, calc(25vw + 80px), 640px)`,
    );
    expect(resolveSynapseRightPanels(collapsed, true).inlineStage).toBe(true);
    // Other lenses never claim the Synapse Stage.
    expect(resolveSynapseRightPanels(collapsed, false).inlineStage).toBe(false);

    const compareWide = resolveSpatialGridPreset({
      ...base,
      viewportWidth: 1920,
      compareOpen: true,
    });
    expect(compareWide.preset).toBe("compare");
    expect(compareWide.showNavInline).toBe(true);
    expect(compareWide.showNavSpine).toBe(false);
    expect(compareWide.gridTemplateColumns).toBe("224px minmax(0, 1fr)");
  });

  it("collapses desktop nav into a 44px cybernetic spine while hiding it completely in focus and half-tile modes", () => {
    const desktopCollapsed = resolveSpatialGridPreset({
      ...base,
      viewportWidth: 1440,
      workspace: soloWorkspace("a"),
      sidebarCollapsed: true,
    });
    expect(desktopCollapsed.showNavInline).toBe(false);
    expect(desktopCollapsed.showNavSpine).toBe(true);
    expect(desktopCollapsed.showNavOverlay).toBe(false);
    expect(desktopCollapsed.gridTemplateColumns).toBe("44px minmax(0, 1fr)");
    expect(resolveTrackWidthsPx(desktopCollapsed, 1440)).toEqual([44, 1396]);

    // Focus mode drops the spine completely so the active conversation owns every pixel.
    const focusCollapsed = resolveSpatialGridPreset({
      ...base,
      viewportWidth: 1440,
      workspace: { ...soloWorkspace("a"), focus: true },
      sidebarCollapsed: true,
    });
    expect(focusCollapsed.showNavInline).toBe(false);
    expect(focusCollapsed.showNavSpine).toBe(false);
    expect(focusCollapsed.gridTemplateColumns).toBe("minmax(0, 1fr)");

    // Half-tile viewports never reserve a 44px spine track; nav remains an overlay drawer.
    const halfTileCollapsed = resolveSpatialGridPreset({
      ...base,
      viewportWidth: HALF_TILE_BREAKPOINT_PX,
      workspace: soloWorkspace("a"),
      sidebarCollapsed: true,
    });
    expect(halfTileCollapsed.showNavInline).toBe(false);
    expect(halfTileCollapsed.showNavSpine).toBe(false);
    expect(halfTileCollapsed.gridTemplateColumns).toBe("minmax(0, 1fr)");

    // Opening the overlay drawer while collapsed yields to the overlay instead of keeping the spine track.
    const overlayOverCollapsed = resolveSpatialGridPreset({
      ...base,
      viewportWidth: 1440,
      workspace: soloWorkspace("a"),
      sidebarCollapsed: true,
      navOverlayOpen: true,
    });
    expect(overlayOverCollapsed.showNavSpine).toBe(false);
    expect(overlayOverCollapsed.showNavOverlay).toBe(true);
    expect(overlayOverCollapsed.gridTemplateColumns).toBe("minmax(0, 1fr)");
  });

  it("shows the compact live monitor below 1200px only while the Stage is neither inline nor open as a drawer", () => {
    const closed = resolveSpatialGridPreset({ ...base, viewportWidth: 990 });
    expect(resolveCompactMonitorVisible(990, true, resolveSynapseRightPanels(closed, true))).toBe(
      true,
    );
    // Not on other lenses or without a live stream.
    expect(resolveCompactMonitorVisible(990, false, resolveSynapseRightPanels(closed, false))).toBe(
      false,
    );

    const drawer = resolveSpatialGridPreset({ ...base, viewportWidth: 990, fleetVisible: true });
    expect(resolveCompactMonitorVisible(990, true, resolveSynapseRightPanels(drawer, true))).toBe(
      false,
    );

    const inline = resolveSpatialGridPreset({
      ...base,
      viewportWidth: 1100,
      fleetVisible: true,
      sidebarCollapsed: true,
    });
    expect(resolveCompactMonitorVisible(1100, true, resolveSynapseRightPanels(inline, true))).toBe(
      false,
    );

    const navClosedDrawer = resolveSpatialGridPreset({ ...base, viewportWidth: 1100 });
    expect(
      resolveCompactMonitorVisible(1100, true, resolveSynapseRightPanels(navClosedDrawer, true)),
    ).toBe(true);
    // Wide layouts always have room for the inline Stage instead.
    const wide = resolveSpatialGridPreset({ ...base, viewportWidth: 1440 });
    expect(resolveCompactMonitorVisible(1440, true, resolveSynapseRightPanels(wide, true))).toBe(
      false,
    );
  });

  it("guarantees mainWidth >= 480px and zero horizontal overflow across desktop widths", () => {
    const widths = [993, 1080, 1120, 1199, 1200, 1280, 1440, 1600, 1680, 1920, 2508];
    const booleans = [false, true];
    for (const viewportWidth of widths) {
      for (const fleetVisible of booleans) {
        for (const hasInspectedChild of booleans) {
          for (const sidebarCollapsed of booleans) {
            const layout = resolveSpatialGridPreset({
              ...base,
              viewportWidth,
              fleetVisible,
              hasInspectedChild,
              sidebarCollapsed,
            });
            const mainWidth = resolveMainStreamWidthPx(layout, viewportWidth);
            expect(mainWidth).toBeGreaterThanOrEqual(MIN_MAIN_WIDTH_PX);
            expect(resolveTotalGridWidthPx(layout, viewportWidth)).toBeLessThanOrEqual(
              viewportWidth,
            );
            expect(layout.showRightColumn).toBe(layout.showFleet || layout.showInspector);
          }
        }
      }
    }
  });

  it("keeps grid track counts equal to visible inline zones across all input combinations", () => {
    const widths = [
      640, 750, 767, 768, 900, 990, 992, 993, 1119, 1120, 1199, 1200, 1250, 1440, 1600, 1680, 1920,
      2508,
    ];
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
                    if (viewportWidth <= HALF_TILE_BREAKPOINT_PX) {
                      expect(state.showNavInline).toBe(false);
                      expect(state.showNavSpine).toBe(false);
                    }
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
    // At <= 992px, Fleet stays closed by default even when agents are active unless explicitly opened.
    expect(resolveEffectiveFleetOpen(900, 2, undefined)).toBe(false);
    expect(resolveEffectiveFleetOpen(992, 2, undefined)).toBe(false);
    expect(resolveEffectiveFleetOpen(900, 2, true)).toBe(true);
    expect(resolveEffectiveFleetOpen(900, 2, false)).toBe(false);

    // Above 992px, Fleet auto-opens only when at least one agent exists, and respects explicit overrides.
    expect(resolveEffectiveFleetOpen(993, 0, undefined)).toBe(false);
    expect(resolveEffectiveFleetOpen(993, 1, undefined)).toBe(true);
    expect(resolveEffectiveFleetOpen(1280, 3, undefined)).toBe(true);
    expect(resolveEffectiveFleetOpen(1280, 3, false)).toBe(false);
    expect(resolveEffectiveFleetOpen(1280, 0, true)).toBe(true);

    expect(readViewportWidth()).toBeGreaterThan(0);
  });

  it("adjustSplitRatios clamps neighbor panes safely and splitGridTemplateColumns interleaves 8px splitters", () => {
    expect(splitGridTemplateColumns(1, DEFAULT_SPLIT_RATIOS)).toBe("minmax(0,1fr)");
    expect(splitGridTemplateColumns(2, DEFAULT_SPLIT_RATIOS)).toBe(
      "minmax(0,1fr) 8px minmax(0,1fr)",
    );
    expect(splitGridTemplateColumns(3, DEFAULT_SPLIT_RATIOS)).toBe(
      "minmax(0,1fr) 8px minmax(0,1fr) 8px minmax(0,1fr)",
    );

    const wider = adjustSplitRatios([1, 1], 0, 200, 1200, 340);
    expect(wider[0]!).toBeGreaterThan(wider[1]!);

    // Extreme drag clamps cleanly so neither pane collapses below minWidth.
    const clamped = adjustSplitRatios([1, 1], 0, 5000, 1000, 340);
    const total = clamped[0]! + clamped[1]!;
    expect((clamped[1]! / total) * (1000 - 24)).toBeGreaterThanOrEqual(339);
  });
});
