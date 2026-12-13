import {
  ORBIT_CX,
  ORBIT_CY,
  ORBIT_DROP,
  ORBIT_H,
  ORBIT_TILT,
  ORBIT_W,
  polylinePath,
  type OrbitPoint,
  type OrbitProjectMark,
  type OrbitScene,
  type OrbitSeatMark,
  type OrbitSeverity,
  type OrbitThreadMark,
} from "./orbitScene.ts";

/* Pure cutaway, ownership-chain, density and inspector-filament geometry derived from an
 * OrbitScene without mutating scene coordinates or adding geometry jumps on selection. */

export type OrbitDensity = "sparse" | "normal" | "crowded";
export type OrbitPaneSlot = 1 | 2 | 3;

/** Default artboard Y where the selected-seat filament meets the docked inspector rail. */
export const DEFAULT_INSPECTOR_EXIT_Y = 256;

const DEG = Math.PI / 180;
const round2 = (value: number) => Math.round(value * 100) / 100;

export interface OrbitSectorCavity {
  readonly projectId: string;
  readonly markId: string;
  readonly angle: number;
  readonly start: number;
  readonly end: number;
  readonly severity: OrbitSeverity;
  readonly paneSlot: OrbitPaneSlot | null;
  readonly empty: boolean;
}

export interface OrbitCutawayWindow {
  readonly projectId: string;
  readonly projectMarkId: string;
  readonly angle: number;
  readonly start: number;
  readonly end: number;
  readonly severity: OrbitSeverity;
  readonly paneSlot: OrbitPaneSlot | null;
  readonly depth: "seat" | "explore";
}

export interface OrbitHighlight {
  readonly selectedId: string | null;
  readonly resolved: boolean;
  readonly kind: "seat" | "thread" | "project" | "seats" | "threads" | "path" | null;
  readonly seat: OrbitSeatMark | null;
  /** Visible nested-delegate owners between the selected seat and its listed root thread. */
  readonly parentSeats: ReadonlyArray<OrbitSeatMark>;
  readonly thread: OrbitThreadMark | null;
  readonly project: OrbitProjectMark | null;
  /** Known workspace pane slot (1..3) for the active destination; null when no chat is open. */
  readonly paneSlot: OrbitPaneSlot | null;
  /** Every mark brought forward for the active selection without moving any coordinates. */
  readonly exploredIds: ReadonlySet<string>;
  readonly cutaway: OrbitCutawayWindow | null;
  /** Chamfered route from the resolved project beacon to the right edge of the artboard. */
  readonly filamentPoints: ReadonlyArray<OrbitPoint>;
  readonly filamentKind: "seat" | "owner" | null;
  readonly exitY: number;
}

export function resolveOrbitDensity(scene: OrbitScene): OrbitDensity {
  if (scene.totals.projects >= 10 || scene.totals.seats >= 48) return "crowded";
  if (scene.totals.projects <= 4 && scene.totals.seats <= 4) return "sparse";
  return "normal";
}

/** Maps open workspace threads (index 0..2) to their 1-based pane numbers; ignores empty slots. */
export function paneSlotsFromOrder(
  order: ReadonlyArray<string | null>,
): Readonly<Record<string, OrbitPaneSlot>> {
  const map: Record<string, OrbitPaneSlot> = {};
  for (let index = 0; index < Math.min(3, order.length); index += 1) {
    const id = order[index];
    if (id !== null && id !== undefined && id.length > 0) {
      map[id] = (index + 1) as OrbitPaneSlot;
    }
  }
  return map;
}

/**
 * Resolves the workspace pane slot for a project only when the destination is known:
 * either the selected/preferred thread is open in a pane, or the project has one unambiguous open chat.
 */
export function resolveKnownPaneSlot(
  project: OrbitProjectMark | null,
  paneSlots: Readonly<Record<string, OrbitPaneSlot>>,
  preferredThreadId?: string | null,
): OrbitPaneSlot | null {
  if (preferredThreadId) {
    const direct = paneSlots[preferredThreadId];
    if (direct !== undefined) return direct;
  }
  if (project === null) return null;
  const openSlots = new Set<OrbitPaneSlot>();
  for (const node of project.cluster.threads) {
    const slot = paneSlots[node.thread.id];
    if (slot !== undefined) openSlots.add(slot);
  }
  if (openSlots.size !== 1) return null;
  return [...openSlots][0] ?? null;
}

export function computeSectorCavities(
  scene: OrbitScene,
  paneSlots: Readonly<Record<string, OrbitPaneSlot>> = {},
): ReadonlyArray<OrbitSectorCavity> {
  return scene.projects.map((project) => {
    const span = project.end - project.start;
    const pad = Math.min(3.2, span * 0.08);
    return {
      projectId: project.projectId,
      markId: project.id,
      angle: project.angle,
      start: round2(project.start + pad),
      end: round2(project.end - pad),
      severity: project.severity,
      paneSlot: resolveKnownPaneSlot(project, paneSlots),
      empty: project.seatCount === 0,
    };
  });
}

