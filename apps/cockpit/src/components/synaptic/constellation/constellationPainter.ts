import type { CanonicalProviderKey } from "../../../state/providerOptions.ts";
import {
  STAR_PLATE_CORONA_GAP,
  STAR_PLATE_ESTIMATED_HEIGHT,
  STAR_PLATE_ORBIT_GAP,
  STAR_PLATE_WIDTH,
  isDenseLabelSystem,
  isDenseSwarmSystem,
  rankUrgentSatellites,
  resolveMarkAnchor,
  shouldShowSatelliteLabel,
  starPlateScale,
  type CollisionMark,
  type ConstellationScene,
  type LiveCollisionChord,
  type LiveSatellitePosition,
  type NodeSeverity,
  type OrbitalFrame,
  type RepoConstellationLink,
  type SatelliteMark,
  type StarPoint,
  type StarScreenRect,
  type StarSystemMark,
} from "./constellationScene.ts";

export { STAR_PLATE_WIDTH };
export type { StarScreenRect };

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
  /** Precomputed shared collision-pill layout so Canvas drawing & hit-testing share exact rects. */
  readonly collisionPillLayout?: CollisionPillLayout;
  /** Elapsed motion clock in seconds used by Overdrive radar sweeps, photon pulses, and shockwaves. */
  readonly timeSec?: number | undefined;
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

export interface PlacedCollisionPill {
  readonly id: string;
  readonly threadId: string;
  readonly mark: CollisionMark;
  readonly chord: LiveCollisionChord;
  readonly midScreen: StarPoint;
  readonly rect: StarScreenRect;
  readonly pathText: string;
  readonly kickerWidth: number;
  readonly pathWidth: number;
}

export interface CollisionPillLayout {
  readonly obstacles: ReadonlyArray<StarScreenRect>;
  readonly plateObstacles: ReadonlyArray<StarScreenRect>;
  readonly pills: ReadonlyArray<PlacedCollisionPill>;
  readonly pillById: ReadonlyMap<string, PlacedCollisionPill>;
}

export interface PlacedSatelliteCallout {
  readonly id: string;
  readonly threadId: string;
  readonly mark: SatelliteMark;
  readonly text: string;
  readonly rect: StarScreenRect;
  readonly padX: number;
  readonly isMoon: boolean;
  readonly isAttention: boolean;
  readonly isFailed: boolean;
  readonly isInteractive: boolean;
  readonly dimmed: boolean;
}

export interface PlacedUrgentOverflowBadge {
  readonly id: string;
  readonly threadId: string;
  readonly count: number;
  readonly text: string;
  readonly rect: StarScreenRect;
  readonly padX: number;
  readonly hasFailed: boolean;
  readonly dimmed: boolean;
}

export interface SatelliteCalloutLayout {
  readonly callouts: ReadonlyArray<PlacedSatelliteCallout>;
  readonly urgentBadges: ReadonlyArray<PlacedUrgentOverflowBadge>;
}

export interface SatelliteCalloutLayoutOptions {
  readonly selectedId: string | null;
  readonly selectedThreadId: string | null;
  readonly focusedId: string | null;
  readonly hoveredId: string | null;
  readonly hoveredThreadId: string | null;
  readonly labels: Pick<StarPaintLabels, "needsYou" | "paused" | "failed">;
  readonly measureTextWidth?: (text: string, font: string) => number;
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
export const STAR_LOGO_CLIP_INSET = 1.5;
export const STAR_LOGO_BOX_RATIO = 1.58;
export const NARROW_VIEWPORT_MAX_WIDTH = 720;
export const NARROW_VIEWPORT_MEDIA_QUERY = `(max-width: ${NARROW_VIEWPORT_MAX_WIDTH}px)`;
export const COLLISION_PILL_HEIGHT = 26;
const COLLISION_KICKER_FONT = `600 8.5px ${MONO_FONT}`;
const COLLISION_PATH_FONT = `500 9.5px ${MONO_FONT}`;
const TETHER_PLATE_PAD = 10;
const TETHER_CORNER_RADIUS = 10;
const TETHER_CACHE_MAX_ENTRIES = 32;

/** Single source of truth for the <=720px viewport bottom-sheet breakpoint across CSS, Inspector port, and tether routing. */
export function isNarrowConstellationViewport(): boolean {
  const mql = globalThis.matchMedia?.(NARROW_VIEWPORT_MEDIA_QUERY);
  if (mql !== undefined && mql.matches) return true;
  return typeof globalThis.innerWidth === "number" && globalThis.innerWidth > 0
    ? globalThis.innerWidth <= NARROW_VIEWPORT_MAX_WIDTH
    : false;
}

export function subscribeNarrowConstellationViewport(onChange: () => void): () => void {
  const list = globalThis.matchMedia?.(NARROW_VIEWPORT_MEDIA_QUERY);
  list?.addEventListener("change", onChange);
  globalThis.addEventListener?.("resize", onChange);
  return () => {
    list?.removeEventListener("change", onChange);
    globalThis.removeEventListener?.("resize", onChange);
  };
}

const tetherRouteCache = new Map<string, InspectorTetherRoute>();
const plateRectsKeyCache = new WeakMap<ReadonlyArray<StarScreenRect>, string>();

export function resetConstellationPainterCachesForTest(): void {
  tetherRouteCache.clear();
}

function serializePlateRects(rects: ReadonlyArray<StarScreenRect>): string {
  if (rects.length === 0) return "";
  const cached = plateRectsKeyCache.get(rects);
  if (cached !== undefined) return cached;
  let key = "";
  for (let i = 0; i < rects.length; i += 1) {
    const r = rects[i]!;
    key += `${round2(r.x)},${round2(r.y)},${round2(r.w)},${round2(r.h)};`;
  }
  plateRectsKeyCache.set(rects, key);
  return key;
}

function cacheTetherRoute(key: string, route: InspectorTetherRoute): InspectorTetherRoute {
  if (tetherRouteCache.size >= TETHER_CACHE_MAX_ENTRIES) {
    const oldest = tetherRouteCache.keys().next().value;
    if (oldest !== undefined) tetherRouteCache.delete(oldest);
  }
  tetherRouteCache.set(key, route);
  return route;
}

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
  const scale = starPlateScale(camera.zoom);
  const width = STAR_PLATE_WIDTH * scale;
  const height = STAR_PLATE_ESTIMATED_HEIGHT * scale;
  const orbitClearance =
    sys.shellRadii.length > 0
      ? Math.round(sys.envelopeRadius * camera.zoom + STAR_PLATE_ORBIT_GAP * scale)
      : Math.round(sys.coronaRadius * camera.zoom + STAR_PLATE_CORONA_GAP * scale);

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
 * clean rounded elbows, short-circuiting on a clear direct 2-point segment in O(n) and caching
 * identical routes across frames.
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
  const roundedPort: StarPoint = { x: round2(port.x), y: round2(port.y) };

