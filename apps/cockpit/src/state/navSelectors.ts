import type {
  WireOrchestrationV2ThreadShell,
  WireProviderStatus,
} from "@hobotnica/contracts/cockpitWireTypes";
import { shallow } from "zustand/vanilla/shallow";
import type { CockpitStoreState } from "./store/types.ts";
import {
  backgroundUserActions,
  findChildAttentionOwner,
  isListedOrchestratorThread,
  isThreadSettled,
  selectFlatNavThreads,
  type FlatNavThreadsResult,
  type FlatNavThreadSummary,
  type ShellState,
  type SelectFlatNavThreadsOptions,
} from "./shellReducer.ts";

// A child contributes attention to its owner's shelf, regardless of its own settlement.
function partitionThreads(threads: ShellState["threadsById"]) {
  const active: WireOrchestrationV2ThreadShell[] = [];
  const settled: WireOrchestrationV2ThreadShell[] = [];
  for (const thread of Object.values(threads)) {
    if (
      thread.lineage.relationshipToParent === "subagent" &&
      !thread.pendingRuntimeRequest &&
      !thread.pendingOperatorActions?.length &&
      !thread.pendingOperatorActionCount &&
      !backgroundUserActions(thread).length
    )
      continue;
    const ownerId = findChildAttentionOwner(threads, thread);
    const owner = ownerId === null ? thread : threads[ownerId];
    if (!owner || !isListedOrchestratorThread(owner)) continue;
    (isThreadSettled(owner) ? settled : active).push(thread);
  }
  return { active, settled };
}

function sameItems<T>(previous: readonly T[] | undefined, next: readonly T[]) {
  return previous?.length === next.length && next.every((item, i) => previous[i] === item);
}

function shareRows(
  previous: readonly FlatNavThreadSummary[],
  rows: readonly FlatNavThreadSummary[],
) {
  if (previous.length === 0) return rows.length === 0 ? previous : rows;
  const byId = new Map(previous.map((row) => [row.thread.id, row]));
  const shared = rows.map((row) => {
    const prior = byId.get(row.thread.id);
    // Active count and PR links derive from the thread. Only child attention can change independently.
    return prior &&
      prior.project === row.project &&
      shallow(prior.thread, row.thread) &&
      prior.pendingOperatorActionCount === row.pendingOperatorActionCount &&
      prior.childNeedsApproval === row.childNeedsApproval &&
      prior.childNeedsInput === row.childNeedsInput &&
      prior.childHasPausedTask === row.childHasPausedTask
      ? prior
      : row;
  });
  return sameItems(previous, shared) ? previous : shared;
}

function indexShelf(rows: readonly WireOrchestrationV2ThreadShell[]) {
  return Object.fromEntries(rows.map((thread) => [thread.id, thread]));
}

export function createNavThreadsSelector(options: SelectFlatNavThreadsOptions = {}) {
  let previous: ShellState | undefined;
  let shelves: ReturnType<typeof partitionThreads> | undefined;
  let result: FlatNavThreadsResult | undefined;
  return ({ shell }: Pick<CockpitStoreState, "shell">): FlatNavThreadsResult => {
    const sameProjects = previous?.projectsById === shell.projectsById;
    const samePage =
      previous?.olderSettled === shell.olderSettled &&
      previous.olderSettledCursor === shell.olderSettledCursor &&
      previous.olderSettledCursorsByProjectId === shell.olderSettledCursorsByProjectId;
    if (result && sameProjects && samePage && previous?.threadsById === shell.threadsById)
      return result;

    const next = partitionThreads(shell.threadsById);
    const active =
      result && sameProjects && sameItems(shelves?.active, next.active)
        ? result.active
        : shareRows(
            result?.active ?? [],
            selectFlatNavThreads(
              { ...shell, threadsById: indexShelf(next.active), olderSettled: null },
              options,
            ).active,
          );
    const settledPage =
      result && sameProjects && samePage && sameItems(shelves?.settled, next.settled)
        ? result
        : selectFlatNavThreads({ ...shell, threadsById: indexShelf(next.settled) }, options);
    const settled =
      settledPage === result
        ? settledPage.settled
        : shareRows(result?.settled ?? [], settledPage.settled);
    const { settledTotalCount, unloadedSettledCount } = settledPage;
    const combined = { active, settled, settledTotalCount, unloadedSettledCount };
    previous = shell;
    shelves = next;
    if (!result || !shallow(result, combined)) result = combined;
    return result;
  };
}

