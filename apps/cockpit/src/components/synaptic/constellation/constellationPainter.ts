import type { CanonicalProviderKey } from "../../../state/providerOptions.ts";
import {
  resolveMarkAnchor,
  type ConstellationScene,
  type LiveSatellitePosition,
  type NodeSeverity,
  type OrbitalFrame,
  type RepoConstellationLink,
  type StarPoint,
  type StarSystemMark,
} from "./constellationScene.ts";

/* Pure Canvas 2D renderer for the full-screen 2D Astronomical Star-Chart Constellation.
 * Layer 1 (backdrop) is cached until resize/camera/theme changes; Layer 2 (live) renders
 * stars, orbital tracks, tapered comet wakes, nested sub-moons, de-overlapped labels, and filaments. */

export interface StarRgb {
  readonly r: number;
  readonly g: number;
  readonly b: number;
}

export interface StarPaletteTokens {
  readonly canvas: StarRgb;
  readonly panel: StarRgb;
  readonly inkPrimary: StarRgb;
  readonly inkMuted: StarRgb;
  readonly cyan: StarRgb;
  readonly brand: StarRgb;
  readonly amber: StarRgb;
  readonly rose: StarRgb;
  readonly mint: StarRgb;
  readonly providers: Readonly<Record<CanonicalProviderKey | "custom", StarRgb>>;
}

export interface StarPalette {
  readonly tokens: StarPaletteTokens;
  readonly rgba: (color: StarRgb, alpha?: number) => string;
  readonly severityColor: (severity: NodeSeverity) => StarRgb;
  readonly providerColor: (key: CanonicalProviderKey | "custom") => StarRgb;
}

export interface StarCamera {
  readonly panX: number;
  readonly panY: number;
  readonly zoom: number;
}

export interface StarPaintLabels {
  readonly sharedEdit: string;
  readonly needsYou: string;
  readonly paused: string;
  readonly failed: string;
}

export interface BackdropPaintOptions {
  readonly palette: StarPalette;
  readonly rich: boolean;
}

export interface StarCoreLogo {
  readonly source: CanvasImageSource;
  readonly width: number;
  readonly height: number;
}

export interface LivePaintOptions {
  readonly palette: StarPalette;
  readonly rich: boolean;
  readonly camera: StarCamera;
  readonly selectedId: string | null;
  readonly selectedThreadId: string | null;
  readonly focusedId: string | null;
  readonly hoveredId: string | null;
  readonly hoveredThreadId: string | null;
  readonly inspectorPort: StarPoint | null;
  readonly inspectorPortEdge?: "left" | "top";
  readonly labels: StarPaintLabels;
  readonly projectLogos?: ReadonlyMap<string, StarCoreLogo>;
  /** Measured screen-space DOM plate bounding rects for tether & collision-pill avoidance. */
  readonly plateRects?: ReadonlyArray<StarScreenRect>;
}

export interface StarPlatePlacement {
  readonly x: number;
  readonly y: number;
  readonly anchorY: number;
  readonly width: number;
  readonly height: number;
  readonly scale: number;
  readonly above: boolean;
}

