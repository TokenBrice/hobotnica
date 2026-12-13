import { getT, type Translator } from "../../../i18n/index.ts";
import type {
  ConstellationAgentNode,
  ConstellationCluster,
  ConstellationCollision,
  ConstellationThreadNode,
} from "../../../state/constellationSelectors.ts";

/* Orbital scene model: clusters to stable sectors, fair seat marks, counted aggregates and one
 * projected coordinate space (a 1000 x 740 artboard) shared by canvas, SVG, DOM and keyboard. */

export const ORBIT_W = 1000;
export const ORBIT_H = 740;
export const ORBIT_CX = ORBIT_W / 2;
export const ORBIT_CY = ORBIT_H / 2;

/** Vertical squash of the projected rings. */
export const ORBIT_TILT = 0.685;

export const ORBIT_RADIUS = {
  project: 320,
  thread: 239,
  path: 204,
  seat: 169,
} as const;

/** Plane offsets: projects sit on the floor, seats float above the crest. */
export const ORBIT_DROP = 29;
export const ORBIT_LIFT = 46;

type OrbitPlane = keyof typeof ORBIT_RADIUS;

const PLANE_OFFSET: Readonly<Record<OrbitPlane, number>> = {
  project: ORBIT_DROP,
  thread: 0,
  path: -ORBIT_LIFT / 2,
  seat: -ORBIT_LIFT,
};

/** Hit targets in CSS px; slot capacity is solved from these at the measured scale. */
const SEAT_PITCH_PX = 28;
const THREAD_PITCH_PX = 34;
const LABEL_PITCH_PX = 46;
const PREFERRED_SEAT_DEG = 13;
const PREFERRED_THREAD_DEG = 16;

const ORBIT_SEAT_BUDGET = { large: 24, medium: 12, small: 6 } as const;

export interface OrbitPoint {
  readonly x: number;
  readonly y: number;
}

export interface OrbitCurve {
  readonly p0: OrbitPoint;
  readonly p1: OrbitPoint;
  readonly p2: OrbitPoint;
  readonly p3: OrbitPoint;
}

const round2 = (value: number) => Math.round(value * 100) / 100;
const toRad = (degrees: number) => (degrees * Math.PI) / 180;
const toDeg = (radians: number) => (radians * 180) / Math.PI;

export function planeOffset(plane: OrbitPlane): number {
  return PLANE_OFFSET[plane];
}

/** x = cx + r cos(theta), y = cy + k r sin(theta) + plane offset. */
function projectOrbit(radius: number, degrees: number, offset = 0): OrbitPoint {
  const rad = toRad(degrees);
  return {
    x: round2(ORBIT_CX + radius * Math.cos(rad)),
    y: round2(ORBIT_CY + ORBIT_TILT * radius * Math.sin(rad) + offset),
  };
}

function onPlane(plane: OrbitPlane, degrees: number): OrbitPoint {
  return projectOrbit(ORBIT_RADIUS[plane], degrees, PLANE_OFFSET[plane]);
}

export function curvePath({ p0, p1, p2, p3 }: OrbitCurve): string {
  return `M ${p0.x} ${p0.y} C ${p1.x} ${p1.y}, ${p2.x} ${p2.y}, ${p3.x} ${p3.y}`;
}

export function polylinePath(points: ReadonlyArray<OrbitPoint>): string {
  return points.map((point, index) => `${index === 0 ? "M" : "L"} ${point.x} ${point.y}`).join(" ");
}

/* Status vocabulary. */

export type OrbitSeatState =
  | "failed"
  | "needs_you"
  | "paused"
  | "working"
  | "thinking"
  | "idle"
  | "done"
  | "stopped";

export type OrbitSeverity = "failed" | "attention" | "active" | "quiet";

const SEVERITY_RANK: Readonly<Record<OrbitSeverity, number>> = {
  failed: 0,
  attention: 1,
  active: 2,
  quiet: 3,
};

function moreSevere(left: OrbitSeverity, right: OrbitSeverity): OrbitSeverity {
  return SEVERITY_RANK[left] <= SEVERITY_RANK[right] ? left : right;
}

/** Failures, then requests, then the rest; working and idle churn never reorders a ring or list. */
export function severityUrgency(severity: OrbitSeverity): number {
  return severity === "failed" ? 0 : severity === "attention" ? 1 : 2;
}

