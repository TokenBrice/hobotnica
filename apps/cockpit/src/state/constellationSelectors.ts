import type {
  WireOrchestrationProjectShell,
  WireOrchestrationV2ThreadShell,
  WireProviderStatus,
  WireServerProviderState,
  WireThreadPullRequestLink,
} from "@hobotnica/contracts/cockpitWireTypes";

import type { CockpitStoreState } from "./cockpitStore.ts";
import { selectThreadFleet, type FleetAgentEntry } from "./fleetReducer.ts";
import { resolveLegacyPullRequestLink } from "./legacyPullRequestLink.ts";
import {
  resolveProviderIdentityMeta,
  selectProviderQuotaWindows,
  type CanonicalProviderKey,
  type QuotaMicroBarWindow,
} from "./providerOptions.ts";
import {
  indexChildNeedsYouCounts,
  isListedOrchestratorThread,
  isLiveShellThread,
  isThreadSettled,
  resolveThreadCardStatus,
  selectChildPendingOperatorActionsForRoot,
  type ResolveThreadCardStatusOptions,
  type ThreadCardStatus,
} from "./shellReducer.ts";
import { detectWorkingSetCollisions } from "./subagentDetails.ts";
import { resolveAgentCwd, resolveTotalTokens } from "./subagentFormat.ts";
import { parseIsoMs } from "./valueHelpers.ts";

export type ConstellationSourceState = Pick<
  CockpitStoreState,
  "shell" | "activeThread" | "subagentTelemetryByKey" | "threadSubagentsByThreadId" | "providers"
>;

export interface ConstellationFilter {
  readonly projectId?: string | null | undefined;
  /** Keep settled root threads (and clusters made only of them). */
  readonly includeSettled?: boolean | undefined;
  /** Drop unsettled root threads; implies `includeSettled`. */
  readonly settledOnly?: boolean | undefined;
}

export type ConstellationThreadTone = "running" | "needs_you" | "failed" | "idle";

export interface ConstellationThreadNode {
  readonly thread: WireOrchestrationV2ThreadShell;
  readonly status: ThreadCardStatus;
  readonly tone: ConstellationThreadTone;
  readonly settled: boolean;
  readonly activeAgentCount: number;
  readonly updatedAtMs: number;
}

export interface ConstellationAgentNode {
  readonly agent: FleetAgentEntry;
  readonly owningThreadId: string;
  readonly cwd: string | null;
  readonly totalTokens: number | null;
  readonly colliding: boolean;
}

export interface ConstellationCollision {
  readonly threadId: string;
  readonly path: string;
  readonly seatKeys: ReadonlyArray<string>;
  readonly seatTitles: ReadonlyArray<string>;
}

export interface ConstellationPullRequestBadge {
  readonly threadId: string;
  readonly number: number;
  readonly url: string;
  readonly repository: string;
  readonly state: "open" | "closed" | "merged";
  readonly isDraft: boolean;
  readonly count: number;
}

export interface ConstellationCluster {
  readonly projectId: string;
  readonly project: WireOrchestrationProjectShell | null;
  readonly title: string;
  readonly threads: ReadonlyArray<ConstellationThreadNode>;
  readonly featured: ConstellationThreadNode;
  readonly agents: ReadonlyArray<ConstellationAgentNode>;
  readonly pullRequest: ConstellationPullRequestBadge | null;
  readonly worktreeBranch: string | null;
  readonly worktreePath: string | null;
  readonly collisions: ReadonlyArray<ConstellationCollision>;
  readonly needsYouCount: number;
  readonly tokenTotal: number;
}

export type ConstellationProviderHealth = "healthy" | "strained" | "down";

export interface ConstellationProviderPool {
  readonly instanceId: string;
  readonly label: string;
  readonly identityKey: CanonicalProviderKey | "custom";
  readonly colorVar: string;
  readonly status: WireServerProviderState;
  readonly health: ConstellationProviderHealth;
  readonly windows: ReadonlyArray<QuotaMicroBarWindow>;
  /** Tightest remaining percent across the shown quota windows; null when the provider reports none. */
  readonly remainingPercent: number | null;
  readonly activeSeatCount: number;
}

