import { MONO_FONT, NARROW_VIEWPORT_MAX_WIDTH } from "./constellationPalette.ts";
import {
  STAR_PLATE_CORONA_GAP,
  STAR_PLATE_ESTIMATED_HEIGHT,
  STAR_PLATE_ORBIT_GAP,
  STAR_PLATE_WIDTH,
  TAU,
  hashString,
  isDenseLabelSystem,
  rankUrgentSatellites,
  round2,
  shouldShowSatelliteLabel,
  starPlateScale,
  type CollisionMark,
  type CommandConstellationLink,
  type ConstellationScene,
  type LiveCollisionChord,
  type LiveSatellitePosition,
  type OrbitalFrame,
  type RepoConstellationLink,
  type SatelliteMark,
  type StarPoint,
  type StarScreenRect,
  type StarSystemMark,
} from "./constellationScene.ts";

/* Pure screen-space geometry shared by the Canvas and SVG tiers: camera projection, plate placement,
 * collision pills, satellite callouts, repo sightlines, and the cached inspector tether router. */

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
  readonly moreUrgent: (count: number) => string;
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
  readonly labels: Omit<StarPaintLabels, "sharedEdit">;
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

export const COLLISION_PILL_HEIGHT = 26;
export const COLLISION_KICKER_FONT = `600 8.5px ${MONO_FONT}`;
export const COLLISION_PATH_FONT = `500 9.5px ${MONO_FONT}`;
const TETHER_PLATE_PAD = 10;
export const TETHER_CORNER_RADIUS = 10;
const TETHER_CACHE_MAX_ENTRIES = 32;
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
  const bowSign = hashString(link.id) % 2 === 0 ? -1 : 1;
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

/** Four notches on the compass axes. The global command star has a second, cyan ring. */
export function commandBezel(sys: StarSystemMark) {
  const apex = sys.chiefOfStaffScope === "global";
  const radius = sys.coronaRadius * (apex ? 0.88 : 0.76);
  const notch = radius * (apex ? 0.26 : 0.19);
  const dash = [(radius * TAU) / 4 - notch, notch];
  const inner = apex ? radius * 0.81 : null;
  const ticks = (
    [
      [0, -1],
      [1, 0],
      [0, 1],
      [-1, 0],
    ] as const
  ).map(([dx, dy]) => {
    const point = (r: number, w: number) => ({
      x: sys.center.x + dx * r - dy * w,
      y: sys.center.y + dy * r + dx * w,
    });
    const arm = radius * (apex ? 0.15 : 0.11);
    return [
      point(radius - arm * 0.5, -arm),
      point(radius + arm, 0),
      point(radius - arm * 0.5, arm),
    ] as const;
  });
  return { radius, dash, offset: -notch / 2, inner, ticks };
}

type CommandArc = Pick<RepoSightlineArc, "start" | "control" | "end">;

function toward(a: StarPoint, b: StarPoint, distance: number): StarPoint {
  const ratio = distance / (Math.hypot(b.x - a.x, b.y - a.y) || 1);
  return { x: a.x + (b.x - a.x) * ratio, y: a.y + (b.y - a.y) * ratio };
}

function midpoint(a: StarPoint, b: StarPoint): StarPoint {
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
}

export function arcPoint({ start, control, end }: CommandArc, t: number): StarPoint {
  const u = 1 - t;
  return {
    x: u * u * start.x + 2 * u * t * control.x + t * t * end.x,
    y: u * u * start.y + 2 * u * t * control.y + t * t * end.y,
  };
}

// The maximum deviation from each chord is |start - 2 * control + end| / (4 * steps²).
function arcSteps({ start, control, end }: CommandArc, scale = 1) {
  const curvature = Math.hypot(start.x - 2 * control.x + end.x, start.y - 2 * control.y + end.y);
  return Math.max(8, Math.ceil(Math.sqrt((scale * curvature) / 4)));
}