  const cacheKey = `${start.x},${start.y}|${roundedPort.x},${roundedPort.y}|${anchorEdge}|${Math.round(viewportWidth)}x${Math.round(viewportHeight)}|${serializePlateRects(plateObstacles)}`;
  const cachedRoute = tetherRouteCache.get(cacheKey);
  if (cachedRoute !== undefined) return cachedRoute;

  const obstaclePad = TETHER_PLATE_PAD - 2;
  const segmentClear = (a: StarPoint, b: StarPoint): boolean => {
    for (let i = 0; i < plateObstacles.length; i += 1) {
      if (segmentIntersectsRect(a, b, plateObstacles[i]!, obstaclePad)) {
        return false;
      }
    }
    return true;
  };

  // Stage 1: Direct 2-point segment (O(n)) — return immediately when clear before generating corridor detours.
  if (segmentClear(start, roundedPort)) {
    const directPoints = simplifyWaypoints([start, roundedPort]);
    return cacheTetherRoute(cacheKey, {
      points: directPoints,
      svgPath: buildRoundedPolylineSvgPath(directPoints),
      anchorEdge,
      port: roundedPort,
    });
  }

  const approach: StarPoint =
    anchorEdge === "top"
      ? {
          x: roundedPort.x,
          y: round2(
            roundedPort.y >= start.y
              ? Math.max(Math.min(start.y, roundedPort.y - 8), roundedPort.y - 24)
              : Math.min(Math.max(start.y, roundedPort.y + 8), roundedPort.y + 24),
          ),
        }
      : {
          x: round2(
            roundedPort.x >= start.x
              ? Math.max(Math.min(start.x + 14, roundedPort.x - 10), roundedPort.x - 28)
              : Math.min(Math.max(start.x - 14, roundedPort.x + 10), roundedPort.x + 28),
          ),
          y: roundedPort.y,
        };

  const scoreRoute = (
    pts: ReadonlyArray<StarPoint>,
  ): { readonly hits: number; readonly score: number } => {
    let hits = 0;
    let length = 0;
    for (let i = 0; i < pts.length - 1; i += 1) {
      const a = pts[i]!;
      const b = pts[i + 1]!;
      length += Math.hypot(b.x - a.x, b.y - a.y);
      for (let j = 0; j < plateObstacles.length; j += 1) {
        if (segmentIntersectsRect(a, b, plateObstacles[j]!, obstaclePad)) {
          hits += 1;
        }
      }
    }
    const bends = Math.max(0, pts.length - 2);
    return { hits, score: hits * 100_000 + length + bends * 24 };
  };

  let bestPoints: ReadonlyArray<StarPoint> = [];
  let bestHits = Number.POSITIVE_INFINITY;
  let bestScore = Number.POSITIVE_INFINITY;

  const consider = (raw: ReadonlyArray<StarPoint>): void => {
    const simplified = simplifyWaypoints(raw);
    const result = scoreRoute(simplified);
    if (result.score < bestScore) {
      bestScore = result.score;
      bestHits = result.hits;
      bestPoints = simplified;
    }
  };

  // Stage 2: Simple O(1) L/Z elbows around the approach axis.
  if (anchorEdge === "top") {
    const midY = (start.y + approach.y) / 2;
    consider([start, { x: start.x, y: approach.y }, approach, roundedPort]);
    consider([start, { x: approach.x, y: start.y }, approach, roundedPort]);
    consider([start, { x: start.x, y: midY }, { x: approach.x, y: midY }, approach, roundedPort]);
  } else {
    const midX = (start.x + approach.x) / 2;
    consider([start, { x: approach.x, y: start.y }, approach, roundedPort]);
    consider([start, { x: start.x, y: approach.y }, approach, roundedPort]);
    consider([start, { x: midX, y: start.y }, { x: midX, y: approach.y }, approach, roundedPort]);
  }