export interface StarScreenRect {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

export interface RepoSightlineArc {
  readonly start: StarPoint;
  readonly control: StarPoint;
  readonly end: StarPoint;
  readonly mid: StarPoint;
  readonly tangent: StarPoint;
  readonly chevronLeft: StarPoint;
  readonly chevronTip: StarPoint;
  readonly chevronRight: StarPoint;
  readonly arcPath: string;
  readonly chevronPath: string;
}

export interface InspectorTetherRoute {
  readonly points: ReadonlyArray<StarPoint>;
  readonly svgPath: string;
  readonly anchorEdge: "left" | "top";
  readonly port: StarPoint;
}

const TAU = Math.PI * 2;
const MAX_BACKING_PIXELS = 4_500_000;
const MONO_FONT = '"Hobotnica Mono", "JetBrains Mono", ui-monospace, monospace';
export const STAR_PLATE_WIDTH = 240;
export const STAR_LOGO_CLIP_INSET = 1.5;
export const STAR_LOGO_BOX_RATIO = 1.58;
export const NARROW_VIEWPORT_MAX_WIDTH = 720;
const STAR_PLATE_ESTIMATED_HEIGHT = 88;
const STAR_PLATE_MIN_SCALE = 0.72;
const STAR_PLATE_SCALE_THRESHOLD_ZOOM = 0.85;
const TETHER_PLATE_PAD = 10;
const TETHER_CORNER_RADIUS = 10;

const round2 = (value: number) => Math.round(value * 100) / 100;

function hashLinkId(input: string): number {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

/** Compact path label for shared-edit pills, preserving the filename when nested deeply. */
export function compactCollisionPath(path: string, maxChars = 22): string {
  const normalized = path.replaceAll("\\", "/").trim();
  if (normalized.length <= maxChars) return normalized;
  const parts = normalized.split("/").filter((part) => part.length > 0);
  const tail = parts.at(-1) ?? normalized;
  if (tail.length + 2 <= maxChars) {
    const parent = parts.length >= 2 ? parts.at(-2)! : "";
    const withParent = parent.length > 0 ? `${parent}/${tail}` : tail;
    if (withParent.length + 2 <= maxChars) return `…/${withParent}`;
    return `…/${tail}`;
  }
  return `…${tail.slice(-(maxChars - 1))}`;
}

/** Deterministic quadratic Bezier sightline arc with tangent-aligned midpoint directional chevron. */
export function computeRepoSightlineArc(
  link: Pick<RepoConstellationLink, "id" | "from" | "to">,
  fromCoreRadius: number,
  toCoreRadius: number,
): RepoSightlineArc | null {
  const dx = link.to.x - link.from.x;
  const dy = link.to.y - link.from.y;
  const dist = Math.hypot(dx, dy);
  const padA = fromCoreRadius + 8;
  const padB = toCoreRadius + 8;
  if (dist <= padA + padB) return null;

  const ux = dx / dist;
  const uy = dy / dist;
  const start: StarPoint = {
    x: round2(link.from.x + ux * padA),
    y: round2(link.from.y + uy * padA),
  };
  const end: StarPoint = {
    x: round2(link.to.x - ux * padB),
    y: round2(link.to.y - uy * padB),
  };
  const chordDx = end.x - start.x;
  const chordDy = end.y - start.y;
  const span = Math.hypot(chordDx, chordDy);
  if (span < 4) return null;

  const tx = chordDx / span;
  const ty = chordDy / span;
  const nx = -ty;
  const ny = tx;
  const bowSign = hashLinkId(link.id) % 2 === 0 ? -1 : 1;
  const bow = Math.max(16, Math.min(56, span * 0.17)) * bowSign;
  const chordMidX = (start.x + end.x) / 2;
  const chordMidY = (start.y + end.y) / 2;
  const control: StarPoint = {
    x: round2(chordMidX + nx * bow),
    y: round2(chordMidY + ny * bow),
  };
  const mid: StarPoint = {
    x: round2(0.25 * start.x + 0.5 * control.x + 0.25 * end.x),
    y: round2(0.25 * start.y + 0.5 * control.y + 0.25 * end.y),
  };

  // For any quadratic Bezier B(t), B'(0.5) = end - start, so unit tangent at mid is exact (tx, ty).
  const chevLen = 6;
  const chevHalfW = 4;
  const chevronTip: StarPoint = {
    x: round2(mid.x + tx * (chevLen * 0.5)),
    y: round2(mid.y + ty * (chevLen * 0.5)),
  };
  const backX = mid.x - tx * (chevLen * 0.5);
  const backY = mid.y - ty * (chevLen * 0.5);
  const chevronLeft: StarPoint = {
    x: round2(backX + nx * chevHalfW),
    y: round2(backY + ny * chevHalfW),
  };
  const chevronRight: StarPoint = {
    x: round2(backX - nx * chevHalfW),
    y: round2(backY - ny * chevHalfW),
  };

  return {
    start,
    control,
    end,
    mid,
    tangent: { x: round2(tx), y: round2(ty) },
    chevronLeft,
    chevronTip,
    chevronRight,
    arcPath: `M ${start.x} ${start.y} Q ${control.x} ${control.y} ${end.x} ${end.y}`,
    chevronPath: `M ${chevronLeft.x} ${chevronLeft.y} L ${chevronTip.x} ${chevronTip.y} L ${chevronRight.x} ${chevronRight.y}`,
  };
}

/** 8-vertex chamfered/notched octagon path shared by canvas and SVG collision badges & pills. */
export function chamferedRectPoints(
  x: number,
  y: number,
  width: number,
  height: number,
  cut: number,
): ReadonlyArray<StarPoint> {
  const c = Math.max(1, Math.min(cut, width / 3, height / 3));
  return [
    { x: round2(x + c), y: round2(y) },
    { x: round2(x + width - c), y: round2(y) },
    { x: round2(x + width), y: round2(y + c) },
    { x: round2(x + width), y: round2(y + height - c) },
    { x: round2(x + width - c), y: round2(y + height) },
    { x: round2(x + c), y: round2(y + height) },
    { x: round2(x), y: round2(y + height - c) },
    { x: round2(x), y: round2(y + c) },
  ];
}

export function chamferedPolygonAttr(
  x: number,
  y: number,
  width: number,
  height: number,
  cut: number,
): string {
  return chamferedRectPoints(x, y, width, height, cut)
    .map((pt) => `${pt.x},${pt.y}`)
    .join(" ");
}

const hex = (value: string): StarRgb => ({
  r: Number.parseInt(value.slice(1, 3), 16),
  g: Number.parseInt(value.slice(3, 5), 16),
  b: Number.parseInt(value.slice(5, 7), 16),
});

export const DEFAULT_STAR_TOKENS: StarPaletteTokens = {
  canvas: hex("#060a14"),
  panel: hex("#0b1224"),
  inkPrimary: hex("#edf3ff"),
  inkMuted: hex("#8293ad"),
  cyan: hex("#2ef2ff"),
  brand: hex("#c45aff"),
  amber: hex("#ffc857"),
  rose: hex("#ff3b6b"),
  mint: hex("#28f5a3"),
  providers: {
    codex: hex("#e6ecf5"),
    claude: hex("#ff7854"),
    gemini: hex("#a86bff"),
    glm: hex("#38f2ff"),
    grok: hex("#2af5a8"),
    deepseek: hex("#5ca4ff"),
    custom: hex("#9fb0cc"),
  },
};

export function parseCssColor(raw: string): StarRgb | null {
  const value = raw.trim().toLowerCase();
  const short = /^#([0-9a-f])([0-9a-f])([0-9a-f])([0-9a-f])?$/u.exec(value);
  if (short !== null) {
    return {
      r: Number.parseInt(short[1]! + short[1]!, 16),
      g: Number.parseInt(short[2]! + short[2]!, 16),
      b: Number.parseInt(short[3]! + short[3]!, 16),
    };
  }
  if (/^#[0-9a-f]{6}([0-9a-f]{2})?$/u.test(value)) return hex(value);
  const fn = /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)/u.exec(value);
  if (fn !== null) {
    const clamp = (part: string) => Math.max(0, Math.min(255, Math.round(Number(part))));
    return { r: clamp(fn[1]!), g: clamp(fn[2]!), b: clamp(fn[3]!) };
  }
  return null;
}

export function createStarPalette(tokens: StarPaletteTokens = DEFAULT_STAR_TOKENS): StarPalette {
  const rgba = (color: StarRgb, alpha = 1) =>
    alpha >= 1
      ? `rgb(${color.r},${color.g},${color.b})`
      : `rgba(${color.r},${color.g},${color.b},${Math.max(0, Math.min(1, alpha))})`;
  return {
    tokens,
    rgba,
    severityColor: (severity) => {
      switch (severity) {
        case "failed":
          return tokens.rose;
        case "attention":
          return tokens.amber;
        case "active":
          return tokens.cyan;
        case "quiet":
          return tokens.inkMuted;
      }
    },
    providerColor: (key) => tokens.providers[key] ?? tokens.providers.custom,
  };
}

/** Caps backing-store DPR so high-DPI ultra-wide windows stay smooth on WebKitGTK. */
export function resolveBackingScale(width: number, height: number, dpr: number): number {
  const safeDpr = Math.max(1, Math.min(2.5, Number.isFinite(dpr) ? dpr : 1));
  const area = Math.max(1, width) * Math.max(1, height);
  const maxDpr = Math.sqrt(MAX_BACKING_PIXELS / area);
  return Math.max(1, Math.min(safeDpr, maxDpr));
}

export function worldToScreen(point: StarPoint, camera: StarCamera): StarPoint {
  return {
    x: point.x * camera.zoom + camera.panX,
    y: point.y * camera.zoom + camera.panY,
  };
}

export function screenToWorld(point: StarPoint, camera: StarCamera): StarPoint {
  const zoom = Math.max(0.2, camera.zoom);
  return {
    x: (point.x - camera.panX) / zoom,
    y: (point.y - camera.panY) / zoom,
  };
}

/**
 * Screen-space placement for an orchestrator sidebar card locked clear of its orbital envelope.
 * Shared by the DOM card overlay and the canvas satellite-callout obstacle pass.
 */
export function computeStarPlatePlacement(
  sys: Pick<StarSystemMark, "center" | "shellRadii" | "envelopeRadius" | "coronaRadius">,
  camera: StarCamera,
  viewportWidth: number,
  viewportHeight: number,
): StarPlatePlacement {
  const centerScreen = worldToScreen(sys.center, camera);
  const scale =
    camera.zoom < STAR_PLATE_SCALE_THRESHOLD_ZOOM
      ? Math.max(STAR_PLATE_MIN_SCALE, camera.zoom / STAR_PLATE_SCALE_THRESHOLD_ZOOM)
      : 1;
  const width = STAR_PLATE_WIDTH * scale;
  const height = STAR_PLATE_ESTIMATED_HEIGHT * scale;
  const orbitClearance =
    sys.shellRadii.length > 0
      ? Math.round(sys.envelopeRadius * camera.zoom) + 8
      : Math.round(sys.coronaRadius * camera.zoom) + 12;

  const centeredX = centerScreen.x - width / 2;
  const inHorizontalView =
    centerScreen.x >= -width / 2 && centerScreen.x <= viewportWidth + width / 2;
  const x = inHorizontalView
    ? Math.max(8, Math.min(viewportWidth - width - 8, centeredX))
    : centeredX;

  const belowY = centerScreen.y + orbitClearance;
  const aboveAnchorY = centerScreen.y - orbitClearance;
  const aboveY = aboveAnchorY - height;
  const above = belowY + height > viewportHeight - 10 && aboveY >= 10;

  return {
    x,
    y: above ? aboveY : belowY,
    anchorY: above ? aboveAnchorY : belowY,
    width,
    height,
    scale,
    above,
  };
}

function rectsOverlap(a: StarScreenRect, b: StarScreenRect, pad = 4): boolean {
  return !(
    a.x + a.w + pad <= b.x ||
    b.x + b.w + pad <= a.x ||
    a.y + a.h + pad <= b.y ||
    b.y + b.h + pad <= a.y
  );
}

function overlapArea(a: StarScreenRect, b: StarScreenRect, pad = 4): number {
  if (!rectsOverlap(a, b, pad)) return 0;
  const xOverlap = Math.min(a.x + a.w + pad, b.x + b.w + pad) - Math.max(a.x, b.x);
  const yOverlap = Math.min(a.y + a.h + pad, b.y + b.h + pad) - Math.max(a.y, b.y);
  return Math.max(0, xOverlap) * Math.max(0, yOverlap);
}

/** Exact Liang-Barsky test for whether segment a->b passes through the strict interior of rect. */
export function segmentIntersectsRect(
  a: StarPoint,
  b: StarPoint,
  rect: StarScreenRect,
  pad = 0,
): boolean {
  const minX = rect.x - pad;
  const maxX = rect.x + rect.w + pad;
  const minY = rect.y - pad;
  const maxY = rect.y + rect.h + pad;
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  let t0 = 0;
  let t1 = 1;

  const clip = (p: number, q: number): boolean => {
    if (Math.abs(p) < 1e-9) return q > 0;
    const r = q / p;
    if (p < 0) {
      if (r > t1) return false;
      if (r > t0) t0 = r;
    } else {
      if (r < t0) return false;
      if (r < t1) t1 = r;
    }
    return true;
  };

  if (
    clip(-dx, a.x - minX) &&
    clip(dx, maxX - a.x) &&
    clip(-dy, a.y - minY) &&
    clip(dy, maxY - a.y)
  ) {
    return t1 > t0 + 1e-4;
  }
  return false;
}

function simplifyWaypoints(raw: ReadonlyArray<StarPoint>): ReadonlyArray<StarPoint> {
  const deduped: StarPoint[] = [];
  for (const pt of raw) {
    const prev = deduped.at(-1);
    if (prev !== undefined && Math.hypot(pt.x - prev.x, pt.y - prev.y) < 0.75) continue;
    deduped.push({ x: round2(pt.x), y: round2(pt.y) });
  }
  if (deduped.length <= 2) return deduped;
  const result: StarPoint[] = [deduped[0]!];
  for (let i = 1; i < deduped.length - 1; i += 1) {
    const prev = result.at(-1)!;
    const cur = deduped[i]!;
    const next = deduped[i + 1]!;
    const cross = Math.abs(
      (cur.x - prev.x) * (next.y - cur.y) - (cur.y - prev.y) * (next.x - cur.x),
    );
    const dot = (cur.x - prev.x) * (next.x - cur.x) + (cur.y - prev.y) * (next.y - cur.y);
    if (cross < 0.5 && dot >= 0) continue;
    result.push(cur);
  }
  result.push(deduped.at(-1)!);
  return result;
}

function buildRoundedPolylineSvgPath(
  points: ReadonlyArray<StarPoint>,
  cornerRadius = TETHER_CORNER_RADIUS,
): string {
  if (points.length === 0) return "";
  if (points.length === 1) return `M ${points[0]!.x} ${points[0]!.y}`;
  const parts: string[] = [`M ${points[0]!.x} ${points[0]!.y}`];
  for (let i = 1; i < points.length - 1; i += 1) {
    const prev = points[i - 1]!;
    const cur = points[i]!;
    const next = points[i + 1]!;
    const d1 = Math.hypot(cur.x - prev.x, cur.y - prev.y);
    const d2 = Math.hypot(next.x - cur.x, next.y - cur.y);
    const r = Math.min(cornerRadius, d1 * 0.4, d2 * 0.4);
    if (r < 1) {
      parts.push(`L ${cur.x} ${cur.y}`);
      continue;
    }
    const enterX = round2(cur.x - ((cur.x - prev.x) / d1) * r);
    const enterY = round2(cur.y - ((cur.y - prev.y) / d1) * r);
    const exitX = round2(cur.x + ((next.x - cur.x) / d2) * r);
    const exitY = round2(cur.y + ((next.y - cur.y) / d2) * r);
    parts.push(`L ${enterX} ${enterY} Q ${cur.x} ${cur.y} ${exitX} ${exitY}`);
  }
  const last = points.at(-1)!;
  parts.push(`L ${last.x} ${last.y}`);
  return parts.join(" ");
}

function traceRoundedPolyline(
  ctx: CanvasRenderingContext2D,
  points: ReadonlyArray<StarPoint>,
  cornerRadius = TETHER_CORNER_RADIUS,
): void {
  if (points.length < 2) return;
  ctx.beginPath();
  ctx.moveTo(points[0]!.x, points[0]!.y);
  for (let i = 1; i < points.length - 1; i += 1) {
    const prev = points[i - 1]!;
    const cur = points[i]!;
    const next = points[i + 1]!;
    const d1 = Math.hypot(cur.x - prev.x, cur.y - prev.y);
    const d2 = Math.hypot(next.x - cur.x, next.y - cur.y);
    const r = Math.min(cornerRadius, d1 * 0.4, d2 * 0.4);
    if (r < 1) {
      ctx.lineTo(cur.x, cur.y);
      continue;
    }
    const enterX = cur.x - ((cur.x - prev.x) / d1) * r;
    const enterY = cur.y - ((cur.y - prev.y) / d1) * r;
    const exitX = cur.x + ((next.x - cur.x) / d2) * r;
    const exitY = cur.y + ((next.y - cur.y) / d2) * r;
    ctx.lineTo(enterX, enterY);
    ctx.quadraticCurveTo(cur.x, cur.y, exitX, exitY);
  }
  const last = points.at(-1)!;
  ctx.lineTo(last.x, last.y);
}

/**
 * Routes the live Inspector sightline tether around measured DOM plate bounding rects with
 * clean rounded elbows, anchoring to the top edge of the bottom sheet on narrow (<=720px) viewports.
 */
export function computeInspectorTetherRoute(
  anchorCenter: StarPoint,
  anchorHalf: number,
  port: StarPoint,
  plateObstacles: ReadonlyArray<StarScreenRect>,
  viewportWidth: number,
  viewportHeight: number,
  edgeOverride?: "left" | "top",
): InspectorTetherRoute {
  const anchorEdge: "left" | "top" =
    edgeOverride ?? (viewportWidth <= NARROW_VIEWPORT_MAX_WIDTH ? "top" : "left");

  const start: StarPoint =
    anchorEdge === "top"
      ? {
          x: round2(anchorCenter.x),
          y: round2(
            anchorCenter.y + (port.y >= anchorCenter.y ? anchorHalf + 4 : -(anchorHalf + 4)),
          ),
        }
      : {
          x: round2(
            anchorCenter.x + (port.x >= anchorCenter.x ? anchorHalf + 4 : -(anchorHalf + 4)),
          ),
          y: round2(anchorCenter.y),
        };

  const approach: StarPoint =
    anchorEdge === "top"
      ? {
          x: round2(port.x),
          y: round2(
            port.y >= start.y
              ? Math.max(Math.min(start.y, port.y - 8), port.y - 24)
              : Math.min(Math.max(start.y, port.y + 8), port.y + 24),
          ),
        }
      : {
          x: round2(
            port.x >= start.x
              ? Math.max(Math.min(start.x + 14, port.x - 10), port.x - 28)
              : Math.min(Math.max(start.x - 14, port.x + 10), port.x + 28),
          ),
          y: round2(port.y),
        };

  const clampX = (x: number) => Math.max(10, Math.min(viewportWidth - 10, x));
  const clampY = (y: number) => Math.max(10, Math.min(viewportHeight - 10, y));
  const candidates: Array<ReadonlyArray<StarPoint>> = [];

  if (anchorEdge === "top") {
    const midY = (start.y + approach.y) / 2;
    candidates.push([start, { x: start.x, y: approach.y }, approach, port]);
    candidates.push([start, { x: approach.x, y: start.y }, approach, port]);
    candidates.push([start, { x: start.x, y: midY }, { x: approach.x, y: midY }, approach, port]);
  } else {
    const midX = (start.x + approach.x) / 2;
    candidates.push([start, { x: approach.x, y: start.y }, approach, port]);
    candidates.push([start, { x: start.x, y: approach.y }, approach, port]);
    candidates.push([start, { x: midX, y: start.y }, { x: midX, y: approach.y }, approach, port]);
  }

  const corridorYs = new Set<number>([14, Math.max(14, viewportHeight - 14)]);
  const corridorXs = new Set<number>([14, Math.max(14, viewportWidth - 14)]);
  for (const rect of plateObstacles) {
    corridorYs.add(round2(clampY(rect.y - TETHER_PLATE_PAD)));
    corridorYs.add(round2(clampY(rect.y + rect.h + TETHER_PLATE_PAD)));
    corridorXs.add(round2(clampX(rect.x - TETHER_PLATE_PAD)));
    corridorXs.add(round2(clampX(rect.x + rect.w + TETHER_PLATE_PAD)));
  }

  for (const cy of corridorYs) {
    candidates.push([start, { x: start.x, y: cy }, { x: approach.x, y: cy }, approach, port]);
  }
  for (const cx of corridorXs) {
    candidates.push([start, { x: cx, y: start.y }, { x: cx, y: approach.y }, approach, port]);
  }
  // 2-axis escape corridors handle plates sitting directly below/beside the selected star itself.
  for (const cx of corridorXs) {
    for (const cy of corridorYs) {
      candidates.push([
        start,
        { x: cx, y: start.y },
        { x: cx, y: cy },
        { x: approach.x, y: cy },
        approach,
        port,
      ]);
      candidates.push([
        start,
        { x: start.x, y: cy },
        { x: cx, y: cy },
        { x: cx, y: approach.y },
        approach,
        port,
      ]);
    }
  }

  const scoreRoute = (pts: ReadonlyArray<StarPoint>): number => {
    let hits = 0;
    let length = 0;
    for (let i = 0; i < pts.length - 1; i += 1) {
      const a = pts[i]!;
      const b = pts[i + 1]!;
      length += Math.hypot(b.x - a.x, b.y - a.y);
      for (const rect of plateObstacles) {
        if (segmentIntersectsRect(a, b, rect, TETHER_PLATE_PAD - 2)) {
          hits += 1;
        }
      }
    }
    const bends = Math.max(0, pts.length - 2);
    return hits * 100_000 + length + bends * 24;
  };

  let bestPoints = simplifyWaypoints(candidates[0]!);
  let bestScore = scoreRoute(bestPoints);
  for (let i = 1; i < candidates.length; i += 1) {
    const simplified = simplifyWaypoints(candidates[i]!);
    const score = scoreRoute(simplified);
    if (score < bestScore) {
      bestScore = score;
      bestPoints = simplified;
    }
  }

  return {
    points: bestPoints,
    svgPath: buildRoundedPolylineSvgPath(bestPoints),
    anchorEdge,
    port: { x: round2(port.x), y: round2(port.y) },
  };
}

/** Places a shared-edit collision pill clear of star cores, satellites, and DOM plates. */
export function placeCollisionPillRect(
  midScreen: StarPoint,
  pillW: number,
  pillH: number,
  obstacles: ReadonlyArray<StarScreenRect>,
  placed: ReadonlyArray<StarScreenRect>,
  viewportW: number,
  viewportH: number,
): StarScreenRect {
  const halfW = pillW / 2;
  const halfH = pillH / 2;
  const offsets: ReadonlyArray<readonly [number, number]> = [
    [0, 0],
    [0, -(pillH + 10)],
    [0, pillH + 10],
    [pillW * 0.62, 0],
    [-pillW * 0.62, 0],
    [pillW * 0.52, -(pillH + 10)],
    [-pillW * 0.52, -(pillH + 10)],
    [pillW * 0.52, pillH + 10],
    [-pillW * 0.52, pillH + 10],
    [0, -(pillH * 2 + 18)],
    [0, pillH * 2 + 18],
  ];
  let bestRect: StarScreenRect = {
    x: round2(midScreen.x - halfW),
    y: round2(midScreen.y - halfH),
    w: pillW,
    h: pillH,
  };
  let bestPenalty = Number.POSITIVE_INFINITY;
  for (let i = 0; i < offsets.length; i += 1) {
    const [ox, oy] = offsets[i]!;
    const candidate: StarScreenRect = {
      x: round2(midScreen.x - halfW + ox),
      y: round2(midScreen.y - halfH + oy),
      w: pillW,
      h: pillH,
    };
    // Small distance tie-breaker keeps the pill close to chord midpoint when unblocked.
    const score = scoreLabelRect(candidate, obstacles, placed, viewportW, viewportH) + i * 2;
    if (score < bestPenalty) {
      bestPenalty = score;
      bestRect = candidate;
      if (score <= 2) break;
    }
  }
  return bestRect;
}

function drawChamferedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  cut: number,
): void {
  const pts = chamferedRectPoints(x, y, width, height, cut);
  ctx.beginPath();
  for (let i = 0; i < pts.length; i += 1) {
    const pt = pts[i]!;
    if (i === 0) ctx.moveTo(pt.x, pt.y);
    else ctx.lineTo(pt.x, pt.y);
  }
  ctx.closePath();
}

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number,
): void {
  const r = Math.min(radius, width / 2, height / 2);
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + width - r, y);
  ctx.quadraticCurveTo(x + width, y, x + width, y + r);
  ctx.lineTo(x + width, y + height - r);
  ctx.quadraticCurveTo(x + width, y + height, x + width - r, y + height);
  ctx.lineTo(x + r, y + height);
  ctx.quadraticCurveTo(x, y + height, x, y + height - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
}