function clampExitY(exitY: number): number {
  if (!Number.isFinite(exitY)) return DEFAULT_INSPECTOR_EXIT_Y;
  return round2(Math.max(108, Math.min(ORBIT_H - 108, exitY)));
}

/**
 * Routes a clean PCB-chamfered filament from a project beacon to `(ORBIT_W, exitY)` on the
 * right edge while keeping clear of the suspended central crest disc.
 */
export function resolveRightEdgeFilament(
  projectPoint: OrbitPoint,
  exitY = DEFAULT_INSPECTOR_EXIT_Y,
): ReadonlyArray<OrbitPoint> {
  const y = clampExitY(exitY);
  if (projectPoint.x >= ORBIT_CX) {
    if (Math.abs(projectPoint.y - y) <= 4) {
      return [projectPoint, { x: ORBIT_W, y }];
    }
    const elbowX = round2(Math.max(projectPoint.x + 26, 906));
    const chamferX = round2(Math.max(elbowX + 20, 954));
    return [
      projectPoint,
      { x: elbowX, y: projectPoint.y },
      { x: Math.min(ORBIT_W - 14, chamferX), y },
      { x: ORBIT_W, y },
    ];
  }
  // Left-side projects bypass the central crest and projector cleanly via the upper or lower rim.
  const clearOfCrest = projectPoint.y < 192 || projectPoint.y > 472;
  if (clearOfCrest) {
    return [projectPoint, { x: 912, y: projectPoint.y }, { x: 956, y }, { x: ORBIT_W, y }];
  }
  const bypassY = projectPoint.y <= ORBIT_CY ? 146 : 592;
  const stepX = round2(Math.min(436, projectPoint.x + Math.abs(bypassY - projectPoint.y) * 0.44));
  return [
    projectPoint,
    { x: stepX, y: bypassY },
    { x: 912, y: bypassY },
    { x: 956, y },
    { x: ORBIT_W, y },
  ];
}

function resolveNestedParentSeats(
  scene: OrbitScene,
  seat: OrbitSeatMark,
): ReadonlyArray<OrbitSeatMark> {
  if (seat.node.depth <= 0) return [];
  const byChildThread = new Map<string, OrbitSeatMark>();
  for (const candidate of scene.seats) {
    const childId = candidate.node.agent.childThreadId;
    if (childId !== null && candidate.projectId === seat.projectId) {
      byChildThread.set(childId, candidate);
    }
  }
  const parents: OrbitSeatMark[] = [];
  const visited = new Set<string>([seat.id]);
  let current: OrbitSeatMark = seat;
  while (current.node.depth > 0) {
    const directOwnerId = current.node.agent.owningThreadId;
    if (directOwnerId === current.threadId) break;
    const parent = byChildThread.get(directOwnerId);
    if (parent === undefined || visited.has(parent.id)) break;
    visited.add(parent.id);
    parents.push(parent);
    current = parent;
  }
  return parents;
}

function buildCutaway(
  project: OrbitProjectMark,
  paneSlot: OrbitPaneSlot | null,
  depth: "seat" | "explore",
): OrbitCutawayWindow {
  const sectorSpan = Math.max(16, project.end - project.start);
  const targetSpan =
    depth === "seat"
      ? Math.min(62, Math.max(24, Math.min(sectorSpan - 2, 58)))
      : Math.min(52, Math.max(20, Math.min(sectorSpan - 4, 46)));
  const half = targetSpan / 2;
  return {
    projectId: project.projectId,
    projectMarkId: project.id,
    angle: project.angle,
    start: round2(project.angle - half),
    end: round2(project.angle + half),
    severity: project.severity,
    paneSlot,
    depth,
  };
}

/**
 * Resolves the real ownership chain, exploration emphasis, cutaway sector and right-edge
 * inspector filament for the active selection. If ownership cannot be resolved in the scene,
 * `resolved` is false and no route or cutaway is fabricated.
 */