  if (bestHits > 0) {
    // Stage 3: 1-axis corridor detours around plate edges.
    const clampX = (x: number) => Math.max(10, Math.min(viewportWidth - 10, x));
    const clampY = (y: number) => Math.max(10, Math.min(viewportHeight - 10, y));
    const corridorYs = new Set<number>([14, Math.max(14, viewportHeight - 14)]);
    const corridorXs = new Set<number>([14, Math.max(14, viewportWidth - 14)]);
    for (const rect of plateObstacles) {
      corridorYs.add(round2(clampY(rect.y - TETHER_PLATE_PAD)));
      corridorYs.add(round2(clampY(rect.y + rect.h + TETHER_PLATE_PAD)));
      corridorXs.add(round2(clampX(rect.x - TETHER_PLATE_PAD)));
      corridorXs.add(round2(clampX(rect.x + rect.w + TETHER_PLATE_PAD)));
    }

    for (const cy of corridorYs) {
      consider([start, { x: start.x, y: cy }, { x: approach.x, y: cy }, approach, roundedPort]);
    }
    for (const cx of corridorXs) {
      consider([start, { x: cx, y: start.y }, { x: cx, y: approach.y }, approach, roundedPort]);
    }

    // Stage 4: 2-axis escape corridors only when no 1-axis detour is clear, pruned by clear entry/exit legs.
    if (bestHits > 0) {
      const xs = [...corridorXs];
      const ys = [...corridorYs];
      const clearStartXs = xs.filter((cx) => segmentClear(start, { x: cx, y: start.y }));
      const clearApproachYs = ys.filter((cy) => segmentClear({ x: approach.x, y: cy }, approach));
      const routeAXs = clearStartXs.length > 0 ? clearStartXs : xs;
      const routeAYs = clearApproachYs.length > 0 ? clearApproachYs : ys;
      for (const cx of routeAXs) {
        for (const cy of routeAYs) {
          if (
            bestHits === 0 &&
            Math.abs(cx - start.x) +
              Math.abs(cy - start.y) +
              Math.abs(approach.x - cx) +
              Math.abs(approach.y - cy) >=
              bestScore
          ) {
            continue;
          }
          consider([
            start,
            { x: cx, y: start.y },
            { x: cx, y: cy },
            { x: approach.x, y: cy },
            approach,
            roundedPort,
          ]);
        }
      }

      const clearStartYs = ys.filter((cy) => segmentClear(start, { x: start.x, y: cy }));
      const clearApproachXs = xs.filter((cx) => segmentClear({ x: cx, y: approach.y }, approach));
      const routeBXs = clearApproachXs.length > 0 ? clearApproachXs : xs;
      const routeBYs = clearStartYs.length > 0 ? clearStartYs : ys;
      for (const cy of routeBYs) {
        for (const cx of routeBXs) {
          if (
            bestHits === 0 &&
            Math.abs(cy - start.y) +
              Math.abs(cx - start.x) +
              Math.abs(approach.y - cy) +
              Math.abs(approach.x - cx) >=
              bestScore
          ) {
            continue;
          }
          consider([
            start,
            { x: start.x, y: cy },
            { x: cx, y: cy },
            { x: cx, y: approach.y },
            approach,
            roundedPort,
          ]);
        }
      }
    }
  }

  return cacheTetherRoute(cacheKey, {
    points: bestPoints,
    svgPath: buildRoundedPolylineSvgPath(bestPoints),
    anchorEdge,
    port: roundedPort,
  });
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

/**
 * Shared final screen-space collision-pill layout helper used by Canvas drawing,
 * Canvas click/hover hit-testing, and SVG collision-pill & hit-button placement.
 */
export function computeCollisionPillLayout(
  frame: OrbitalFrame,
  camera: StarCamera,
  viewportWidth: number,
  viewportHeight: number,
  sharedEditLabel: string,
  plateRects?: ReadonlyArray<StarScreenRect>,
  measureTextWidth?: (text: string, font: string) => number,
): CollisionPillLayout {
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
          const plate = computeStarPlatePlacement(
            liveSys.mark,
            camera,
            viewportWidth,
            viewportHeight,
          );
          return { x: plate.x, y: plate.y, w: plate.width, h: plate.height };
        });

  const placed: StarScreenRect[] = [...plateObstacles];
  const pills: PlacedCollisionPill[] = [];
  const pillById = new Map<string, PlacedCollisionPill>();

  const kickerWidth =
    measureTextWidth !== undefined
      ? measureTextWidth(sharedEditLabel, COLLISION_KICKER_FONT)
      : sharedEditLabel.length * 5.8;

  for (const liveSys of frame.systems) {
    const threadId = liveSys.mark.threadId;
    for (const chord of liveSys.collisions) {
      const midScreen = worldToScreen(chord.mid, camera);
      const pathText = compactCollisionPath(chord.mark.path, 22);
      const pathWidth =
        measureTextWidth !== undefined
          ? measureTextWidth(pathText, COLLISION_PATH_FONT)
          : pathText.length * 6.2;
      const pillW = Math.max(82, Math.round(Math.max(kickerWidth, pathWidth) + 18));
      const rect = placeCollisionPillRect(
        midScreen,
        pillW,
        COLLISION_PILL_HEIGHT,
        obstacles,
        placed,
        viewportWidth,
        viewportHeight,
      );
      placed.push(rect);
      const item: PlacedCollisionPill = {
        id: chord.mark.id,
        threadId,
        mark: chord.mark,
        chord,
        midScreen,
        rect,
        pathText,
        kickerWidth,
        pathWidth,
      };
      pills.push(item);
      pillById.set(item.id, item);
    }
  }

  return { obstacles, plateObstacles, pills, pillById };
}

export function formatSatelliteCalloutText(
  mark: Pick<SatelliteMark, "state" | "label" | "shortLabel" | "providerLabel">,
  labels: Pick<StarPaintLabels, "needsYou" | "paused" | "failed">,
  interactive = false,
): string {
  const displayLabel = interactive ? mark.label : mark.shortLabel;
  const badge =
    mark.state === "paused"
      ? labels.paused
      : mark.state === "needs_you"
        ? labels.needsYou
        : mark.state === "failed"
          ? labels.failed
          : null;
  return badge !== null
    ? `${displayLabel} · ${badge}`
    : `${mark.providerLabel.toLowerCase()} · ${displayLabel}`;
}

/**
 * Shared screen-space satellite callout placement for both Canvas and SVG tiers.
 * Dense star systems (>8 satellites) suppress routine ambient labels while always keeping
 * top MAX_DENSE_URGENT_LABELS (4) urgent callouts (failed > needs_you > paused), exposing a
 * compact +N urgent badge for any remaining urgent seats, and revealing full mark.label on interaction.
 */
