import type { WireOrchestrationV2ThreadShell } from "@hobotnica/contracts/cockpitWireTypes";

import { getT } from "../i18n/index.ts";
import { isShellRuntimeRequestOperatorTargeted, type FleetAgentEntry } from "./fleetReducer.ts";
import { localizeOptionLabel } from "./modelDisplay.ts";
import { getOperatorPendingActions } from "./subagentFormat.ts";
import { nonEmptyString } from "./valueHelpers.ts";

export interface WorkingSetCollision {
  readonly path: string;
  readonly peerTitles: ReadonlyArray<string>;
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
  const cleanModel = nonEmptyString(model);
  const cleanEffort = nonEmptyString(effort);
  const formattedModel =
    cleanModel !== null ? (compact ? compactModelName(cleanModel) : cleanModel) : null;
  const formattedEffort =
    cleanEffort !== null ? localizeOptionLabel(cleanEffort, getT("composer")) : null;

  if (formattedModel !== null && formattedEffort !== null) {
    return `${formattedModel} · ${formattedEffort}`;
  }
  return formattedModel ?? formattedEffort ?? null;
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

export interface SharedEditPath<Agent> {
  readonly path: string;
  /** Distinct editors in input order; always two or more. */
  readonly editors: ReadonlyArray<Agent>;
}

/** Normalized edit/write paths touched by two or more agents, by path; linear in working-set size. */
export function groupSharedEditPaths<
  Agent extends Pick<FleetAgentEntry, "isActive" | "workingSet">,
>(
  agents: ReadonlyArray<Agent>,
  options?: DetectWorkingSetCollisionsOptions,
): ReadonlyArray<SharedEditPath<Agent>> {
  const includeCompleted = options?.includeCompleted === true;
  const editorsByPath = new Map<string, Agent[]>();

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

  return [...editorsByPath.entries()]
    .filter(([, editors]) => editors.length >= 2)
    .toSorted(([left], [right]) => left.localeCompare(right))
    .map(([path, editors]) => ({ path, editors }));
}

export function detectWorkingSetCollisions(
  agents: ReadonlyArray<FleetAgentEntry>,
  options?: DetectWorkingSetCollisionsOptions,
): ReadonlyMap<string, ReadonlyArray<WorkingSetCollision>> {
  const collisionsByAgentKey = new Map<string, WorkingSetCollision[]>();
  for (const { path, editors } of groupSharedEditPaths(agents, options)) {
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