export interface ConstellationFleetPulse {
  readonly activeSeatCount: number;
  readonly activeRootThreadCount: number;
  readonly runningRootThreadCount: number;
  readonly needsYouRootThreadCount: number;
  readonly activeWorktreeCount: number;
  readonly activeTokenTotal: number;
  readonly providerPools: ReadonlyArray<ConstellationProviderPool>;
}

const RUNNING_KINDS = new Set<ThreadCardStatus["kind"]>([
  "working",
  "goal",
  "preparing",
  "waiting",
]);
const NEEDS_YOU_KINDS = new Set<ThreadCardStatus["kind"]>(["approval", "input", "paused"]);
const FAILED_KINDS = new Set<ThreadCardStatus["kind"]>(["failed", "limited"]);

function toneOf(status: ThreadCardStatus): ConstellationThreadTone {
  if (RUNNING_KINDS.has(status.kind)) return "running";
  if (NEEDS_YOU_KINDS.has(status.kind)) return "needs_you";
  if (FAILED_KINDS.has(status.kind)) return "failed";
  return "idle";
}

const TONE_RANK: Readonly<Record<ConstellationThreadTone, number>> = {
  running: 0,
  needs_you: 1,
  failed: 2,
  idle: 3,
};

function compareThreadNodes(left: ConstellationThreadNode, right: ConstellationThreadNode) {
  return (
    Number(left.settled) - Number(right.settled) ||
    TONE_RANK[left.tone] - TONE_RANK[right.tone] ||
    right.updatedAtMs - left.updatedAtMs ||
    left.thread.id.localeCompare(right.thread.id)
  );
}

function isConstellationAgent(agent: FleetAgentEntry): boolean {
  return agent.isActive || agent.isPaused;
}

function normalizePath(path: string | null | undefined): string | null {
  const trimmed = path?.trim().replace(/[\\/]+$/u, "");
  return trimmed ? trimmed : null;
}

function selectRootThreads(
  state: ConstellationSourceState,
  filter: ConstellationFilter,
): ReadonlyArray<WireOrchestrationV2ThreadShell> {
  const settledOnly = filter.settledOnly === true;
  const includeSettled = settledOnly || filter.includeSettled === true;
  const projectId = filter.projectId ?? null;
  return Object.values(state.shell.threadsById).filter((thread) => {
    if (!isLiveShellThread(thread) || !isListedOrchestratorThread(thread)) return false;
    if (projectId !== null && thread.projectId !== projectId) return false;
    const settled = isThreadSettled(thread);
    return settledOnly ? settled : includeSettled || !settled;
  });
}

type ChildAttentionOptions = Pick<
  ResolveThreadCardStatusOptions,
  "childPendingCount" | "childNeedsApproval" | "childNeedsInput" | "childHasPausedTask"
>;

/** Pending subagent approvals, questions, secrets, and paused tasks owned by a root thread. */
function resolveChildAttention(
  state: ConstellationSourceState,
  threadId: string,
): ChildAttentionOptions {
  const childPendingCount = indexChildNeedsYouCounts(state.shell.threadsById).get(threadId) ?? 0;
  if (childPendingCount === 0) return {};
  // Paused tasks count toward the index but are not listed as child operator actions.
  const actions = selectChildPendingOperatorActionsForRoot(state.shell, threadId);
  return {
    childPendingCount,
    childNeedsApproval: actions.some(
      (action) => action.kind === "approval" || action.kind === "secret",
    ),
    childNeedsInput: actions.some((action) => action.kind === "question"),
    childHasPausedTask: childPendingCount > actions.length,
  };
}

function buildThreadNode(
  state: ConstellationSourceState,
  thread: WireOrchestrationV2ThreadShell,
  activeAgentCount: number,
): ConstellationThreadNode {
  const status = resolveThreadCardStatus(thread, {
    activeChildCount: Math.max(activeAgentCount, thread.activeSubagentCount ?? 0),
    ...resolveChildAttention(state, thread.id),
  });
  return {
    thread,
    status,
    tone: toneOf(status),
    settled: isThreadSettled(thread),
    activeAgentCount,
    updatedAtMs: parseIsoMs(thread.updatedAt) ?? 0,
  };
}