export function computeSatelliteCalloutLayout(
  scene: ConstellationScene,
  frame: OrbitalFrame,
  camera: StarCamera,
  viewportWidth: number,
  viewportHeight: number,
  pillLayout: CollisionPillLayout,
  options: SatelliteCalloutLayoutOptions,
): SatelliteCalloutLayout {
  const {
    selectedId,
    selectedThreadId,
    focusedId,
    hoveredId,
    hoveredThreadId,
    labels,
    measureTextWidth,
  } = options;
  const { obstacles, plateObstacles, pills } = pillLayout;
  const placedLabels: StarScreenRect[] = [...plateObstacles, ...pills.map((pill) => pill.rect)];
  const showBaseAmbient = camera.zoom >= 0.72 && scene.systems.length <= 6;
  const callouts: PlacedSatelliteCallout[] = [];
  const urgentBadges: PlacedUrgentOverflowBadge[] = [];

  for (const liveSys of frame.systems) {
    const sys = liveSys.mark;
    const isSystemSelected = selectedThreadId === sys.threadId;
    const isSystemHovered = hoveredThreadId === sys.threadId;
    const dimmed = selectedThreadId !== null && !isSystemSelected;
    const systemSatelliteCount = liveSys.satellites.length;
    const urgentRanking = rankUrgentSatellites(liveSys.satellites.map((sat) => sat.mark));
    const systemUrgentCount = urgentRanking.totalUrgent;
    const showAmbientLabels = showBaseAmbient || isSystemSelected || isSystemHovered;

    // Place interactive and highest-priority urgent callouts first so they always claim unblocked space.
    const candidatesToPlace: Array<{
      readonly liveSat: LiveSatellitePosition;
      readonly isAttention: boolean;
      readonly isFailed: boolean;
      readonly isUrgent: boolean;
      readonly isInteractive: boolean;
      readonly priority: number;
      readonly urgentRank: number;
    }> = [];
    for (const liveSat of liveSys.satellites) {
      const { mark } = liveSat;
      const isAttention = mark.state === "needs_you" || mark.state === "paused";
      const isFailed = mark.state === "failed";
      const isUrgent = isAttention || isFailed;
      const isSelected = selectedId === mark.id;
      const isHovered = hoveredId === mark.id;
      const isFocused = focusedId === mark.id;
      const urgentRank = urgentRanking.rankById.get(mark.id);
      if (
        !shouldShowSatelliteLabel({
          systemSatelliteCount,
          systemUrgentCount,
          ...(urgentRank !== undefined ? { urgentRank } : {}),
          isSelected,
          isHovered,
          isFocused,
          isUrgent,
          showAmbientLabels,
        })
      ) {
        continue;
      }
      const isInteractive = isSelected || isHovered || isFocused;
      const priority = isInteractive ? 0 : isUrgent ? 1 : 2;
      candidatesToPlace.push({
        liveSat,
        isAttention,
        isFailed,
        isUrgent,
        isInteractive,
        priority,
        urgentRank: urgentRank ?? Number.MAX_SAFE_INTEGER,
      });
    }
    candidatesToPlace.sort(
      (left, right) => left.priority - right.priority || left.urgentRank - right.urgentRank,
    );

    const shownUrgentIds = new Set<string>();
    for (const entry of candidatesToPlace) {
      const { liveSat, isAttention, isFailed, isUrgent, isInteractive } = entry;
      const { mark, angleRad, point } = liveSat;
      const isMoon = mark.parentSeatId !== null;
      const text = formatSatelliteCalloutText(mark, labels, isInteractive);
      const font = `500 ${isMoon ? 9.5 : 10.5}px ${MONO_FONT}`;
      const textW =
        measureTextWidth !== undefined
          ? measureTextWidth(text, font)
          : text.length * (isMoon ? 5.8 : 6.4);
      const padX = 6;
      const pillW = Math.round((textW + padX * 2) * 100) / 100;
      const pillH = isMoon ? 16 : 18;
      const screenPt = worldToScreen(point, camera);
      const offset = (isMoon ? 9 : 13) * Math.max(0.75, Math.min(1.2, camera.zoom));
      const rightFirst = Math.cos(angleRad) >= -0.12;

      const candidateRects: ReadonlyArray<StarScreenRect> = rightFirst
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

      let bestRect = candidateRects[0]!;
      let bestPenalty = Number.POSITIVE_INFINITY;
      for (const candidate of candidateRects) {
        const score = scoreLabelRect(
          candidate,
          obstacles,
          placedLabels,
          viewportWidth,
          viewportHeight,
        );
        if (score < bestPenalty) {
          bestPenalty = score;
          bestRect = candidate;
          if (score === 0) break;
        }
      }
      const keepForced = isInteractive || isAttention || isFailed;
      if (!keepForced && bestPenalty > 400) continue;
      if (isInteractive && bestRect.w <= viewportWidth - 16) {
        bestRect = {
          ...bestRect,
          x: Math.max(8, Math.min(viewportWidth - bestRect.w - 8, bestRect.x)),
        };
      }
      placedLabels.push(bestRect);
      if (isUrgent) shownUrgentIds.add(mark.id);
      callouts.push({
        id: mark.id,
        threadId: sys.threadId,
        mark,
        text,
        rect: bestRect,
        padX,
        isMoon,
        isAttention,
        isFailed,
        isInteractive,
        dimmed,
      });
    }

    if (isDenseLabelSystem(systemSatelliteCount) && systemUrgentCount > shownUrgentIds.size) {
      const remaining = systemUrgentCount - shownUrgentIds.size;
      let hasFailed = false;
      for (const liveSat of liveSys.satellites) {
        if (liveSat.mark.state === "failed" && !shownUrgentIds.has(liveSat.mark.id)) {
          hasFailed = true;
          break;
        }
      }
      const text = `+${remaining} urgent`;
      const font = `600 9.5px ${MONO_FONT}`;
      const textW =
        measureTextWidth !== undefined ? measureTextWidth(text, font) : text.length * 5.9;
      const padX = 6;
      const pillW = Math.round((textW + padX * 2) * 100) / 100;
      const pillH = 16;
      const coreScreen = worldToScreen(sys.center, camera);
      const coreOffset = Math.max(18, (sys.coreRadius + 10) * camera.zoom);
      const badgeCandidates: ReadonlyArray<StarScreenRect> = [
        { x: coreScreen.x - pillW / 2, y: coreScreen.y - coreOffset - pillH, w: pillW, h: pillH },
        { x: coreScreen.x + coreOffset, y: coreScreen.y - pillH / 2, w: pillW, h: pillH },
        { x: coreScreen.x - coreOffset - pillW, y: coreScreen.y - pillH / 2, w: pillW, h: pillH },
        { x: coreScreen.x - pillW / 2, y: coreScreen.y + coreOffset, w: pillW, h: pillH },
      ];
      let bestRect = badgeCandidates[0]!;
      let bestPenalty = Number.POSITIVE_INFINITY;
      for (const candidate of badgeCandidates) {
        const score = scoreLabelRect(
          candidate,
          obstacles,
          placedLabels,
          viewportWidth,
          viewportHeight,
        );
        if (score < bestPenalty) {
          bestPenalty = score;
          bestRect = candidate;
          if (score === 0) break;
        }
      }
      placedLabels.push(bestRect);
      urgentBadges.push({
        id: `urgent-overflow:${sys.threadId}`,
        threadId: sys.threadId,
        count: remaining,
        text,
        rect: bestRect,
        padX,
        hasFailed,
        dimmed,
      });
    }
  }

  return { callouts, urgentBadges };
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
  const bloomScale = rich ? 2.15 : 1;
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
  ctx.strokeStyle = rgba(tokens.cyan, rich ? 0.28 : 0.16);
  ctx.lineWidth = 1;
  ctx.stroke();

  // Overdrive Orbital War Room: concentric polar coordinate rings, spokes, and cardinal degree ticks.
  if (rich) {
    const cx = width * 0.5;
    const cy = height * 0.5;
    const maxR = Math.min(width, height) * 0.43;
    const ringRatios = [0.28, 0.52, 0.76, 1] as const;

    ctx.save();
    for (let i = 0; i < ringRatios.length; i += 1) {
      const r = maxR * ringRatios[i]!;
      ctx.beginPath();
      ctx.setLineDash(i % 2 === 0 ? [4, 8] : []);
      ctx.arc(cx, cy, r, 0, TAU);
      ctx.strokeStyle = rgba(i % 2 === 0 ? tokens.cyan : tokens.brand, i === 3 ? 0.22 : 0.13);
      ctx.lineWidth = i === 3 ? 1.2 : 0.9;
      ctx.stroke();
    }
    ctx.setLineDash([]);

    // Radial spokes every 45deg plus crisp cardinal tick marks.
    ctx.beginPath();
    for (let deg = 0; deg < 360; deg += 45) {
      const rad = (deg * Math.PI) / 180;
      const innerR = maxR * 0.22;
      ctx.moveTo(cx + Math.cos(rad) * innerR, cy + Math.sin(rad) * innerR);
      ctx.lineTo(cx + Math.cos(rad) * maxR, cy + Math.sin(rad) * maxR);
    }
    ctx.strokeStyle = rgba(tokens.cyan, 0.085);
    ctx.lineWidth = 0.85;
    ctx.stroke();

    ctx.beginPath();
    for (let deg = 0; deg < 360; deg += 10) {
      const rad = (deg * Math.PI) / 180;
      const major = deg % 30 === 0;
      const tick = major ? 7 : 3;
      ctx.moveTo(cx + Math.cos(rad) * maxR, cy + Math.sin(rad) * maxR);
      ctx.lineTo(cx + Math.cos(rad) * (maxR + tick), cy + Math.sin(rad) * (maxR + tick));
    }
    ctx.strokeStyle = rgba(tokens.cyan, 0.26);
    ctx.lineWidth = 1;
    ctx.stroke();

    // Cardinal azimuth markings around the outer polar ring.
    ctx.font = `600 9.5px ${MONO_FONT}`;
    ctx.fillStyle = rgba(tokens.cyan, 0.42);
    ctx.textBaseline = "middle";
    const cardinals: ReadonlyArray<readonly [string, number]> = [
      ["000°", -Math.PI / 2],
      ["090°", 0],
      ["180°", Math.PI / 2],
      ["270°", Math.PI],
    ];
    for (const [label, rad] of cardinals) {
      const tw = ctx.measureText(label).width;
      const lx = cx + Math.cos(rad) * (maxR + 18) - tw / 2;
      const ly = cy + Math.sin(rad) * (maxR + 18);
      if (lx > 8 && lx + tw < width - 8 && ly > 12 && ly < height - 12) {
        ctx.fillText(label, lx, ly);
      }
    }
    ctx.restore();
  }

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
  const midBoost = rich ? 1.4 : 1;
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
  headColor: StarRgb,
  rgba: StarPalette["rgba"],
  isMoon: boolean,
  rich: boolean,
  denseSwarm: boolean,
): void {
  if (wakeSpanRad <= 0.01) return;
  const effectiveSpan = rich
    ? Math.min(wakeSpanRad * 1.48, denseSwarm ? wakeSpanRad * 1.32 : 1.78)
    : wakeSpanRad;
  const segments = denseSwarm ? (rich ? 12 : 8) : rich ? 20 : 14;
  const baseWidth = isMoon ? (denseSwarm ? 2.2 : 2.8) : denseSwarm ? 3.0 : rich ? 5.2 : 4.2;
  const step = effectiveSpan / segments;

  // Overdrive adds a luminous outer plasma ribbon behind the primary tapered comet wake.
  if (rich) {
    const glowSegments = Math.max(5, Math.round(segments * 0.72));
    for (let i = 0; i < glowSegments; i += 1) {
      const a0 = angleRad + i * step;
      const a1 = angleRad + (i + 1.2) * step;
      const t = 1 - i / glowSegments;
      const falloff = t * t;
      ctx.beginPath();
      ctx.arc(center.x, center.y, radius, a0, a1);
      ctx.strokeStyle = rgba(color, 0.36 * falloff * t);
      ctx.lineWidth = Math.max(1.4, baseWidth * 2.15 * falloff);
      ctx.lineCap = "round";
      ctx.stroke();
    }
  }

  for (let i = 0; i < segments; i += 1) {
    const a0 = angleRad + i * step;
    const a1 = angleRad + (i + 1.15) * step;
    const t = 1 - i / segments;
    const falloff = t * t;
    ctx.beginPath();
    ctx.arc(center.x, center.y, radius, a0, a1);
    ctx.strokeStyle = rgba(color, (rich ? 0.88 : 0.72) * falloff);
    ctx.lineWidth = Math.max(0.7, baseWidth * falloff);
    ctx.lineCap = "round";
    ctx.stroke();
  }

  // Overdrive hot inner head filament for a sharper luminous comet nose.
  if (rich) {
    const headSegments = Math.min(4, segments);
    for (let i = 0; i < headSegments; i += 1) {
      const a0 = angleRad + i * step;
      const a1 = angleRad + (i + 1.1) * step;
      const t = 1 - i / headSegments;
      ctx.beginPath();
      ctx.arc(center.x, center.y, radius, a0, a1);
      ctx.strokeStyle = rgba(headColor, 0.52 * t * t);
      ctx.lineWidth = Math.max(0.6, baseWidth * 0.42 * t);
      ctx.lineCap = "round";
      ctx.stroke();
    }
  }
}