export function resolveOrbitHighlight(
  scene: OrbitScene,
  selectedId: string | null,
  trace: ReadonlySet<string>,
  options: {
    readonly paneSlots?: Readonly<Record<string, OrbitPaneSlot>> | undefined;
    readonly exitY?: number | undefined;
  } = {},
): OrbitHighlight {
  const exitY = clampExitY(options.exitY ?? DEFAULT_INSPECTOR_EXIT_Y);
  const paneSlots = options.paneSlots ?? {};
  const empty: OrbitHighlight = {
    selectedId,
    resolved: false,
    kind: null,
    seat: null,
    parentSeats: [],
    thread: null,
    project: null,
    paneSlot: null,
    exploredIds: new Set(trace),
    cutaway: null,
    filamentPoints: [],
    filamentKind: null,
    exitY,
  };
  if (selectedId === null) return empty;

  const projectById = (projectId: string) =>
    scene.projects.find((mark) => mark.projectId === projectId) ?? null;
  const threadById = (threadId: string) =>
    scene.threads.find((mark) => mark.threadId === threadId) ?? null;

  const seat = scene.seats.find((mark) => mark.id === selectedId) ?? null;
  if (seat !== null) {
    const thread = threadById(seat.threadId);
    const project = thread !== null ? projectById(thread.projectId) : null;
    if (thread === null || project === null) {
      return {
        ...empty,
        kind: "seat",
        seat,
        resolved: false,
        exploredIds: new Set([seat.id]),
      };
    }
    const parentSeats = resolveNestedParentSeats(scene, seat);
    const exploredIds = new Set<string>(trace);
    exploredIds.add(seat.id);
    for (const parent of parentSeats) exploredIds.add(parent.id);
    exploredIds.add(thread.id);
    exploredIds.add(project.id);
    const paneSlot = resolveKnownPaneSlot(project, paneSlots, thread.threadId);
    return {
      selectedId,
      resolved: true,
      kind: "seat",
      seat,
      parentSeats,
      thread,
      project,
      paneSlot,
      exploredIds,
      cutaway: buildCutaway(project, paneSlot, "seat"),
      filamentPoints: resolveRightEdgeFilament(project.point, exitY),
      filamentKind: "seat",
      exitY,
    };
  }

  const thread =
    scene.threads.find((mark) => mark.id === selectedId || mark.hiddenSeats?.id === selectedId) ??
    null;
  if (thread !== null) {
    const isHiddenSeats = thread.hiddenSeats?.id === selectedId;
    const project = projectById(thread.projectId);
    if (project === null) {
      return {
        ...empty,
        kind: isHiddenSeats ? "seats" : "thread",
        thread,
        resolved: false,
        exploredIds: new Set([selectedId]),
      };
    }
    const exploredIds = new Set<string>(trace);
    exploredIds.add(selectedId);
    exploredIds.add(thread.id);
    exploredIds.add(project.id);
    if (!isHiddenSeats) {
      for (const childSeat of scene.seats) {
        if (childSeat.threadId === thread.threadId) exploredIds.add(childSeat.id);
      }
      if (thread.hiddenSeats !== null) exploredIds.add(thread.hiddenSeats.id);
    }
    const paneSlot = resolveKnownPaneSlot(project, paneSlots, thread.threadId);
    return {
      selectedId,
      resolved: true,
      kind: isHiddenSeats ? "seats" : "thread",
      seat: null,
      parentSeats: [],
      thread,
      project,
      paneSlot,
      exploredIds,
      cutaway: buildCutaway(project, paneSlot, "explore"),
      filamentPoints: resolveRightEdgeFilament(project.point, exitY),
      filamentKind: "owner",
      exitY,
    };
  }

  const project = scene.projects.find((mark) => mark.id === selectedId) ?? null;
  if (project !== null) {
    const exploredIds = new Set<string>(trace);
    exploredIds.add(project.id);
    for (const member of scene.threads) {
      if (member.projectId === project.projectId) exploredIds.add(member.id);
    }
    for (const aggregate of scene.threadAggregates) {
      if (aggregate.projectId === project.projectId) exploredIds.add(aggregate.id);
    }
    const paneSlot = resolveKnownPaneSlot(project, paneSlots);
    return {
      selectedId,
      resolved: true,
      kind: "project",
      seat: null,
      parentSeats: [],
      thread: null,
      project,
      paneSlot,
      exploredIds,
      cutaway: buildCutaway(project, paneSlot, "explore"),
      filamentPoints: resolveRightEdgeFilament(project.point, exitY),
      filamentKind: "owner",
      exitY,
    };
  }

  const aggregate = scene.threadAggregates.find((mark) => mark.id === selectedId) ?? null;
  if (aggregate !== null) {
    const owner = projectById(aggregate.projectId);
    if (owner === null) return { ...empty, kind: "threads", resolved: false };
    const exploredIds = new Set<string>(trace);
    exploredIds.add(aggregate.id);
    exploredIds.add(owner.id);
    const paneSlot = resolveKnownPaneSlot(owner, paneSlots);
    return {
      selectedId,
      resolved: true,
      kind: "threads",
      seat: null,
      parentSeats: [],
      thread: null,
      project: owner,
      paneSlot,
      exploredIds,
      cutaway: buildCutaway(owner, paneSlot, "explore"),
      filamentPoints: resolveRightEdgeFilament(owner.point, exitY),
      filamentKind: "owner",
      exitY,
    };
  }

  const pathMark = scene.paths.find((mark) => mark.id === selectedId) ?? null;
  if (pathMark !== null) {
    const ownerThread = threadById(pathMark.threadId);
    const ownerProject = ownerThread !== null ? projectById(ownerThread.projectId) : null;
    if (ownerThread === null || ownerProject === null) {
      return { ...empty, kind: "path", resolved: false };
    }
    const exploredIds = new Set<string>(trace);
    exploredIds.add(pathMark.id);
    exploredIds.add(ownerThread.id);
    exploredIds.add(ownerProject.id);
    for (const seatId of pathMark.visibleSeatIds) exploredIds.add(seatId);
    const paneSlot = resolveKnownPaneSlot(ownerProject, paneSlots, ownerThread.threadId);
    return {
      selectedId,
      resolved: true,
      kind: "path",
      seat: null,
      parentSeats: [],
      thread: ownerThread,
      project: ownerProject,
      paneSlot,
      exploredIds,
      cutaway: buildCutaway(ownerProject, paneSlot, "explore"),
      filamentPoints: resolveRightEdgeFilament(ownerProject.point, exitY),
      filamentKind: "owner",
      exitY,
    };
  }

  return empty;
}

