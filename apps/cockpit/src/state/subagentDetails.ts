import type { WireOrchestrationV2ThreadShell } from "@hobotnica/contracts/cockpitWireTypes";

import type { FleetAgentEntry } from "./fleetReducer.ts";
import {
  getOperatorPendingActions,
  isShellRuntimeRequestOperatorTargeted,
} from "./subagentFormat.ts";

export interface WorkingSetCollision {
  readonly path: string;
  readonly peerTitles: ReadonlyArray<string>;
}

function nonEmpty(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function compactModelName(model: string): string {
  let next = model.trim().replace(/(?:-20\d{6}|-20\d{2}-\d{2}-\d{2})$/u, "");
  const hadClaudePrefix = /^claude-/iu.test(next);
  if (hadClaudePrefix) {
    next = next.replace(/^claude-(?=[a-z])/iu, "");
  }
  if (hadClaudePrefix || /^(?:opus|sonnet|haiku)-\d+-\d+$/iu.test(next)) {
    next = next.replace(/-(\d+)-(\d+)$/u, "-$1.$2");
  }
  return next.trim() || model.trim();
}

export function formatCompactModelEffort(
  model: string | null | undefined,
  effort: string | null | undefined,
  compact = false,
): string | null {
  const cleanModel = nonEmpty(model);
  const cleanEffort = nonEmpty(effort);
  const formattedModel =
    cleanModel !== null ? (compact ? compactModelName(cleanModel) : cleanModel) : null;

  if (formattedModel !== null && cleanEffort !== null) {
    return `${formattedModel} · ${cleanEffort}`;
  }
  return formattedModel ?? cleanEffort ?? null;
}

export function resolveFirstOperatorPendingRequestId(
  agent: FleetAgentEntry,
  threadsById?: Readonly<Record<string, WireOrchestrationV2ThreadShell>>,
): string | null {
  const operatorPending = getOperatorPendingActions(agent);
  for (const action of operatorPending) {
    if (action.requestId) return action.requestId;
  }

  if (agent.childThreadId !== null) {
    const childShell = threadsById?.[agent.childThreadId];
    const shellOperatorActionId = childShell?.pendingOperatorActions?.[0]?.id;
    if (shellOperatorActionId) return shellOperatorActionId;

    const parentPendingCount = agent.pendingActions.filter(
      (action) => action.audience === "parent",
    ).length;
    if (isShellRuntimeRequestOperatorTargeted(childShell, parentPendingCount)) {
      const runtimeId = childShell?.pendingRuntimeRequest?.id;
      if (runtimeId) return runtimeId;
    }
  }

  for (const action of operatorPending) {
    if (action.turnItemId) return action.turnItemId;
  }

  return null;
}

function normalizeWorkingSetPath(rawPath: string): string | null {
  const normalized = rawPath
    .trim()
    .replace(/\\/gu, "/")
    .replace(/\/+/gu, "/")
    .replace(/^(?:\.\/)+/u, "")
    .replace(/\/+$/u, "");
  return normalized.length > 0 ? normalized : null;
}

export interface DetectWorkingSetCollisionsOptions {
  readonly includeCompleted?: boolean | undefined;
}

export function detectWorkingSetCollisions(
  agents: ReadonlyArray<FleetAgentEntry>,
  options?: DetectWorkingSetCollisionsOptions,
): ReadonlyMap<string, ReadonlyArray<WorkingSetCollision>> {
  const includeCompleted = options?.includeCompleted === true;
  const editorsByPath = new Map<string, FleetAgentEntry[]>();

  for (const agent of agents) {
    if (!includeCompleted && !agent.isActive) continue;
    const seenPaths = new Set<string>();
    for (const entry of agent.workingSet) {
      if (entry.op !== "edit" && entry.op !== "write") continue;
      const normalized = normalizeWorkingSetPath(entry.path);
      if (normalized === null || seenPaths.has(normalized)) continue;
      seenPaths.add(normalized);
      const list = editorsByPath.get(normalized);
      if (list === undefined) {
        editorsByPath.set(normalized, [agent]);
      } else {
        list.push(agent);
      }
    }
  }

  const collisionsByAgentKey = new Map<string, WorkingSetCollision[]>();
  const collidingPaths = [...editorsByPath.entries()]
    .filter(([, editors]) => editors.length >= 2)
    .toSorted(([left], [right]) => left.localeCompare(right));

  for (const [path, editors] of collidingPaths) {
    for (const agent of editors) {
      const peerTitles = editors.filter((peer) => peer.key !== agent.key).map((peer) => peer.title);
      const existing = collisionsByAgentKey.get(agent.key);
      const item: WorkingSetCollision = { path, peerTitles };
      if (existing === undefined) {
        collisionsByAgentKey.set(agent.key, [item]);
      } else {
        existing.push(item);
      }
    }
  }

  return collisionsByAgentKey;
}