function drawFourPointStar(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  outerR: number,
  innerR: number,
): void {
  ctx.beginPath();
  for (let i = 0; i < 8; i += 1) {
    const angle = (i * Math.PI) / 4 - Math.PI / 2;
    const r = i % 2 === 0 ? outerR : innerR;
    const px = cx + Math.cos(angle) * r;
    const py = cy + Math.sin(angle) * r;
    if (i === 0) ctx.moveTo(px, py);
    else ctx.lineTo(px, py);
  }
  ctx.closePath();
}

function drawDiamond(ctx: CanvasRenderingContext2D, cx: number, cy: number, radius: number): void {
  ctx.beginPath();
  ctx.moveTo(cx, cy - radius);
  ctx.lineTo(cx + radius, cy);
  ctx.lineTo(cx, cy + radius);
  ctx.lineTo(cx - radius, cy);
  ctx.closePath();
}

function paintStarCoreLogo(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  coreRadius: number,
  logo: StarCoreLogo,
): boolean {
  if (!(logo.width > 0 && logo.height > 0)) return false;
  const clipR = Math.max(4, coreRadius - STAR_LOGO_CLIP_INSET);
  const maxBox = clipR * STAR_LOGO_BOX_RATIO;
  const scale = maxBox / Math.max(logo.width, logo.height);
  const drawW = logo.width * scale;
  const drawH = logo.height * scale;

  ctx.save();
  try {
    ctx.beginPath();
    ctx.arc(cx, cy, clipR, 0, TAU);
    ctx.clip();
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(logo.source, cx - drawW / 2, cy - drawH / 2, drawW, drawH);
    return true;
  } catch {
    return false;
  } finally {
    ctx.restore();
  }
}