function paintSatelliteBody(
  ctx: CanvasRenderingContext2D,
  live: LiveSatellitePosition,
  options: LivePaintOptions,
  systemAlpha: number,
  denseSwarm: boolean,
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
      tokens.inkPrimary,
      rgba,
      isMoon,
      rich,
      denseSwarm,
    );
  }

  const orbR = isMoon ? (denseSwarm ? 3.8 : 4.4) : denseSwarm ? 4.5 : 6.4;
  const isAttention = mark.state === "needs_you" || mark.state === "paused";
  const isFailed = mark.state === "failed";

  if (isAttention) {
    const glowR = denseSwarm ? (rich ? 22 : 16) : rich ? 30 : 22;
    const glow = ctx.createRadialGradient(point.x, point.y, 2, point.x, point.y, glowR);
    glow.addColorStop(0, rgba(tokens.amber, rich ? 0.72 : 0.42));
    if (rich) {
      glow.addColorStop(0.45, rgba(tokens.amber, 0.26));
    }
    glow.addColorStop(1, rgba(tokens.amber, 0));
    ctx.fillStyle = glow;
    ctx.beginPath();
    ctx.arc(point.x, point.y, glowR, 0, TAU);
    ctx.fill();

    // Overdrive expanding concentric amber warning shockwave rings.
    if (rich) {
      const tSec = options.timeSec ?? 0;
      for (let wave = 0; wave < 2; wave += 1) {
        const phase = (tSec * 0.8 + wave * 0.5) % 1;
        const ringR = orbR + 5 + phase * (denseSwarm ? 16 : 26);
        const alpha = (1 - phase) * (1 - phase) * 0.78;
        if (alpha > 0.03) {
          ctx.beginPath();
          ctx.arc(point.x, point.y, ringR, 0, TAU);
          ctx.strokeStyle = rgba(tokens.amber, alpha);
          ctx.lineWidth = Math.max(0.75, 1.8 * (1 - phase));
          ctx.stroke();
        }
      }
    }

    drawDiamond(ctx, point.x, point.y, orbR + (denseSwarm ? 3.5 : 4.5));
    ctx.strokeStyle = rgba(tokens.amber, 0.85);
    ctx.lineWidth = denseSwarm ? 1.2 : 1.4;
    ctx.stroke();

    drawDiamond(ctx, point.x, point.y, orbR);
    ctx.fillStyle = rgba(tokens.amber, 0.96);
    ctx.fill();

    drawDiamond(ctx, point.x, point.y, orbR * 0.45);
    ctx.fillStyle = rgba(tokens.inkPrimary, 0.95);
    ctx.fill();
  } else if (isFailed) {
    const glowR = denseSwarm ? (rich ? 22 : 15) : rich ? 28 : 20;
    const glow = ctx.createRadialGradient(point.x, point.y, 2, point.x, point.y, glowR);
    glow.addColorStop(0, rgba(tokens.rose, rich ? 0.68 : 0.45));
    if (rich) {
      glow.addColorStop(0.5, rgba(tokens.rose, 0.22));
    }
    glow.addColorStop(1, rgba(tokens.rose, 0));
    ctx.fillStyle = glow;
    ctx.beginPath();
    ctx.arc(point.x, point.y, glowR, 0, TAU);
    ctx.fill();

    if (rich) {
      const tSec = options.timeSec ?? 0;
      const phase = (tSec * 0.95) % 1;
      const ringR = orbR + 4 + phase * (denseSwarm ? 14 : 22);
      ctx.beginPath();
      ctx.arc(point.x, point.y, ringR, 0, TAU);
      ctx.strokeStyle = rgba(tokens.rose, (1 - phase) * (1 - phase) * 0.78);
      ctx.lineWidth = Math.max(0.8, 1.7 * (1 - phase));
      ctx.stroke();
    }

    ctx.beginPath();
    ctx.arc(point.x, point.y, orbR + (denseSwarm ? 2.4 : 3), 0, TAU);
    ctx.strokeStyle = rgba(tokens.rose, 0.85);
    ctx.lineWidth = denseSwarm ? 1.2 : 1.4;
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
    ctx.lineWidth = denseSwarm ? 1.3 : 1.5;
    ctx.stroke();
  } else {
    const activeOrb = mark.angularSpeedRadPerSec > 0;
    const haloR =
      isSelected || isHovered
        ? orbR + (denseSwarm ? 9 : 12)
        : activeOrb
          ? orbR + (denseSwarm ? (rich ? 8 : 6.5) : rich ? 12 : 9)
          : orbR + (denseSwarm ? 3 : 4);
    const glow = ctx.createRadialGradient(point.x, point.y, 1, point.x, point.y, haloR);
    if (rich && activeOrb) {
      glow.addColorStop(0, rgba(tokens.inkPrimary, 0.35));
      glow.addColorStop(0.32, rgba(providerColor, 0.62));
      glow.addColorStop(0.68, rgba(providerColor, 0.18));
      glow.addColorStop(1, rgba(providerColor, 0));
    } else {
      glow.addColorStop(0, rgba(providerColor, activeOrb ? 0.52 : 0.24));
      glow.addColorStop(1, rgba(providerColor, 0));
    }
    ctx.fillStyle = glow;
    ctx.beginPath();
    ctx.arc(point.x, point.y, haloR, 0, TAU);
    ctx.fill();

    ctx.beginPath();
    ctx.arc(point.x, point.y, orbR + (denseSwarm ? 1.5 : 2), 0, TAU);
    ctx.fillStyle = rgba(tokens.canvas, 0.9);
    ctx.fill();
    ctx.strokeStyle = rgba(providerColor, activeOrb || isSelected ? 0.9 : 0.45);
    ctx.lineWidth = isSelected || isHovered ? 1.8 : denseSwarm ? 1.05 : 1.2;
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
    collisionPillLayout,
    timeSec = 0,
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

    // Overdrive traveling photon pulse along cross-repo sightlines.
    if (rich) {
      const pt = (timeSec * 0.48) % 1;
      const inv = 1 - pt;
      const px = inv * inv * arc.start.x + 2 * inv * pt * arc.control.x + pt * pt * arc.end.x;
      const py = inv * inv * arc.start.y + 2 * inv * pt * arc.control.y + pt * pt * arc.end.y;
      ctx.beginPath();
      ctx.arc(px, py, emphasized ? 4.4 : 3.4, 0, TAU);
      ctx.fillStyle = rgba(tokens.cyan, 0.34);
      ctx.fill();
      ctx.beginPath();
      ctx.arc(px, py, emphasized ? 2.1 : 1.6, 0, TAU);
      ctx.fillStyle = rgba(tokens.inkPrimary, 0.96);
      ctx.fill();
    }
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
        const ringColor = s % 2 === 0 ? tokens.cyan : tokens.brand;
        const baseAlpha = isSystemSelected
          ? rich
            ? 0.62
            : 0.38
          : isSystemHovered
            ? rich
              ? 0.48
              : 0.32
            : rich
              ? 0.36
              : 0.22;
        const depthFade = Math.max(0.65, 1 - s * 0.08);
        if (rich) {
          ctx.beginPath();
          ctx.arc(sys.center.x, sys.center.y, r, 0, TAU);
          ctx.strokeStyle = rgba(ringColor, baseAlpha * depthFade * 0.34);
          ctx.lineWidth = s === 0 ? 4.2 : 3.2;
          ctx.stroke();
        }
        ctx.beginPath();
        ctx.arc(sys.center.x, sys.center.y, r, 0, TAU);
        ctx.strokeStyle = rgba(ringColor, baseAlpha * depthFade);
        ctx.lineWidth = s === 0 ? (isSystemSelected ? 1.55 : 1.15) : isSystemSelected ? 1.25 : 0.95;
        ctx.stroke();
      }

      if (rich && sys.activeOrbitCount > 0) {
        const compassR = sys.shellRadii.at(-1)! + 8;
        const rot = timeSec * 0.28;
        ctx.save();
        ctx.beginPath();
        ctx.setLineDash([12, 10, 3, 10]);
        ctx.arc(sys.center.x, sys.center.y, compassR, rot, rot + TAU * 0.82);
        ctx.strokeStyle = rgba(tokens.cyan, isSystemSelected ? 0.54 : 0.28);
        ctx.lineWidth = 1.15;
        ctx.stroke();
        ctx.restore();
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

    const auraR = sys.coreRadius * (rich ? 3.1 : 2);
    const aura = ctx.createRadialGradient(
      sys.center.x,
      sys.center.y,
      2,
      sys.center.x,
      sys.center.y,
      auraR,
    );
    if (rich) {
      aura.addColorStop(0, rgba(tokens.inkPrimary, sys.severity === "quiet" ? 0.22 : 0.42));
      aura.addColorStop(0.28, rgba(sevColor, sys.severity === "quiet" ? 0.3 : 0.56));
      aura.addColorStop(0.62, rgba(tokens.brand, 0.22));
      aura.addColorStop(1, rgba(tokens.brand, 0));
    } else {
      aura.addColorStop(0, rgba(sevColor, sys.severity === "quiet" ? 0.2 : 0.36));
      aura.addColorStop(0.5, rgba(tokens.brand, 0.14));
      aura.addColorStop(1, rgba(tokens.brand, 0));
    }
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

    const denseSwarm = isDenseSwarmSystem(sys.satellites.length);
    // Overdrive neon filaments & photon packets linking active parent satellites to child moons.
    if (rich && !denseSwarm) {
      for (const liveSat of liveSystem.satellites) {
        if (liveSat.mark.parentSeatId === null) continue;
        const pColor = palette.providerColor(liveSat.mark.providerKey);
        ctx.beginPath();
        ctx.moveTo(liveSat.center.x, liveSat.center.y);
        ctx.lineTo(liveSat.point.x, liveSat.point.y);
        ctx.strokeStyle = rgba(pColor, 0.38);
        ctx.lineWidth = 1.1;
        ctx.stroke();

        if (liveSat.mark.angularSpeedRadPerSec > 0) {
          const pkt = (timeSec * 1.15 + liveSat.angleRad * 0.2) % 1;
          const fx = liveSat.center.x + (liveSat.point.x - liveSat.center.x) * pkt;
          const fy = liveSat.center.y + (liveSat.point.y - liveSat.center.y) * pkt;
          ctx.beginPath();
          ctx.arc(fx, fy, 1.8, 0, TAU);
          ctx.fillStyle = rgba(tokens.inkPrimary, 0.92);
          ctx.fill();
        }
      }
    }
    for (const liveSat of liveSystem.satellites) {
      paintSatelliteBody(ctx, liveSat, options, dim, denseSwarm);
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

  // Overdrive Orbital War Room sweeping polar radar wedge (screen-space, crisp vector sweep).
  if (rich) {
    const cx = width * 0.5;
    const cy = height * 0.5;
    const sweepR = Math.min(width, height) * 0.43;
    const leadAngle = (timeSec * 0.46 - Math.PI / 2) % TAU;
    const wedgeSpan = 0.62;
    const slices = 10;
    const step = wedgeSpan / slices;

    ctx.save();
    for (let i = 0; i < slices; i += 1) {
      const a0 = leadAngle - (i + 1) * step;
      const a1 = leadAngle - i * step;
      const strength = 1 - i / slices;
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.arc(cx, cy, sweepR, a0, a1);
      ctx.closePath();
      ctx.fillStyle = rgba(tokens.cyan, 0.085 * strength * strength);
      ctx.fill();
    }
    ctx.beginPath();
    ctx.moveTo(cx, cy);
    ctx.lineTo(cx + Math.cos(leadAngle) * sweepR, cy + Math.sin(leadAngle) * sweepR);
    ctx.strokeStyle = rgba(tokens.cyan, 0.52);
    ctx.lineWidth = 1.4;
    ctx.stroke();
    ctx.restore();
  }

  // 2. Screen-space label placement pass (avoids covering star cores, satellites, beacons, or edges).
  const measureCtxText = (text: string, font: string): number => {
    ctx.font = font;
    return ctx.measureText(text).width;
  };
  const pillLayout =
    collisionPillLayout ??
    computeCollisionPillLayout(
      frame,
      camera,
      width,
      height,
      labels.sharedEdit,
      plateRects,
      measureCtxText,
    );
  const { plateObstacles } = pillLayout;

  // Paint chamfered/notched shared-edit file-path pills using the shared de-overlapped screen rects.
  for (const pill of pillLayout.pills) {
    const isSystemSelected = selectedThreadId === pill.threadId;
    const dim = selectedThreadId !== null && !isSystemSelected ? 0.34 : 1;
    const chordSelected = selectedId === pill.id;
    const chordHovered = hoveredId === pill.id;
    const emphasized = chordSelected || chordHovered;
    const { midScreen, rect: pillRect, pathText, kickerWidth: kickerW, pathWidth: pathW } = pill;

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
    ctx.font = COLLISION_KICKER_FONT;
    ctx.fillStyle = rgba(tokens.rose, 0.96);
    ctx.fillText(labels.sharedEdit, pillCenterX - kickerW / 2, pillRect.y + 8.5);
    ctx.font = COLLISION_PATH_FONT;
    ctx.fillStyle = rgba(tokens.amber, 0.98);
    ctx.fillText(pathText, pillCenterX - pathW / 2, pillRect.y + 19);
    ctx.restore();
  }

  // Paint de-overlapped satellite callouts & compact +N urgent overflow badges.
  const { callouts: satelliteCallouts, urgentBadges } = computeSatelliteCalloutLayout(
    scene,
    frame,
    camera,
    width,
    height,
    pillLayout,
    {
      selectedId,
      selectedThreadId,
      focusedId,
      hoveredId,
      hoveredThreadId,
      labels,
      measureTextWidth: measureCtxText,
    },
  );
  for (const callout of satelliteCallouts) {
    const { mark, text, rect, padX, isMoon, isAttention, isFailed, isInteractive, dimmed } =
      callout;
    const providerColor = palette.providerColor(mark.providerKey);
    ctx.save();
    ctx.globalAlpha = dimmed ? 0.34 : 1;
    drawRoundedRect(ctx, rect.x, rect.y, rect.w, rect.h, 4);
    ctx.fillStyle = rgba(tokens.panel, isAttention || isFailed || isInteractive ? 0.94 : 0.84);
    ctx.fill();
    ctx.strokeStyle = isAttention
      ? rgba(tokens.amber, 0.72)
      : isFailed
        ? rgba(tokens.rose, 0.72)
        : rgba(providerColor, isInteractive ? 0.72 : 0.28);
    ctx.lineWidth = isInteractive ? 1.2 : 1;
    ctx.stroke();

    ctx.font = `500 ${isMoon ? 9.5 : 10.5}px ${MONO_FONT}`;
    ctx.fillStyle = isAttention
      ? rgba(tokens.amber, 0.98)
      : isFailed
        ? rgba(tokens.rose, 0.98)
        : rgba(tokens.inkPrimary, isInteractive ? 0.98 : 0.88);
    ctx.textBaseline = "middle";
    ctx.fillText(text, rect.x + padX, rect.y + rect.h / 2 + 0.5);
    ctx.restore();
  }
  for (const badge of urgentBadges) {
    const toneColor = badge.hasFailed ? tokens.rose : tokens.amber;
    ctx.save();
    ctx.globalAlpha = badge.dimmed ? 0.34 : 1;
    drawRoundedRect(ctx, badge.rect.x, badge.rect.y, badge.rect.w, badge.rect.h, 4);
    ctx.fillStyle = rgba(tokens.panel, 0.96);
    ctx.fill();
    ctx.strokeStyle = rgba(toneColor, 0.78);
    ctx.lineWidth = 1.1;
    ctx.stroke();

    ctx.font = `600 9.5px ${MONO_FONT}`;
    ctx.fillStyle = rgba(toneColor, 0.98);
    ctx.textBaseline = "middle";
    ctx.fillText(badge.text, badge.rect.x + badge.padX, badge.rect.y + badge.rect.h / 2 + 0.5);
    ctx.restore();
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

        if (rich && route.points.length >= 2) {
          let totalLen = 0;
          const segLens: number[] = [];
          for (let i = 1; i < route.points.length; i += 1) {
            const len = Math.hypot(
              route.points[i]!.x - route.points[i - 1]!.x,
              route.points[i]!.y - route.points[i - 1]!.y,
            );
            segLens.push(len);
            totalLen += len;
          }
          if (totalLen > 12) {
            let dist = ((timeSec * 0.95) % 1) * totalLen;
            for (let i = 0; i < segLens.length; i += 1) {
              const len = segLens[i]!;
              if (dist <= len || i === segLens.length - 1) {
                const ratio = len > 0 ? Math.min(1, dist / len) : 0;
                const a = route.points[i]!;
                const b = route.points[i + 1]!;
                const px = a.x + (b.x - a.x) * ratio;
                const py = a.y + (b.y - a.y) * ratio;
                ctx.beginPath();
                ctx.arc(px, py, 5, 0, TAU);
                ctx.fillStyle = rgba(tokens.cyan, 0.42);
                ctx.fill();
                ctx.beginPath();
                ctx.arc(px, py, 2.2, 0, TAU);
                ctx.fillStyle = rgba(tokens.inkPrimary, 0.98);
                ctx.fill();
                break;
              }
              dist -= len;
            }
          }
        }
        ctx.restore();
      }
    }
  }

  ctx.restore();
}