interface CommandObstacle extends StarScreenRect {
  readonly center?: StarPoint;
}

interface CommandCorridor {
  readonly left: number;
  readonly right: number;
  readonly blocker: (a: StarPoint, b: StarPoint, pad?: number) => CommandObstacle | null;
}

interface CommandRoutingStats {
  obstacleChecks: number;
}

const DETOUR_PAD = 12;
const MAX_LANE_SHIFTS = 8;
const BOW_OFFSETS = [0, 60, 120, 200, 300, 440];

// Query once per link. Quadratics stay inside the bounds of their endpoints and
// control, and the detour search is confined to the same horizontal corridor.
function indexCommandObstacles(
  obstacles: ReadonlyArray<CommandObstacle>,
  stats?: CommandRoutingStats,
) {
  const sorted = obstacles.toSorted((a, b) => a.x - b.x);
  const maxWidth = sorted.reduce((w, r) => Math.max(w, r.w), 0);
  return (from: StarPoint, to: StarPoint, reachX: number, reachY: number): CommandCorridor => {
    const left = Math.min(from.x, to.x) - reachX;
    const right = Math.max(from.x, to.x) + reachX;
    const top = Math.min(from.y, to.y) - reachY - DETOUR_PAD;
    const bottom = Math.max(from.y, to.y) + reachY + DETOUR_PAD;
    let lo = 0;
    let hi = sorted.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (sorted[mid]!.x + maxWidth < left - DETOUR_PAD) lo = mid + 1;
      else hi = mid;
    }
    const nearby: CommandObstacle[] = [];
    for (let i = lo; i < sorted.length; i++) {
      const r = sorted[i]!;
      if (r.x > right + DETOUR_PAD) break;
      if (r.x + r.w < left - DETOUR_PAD || r.y > bottom || r.y + r.h < top) continue;
      if (r.center !== from && r.center !== to) nearby.push(r);
    }
    function blocker(a: StarPoint, b: StarPoint, pad = DETOUR_PAD) {
      const minX = Math.min(a.x, b.x) - pad;
      const maxX = Math.max(a.x, b.x) + pad;
      for (const rect of nearby) {
        if (rect.x >= maxX) break;
        if (rect.x + rect.w <= minX) continue;
        if (stats) stats.obstacleChecks++;
        if (segmentIntersectsRect(a, b, rect, pad)) return rect;
      }
      return null;
    }
    return { left, right, blocker };
  };
}

function arcClear(arc: CommandArc, { blocker }: CommandCorridor) {
  const steps = arcSteps(arc);
  let prev = arc.start;
  for (let i = 1; i <= steps; i++) {
    const point = arcPoint(arc, i / steps);
    if (blocker(prev, point, 8)) return false;
    prev = point;
  }
  return true;
}

// Try the gaps between columns, shifting only past an actual blocking rectangle.
// Approaching just above the lower star lets the last leg cross a staggered row.
function commandDetour(
  upper: StarSystemMark,
  lower: StarSystemMark,
  { left, right, blocker }: CommandCorridor,
) {
  const start = upper.center;
  const end = lower.center;
  if (!blocker(start, end)) return [start, end];
  const approach = { x: end.x, y: end.y - lower.coronaRadius - 24 };
  if (approach.y <= start.y) return null;
  // Enter near the target unless an adjacent launcher blocks the horizontal leg.
  const [origin, other] = blocker(start, { x: end.x, y: start.y }) ? [start, end] : [end, start];
  const direction = origin.x < other.x ? 1 : -1;
  for (const side of [direction, -direction]) {
    let x = origin.x;
    for (let i = 0; i < MAX_LANE_SHIFTS && x >= left && x <= right; i++) {
      const entry = { x, y: start.y };
      const exit = { x, y: approach.y };
      const hit = blocker(entry, exit);
      if (hit) {
        x = side < 0 ? hit.x - DETOUR_PAD : hit.x + hit.w + DETOUR_PAD;
        continue;
      }
      if (Math.abs(x - start.x) <= upper.coronaRadius + 7 || blocker(start, entry)) break;
      if (!blocker(exit, end)) return [start, entry, exit, end];
      if (!blocker(exit, approach) && !blocker(approach, end))
        return [start, entry, exit, approach, end];
      break;
    }
  }
  return null;
}