/** Layer 1: obsidian space, subtle nebula wisps, tactical astronomical grid, and pinpoint stars. */
export function paintStarfieldBackdrop(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  camera: StarCamera,
  options: BackdropPaintOptions,
): void {
  const { palette, rich } = options;
  const { tokens, rgba } = palette;

  ctx.save();
  ctx.clearRect(0, 0, width, height);

  ctx.fillStyle = rgba(tokens.canvas, 1);
  ctx.fillRect(0, 0, width, height);

  const px = camera.panX * 0.22;
  const py = camera.panY * 0.22;
  const bloomScale = rich ? 1.35 : 1;
  const nebulae: ReadonlyArray<{
    readonly x: number;
    readonly y: number;
    readonly r: number;
    readonly color: StarRgb;
    readonly alpha: number;
  }> = [
    {
      x: width * 0.34 + px,
      y: height * 0.46 + py,
      r: Math.max(width, height) * 0.38,
      color: tokens.brand,
      alpha: 0.065 * bloomScale,
    },
    {
      x: width * 0.72 + px,
      y: height * 0.32 + py,
      r: Math.max(width, height) * 0.34,
      color: tokens.cyan,
      alpha: 0.055 * bloomScale,
    },
    {
      x: width * 0.62 + px,
      y: height * 0.76 + py,
      r: Math.max(width, height) * 0.28,
      color: tokens.brand,
      alpha: 0.045 * bloomScale,
    },
  ];
  for (const nebula of nebulae) {
    const grad = ctx.createRadialGradient(nebula.x, nebula.y, 0, nebula.x, nebula.y, nebula.r);
    grad.addColorStop(0, rgba(nebula.color, nebula.alpha));
    grad.addColorStop(0.55, rgba(nebula.color, nebula.alpha * 0.28));
    grad.addColorStop(1, rgba(nebula.color, 0));
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, width, height);
  }

  const step = Math.max(36, Math.round(72 * Math.max(0.65, Math.min(1.6, camera.zoom))));
  const offsetX = ((camera.panX % step) + step) % step;
  const offsetY = ((camera.panY % step) + step) % step;

  ctx.beginPath();
  for (let x = offsetX; x <= width; x += step) {
    ctx.moveTo(x + 0.5, 0);
    ctx.lineTo(x + 0.5, height);
  }
  for (let y = offsetY; y <= height; y += step) {
    ctx.moveTo(0, y + 0.5);
    ctx.lineTo(width, y + 0.5);
  }
  ctx.strokeStyle = rgba(tokens.inkMuted, 0.065);
  ctx.lineWidth = 1;
  ctx.stroke();

  const major = step * 2;
  const majorX = ((camera.panX % major) + major) % major;
  const majorY = ((camera.panY % major) + major) % major;
  ctx.beginPath();
  for (let x = majorX; x <= width; x += major) {
    for (let y = majorY; y <= height; y += major) {
      ctx.moveTo(x - 4, y + 0.5);
      ctx.lineTo(x + 5, y + 0.5);
      ctx.moveTo(x + 0.5, y - 4);
      ctx.lineTo(x + 0.5, y + 5);
    }
  }
  ctx.strokeStyle = rgba(tokens.cyan, 0.16);
  ctx.lineWidth = 1;
  ctx.stroke();

  // Layer 1a: deep star-dust parallax field (0.15x camera pan).
  let seed = 918273645;
  const rand = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  const starCount = Math.min(140, Math.max(55, Math.round((width * height) / 11_000)));
  for (let i = 0; i < starCount; i += 1) {
    const sx = (((rand() * width + camera.panX * 0.15) % width) + width) % width;
    const sy = (((rand() * height + camera.panY * 0.15) % height) + height) % height;
    const r = 0.55 + rand() * 0.95;
    const tonePick = rand();
    const color =
      tonePick > 0.82 ? tokens.cyan : tonePick > 0.66 ? tokens.brand : tokens.inkPrimary;
    ctx.fillStyle = rgba(color, 0.14 + rand() * 0.36);
    ctx.beginPath();
    ctx.arc(sx, sy, r, 0, TAU);
    ctx.fill();
  }

  // Layer 1b: subtly brighter midground star-dust parallax field (0.35x camera pan, deterministically seeded).
  let midSeed = 2718281829;
  const midRand = () => {
    midSeed = (Math.imul(midSeed, 1664525) + 1013904223) >>> 0;
    return midSeed / 4294967296;
  };
  const midStarCount = Math.min(64, Math.max(24, Math.round((width * height) / 26_000)));
  const midBoost = rich ? 1.15 : 1;
  for (let i = 0; i < midStarCount; i += 1) {
    const mx = (((midRand() * width + camera.panX * 0.35) % width) + width) % width;
    const my = (((midRand() * height + camera.panY * 0.35) % height) + height) % height;
    const mr = 0.85 + midRand() * 1.1;
    const tonePick = midRand();
    const color =
      tonePick > 0.78 ? tokens.cyan : tonePick > 0.62 ? tokens.brand : tokens.inkPrimary;
    const alpha = Math.min(0.84, (0.24 + midRand() * 0.4) * midBoost);
    ctx.fillStyle = rgba(color, alpha);
    ctx.beginPath();
    ctx.arc(mx, my, mr, 0, TAU);
    ctx.fill();
    if (mr > 1.72) {
      ctx.beginPath();
      ctx.moveTo(mx - 3, my);
      ctx.lineTo(mx + 3, my);
      ctx.moveTo(mx, my - 3);
      ctx.lineTo(mx, my + 3);
      ctx.strokeStyle = rgba(color, alpha * 0.45);
      ctx.lineWidth = 0.8;
      ctx.stroke();
    }
  }

  ctx.restore();
}