function resolvePullRequestBadge(
  thread: WireOrchestrationV2ThreadShell,
): ConstellationPullRequestBadge | null {
  const links = thread.pullRequests ?? [];
  const legacy = links.length === 0 ? resolveLegacyPullRequestLink(thread) : null;
  const primary: WireThreadPullRequestLink | null =
    links.find((link) => link.snapshot?.state === "open") ?? links[0] ?? legacy;
  if (primary === null) return null;
  return {
    threadId: thread.id,
    number: primary.number,
    url: primary.url,
    repository: primary.repository,
    state: primary.snapshot?.state ?? "open",
    isDraft: primary.snapshot?.isDraft === true,
    count: Math.max(1, links.length),
  };
}

/** Collisions per owning thread: seats of one fleet editing the same path at once. */
function collectCollisions(
  threadId: string,
  fleet: ReadonlyArray<FleetAgentEntry>,
): ReadonlyArray<ConstellationCollision> {
  const byAgentKey = detectWorkingSetCollisions(fleet);
  if (byAgentKey.size === 0) return [];
  const seatKeysByPath = new Map<string, Set<string>>();
  for (const [agentKey, collisions] of byAgentKey) {
    for (const collision of collisions) {
      const keys = seatKeysByPath.get(collision.path) ?? new Set<string>();
      keys.add(agentKey);
      seatKeysByPath.set(collision.path, keys);
    }
  }
  return [...seatKeysByPath.entries()]
    .toSorted(([left], [right]) => left.localeCompare(right))
    .map(([path, keys]) => {
      const seats = fleet.filter((agent) => keys.has(agent.key));
      return {
        threadId,
        path,
        seatKeys: seats.map((agent) => agent.key),
        seatTitles: seats.map((agent) => agent.title),
      };
    });
}

interface ThreadFleetSlice {
  readonly thread: WireOrchestrationV2ThreadShell;
  readonly agents: ReadonlyArray<FleetAgentEntry>;
  readonly collisions: ReadonlyArray<ConstellationCollision>;
}

function selectThreadFleetSlices(
  state: ConstellationSourceState,
  threads: ReadonlyArray<WireOrchestrationV2ThreadShell>,
): ReadonlyArray<ThreadFleetSlice> {
  return threads.map((thread) => {
    const fleet = selectThreadFleet(state, thread.id).filter(isConstellationAgent);
    return { thread, agents: fleet, collisions: collectCollisions(thread.id, fleet) };
  });
}

function buildAgentNodes(
  state: ConstellationSourceState,
  slices: ReadonlyArray<ThreadFleetSlice>,
): ReadonlyArray<ConstellationAgentNode> {
  return slices.flatMap(({ thread, agents, collisions }) => {
    const colliding = new Set(collisions.flatMap((collision) => collision.seatKeys));
    return agents.map((agent) => ({
      agent,
      owningThreadId: thread.id,
      cwd: resolveAgentCwd(agent, state.subagentTelemetryByKey, state.shell.threadsById),
      totalTokens: resolveTotalTokens(agent.tokenUsage),
      colliding: colliding.has(agent.key),
    }));
  });
}

export function selectConstellationClusters(
  state: ConstellationSourceState,
  filter: ConstellationFilter = {},
): ReadonlyArray<ConstellationCluster> {
  const slicesByProject = new Map<string, ThreadFleetSlice[]>();
  for (const slice of selectThreadFleetSlices(state, selectRootThreads(state, filter))) {
    const list = slicesByProject.get(slice.thread.projectId);
    if (list === undefined) slicesByProject.set(slice.thread.projectId, [slice]);
    else list.push(slice);
  }

  const clusters: ConstellationCluster[] = [];
  for (const [projectId, slices] of slicesByProject) {
    const threads = slices
      .map(({ thread, agents }) => buildThreadNode(state, thread, agents.length))
      .toSorted(compareThreadNodes);
    const featured = threads[0];
    if (featured === undefined) continue;
    const agents = buildAgentNodes(state, slices);
    const project = state.shell.projectsById[projectId] ?? null;
    const prThread = [featured, ...threads].find(
      (node) => resolvePullRequestBadge(node.thread) !== null,
    );
    clusters.push({
      projectId,
      project,
      title: project?.title ?? featured.thread.title,
      threads,
      featured,
      agents,
      pullRequest: prThread === undefined ? null : resolvePullRequestBadge(prThread.thread),
      worktreeBranch: featured.thread.branch,
      worktreePath: normalizePath(featured.thread.worktreePath),
      collisions: slices.flatMap((slice) => slice.collisions),
      needsYouCount: threads.reduce(
        (total, node) => total + (node.tone === "needs_you" ? node.status.attentionCount : 0),
        0,
      ),
      tokenTotal: agents.reduce((total, node) => total + (node.totalTokens ?? 0), 0),
    });
  }

  return clusters.toSorted(
    (left, right) =>
      Number(right.collisions.length > 0) - Number(left.collisions.length > 0) ||
      compareThreadNodes(left.featured, right.featured) ||
      left.title.localeCompare(right.title),
  );
}