function computeCommandSightlineArc(
  from: StarSystemMark,
  to: StarSystemMark,
  corridor: ReturnType<typeof indexCommandObstacles>,
  oppositeControl?: StarPoint,
): CommandArc[] {
  const dx = to.center.x - from.center.x;
  const dy = to.center.y - from.center.y;
  const upper = dy < 0 ? to : from;
  const middle = midpoint(from.center, to.center);
  const sign = (dy < 0 ? -dx : dx) < 0 ? -1 : 1;
  const clipStart = (p: StarPoint) => toward(from.center, p, from.coronaRadius + 6);
  const clipEnd = (p: StarPoint) => toward(to.center, p, to.coronaRadius + 7);
  const bow = Math.max(STAR_PLATE_WIDTH * 1.24, Math.abs(dx) * 0.56);
  const horizontal = Math.abs(dy) < 60;
  const maxOffset = BOW_OFFSETS.at(-1)!;
  const bounds = corridor(
    from.center,
    to.center,
    horizontal ? STAR_PLATE_WIDTH : bow + maxOffset,
    horizontal ? 36 + maxOffset : 0,
  );
  let sharedArc: CommandArc | undefined;
  for (const offset of BOW_OFFSETS) {
    for (const side of [1, -1]) {
      const control = horizontal
        ? { x: middle.x, y: middle.y - side * (36 + offset) }
        : {
            x: upper.center.x + sign * side * (bow + offset),
            y: upper.center.y + Math.abs(dy) * 0.2,
          };
      const arc = { start: clipStart(control), control, end: clipEnd(control) };
      if (!arcClear(arc, bounds)) continue;
      // Reciprocal watches should use separate bows when the surrounding plates allow it.
      if (oppositeControl?.x !== control.x || oppositeControl.y !== control.y) return [arc];
      sharedArc = arc;
    }
  }

  const lower = dy < 0 ? from : to;
  const detour = commandDetour(upper, lower, bounds);
  if (!detour && sharedArc) return [sharedArc];
  // Even an overlapping measurement must leave a clipped, directed segment.
  const path = detour ?? [upper.center, lower.center];
  if (dy < 0) path.reverse();
  let start = clipStart(path[1]!);
  const end = clipEnd(path.at(-2)!);
  const arcs: CommandArc[] = [];
  for (let i = 1; i < path.length - 1; i++) {
    const control = path[i]!;
    const next = i === path.length - 2 ? end : path[i + 1]!;
    const radius = Math.min(
      10,
      Math.hypot(control.x - start.x, control.y - start.y) / 2,
      Math.hypot(control.x - next.x, control.y - next.y) / 2,
    );
    const entry = toward(control, start, radius);
    const exit = toward(control, next, radius);
    arcs.push(
      { start, control: midpoint(start, entry), end: entry },
      { start: entry, control, end: exit },
    );
    start = exit;
  }
  arcs.push({ start, control: midpoint(start, end), end });
  return arcs;
}

interface CommandSightline {
  readonly link: CommandConstellationLink;
  readonly arcs: ReadonlyArray<CommandArc>;
  readonly arrow: readonly [StarPoint, StarPoint, StarPoint] | null;
  readonly pointAt: (t: number) => StarPoint;
}

function commandTrajectory(arcs: ReadonlyArray<CommandArc>) {
  if (arcs.length === 1) return (t: number) => arcPoint(arcs[0]!, t);
  const lengths = arcs.map(({ start, end }) => Math.hypot(end.x - start.x, end.y - start.y));
  const total = lengths.reduce((sum, length) => sum + length, 0);
  return (t: number) => {
    let distance = t * total;
    for (const [i, length] of lengths.entries()) {
      if (distance <= length) return arcPoint(arcs[i]!, distance / (length || 1));
      distance -= length;
    }
    return arcs.at(-1)!.end;
  };
}

