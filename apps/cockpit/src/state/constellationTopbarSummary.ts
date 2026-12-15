import type { CockpitStoreState } from "./cockpitStore.ts";
import { selectThreadFleet, type FleetAgentEntry } from "./fleetReducer.ts";
import {
  isListedOrchestratorThread,
  isLiveShellThread,
  isThreadSettled,
  type ShellState,
} from "./shellReducer.ts";
import type { ActiveThreadState } from "./threadSync.ts";

export type ConstellationTopbarSummarySourceState = Pick<
  CockpitStoreState,
  "shell" | "activeThread" | "subagentTelemetryByKey" | "threadSubagentsByThreadId"
> & {
  readonly rootThreadsById?: Readonly<Record<string, ActiveThreadState>> | undefined;
};

type ThreadsById = ShellState["threadsById"];

type OwnerResolution =
  | { readonly kind: "root"; readonly rootThreadId: string }
  | { readonly kind: "hidden" }
  | { readonly kind: "unknown" };

function isProjectActive(
  projectsById: ShellState["projectsById"],
  projectId: string | null,
): boolean {
  return projectId === null || projectsById[projectId]?.archivedAt == null;
}

function resolveOwnerRoot(threadsById: ThreadsById, threadId: string): OwnerResolution {
  const seen = new Set<string>();
  let id = threadId;
  for (;;) {
    const thread = threadsById[id];
    if (thread === undefined) return { kind: "unknown" };
    if (!isLiveShellThread(thread)) return { kind: "hidden" };
    if (isListedOrchestratorThread(thread)) return { kind: "root", rootThreadId: id };
    if (thread.lineage.relationshipToParent !== "subagent") return { kind: "hidden" };
    seen.add(id);
    const next =
      thread.lineage.parentThreadId ??
      (thread.lineage.rootThreadId === id ? null : thread.lineage.rootThreadId);
    if (next === null || seen.has(next)) return { kind: "unknown" };
    id = next;
  }
}

function collectFleetOwners(state: ConstellationTopbarSummarySourceState): ReadonlySet<string> {
  const owners = new Set<string>(Object.keys(state.threadSubagentsByThreadId));
  for (const entry of Object.values(state.subagentTelemetryByKey)) {
    if (entry.origin === "root") continue;
    owners.add(entry.owningThreadId);
    if (entry.parentThreadId !== null) owners.add(entry.parentThreadId);
  }
  for (const id of Object.keys(state.rootThreadsById ?? {})) owners.add(id);
  if (state.activeThread.threadId !== null) owners.add(state.activeThread.threadId);
  return owners;
}

function resolveUnownedProjectId(
  threadsById: ThreadsById,
  ownerProjectId: string | null,
  agent: FleetAgentEntry,
): string | null {
  if (ownerProjectId !== null) return ownerProjectId;
  if (agent.childThreadId !== null) {
    return threadsById[agent.childThreadId]?.projectId ?? null;
  }
  return null;
}

function computeConstellationTopbarSummary(state: ConstellationTopbarSummarySourceState): string {
  const { projectsById, threadsById } = state.shell;
  const owners = collectFleetOwners(state);
  const rootThreads = Object.values(threadsById).filter(
    (thread) => isLiveShellThread(thread) && isListedOrchestratorThread(thread),
  );

  let orchestrators = 0;
  let activeAgents = 0;
  const seenTaskIds = new Set<string>();
  const countableRootIds = new Set<string>();

  for (const thread of rootThreads) {
    const countable = !isThreadSettled(thread) && isProjectActive(projectsById, thread.projectId);
    if (countable) {
      orchestrators += 1;
      countableRootIds.add(thread.id);
    }
    if (!owners.has(thread.id)) continue;
    for (const agent of selectThreadFleet(state, thread.id)) {
      const taskId = `${thread.id}/${agent.subagentId}`;
      if (seenTaskIds.has(taskId)) continue;
      seenTaskIds.add(taskId);
      if (countable && agent.isActive) activeAgents += 1;
    }
  }

  for (const ownerId of [...owners].toSorted()) {
    const owner = threadsById[ownerId];
    if (owner !== undefined && isLiveShellThread(owner) && isListedOrchestratorThread(owner)) {
      continue;
    }
    const resolution = resolveOwnerRoot(threadsById, ownerId);
    if (resolution.kind === "hidden") continue;
    const fleet = selectThreadFleet(state, ownerId);
    if (resolution.kind === "root") {
      const countable = countableRootIds.has(resolution.rootThreadId);
      for (const agent of fleet) {
        const taskId = `${resolution.rootThreadId}/${agent.subagentId}`;
        if (seenTaskIds.has(taskId)) continue;
        seenTaskIds.add(taskId);
        if (countable && agent.isActive) activeAgents += 1;
      }
      continue;
    }
    const ownerProjectId = owner?.projectId ?? null;
    for (const agent of fleet) {
      if (!agent.isActive && !agent.isPaused) continue;
      const taskId = `${agent.owningThreadId}/${agent.subagentId}`;
      if (seenTaskIds.has(taskId)) continue;
      seenTaskIds.add(taskId);
      if (
        agent.isActive &&
        isProjectActive(projectsById, resolveUnownedProjectId(threadsById, ownerProjectId, agent))
      ) {
        activeAgents += 1;
      }
    }
  }

  return `${orchestrators}:${activeAgents}`;
}

let lastSummary: { readonly inputs: ReadonlyArray<unknown>; readonly summary: string } | null =
  null;

export function resetConstellationTopbarSummaryCacheForTest(): void {
  lastSummary = null;
}

/**
 * Packed topbar readout (`orchestrators:activeAgents`) in one pass without importing
 * the lazy Constellation or FleetIndex selector graph into the entry bundle.
 */
export function selectConstellationTopbarSummary(
  state: ConstellationTopbarSummarySourceState,
): string {
  const inputs = [
    state.shell,
    state.activeThread,
    state.subagentTelemetryByKey,
    state.threadSubagentsByThreadId,
    state.rootThreadsById,
  ];
  if (lastSummary !== null && lastSummary.inputs.every((input, index) => input === inputs[index])) {
    return lastSummary.summary;
  }
  const summary = computeConstellationTopbarSummary(state);
  lastSummary = { inputs, summary };
  return summary;
}