export function buildProviderDriverByInstanceId(
  providers: ReadonlyArray<Pick<WireProviderStatus, "instanceId" | "driver">>,
): ReadonlyMap<string, string> {
  const map = new Map<string, string>();
  for (const provider of providers) {
    if (provider.driver) {
      map.set(provider.instanceId, provider.driver);
    }
  }
  return map;
}

export function createNavProviderSelector() {
  let previous: CockpitStoreState["providers"] | undefined;
  let result: ReadonlyMap<string, string> = new Map();
  return ({ providers }: Pick<CockpitStoreState, "providers">) => {
    if (providers !== previous) {
      previous = providers;
      const next = buildProviderDriverByInstanceId(providers);
      if (!shallow(result, next)) result = next;
    }
    return result;
  };
}

export type AgentTone = "approval" | "input" | "working";
const ACTIVE_TELEMETRY_PHASES = new Set([
  "starting",
  "thinking",
  "tool_running",
  "awaiting_approval",
]);

export interface TelemetryChildSummary {
  readonly activeCount: number;
  readonly needsApproval: boolean;
  readonly needsInput: boolean;
}

export function createNavTelemetrySelector() {
  let previous: CockpitStoreState["subagentTelemetryByKey"] | undefined;
  let summaries = new Map<string, TelemetryChildSummary>();
  return ({ subagentTelemetryByKey }: Pick<CockpitStoreState, "subagentTelemetryByKey">) => {
    if (previous === subagentTelemetryByKey) return summaries;
    previous = subagentTelemetryByKey;
    const dedupedByRoot = new Map<
      string,
      Map<string, { readonly updatedAtMs: number; readonly tone: AgentTone }>
    >();

    const recordForRoot = (
      rootId: string,
      canonicalKey: string,
      updatedAtMs: number,
      tone: AgentTone,
    ) => {
      let bucket = dedupedByRoot.get(rootId);
      if (bucket === undefined) {
        bucket = new Map();
        dedupedByRoot.set(rootId, bucket);
      }
      const existing = bucket.get(canonicalKey);
      if (existing === undefined || updatedAtMs >= existing.updatedAtMs) {
        bucket.set(canonicalKey, { updatedAtMs, tone });
      }
    };

    for (const entry of Object.values(subagentTelemetryByKey)) {
      if (entry.origin === "root") continue;
      if (!ACTIVE_TELEMETRY_PHASES.has(entry.phase)) continue;
      const canonicalKey = entry.childThreadId ?? entry.subagentId;
      const operatorActions = entry.pendingActions.filter((action) => action.audience !== "parent");
      const needsApproval =
        entry.pendingActions.length > 0
          ? operatorActions.some((action) => action.kind !== "question")
          : entry.phase === "awaiting_approval";
      const tone: AgentTone = needsApproval
        ? "approval"
        : operatorActions.length > 0
          ? "input"
          : "working";
      recordForRoot(entry.owningThreadId, canonicalKey, entry.updatedAtMs, tone);
      if (entry.parentThreadId && entry.parentThreadId !== entry.owningThreadId) {
        recordForRoot(entry.parentThreadId, canonicalKey, entry.updatedAtMs, tone);
      }
    }

    const result = new Map<string, TelemetryChildSummary>();
    for (const [rootId, bucket] of dedupedByRoot) {
      let needsApproval = false;
      let needsInput = false;
      for (const child of bucket.values()) {
        if (child.tone === "approval") needsApproval = true;
        if (child.tone === "input") needsInput = true;
      }

      const next = { activeCount: bucket.size, needsApproval, needsInput };
      const prior = summaries.get(rootId);
      result.set(rootId, prior && shallow(prior, next) ? prior : next);
    }
    if (!shallow(result, summaries)) summaries = result;
    return summaries;
  };
}