const commandCache = new WeakMap<
  ConstellationScene["commandLinks"],
  Array<{
    camera: StarCamera;
    obstacles: ReadonlyArray<CommandObstacle>;
    plates: ReadonlyArray<StarScreenRect> | undefined;
    routes: CommandSightline[];
  }>
>();

/** Keep both the initial estimate and the measured cards across pans and proportional zooms. */
export function commandSightlines(
  scene: ConstellationScene,
  camera: StarCamera,
  plates?: ReadonlyArray<StarScreenRect>,
  stats?: CommandRoutingStats,
): ReadonlyArray<CommandSightline> {
  if (!scene.commandLinks.length) return [];
  const entries = commandCache.get(scene.commandLinks) ?? [];
  const exact = entries.find((entry) => entry.camera === camera && entry.plates === plates);
  if (exact) return exact.routes;
  const obstacles: CommandObstacle[] = scene.systems.map((sys, i) => {
    const plate = plates?.[i] ?? computeStarPlatePlacement(sys, camera, scene.width, scene.height);
    const point = screenToWorld(plate, camera);
    return {
      ...point,
      w: ("w" in plate ? plate.w : plate.width) / camera.zoom,
      h: ("h" in plate ? plate.h : plate.height) / camera.zoom,
    };
  });
  for (const sys of scene.systems) {
    const r = Math.max(sys.coronaRadius, sys.coreRadius);
    obstacles.push({
      center: sys.center,
      x: sys.center.x - r,
      y: sys.center.y - r,
      w: 2 * r,
      h: 2 * r,
    });
  }
  const cached = entries.find((entry) => sameRects(entry.obstacles, obstacles));
  if (cached) {
    cached.camera = camera;
    cached.plates = plates;
    return cached.routes;
  }
  const byId = new Map(scene.systems.map((sys) => [sys.threadId, sys]));
  const corridor = indexCommandObstacles(obstacles, stats);
  const routes: CommandSightline[] = [];
  const controls = new Map<string, StarPoint>();
  for (const link of scene.commandLinks) {
    const from = byId.get(link.fromThreadId)!;
    const to = byId.get(link.toThreadId)!;
    const opposite = controls.get(JSON.stringify([to.threadId, from.threadId]));
    const arcs = computeCommandSightlineArc(from, to, corridor, opposite);
    const { end, control } = arcs.at(-1)!;
    if (arcs.length === 1) controls.set(JSON.stringify([from.threadId, to.threadId]), control);
    const base = toward(end, control, 10);
    const wing = (side: number) => ({
      x: base.x - ((base.y - end.y) * side) / 2,
      y: base.y + ((base.x - end.x) * side) / 2,
    });
    routes.push({
      link,
      arcs,
      arrow: link.activeWatch || link.kind === "launched" ? [wing(-1), end, wing(1)] : null,
      pointAt: commandTrajectory(arcs),
    });
  }
  entries.unshift({ camera, plates, obstacles, routes });
  if (entries.length > 2) entries.pop();
  commandCache.set(scene.commandLinks, entries);
  return routes;
}

