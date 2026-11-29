import { describe, expect, it } from "vite-plus/test";

import {
  FOUR_ZONE_INSPECT_BREAKPOINT_PX,
  HALF_TILE_BREAKPOINT_PX,
  INSPECTOR_INLINE_WITH_NAV_BREAKPOINT_PX,
  MIN_MAIN_WIDTH_PX,
  RIGHT_PANEL_OVERLAY_BREAKPOINT_PX,
  SIDEBAR_OVERLAY_BREAKPOINT_PX,
  VISUAL_COMPARE_SIDE_BREAKPOINT_PX,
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
    Number(layout.visualCompare === "side") +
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

function resolveMainStreamWidthPx(layout: SpatialLayoutState, viewportWidth: number): number {
  const tracks = splitCssGridTracks(layout.gridTemplateColumns);
  const mainTrackIndex = layout.showNavInline ? 1 : 0;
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
  return sizes[mainTrackIndex]!;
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
  it("exports the v1.2 two-threshold breakpoints, HALF_TILE_BREAKPOINT_PX alias, and updated inline thresholds", () => {
    expect(MIN_MAIN_WIDTH_PX).toBe(480);
    expect(SIDEBAR_OVERLAY_BREAKPOINT_PX).toBe(768);
    expect(RIGHT_PANEL_OVERLAY_BREAKPOINT_PX).toBe(992);
    expect(HALF_TILE_BREAKPOINT_PX).toBe(992);
    expect(INSPECTOR_INLINE_WITH_NAV_BREAKPOINT_PX).toBe(1120);
    expect(FOUR_ZONE_INSPECT_BREAKPOINT_PX).toBe(1680);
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
      showRightColumn: false,
      showCompare: false,
      visualCompare: "off",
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
    expect(fleetOverlay.showRightColumn).toBe(true);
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
    expect(inspectOverlay.showRightColumn).toBe(true);
    expect(inspectOverlay.rightPanelAsOverlay).toBe(true);
    expect(inspectOverlay.gridTemplateColumns).toBe("minmax(0, 1fr)");

    const compare = resolveSpatialGridPreset({ ...base, compareOpen: true });
    expect(compare.preset).toBe("compare");
    expect(compare.showNavInline).toBe(false);
    expect(compare.showCompare).toBe(true);
    expect(compare.showRightColumn).toBe(false);
    expect(compare.gridTemplateColumns).toBe("minmax(0, 1fr)");
  });

  it("keeps sidebar inline (collapsible) and right panel as overlay in 768px..992px band (900px)", () => {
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
    expect(expandedSidebar.showRightColumn).toBe(true);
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
    expect(compareInlineNav.showRightColumn).toBe(false);
    expect(compareInlineNav.gridTemplateColumns).toBe("minmax(224px, 252px) minmax(0, 1fr)");
  });

  it("renders inline right panels with >=480px main stream across 993px..2508px and promotes to 4-zone at 1680px", () => {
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
      showRightColumn: false,
      showCompare: false,
      visualCompare: "off",
      rightPanelAsOverlay: false,
      gridTemplateColumns: "minmax(236px, 268px) minmax(0, 1fr)",
    });

    const fleet1250 = resolveSpatialGridPreset({ ...base1250, fleetVisible: true });
    expect(fleet1250.preset).toBe("fleet");
    expect(fleet1250.showNavInline).toBe(true);
    expect(fleet1250.showFleet).toBe(true);
    expect(fleet1250.showRightColumn).toBe(true);
    expect(fleet1250.rightPanelAsOverlay).toBe(false);
    expect(fleet1250.gridTemplateColumns).toBe(
      "minmax(236px, 268px) minmax(480px, 1fr) minmax(276px, 320px)",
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
    expect(inspect1250.showRightColumn).toBe(true);
    expect(inspect1250.rightPanelAsOverlay).toBe(false);
    expect(inspect1250.gridTemplateColumns).toBe(
      "minmax(236px, 268px) minmax(480px, 1fr) clamp(340px, 34vw, 500px)",
    );

    const inspect1250Collapsed = resolveSpatialGridPreset({
      ...base1250,
      hasInspectedChild: true,
      sidebarCollapsed: true,
    });
    expect(inspect1250Collapsed.showNavInline).toBe(false);
    expect(inspect1250Collapsed.showRightColumn).toBe(true);
    expect(inspect1250Collapsed.gridTemplateColumns).toBe(
      "minmax(480px, 1fr) clamp(340px, 34vw, 500px)",
    );

    // At 993px with inline nav + Inspector, auto-switches Inspector to overlay so main stream stays >= 480px.
    const inspect993 = resolveSpatialGridPreset({
      ...base1250,
      viewportWidth: 993,
      fleetVisible: true,
      hasInspectedChild: true,
    });
    expect(inspect993.preset).toBe("inspect");
    expect(inspect993.isHalfTile).toBe(false);
    expect(inspect993.showInspector).toBe(true);
    expect(inspect993.showFleet).toBe(false);
    expect(inspect993.showRightColumn).toBe(true);
    expect(inspect993.rightPanelAsOverlay).toBe(true);
    expect(resolveMainStreamWidthPx(inspect993, 993)).toBeGreaterThanOrEqual(480);

    // At 1600px (< 1680px), Inspector stays in 3-zone mode (no 508px squeeze!).
    const inspect1600 = resolveSpatialGridPreset({
      ...base1250,
      viewportWidth: 1600,
      fleetVisible: true,
      hasInspectedChild: true,
    });
    expect(inspect1600.showFleet).toBe(false);
    expect(inspect1600.showInspector).toBe(true);
    expect(inspect1600.showRightColumn).toBe(true);
    expect(resolveMainStreamWidthPx(inspect1600, 1600)).toBeGreaterThanOrEqual(800);

    // 1680px, 1920px, and 2508px support all 4 zones simultaneously when Fleet + Inspector are both open.
    for (const width of [1680, 1920, 2508]) {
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
      expect(fourZone.showRightColumn).toBe(true);
      expect(fourZone.rightPanelAsOverlay).toBe(false);
      expect(fourZone.gridTemplateColumns).toBe(
        "minmax(236px, 268px) minmax(480px, 1fr) minmax(276px, 320px) minmax(340px, min(500px, 30vw))",
      );

      const compareWide = resolveSpatialGridPreset({
        ...base1250,
        viewportWidth: width,
        compareOpen: true,
      });
      expect(compareWide.preset).toBe("compare");
      expect(compareWide.showNavInline).toBe(true);
      expect(compareWide.showCompare).toBe(true);
      expect(compareWide.showRightColumn).toBe(false);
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

  it("guarantees mainWidth >= 480px and zero horizontal overflow across 993px, 1080px, 1120px, 1280px, 1440px, 1600px, 1680px, and 1920px in all active layouts", () => {
    const widths = [993, 1080, 1120, 1280, 1440, 1600, 1680, 1920];
    const booleans = [false, true];
    for (const viewportWidth of widths) {
      for (const fleetVisible of booleans) {
        for (const hasInspectedChild of booleans) {
          for (const sidebarCollapsed of booleans) {
            const layout = resolveSpatialGridPreset({
              viewportWidth,
              hasActiveThread: true,
              fleetVisible,
              hasInspectedChild,
              compareOpen: false,
              halfTileMode: "orchestrate",
              navOverlayOpen: false,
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
      640, 750, 767, 768, 900, 992, 993, 1119, 1120, 1250, 1440, 1600, 1679, 1680, 1920, 2508,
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
  it("mounts the visual-compare studio beside the stream at >=1280px and stacks it below, exclusive of compare, inspect and fleet", () => {
    const base: SpatialLayoutInput = {
      viewportWidth: VISUAL_COMPARE_SIDE_BREAKPOINT_PX,
      hasActiveThread: true,
      fleetVisible: true,
      hasInspectedChild: true,
      compareOpen: true,
      visualCompareOpen: true,
      halfTileMode: "inspect",
      navOverlayOpen: false,
    };
    for (const viewportWidth of [640, 992, 1279, 1280, 1680, 2508]) {
      for (const sidebarCollapsed of [false, true]) {
        const layout = resolveSpatialGridPreset({ ...base, viewportWidth, sidebarCollapsed });
        expect(layout.preset).toBe("visual-compare");
        expect(layout.showStream).toBe(true);
        expect(layout.showCompare || layout.showFleet || layout.showInspector).toBe(false);
        expect(layout.visualCompare).toBe(
          viewportWidth >= VISUAL_COMPARE_SIDE_BREAKPOINT_PX ? "side" : "stacked",
        );
        expect(countCssGridTracks(layout.gridTemplateColumns)).toBe(countInlineZones(layout));
      }
    }
    expect(resolveSpatialGridPreset({ ...base, hasActiveThread: false }).preset).toBe("solo");
    expect(resolveSpatialGridPreset({ ...base, visualCompareOpen: false }).preset).toBe("compare");
  });
});
