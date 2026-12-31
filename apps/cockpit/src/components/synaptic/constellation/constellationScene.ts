import { getT, type Translator } from "../../../i18n/index.ts";
import type {
  ConstellationAgentNode,
  ConstellationCollision,
  ConstellationSystem,
  ConstellationThreadNode,
} from "../../../state/constellationSelectors.ts";
import {
  resolveProviderIdentityMeta,
  type CanonicalProviderKey,
} from "../../../state/providerOptions.ts";
import { registerSessionTeardown } from "../../../state/store/sessionTeardown.ts";

/* Pure astronomical star-chart scene model: deterministic orchestrator layout, non-overlapping
 * orbital lanes, arbitrary-depth sub-moons, O(n^2) same-repo Prim MST, kinematics and hit-testing. */

export interface StarPoint {
  readonly x: number;
  readonly y: number;
}

export interface StarScreenRect {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

export interface StarBounds {
  readonly minX: number;
  readonly minY: number;
  readonly maxX: number;
  readonly maxY: number;
}

export interface FitCamera {
  readonly panX: number;
  readonly panY: number;
  readonly zoom: number;
}

export type SeatState =
  | "failed"
  | "needs_you"
  | "paused"
  | "working"
  | "thinking"
  | "idle"
  | "done"
  | "stopped";

export type NodeSeverity = "failed" | "attention" | "active" | "quiet";

const SEVERITY_RANK: Readonly<Record<NodeSeverity, number>> = {
  failed: 0,
  attention: 1,
  active: 2,
  quiet: 3,
};

function moreSevere(left: NodeSeverity, right: NodeSeverity): NodeSeverity {
  return SEVERITY_RANK[left] <= SEVERITY_RANK[right] ? left : right;
}

/** Failures, then attention, then everything else so active/idle churn never shuffles priority. */
export function severityUrgency(severity: NodeSeverity): number {
  return severity === "failed" ? 0 : severity === "attention" ? 1 : 2;
}

export function classifySeat(agent: ConstellationAgentNode["agent"]): SeatState {
  if (agent.isFailed || agent.phase === "failed") return "failed";
  if (agent.isPaused) return "paused";
  if (agent.operatorPendingActionCount > 0 || agent.phase === "awaiting_approval") {
    return "needs_you";
  }
  if (agent.isActive) {
    if (agent.phase === "thinking") return "thinking";
    if (agent.phase === "tool_running" || agent.phase === "starting") return "working";
    return "idle";
  }
  if (agent.isStopped) return "stopped";
  if (
    agent.phase === "completed" ||
    agent.status === "completed" ||
    (agent.origin === "provider_native" && agent.status === "idle")
  ) {
    return "done";
  }
  return "idle";
}

function isMovingSeatState(state: SeatState): boolean {
  return state === "working" || state === "thinking";
}

export function seatSeverity(state: SeatState): NodeSeverity {
  if (state === "failed") return "failed";
  if (state === "needs_you" || state === "paused") return "attention";
  if (state === "working" || state === "thinking") return "active";
  return "quiet";
}

export const SEAT_STATE_LABEL: Readonly<Record<SeatState, string>> = {
  failed: "Failed",
  needs_you: "Needs you",
  paused: "Paused",
  working: "Working",
  thinking: "Thinking",
  idle: "Idle",
  done: "Done",
  stopped: "Stopped",
};

const KNOWN_THREAD_STATUS_LABELS: Readonly<Record<string, string>> = {
  Approval: "Approval",
  Input: "Input",
  Paused: "Paused",
  Preparing: "Preparing",
  Goal: "Goal",
  Working: "Working",
  Waiting: "Waiting",
  Limited: "Limited",
  Failed: "Failed",
  Done: "Done",
  Settled: "Settled",
  Idle: "Idle",
};

export function seatStateLabel(state: SeatState, t: Translator = getT("constellation")): string {
  return t(SEAT_STATE_LABEL[state]);
}

export function commandTierLabel(
  scope: ConstellationSystem["chiefOfStaffScope"],
  t: Translator = getT("constellation"),
) {
  if (scope === null) return null;
  return scope === "global" ? t("Global Chief of Staff") : t("Project Chief of Staff");
}

export function threadStatusLabel(
  node: ConstellationThreadNode,
  t: Translator = getT("constellation"),
): string {
  if (node.status.label === null) return t(node.settled ? "Settled" : "Idle");
  return Object.hasOwn(KNOWN_THREAD_STATUS_LABELS, node.status.label)
    ? t(node.status.label)
    : node.status.label;
}

function ownThreadSeverity(node: ConstellationThreadNode): NodeSeverity {
  if (node.tone === "failed") return "failed";
  if (node.tone === "needs_you") return "attention";
  if (node.tone === "running") return "active";
  return "quiet";
}

/** Strongest severity of an orchestrator thread and its owned seats. */
export function threadSeverity(
  node: ConstellationThreadNode,
  seats: ReadonlyArray<ConstellationAgentNode> = [],
): NodeSeverity {
  let worst = ownThreadSeverity(node);
  for (const seat of seats) {
    if (seat.owningThreadId !== node.thread.id) continue;
    worst = moreSevere(worst, seatSeverity(classifySeat(seat.agent)));
  }
  return worst;
}

export function directOwnerThreadId(node: ConstellationAgentNode): string {
  return node.agent.owningThreadId;
}

export function seatLabel(node: ConstellationAgentNode): string {
  return node.agent.role ? `${node.agent.role} · ${node.agent.title}` : node.agent.title;
}

function seatShortLabel(node: ConstellationAgentNode): string {
  const raw = node.agent.role || node.agent.title;
  return raw.length > 22 ? `${raw.slice(0, 21)}…` : raw;
}

/* Selection */

export type ConstellationSelection =
  | { readonly kind: "thread"; readonly threadId: string }
  | { readonly kind: "seat"; readonly threadId: string; readonly taskId: string }
  | { readonly kind: "path"; readonly threadId: string; readonly path: string }
  | { readonly kind: "overflow-collisions"; readonly threadId: string }
  | { readonly kind: "seats"; readonly threadId: string };

export function seatSelection(node: ConstellationAgentNode): ConstellationSelection {
  return { kind: "seat", threadId: node.owningThreadId, taskId: node.taskId };
}

export function selectionMarkId(selection: ConstellationSelection): string {
  switch (selection.kind) {
    case "thread":
      return `thread:${selection.threadId}`;
    case "seat":
      return `seat:${selection.taskId}`;
    case "path":
      return `path:${selection.threadId}:${selection.path}`;
    case "overflow-collisions":
      return `overflow-collisions:${selection.threadId}`;
    case "seats":
      return `seats:${selection.threadId}`;
  }
}

export function selectionThreadId(selection: ConstellationSelection | null): string | null {
  return selection === null ? null : selection.threadId;
}

/* Scene graph types */

export interface SatelliteMark {
  readonly id: string;
  readonly threadId: string;
  readonly taskId: string;
  readonly node: ConstellationAgentNode;
  readonly label: string;
  readonly shortLabel: string;
  readonly providerKey: CanonicalProviderKey | "custom";
  readonly providerLabel: string;
  readonly providerColorVar: string;
  readonly state: SeatState;
  readonly severity: NodeSeverity;
  /** Concentric shell index (0..N) on the star; -1 when orbiting a parent satellite as a sub-moon. */
  readonly shellIndex: number;
  /** Non-null when this nested delegate orbits a drawn parent satellite. */
  readonly parentSeatId: string | null;
  readonly depth: number;
  readonly orbitRadius: number;
  readonly baseAngleRad: number;
  /** Uniform per-shell counterclockwise angular velocity in rad/s (0 when halted). */
  readonly angularSpeedRadPerSec: number;
  /** Luminous trail arc behind an orbiting satellite in radians (0 when halted). */
  readonly wakeSpanRad: number;
  readonly colliding: boolean;
  readonly nested: boolean;
  readonly activityLabel: string | null;
}

export interface OverflowMark {
  readonly id: string;
  readonly threadId: string;
  readonly count: number;
  readonly hiddenTaskIds: ReadonlyArray<string>;
  readonly orbitRadius: number;
  readonly angleRad: number;
  readonly point: StarPoint;
}

export interface OverflowCollisionMark {
  /** Distinct interactive mark ID (`overflow-collisions:${threadId}`). */
  readonly id: string;
  readonly threadId: string;
  /** Number of shared-edit paths involving at least one hidden (overflow) writer. */
  readonly collisionCount: number;
  /** Distinct hidden (overflow) writers participating in shared-edit collisions. */
  readonly hiddenWriterCount: number;
  readonly primaryPath: string;
  readonly primaryCollision: ConstellationCollision;
  readonly collisions: ReadonlyArray<ConstellationCollision>;
  /** World-space badge anchor at the star core perimeter. */
  readonly point: StarPoint;
}

export interface CollisionMark {
  readonly id: string;
  readonly threadId: string;
  readonly path: string;
  readonly collision: ConstellationCollision;
  readonly seatIds: ReadonlyArray<string>;
  /** Index within the system's collisions for staggering coincident arcs. */
  readonly staggerIndex: number;
}

export interface StarSystemMark {
  readonly id: string;
  readonly threadId: string;
  readonly chiefOfStaffScope: ConstellationSystem["chiefOfStaffScope"];
  readonly launchedByThreadId: string | null;
  readonly launchedThreadIds: ReadonlyArray<string>;
  readonly activeWatches: ConstellationSystem["activeWatches"];
  readonly watchedByThreadIds: ReadonlyArray<string>;
  readonly inCommandBand: boolean;
  readonly lockPlateToCell: boolean;
  readonly projectId: string;
  readonly projectTitle: string;
  readonly title: string;
  readonly system: ConstellationSystem;
  readonly severity: NodeSeverity;
  readonly center: StarPoint;
  readonly coreRadius: number;
  readonly coronaRadius: number;
  readonly shellRadii: ReadonlyArray<number>;
  /** Full interactive hover envelope radius (includes outer shell, moons, and off-track +N). */
  readonly envelopeRadius: number;
  /** Satellites ordered topologically parent-first (ascending nesting depth). */
  readonly satellites: ReadonlyArray<SatelliteMark>;
  readonly overflow: OverflowMark | null;
  readonly overflowCollision: OverflowCollisionMark | null;
  readonly collisions: ReadonlyArray<CollisionMark>;
  readonly activeOrbitCount: number;
  readonly urgentCount: number;
  readonly hiddenUrgentLabelCount: number;
}

interface ConstellationLink {
  readonly id: string;
  readonly fromThreadId: string;
  readonly toThreadId: string;
  readonly from: StarPoint;
  readonly to: StarPoint;
}

export interface RepoConstellationLink extends ConstellationLink {
  readonly projectId: string;
  readonly projectTitle: string;
}

export interface CommandConstellationLink extends ConstellationLink {
  readonly kind: "launched" | "tier" | "watch";
  readonly activeWatch: boolean;
  readonly wakeGroups: ReadonlyArray<string>;
  readonly watchCount: number;
}

export interface ConstellationFocusItem {
  readonly id: string;
  readonly threadId: string;
  readonly kind: "thread" | "seat" | "path" | "overflow-collisions" | "seats";
  readonly selection: ConstellationSelection;
  readonly label: string;
}

export interface ConstellationScene {
  readonly width: number;
  readonly height: number;
  readonly systems: ReadonlyArray<StarSystemMark>;
  readonly repoLinks: ReadonlyArray<RepoConstellationLink>;
  readonly commandLinks: ReadonlyArray<CommandConstellationLink>;
  readonly focusOrder: ReadonlyArray<ConstellationFocusItem>;
  readonly hasMovingSatellites: boolean;
  readonly severity: NodeSeverity;
  readonly bounds: StarBounds;
}

export interface ConstellationSceneOptions {
  readonly width: number;
  readonly height: number;
  readonly selection?: ConstellationSelection | null;
  readonly seatBudgetPerSystem?: number;
  readonly t?: Translator;
}

export const TAU = Math.PI * 2;
const INNER_SHELL_CAPACITY = 5;
const DENSE_SHELL_BASE_RADIUS = 60;
const DENSE_SHELL_STEP_RADIUS = 32;
const DENSE_SHELL_MIN_SPACING = 26;
const MOON_RADIUS_DEPTH_1 = 22;
const MOON_RADIUS_DEEP = 16;
const MOON_MIN_SPACING = 16;
const SAFE_MARGIN_TOP = 64;
const SAFE_MARGIN_BOTTOM = 58;
const SAFE_MARGIN_X = 56;
const MIN_FIT_ZOOM = 0.42;

export const STAR_PLATE_WIDTH = 240;
/** Typical multi-row sidebar card height (header + wrapped title + changes + meta) for flip/fallback rects. */
export const STAR_PLATE_ESTIMATED_HEIGHT = 112;
/** Conservative layout height reserve so status/failure badges and 2-line titles never cause stars to jump or overlap. */
const STAR_PLATE_LAYOUT_HEIGHT = 132;
export const STAR_PLATE_ORBIT_GAP = 8;
export const STAR_PLATE_CORONA_GAP = 12;
const STAR_PLATE_SCALE_THRESHOLD_ZOOM = 0.85;
const STAR_PLATE_MIN_SCALE = 0.45;
/** Worst-case screen-plate-to-world ratio (starPlateScale(z) / z) across all z >= MIN_FIT_ZOOM. */
const STAR_PLATE_WORLD_SCALE_FACTOR = 1 / STAR_PLATE_SCALE_THRESHOLD_ZOOM;

export function starPlateScale(zoom: number): number {
  return zoom < STAR_PLATE_SCALE_THRESHOLD_ZOOM
    ? Math.max(STAR_PLATE_MIN_SCALE, zoom / STAR_PLATE_SCALE_THRESHOLD_ZOOM)
    : 1;
}

/** Above this satellite count on a single star system, routine ambient satellite labels suppress. */
export const DENSE_LABEL_THRESHOLD = 8;
/** Above this satellite count on a single star system, satellites switch to compact multi-ring geometry. */
export const DENSE_SWARM_THRESHOLD = 12;
/** Maximum urgent (failed / needs_you / paused) callouts kept ambient on a dense star system. */
export const MAX_DENSE_URGENT_LABELS = 4;

export interface SatelliteLabelContext {
  readonly systemSatelliteCount: number;
  readonly systemUrgentCount: number;
  /** 0-based rank among urgent seats in this system (failed > needs_you > paused, then recency/order). */
  readonly urgentRank?: number;
  readonly isSelected: boolean;
  readonly isHovered: boolean;
  readonly isFocused: boolean;
  readonly isUrgent: boolean;
  readonly showAmbientLabels: boolean;
}

export function isUrgentSeatState(state: SeatState): boolean {
  return state === "failed" || state === "needs_you" || state === "paused";
}

function urgentStatePriority(state: SeatState): number {
  if (state === "failed") return 0;
  if (state === "needs_you") return 1;
  if (state === "paused") return 2;
  return 3;
}

export interface UrgentSatelliteRanking {
  readonly rankById: ReadonlyMap<string, number>;
  readonly totalUrgent: number;
  readonly hiddenUrgentCount: number;
}

/** Ranks urgent satellites strictly by failed > needs_you > paused, then recency, then stable task order. */
export function rankUrgentSatellites(
  satellites: ReadonlyArray<SatelliteMark>,
): UrgentSatelliteRanking {
  const urgent = satellites.filter((sat) => isUrgentSeatState(sat.state));
  urgent.sort(
    (left, right) =>
      urgentStatePriority(left.state) - urgentStatePriority(right.state) ||
      Math.max(right.node.agent.updatedAtMs, right.node.agent.completedAtMs ?? 0) -
        Math.max(left.node.agent.updatedAtMs, left.node.agent.completedAtMs ?? 0) ||
      compareText(left.taskId, right.taskId),
  );
  const rankById = new Map<string, number>();
  for (let i = 0; i < urgent.length; i += 1) {
    rankById.set(urgent[i]!.id, i);
  }
  const hiddenUrgentCount = isDenseLabelSystem(satellites.length)
    ? Math.max(0, urgent.length - MAX_DENSE_URGENT_LABELS)
    : 0;
  return {
    rankById,
    totalUrgent: urgent.length,
    hiddenUrgentCount,
  };
}

export function isDenseLabelSystem(satelliteCount: number): boolean {
  return satelliteCount > DENSE_LABEL_THRESHOLD;
}

export function isDenseSwarmSystem(satelliteCount: number): boolean {
  return satelliteCount > DENSE_SWARM_THRESHOLD;
}

export function shouldShowSatelliteLabel(ctx: SatelliteLabelContext): boolean {
  if (ctx.isSelected || ctx.isHovered || ctx.isFocused) return true;
  if (isDenseLabelSystem(ctx.systemSatelliteCount)) {
    if (!ctx.isUrgent) return false;
    return (ctx.urgentRank ?? 0) < MAX_DENSE_URGENT_LABELS;
  }
  return ctx.isUrgent || ctx.showAmbientLabels;
}

export const round2 = (value: number) => Math.round(value * 100) / 100;

export function hashString(input: string): number {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function compareText(left: string, right: string): number {
  return left.localeCompare(right) || (left < right ? -1 : left > right ? 1 : 0);
}

/** Generous swarm-scale default satellite cap per system so large swarms stay fully visible. */
export function defaultSeatBudget(systemCount: number): number {
  if (systemCount <= 2) return 128;
  if (systemCount <= 4) return 96;
  if (systemCount <= 8) return 64;
  return 48;
}

const SHELL_ANGULAR_SPEEDS: ReadonlyArray<number> = [0.24, 0.17, 0.125, 0.095, 0.072];

/**
 * Uniform shell angular speed ensures satellites sharing an orbital ring keep permanent
 * angular clearance and never overtake or collide with each other.
 */
export function shellAngularSpeed(shellIndex: number, isMoon: boolean): number {
  if (isMoon) return 0.52;
  if (shellIndex < SHELL_ANGULAR_SPEEDS.length) {
    return SHELL_ANGULAR_SPEEDS[shellIndex]!;
  }
  const extraRings = shellIndex - (SHELL_ANGULAR_SPEEDS.length - 1);
  return Math.max(0.045, round2(0.072 * Math.pow(0.82, extraRings)));
}

function wakeSpanFor(
  state: SeatState,
  isMoon: boolean,
  denseSwarm = false,
  shellSatelliteCount = 1,
): number {
  const base =
    state === "working" ? (isMoon ? 1.1 : 0.95) : state === "thinking" ? (isMoon ? 0.62 : 0.5) : 0;
  if (base === 0 || isMoon || !denseSwarm) return base;
  const ringStep = TAU / Math.max(1, shellSatelliteCount);
  return round2(Math.min(base * 0.62, ringStep * 0.72));
}

function unscaledDenseShellRadius(shellIndex: number): number {
  return DENSE_SHELL_BASE_RADIUS + shellIndex * DENSE_SHELL_STEP_RADIUS;
}

function shellCapacityForRadius(radius: number): number {
  return Math.max(6, Math.floor((TAU * radius) / DENSE_SHELL_MIN_SPACING));
}

function moonOrbitRadius(depth: number, scale: number): number {
  return round2((depth > 1 ? MOON_RADIUS_DEEP : MOON_RADIUS_DEPTH_1) * scale);
}

/** Max moons on a ring of `radius` keeping chord spacing >= MOON_MIN_SPACING. */
function moonRingCapacity(radius: number): number {
  if (radius <= MOON_MIN_SPACING * 0.5) return 2;
  return Math.max(2, Math.floor(Math.PI / Math.asin(MOON_MIN_SPACING / (2 * radius))));
}

function distributeAcrossCapacities<T>(
  items: ReadonlyArray<T>,
  capacities: ReadonlyArray<number>,
): ReadonlyArray<ReadonlyArray<T>> {
  const totalCap = capacities.reduce((sum, cap) => sum + cap, 0);
  const counts = capacities.map((cap) =>
    Math.min(cap, Math.max(1, Math.floor((items.length * cap) / totalCap))),
  );
  let assigned = counts.reduce((sum, count) => sum + count, 0);
  while (assigned < items.length) {
    let progressed = false;
    for (let i = capacities.length - 1; i >= 0 && assigned < items.length; i -= 1) {
      if (counts[i]! < capacities[i]!) {
        counts[i] = counts[i]! + 1;
        assigned += 1;
        progressed = true;
      }
    }
    if (!progressed) break;
  }
  while (assigned > items.length) {
    let progressed = false;
    for (let i = 0; i < capacities.length && assigned > items.length; i += 1) {
      if (counts[i]! > 1) {
        counts[i] = counts[i]! - 1;
        assigned -= 1;
        progressed = true;
      }
    }
    if (!progressed) break;
  }
  const buckets: T[][] = [];
  let cursor = 0;
  for (const count of counts) {
    buckets.push(items.slice(cursor, cursor + count));
    cursor += count;
  }
  return buckets;
}

interface ShellPlan {
  readonly buckets: ReadonlyArray<ReadonlyArray<ConstellationAgentNode>>;
  readonly movingFlags: ReadonlyArray<boolean>;
}

/** Separates moving orbits from halted beacons/failures so active workers never pass over halted marks. */
function planPrimaryShells(primarySeats: ReadonlyArray<ConstellationAgentNode>): ShellPlan {
  if (primarySeats.length === 0) return { buckets: [], movingFlags: [] };
  const moving: ConstellationAgentNode[] = [];
  const halted: ConstellationAgentNode[] = [];
  for (const seat of primarySeats) {
    if (isMovingSeatState(classifySeat(seat.agent))) moving.push(seat);
    else halted.push(seat);
  }
  const buckets: ConstellationAgentNode[][] = [];
  const movingFlags: boolean[] = [];

  if (!isDenseSwarmSystem(primarySeats.length)) {
    const pushSplit = (items: ReadonlyArray<ConstellationAgentNode>, isMoving: boolean) => {
      if (items.length === 0) return;
      if (items.length <= INNER_SHELL_CAPACITY) {
        buckets.push([...items]);
        movingFlags.push(isMoving);
        return;
      }
      const split = Math.ceil(items.length / 2);
      buckets.push(items.slice(0, split));
      movingFlags.push(isMoving);
      buckets.push(items.slice(split));
      movingFlags.push(isMoving);
    };

    pushSplit(moving, true);
    pushSplit(halted, false);
    return { buckets, movingFlags };
  }

  const pushDynamic = (items: ReadonlyArray<ConstellationAgentNode>, isMoving: boolean) => {
    if (items.length === 0) return;
    const minShells = items.length > DENSE_LABEL_THRESHOLD ? 2 : 1;
    const capacities: number[] = [];
    let totalCapacity = 0;
    while (capacities.length < minShells || totalCapacity < items.length) {
      const shellIdx = buckets.length + capacities.length;
      const cap = shellCapacityForRadius(unscaledDenseShellRadius(shellIdx));
      capacities.push(cap);
      totalCapacity += cap;
    }
    const distributed = distributeAcrossCapacities(items, capacities);
    for (const group of distributed) {
      buckets.push([...group]);
      movingFlags.push(isMoving);
    }
  };

  pushDynamic(moving, true);
  pushDynamic(halted, false);
  return { buckets, movingFlags };
}

function measureSystemGeometry(
  shellCount: number,
  hasMoons: boolean,
  hasOverflow: boolean,
  scale: number,
  denseSwarm: boolean,
) {
  const coreRadius = round2(24 * scale);
  const coronaRadius = round2(46 * scale);
  if (shellCount === 0) {
    return {
      coreRadius,
      coronaRadius,
      shellRadii: [] as ReadonlyArray<number>,
      envelopeRadius: round2(62 * scale),
    };
  }
  const shellRadii: number[] = [];
  const baseR = denseSwarm ? DENSE_SHELL_BASE_RADIUS : shellCount === 1 ? 76 : 68;
  const stepR = denseSwarm ? DENSE_SHELL_STEP_RADIUS : 44;
  for (let i = 0; i < shellCount; i += 1) {
    shellRadii.push(round2((baseR + i * stepR) * scale));
  }
  const outer = shellRadii.at(-1)!;
  const extra = (hasOverflow ? 38 : hasMoons ? 34 : 28) * scale;
  return {
    coreRadius,
    coronaRadius,
    shellRadii,
    envelopeRadius: round2(outer + extra),
  };
}

/** Stable layout ordering keeps stars from jumping when status ticks occur. */
function orderSystemsForPlacement(
  systems: ReadonlyArray<ConstellationSystem>,
): ReadonlyArray<ConstellationSystem> {
  const projectCounts = new Map<string, number>();
  for (const system of systems) {
    projectCounts.set(system.projectId, (projectCounts.get(system.projectId) ?? 0) + 1);
  }
  return systems.toSorted(
    (left, right) =>
      (projectCounts.get(right.projectId) ?? 0) - (projectCounts.get(left.projectId) ?? 0) ||
      compareText(left.projectId, right.projectId) ||
      compareText(left.thread.thread.createdAt, right.thread.thread.createdAt) ||
      compareText(left.thread.thread.id, right.thread.thread.id),
  );
}

interface SystemFootprint {
  readonly orbitRadius: number;
  readonly plateHalfW: number;
  readonly plateTop: number;
  readonly plateBottom: number;
}

interface PlacedAnchor {
  x: number;
  y: number;
  readonly orbitRadius: number;
  readonly plateHalfW: number;
  readonly plateTop: number;
  readonly plateBottom: number;
  readonly projectId: string;
}

function measureSystemFootprint(geometry: {
  readonly coronaRadius: number;
  readonly shellRadii: ReadonlyArray<number>;
  readonly envelopeRadius: number;
}): SystemFootprint {
  const hasShells = geometry.shellRadii.length > 0;
  const baseAnchor = hasShells ? geometry.envelopeRadius : geometry.coronaRadius;
  const plateGap = hasShells ? STAR_PLATE_ORBIT_GAP : STAR_PLATE_CORONA_GAP;
  return {
    orbitRadius: geometry.envelopeRadius,
    plateHalfW: round2((STAR_PLATE_WIDTH / 2) * STAR_PLATE_WORLD_SCALE_FACTOR),
    plateTop: round2(baseAnchor + Math.floor(plateGap * 0.5)),
    plateBottom: round2(
      baseAnchor + (plateGap + STAR_PLATE_LAYOUT_HEIGHT) * STAR_PLATE_WORLD_SCALE_FACTOR,
    ),
  };
}

function preferredPairDistance(
  left: PlacedAnchor,
  right: PlacedAnchor,
  dx: number,
  dy: number,
  dist: number,
  orbitGap: number,
  plateGap: number,
): number {
  const orbitDist = left.orbitRadius + right.orbitRadius + orbitGap;
  const reqX = Math.max(orbitDist, left.plateHalfW + right.plateHalfW + plateGap);
  const reqY = Math.max(
    orbitDist,
    (dy >= 0 ? left.plateBottom + right.orbitRadius : right.plateBottom + left.orbitRadius) +
      plateGap,
  );
  const ux = dx / dist;
  const uy = dy / dist;
  return Math.max(orbitDist, Math.hypot(ux * reqX, uy * reqY)) + 36;
}

function resolveCircleCircle(
  left: PlacedAnchor,
  right: PlacedAnchor,
  orbitGap: number,
  fallbackDeg: number,
): boolean {
  let dx = right.x - left.x;
  let dy = right.y - left.y;
  let dist = Math.hypot(dx, dy);
  if (dist < 0.001) {
    const fallbackAngle = (fallbackDeg % 360) * (Math.PI / 180);
    dx = Math.cos(fallbackAngle);
    dy = Math.sin(fallbackAngle);
    dist = 1;
  }
  const desired = left.orbitRadius + right.orbitRadius + orbitGap;
  if (dist >= desired) return false;
  const push = (desired - dist) * 0.54;
  const nx = dx / dist;
  const ny = dy / dist;
  left.x -= nx * push;
  left.y -= ny * push;
  right.x += nx * push;
  right.y += ny * push;
  return true;
}

function resolvePlateOrbit(
  plateOwner: PlacedAnchor,
  orbitOwner: PlacedAnchor,
  plateGap: number,
  tieSign: number,
): boolean {
  const minX = plateOwner.x - plateOwner.plateHalfW;
  const maxX = plateOwner.x + plateOwner.plateHalfW;
  const minY = plateOwner.y + plateOwner.plateTop;
  const maxY = plateOwner.y + plateOwner.plateBottom;
  const qx = Math.max(minX, Math.min(maxX, orbitOwner.x));
  const qy = Math.max(minY, Math.min(maxY, orbitOwner.y));
  const vx = orbitOwner.x - qx;
  const vy = orbitOwner.y - qy;
  const dist = Math.hypot(vx, vy);
  const required = orbitOwner.orbitRadius + plateGap;
  if (dist >= required) return false;

  let pushX = 0;
  let pushY = 0;
  if (dist > 0.001) {
    const mag = (required - dist) * 0.54;
    pushX = (vx / dist) * mag;
    pushY = (vy / dist) * mag;
  } else {
    // Circle center lies inside the plate rect: escape left, right, or south (never north into plateOwner's star core).
    const escLeft = orbitOwner.x - minX + required;
    const escRight = maxX - orbitOwner.x + required;
    const escDown = maxY - orbitOwner.y + required;
    if (escDown <= escLeft && escDown <= escRight) {
      pushY = escDown * 0.54;
    } else if (escLeft < escRight || (escLeft === escRight && tieSign < 0)) {
      pushX = -escLeft * 0.54;
    } else {
      pushX = escRight * 0.54;
    }
  }
  plateOwner.x -= pushX;
  plateOwner.y -= pushY;
  orbitOwner.x += pushX;
  orbitOwner.y += pushY;
  return true;
}

function resolvePlatePlate(
  left: PlacedAnchor,
  right: PlacedAnchor,
  plateGap: number,
  tieSign: number,
): boolean {
  const overlapX = left.plateHalfW + right.plateHalfW + plateGap - Math.abs(right.x - left.x);
  if (overlapX <= 0) return false;
  const leftCy = left.y + (left.plateTop + left.plateBottom) * 0.5;
  const rightCy = right.y + (right.plateTop + right.plateBottom) * 0.5;
  const leftHalfH = (left.plateBottom - left.plateTop) * 0.5;
  const rightHalfH = (right.plateBottom - right.plateTop) * 0.5;
  const overlapY = leftHalfH + rightHalfH + plateGap - Math.abs(rightCy - leftCy);
  if (overlapY <= 0) return false;

  if (overlapX <= overlapY * 1.1) {
    const sign = right.x > left.x ? 1 : right.x < left.x ? -1 : tieSign;
    const push = overlapX * 0.54;
    left.x -= sign * push;
    right.x += sign * push;
  } else {
    const sign = rightCy > leftCy ? 1 : rightCy < leftCy ? -1 : tieSign;
    const push = overlapY * 0.54;
    left.y -= sign * push;
    right.y += sign * push;
  }
  return true;
}

/** Pack siblings around their launcher's x. Each generation reserves its tallest plate before
 * the next generation starts, leaving the shared collision pass free to adjust within bands. */
function seedCommandBands(
  ordered: ReadonlyArray<ConstellationSystem>,
  anchors: PlacedAnchor[],
  innerW: number,
  gap: number,
): void {
  const index = new Map(ordered.map((system, i) => [system.thread.thread.id, i]));
  const global: number[] = [];
  const projects: number[] = [];
  const other: number[] = [];
  const children = new Map<number, number[]>();
  // Only chiefs lend their band to a watched root. Peer watches can be reciprocal.
  const supervisingChief = new Map<string, number>();
  for (const [i, system] of ordered.entries()) {
    if (system.chiefOfStaffScope === null) continue;
    for (const { threadId } of system.watchTargets) {
      if (system.chiefOfStaffScope === "project" || !supervisingChief.has(threadId)) {
        supervisingChief.set(threadId, i);
      }
    }
  }
  for (const [i, system] of ordered.entries()) {
    const launcher =
      system.launchedByThreadId === null ? undefined : index.get(system.launchedByThreadId);
    const parent = launcher ?? supervisingChief.get(system.thread.thread.id);
    if (system.chiefOfStaffScope === "global") global.push(i);
    else if (system.chiefOfStaffScope === "project") projects.push(i);
    else if (parent === undefined || parent === i) other.push(i);
    else {
      const siblings = children.get(parent) ?? [];
      siblings.push(i);
      children.set(parent, siblings);
    }
  }

  const columns = Math.max(
    1,
    Math.floor((innerW / MIN_FIT_ZOOM + gap) / (2 * anchors[0]!.plateHalfW + gap)),
  );
  const halfWidths = anchors.map((a) => Math.max(a.orbitRadius, a.plateHalfW));
  // Reserve space in the project band for adjacent sibling groups that fit on a single row.
  if (projects.reduce((n, i) => n + (children.get(i)?.length ?? 0), 0) <= columns) {
    for (const project of projects) {
      const group = children.get(project);
      if (group === undefined) continue;
      const width = group.reduce((sum, child) => sum + 2 * halfWidths[child]! + gap, -gap);
      halfWidths[project] = Math.max(halfWidths[project]!, width / 2);
    }
  }
  const step = (a: number, b: number) => halfWidths[a]! + halfWidths[b]! + gap;
  const placed = new Set<number>();
  let top = 0;
  function centerGroup(group: number[], x: number) {
    let span = 0;
    for (const [k, i] of group.entries()) {
      if (k > 0) span += step(group[k - 1]!, i);
      anchors[i]!.x = span;
    }
    for (const i of group) anchors[i]!.x += x - span / 2;
  }
  function placeRow(row: number[]) {
    if (row.length === 0) return;
    const y = top + Math.max(...row.map((i) => anchors[i]!.orbitRadius));
    // Average left-to-right and right-to-left packing to share displacement between launchers.
    const right = row.map((i) => anchors[i]!.x);
    for (let k = 1; k < row.length; k++) {
      right[k] = Math.max(right[k]!, right[k - 1]! + step(row[k - 1]!, row[k]!));
    }
    let left = Infinity;
    for (let k = row.length - 1; k >= 0; k--) {
      const i = row[k]!;
      const anchor = anchors[i]!;
      if (k < row.length - 1) left -= step(i, row[k + 1]!);
      left = Math.min(left, anchor.x);
      anchor.x = (left + right[k]!) / 2;
      anchor.y = y;
      top = Math.max(top, y + anchor.plateBottom + gap);
      placed.add(i);
    }
  }
  function placeRows(indices: number[], alignToParents = false) {
    for (let start = 0; start < indices.length;) {
      let end = start;
      let width = -gap;
      while (end < indices.length && end - start < columns) {
        const nextWidth = width + 2 * halfWidths[indices[end]!]! + gap;
        if (end > start && nextWidth * MIN_FIT_ZOOM > innerW) break;
        width = nextWidth;
        end++;
      }
      const row = indices.slice(start, end);
      if (!alignToParents || start > 0 || end < indices.length) centerGroup(row, 0);
      placeRow(row);
      start = end;
    }
  }
  function placeDescendants(parents: number[]) {
    while (parents.length > 0) {
      const next: number[] = [];
      for (const parent of parents.toSorted((a, b) => anchors[a]!.x - anchors[b]!.x)) {
        const group = children.get(parent);
        if (group === undefined) continue;
        centerGroup(group, anchors[parent]!.x);
        next.push(...group);
      }
      placeRows(next, true);
      parents = next;
    }
  }

  placeRows(global);
  placeRows(projects);
  placeDescendants([...global, ...projects]);
  placeRows(other);
  placeDescendants(other);
  // A corrupt cycle has no root. Keep its systems accessible without following it.
  if (placed.size < anchors.length) {
    const remaining = [...index.values()].filter((i) => !placed.has(i));
    placeRows(remaining);
  }
}

function placeStarCenters(
  ordered: ReadonlyArray<ConstellationSystem>,
  footprints: ReadonlyArray<SystemFootprint>,
  width: number,
  height: number,
  inCommandBand: boolean,
): ReadonlyArray<StarPoint> {
  const count = ordered.length;
  if (count === 0) return [];
  const innerW = Math.max(240, width - SAFE_MARGIN_X * 2);
  const innerH = Math.max(220, height - SAFE_MARGIN_TOP - SAFE_MARGIN_BOTTOM);
  const cx = SAFE_MARGIN_X + innerW / 2;
  const cy = SAFE_MARGIN_TOP + innerH / 2;
  const portrait = height > width * 1.05;

  if (count === 1) {
    const fp = footprints[0]!;
    const centeredY = cy - (fp.plateBottom - fp.orbitRadius) * 0.5;
    return [{ x: round2(cx), y: round2(centeredY) }];
  }

  const orbitGap = count <= 4 ? 46 : 40;
  const plateGap = count <= 4 ? 28 : 24;

  let anchors: PlacedAnchor[];
  if (inCommandBand) {
    anchors = ordered.map((system, i) => ({
      x: 0,
      y: 0,
      ...footprints[i]!,
      projectId: system.projectId,
    }));
    seedCommandBands(ordered, anchors, innerW, orbitGap);
  } else if (count === 2) {
    const presets: ReadonlyArray<readonly [number, number]> = portrait
      ? [
          [0.46, 0.32],
          [0.54, 0.68],
        ]
      : [
          [0.32, 0.48],
          [0.68, 0.52],
        ];
    anchors = ordered.map((system, index) => ({
      x: SAFE_MARGIN_X + innerW * presets[index]![0],
      y: SAFE_MARGIN_TOP + innerH * presets[index]![1],
      ...footprints[index]!,
      projectId: system.projectId,
    }));
  } else if (count === 3) {
    const presets: ReadonlyArray<readonly [number, number]> = portrait
      ? [
          [0.5, 0.24],
          [0.34, 0.56],
          [0.66, 0.78],
        ]
      : [
          [0.3, 0.45],
          [0.7, 0.35],
          [0.56, 0.72],
        ];
    anchors = ordered.map((system, index) => ({
      x: SAFE_MARGIN_X + innerW * presets[index]![0],
      y: SAFE_MARGIN_TOP + innerH * presets[index]![1],
      ...footprints[index]!,
      projectId: system.projectId,
    }));
  } else if (count === 4) {
    const presets: ReadonlyArray<readonly [number, number]> = portrait
      ? [
          [0.34, 0.24],
          [0.68, 0.34],
          [0.62, 0.68],
          [0.28, 0.78],
        ]
      : [
          [0.34, 0.47],
          [0.71, 0.33],
          [0.65, 0.73],
          [0.19, 0.76],
        ];
    anchors = ordered.map((system, index) => ({
      x: SAFE_MARGIN_X + innerW * presets[index]![0],
      y: SAFE_MARGIN_TOP + innerH * presets[index]![1],
      ...footprints[index]!,
      projectId: system.projectId,
    }));
  } else {
    // Seed spiral by composite star+plate cell area matched to viewport aspect ratio.
    const goldenAngle = Math.PI * (3 - Math.sqrt(5));
    let totalCellArea = 0;
    for (const fp of footprints) {
      const cellW = Math.max(fp.orbitRadius, fp.plateHalfW) * 2 + plateGap;
      const cellH = fp.orbitRadius + fp.plateBottom + plateGap;
      totalCellArea += cellW * cellH;
    }
    const viewportAspect = Math.max(0.65, Math.min(2.15, innerW / Math.max(1, innerH)));
    const packedArea = totalCellArea * 1.15;
    const spreadX = Math.max(innerW * 0.44, Math.sqrt((packedArea * viewportAspect) / Math.PI));
    const spreadY = Math.max(innerH * 0.44, Math.sqrt(packedArea / (Math.PI * viewportAspect)));
    anchors = ordered.map((system, index) => {
      const frac = Math.sqrt((index + 0.5) / count);
      const angle = index * goldenAngle - Math.PI * 0.35;
      return {
        x: cx + Math.cos(angle) * spreadX * frac,
        y: cy + Math.sin(angle) * spreadY * frac,
        ...footprints[index]!,
        projectId: system.projectId,
      };
    });
  }

  // Phase 1 (only for 5+ systems): mild neighbor-only cohesion for adjacent same-repo indices.
  if (!inCommandBand && count >= 5) {
    for (let step = 0; step < 10; step += 1) {
      for (let i = 0; i < anchors.length - 1; i += 1) {
        const left = anchors[i]!;
        const right = anchors[i + 1]!;
        if (left.projectId !== right.projectId) continue;
        const dx = right.x - left.x;
        const dy = right.y - left.y;
        const dist = Math.hypot(dx, dy) || 1;
        const preferred = preferredPairDistance(left, right, dx, dy, dist, orbitGap, plateGap);
        if (dist > preferred) {
          const pull = Math.min(10, (dist - preferred) * 0.08);
          left.x += (dx / dist) * pull;
          left.y += (dy / dist) * pull;
          right.x -= (dx / dist) * pull;
          right.y -= (dy / dist) * pull;
        }
      }
    }
  }

  // Phase 2: pure deterministic overlap resolution across orbit circles and thread card plates.
  const maxResolvePasses = count <= 4 ? 80 : 200;
  for (let pass = 0; pass < maxResolvePasses; pass += 1) {
    let anyOverlap = false;
    for (let i = 0; i < anchors.length; i += 1) {
      const left = anchors[i]!;
      for (let j = i + 1; j < anchors.length; j += 1) {
        const right = anchors[j]!;
        const tieSign = (i + j) % 2 === 0 ? 1 : -1;
        if (resolveCircleCircle(left, right, orbitGap, i * 7 + j * 13)) anyOverlap = true;
        if (resolvePlateOrbit(left, right, plateGap, tieSign)) anyOverlap = true;
        if (resolvePlateOrbit(right, left, plateGap, -tieSign)) anyOverlap = true;
        if (resolvePlatePlate(left, right, plateGap, tieSign)) anyOverlap = true;
      }
    }
    if (!anyOverlap) break;
  }

  // Re-center the full composite constellation bbox (including bottom plates) on the canvas center.
  let minX = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const anchor of anchors) {
    const halfW = Math.max(anchor.orbitRadius, anchor.plateHalfW);
    minX = Math.min(minX, anchor.x - halfW);
    maxX = Math.max(maxX, anchor.x + halfW);
    minY = Math.min(minY, anchor.y - anchor.orbitRadius);
    maxY = Math.max(maxY, anchor.y + anchor.plateBottom);
  }
  const shiftX = inCommandBand ? cx : cx - (minX + maxX) / 2;
  const shiftY = cy - (minY + maxY) / 2;

  return anchors.map((anchor) => ({
    x: round2(anchor.x + shiftX),
    y: round2(anchor.y + shiftY),
  }));
}

let cachedPlacement: {
  readonly key: string;
  readonly centers: ReadonlyArray<StarPoint>;
  readonly repoLinks: ReadonlyArray<RepoConstellationLink>;
  readonly commandLinks: ReadonlyArray<CommandConstellationLink>;
} | null = null;

export function resetConstellationSceneCacheForTest(): void {
  cachedPlacement = null;
}

registerSessionTeardown(() => {
  cachedPlacement = null;
});

function placementKey(
  ordered: ReadonlyArray<ConstellationSystem>,
  footprints: ReadonlyArray<SystemFootprint>,
  width: number,
  height: number,
): string {
  let key = `${width}x${height}`;
  for (let i = 0; i < ordered.length; i += 1) {
    const sys = ordered[i]!;
    const fp = footprints[i]!;
    key += JSON.stringify([
      sys.thread.thread.id,
      sys.projectId,
      sys.projectTitle,
      sys.chiefOfStaffScope,
      sys.launchedByThreadId,
      sys.watchTargets.map(({ threadId, watchCount, wakeGroups }) => [
        threadId,
        watchCount,
        wakeGroups,
      ]),
      fp.orbitRadius,
      fp.plateHalfW,
      fp.plateTop,
      fp.plateBottom,
    ]);
  }
  return key;
}

function buildConstellationLinks(
  ordered: ReadonlyArray<ConstellationSystem>,
  centers: ReadonlyArray<StarPoint>,
) {
  const global = ordered.find((sys) => sys.chiefOfStaffScope === "global")?.thread.thread.id;
  const byId = new Map(ordered.map((sys, i) => [sys.thread.thread.id, centers[i]!]));
  const directed = new Map<string, CommandConstellationLink>();
  const pairs = new Set<string>();
  const pair = (a: string, b: string) => JSON.stringify(a < b ? [a, b] : [b, a]);
  const add = (
    relation: CommandConstellationLink["kind"],
    fromThreadId: string,
    toThreadId: string,
    watch?: ConstellationSystem["watchTargets"][number],
  ) => {
    const from = byId.get(fromThreadId);
    const to = byId.get(toThreadId);
    if (from === undefined || to === undefined || fromThreadId === toThreadId) return;
    const key = pair(fromThreadId, toThreadId);
    if (watch === undefined && pairs.has(key)) return;
    pairs.add(key);
    const direction = JSON.stringify([fromThreadId, toThreadId]);
    const kind = directed.get(direction)?.kind ?? relation;
    directed.set(direction, {
      id: JSON.stringify([kind, fromThreadId, toThreadId]),
      kind,
      activeWatch: watch !== undefined,
      watchCount: watch?.watchCount ?? 0,
      wakeGroups: watch?.wakeGroups ?? [],
      fromThreadId,
      toThreadId,
      from,
      to,
    });
  };
  // Promotion can reverse the tier direction. Reserve explicit launches before inferred links.
  for (const sys of ordered) {
    if (sys.launchedByThreadId !== null)
      add("launched", sys.launchedByThreadId, sys.thread.thread.id);
  }
  if (global !== undefined) {
    for (const sys of ordered) {
      if (sys.chiefOfStaffScope === "project") add("tier", global, sys.thread.thread.id);
    }
  }
  for (const sys of ordered) {
    for (const target of sys.watchTargets) {
      add("watch", sys.thread.thread.id, target.threadId, target);
    }
  }
  const mst = buildRepoConstellationLinks(ordered, centers);
  const repoLinks =
    pairs.size === 0
      ? mst
      : mst.filter((link) => !pairs.has(pair(link.fromThreadId, link.toThreadId)));
  return { repoLinks, commandLinks: [...directed.values()] };
}

/** O(n^2) Prim minimum spanning tree per project with deterministic tie-breaking. */
function buildRepoConstellationLinks(
  ordered: ReadonlyArray<ConstellationSystem>,
  centers: ReadonlyArray<StarPoint>,
): ReadonlyArray<RepoConstellationLink> {
  interface RepoNode {
    readonly threadId: string;
    readonly projectId: string;
    readonly projectTitle: string;
    readonly center: StarPoint;
  }
  const byProject = new Map<string, RepoNode[]>();
  for (let i = 0; i < ordered.length; i += 1) {
    const sys = ordered[i]!;
    const node: RepoNode = {
      threadId: sys.thread.thread.id,
      projectId: sys.projectId,
      projectTitle: sys.projectTitle,
      center: centers[i]!,
    };
    const list = byProject.get(sys.projectId);
    if (list === undefined) byProject.set(sys.projectId, [node]);
    else list.push(node);
  }

  const links: RepoConstellationLink[] = [];
  for (const [projectId, group] of byProject) {
    const n = group.length;
    if (n < 2) continue;

    const inTree = new Uint8Array(n);
    const minDist = new Float64Array(n).fill(Number.POSITIVE_INFINITY);
    const parent = new Int32Array(n).fill(-1);
    minDist[0] = 0;

    for (let step = 0; step < n; step += 1) {
      let chosen = -1;
      let bestDist = Number.POSITIVE_INFINITY;
      for (let i = 0; i < n; i += 1) {
        if (inTree[i] === 1) continue;
        const d = minDist[i]!;
        if (
          d < bestDist - 0.01 ||
          (Math.abs(d - bestDist) <= 0.01 &&
            (chosen === -1 || compareText(group[i]!.threadId, group[chosen]!.threadId) < 0))
        ) {
          bestDist = d;
          chosen = i;
        }
      }
      if (chosen === -1) break;
      inTree[chosen] = 1;
      const fromIdx = parent[chosen]!;
      if (fromIdx !== -1) {
        const from = group[fromIdx]!;
        const to = group[chosen]!;
        links.push({
          id: `repo:${projectId}:${from.threadId}:${to.threadId}`,
          projectId,
          projectTitle: from.projectTitle,
          fromThreadId: from.threadId,
          toThreadId: to.threadId,
          from: from.center,
          to: to.center,
        });
      }
      const chosenSys = group[chosen]!;
      for (let j = 0; j < n; j += 1) {
        if (inTree[j] === 1) continue;
        const cand = group[j]!;
        const d = Math.hypot(
          cand.center.x - chosenSys.center.x,
          cand.center.y - chosenSys.center.y,
        );
        const curParent = parent[j]!;
        if (
          d < minDist[j]! - 0.01 ||
          (Math.abs(d - minDist[j]!) <= 0.01 &&
            curParent !== -1 &&
            compareText(chosenSys.threadId, group[curParent]!.threadId) < 0)
        ) {
          minDist[j] = d;
          parent[j] = chosen;
        }
      }
    }
  }
  return links;
}

/** Picks up to `budget` seats while keeping any selected seat and its ancestor chain intact. */
function selectVisibleSeats(
  agents: ReadonlyArray<ConstellationAgentNode>,
  budget: number,
  selectedTaskId: string | null,
): {
  readonly visible: ReadonlyArray<ConstellationAgentNode>;
  readonly hidden: ReadonlyArray<ConstellationAgentNode>;
} {
  if (agents.length <= budget) return { visible: agents, hidden: [] };
  const byChildThreadId = new Map<string, ConstellationAgentNode>();
  for (const seat of agents) {
    if (seat.agent.childThreadId !== null) {
      byChildThreadId.set(seat.agent.childThreadId, seat);
    }
  }

  // Ancestor chain of the selected seat (e.g. selected depth-2 child keeps depth-1 and depth-0).
  const pinnedIds = new Set<string>();
  if (selectedTaskId !== null) {
    const selected = agents.find((seat) => seat.taskId === selectedTaskId);
    if (selected !== undefined) {
      pinnedIds.add(selected.taskId);
      let cursor = selected;
      const seen = new Set<string>([selected.taskId]);
      while (cursor.depth > 0) {
        const parent = byChildThreadId.get(directOwnerThreadId(cursor));
        if (parent === undefined || seen.has(parent.taskId)) break;
        seen.add(parent.taskId);
        pinnedIds.add(parent.taskId);
        cursor = parent;
      }
    }
  }

  const ranked = agents.toSorted(
    (left, right) =>
      Number(right.taskId === selectedTaskId) - Number(left.taskId === selectedTaskId) ||
      Number(pinnedIds.has(right.taskId)) - Number(pinnedIds.has(left.taskId)) ||
      severityUrgency(seatSeverity(classifySeat(left.agent))) -
        severityUrgency(seatSeverity(classifySeat(right.agent))) ||
      Number(right.colliding) - Number(left.colliding) ||
      Number(right.agent.isActive) - Number(left.agent.isActive) ||
      compareText(left.taskId, right.taskId),
  );

  // Ensure any visible nested child (selected OR high-urgency) pulls its ancestor chain into budget.
  const picked = ranked.slice(0, budget);
  const pickedIds = new Set(picked.map((seat) => seat.taskId));
  const protectedIds = new Set(pinnedIds);
  const missingAncestors: ConstellationAgentNode[] = [];
  for (const seat of picked) {
    let cursor = seat;
    const seen = new Set<string>([seat.taskId]);
    while (cursor.depth > 0) {
      const parent = byChildThreadId.get(directOwnerThreadId(cursor));
      if (parent === undefined || seen.has(parent.taskId)) break;
      seen.add(parent.taskId);
      protectedIds.add(seat.taskId);
      protectedIds.add(parent.taskId);
      if (!pickedIds.has(parent.taskId)) {
        pickedIds.add(parent.taskId);
        missingAncestors.push(parent);
      }
      cursor = parent;
    }
  }
  for (const ancestor of missingAncestors) {
    let evictIdx = -1;
    for (let i = picked.length - 1; i >= 0; i -= 1) {
      if (!protectedIds.has(picked[i]!.taskId)) {
        evictIdx = i;
        break;
      }
    }
    if (evictIdx === -1) break;
    pickedIds.delete(picked[evictIdx]!.taskId);
    picked[evictIdx] = ancestor;
  }

  return {
    visible: ranked.filter((seat) => pickedIds.has(seat.taskId)),
    hidden: ranked.filter((seat) => !pickedIds.has(seat.taskId)),
  };
}

/** Computes a camera fitting `scene.bounds` cleanly inside `(width, height)` with safe chrome margins. */
export function computeFitCamera(
  scene: ConstellationScene,
  width: number,
  height: number,
): FitCamera {
  if (scene.systems.length === 0) return { panX: 0, panY: 0, zoom: 1 };
  const availW = Math.max(160, width - SAFE_MARGIN_X * 2);
  const availH = Math.max(140, height - SAFE_MARGIN_TOP - SAFE_MARGIN_BOTTOM);
  const bw = Math.max(1, scene.bounds.maxX - scene.bounds.minX);
  const bh = Math.max(1, scene.bounds.maxY - scene.bounds.minY);
  const needsFit =
    scene.bounds.minX < SAFE_MARGIN_X ||
    scene.bounds.maxX > width - SAFE_MARGIN_X ||
    scene.bounds.minY < SAFE_MARGIN_TOP ||
    scene.bounds.maxY > height - SAFE_MARGIN_BOTTOM;
  if (!needsFit) return { panX: 0, panY: 0, zoom: 1 };

  const zoom = Math.max(MIN_FIT_ZOOM, Math.min(1, availW / bw, availH / bh));
  const targetCx = SAFE_MARGIN_X + availW / 2;
  const targetCy = SAFE_MARGIN_TOP + availH / 2;
  const boundsCx = (scene.bounds.minX + scene.bounds.maxX) / 2;
  const boundsCy = (scene.bounds.minY + scene.bounds.maxY) / 2;
  return {
    zoom: round2(zoom),
    panX: round2(targetCx - boundsCx * zoom),
    panY: round2(
      scene.systems[0]?.inCommandBand && bh * zoom > availH
        ? SAFE_MARGIN_TOP - scene.bounds.minY * zoom
        : targetCy - boundsCy * zoom,
    ),
  };
}

// The view reads overflow marks from the same scene its map draws, so the last one is shared.
const lastSceneBySystems = new WeakMap<
  ReadonlyArray<ConstellationSystem>,
  { readonly options: ConstellationSceneOptions; readonly scene: ConstellationScene }
>();

export function buildConstellationScene(
  systems: ReadonlyArray<ConstellationSystem>,
  options: ConstellationSceneOptions,
): ConstellationScene {
  const last = lastSceneBySystems.get(systems);
  if (
    last !== undefined &&
    last.options.width === options.width &&
    last.options.height === options.height &&
    last.options.selection === options.selection &&
    last.options.seatBudgetPerSystem === options.seatBudgetPerSystem &&
    last.options.t === options.t
  ) {
    return last.scene;
  }
  const scene = layoutConstellationScene(systems, options);
  lastSceneBySystems.set(systems, { options, scene });
  return scene;
}

function layoutConstellationScene(
  systems: ReadonlyArray<ConstellationSystem>,
  options: ConstellationSceneOptions,
): ConstellationScene {
  const t = options.t ?? getT("constellation");
  const width = Math.max(320, Math.round(options.width));
  const height = Math.max(240, Math.round(options.height));
  const ordered = orderSystemsForPlacement(systems);
  const count = ordered.length;
  const seatBudget = options.seatBudgetPerSystem ?? defaultSeatBudget(Math.max(1, count));

  const minViewport = Math.min(width, height);
  const viewportScale = Math.max(0.68, Math.min(1.16, minViewport / 760));
  const crowdScale = count === 1 ? 1.18 : count <= 3 ? 1 : count <= 5 ? 0.9 : 0.78;
  const baseScale = viewportScale * crowdScale;

  const selectedTaskId = options.selection?.kind === "seat" ? options.selection.taskId : null;

  const prepared = ordered.map((system) => {
    const { visible, hidden } = selectVisibleSeats(
      system.agents,
      seatBudget,
      options.selection?.threadId === system.thread.thread.id ? selectedTaskId : null,
    );

    // Index childThreadId across EVERY depth so depth-2+ nested delegates attach to their parent moon.
    const drawnChildThreadToSeatId = new Map<string, string>();
    for (const seat of visible) {
      if (seat.agent.childThreadId !== null) {
        drawnChildThreadToSeatId.set(seat.agent.childThreadId, `seat:${seat.taskId}`);
      }
    }

    const primarySeats: ConstellationAgentNode[] = [];
    const candidateMoonsByParent = new Map<string, ConstellationAgentNode[]>();
    for (const seat of visible) {
      const directOwner = directOwnerThreadId(seat);
      const selfId = `seat:${seat.taskId}`;
      const candidateParent =
        seat.depth > 0 ? (drawnChildThreadToSeatId.get(directOwner) ?? null) : null;
      if (candidateParent !== null && candidateParent !== selfId) {
        const list = candidateMoonsByParent.get(candidateParent);
        if (list === undefined) candidateMoonsByParent.set(candidateParent, [seat]);
        else list.push(seat);
      } else {
        primarySeats.push(seat);
      }
    }

    // Enforce moon-ring circumference capacity; promote excess (or whole overflowing group when primary shells go dense).
    const systemSelectedTaskId =
      options.selection?.threadId === system.thread.thread.id ? selectedTaskId : null;
    const overflowingGroups: Array<{
      readonly parentSeatId: string;
      readonly group: ReadonlyArray<ConstellationAgentNode>;
      readonly cap: number;
    }> = [];
    const subMoons: Array<{
      readonly seat: ConstellationAgentNode;
      readonly parentSeatId: string;
    }> = [];
    let projectedExcess = 0;
    for (const [parentSeatId, group] of candidateMoonsByParent) {
      const maxDepth = group.reduce((max, item) => Math.max(max, item.depth), 1);
      const cap = moonRingCapacity(moonOrbitRadius(maxDepth, baseScale));
      if (group.length <= cap) {
        for (const seat of group) {
          subMoons.push({ seat, parentSeatId });
        }
      } else {
        overflowingGroups.push({ parentSeatId, group, cap });
        projectedExcess += group.length - cap;
      }
    }
    const promotesIntoDensePrimary = isDenseSwarmSystem(primarySeats.length + projectedExcess);
    for (const { parentSeatId, group, cap } of overflowingGroups) {
      if (promotesIntoDensePrimary) {
        // Dense primary shells have ~26-32px inter-shell spacing, so promote the whole overflowing group cleanly.
        primarySeats.push(...group);
      } else {
        const orderedGroup = group.toSorted(
          (left, right) =>
            Number(right.taskId === systemSelectedTaskId) -
              Number(left.taskId === systemSelectedTaskId) ||
            urgentStatePriority(classifySeat(left.agent)) -
              urgentStatePriority(classifySeat(right.agent)) ||
            compareText(left.taskId, right.taskId),
        );
        for (let i = 0; i < orderedGroup.length; i += 1) {
          const seat = orderedGroup[i]!;
          if (i < cap) {
            subMoons.push({ seat, parentSeatId });
          } else {
            primarySeats.push(seat);
          }
        }
      }
    }

    primarySeats.sort((left, right) => compareText(left.taskId, right.taskId));
    subMoons.sort(
      (left, right) =>
        left.seat.depth - right.seat.depth || compareText(left.seat.taskId, right.seat.taskId),
    );

    const shellPlan = planPrimaryShells(primarySeats);
    const denseSwarm = isDenseSwarmSystem(visible.length);
    const densePrimaryShells = isDenseSwarmSystem(primarySeats.length);
    const geometry = measureSystemGeometry(
      shellPlan.buckets.length,
      subMoons.length > 0,
      hidden.length > 0,
      baseScale,
      densePrimaryShells,
    );
    const footprint = measureSystemFootprint(geometry);
    return { system, shellPlan, subMoons, hidden, geometry, footprint, denseSwarm };
  });

  const footprints = prepared.map((entry) => entry.footprint);
  const pKey = placementKey(ordered, footprints, width, height);
  const inCommandBand = count > 1 && ordered.some((system) => system.chiefOfStaffScope !== null);
  if (cachedPlacement?.key !== pKey) {
    const centers = placeStarCenters(ordered, footprints, width, height, inCommandBand);
    cachedPlacement = { key: pKey, centers, ...buildConstellationLinks(ordered, centers) };
  }
  const { centers, repoLinks, commandLinks } = cachedPlacement;

  let worstSeverity: NodeSeverity = "quiet";
  let hasMovingSatellites = false;
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;

  const systemMarks: StarSystemMark[] = prepared.map((entry, index) => {
    const { system, shellPlan, subMoons, hidden, geometry, footprint, denseSwarm } = entry;
    const center = centers[index]!;
    const threadId = system.thread.thread.id;
    const severity = threadSeverity(system.thread, system.agents);
    worstSeverity = moreSevere(worstSeverity, severity);

    const satellites: SatelliteMark[] = [];
    let activeOrbitCount = 0;

    const toSatellite = (
      node: ConstellationAgentNode,
      shellIndex: number,
      parentSeatId: string | null,
      orbitRadius: number,
      baseAngleRad: number,
      shellSatelliteCount = 1,
    ): SatelliteMark => {
      const state = classifySeat(node.agent);
      const isMoon = parentSeatId !== null;
      const moving = isMovingSeatState(state);
      const angularSpeed = moving ? shellAngularSpeed(Math.max(0, shellIndex), isMoon) : 0;
      if (angularSpeed > 0) {
        hasMovingSatellites = true;
        activeOrbitCount += 1;
      }
      const identity = resolveProviderIdentityMeta(
        node.agent.providerDriver,
        node.agent.providerInstanceId,
      );
      const activity = node.agent.isActive
        ? (node.agent.currentActivityLabel ?? node.agent.activeToolName ?? null)
        : null;
      return {
        id: `seat:${node.taskId}`,
        threadId,
        taskId: node.taskId,
        node,
        label: seatLabel(node),
        shortLabel: seatShortLabel(node),
        providerKey: identity.key,
        providerLabel: identity.label,
        providerColorVar: identity.colorVar,
        state,
        severity: seatSeverity(state),
        shellIndex,
        parentSeatId,
        depth: node.depth,
        orbitRadius,
        baseAngleRad,
        angularSpeedRadPerSec: angularSpeed,
        wakeSpanRad: wakeSpanFor(state, isMoon, denseSwarm, shellSatelliteCount),
        colliding: node.colliding,
        nested: directOwnerThreadId(node) !== node.owningThreadId,
        activityLabel: activity,
      };
    };

    const seedOffset = ((hashString(threadId) % 360) * Math.PI) / 180;
    for (let s = 0; s < shellPlan.buckets.length; s += 1) {
      const bucket = shellPlan.buckets[s]!;
      const radius = geometry.shellRadii[s]!;
      const step = bucket.length > 0 ? TAU / bucket.length : 0;
      const ringPhase = seedOffset + s * 0.72;
      for (let i = 0; i < bucket.length; i += 1) {
        const angle = (ringPhase + i * step) % TAU;
        satellites.push(toSatellite(bucket[i]!, s, null, radius, angle, bucket.length));
      }
    }

    // Group sub-moons by parent and append in topological depth order.
    const moonsByParent = new Map<string, ConstellationAgentNode[]>();
    for (const moon of subMoons) {
      const list = moonsByParent.get(moon.parentSeatId);
      if (list === undefined) moonsByParent.set(moon.parentSeatId, [moon.seat]);
      else list.push(moon.seat);
    }
    const orderedMoonMarks: SatelliteMark[] = [];
    for (const [parentSeatId, group] of moonsByParent) {
      const step = TAU / group.length;
      const basePhase = ((hashString(parentSeatId) % 360) * Math.PI) / 180;
      for (let i = 0; i < group.length; i += 1) {
        const seat = group[i]!;
        const moonRadius = moonOrbitRadius(seat.depth, baseScale);
        orderedMoonMarks.push(
          toSatellite(seat, -1, parentSeatId, moonRadius, (basePhase + i * step) % TAU),
        );
      }
    }
    orderedMoonMarks.sort(
      (left, right) => left.depth - right.depth || compareText(left.taskId, right.taskId),
    );
    satellites.push(...orderedMoonMarks);

    const urgentRanking = rankUrgentSatellites(satellites);

    // Off-track +N badge sits clearly outside the outermost orbital ring so workers never overlap it.
    let overflow: OverflowMark | null = null;
    if (hidden.length > 0) {
      const outerRadius = geometry.shellRadii.at(-1) ?? geometry.coronaRadius;
      const badgeRadius = round2(outerRadius + 24 * baseScale);
      const angleRad = Math.PI * 0.22;
      overflow = {
        id: `seats:${threadId}`,
        threadId,
        count: hidden.length,
        hiddenTaskIds: hidden.map((item) => item.taskId),
        orbitRadius: badgeRadius,
        angleRad,
        point: {
          x: round2(center.x + Math.cos(angleRad) * badgeRadius),
          y: round2(center.y + Math.sin(angleRad) * badgeRadius),
        },
      };
    }

    const drawnSeatIds = new Set(satellites.map((sat) => sat.id));
    const collisions: CollisionMark[] = [];
    const overflowCollisions: ConstellationCollision[] = [];
    const hiddenCollidingTaskIds = new Set<string>();
    let primaryHiddenOnly: ConstellationCollision | null = null;
    for (const collision of system.collisions) {
      const seatIds: string[] = [];
      let hasHiddenWriter = false;
      for (const taskId of collision.taskIds) {
        const seatId = `seat:${taskId}`;
        if (drawnSeatIds.has(seatId)) {
          seatIds.push(seatId);
        } else {
          hasHiddenWriter = true;
          hiddenCollidingTaskIds.add(taskId);
        }
      }
      if (hasHiddenWriter) {
        overflowCollisions.push(collision);
        if (seatIds.length < 2 && primaryHiddenOnly === null) {
          primaryHiddenOnly = collision;
        }
      }
      if (seatIds.length < 2) continue;
      collisions.push({
        id: `path:${threadId}:${collision.path}`,
        threadId,
        path: collision.path,
        collision,
        seatIds,
        staggerIndex: collisions.length,
      });
    }

    let overflowCollision: OverflowCollisionMark | null = null;
    if (overflowCollisions.length > 0) {
      const primary = primaryHiddenOnly ?? overflowCollisions[0]!;
      const badgeRadius = round2(geometry.coreRadius + 13 * baseScale);
      const angleRad = -Math.PI * 0.25;
      overflowCollision = {
        id: `overflow-collisions:${threadId}`,
        threadId,
        collisionCount: overflowCollisions.length,
        hiddenWriterCount: hiddenCollidingTaskIds.size,
        primaryPath: primary.path,
        primaryCollision: primary,
        collisions: overflowCollisions,
        point: {
          x: round2(center.x + Math.cos(angleRad) * badgeRadius),
          y: round2(center.y + Math.sin(angleRad) * badgeRadius),
        },
      };
    }

    const halfW = Math.max(footprint.orbitRadius, footprint.plateHalfW);
    minX = Math.min(minX, center.x - halfW);
    minY = Math.min(minY, center.y - footprint.orbitRadius);
    maxX = Math.max(maxX, center.x + halfW);
    maxY = Math.max(maxY, center.y + footprint.plateBottom);

    return {
      id: `thread:${threadId}`,
      threadId,
      chiefOfStaffScope: system.chiefOfStaffScope,
      launchedByThreadId: system.launchedByThreadId,
      launchedThreadIds: system.launchedThreadIds,
      activeWatches: system.activeWatches,
      watchedByThreadIds: system.watchedByThreadIds,
      inCommandBand,
      lockPlateToCell: inCommandBand || commandLinks.length > 0,
      projectId: system.projectId,
      projectTitle: system.projectTitle,
      title: system.thread.thread.title,
      system,
      severity,
      center,
      coreRadius: geometry.coreRadius,
      coronaRadius: geometry.coronaRadius,
      shellRadii: geometry.shellRadii,
      envelopeRadius: geometry.envelopeRadius,
      satellites,
      overflow,
      overflowCollision,
      collisions,
      activeOrbitCount,
      urgentCount: urgentRanking.totalUrgent,
      hiddenUrgentLabelCount: urgentRanking.hiddenUrgentCount,
    };
  });

  // Preserve the centered command axis when only one side has a large launch roster.
  if (inCommandBand) {
    const axis = SAFE_MARGIN_X + Math.max(240, width - SAFE_MARGIN_X * 2) / 2;
    const radius = Math.max(axis - minX, maxX - axis);
    minX = axis - radius;
    maxX = axis + radius;
  }

  const focusOrder: ConstellationFocusItem[] = [];
  const keyboardOrder = inCommandBand
    ? systemMarks.toSorted((a, b) => a.center.y - b.center.y || a.center.x - b.center.x)
    : systemMarks;
  for (const mark of keyboardOrder) {
    const statusText = threadStatusLabel(mark.system.thread, t);
    const tier = commandTierLabel(mark.chiefOfStaffScope, t);
    const watching =
      mark.activeWatches.length > 0
        ? t("Watching · {count}", { count: mark.activeWatches.length })
        : null;
    const seatCountText =
      mark.system.agents.length === 1
        ? t("{count} subagent", { count: 1 })
        : t("{count} subagents", { count: mark.system.agents.length });
    focusOrder.push({
      id: mark.id,
      threadId: mark.threadId,
      kind: "thread",
      selection: { kind: "thread", threadId: mark.threadId },
      label: [mark.title, tier, watching, statusText, seatCountText, mark.projectTitle]
        .filter(Boolean)
        .join(" · "),
    });
    for (const sat of mark.satellites) {
      focusOrder.push({
        id: sat.id,
        threadId: mark.threadId,
        kind: "seat",
        selection: { kind: "seat", threadId: mark.threadId, taskId: sat.taskId },
        label: t("{seat}, {state}, in {thread}", {
          seat: sat.label,
          state: seatStateLabel(sat.state, t),
          thread: mark.title,
        }),
      });
    }
    for (const collision of mark.collisions) {
      const editorCount = collision.collision.seatTitles.length;
      const editorsText = t(editorCount === 1 ? "{count} editor" : "{count} editors", {
        count: editorCount,
      });
      focusOrder.push({
        id: collision.id,
        threadId: mark.threadId,
        kind: "path",
        selection: { kind: "path", threadId: mark.threadId, path: collision.path },
        label: t("Shared edit path {path}, {editors}", {
          path: collision.path,
          editors: editorsText,
        }),
      });
    }
    if (mark.overflowCollision !== null) {
      const ovCol = mark.overflowCollision;
      focusOrder.push({
        id: ovCol.id,
        threadId: mark.threadId,
        kind: "overflow-collisions",
        selection: { kind: "overflow-collisions", threadId: mark.threadId },
        label: t(
          ovCol.collisionCount === 1
            ? "{count} shared edit path in overflow"
            : "{count} shared edit paths in overflow",
          { count: ovCol.collisionCount },
        ),
      });
    }
    if (mark.overflow !== null) {
      focusOrder.push({
        id: mark.overflow.id,
        threadId: mark.threadId,
        kind: "seats",
        selection: { kind: "seats", threadId: mark.threadId },
        label: t("+{count} more subagents", { count: mark.overflow.count }),
      });
    }
  }

  return {
    width,
    height,
    systems: systemMarks,
    repoLinks,
    commandLinks,
    focusOrder,
    hasMovingSatellites,
    severity: worstSeverity,
    bounds:
      systemMarks.length === 0
        ? { minX: 0, minY: 0, maxX: width, maxY: height }
        : { minX, minY, maxX, maxY },
  };
}

/* Pure orbital kinematics & live frame evaluation */

export interface LiveSatellitePosition {
  readonly mark: SatelliteMark;
  readonly center: StarPoint;
  readonly angleRad: number;
  readonly point: StarPoint;
  readonly moving: boolean;
}

export interface LiveCollisionSegment {
  readonly from: StarPoint;
  readonly to: StarPoint;
  readonly control: StarPoint;
  readonly mid: StarPoint;
}

export interface LiveCollisionChord {
  readonly mark: CollisionMark;
  readonly segments: ReadonlyArray<LiveCollisionSegment>;
  /** Anchor midpoint where the shared-edit pill renders (guaranteed clear of the star core). */
  readonly mid: StarPoint;
}

export interface LiveSystemFrame {
  readonly mark: StarSystemMark;
  readonly satellites: ReadonlyArray<LiveSatellitePosition>;
  readonly collisions: ReadonlyArray<LiveCollisionChord>;
}

export interface OrbitalFrame {
  readonly systems: ReadonlyArray<LiveSystemFrame>;
  readonly satelliteById: ReadonlyMap<string, LiveSatellitePosition>;
  readonly collisionById: ReadonlyMap<string, LiveCollisionChord>;
}

/** Shared orbital ring key so every satellite on a ring rotates together without regrouping collisions. */
export function orbitalRingKey(
  sat: Pick<SatelliteMark, "threadId" | "shellIndex" | "parentSeatId">,
): string {
  return sat.parentSeatId !== null
    ? `moon:${sat.threadId}:${sat.parentSeatId}`
    : `shell:${sat.threadId}:${sat.shellIndex}`;
}

/** Rebases live orbital angles onto current active rings when shell membership regroups. */
export function rebaseOrbitalOffsets(
  scene: ConstellationScene,
  previousOffsets: ReadonlyMap<string, number>,
): Map<string, number> {
  const next = new Map<string, number>();
  for (const system of scene.systems) {
    for (const sat of system.satellites) {
      if (sat.angularSpeedRadPerSec <= 0) continue;
      const key = orbitalRingKey(sat);
      if (next.has(key)) continue;
      const existing = previousOffsets.get(key);
      if (existing !== undefined) {
        next.set(key, existing);
      }
    }
  }
  return next;
}

/** Advances accumulated per-ring orbital offsets continuously without snapback when hover-braking changes. */
export function advanceOrbitalOffsets(
  scene: ConstellationScene,
  previousOffsets: ReadonlyMap<string, number>,
  brakeByThreadId: ReadonlyMap<string, number>,
  dtSeconds: number,
): Map<string, number> {
  const clampedDt = Math.max(0, Math.min(0.1, dtSeconds));
  const next = new Map<string, number>();
  for (const system of scene.systems) {
    const brake = Math.max(0, Math.min(1, brakeByThreadId.get(system.threadId) ?? 0));
    const speedFactor = 1 - brake;
    for (const sat of system.satellites) {
      if (sat.angularSpeedRadPerSec <= 0) continue;
      const key = orbitalRingKey(sat);
      if (next.has(key)) continue;
      const current = previousOffsets.get(key) ?? 0;
      const delta = -sat.angularSpeedRadPerSec * clampedDt * speedFactor;
      next.set(key, (current + delta) % TAU);
    }
  }
  return next;
}

function buildSafeCollisionSegment(
  from: StarPoint,
  to: StarPoint,
  coreCenter: StarPoint,
  coreRadius: number,
  staggerIndex: number,
): LiveCollisionSegment {
  const midX = (from.x + to.x) / 2;
  const midY = (from.y + to.y) / 2;
  let dirX = midX - coreCenter.x;
  let dirY = midY - coreCenter.y;
  const radialDist = Math.hypot(dirX, dirY);

  // Diametrically opposite editors put the chord midpoint over the star core; bow along perpendicular.
  if (radialDist < coreRadius + 24) {
    const segX = to.x - from.x;
    const segY = to.y - from.y;
    const segLen = Math.hypot(segX, segY) || 1;
    // Choose stable outward normal (alternate sign on staggerIndex for coincident collisions).
    const sign = staggerIndex % 2 === 0 ? -1 : 1;
    dirX = (-segY / segLen) * sign;
    dirY = (segX / segLen) * sign;
    const bow = Math.max(coreRadius + 58, coreRadius * 3.0) + Math.floor(staggerIndex / 2) * 20;
    const control: StarPoint = {
      x: round2(midX + dirX * bow * 1.45),
      y: round2(midY + dirY * bow * 1.45),
    };
    const mid: StarPoint = {
      x: round2(0.25 * from.x + 0.5 * control.x + 0.25 * to.x),
      y: round2(0.25 * from.y + 0.5 * control.y + 0.25 * to.y),
    };
    return { from, to, control, mid };
  }

  const nx = dirX / radialDist;
  const ny = dirY / radialDist;
  const bow = 28 + staggerIndex * 20;
  const control: StarPoint = {
    x: round2(midX + nx * bow),
    y: round2(midY + ny * bow),
  };
  const mid: StarPoint = {
    x: round2(0.25 * from.x + 0.5 * control.x + 0.25 * to.x),
    y: round2(0.25 * from.y + 0.5 * control.y + 0.25 * to.y),
  };
  return { from, to, control, mid };
}

/** Evaluates exact world positions of every satellite, arbitrary-depth sub-moon, and collision chain. */
export function evaluateOrbitalFrame(
  scene: ConstellationScene,
  angleOffsets: ReadonlyMap<string, number>,
): OrbitalFrame {
  const satelliteById = new Map<string, LiveSatellitePosition>();
  const collisionById = new Map<string, LiveCollisionChord>();
  const systems: LiveSystemFrame[] = [];

  for (const system of scene.systems) {
    const liveSats: LiveSatellitePosition[] = [];
    // `system.satellites` is already topologically ordered parent-first (depth 0, 1, 2...).
    for (const sat of system.satellites) {
      const orbitCenter =
        sat.parentSeatId !== null
          ? (satelliteById.get(sat.parentSeatId)?.point ?? system.center)
          : system.center;
      const ringKey = orbitalRingKey(sat);
      const offset =
        sat.angularSpeedRadPerSec > 0
          ? (angleOffsets.get(ringKey) ?? angleOffsets.get(sat.id) ?? 0)
          : (angleOffsets.get(sat.id) ?? 0);
      const angle = sat.baseAngleRad + offset;
      const point: StarPoint = {
        x: round2(orbitCenter.x + Math.cos(angle) * sat.orbitRadius),
        y: round2(orbitCenter.y + Math.sin(angle) * sat.orbitRadius),
      };
      const live: LiveSatellitePosition = {
        mark: sat,
        center: orbitCenter,
        angleRad: angle,
        point,
        moving: sat.angularSpeedRadPerSec > 0,
      };
      liveSats.push(live);
      satelliteById.set(sat.id, live);
    }

    const liveCollisions: LiveCollisionChord[] = [];
    for (const collision of system.collisions) {
      const positions = collision.seatIds
        .map((seatId) => satelliteById.get(seatId))
        .filter((entry): entry is LiveSatellitePosition => entry !== undefined);
      if (positions.length < 2) continue;

      const segments: LiveCollisionSegment[] = [];
      for (let i = 0; i < positions.length - 1; i += 1) {
        segments.push(
          buildSafeCollisionSegment(
            positions[i]!.point,
            positions[i + 1]!.point,
            system.center,
            system.coreRadius,
            collision.staggerIndex + i,
          ),
        );
      }
      const primaryMid = segments[0]!.mid;
      const chord: LiveCollisionChord = {
        mark: collision,
        segments,
        mid: primaryMid,
      };
      liveCollisions.push(chord);
      collisionById.set(collision.id, chord);
    }

    systems.push({
      mark: system,
      satellites: liveSats,
      collisions: liveCollisions,
    });
  }

  return { systems, satelliteById, collisionById };
}

/* Hit testing & mark anchor lookup */

export type ConstellationHit =
  | { readonly kind: "seat"; readonly mark: SatelliteMark; readonly point: StarPoint }
  | { readonly kind: "path"; readonly mark: CollisionMark; readonly point: StarPoint }
  | {
      readonly kind: "overflow-collision";
      readonly mark: OverflowCollisionMark;
      readonly point: StarPoint;
    }
  | { readonly kind: "seats"; readonly mark: OverflowMark; readonly point: StarPoint }
  | { readonly kind: "thread"; readonly mark: StarSystemMark; readonly point: StarPoint };

function distanceToQuadCurve(point: StarPoint, seg: LiveCollisionSegment): number {
  let best = Number.POSITIVE_INFINITY;
  const steps = 8;
  let prevX = seg.from.x;
  let prevY = seg.from.y;
  for (let i = 1; i <= steps; i += 1) {
    const t = i / steps;
    const mt = 1 - t;
    const x = mt * mt * seg.from.x + 2 * mt * t * seg.control.x + t * t * seg.to.x;
    const y = mt * mt * seg.from.y + 2 * mt * t * seg.control.y + t * t * seg.to.y;
    const dx = x - prevX;
    const dy = y - prevY;
    const lenSq = dx * dx + dy * dy;
    const proj =
      lenSq < 1e-6
        ? 0
        : Math.max(0, Math.min(1, ((point.x - prevX) * dx + (point.y - prevY) * dy) / lenSq));
    const dist = Math.hypot(point.x - (prevX + proj * dx), point.y - (prevY + proj * dy));
    if (dist < best) best = dist;
    prevX = x;
    prevY = y;
  }
  return best;
}

export interface CollisionPillHitTarget {
  readonly mark: CollisionMark;
  readonly rect: StarScreenRect;
  readonly centerWorld: StarPoint;
}

export interface HitTestConstellationOptions {
  readonly screenPoint?: StarPoint;
  readonly collisionPillRects?: ReadonlyArray<CollisionPillHitTarget>;
}

export function hitTestConstellation(
  scene: ConstellationScene,
  frame: OrbitalFrame,
  worldPoint: StarPoint,
  zoom = 1,
  options?: HitTestConstellationOptions,
): ConstellationHit | null {
  const scale = Math.max(0.42, zoom);
  const satHitR = 16 / scale;
  const curveHitR = 9 / scale;
  const pillHalfW = 40 / scale;
  const pillHalfH = 12 / scale;
  const overflowHalfW = Math.min(20 / scale, 22);
  const overflowHalfH = Math.min(13 / scale, 14);

  // 1. Off-track +N overflow chip (painted above orbits, checked first).
  for (const system of scene.systems) {
    if (system.overflow !== null) {
      const ov = system.overflow;
      if (
        Math.abs(worldPoint.x - ov.point.x) <= overflowHalfW &&
        Math.abs(worldPoint.y - ov.point.y) <= overflowHalfH
      ) {
        return { kind: "seats", mark: ov, point: ov.point };
      }
    }
  }

  // 2. Visible star cores (inside painted coreRadius ALWAYS wins over nearby dense inner-orbit seats).
  for (const system of scene.systems) {
    const dist = Math.hypot(worldPoint.x - system.center.x, worldPoint.y - system.center.y);
    if (dist <= system.coreRadius) {
      return { kind: "thread", mark: system, point: system.center };
    }
  }

  // 3. Orbiting satellites & sub-moons (nearest wins, bounded by inter-satellite and core-to-orbit spacing).
  let bestSeat: { hit: ConstellationHit; dist: number } | null = null;
  for (const liveSys of frame.systems) {
    const sys = liveSys.mark;
    const shellCounts = new Map<number, number>();
    const moonCounts = new Map<string, number>();
    for (const live of liveSys.satellites) {
      if (live.mark.parentSeatId !== null) {
        moonCounts.set(live.mark.parentSeatId, (moonCounts.get(live.mark.parentSeatId) ?? 0) + 1);
      } else {
        shellCounts.set(live.mark.shellIndex, (shellCounts.get(live.mark.shellIndex) ?? 0) + 1);
      }
    }
    for (const live of liveSys.satellites) {
      const dist = Math.hypot(worldPoint.x - live.point.x, worldPoint.y - live.point.y);
      if (dist > satHitR) continue;
      const { mark } = live;
      const distFromCore = Math.hypot(live.point.x - sys.center.x, live.point.y - sys.center.y);
      const maxByCore = Math.max(4, (distFromCore - sys.coreRadius) * 0.65);
      let maxBySpacing = satHitR;
      if (mark.parentSeatId !== null) {
        const sibCount = moonCounts.get(mark.parentSeatId) ?? 1;
        const chord =
          sibCount > 1 ? 2 * mark.orbitRadius * Math.sin(Math.PI / sibCount) : mark.orbitRadius * 2;
        maxBySpacing = Math.min(chord * 0.62, mark.orbitRadius * 0.65);
      } else {
        const countOnShell = shellCounts.get(mark.shellIndex) ?? 1;
        const chord =
          countOnShell > 1
            ? 2 * mark.orbitRadius * Math.sin(Math.PI / countOnShell)
            : Number.POSITIVE_INFINITY;
        let radialGap = Number.POSITIVE_INFINITY;
        const s = mark.shellIndex;
        if (s > 0 && sys.shellRadii[s - 1] !== undefined) {
          radialGap = Math.min(radialGap, Math.abs(mark.orbitRadius - sys.shellRadii[s - 1]!));
        }
        if (sys.shellRadii[s + 1] !== undefined) {
          radialGap = Math.min(radialGap, Math.abs(sys.shellRadii[s + 1]! - mark.orbitRadius));
        }
        maxBySpacing = Math.min(chord, radialGap) * 0.62;
      }
      const effectiveSatHitR = Math.max(4, Math.min(satHitR, maxByCore, maxBySpacing));
      if (dist <= effectiveSatHitR && (bestSeat === null || dist < bestSeat.dist)) {
        bestSeat = {
          hit: { kind: "seat", mark, point: live.point },
          dist,
        };
      }
    }
  }
  if (bestSeat !== null) return bestSeat.hit;

  // 3b. Core-level overflow collision badge (wins when closer to badge than star core center).
  for (const system of scene.systems) {
    const ovCol = system.overflowCollision;
    if (ovCol === null) continue;
    const distToBadge = Math.hypot(worldPoint.x - ovCol.point.x, worldPoint.y - ovCol.point.y);
    const distToCore = Math.hypot(worldPoint.x - system.center.x, worldPoint.y - system.center.y);
    if (
      Math.abs(worldPoint.x - ovCol.point.x) <= overflowHalfW &&
      Math.abs(worldPoint.y - ovCol.point.y) <= overflowHalfH &&
      distToBadge < distToCore
    ) {
      return { kind: "overflow-collision", mark: ovCol, point: ovCol.point };
    }
  }

  // 4. Orchestrator star core halo (bounded halfway to inner orbit without swallowing nearby chords or seats).
  for (const system of scene.systems) {
    const rawCoreHitR = Math.max(system.coreRadius + 5, 18 / scale);
    const innerOrbitBound =
      system.shellRadii.length > 0
        ? (system.coreRadius + system.shellRadii[0]!) * 0.5
        : Number.POSITIVE_INFINITY;
    const coreHitR = Math.max(system.coreRadius, Math.min(rawCoreHitR, innerOrbitBound));
    const dist = Math.hypot(worldPoint.x - system.center.x, worldPoint.y - system.center.y);
    if (dist <= coreHitR) {
      return { kind: "thread", mark: system, point: system.center };
    }
  }

  // 4. Shared-edit pill box (using final de-overlapped screen rects when supplied) or Bezier chord curve.
  if (options?.screenPoint !== undefined && options.collisionPillRects !== undefined) {
    const sp = options.screenPoint;
    for (const pill of options.collisionPillRects) {
      if (
        sp.x >= pill.rect.x &&
        sp.x <= pill.rect.x + pill.rect.w &&
        sp.y >= pill.rect.y &&
        sp.y <= pill.rect.y + pill.rect.h
      ) {
        return { kind: "path", mark: pill.mark, point: pill.centerWorld };
      }
    }
    for (const chord of frame.collisionById.values()) {
      for (const seg of chord.segments) {
        if (distanceToQuadCurve(worldPoint, seg) <= curveHitR) {
          return { kind: "path", mark: chord.mark, point: chord.mid };
        }
      }
    }
    return null;
  }

  for (const chord of frame.collisionById.values()) {
    if (
      Math.abs(worldPoint.x - chord.mid.x) <= pillHalfW &&
      Math.abs(worldPoint.y - chord.mid.y) <= pillHalfH
    ) {
      return { kind: "path", mark: chord.mark, point: chord.mid };
    }
    for (const seg of chord.segments) {
      if (distanceToQuadCurve(worldPoint, seg) <= curveHitR) {
        return { kind: "path", mark: chord.mark, point: chord.mid };
      }
    }
  }

  return null;
}

/** Identifies which star system's orbital field contains `worldPoint` for hover-braking. */
export function hoveredEnvelopeThreadId(
  scene: ConstellationScene,
  worldPoint: StarPoint,
): string | null {
  let bestId: string | null = null;
  let bestDist = Number.POSITIVE_INFINITY;
  for (const system of scene.systems) {
    const dist = Math.hypot(worldPoint.x - system.center.x, worldPoint.y - system.center.y);
    if (dist <= system.envelopeRadius + 12 && dist < bestDist) {
      bestDist = dist;
      bestId = system.threadId;
    }
  }
  return bestId;
}

/** Resolves the live world point and bracket radius of a mark ID. */
export function resolveMarkAnchor(
  scene: ConstellationScene,
  frame: OrbitalFrame,
  markId: string,
  zoom: number,
): { readonly point: StarPoint; readonly half: number } | null {
  const selectedSat = frame.satelliteById.get(markId);
  if (selectedSat !== undefined) {
    return { point: selectedSat.point, half: selectedSat.mark.parentSeatId !== null ? 13 : 16 };
  }
  const selectedChord = frame.collisionById.get(markId);
  if (selectedChord !== undefined) {
    return { point: selectedChord.mid, half: 16 };
  }
  for (const sys of scene.systems) {
    if (sys.id === markId) {
      return { point: sys.center, half: Math.round((sys.coreRadius + 10) * zoom) };
    }
    if (sys.overflow?.id === markId) {
      return { point: sys.overflow.point, half: 16 };
    }
    if (
      sys.overflowCollision !== null &&
      (sys.overflowCollision.id === markId ||
        sys.overflowCollision.collisions.some(
          (entry) => `path:${sys.threadId}:${entry.path}` === markId,
        ))
    ) {
      return { point: sys.overflowCollision.point, half: 15 };
    }
  }
  return null;
}

export function resolveSelectedMarkId(
  scene: ConstellationScene,
  selection: ConstellationSelection | null,
): string | null {
  if (selection === null) return null;
  const candidate = selectionMarkId(selection);
  if (scene.focusOrder.some((item) => item.id === candidate)) return candidate;
  if (selection.kind === "path") {
    const sys = scene.systems.find((entry) => entry.threadId === selection.threadId);
    if (
      sys?.overflowCollision !== null &&
      sys?.overflowCollision !== undefined &&
      sys.overflowCollision.collisions.some((entry) => entry.path === selection.path)
    ) {
      return sys.overflowCollision.id;
    }
  }
  return null;
}