export function classifySeat(agent: ConstellationAgentNode["agent"]): OrbitSeatState {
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

export function seatSeverity(state: OrbitSeatState): OrbitSeverity {
  if (state === "failed") return "failed";
  if (state === "needs_you" || state === "paused") return "attention";
  if (state === "working" || state === "thinking") return "active";
  return "quiet";
}

export const SEAT_STATE_LABEL: Readonly<Record<OrbitSeatState, string>> = {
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

export function seatStateLabel(
  state: OrbitSeatState,
  t: Translator = getT("constellation"),
): string {
  return t(SEAT_STATE_LABEL[state]);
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

function ownThreadSeverity(node: ConstellationThreadNode): OrbitSeverity {
  if (node.tone === "failed") return "failed";
  if (node.tone === "needs_you") return "attention";
  if (node.tone === "running") return "active";
  return "quiet";
}

/** Strongest severity of a thread and its owned seats within the same project. */
export function threadSeverity(
  node: ConstellationThreadNode,
  seats: ReadonlyArray<ConstellationAgentNode> = [],
): OrbitSeverity {
  let worst = ownThreadSeverity(node);
  for (const seat of seats) {
    if (seat.owningThreadId !== node.thread.id) continue;
    worst = moreSevere(worst, seatSeverity(classifySeat(seat.agent)));
  }
  return worst;
}

export interface OrbitSeverityCounts {
  readonly failed: number;
  readonly attention: number;
  readonly active: number;
  readonly quiet: number;
}

const EMPTY_COUNTS: OrbitSeverityCounts = { failed: 0, attention: 0, active: 0, quiet: 0 };

function countSeverities(severities: ReadonlyArray<OrbitSeverity>): OrbitSeverityCounts {
  const counts = { ...EMPTY_COUNTS };
  for (const severity of severities) counts[severity] += 1;
  return counts;
}

function worstOf(counts: OrbitSeverityCounts, fallback: OrbitSeverity = "quiet"): OrbitSeverity {
  if (counts.failed > 0) return "failed";
  if (counts.attention > 0) return "attention";
  if (counts.active > 0) return "active";
  return fallback;
}

/* Selection: identity only; it is re-resolved against current data on every render. */

export type OrbitSelection =
  | { readonly kind: "project"; readonly projectId: string }
  | { readonly kind: "thread"; readonly threadId: string }
  /** `taskId` is the fleet task identity (root plus subagent ID), never the runtime seat key. */
  | { readonly kind: "seat"; readonly threadId: string; readonly taskId: string }
  | { readonly kind: "path"; readonly threadId: string; readonly path: string }
  | { readonly kind: "seats"; readonly threadId: string }
  | { readonly kind: "threads"; readonly projectId: string };

export function orbitSelectionId(selection: OrbitSelection): string {
  switch (selection.kind) {
    case "project":
      return `project:${selection.projectId}`;
    case "thread":
      return `thread:${selection.threadId}`;
    case "seat":
      return seatMarkId(selection.taskId);
    case "path":
      return `path:${selection.threadId}:${selection.path}`;
    case "seats":
      return `seats:${selection.threadId}`;
    case "threads":
      return `threads:${selection.projectId}`;
  }
}

function seatMarkId(taskId: string): string {
  return `seat:${taskId}`;
}

export function seatSelection(node: ConstellationAgentNode): OrbitSelection {
  return { kind: "seat", threadId: node.owningThreadId, taskId: node.taskId };
}

/** Direct reporting owner thread for a seat (a delegate thread when nested, else the root). */
export function directOwnerThreadId(node: ConstellationAgentNode): string {
  return node.agent.owningThreadId;
}

/* Scene marks. */

export interface OrbitSeatMark {
  readonly id: string;
  readonly selection: OrbitSelection;
  readonly node: ConstellationAgentNode;
  readonly threadId: string;
  readonly projectId: string;
  readonly state: OrbitSeatState;
  readonly severity: OrbitSeverity;
  readonly angle: number;
  readonly point: OrbitPoint;
  /** Registration mark on the floor below the floating seat. */
  readonly ground: OrbitPoint;
  readonly link: OrbitCurve;
  readonly fiber: OrbitCurve;
  readonly label: string;
}

export interface OrbitSeatAggregate {
  readonly id: string;
  readonly selection: OrbitSelection;
  readonly threadId: string;
  readonly projectId: string;
  readonly taskIds: ReadonlyArray<string>;
  readonly counts: OrbitSeverityCounts;
  readonly severity: OrbitSeverity;
  readonly point: OrbitPoint;
}

export interface OrbitThreadMark {
  readonly id: string;
  readonly selection: OrbitSelection;
  readonly node: ConstellationThreadNode;
  readonly threadId: string;
  readonly projectId: string;
  readonly severity: OrbitSeverity;
  readonly angle: number;
  readonly point: OrbitPoint;
  readonly ground: OrbitPoint;
  readonly seatCount: number;
  readonly hiddenSeats: OrbitSeatAggregate | null;
}

export interface OrbitThreadAggregate {
  readonly id: string;
  readonly selection: OrbitSelection;
  readonly projectId: string;
  readonly threadIds: ReadonlyArray<string>;
  readonly seatCount: number;
  readonly counts: OrbitSeverityCounts;
  readonly severity: OrbitSeverity;
  readonly angle: number;
  readonly point: OrbitPoint;
}

export interface OrbitProjectLabel {
  readonly side: "left" | "right";
  readonly y: number;
  readonly shown: boolean;
  readonly maxWidthPx?: number;
  readonly leader: ReadonlyArray<OrbitPoint>;
}

export interface OrbitProjectMark {
  readonly id: string;
  readonly selection: OrbitSelection;
  readonly cluster: ConstellationCluster;
  readonly projectId: string;
  readonly title: string;
  readonly angle: number;
  readonly start: number;
  readonly end: number;
  readonly point: OrbitPoint;
  readonly severity: OrbitSeverity;
  readonly threadCount: number;
  readonly seatCount: number;
  readonly seatCounts: OrbitSeverityCounts;
  readonly label: OrbitProjectLabel;
}

export interface OrbitPathMark {
  readonly id: string;
  readonly selection: OrbitSelection;
  readonly collision: ConstellationCollision;
  readonly threadId: string;
  readonly projectId: string;
  readonly visibleSeatIds: ReadonlyArray<string>;
  readonly point: OrbitPoint;
}

export type OrbitLinkKind = "project" | "seat" | "aggregate" | "path";

export interface OrbitLink {
  readonly id: string;
  readonly kind: OrbitLinkKind;
  readonly from: string;
  readonly to: string;
  readonly d: string;
}

export interface OrbitFocusItem {
  readonly id: string;
  readonly level: 0 | 1 | 2;
  readonly parentId: string | null;
}

export interface OrbitSceneTotals {
  readonly projects: number;
  readonly threads: number;
  readonly seats: number;
  readonly visibleThreads: number;
  readonly visibleSeats: number;
  /** Seats counted inside thread and project aggregates. */
  readonly aggregatedSeats: number;
  readonly seatCounts: OrbitSeverityCounts;
  readonly needsYouThreads: number;
}

export interface OrbitScene {
  readonly projects: ReadonlyArray<OrbitProjectMark>;
  readonly threads: ReadonlyArray<OrbitThreadMark>;
  readonly threadAggregates: ReadonlyArray<OrbitThreadAggregate>;
  readonly seats: ReadonlyArray<OrbitSeatMark>;
  readonly paths: ReadonlyArray<OrbitPathMark>;
  readonly links: ReadonlyArray<OrbitLink>;
  readonly focusOrder: ReadonlyArray<OrbitFocusItem>;
  readonly totals: OrbitSceneTotals;
  readonly severity: OrbitSeverity;
}

export interface OrbitSceneOptions {
  /** Maximum individual seat marks before aggregation. */
  readonly seatBudget: number;
  /** CSS px per artboard unit, from the measured plot. */
  readonly scale: number;
  readonly selection: OrbitSelection | null;
}

/** 24 marks on a large field, 12 on medium and six on small. */
export function seatBudgetForPlotWidth(plotWidthPx: number): number {
  if (plotWidthPx >= 900) return ORBIT_SEAT_BUDGET.large;
  if (plotWidthPx >= 600) return ORBIT_SEAT_BUDGET.medium;
  return ORBIT_SEAT_BUDGET.small;
}

function compareIds(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function seatOrder(left: ConstellationAgentNode, right: ConstellationAgentNode): number {
  return (
    compareIds(left.agent.subagentId, right.agent.subagentId) ||
    compareIds(left.taskId, right.taskId)
  );
}

export function seatLabel(node: ConstellationAgentNode): string {
  return node.agent.role ? `${node.agent.role} · ${node.agent.title}` : node.agent.title;
}

/** Equal angular share per project: angle is location, never importance. */
function sectorFor(index: number, count: number) {
  const span = 360 / Math.max(1, count);
  const center = count === 1 ? 225 : 270 - span / 2 + index * span;
  const pad = Math.min(8, span * 0.1);
  return { center, start: center - span / 2, end: center + span / 2, usable: span - 2 * pad };
}

/** Slot count for a ring given the minimum pitch in CSS px, measured where the ellipse is tightest. */
function slotCapacity(usableDeg: number, radius: number, pitchPx: number, scale: number) {
  const pitchDeg = toDeg(pitchPx / (ORBIT_TILT * radius * Math.max(0.05, scale)));
  return { pitchDeg, capacity: Math.max(1, Math.floor(usableDeg / pitchDeg) + 1) };
}

function spreadAngles(
  center: number,
  count: number,
  usable: number,
  pitch: number,
  preferred: number,
) {
  if (count <= 1) return [center];
  const step = Math.min(Math.max(pitch, preferred), usable / (count - 1));
  return Array.from({ length: count }, (_, index) => center + (index - (count - 1) / 2) * step);
}

// Projected rings converge at the far edge of the dial. Reserve the outer anchors before
// placing smaller targets so telemetry changes cannot move a thread to make room for a seat.
const DIRECTIONS = Array.from({ length: 16 }, (_, i) => {
  const angle = ((i - 2) * Math.PI) / 8;
  return { x: Math.cos(angle), y: Math.sin(angle) };
});

function createHitLayout(scale: number) {
  const unit = 1 / Math.max(0.05, scale);
  const occupied = [{ x: ORBIT_CX, y: ORBIT_CY - 8 + PLANE_OFFSET.seat, radius: 82 }];
  const reserve = (point: OrbitPoint, px: number) => {
    occupied.push({ ...point, radius: px * unit });
    return point;
  };
  const place = (anchor: OrbitPoint, radius: number, badge = false) => {
    let best = anchor;
    let clearance = -1;
    const r = radius * unit;
    // Try the original position, then short offsets in screen pixels. If space runs out,
    // keep the widest clearance rather than covering a previously reserved centre.
    for (let distance = badge ? Math.ceil(radius + 16) : 0; distance <= 64; distance += 6) {
      for (const dir of DIRECTIONS) {
        const x = anchor.x + distance * unit * dir.x;
        const y = anchor.y + distance * unit * dir.y;
        if (x < 171 || x > ORBIT_W - 171 || y < 105 || y > ORBIT_H - 92) continue;
        let score = 1;
        for (const mark of occupied) {
          const dx = mark.x - x;
          const dy = mark.y - y;
          const min = mark.radius + r;
          score = Math.min(score, (dx * dx + dy * dy) / (min * min));
          if (score <= clearance) break;
        }
        if (score > clearance) {
          best = { x: round2(x), y: round2(y) };
          if (score >= 1) return reserve(best, radius);
          clearance = score;
        }
        if (distance === 0) break;
      }
    }
    return reserve(best, radius);
  };
  const labelWidth = (side: OrbitProjectLabel["side"], y: number) => {
    let room = ORBIT_W * 0.2;
    for (const mark of occupied) {
      if (Math.abs(y - mark.y) > (LABEL_PITCH_PX * unit) / 2 + mark.radius) continue;
      const edge = side === "left" ? mark.x : ORBIT_W - mark.x;
      room = Math.min(room, edge - mark.radius - ORBIT_W * 0.03);
    }
    return Math.max(30, Math.floor(room * scale) - 2);
  };
  return { reserve, place, labelWidth };
}

interface ProjectPlan {
  readonly cluster: ConstellationCluster;
  readonly sector: ReturnType<typeof sectorFor>;
  readonly visibleThreads: ReadonlyArray<ConstellationThreadNode>;
  readonly hiddenThreads: ReadonlyArray<ConstellationThreadNode>;
  readonly seatsByThread: ReadonlyMap<string, ReadonlyArray<ConstellationAgentNode>>;
  seatCapacity: number;
}

function reservedThreadId(
  selection: OrbitSelection | null,
  cluster: ConstellationCluster,
): string | null {
  if (selection === null || selection.kind === "project" || selection.kind === "threads") {
    return null;
  }
  const { threadId } = selection;
  return cluster.threads.some((node) => node.thread.id === threadId) ? threadId : null;
}

export interface OrbitVisibilityAllocation {
  readonly hiddenThreadIdsByProject: ReadonlyMap<string, ReadonlyArray<string>>;
  readonly hiddenSeatTaskIdsByThread: ReadonlyMap<string, ReadonlyArray<string>>;
  readonly visibleThreadIdsByProject: ReadonlyMap<string, ReadonlyArray<string>>;
  readonly visibleSeatTaskIdsByThread: ReadonlyMap<string, ReadonlyArray<string>>;
}

interface OrbitVisibilityPlan {
  readonly plans: ReadonlyArray<ProjectPlan>;
  readonly chosen: ReadonlyMap<string, ProjectPlan>;
  readonly seatSeverityByTask: ReadonlyMap<string, OrbitSeverity>;
}

function planOrbitVisibility(
  clusters: ReadonlyArray<ConstellationCluster>,
  options: OrbitSceneOptions,
): OrbitVisibilityPlan {
  const { selection } = options;
  const ordered = clusters.toSorted((left, right) => compareIds(left.projectId, right.projectId));

  const seatSeverityByTask = new Map<string, OrbitSeverity>();
  const severityOf = (node: ConstellationAgentNode) =>
    seatSeverityByTask.get(node.taskId) ?? "quiet";
  const plans: ProjectPlan[] = ordered.map((cluster, index) => {
    const sector = sectorFor(index, ordered.length);
    const seatsByThread = new Map<string, ConstellationAgentNode[]>();
    for (const node of cluster.agents) {
      seatSeverityByTask.set(node.taskId, seatSeverity(classifySeat(node.agent)));
      const list = seatsByThread.get(node.owningThreadId);
      if (list === undefined) seatsByThread.set(node.owningThreadId, [node]);
      else list.push(node);
    }
    for (const list of seatsByThread.values()) list.sort(seatOrder);

    // Only failures and requests outrank; working/idle churn must not reshuffle visible threads.
    const threadUrgency = (node: ConstellationThreadNode) =>
      severityUrgency(threadSeverity(node, seatsByThread.get(node.thread.id)));
    const { capacity } = slotCapacity(
      sector.usable,
      ORBIT_RADIUS.thread,
      THREAD_PITCH_PX,
      options.scale,
    );
    const reserved = reservedThreadId(selection, cluster);
    const byPriority = cluster.threads.toSorted(
      (left, right) =>
        Number(right.thread.id === reserved) - Number(left.thread.id === reserved) ||
        threadUrgency(left) - threadUrgency(right) ||
        compareIds(left.thread.id, right.thread.id),
    );
    const fits = byPriority.length <= capacity;
    const visibleCount = fits ? byPriority.length : Math.max(1, capacity - 1);
    const visible = new Set(byPriority.slice(0, visibleCount).map((node) => node.thread.id));
    const byId = cluster.threads.toSorted((left, right) =>
      compareIds(left.thread.id, right.thread.id),
    );
    return {
      cluster,
      sector,
      visibleThreads: byId.filter((node) => visible.has(node.thread.id)),
      hiddenThreads: byId.filter((node) => !visible.has(node.thread.id)),
      seatsByThread,
      seatCapacity: slotCapacity(sector.usable, ORBIT_RADIUS.seat, SEAT_PITCH_PX, options.scale)
        .capacity,
    };
  });

  /* Seat allocation over visible threads only; hidden threads fold their seats into the project aggregate. */
  const chosen = new Map<string, ProjectPlan>();
  let budget = Math.max(0, Math.floor(options.seatBudget));
  const take = (plan: ProjectPlan, node: ConstellationAgentNode) => {
    if (chosen.has(node.taskId)) return false;
    if (budget <= 0 || plan.seatCapacity <= 0) return false;
    chosen.set(node.taskId, plan);
    budget -= 1;
    plan.seatCapacity -= 1;
    return true;
  };
  const hasBudget = () => budget > 0;

  const roundRobin = (predicate: (node: ConstellationAgentNode) => boolean) => {
    const cursors = plans.map((plan) => ({
      plan,
      queues: plan.visibleThreads.map((thread) =>
        (plan.seatsByThread.get(thread.thread.id) ?? []).filter(
          (node) => predicate(node) && !chosen.has(node.taskId),
        ),
      ),
      next: 0,
    }));
    let progressed = true;
    while (progressed && hasBudget()) {
      progressed = false;
      for (const cursor of cursors) {
        if (!hasBudget()) break;
        if (cursor.plan.seatCapacity <= 0) continue;
        for (let attempt = 0; attempt < cursor.queues.length; attempt += 1) {
          const index = (cursor.next + attempt) % cursor.queues.length;
          const queue = cursor.queues[index]!;
          const node = queue.shift();
          if (node === undefined) continue;
          cursor.next = index + 1;
          if (take(cursor.plan, node)) progressed = true;
          break;
        }
      }
    }
  };
  roundRobin((node) => {
    const severity = severityOf(node);
    return severity === "failed" || severity === "attention";
  });
  roundRobin(() => true);

  // Selecting a mark already on screen must not change the round-robin order. Promote a
  // hidden selection only after normal allocation, taking the last available slot first.
  if (selection?.kind === "seat" || selection?.kind === "path") {
    const plan = plans.find((entry) =>
      entry.visibleThreads.some((node) => node.thread.id === selection.threadId),
    );
    if (plan) {
      const selectedTasks = new Set(
        selection.kind === "seat"
          ? [selection.taskId]
          : plan.cluster.collisions.find(
              (entry) => entry.threadId === selection.threadId && entry.path === selection.path,
            )?.taskIds,
      );
      for (const node of plan.seatsByThread.get(selection.threadId) ?? []) {
        if (!selectedTasks.has(node.taskId) || chosen.has(node.taskId)) continue;
        if (budget <= 0 || plan.seatCapacity <= 0) {
          const last = [...chosen.entries()].findLast(
            ([taskId, owner]) =>
              !selectedTasks.has(taskId) && (plan.seatCapacity > 0 || owner === plan),
          );
          if (!last) break;
          chosen.delete(last[0]);
          last[1].seatCapacity += 1;
          budget += 1;
        }
        take(plan, node);
      }
    }
  }

  return { plans, chosen, seatSeverityByTask };
}

/**
 * Lightweight visibility allocation shared between the radar scene and overflow inspector so
 * `+N` marks open the exact omitted seats or threads first without duplicating scene geometry.
 */
export function allocateOrbitVisibility(
  clusters: ReadonlyArray<ConstellationCluster>,
  options: OrbitSceneOptions,
): OrbitVisibilityAllocation {
  const { plans, chosen } = planOrbitVisibility(clusters, options);
  const hiddenThreadIdsByProject = new Map<string, ReadonlyArray<string>>();
  const visibleThreadIdsByProject = new Map<string, ReadonlyArray<string>>();
  const hiddenSeatTaskIdsByThread = new Map<string, ReadonlyArray<string>>();
  const visibleSeatTaskIdsByThread = new Map<string, ReadonlyArray<string>>();

  for (const plan of plans) {
    const { projectId } = plan.cluster;
    visibleThreadIdsByProject.set(
      projectId,
      plan.visibleThreads.map((node) => node.thread.id),
    );
    if (plan.hiddenThreads.length > 0) {
      hiddenThreadIdsByProject.set(
        projectId,
        plan.hiddenThreads.map((node) => node.thread.id),
      );
    }
    for (const thread of plan.visibleThreads) {
      const threadId = thread.thread.id;
      const all = plan.seatsByThread.get(threadId) ?? [];
      const visibleIds: string[] = [];
      const hiddenIds: string[] = [];
      for (const node of all) {
        if (chosen.has(node.taskId)) visibleIds.push(node.taskId);
        else hiddenIds.push(node.taskId);
      }
      visibleSeatTaskIdsByThread.set(threadId, visibleIds);
      if (hiddenIds.length > 0) hiddenSeatTaskIdsByThread.set(threadId, hiddenIds);
    }
  }

  return {
    hiddenThreadIdsByProject,
    hiddenSeatTaskIdsByThread,
    visibleThreadIdsByProject,
    visibleSeatTaskIdsByThread,
  };
}

/**
 * Fair visibility: the selected ancestry first, then unresolved and failed seats, then round-robin
 * across projects and threads. Every seat lands once, as a mark or inside a counted aggregate.
 */
export function buildOrbitScene(
  clusters: ReadonlyArray<ConstellationCluster>,
  options: OrbitSceneOptions,
): OrbitScene {
  const { selection } = options;
  const { plans, chosen, seatSeverityByTask } = planOrbitVisibility(clusters, options);
  const severityOf = (node: ConstellationAgentNode) =>
    seatSeverityByTask.get(node.taskId) ?? "quiet";

  /* Geometry. */
  const projects: OrbitProjectMark[] = [];
  const threads: OrbitThreadMark[] = [];
  const threadAggregates: OrbitThreadAggregate[] = [];
  const seats: OrbitSeatMark[] = [];
  const paths: OrbitPathMark[] = [];
  const links: OrbitLink[] = [];
  let aggregatedSeats = 0;
  const hit = createHitLayout(options.scale);
  const threadPointById = new Map<string, { angle: number; point: OrbitPoint }>();
  for (const { sector } of plans) hit.reserve(onPlane("project", sector.center), 18);

  for (const plan of plans) {
    const { cluster, sector } = plan;
    const projectId = cluster.projectId;
    const projectPoint = onPlane("project", sector.center);
    const projectMarkId = `project:${projectId}`;

    const threadSlots: Array<
      | { readonly kind: "thread"; readonly node: ConstellationThreadNode }
      | { readonly kind: "aggregate" }
    > = plan.visibleThreads.map((node) => ({ kind: "thread", node }));
    if (plan.hiddenThreads.length > 0) threadSlots.push({ kind: "aggregate" });
    const threadPitch = slotCapacity(
      sector.usable,
      ORBIT_RADIUS.thread,
      THREAD_PITCH_PX,
      options.scale,
    ).pitchDeg;
    const threadAngles = spreadAngles(
      sector.center,
      threadSlots.length,
      sector.usable,
      threadPitch,
      PREFERRED_THREAD_DEG,
    );

    threadSlots.forEach((slot, index) => {
      const angle = threadAngles[index] ?? sector.center;
      const point = hit.place(onPlane("thread", angle), 16);
      const ground = projectOrbit(ORBIT_RADIUS.thread, angle, PLANE_OFFSET.project);
      if (slot.kind === "aggregate") {
        const seatNodes = plan.hiddenThreads.flatMap(
          (node) => plan.seatsByThread.get(node.thread.id) ?? [],
        );
        aggregatedSeats += seatNodes.length;
        const counts = countSeverities([
          ...plan.hiddenThreads.map(ownThreadSeverity),
          ...seatNodes.map(severityOf),
        ]);
        const id = `threads:${projectId}`;
        threadAggregates.push({
          id,
          selection: { kind: "threads", projectId },
          projectId,
          threadIds: plan.hiddenThreads.map((node) => node.thread.id),
          seatCount: seatNodes.length,
          counts,
          severity: worstOf(counts),
          angle: round2(angle),
          point,
        });
        links.push({
          id: `link:${id}`,
          kind: "aggregate",
          from: id,
          to: projectMarkId,
          d: polylinePath([point, projectPoint]),
        });
        return;
      }
      const threadId = slot.node.thread.id;
      const all = plan.seatsByThread.get(threadId) ?? [];
      const hidden = all.filter((node) => !chosen.has(node.taskId));
      const id = `thread:${threadId}`;
      let hiddenSeats: OrbitSeatAggregate | null = null;
      if (hidden.length > 0) {
        aggregatedSeats += hidden.length;
        const counts = countSeverities(hidden.map(severityOf));
        hiddenSeats = {
          id: `seats:${threadId}`,
          selection: { kind: "seats", threadId },
          threadId,
          projectId,
          taskIds: hidden.map((node) => node.taskId),
          counts,
          severity: worstOf(counts),
          point,
        };
      }
      const severity = threadSeverity(slot.node, all);
      threadPointById.set(threadId, { angle, point });
      threads.push({
        id,
        selection: { kind: "thread", threadId },
        node: slot.node,
        threadId,
        projectId,
        severity,
        angle: round2(angle),
        point,
        ground,
        seatCount: all.length,
        hiddenSeats,
      });
      links.push({
        id: `link:${id}`,
        kind: "project",
        from: id,
        to: projectMarkId,
        d: polylinePath([point, projectPoint]),
      });
    });

    const seatCounts = countSeverities(cluster.agents.map(severityOf));
    const projectSeverity = cluster.threads.reduce(
      (worst, node) => moreSevere(worst, ownThreadSeverity(node)),
      worstOf(seatCounts),
    );
    projects.push({
      id: projectMarkId,
      selection: { kind: "project", projectId },
      cluster,
      projectId,
      title: cluster.title,
      angle: round2(sector.center),
      start: round2(sector.start),
      end: round2(sector.end),
      point: projectPoint,
      severity: projectSeverity,
      threadCount: cluster.threads.length,
      seatCount: cluster.agents.length,
      seatCounts,
      // Placeholder; labels are laid out once every beacon is known.
      label: { side: "left", y: projectPoint.y, shown: true, leader: [] },
    });
  }

  const seatIdByTask = new Map<string, string>();
  for (const plan of plans) {
    const { sector } = plan;
    const projectId = plan.cluster.projectId;
    const visibleSeats = plan.visibleThreads.flatMap((thread) =>
      (plan.seatsByThread.get(thread.thread.id) ?? []).filter((node) => chosen.has(node.taskId)),
    );
    const seatPitch = slotCapacity(
      sector.usable,
      ORBIT_RADIUS.seat,
      SEAT_PITCH_PX,
      options.scale,
    ).pitchDeg;
    const seatAngles = spreadAngles(
      sector.center,
      visibleSeats.length,
      sector.usable,
      seatPitch,
      PREFERRED_SEAT_DEG,
    );
    visibleSeats.forEach((node, index) => {
      const angle = seatAngles[index] ?? sector.center;
      const owner = threadPointById.get(node.owningThreadId);
      // Owners are always visible here: hidden threads never contribute candidate seats.
      if (owner === undefined) return;
      const point = hit.place(onPlane("seat", angle), 14);
      const state = classifySeat(node.agent);
      const id = seatMarkId(node.taskId);
      seatIdByTask.set(node.taskId, id);
      const seatOffset = PLANE_OFFSET.seat;
      seats.push({
        id,
        selection: seatSelection(node),
        node,
        threadId: node.owningThreadId,
        projectId,
        state,
        severity: seatSeverity(state),
        angle: round2(angle),
        point,
        ground: projectOrbit(ORBIT_RADIUS.seat, angle, PLANE_OFFSET.project),
        link: {
          p0: owner.point,
          p1: projectOrbit(207, owner.angle, 0),
          p2: projectOrbit(202, angle, seatOffset),
          p3: point,
        },
        fiber: {
          p0: projectOrbit(49, angle + 26, -8 + seatOffset),
          p1: projectOrbit(93, angle - 27, seatOffset),
          p2: projectOrbit(115, angle + 15, seatOffset),
          p3: point,
        },
        label: seatLabel(node),
      });
      links.push({
        id: `link:${id}`,
        kind: "seat",
        from: id,
        to: `thread:${node.owningThreadId}`,
        d: curvePath(seats.at(-1)!.link),
      });
    });
  }

  for (const { cluster } of plans) {
    const { projectId } = cluster;
    for (const collision of cluster.collisions) {
      const visibleSeatIds = collision.taskIds
        .map((taskId) => seatIdByTask.get(taskId))
        .filter((id): id is string => id !== undefined);
      if (visibleSeatIds.length === 0) continue;
      const members = seats.filter((seat) => visibleSeatIds.includes(seat.id));
      const meanAngle = members.reduce((sum, seat) => sum + seat.angle, 0) / members.length;
      const point = hit.place(onPlane("path", meanAngle), 12);
      const id = `path:${collision.threadId}:${collision.path}`;
      paths.push({
        id,
        selection: { kind: "path", threadId: collision.threadId, path: collision.path },
        collision,
        threadId: collision.threadId,
        projectId,
        visibleSeatIds,
        point,
      });
      for (const seat of members) {
        links.push({
          id: `link:${id}:${seat.id}`,
          kind: "path",
          from: seat.id,
          to: id,
          d: polylinePath([seat.point, point]),
        });
      }
    }
  }

  for (const [index, thread] of threads.entries()) {
    if (!thread.hiddenSeats) continue;
    const extra = thread.hiddenSeats;
    const badgeRadius = Math.max(16, 11 + 3.5 * String(extra.taskIds.length).length);
    threads[index] = {
      ...thread,
      hiddenSeats: { ...extra, point: hit.place(thread.point, badgeRadius, true) },
    };
  }

  const laidOut = layoutProjectLabels(projects, options.scale, selection, hit.labelWidth);
  const seatCounts = countSeverities([...seatSeverityByTask.values()]);
  const overall = plans.reduce(
    (worst, plan) =>
      plan.cluster.threads.reduce((acc, node) => moreSevere(acc, ownThreadSeverity(node)), worst),
    worstOf(seatCounts),
  );
  const totals: OrbitSceneTotals = {
    projects: plans.length,
    threads: plans.reduce((sum, plan) => sum + plan.cluster.threads.length, 0),
    seats: plans.reduce((sum, plan) => sum + plan.cluster.agents.length, 0),
    visibleThreads: threads.length,
    visibleSeats: seats.length,
    aggregatedSeats,
    seatCounts,
    needsYouThreads: plans.reduce(
      (sum, plan) => sum + plan.cluster.threads.filter((node) => node.tone === "needs_you").length,
      0,
    ),
  };

  return {
    projects: laidOut,
    threads,
    threadAggregates,
    seats,
    paths,
    links,
    focusOrder: buildFocusOrder(laidOut, threads, threadAggregates, seats, paths),
    totals,
    severity: overall,
  };
}

/** Clockwise from twelve o'clock, so arrow keys follow the dial. */
function dialOrder(angle: number): number {
  return (((angle - 270) % 360) + 360) % 360;
}

function buildFocusOrder(
  projects: ReadonlyArray<OrbitProjectMark>,
  threads: ReadonlyArray<OrbitThreadMark>,
  threadAggregates: ReadonlyArray<OrbitThreadAggregate>,
  seats: ReadonlyArray<OrbitSeatMark>,
  paths: ReadonlyArray<OrbitPathMark>,
): ReadonlyArray<OrbitFocusItem> {
  const byDial = <T extends { readonly angle: number; readonly id: string }>(items: T[]) =>
    items.toSorted(
      (left, right) =>
        dialOrder(left.angle) - dialOrder(right.angle) || compareIds(left.id, right.id),
    );
  const level0 = byDial([...projects]).map((project): OrbitFocusItem => ({
    id: project.id,
    level: 0,
    parentId: null,
  }));
  const level1 = byDial([
    ...threads.map((thread) => ({
      angle: thread.angle,
      id: thread.id,
      parent: `project:${thread.projectId}`,
      extra: thread.hiddenSeats?.id ?? null,
    })),
    ...threadAggregates.map((aggregate) => ({
      angle: aggregate.angle,
      id: aggregate.id,
      parent: `project:${aggregate.projectId}`,
      extra: null,
    })),
  ]).flatMap((item): OrbitFocusItem[] => [
    { id: item.id, level: 1, parentId: item.parent },
    ...(item.extra === null ? [] : [{ id: item.extra, level: 1 as const, parentId: item.id }]),
  ]);
  const pathAngles = new Map(
    paths.map((path) => {
      const members = seats.filter((seat) => path.visibleSeatIds.includes(seat.id));
      const angle =
        members.reduce((sum, seat) => sum + seat.angle, 0) / Math.max(1, members.length);
      return [path.id, angle] as const;
    }),
  );
  const level2 = byDial([
    ...seats.map((seat) => ({ angle: seat.angle, id: seat.id, parent: `thread:${seat.threadId}` })),
    ...paths.map((path) => ({
      angle: (pathAngles.get(path.id) ?? 0) + 0.001,
      id: path.id,
      parent: `thread:${path.threadId}`,
    })),
  ]).map((item): OrbitFocusItem => ({ id: item.id, level: 2, parentId: item.parent }));
  return [...level0, ...level1, ...level2];
}

const LABEL_MIN_Y = ORBIT_H * 0.17;
const LABEL_MAX_Y = ORBIT_H * 0.86;

function labelPriority(project: OrbitProjectMark, selectedProjectId: string | null): number {
  if (project.projectId === selectedProjectId) return 0;
  if (project.severity === "failed" || project.severity === "attention") return 1;
  return 2;
}

function selectionProjectId(
  projects: ReadonlyArray<OrbitProjectMark>,
  selection: OrbitSelection | null,
): string | null {
  if (selection === null) return null;
  if (selection.kind === "project" || selection.kind === "threads") return selection.projectId;
  const threadId = selection.threadId;
  return (
    projects.find((project) => project.cluster.threads.some((node) => node.thread.id === threadId))
      ?.projectId ?? null
  );
}

/** Horizontal labels in the side gutters; lower-priority labels drop before any overlap. */
function layoutProjectLabels(
  projects: ReadonlyArray<OrbitProjectMark>,
  scale: number,
  selection: OrbitSelection | null,
  labelWidth: (side: OrbitProjectLabel["side"], y: number) => number,
): ReadonlyArray<OrbitProjectMark> {
  const pitch = LABEL_PITCH_PX / Math.max(0.05, scale);
  const selectedProjectId = selectionProjectId(projects, selection);
  const rise = 1.48;
  const offset = PLANE_OFFSET.project;
  const placed = new Map<string, OrbitProjectLabel>();
  for (const side of ["left", "right"] as const) {
    const members = projects.filter((project) => {
      const cos = Math.cos(toRad(project.angle));
      if (Math.abs(cos) > 1e-6) return side === (cos < 0 ? "left" : "right");
      return side === (Math.sin(toRad(project.angle)) > 0 ? "right" : "left");
    });
    const capacity = Math.max(1, Math.floor((LABEL_MAX_Y - LABEL_MIN_Y) / pitch) + 1);
    const kept = new Set(
      members
        .toSorted(
          (left, right) =>
            labelPriority(left, selectedProjectId) - labelPriority(right, selectedProjectId) ||
            compareIds(left.projectId, right.projectId),
        )
        .slice(0, capacity)
        .map((project) => project.projectId),
    );
    const desired = members
      .filter((project) => kept.has(project.projectId))
      .map((project) => ({
        project,
        y: Math.min(
          LABEL_MAX_Y,
          Math.max(LABEL_MIN_Y, ORBIT_CY + (project.point.y - ORBIT_CY - offset) * rise),
        ),
      }))
      // Sort by hexagon height before packing so clamped top/bottom pairs keep their vertical order.
      .toSorted(
        (left, right) =>
          left.project.point.y - right.project.point.y ||
          Math.sin(toRad(left.project.angle)) - Math.sin(toRad(right.project.angle)) ||
          compareIds(left.project.id, right.project.id),
      );
    for (let index = 1; index < desired.length; index += 1) {
      desired[index]!.y = Math.max(desired[index]!.y, desired[index - 1]!.y + pitch);
    }
    for (let index = desired.length - 1; index >= 0; index -= 1) {
      const limit = index === desired.length - 1 ? LABEL_MAX_Y : desired[index + 1]!.y - pitch;
      desired[index]!.y = Math.max(LABEL_MIN_Y, Math.min(desired[index]!.y, limit));
    }
    const sign = side === "left" ? -1 : 1;
    // Share one elbow column per side so every diagonal spans the same band and cannot cross stubs.
    const elbowReach = members.reduce(
      (max, project) => Math.max(max, Math.abs(project.point.x - ORBIT_CX) + 8),
      307,
    );
    const elbowX = round2(ORBIT_CX + sign * elbowReach);
    const gutterX = round2(ORBIT_CX + sign * Math.max(elbowReach + 8, 344));
    for (const { project, y } of desired) {
      placed.set(project.projectId, {
        side,
        y: round2(y),
        shown: true,
        maxWidthPx: labelWidth(side, y),
        leader: [
          project.point,
          { x: elbowX, y: project.point.y },
          { x: gutterX, y: round2(y) },
          { x: ORBIT_CX + sign * 430, y: round2(y) },
        ],
      });
    }
    for (const project of members) {
      if (!placed.has(project.projectId)) {
        placed.set(project.projectId, { side, y: project.point.y, shown: false, leader: [] });
      }
    }
  }
  return projects.map((project) => ({ ...project, label: placed.get(project.projectId)! }));
}

/** The visible ancestry of a mark id: itself, its thread and its project. */
export function traceIds(scene: OrbitScene, id: string | null): ReadonlySet<string> {
  const trace = new Set<string>();
  if (id === null) return trace;
  trace.add(id);
  const seat = scene.seats.find((mark) => mark.id === id);
  const threadId =
    seat?.threadId ??
    scene.threads.find((mark) => mark.id === id || mark.hiddenSeats?.id === id)?.threadId ??
    scene.paths.find((mark) => mark.id === id)?.threadId ??
    null;
  if (threadId !== null) {
    trace.add(`thread:${threadId}`);
    const thread = scene.threads.find((mark) => mark.threadId === threadId);
    if (thread !== undefined) trace.add(`project:${thread.projectId}`);
  }
  const aggregate = scene.threadAggregates.find((mark) => mark.id === id);
  if (aggregate !== undefined) trace.add(`project:${aggregate.projectId}`);
  const path = scene.paths.find((mark) => mark.id === id);
  if (path !== undefined) for (const seatId of path.visibleSeatIds) trace.add(seatId);
  return trace;
}

/** Where a selection is drawn: the mark itself, else the aggregate that counts it. */
export function resolveSceneMarkId(
  scene: OrbitScene,
  selection: OrbitSelection | null,
): string | null {
  if (selection === null) return null;
  const id = orbitSelectionId(selection);
  const exists =
    scene.projects.some((mark) => mark.id === id) ||
    scene.threads.some((mark) => mark.id === id || mark.hiddenSeats?.id === id) ||
    scene.threadAggregates.some((mark) => mark.id === id) ||
    scene.seats.some((mark) => mark.id === id) ||
    scene.paths.some((mark) => mark.id === id);
  if (exists) return id;
  if (selection.kind === "seat") {
    const owner = scene.threads.find((mark) => mark.threadId === selection.threadId);
    if (owner?.hiddenSeats?.taskIds.includes(selection.taskId)) return owner.hiddenSeats.id;
  }
  if (selection.kind === "seat" || selection.kind === "thread" || selection.kind === "seats") {
    const aggregate = scene.threadAggregates.find((mark) =>
      mark.threadIds.includes(selection.threadId),
    );
    if (aggregate !== undefined) return aggregate.id;
  }
  return null;
}

/**
 * Everything the live canvas reads from a scene, selection and trace. Labels, counts and agent
 * activity text are left out, so a telemetry tick that moves no mark repaints nothing.
 */
export function orbitPaintKey(
  scene: OrbitScene,
  selectedId: string | null,
  trace: ReadonlySet<string>,
): string {
  const pt = (point: OrbitPoint) => `${point.x},${point.y}`;
  const curve = (c: OrbitCurve) => `${pt(c.p0)};${pt(c.p1)};${pt(c.p2)};${pt(c.p3)}`;
  return JSON.stringify([
    scene.severity,
    selectedId,
    [...trace].toSorted(),
    scene.projects.map((mark) => [
      mark.id,
      mark.severity,
      mark.angle,
      mark.start,
      mark.end,
      pt(mark.point),
      mark.label.shown,
      mark.label.leader.map(pt),
    ]),
    scene.threads.map((mark) => [
      mark.id,
      mark.projectId,
      mark.severity,
      mark.angle,
      pt(mark.point),
      pt(mark.ground),
    ]),
    scene.threadAggregates.map((mark) => [mark.id, mark.projectId, mark.severity, pt(mark.point)]),
    scene.seats.map((mark) => [
      mark.id,
      mark.projectId,
      mark.state,
      mark.angle,
      pt(mark.point),
      pt(mark.ground),
      curve(mark.link),
    ]),
    scene.paths.map((mark) => [mark.id, pt(mark.point), mark.visibleSeatIds]),
  ]);
}