function paintTaperedWake(
  ctx: CanvasRenderingContext2D,
  center: StarPoint,
  radius: number,
  angleRad: number,
  wakeSpanRad: number,
  color: StarRgb,
  rgba: StarPalette["rgba"],
  isMoon: boolean,
  rich: boolean,
): void {
  if (wakeSpanRad <= 0.01) return;
  const segments = 14;
  const baseWidth = isMoon ? 2.6 : 4.2;
  const step = wakeSpanRad / segments;
  for (let i = 0; i < segments; i += 1) {
    const a0 = angleRad + i * step;
    const a1 = angleRad + (i + 1.15) * step;
    const t = 1 - i / segments;
    const falloff = t * t;
    ctx.beginPath();
    ctx.arc(center.x, center.y, radius, a0, a1);
    ctx.strokeStyle = rgba(color, (rich ? 0.85 : 0.72) * falloff);
    ctx.lineWidth = Math.max(0.7, baseWidth * falloff);
    ctx.lineCap = "round";
    ctx.stroke();
  }
}

function paintSatelliteBody(
  ctx: CanvasRenderingContext2D,
  live: LiveSatellitePosition,
  options: LivePaintOptions,
  systemAlpha: number,
): void {
  const { mark, center, angleRad, point } = live;
  const { palette, rich, selectedId, hoveredId } = options;
  const { tokens, rgba } = palette;
  const isMoon = mark.parentSeatId !== null;
  const isSelected = selectedId === mark.id;
  const isHovered = hoveredId === mark.id;
  const providerColor = palette.providerColor(mark.providerKey);

  ctx.save();
  ctx.globalAlpha = systemAlpha;

  if (isMoon) {
    ctx.beginPath();
    ctx.setLineDash([2.5, 4]);
    ctx.arc(center.x, center.y, mark.orbitRadius, 0, TAU);
    ctx.strokeStyle = rgba(providerColor, 0.36);
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.setLineDash([]);
  }

  if (mark.wakeSpanRad > 0) {
    paintTaperedWake(
      ctx,
      center,
      mark.orbitRadius,
      angleRad,
      mark.wakeSpanRad,
      providerColor,
      rgba,
      isMoon,
      rich,
    );
  }

  const orbR = isMoon ? 4.4 : 6.4;
  const isAttention = mark.state === "needs_you" || mark.state === "paused";
  const isFailed = mark.state === "failed";

  if (isAttention) {
    const glow = ctx.createRadialGradient(point.x, point.y, 2, point.x, point.y, 22);
    glow.addColorStop(0, rgba(tokens.amber, rich ? 0.55 : 0.42));
    glow.addColorStop(1, rgba(tokens.amber, 0));
    ctx.fillStyle = glow;
    ctx.beginPath();
    ctx.arc(point.x, point.y, 22, 0, TAU);
    ctx.fill();

    drawDiamond(ctx, point.x, point.y, orbR + 4.5);
    ctx.strokeStyle = rgba(tokens.amber, 0.85);
    ctx.lineWidth = 1.4;
    ctx.stroke();

    drawDiamond(ctx, point.x, point.y, orbR);
    ctx.fillStyle = rgba(tokens.amber, 0.96);
    ctx.fill();

    drawDiamond(ctx, point.x, point.y, orbR * 0.45);
    ctx.fillStyle = rgba(tokens.inkPrimary, 0.95);
    ctx.fill();
  } else if (isFailed) {
    const glow = ctx.createRadialGradient(point.x, point.y, 2, point.x, point.y, 20);
    glow.addColorStop(0, rgba(tokens.rose, 0.45));
    glow.addColorStop(1, rgba(tokens.rose, 0));
    ctx.fillStyle = glow;
    ctx.beginPath();
    ctx.arc(point.x, point.y, 20, 0, TAU);
    ctx.fill();

    ctx.beginPath();
    ctx.arc(point.x, point.y, orbR + 3, 0, TAU);
    ctx.strokeStyle = rgba(tokens.rose, 0.85);
    ctx.lineWidth = 1.4;
    ctx.stroke();

    ctx.beginPath();
    ctx.arc(point.x, point.y, orbR, 0, TAU);
    ctx.fillStyle = rgba(tokens.rose, 0.95);
    ctx.fill();

    const xR = orbR * 0.48;
    ctx.beginPath();
    ctx.moveTo(point.x - xR, point.y - xR);
    ctx.lineTo(point.x + xR, point.y + xR);
    ctx.moveTo(point.x + xR, point.y - xR);
    ctx.lineTo(point.x - xR, point.y + xR);
    ctx.strokeStyle = rgba(tokens.canvas, 0.95);
    ctx.lineWidth = 1.5;
    ctx.stroke();
  } else {
    const activeOrb = mark.angularSpeedRadPerSec > 0;
    const haloR = isSelected || isHovered ? orbR + 12 : activeOrb ? orbR + 9 : orbR + 4;
    const glow = ctx.createRadialGradient(point.x, point.y, 1, point.x, point.y, haloR);
    glow.addColorStop(0, rgba(providerColor, activeOrb ? 0.52 : 0.24));
    glow.addColorStop(1, rgba(providerColor, 0));
    ctx.fillStyle = glow;
    ctx.beginPath();
    ctx.arc(point.x, point.y, haloR, 0, TAU);
    ctx.fill();

    ctx.beginPath();
    ctx.arc(point.x, point.y, orbR + 2, 0, TAU);
    ctx.fillStyle = rgba(tokens.canvas, 0.9);
    ctx.fill();
    ctx.strokeStyle = rgba(providerColor, activeOrb || isSelected ? 0.9 : 0.45);
    ctx.lineWidth = isSelected || isHovered ? 1.8 : 1.2;
    ctx.stroke();

    ctx.beginPath();
    ctx.arc(point.x, point.y, orbR * 0.66, 0, TAU);
    ctx.fillStyle = rgba(providerColor, activeOrb ? 1 : 0.6);
    ctx.fill();

    if (activeOrb) {
      ctx.beginPath();
      ctx.arc(point.x, point.y, orbR * 0.28, 0, TAU);
      ctx.fillStyle = rgba(tokens.inkPrimary, 0.95);
      ctx.fill();
    }
  }

  ctx.restore();
}

function drawTargetBrackets(
  ctx: CanvasRenderingContext2D,
  center: StarPoint,
  half: number,
  color: string,
  dashed = false,
): void {
  const arm = Math.max(6, half * 0.36);
  const { x, y } = center;
  ctx.save();
  if (dashed) ctx.setLineDash([3, 3]);
  ctx.beginPath();
  ctx.moveTo(x - half, y - half + arm);
  ctx.lineTo(x - half, y - half);
  ctx.lineTo(x - half + arm, y - half);

  ctx.moveTo(x + half - arm, y - half);
  ctx.lineTo(x + half, y - half);
  ctx.lineTo(x + half, y - half + arm);

  ctx.moveTo(x + half, y + half - arm);
  ctx.lineTo(x + half, y + half);
  ctx.lineTo(x + half - arm, y + half);

  ctx.moveTo(x - half + arm, y + half);
  ctx.lineTo(x - half, y + half);
  ctx.lineTo(x - half, y + half - arm);

  ctx.strokeStyle = color;
  ctx.lineWidth = dashed ? 1.4 : 1.6;
  ctx.stroke();
  ctx.restore();
}