/** Single continuous SVG path for the 220ms cancellable seat -> thread -> project -> edge reveal. */
export function buildSeatChainPath(highlight: OrbitHighlight): string | null {
  if (!highlight.resolved || highlight.kind !== "seat") return null;
  const { seat, parentSeats, thread, project, filamentPoints } = highlight;
  if (seat === null || thread === null || project === null) return null;
  const parts: string[] = [];
  if (parentSeats.length > 0) {
    parts.push(`M ${seat.point.x} ${seat.point.y}`);
    for (const parent of parentSeats) {
      parts.push(`L ${parent.point.x} ${parent.point.y}`);
    }
    const rootSeat = parentSeats.at(-1)!;
    const { p0, p1, p2 } = rootSeat.link;
    parts.push(`C ${p2.x} ${p2.y}, ${p1.x} ${p1.y}, ${p0.x} ${p0.y}`);
  } else {
    // Reverse seat.link (thread -> seat) so light travels outward from seat toward the inspector.
    const { p0, p1, p2, p3 } = seat.link;
    parts.push(`M ${p3.x} ${p3.y} C ${p2.x} ${p2.y}, ${p1.x} ${p1.y}, ${p0.x} ${p0.y}`);
  }
  parts.push(`L ${project.point.x} ${project.point.y}`);
  for (let index = 1; index < filamentPoints.length; index += 1) {
    const pt = filamentPoints[index]!;
    parts.push(`L ${pt.x} ${pt.y}`);
  }
  return parts.join(" ");
}

/** Elliptical arc SVG path in artboard coordinates, matching the canvas painter's projection. */
export function orbitArcPath(
  radius: number,
  startDeg: number,
  endDeg: number,
  yOffset = ORBIT_DROP,
): string {
  const ry = round2(radius * ORBIT_TILT);
  const cy = ORBIT_CY + yOffset;
  const x1 = round2(ORBIT_CX + radius * Math.cos(startDeg * DEG));
  const y1 = round2(cy + ry * Math.sin(startDeg * DEG));
  const x2 = round2(ORBIT_CX + radius * Math.cos(endDeg * DEG));
  const y2 = round2(cy + ry * Math.sin(endDeg * DEG));
  const sweep = endDeg >= startDeg ? 1 : 0;
  const largeArc = Math.abs(endDeg - startDeg) > 180 ? 1 : 0;
  return `M ${x1} ${y1} A ${radius} ${ry} 0 ${largeArc} ${sweep} ${x2} ${y2}`;
}

export function filamentPath(points: ReadonlyArray<OrbitPoint>): string | null {
  return points.length >= 2 ? polylinePath(points) : null;
}

/** Stable key suffix for the parts of OrbitHighlight that change painted canvas pixels. */
export function orbitHighlightPaintKey(
  density: OrbitDensity,
  paneSlots: Readonly<Record<string, OrbitPaneSlot>>,
  highlight: OrbitHighlight,
): string {
  const sortedSlots = Object.entries(paneSlots)
    .toSorted(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([id, slot]) => `${id}:${slot}`)
    .join(",");
  return `${density}|${sortedSlots}|${highlight.resolved ? 1 : 0}|${highlight.filamentKind ?? ""}|${highlight.exitY}|${highlight.parentSeats.map((s) => s.id).join(",")}`;
}