export function commandVector(
  link: CommandConstellationLink,
  selected: string | null,
  hovered: string | null,
) {
  const emphasized =
    selected === link.fromThreadId ||
    selected === link.toThreadId ||
    hovered === link.fromThreadId ||
    hovered === link.toThreadId;
  const tier = link.kind === "tier" && !link.activeWatch;
  const dimmed = selected !== null && !emphasized;
  const width = (link.activeWatch ? 2.7 : tier ? 1.55 : 2.1) + (emphasized ? 0.9 : 0);
  const baseAlpha = link.activeWatch ? 0.98 : tier ? 0.52 : 0.75;
  return {
    dash: tier ? [10, 7] : [],
    width,
    haloWidth: link.activeWatch ? width + 4 : 0,
    haloAlpha: 0.58,
    dimmed,
    alpha: dimmed ? 0.25 : emphasized ? (tier ? 0.85 : 1) : baseAlpha,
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
  sys: Pick<
    StarSystemMark,
    "center" | "shellRadii" | "envelopeRadius" | "coronaRadius" | "lockPlateToCell"
  >,
  camera: StarCamera,
  viewportWidth: number,
  viewportHeight: number,
): StarPlatePlacement {
  const centerScreen = worldToScreen(sys.center, camera);
  const scale = starPlateScale(camera.zoom);
  const width = STAR_PLATE_WIDTH * scale;
  const height = STAR_PLATE_ESTIMATED_HEIGHT * scale;
  const gap =
    sys.shellRadii.length > 0
      ? sys.envelopeRadius * camera.zoom + STAR_PLATE_ORBIT_GAP * scale
      : sys.coronaRadius * camera.zoom + STAR_PLATE_CORONA_GAP * scale;
  const orbitClearance = sys.lockPlateToCell ? gap : Math.round(gap);

  const centeredX = centerScreen.x - width / 2;
  const inHorizontalView =
    centerScreen.x >= -width / 2 && centerScreen.x <= viewportWidth + width / 2;
  // Even ordinary roots can have watches. Clamping a linked scene's plates to the
  // viewport moves them across other cores and changes the route on every pan.
  const x =
    !sys.lockPlateToCell && inHorizontalView
      ? Math.max(8, Math.min(viewportWidth - width - 8, centeredX))
      : centeredX;

  const belowY = centerScreen.y + orbitClearance;
  const aboveAnchorY = centerScreen.y - orbitClearance;
  const aboveY = aboveAnchorY - height;
  const above = !sys.lockPlateToCell && belowY + height > viewportHeight - 10 && aboveY >= 10;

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

export function sameRects(
  left: ReadonlyArray<StarScreenRect>,
  right: ReadonlyArray<StarScreenRect>,
): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    const a = left[i]!;
    const b = right[i]!;
    if (
      Math.abs(a.x - b.x) > 0.5 ||
      Math.abs(a.y - b.y) > 0.5 ||
      Math.abs(a.w - b.w) > 0.5 ||
      Math.abs(a.h - b.h) > 0.5
    ) {
      return false;
    }
  }
  return true;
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
  if (
    (a.x <= minX && b.x <= minX) ||
    (a.x >= maxX && b.x >= maxX) ||
    (a.y <= minY && b.y <= minY) ||
    (a.y >= maxY && b.y >= maxY)
  )
    return false;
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
      const text = labels.moreUrgent(remaining);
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

// Separating axes for a photon segment and the padded viewport, in screen coordinates.
export function visibleSegment(
  a: StarPoint,
  b: StarPoint,
  width: number,
  height: number,
  pad: number,
) {
  if (
    Math.max(a.x, b.x) < -pad ||
    Math.min(a.x, b.x) > width + pad ||
    Math.max(a.y, b.y) < -pad ||
    Math.min(a.y, b.y) > height + pad
  )
    return false;
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  return (
    Math.abs((a.x - width / 2) * dy - (a.y - height / 2) * dx) <=
    (width / 2 + pad) * Math.abs(dy) + (height / 2 + pad) * Math.abs(dx)
  );
}

export function visibleSightline(
  arc: Pick<RepoSightlineArc, "start" | "control" | "end">,
  camera: StarCamera,
  width: number,
  height: number,
) {
  const steps = arcSteps(arc, camera.zoom);
  let from = worldToScreen(arc.start, camera);
  for (let i = 1; i <= steps; i++) {
    const to = worldToScreen(arcPoint(arc, i / steps), camera);
    if (visibleSegment(from, to, width, height, 5 * camera.zoom + 1)) return true;
    from = to;
  }
  return false;
}