function scoreLabelRect(
  rect: StarScreenRect,
  obstacles: ReadonlyArray<StarScreenRect>,
  placed: ReadonlyArray<StarScreenRect>,
  viewportW: number,
  viewportH: number,
): number {
  let penalty = 0;
  // Penalize viewport clipping strongly so labels stay readable near screen edges.
  if (rect.x < 8) penalty += (8 - rect.x) * 40;
  if (rect.y < 44) penalty += (44 - rect.y) * 40;
  if (rect.x + rect.w > viewportW - 8) penalty += (rect.x + rect.w - (viewportW - 8)) * 40;
  if (rect.y + rect.h > viewportH - 42) penalty += (rect.y + rect.h - (viewportH - 42)) * 40;
  for (const box of obstacles) penalty += overlapArea(rect, box, 4) * 3;
  for (const box of placed) penalty += overlapArea(rect, box, 3) * 2;
  return penalty;
}

/** Layer 2: constellation sightlines, orchestrator stars, orbiting satellites, de-overlapped labels, and filaments. */
export function paintConstellationLive(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  scene: ConstellationScene,
  frame: OrbitalFrame,
  options: LivePaintOptions,
): void {
  const {
    palette,
    rich,
    camera,
    selectedId,
    selectedThreadId,
    focusedId,
    hoveredId,
    hoveredThreadId,
    inspectorPort,
    inspectorPortEdge,
    labels,
    projectLogos,
    plateRects,
  } = options;
  const { tokens, rgba } = palette;

  ctx.save();
  ctx.clearRect(0, 0, width, height);

  // World-space geometry pass (sightlines, rings, cores, collision chords, satellites, +N chips).
  ctx.save();
  ctx.translate(camera.panX, camera.panY);
  ctx.scale(camera.zoom, camera.zoom);

  const systemByThread = new Map(scene.systems.map((sys) => [sys.threadId, sys]));
  for (const link of scene.repoLinks) {
    const fromSys = systemByThread.get(link.fromThreadId);
    const toSys = systemByThread.get(link.toThreadId);
    if (fromSys === undefined || toSys === undefined) continue;
    const arc = computeRepoSightlineArc(link, fromSys.coreRadius, toSys.coreRadius);
    if (arc === null) continue;
    const emphasized =
      selectedThreadId === link.fromThreadId ||
      selectedThreadId === link.toThreadId ||
      hoveredThreadId === link.fromThreadId ||
      hoveredThreadId === link.toThreadId;
    const alpha = selectedThreadId !== null && !emphasized ? 0.14 : emphasized ? 0.48 : 0.3;

    ctx.save();
    ctx.beginPath();
    ctx.setLineDash([3, 6]);
    ctx.moveTo(arc.start.x, arc.start.y);
    ctx.quadraticCurveTo(arc.control.x, arc.control.y, arc.end.x, arc.end.y);
    ctx.strokeStyle = rgba(tokens.cyan, alpha);
    ctx.lineWidth = emphasized ? 1.35 : 1.05;
    ctx.stroke();

    // Crisp midpoint directional chevron aligned to the arc tangent.
    ctx.setLineDash([]);
    ctx.beginPath();
    ctx.moveTo(arc.chevronLeft.x, arc.chevronLeft.y);
    ctx.lineTo(arc.chevronTip.x, arc.chevronTip.y);
    ctx.lineTo(arc.chevronRight.x, arc.chevronRight.y);
    ctx.strokeStyle = rgba(tokens.cyan, Math.min(0.92, alpha * 1.85));
    ctx.lineWidth = emphasized ? 1.45 : 1.15;
    ctx.lineCap = "round";
    ctx.stroke();
    ctx.restore();
  }

  for (const liveSystem of frame.systems) {
    const sys = liveSystem.mark;
    const isSystemSelected = selectedThreadId === sys.threadId;
    const isSystemHovered = hoveredThreadId === sys.threadId;
    const isCoreSelected = selectedId === sys.id;
    const isCoreHovered = hoveredId === sys.id;
    const dim = selectedThreadId !== null && !isSystemSelected ? 0.34 : 1;
    const sevColor = palette.severityColor(sys.severity);

    ctx.save();
    ctx.globalAlpha = dim;

    if (sys.shellRadii.length === 0) {
      ctx.beginPath();
      ctx.setLineDash([2.5, 4.5]);
      ctx.arc(sys.center.x, sys.center.y, sys.coronaRadius, 0, TAU);
      ctx.strokeStyle = rgba(sevColor, isSystemSelected || isSystemHovered ? 0.45 : 0.25);
      ctx.lineWidth = 1.1;
      ctx.stroke();
      ctx.setLineDash([]);

      ctx.beginPath();
      for (let i = 0; i < 4; i += 1) {
        const a = (i * Math.PI) / 2;
        const r0 = sys.coronaRadius - 4;
        const r1 = sys.coronaRadius + 5;
        ctx.moveTo(sys.center.x + Math.cos(a) * r0, sys.center.y + Math.sin(a) * r0);
        ctx.lineTo(sys.center.x + Math.cos(a) * r1, sys.center.y + Math.sin(a) * r1);
      }
      ctx.strokeStyle = rgba(sevColor, 0.38);
      ctx.lineWidth = 1;
      ctx.stroke();
    } else {
      for (let s = 0; s < sys.shellRadii.length; s += 1) {
        const r = sys.shellRadii[s]!;
        ctx.beginPath();
        ctx.arc(sys.center.x, sys.center.y, r, 0, TAU);
        ctx.strokeStyle = rgba(
          s === 0 ? tokens.cyan : tokens.brand,
          isSystemSelected ? 0.38 : isSystemHovered ? 0.32 : 0.22,
        );
        ctx.lineWidth = isSystemSelected ? 1.35 : 1.05;
        ctx.stroke();
      }

      if (isSystemSelected) {
        const outerR = sys.shellRadii.at(-1)! + 12;
        ctx.beginPath();
        for (let deg = 0; deg < 360; deg += 5) {
          const rad = (deg * Math.PI) / 180;
          const major = deg % 30 === 0;
          const len = major ? 7 : 3;
          ctx.moveTo(sys.center.x + Math.cos(rad) * outerR, sys.center.y + Math.sin(rad) * outerR);
          ctx.lineTo(
            sys.center.x + Math.cos(rad) * (outerR + len),
            sys.center.y + Math.sin(rad) * (outerR + len),
          );
        }
        ctx.strokeStyle = rgba(tokens.cyan, 0.36);
        ctx.lineWidth = 1;
        ctx.stroke();
      }
    }

    const auraR = sys.coreRadius * (rich ? 2.4 : 2);
    const aura = ctx.createRadialGradient(
      sys.center.x,
      sys.center.y,
      2,
      sys.center.x,
      sys.center.y,
      auraR,
    );
    aura.addColorStop(0, rgba(sevColor, sys.severity === "quiet" ? 0.2 : 0.36));
    aura.addColorStop(0.5, rgba(tokens.brand, 0.14));
    aura.addColorStop(1, rgba(tokens.brand, 0));
    ctx.fillStyle = aura;
    ctx.beginPath();
    ctx.arc(sys.center.x, sys.center.y, auraR, 0, TAU);
    ctx.fill();

    const ringOuter = sys.coreRadius + 6;
    ctx.beginPath();
    ctx.arc(sys.center.x, sys.center.y, ringOuter, 0, TAU);
    ctx.strokeStyle = rgba(
      sys.severity === "failed" || sys.severity === "attention" ? sevColor : tokens.brand,
      isCoreSelected || isCoreHovered ? 0.9 : 0.6,
    );
    ctx.lineWidth = 1.25;
    ctx.stroke();

    ctx.beginPath();
    for (let i = 0; i < 24; i += 1) {
      const a = (i * TAU) / 24;
      const major = i % 6 === 0;
      const r0 = ringOuter + 1.5;
      const r1 = ringOuter + (major ? 5.5 : 3);
      ctx.moveTo(sys.center.x + Math.cos(a) * r0, sys.center.y + Math.sin(a) * r0);
      ctx.lineTo(sys.center.x + Math.cos(a) * r1, sys.center.y + Math.sin(a) * r1);
    }
    ctx.strokeStyle = rgba(tokens.brand, 0.45);
    ctx.lineWidth = 1;
    ctx.stroke();

    ctx.beginPath();
    ctx.arc(sys.center.x, sys.center.y, sys.coreRadius, 0, TAU);
    ctx.fillStyle = rgba(tokens.canvas, 0.94);
    ctx.fill();

    const logo = projectLogos?.get(sys.projectId);
    const drewLogo =
      logo !== undefined &&
      paintStarCoreLogo(ctx, sys.center.x, sys.center.y, sys.coreRadius, logo);
    if (!drewLogo) {
      drawFourPointStar(
        ctx,
        sys.center.x,
        sys.center.y,
        sys.coreRadius * 0.62,
        sys.coreRadius * 0.21,
      );
      ctx.fillStyle = rgba(sevColor, sys.severity === "quiet" ? 0.45 : 0.9);
      ctx.fill();
      ctx.strokeStyle = rgba(tokens.inkPrimary, 0.92);
      ctx.lineWidth = 1;
      ctx.stroke();

      ctx.beginPath();
      ctx.arc(sys.center.x, sys.center.y, sys.coreRadius * 0.14, 0, TAU);
      ctx.fillStyle = rgba(tokens.inkPrimary, 0.95);
      ctx.fill();
    }

    ctx.beginPath();
    ctx.arc(sys.center.x, sys.center.y, sys.coreRadius, 0, TAU);
    ctx.strokeStyle = rgba(sevColor, isCoreSelected || isCoreHovered ? 1 : 0.85);
    ctx.lineWidth = isCoreSelected ? 2 : 1.5;
    ctx.stroke();

    // Double-stroked rose-edged amber warning bands for visible shared-edit chords.
    for (const chord of liveSystem.collisions) {
      const chordSelected = selectedId === chord.mark.id;
      const chordHovered = hoveredId === chord.mark.id;
      const emphasized = chordSelected || chordHovered;
      ctx.save();
      ctx.lineCap = "round";
      ctx.beginPath();
      for (const seg of chord.segments) {
        ctx.moveTo(seg.from.x, seg.from.y);
        ctx.quadraticCurveTo(seg.control.x, seg.control.y, seg.to.x, seg.to.y);
      }
      ctx.setLineDash([]);
      ctx.strokeStyle = rgba(tokens.rose, emphasized ? 0.8 : 0.56);
      ctx.lineWidth = emphasized ? 5.2 : 4.2;
      ctx.stroke();

      ctx.beginPath();
      for (const seg of chord.segments) {
        ctx.moveTo(seg.from.x, seg.from.y);
        ctx.quadraticCurveTo(seg.control.x, seg.control.y, seg.to.x, seg.to.y);
      }
      ctx.setLineDash([5, 3]);
      ctx.strokeStyle = rgba(tokens.amber, emphasized ? 1 : 0.92);
      ctx.lineWidth = emphasized ? 2.2 : 1.7;
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.restore();
    }

    for (const liveSat of liveSystem.satellites) {
      paintSatelliteBody(ctx, liveSat, options, dim);
    }

    if (sys.overflowCollision !== null) {
      const ovCol = sys.overflowCollision;
      const ovColSelected =
        selectedId === ovCol.id ||
        ovCol.collisions.some((entry) => `path:${sys.threadId}:${entry.path}` === selectedId);
      const ovColHovered = hoveredId === ovCol.id;
      const badgeLabel = `!${ovCol.collisionCount}`;
      ctx.save();
      ctx.font = `700 9.5px ${MONO_FONT}`;
      const tw = ctx.measureText(badgeLabel).width;
      const pw = Math.max(24, tw + 12);
      const ph = 18;
      const bx = ovCol.point.x - pw / 2;
      const by = ovCol.point.y - ph / 2;
      drawChamferedRect(ctx, bx, by, pw, ph, 4);
      ctx.fillStyle = rgba(tokens.panel, 0.97);
      ctx.fill();
      ctx.strokeStyle = rgba(tokens.rose, ovColSelected || ovColHovered ? 1 : 0.9);
      ctx.lineWidth = ovColSelected || ovColHovered ? 2.2 : 1.7;
      ctx.stroke();
      drawChamferedRect(ctx, bx + 1.5, by + 1.5, pw - 3, ph - 3, 3);
      ctx.strokeStyle = rgba(tokens.amber, ovColSelected || ovColHovered ? 0.95 : 0.72);
      ctx.lineWidth = 0.9;
      ctx.stroke();
      ctx.fillStyle = rgba(tokens.amber, 1);
      ctx.textBaseline = "middle";
      ctx.fillText(badgeLabel, ovCol.point.x - tw / 2, ovCol.point.y + 0.5);
      ctx.restore();
    }

    if (sys.overflow !== null) {
      const ov = sys.overflow;
      const ovSelected = selectedId === ov.id;
      const ovHovered = hoveredId === ov.id;
      const hasHiddenCollision = sys.overflowCollision !== null;
      const label = `+${ov.count}`;
      ctx.font = `600 10.5px ${MONO_FONT}`;
      const tw = ctx.measureText(label).width;
      const pw = tw + 12;
      const ph = 20;
      drawRoundedRect(ctx, ov.point.x - pw / 2, ov.point.y - ph / 2, pw, ph, 5);
      ctx.fillStyle = rgba(tokens.panel, 0.96);
      ctx.fill();
      ctx.strokeStyle = hasHiddenCollision
        ? rgba(tokens.rose, ovSelected || ovHovered ? 1 : 0.82)
        : rgba(tokens.cyan, ovSelected || ovHovered ? 0.95 : 0.65);
      ctx.lineWidth = ovSelected || ovHovered ? 1.6 : 1.1;
      ctx.stroke();
      ctx.fillStyle = rgba(hasHiddenCollision ? tokens.amber : tokens.cyan, 0.98);
      ctx.textBaseline = "middle";
      ctx.fillText(label, ov.point.x - tw / 2, ov.point.y + 0.5);
    }

    ctx.restore();
  }

  ctx.restore(); // end world transform

  // 2. Screen-space label placement pass (avoids covering star cores, satellites, beacons, or edges).
  const obstacles: StarScreenRect[] = [];
  for (const liveSys of frame.systems) {
    const sys = liveSys.mark;
    const coreScreen = worldToScreen(sys.center, camera);
    const coreR = (sys.coreRadius + 6) * camera.zoom;
    obstacles.push({
      x: coreScreen.x - coreR,
      y: coreScreen.y - coreR,
      w: coreR * 2,
      h: coreR * 2,
    });
    for (const sat of liveSys.satellites) {
      const satScreen = worldToScreen(sat.point, camera);
      const r = 13;
      obstacles.push({ x: satScreen.x - r, y: satScreen.y - r, w: r * 2, h: r * 2 });
    }
    if (sys.overflow !== null) {
      const ovScreen = worldToScreen(sys.overflow.point, camera);
      obstacles.push({ x: ovScreen.x - 20, y: ovScreen.y - 12, w: 40, h: 24 });
    }
    if (sys.overflowCollision !== null) {
      const ovColScreen = worldToScreen(sys.overflowCollision.point, camera);
      obstacles.push({ x: ovColScreen.x - 16, y: ovColScreen.y - 11, w: 32, h: 22 });
    }
  }

  const plateObstacles: ReadonlyArray<StarScreenRect> =
    plateRects !== undefined && plateRects.length > 0
      ? plateRects
      : frame.systems.map((liveSys) => {
          const plate = computeStarPlatePlacement(liveSys.mark, camera, width, height);
          return { x: plate.x, y: plate.y, w: plate.width, h: plate.height };
        });

  const placedLabels: StarScreenRect[] = [...plateObstacles];
  const showSatelliteLabels = camera.zoom >= 0.72 && scene.systems.length <= 6;

  // Place chamfered/notched shared-edit file-path pills clear of DOM plates and star cores.
  for (const liveSys of frame.systems) {
    const sys = liveSys.mark;
    const isSystemSelected = selectedThreadId === sys.threadId;
    const dim = selectedThreadId !== null && !isSystemSelected ? 0.34 : 1;
    for (const chord of liveSys.collisions) {
      const chordSelected = selectedId === chord.mark.id;
      const chordHovered = hoveredId === chord.mark.id;
      const emphasized = chordSelected || chordHovered;
      const midScreen = worldToScreen(chord.mid, camera);
      const pathText = compactCollisionPath(chord.mark.path, 22);
      ctx.font = `600 8.5px ${MONO_FONT}`;
      const kickerW = ctx.measureText(labels.sharedEdit).width;
      ctx.font = `500 9.5px ${MONO_FONT}`;
      const pathW = ctx.measureText(pathText).width;
      const pillW = Math.max(kickerW, pathW) + 18;
      const pillH = 26;
      const pillRect = placeCollisionPillRect(
        midScreen,
        pillW,
        pillH,
        obstacles,
        placedLabels,
        width,
        height,
      );
      placedLabels.push(pillRect);

      const pillCenterX = pillRect.x + pillRect.w / 2;
      const pillCenterY = pillRect.y + pillRect.h / 2;

      ctx.save();
      ctx.globalAlpha = dim;
      if (Math.hypot(pillCenterX - midScreen.x, pillCenterY - midScreen.y) > 8) {
        ctx.beginPath();
        ctx.moveTo(midScreen.x, midScreen.y);
        ctx.lineTo(pillCenterX, pillCenterY);
        ctx.strokeStyle = rgba(tokens.amber, 0.55);
        ctx.lineWidth = 1;
        ctx.stroke();
      }
      drawChamferedRect(ctx, pillRect.x, pillRect.y, pillRect.w, pillRect.h, 5);
      ctx.fillStyle = rgba(tokens.panel, 0.96);
      ctx.fill();
      ctx.strokeStyle = rgba(tokens.rose, emphasized ? 0.98 : 0.78);
      ctx.lineWidth = emphasized ? 1.8 : 1.3;
      ctx.stroke();

      drawChamferedRect(ctx, pillRect.x + 1.5, pillRect.y + 1.5, pillRect.w - 3, pillRect.h - 3, 4);
      ctx.strokeStyle = rgba(tokens.amber, emphasized ? 0.95 : 0.65);
      ctx.lineWidth = 0.8;
      ctx.stroke();

      ctx.textBaseline = "middle";
      ctx.font = `600 8.5px ${MONO_FONT}`;
      ctx.fillStyle = rgba(tokens.rose, 0.96);
      ctx.fillText(labels.sharedEdit, pillCenterX - kickerW / 2, pillRect.y + 8.5);
      ctx.font = `500 9.5px ${MONO_FONT}`;
      ctx.fillStyle = rgba(tokens.amber, 0.98);
      ctx.fillText(pathText, pillCenterX - pathW / 2, pillRect.y + 19);
      ctx.restore();
    }
  }

  // Place satellite callouts (eliding low-priority ones only if they would collide with a mark/plate).
  for (const liveSys of frame.systems) {
    const sys = liveSys.mark;
    const isSystemSelected = selectedThreadId === sys.threadId;
    const isSystemHovered = hoveredThreadId === sys.threadId;
    const dim = selectedThreadId !== null && !isSystemSelected ? 0.34 : 1;
    for (const liveSat of liveSys.satellites) {
      const { mark, angleRad, point } = liveSat;
      const isAttention = mark.state === "needs_you" || mark.state === "paused";
      const isFailed = mark.state === "failed";
      const isSelected = selectedId === mark.id;
      const isHovered = hoveredId === mark.id;
      const urgent = isAttention || isFailed || isSelected || isHovered;
      if (!urgent && !showSatelliteLabels && !isSystemSelected && !isSystemHovered) continue;

      const isMoon = mark.parentSeatId !== null;
      const badge = isAttention
        ? mark.state === "paused"
          ? labels.paused
          : labels.needsYou
        : isFailed
          ? labels.failed
          : null;
      const text =
        badge !== null
          ? `${mark.shortLabel} · ${badge}`
          : `${mark.providerLabel.toLowerCase()} · ${mark.shortLabel}`;
      ctx.font = `500 ${isMoon ? 9.5 : 10.5}px ${MONO_FONT}`;
      const textW = ctx.measureText(text).width;
      const padX = 6;
      const pillW = textW + padX * 2;
      const pillH = isMoon ? 16 : 18;
      const screenPt = worldToScreen(point, camera);
      const offset = (isMoon ? 9 : 13) * Math.max(0.75, Math.min(1.2, camera.zoom));
      const rightFirst = Math.cos(angleRad) >= -0.12;

      const candidates: ReadonlyArray<StarScreenRect> = rightFirst
        ? [
            { x: screenPt.x + offset, y: screenPt.y - pillH / 2, w: pillW, h: pillH },
            { x: screenPt.x - offset - pillW, y: screenPt.y - pillH / 2, w: pillW, h: pillH },
            { x: screenPt.x - pillW / 2, y: screenPt.y - offset - pillH, w: pillW, h: pillH },
            { x: screenPt.x - pillW / 2, y: screenPt.y + offset, w: pillW, h: pillH },
          ]
        : [
            { x: screenPt.x - offset - pillW, y: screenPt.y - pillH / 2, w: pillW, h: pillH },
            { x: screenPt.x + offset, y: screenPt.y - pillH / 2, w: pillW, h: pillH },
            { x: screenPt.x - pillW / 2, y: screenPt.y - offset - pillH, w: pillW, h: pillH },
            { x: screenPt.x - pillW / 2, y: screenPt.y + offset, w: pillW, h: pillH },
          ];

      let bestRect = candidates[0]!;
      let bestPenalty = Number.POSITIVE_INFINITY;
      for (const candidate of candidates) {
        const score = scoreLabelRect(candidate, obstacles, placedLabels, width, height);
        if (score < bestPenalty) {
          bestPenalty = score;
          bestRect = candidate;
          if (score === 0) break;
        }
      }
      // Elide non-urgent satellite labels that would crowd another mark or plate.
      if (!urgent && bestPenalty > 400) continue;
      placedLabels.push(bestRect);

      const providerColor = palette.providerColor(mark.providerKey);
      ctx.save();
      ctx.globalAlpha = dim;
      drawRoundedRect(ctx, bestRect.x, bestRect.y, bestRect.w, bestRect.h, 4);
      ctx.fillStyle = rgba(tokens.panel, isAttention || isFailed ? 0.94 : 0.84);
      ctx.fill();
      ctx.strokeStyle = isAttention
        ? rgba(tokens.amber, 0.72)
        : isFailed
          ? rgba(tokens.rose, 0.72)
          : rgba(providerColor, isSelected || isHovered ? 0.65 : 0.28);
      ctx.lineWidth = 1;
      ctx.stroke();

      ctx.fillStyle = isAttention
        ? rgba(tokens.amber, 0.98)
        : isFailed
          ? rgba(tokens.rose, 0.98)
          : rgba(tokens.inkPrimary, isSelected || isHovered ? 0.98 : 0.88);
      ctx.textBaseline = "middle";
      ctx.fillText(text, bestRect.x + padX, bestRect.y + bestRect.h / 2 + 0.5);
      ctx.restore();
    }
  }

  // 3. Screen-space focus brackets (live orbital coordinates, never stale DOM offsets).
  if (focusedId !== null && focusedId !== selectedId) {
    const focusAnchor = resolveMarkAnchor(scene, frame, focusedId, camera.zoom);
    if (focusAnchor !== null) {
      drawTargetBrackets(
        ctx,
        worldToScreen(focusAnchor.point, camera),
        focusAnchor.half + 3,
        rgba(tokens.inkPrimary, 0.85),
        true,
      );
    }
  }

  // 4. Selection target brackets + leader filament to floating HUD inspector.
  if (selectedId !== null) {
    const anchor = resolveMarkAnchor(scene, frame, selectedId, camera.zoom);
    if (anchor !== null) {
      const screenPos = worldToScreen(anchor.point, camera);
      drawTargetBrackets(ctx, screenPos, anchor.half, rgba(tokens.cyan, 0.95));

      if (inspectorPort !== null) {
        const route = computeInspectorTetherRoute(
          screenPos,
          anchor.half,
          inspectorPort,
          plateObstacles,
          width,
          height,
          inspectorPortEdge,
        );

        ctx.save();
        ctx.lineCap = "round";
        traceRoundedPolyline(ctx, route.points);
        ctx.strokeStyle = rgba(tokens.cyan, 0.24);
        ctx.lineWidth = 4;
        ctx.stroke();

        traceRoundedPolyline(ctx, route.points);
        ctx.strokeStyle = rgba(tokens.cyan, 0.9);
        ctx.lineWidth = 1.45;
        ctx.stroke();

        ctx.beginPath();
        ctx.arc(route.port.x, route.port.y, 3.2, 0, TAU);
        ctx.fillStyle = rgba(tokens.cyan, 1);
        ctx.fill();
        ctx.restore();
      }
    }
  }

  ctx.restore();
}