function resolveProviderHealth(
  provider: WireProviderStatus,
  windows: ReadonlyArray<QuotaMicroBarWindow>,
): ConstellationProviderHealth {
  if (provider.status === "error" || provider.status === "disabled") return "down";
  if (provider.availability === "unavailable") return "down";
  if (provider.status === "warning" || windows.some((win) => win.isWarning)) return "strained";
  return "healthy";
}

function selectConstellationProviderPools(
  providers: ReadonlyArray<WireProviderStatus>,
  agents: ReadonlyArray<Pick<FleetAgentEntry, "providerInstanceId">> = [],
): ReadonlyArray<ConstellationProviderPool> {
  const seatsByInstance = new Map<string, number>();
  for (const agent of agents) {
    if (agent.providerInstanceId === null) continue;
    seatsByInstance.set(
      agent.providerInstanceId,
      (seatsByInstance.get(agent.providerInstanceId) ?? 0) + 1,
    );
  }
  return providers
    .filter((provider) => provider.enabled)
    .map((provider) => {
      const identity = resolveProviderIdentityMeta(provider.driver, provider.instanceId);
      const windows = selectProviderQuotaWindows(provider);
      return {
        instanceId: provider.instanceId,
        label: provider.displayName ?? identity.label,
        identityKey: identity.key,
        colorVar: identity.colorVar,
        status: provider.status,
        health: resolveProviderHealth(provider, windows),
        windows,
        remainingPercent:
          windows.length === 0 ? null : Math.min(...windows.map((win) => win.remainingPercent)),
        activeSeatCount: seatsByInstance.get(provider.instanceId) ?? 0,
      };
    });
}

/** Live fleet totals over unsettled root threads (scoped to `projectId` when given). */
export function selectConstellationFleetPulse(
  state: ConstellationSourceState,
  filter: Pick<ConstellationFilter, "projectId"> = {},
): ConstellationFleetPulse {
  const threads = selectRootThreads(state, { projectId: filter.projectId ?? null });
  const slices = selectThreadFleetSlices(state, threads);
  const agentNodes = buildAgentNodes(state, slices);
  const worktrees = new Set<string>();
  let running = 0;
  let needsYou = 0;
  for (const { thread, agents } of slices) {
    const tone = buildThreadNode(state, thread, agents.length).tone;
    if (tone === "running") running += 1;
    if (tone === "needs_you") needsYou += 1;
    const path = normalizePath(thread.worktreePath);
    if (path !== null) worktrees.add(path);
  }
  let tokens = 0;
  for (const node of agentNodes) {
    const path = normalizePath(node.cwd);
    if (path !== null) worktrees.add(path);
    tokens += node.totalTokens ?? 0;
  }
  const seatAgents = agentNodes.map((node) => node.agent);
  return {
    activeSeatCount: seatAgents.filter((agent) => agent.isActive).length,
    activeRootThreadCount: threads.length,
    runningRootThreadCount: running,
    needsYouRootThreadCount: needsYou,
    activeWorktreeCount: worktrees.size,
    activeTokenTotal: tokens,
    providerPools: selectConstellationProviderPools(state.providers, [
      ...seatAgents.filter((agent) => agent.isActive),
      ...slices
        .filter(({ thread }) => thread.activeRunId !== null)
        .map(({ thread }) => ({ providerInstanceId: thread.providerInstanceId })),
    ]),
  };
}

/** Unarchived projects for the filter chips, by title. */
export function selectConstellationProjects(
  state: Pick<ConstellationSourceState, "shell">,
): ReadonlyArray<WireOrchestrationProjectShell> {
  return Object.values(state.shell.projectsById)
    .filter((project) => project.archivedAt == null)
    .toSorted((left, right) => left.title.localeCompare(right.title));
}
