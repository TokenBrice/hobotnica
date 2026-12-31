import {
  isSubagentActivityPhaseActive,
  SUBAGENT_ACTIVITY_LABEL_MAX_CHARS,
  SUBAGENT_FAILURE_CLASS_MAX_CHARS,
  SUBAGENT_FAILURE_SUMMARY_MAX_CHARS,
  SUBAGENT_LATEST_SNIPPET_MAX_CHARS,
  SUBAGENT_WORKING_SET_MAX_ENTRIES,
  type OrchestrationV2AppThread,
  type OrchestrationV2ChiefOfStaffScope,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
  type OrchestrationV2TurnItem,
  type ProjectId,
  type RunId,
  type SubagentActivityOrigin,
  type SubagentActivityPhase,
  type SubagentPendingAction,
  type SubagentTelemetryEntry,
  type SubagentTokenUsage,
  type SubagentWorkingSetEntry,
  type SubagentWorkingSetOp,
  type ThreadId,
} from "@hobotnica/contracts";
import {
  decodeDelegatedTaskLifecycle,
  isDelegatedTaskLifecyclePaused,
  isDelegatedTaskObservationPaused,
  observeDelegatedTaskLifecycle,
} from "@hobotnica/shared/delegatedTaskLifecycle";
import * as DateTime from "effect/DateTime";

import {
  extractEffortFromModelSelection,
  planProgressFromSteps,
  truncateBoundedText,
} from "./subagentDiagnostics.ts";

export const SUBAGENT_HUB_MAX_ENTRIES = 256;
export const MAX_WAVE_TRACKERS = 512;
export const MAX_THREAD_META = 1024;
export const MAX_SESSION_META = 1024;
export const MAX_PROJECT_NAMES = 512;
export const MAX_VERSION_ENTRIES = 2048;
export const PROJECT_NAME_CACHE_TTL_MS = 60_000;

const MAX_REQUEST_SUMMARY_HINTS = 1024;
const MAX_SEEN_TOOL_ITEMS_PER_ENTRY = 2048;
const MAX_ACTIVE_TOOLS_PER_ENTRY = 64;
const GENERIC_COMMAND_TITLES: ReadonlySet<string> = new Set([
  "Ran command",
  "Run command",
  "Running command",
]);

export type IngestSource = "tap" | "sink";

interface WaveTracker {
  batchIndex: number;
  inDelegationBurst: boolean;
  readonly subagentWaves: Map<string, string>;
}

export interface CachedThreadMetadata {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly title: string;
  readonly providerInstanceId: string;
  readonly model: string;
  readonly effort: string | null;
  readonly worktreePath: string | null;
  readonly cwd: string | null;
  readonly projectName: string | null;
  readonly isSubagent: boolean;
  readonly parentThreadId: ThreadId | null;
  readonly origin: SubagentActivityOrigin;
  readonly chiefOfStaffScope?: OrchestrationV2ChiefOfStaffScope;
  readonly updatedAtMs: number;
}

export interface ProjectInfoSnapshot {
  readonly title: string;
  readonly workspaceRoot: string;
}

export interface CachedProjectInfo extends ProjectInfoSnapshot {
  readonly fetchedAtMs: number;
}

interface RequestVersion {
  readonly isTerminal: boolean;
  readonly eventTimeMs: number;
}

interface TurnItemVersion {
  readonly isTerminal: boolean;
  readonly updatedAtMs: number;
}

interface SubagentVersion {
  readonly statusRank: number;
  readonly updatedAtMs: number;
  readonly hasChildThreadId: boolean;
}

interface ProviderThreadVersion {
  readonly updatedAtMs: number;
  readonly hasNativeSessionId: boolean;
}

interface RunVersion {
  readonly status: OrchestrationV2Run["status"];
  readonly statusRank: number;
  readonly eventTimeMs: number;
  readonly wasActive: boolean;
}

interface ThreadRunOwner {
  readonly runId: RunId;
  readonly ordinal: number;
  readonly status: OrchestrationV2Run["status"];
  readonly requestedAtMs: number;
}

export interface SubagentTelemetryState {
  readonly maxEntries: number;
  readonly entries: Map<string, SubagentTelemetryEntry>;
  readonly byOwnerAndSubagent: Map<string, string>;
  readonly byNode: Map<string, string>;
  readonly byProviderThread: Map<string, string>;
  readonly byThreadId: Map<string, string>;
  readonly threadMeta: Map<string, CachedThreadMetadata>;
  readonly checkedNonChildThreads: Map<string, true>;
  readonly requestSummaryHints: Map<string, string>;
  readonly projectInfo: Map<string, CachedProjectInfo>;
  readonly sessionMeta: Map<string, { readonly cwd: string | null; readonly model: string | null }>;
  readonly waveTrackers: Map<string, WaveTracker>;
  readonly waveTeams: Map<string, { readonly threadId: ThreadId; readonly name: string }>;
  readonly requestVersions: Map<string, RequestVersion>;
  readonly turnItemVersions: Map<string, TurnItemVersion>;
  readonly subagentVersions: Map<string, SubagentVersion>;
  readonly providerThreadVersions: Map<string, ProviderThreadVersion>;
  readonly runVersions: Map<string, RunVersion>;
  readonly threadRunOwners: Map<ThreadId, ThreadRunOwner>;
  readonly deletedThreadIds: Map<ThreadId, number>;
  readonly seenToolItemIdsByKey: Map<string, Set<string>>;
  readonly activeToolsByKey: Map<
    string,
    Map<string, { readonly toolName: string; readonly label: string | null }>
  >;
  awaitingAdmissionThreads: Set<ThreadId>;
  admissionGeneration: number;
  admissionRefreshPending: boolean;
}

export function createTelemetryState(maxEntries: number): SubagentTelemetryState {
  return {
    maxEntries,
    entries: new Map(),
    byOwnerAndSubagent: new Map(),
    byNode: new Map(),
    byProviderThread: new Map(),
    byThreadId: new Map(),
    threadMeta: new Map(),
    checkedNonChildThreads: new Map(),
    requestSummaryHints: new Map(),
    projectInfo: new Map(),
    sessionMeta: new Map(),
    waveTrackers: new Map(),
    waveTeams: new Map(),
    requestVersions: new Map(),
    turnItemVersions: new Map(),
    subagentVersions: new Map(),
    providerThreadVersions: new Map(),
    runVersions: new Map(),
    threadRunOwners: new Map(),
    deletedThreadIds: new Map(),
    seenToolItemIdsByKey: new Map(),
    activeToolsByKey: new Map(),
    awaitingAdmissionThreads: new Set(),
    admissionGeneration: 0,
    admissionRefreshPending: false,
  };
}

/** Owner-qualified public entry key for provider_native subagents without a child thread. */
export function nativeSubagentEntryKey(owningThreadId: ThreadId, subagentId: string): string {
  return `${owningThreadId}:${subagentId}`;
}

export function ownerSubagentKey(owningThreadId: string, subagentId: string): string {
  return `${owningThreadId}\u0000${subagentId}`;
}

function threadNodeKey(threadId: string, nodeId: string): string {
  return `${threadId}\u0000${nodeId}`;
}

function waveTrackerKey(owningThreadId: string, runId: string): string {
  return `${owningThreadId}\u0000${runId}`;
}

export function setBoundedLru<K, V>(map: Map<K, V>, key: K, value: V, maxSize: number): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > maxSize) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

export function lastTurnActivity(entry: SubagentTelemetryEntry, occurredAtMs: number): number {
  return Math.max(entry.lastTurnActivityAtMs ?? occurredAtMs, occurredAtMs);
}

export function withoutSupersedes(entry: SubagentTelemetryEntry): SubagentTelemetryEntry {
  if (entry.supersedes === undefined) return entry;
  const { supersedes: _supersedes, ...rest } = entry;
  return rest;
}

/** Sets the role, or drops the key when the thread holds none. */
export function withChiefOfStaffScope<
  T extends { readonly chiefOfStaffScope?: OrchestrationV2ChiefOfStaffScope },
>(value: T, scope: OrchestrationV2ChiefOfStaffScope | undefined) {
  const { chiefOfStaffScope: _previous, ...rest } = value;
  return { ...rest, ...(scope === undefined ? {} : { chiefOfStaffScope: scope }) };
}

export function threadMetadataFrom(
  thread: OrchestrationV2AppThread,
  previous: CachedThreadMetadata | undefined,
  projectInfo: ProjectInfoSnapshot | null,
): CachedThreadMetadata {
  const isSubagent = thread.lineage.relationshipToParent === "subagent";
  const projectChanged = previous !== undefined && previous.projectId !== thread.projectId;
  const fallbackCwd = projectChanged ? null : (previous?.cwd ?? null);
  const fallbackProjectName = projectChanged ? null : (previous?.projectName ?? null);
  return {
    threadId: thread.id,
    projectId: thread.projectId,
    title: thread.title,
    providerInstanceId: thread.providerInstanceId,
    model: thread.modelSelection.model,
    effort: extractEffortFromModelSelection(thread.modelSelection),
    worktreePath: thread.worktreePath,
    cwd: thread.worktreePath ?? projectInfo?.workspaceRoot ?? fallbackCwd,
    projectName: projectInfo?.title ?? fallbackProjectName,
    isSubagent,
    parentThreadId: isSubagent ? thread.lineage.parentThreadId : null,
    origin: isSubagent
      ? thread.creationSource === "provider"
        ? "provider_native"
        : "app_owned"
      : "root",
    ...(thread.chiefOfStaffScope === undefined
      ? {}
      : { chiefOfStaffScope: thread.chiefOfStaffScope }),
    updatedAtMs: DateTime.toEpochMillis(thread.updatedAt),
  };
}

export const truncateText = truncateBoundedText;

export function extractSnippet(text: string | null | undefined): string | null {
  if (text == null) return null;
  const lines = text
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0) return null;
  return truncateText(lines.at(-1), SUBAGENT_LATEST_SNIPPET_MAX_CHARS);
}

function basenameOf(filePath: string): string {
  const normalized = filePath.replaceAll("\\", "/").replace(/\/+$/u, "");
  const index = normalized.lastIndexOf("/");
  return index === -1 ? normalized : normalized.slice(index + 1);
}

function isSettledNativeIdle(
  status: OrchestrationV2Subagent["status"],
  origin: OrchestrationV2Subagent["origin"] | undefined,
): boolean {
  return status === "idle" && origin === "provider_native";
}

function subagentStatusRank(
  status: OrchestrationV2Subagent["status"],
  origin?: OrchestrationV2Subagent["origin"],
): number {
  if (isSettledNativeIdle(status, origin)) return 2;
  switch (status) {
    case "idle":
    case "pending":
      return 0;
    case "running":
    case "waiting":
      return 1;
    case "completed":
    case "failed":
    case "cancelled":
    case "rolled_back":
    case "interrupted":
      return 2;
  }
}

export function runStatusRank(status: OrchestrationV2Run["status"]): number {
  switch (status) {
    case "queued":
    case "preparing":
    case "starting":
      return 0;
    case "running":
    case "waiting":
      return 1;
    case "completed":
    case "failed":
    case "interrupted":
    case "cancelled":
    case "rolled_back":
      return 2;
  }
}

function mapSubagentStatusToPhase(
  status: OrchestrationV2Subagent["status"],
  current: SubagentActivityPhase,
  hasPendingActions: boolean,
  origin?: OrchestrationV2Subagent["origin"],
): SubagentActivityPhase {
  if (isSettledNativeIdle(status, origin)) return "completed";
  if (hasPendingActions && (status === "pending" || status === "running" || status === "waiting")) {
    return "awaiting_approval";
  }
  switch (status) {
    case "idle":
    case "pending":
      return "starting";
    case "running":
    case "waiting":
      return current === "tool_running" ? "tool_running" : "thinking";
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "cancelled":
    case "rolled_back":
    case "interrupted":
      return "interrupted";
  }
}

export function mapRunStatusToPhase(
  status: OrchestrationV2Run["status"],
  current: SubagentActivityPhase,
  hasPendingActions: boolean,
): SubagentActivityPhase {
  if (
    hasPendingActions &&
    (status === "preparing" ||
      status === "starting" ||
      status === "running" ||
      status === "waiting")
  ) {
    return "awaiting_approval";
  }
  switch (status) {
    case "preparing":
    case "queued":
    case "starting":
      return "starting";
    case "running":
    case "waiting":
      return current === "tool_running" ? "tool_running" : "thinking";
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "interrupted":
    case "cancelled":
    case "rolled_back":
      return "interrupted";
  }
}

export function mapProviderTurnStatusToPhase(
  status: OrchestrationV2ProviderTurn["status"],
  current: SubagentActivityPhase,
  hasPendingActions: boolean,
): SubagentActivityPhase {
  if (hasPendingActions && (status === "pending" || status === "running")) {
    return "awaiting_approval";
  }
  switch (status) {
    case "pending":
      return "starting";
    case "running":
      return current === "tool_running" ? "tool_running" : "thinking";
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "interrupted":
    case "cancelled":
      return "interrupted";
  }
}

export function matchesFilter(
  entry: SubagentTelemetryEntry,
  parentThreadId: ThreadId | undefined,
): boolean {
  if (parentThreadId === undefined) return true;
  return (
    entry.parentThreadId === parentThreadId ||
    (entry.owningThreadId === parentThreadId && entry.origin !== "root")
  );
}

function addWorkingSetItems(
  current: ReadonlyArray<SubagentWorkingSetEntry>,
  additions: ReadonlyArray<{ readonly path: string; readonly op: SubagentWorkingSetOp }>,
  at: number,
): ReadonlyArray<SubagentWorkingSetEntry> {
  if (additions.length === 0) return current;
  const next = [...current];
  for (const addition of additions) {
    const cleaned = addition.path.trim();
    if (cleaned.length === 0) continue;
    const pathValue = cleaned.length > 240 ? cleaned.slice(0, 240) : cleaned;
    const existingIndex = next.findIndex(
      (item) => item.path === pathValue && item.op === addition.op,
    );
    if (existingIndex !== -1) {
      next.splice(existingIndex, 1);
    }
    next.push({ path: pathValue, op: addition.op, at, source: "push" });
  }
  if (next.length <= SUBAGENT_WORKING_SET_MAX_ENTRIES) return next;
  const protectedPaths = new Map<string, SubagentWorkingSetEntry>();
  for (const entry of next.toReversed()) {
    if (entry.op === "exec" || entry.op === "search" || protectedPaths.has(entry.path)) continue;
    protectedPaths.set(entry.path, entry);
    if (protectedPaths.size === 8) break;
  }
  const protectedEntries = new Set(protectedPaths.values());
  let remaining = SUBAGENT_WORKING_SET_MAX_ENTRIES - protectedEntries.size;
  return next
    .toReversed()
    .filter((entry) => protectedEntries.has(entry) || remaining-- > 0)
    .reverse();
}

function classifyDynamicToolOp(toolName: string | null): SubagentWorkingSetOp {
  const lowered = (toolName ?? "").toLowerCase();
  if (/write|create/.test(lowered)) return "write";
  if (/edit|patch|replace|multi_replace/.test(lowered)) return "edit";
  if (/grep|search|find|glob|ls|list/.test(lowered)) return "search";
  if (/bash|exec|shell|command|run|terminal/.test(lowered)) return "exec";
  return "read";
}

function extractPathsFromDynamicToolInput(
  toolName: string | null,
  input: unknown,
): ReadonlyArray<{ readonly path: string; readonly op: SubagentWorkingSetOp }> {
  if (typeof input !== "object" || input === null) return [];
  const record = input as Record<string, unknown>;
  const op = classifyDynamicToolOp(toolName);
  const candidates: Array<{ readonly path: string; readonly op: SubagentWorkingSetOp }> = [];
  for (const field of [
    "path",
    "file_path",
    "filePath",
    "Path",
    "AbsolutePath",
    "TargetFile",
    "DirectoryPath",
    "SearchPath",
    "cwd",
  ]) {
    const value = record[field];
    if (typeof value === "string" && value.trim().length > 0) {
      candidates.push({ path: value, op });
    }
  }
  if (candidates.length === 0 && op === "exec") {
    const cmd = record.command ?? record.cmd ?? record.CommandLine;
    if (typeof cmd === "string" && cmd.trim().length > 0) {
      candidates.push({ path: cmd.split(/\r?\n/u, 1)[0] ?? cmd, op: "exec" });
    }
  }
  if (candidates.length === 0 && op === "search") {
    const query = record.pattern ?? record.query ?? record.Query;
    if (typeof query === "string" && query.trim().length > 0) {
      candidates.push({ path: query, op: "search" });
    }
  }
  return candidates;
}

function pendingActionsSignature(actions: ReadonlyArray<SubagentPendingAction>): string {
  return actions
    .map(
      (action) =>
        `${action.kind}:${action.audience}:${action.targetThreadId}:${action.requestId ?? ""}:${action.turnItemId ?? ""}:${action.summary}`,
    )
    .join("|");
}

function isTurnItemActive(status: OrchestrationV2TurnItem["status"]): boolean {
  return status === "pending" || status === "running" || status === "waiting";
}

function isEntryAwaitingAdmission(
  state: SubagentTelemetryState,
  entry: SubagentTelemetryEntry,
): boolean {
  return (
    entry.origin === "app_owned" &&
    entry.childThreadId !== null &&
    !isDelegatedTaskObservationPaused(entry) &&
    isSubagentActivityPhaseActive(entry.phase) &&
    entry.pendingActions.length === 0 &&
    entry.activeToolName === null &&
    (entry.phase === "starting" || entry.phase === "thinking") &&
    state.awaitingAdmissionThreads.has(entry.childThreadId)
  );
}

export function applyAdmissionState(
  state: SubagentTelemetryState,
  entry: SubagentTelemetryEntry,
): SubagentTelemetryEntry {
  if (isEntryAwaitingAdmission(state, entry)) {
    if (entry.awaitingAdmission === true && entry.phase === "starting") return entry;
    return { ...entry, phase: "starting", awaitingAdmission: true };
  }
  if (entry.awaitingAdmission !== true) return entry;
  const { awaitingAdmission: _removed, ...rest } = entry;
  return rest;
}

export function hasStartingAppOwnedEntry(state: SubagentTelemetryState): boolean {
  for (const entry of state.entries.values()) {
    if (entry.origin === "app_owned" && entry.phase === "starting") return true;
  }
  return false;
}

function recordToolInvocation(
  state: SubagentTelemetryState,
  entryKey: string,
  itemId: string,
  currentCount: number,
): number {
  let seen = state.seenToolItemIdsByKey.get(entryKey);
  if (seen === undefined) {
    seen = new Set<string>();
    state.seenToolItemIdsByKey.set(entryKey, seen);
  }
  if (seen.has(itemId)) return currentCount;
  if (seen.size >= MAX_SEEN_TOOL_ITEMS_PER_ENTRY) {
    const oldest = seen.values().next().value;
    if (oldest !== undefined) seen.delete(oldest);
  }
  seen.add(itemId);
  return currentCount + 1;
}

function latestActiveTool(
  state: SubagentTelemetryState,
  entryKey: string,
): { readonly toolName: string; readonly label: string | null } | undefined {
  const activeTools = state.activeToolsByKey.get(entryKey);
  if (activeTools === undefined || activeTools.size === 0) return undefined;
  let latest: { readonly toolName: string; readonly label: string | null } | undefined;
  for (const value of activeTools.values()) latest = value;
  return latest;
}

function trackToolActivity(
  state: SubagentTelemetryState,
  entryKey: string,
  itemId: string,
  active: boolean,
  toolName: string,
  label: string | null,
): { readonly activeToolName: string | null; readonly activeLabel: string | null } {
  let activeTools = state.activeToolsByKey.get(entryKey);
  if (active) {
    if (activeTools === undefined) {
      activeTools = new Map();
      state.activeToolsByKey.set(entryKey, activeTools);
    }
    setBoundedLru(activeTools, itemId, { toolName, label }, MAX_ACTIVE_TOOLS_PER_ENTRY);
    return { activeToolName: toolName, activeLabel: label };
  }
  if (activeTools !== undefined) {
    activeTools.delete(itemId);
    if (activeTools.size === 0) {
      state.activeToolsByKey.delete(entryKey);
    } else {
      const latest = latestActiveTool(state, entryKey);
      if (latest !== undefined) {
        return { activeToolName: latest.toolName, activeLabel: latest.label };
      }
    }
  }
  return { activeToolName: null, activeLabel: null };
}

function assignWaveId(
  state: SubagentTelemetryState,
  owningThreadId: ThreadId,
  parentRunId: RunId | null,
  subagentId: string,
): string | null {
  if (parentRunId === null) return null;
  const trackerId = waveTrackerKey(owningThreadId, parentRunId);
  let tracker = state.waveTrackers.get(trackerId);
  if (tracker === undefined) {
    tracker = { batchIndex: 0, inDelegationBurst: false, subagentWaves: new Map() };
    setBoundedLru(state.waveTrackers, trackerId, tracker, MAX_WAVE_TRACKERS);
  }
  const existing = tracker.subagentWaves.get(subagentId);
  if (existing !== undefined) return existing;
  if (!tracker.inDelegationBurst) {
    tracker.batchIndex += 1;
    tracker.inDelegationBurst = true;
  }
  const waveId = `${parentRunId}:wave-${tracker.batchIndex}`;
  tracker.subagentWaves.set(subagentId, waveId);
  return waveId;
}

export function markParentAssistantText(
  state: SubagentTelemetryState,
  owningThreadId: ThreadId,
  runId: RunId | null,
): void {
  if (runId === null) return;
  const tracker = state.waveTrackers.get(waveTrackerKey(owningThreadId, runId));
  if (tracker !== undefined && tracker.inDelegationBurst) {
    tracker.inDelegationBurst = false;
  }
}

export function purgeIndexesForKey(state: SubagentTelemetryState, key: string): void {
  for (const [k, v] of state.byOwnerAndSubagent) {
    if (v === key) state.byOwnerAndSubagent.delete(k);
  }
  for (const [k, v] of state.byNode) if (v === key) state.byNode.delete(k);
  for (const [k, v] of state.byProviderThread) if (v === key) state.byProviderThread.delete(k);
  for (const [k, v] of state.byThreadId) if (v === key) state.byThreadId.delete(k);
  state.seenToolItemIdsByKey.delete(key);
  state.activeToolsByKey.delete(key);
}

function evictIfNeeded(state: SubagentTelemetryState, protectedKey?: string): Array<string> {
  if (state.entries.size <= state.maxEntries) return [];
  const evictable = [...state.entries.values()]
    .filter(
      (entry) =>
        entry.key !== protectedKey &&
        !isDelegatedTaskObservationPaused(entry) &&
        (entry.lifecycle
          ? entry.lifecycle.phase === "settled"
          : !isSubagentActivityPhaseActive(entry.phase)) &&
        entry.pendingActions.length === 0,
    )
    .toSorted(
      (left, right) =>
        (left.completedAtMs ?? left.updatedAtMs) - (right.completedAtMs ?? right.updatedAtMs) ||
        left.key.localeCompare(right.key),
    );
  const evicted: Array<string> = [];
  let excess = state.entries.size - state.maxEntries;
  for (const candidate of evictable) {
    if (excess <= 0) break;
    state.entries.delete(candidate.key);
    purgeIndexesForKey(state, candidate.key);
    evicted.push(candidate.key);
    excess -= 1;
  }
  return evicted;
}

function makeDefaultEntry(input: {
  readonly key: string;
  readonly subagentId: string;
  readonly owningThreadId: ThreadId;
  readonly parentThreadId: ThreadId | null;
  readonly childThreadId: ThreadId | null;
  readonly origin: SubagentActivityOrigin;
  readonly nowMs: number;
  readonly meta?: CachedThreadMetadata | undefined;
}): SubagentTelemetryEntry {
  return {
    key: input.key,
    subagentId: input.subagentId,
    owningThreadId: input.owningThreadId,
    parentThreadId: input.parentThreadId,
    childThreadId: input.childThreadId,
    origin: input.origin,
    ...(input.meta?.chiefOfStaffScope === undefined
      ? {}
      : { chiefOfStaffScope: input.meta.chiefOfStaffScope }),
    waveId: null,
    role: null,
    title: input.meta?.title ?? null,
    providerDriver: null,
    providerInstanceId: input.meta?.providerInstanceId ?? null,
    model: input.meta?.model ?? null,
    effort: input.meta?.effort ?? null,
    nativeSessionId: null,
    cwd: input.meta?.cwd ?? null,
    projectName: input.meta?.projectName ?? null,
    phase: "starting",
    activeToolName: null,
    currentActivityLabel: null,
    latestSnippet: null,
    workingSet: [],
    toolCallCount: 0,
    planProgress: null,
    tokenUsage: null,
    pendingActions: [],
    failureSummary: null,
    failureClass: null,
    startedAtMs: input.nowMs,
    updatedAtMs: input.nowMs,
    completedAtMs: null,
  };
}

export function lookupExistingEntry(
  state: SubagentTelemetryState,
  input: {
    readonly threadId: ThreadId;
    readonly nodeId?: string | null | undefined;
    readonly providerThreadId?: string | null | undefined;
  },
): SubagentTelemetryEntry | undefined {
  if (input.nodeId != null) {
    const nodeKey = state.byNode.get(threadNodeKey(input.threadId, input.nodeId));
    if (nodeKey !== undefined) {
      const found = state.entries.get(nodeKey);
      if (found !== undefined) return found;
    }
  }
  if (input.providerThreadId != null) {
    const ptKey = state.byProviderThread.get(input.providerThreadId);
    if (ptKey !== undefined) {
      const found = state.entries.get(ptKey);
      if (found !== undefined) return found;
    }
  }
  const existingThreadKey = state.byThreadId.get(input.threadId);
  if (existingThreadKey !== undefined) {
    const found = state.entries.get(existingThreadKey);
    if (found !== undefined) return found;
  }
  return undefined;
}

export function createDefaultThreadEntry(
  state: SubagentTelemetryState,
  threadId: ThreadId,
  nowMs: number,
  hydratedMeta: CachedThreadMetadata | undefined,
): SubagentTelemetryEntry {
  const rootEntry = makeDefaultEntry({
    key: threadId,
    subagentId: threadId,
    owningThreadId:
      hydratedMeta?.isSubagent === true ? (hydratedMeta.parentThreadId ?? threadId) : threadId,
    parentThreadId: hydratedMeta?.isSubagent === true ? hydratedMeta.parentThreadId : null,
    childThreadId: hydratedMeta?.isSubagent === true ? threadId : null,
    origin: hydratedMeta?.origin ?? "root",
    nowMs,
    meta: hydratedMeta,
  });
  state.entries.set(rootEntry.key, rootEntry);
  state.byThreadId.set(threadId, rootEntry.key);
  return rootEntry;
}

export function commitTelemetryEntry(
  state: SubagentTelemetryState,
  previous: SubagentTelemetryEntry | undefined,
  rawNext: SubagentTelemetryEntry,
  extraRemoved: ReadonlyArray<string> = [],
): {
  readonly next: SubagentTelemetryEntry;
  readonly removed: ReadonlyArray<string>;
  readonly urgentBridge: boolean;
} {
  const next = applyAdmissionState(state, rawNext);
  state.entries.set(next.key, next);
  const evicted = evictIfNeeded(state, next.key);
  const removed = extraRemoved.length === 0 ? evicted : [...extraRemoved, ...evicted];

  const isNew = previous === undefined;
  const nativeIdChanged =
    next.nativeSessionId !== null && previous?.nativeSessionId !== next.nativeSessionId;
  const pendingChanged =
    pendingActionsSignature(previous?.pendingActions ?? []) !==
    pendingActionsSignature(next.pendingActions);
  const enteredTerminal =
    previous?.phase !== next.phase &&
    (next.phase === "completed" || next.phase === "failed" || next.phase === "interrupted");
  const nextPaused = isDelegatedTaskObservationPaused(next);
  const enteredStart = previous?.phase !== "starting" && next.phase === "starting" && !nextPaused;
  const resumed = isDelegatedTaskObservationPaused(previous) && !nextPaused;
  const chiefOfStaffChanged = previous?.chiefOfStaffScope !== next.chiefOfStaffScope;
  const cwdChanged = previous?.cwd !== next.cwd;
  const urgentBridge =
    isNew ||
    nativeIdChanged ||
    pendingChanged ||
    enteredTerminal ||
    enteredStart ||
    resumed ||
    chiefOfStaffChanged ||
    cwdChanged ||
    extraRemoved.length > 0;

  return { next, removed, urgentBridge };
}

export interface PreparedSubagentUpdate {
  readonly subagent: OrchestrationV2Subagent;
  readonly nowMs: number;
  readonly eventUpdatedAtMs: number;
  readonly ownerKey: string;
  readonly targetKey: string;
  readonly existingAtTarget: SubagentTelemetryEntry | undefined;
  readonly priorEntry: SubagentTelemetryEntry | undefined;
  readonly migratedFrom: string | null;
  readonly removedKeys: ReadonlyArray<string>;
  readonly childMeta: CachedThreadMetadata | undefined;
  readonly parentMeta: CachedThreadMetadata | undefined;
  readonly parentEntry: SubagentTelemetryEntry | undefined;
  readonly base: SubagentTelemetryEntry;
  readonly waveId: string | null;
  readonly mergedPendingActions: ReadonlyArray<SubagentPendingAction>;
  readonly projectName: string | null;
  readonly projectIdToResolve: ProjectId | undefined;
}

export function prepareSubagentUpdate(
  state: SubagentTelemetryState,
  subagent: OrchestrationV2Subagent,
  nowMs: number,
  source: IngestSource,
): PreparedSubagentUpdate | null {
  if (subagent.childThreadId !== null) {
    state.checkedNonChildThreads.delete(subagent.childThreadId);
  }
  const ownerKey = ownerSubagentKey(subagent.threadId, subagent.id);
  const eventUpdatedAtMs = DateTime.toEpochMillis(subagent.updatedAt);
  const targetKey =
    subagent.childThreadId ?? nativeSubagentEntryKey(subagent.threadId, subagent.id);
  const existingAtTarget = state.entries.get(targetKey);
  const priorKey = state.byOwnerAndSubagent.get(ownerKey);
  if (
    existingAtTarget?.lifecycle &&
    existingAtTarget.subagentId !== subagent.id &&
    (priorKey === targetKey ||
      (subagent.startedAt !== null &&
        DateTime.toEpochMillis(subagent.startedAt) < existingAtTarget.startedAtMs))
  ) {
    // An acknowledgement for an earlier task cannot retake the shared child entry.
    return null;
  }
  const nextRank = subagentStatusRank(subagent.status, subagent.origin);
  const prevVersion = state.subagentVersions.get(ownerKey);
  if (prevVersion !== undefined) {
    if (eventUpdatedAtMs < prevVersion.updatedAtMs) return null;
    if (eventUpdatedAtMs === prevVersion.updatedAtMs && nextRank < prevVersion.statusRank) {
      return null;
    }
    if (
      prevVersion.hasChildThreadId &&
      subagent.childThreadId === null &&
      eventUpdatedAtMs <= prevVersion.updatedAtMs
    ) {
      return null;
    }
    if (source === "sink" && prevVersion.statusRank >= 2 && nextRank < 2) {
      return null;
    }
  }
  setBoundedLru(
    state.subagentVersions,
    ownerKey,
    {
      statusRank: Math.max(
        nextRank,
        prevVersion?.updatedAtMs === eventUpdatedAtMs ? prevVersion.statusRank : nextRank,
      ),
      updatedAtMs: Math.max(eventUpdatedAtMs, prevVersion?.updatedAtMs ?? eventUpdatedAtMs),
      hasChildThreadId: subagent.childThreadId !== null || (prevVersion?.hasChildThreadId ?? false),
    },
    MAX_VERSION_ENTRIES,
  );

  let migratedFrom: string | null = null;
  let priorEntry: SubagentTelemetryEntry | undefined;
  let priorSeenToolIds: Set<string> | undefined;
  let priorActiveTools:
    | Map<string, { readonly toolName: string; readonly label: string | null }>
    | undefined;
  const removedKeys: Array<string> = [];

  if (priorKey !== undefined && priorKey !== targetKey) {
    priorEntry = state.entries.get(priorKey);
    priorSeenToolIds = state.seenToolItemIdsByKey.get(priorKey);
    priorActiveTools = state.activeToolsByKey.get(priorKey);
    state.entries.delete(priorKey);
    purgeIndexesForKey(state, priorKey);
    migratedFrom = priorKey;
    removedKeys.push(priorKey);
  }

  if (priorSeenToolIds !== undefined) {
    const targetSeen = state.seenToolItemIdsByKey.get(targetKey);
    if (targetSeen === undefined) {
      state.seenToolItemIdsByKey.set(targetKey, priorSeenToolIds);
    } else {
      for (const id of priorSeenToolIds) {
        if (targetSeen.size < MAX_SEEN_TOOL_ITEMS_PER_ENTRY) {
          targetSeen.add(id);
        }
      }
    }
  }
  if (priorActiveTools !== undefined) {
    const targetActive = state.activeToolsByKey.get(targetKey);
    if (targetActive === undefined) {
      state.activeToolsByKey.set(targetKey, priorActiveTools);
    } else {
      for (const [id, info] of priorActiveTools) {
        setBoundedLru(targetActive, id, info, MAX_ACTIVE_TOOLS_PER_ENTRY);
      }
    }
  }
  const childMeta =
    subagent.childThreadId !== null ? state.threadMeta.get(subagent.childThreadId) : undefined;
  const parentMeta = state.threadMeta.get(subagent.threadId);
  const base = withoutSupersedes(
    existingAtTarget ??
      priorEntry ??
      makeDefaultEntry({
        key: targetKey,
        subagentId: subagent.id,
        owningThreadId: subagent.threadId,
        parentThreadId: subagent.threadId,
        childThreadId: subagent.childThreadId,
        origin: subagent.origin,
        nowMs,
        meta: childMeta,
      }),
  );
  // Opened before the caller yields on a project lookup, so parent text arriving then closes this burst.
  const waveId =
    subagent.waveId ??
    base.waveId ??
    assignWaveId(state, subagent.threadId, subagent.runId, subagent.id);

  const mergedPendingActions =
    priorEntry !== undefined && existingAtTarget !== undefined
      ? existingAtTarget.pendingActions.length > 0
        ? existingAtTarget.pendingActions
        : priorEntry.pendingActions
      : base.pendingActions;
  const parentEntry = state.entries.get(subagent.threadId);
  const isNativeSubagent = subagent.childThreadId === null && base.childThreadId === null;
  const projectName = isNativeSubagent
    ? (parentMeta?.projectName ?? parentEntry?.projectName ?? base.projectName ?? null)
    : (childMeta?.projectName ??
      base.projectName ??
      parentMeta?.projectName ??
      parentEntry?.projectName ??
      null);
  const existingCwd = isNativeSubagent
    ? (parentMeta?.cwd ?? parentEntry?.cwd ?? base.cwd ?? null)
    : (childMeta?.cwd ?? base.cwd ?? parentMeta?.cwd ?? parentEntry?.cwd ?? null);
  const projectIdToResolve =
    projectName === null || existingCwd === null
      ? (childMeta?.projectId ?? parentMeta?.projectId)
      : undefined;

  return {
    subagent,
    nowMs,
    eventUpdatedAtMs,
    ownerKey,
    targetKey,
    existingAtTarget,
    priorEntry,
    migratedFrom,
    removedKeys,
    childMeta,
    parentMeta,
    parentEntry,
    base,
    waveId,
    mergedPendingActions,
    projectName,
    projectIdToResolve,
  };
}

export function finishSubagentUpdate(
  state: SubagentTelemetryState,
  prepared: PreparedSubagentUpdate,
  projectName: string | null,
  seed?: {
    readonly toolCallCount: number;
    readonly tokenUsage: SubagentTokenUsage | null;
  },
  projectWorkspaceRoot: string | null = null,
): {
  readonly previous: SubagentTelemetryEntry | undefined;
  readonly next: SubagentTelemetryEntry;
  readonly removedKeys: ReadonlyArray<string>;
} {
  const {
    subagent,
    nowMs,
    eventUpdatedAtMs,
    ownerKey,
    targetKey,
    existingAtTarget,
    priorEntry,
    migratedFrom,
    removedKeys,
    childMeta,
    parentMeta,
    parentEntry,
    base,
    waveId,
    mergedPendingActions,
  } = prepared;

  const phase = mapSubagentStatusToPhase(
    subagent.status,
    base.phase,
    mergedPendingActions.length > 0,
    subagent.origin,
  );
  const isTerminal = !isSubagentActivityPhaseActive(phase);
  const startedAtMs =
    subagent.startedAt !== null ? DateTime.toEpochMillis(subagent.startedAt) : base.startedAtMs;
  const updatedAtMs = Math.max(nowMs, eventUpdatedAtMs);
  const model =
    subagent.executedModel ?? subagent.model ?? subagent.modelSelection?.model ?? base.model;
  const effort =
    extractEffortFromModelSelection(subagent.modelSelection) ??
    childMeta?.effort ??
    base.effort ??
    priorEntry?.effort ??
    null;
  const toolCallCount = Math.max(
    existingAtTarget?.toolCallCount ?? 0,
    priorEntry?.toolCallCount ?? 0,
    state.seenToolItemIdsByKey.get(targetKey)?.size ?? 0,
    seed?.toolCallCount ?? 0,
  );
  const clearedFailure =
    subagent.status === "completed" || isSettledNativeIdle(subagent.status, subagent.origin);
  const failureSummary = clearedFailure
    ? null
    : subagent.status === "failed"
      ? (base.failureSummary ??
        priorEntry?.failureSummary ??
        truncateText(subagent.result ?? subagent.progress, SUBAGENT_FAILURE_SUMMARY_MAX_CHARS))
      : (base.failureSummary ?? priorEntry?.failureSummary ?? null);
  const failureClass = clearedFailure
    ? null
    : (base.failureClass ?? priorEntry?.failureClass ?? null);
  const label =
    truncateText(subagent.progress, SUBAGENT_ACTIVITY_LABEL_MAX_CHARS) ??
    truncateText(subagent.title, SUBAGENT_ACTIVITY_LABEL_MAX_CHARS) ??
    base.currentActivityLabel;
  const snippet =
    extractSnippet(subagent.result) ?? extractSnippet(subagent.progress) ?? base.latestSnippet;
  const rosterName =
    subagent.rosterName ??
    (waveId === null ? undefined : state.waveTeams.get(waveId)?.name) ??
    base.rosterName;
  const seatIndex = subagent.seatIndex ?? base.seatIndex;
  const lifecycle = decodeDelegatedTaskLifecycle(subagent);
  const observation =
    subagent.origin === "app_owned"
      ? observeDelegatedTaskLifecycle(lifecycle, eventUpdatedAtMs)
      : undefined;
  const completedAtMs =
    subagent.completedAt !== null
      ? DateTime.toEpochMillis(subagent.completedAt)
      : observation === undefined && isTerminal
        ? (base.completedAtMs ?? nowMs)
        : null;
  const raw = lifecycle._tag === "Unrecognized" ? lifecycle.raw : undefined;
  const isPaused = isDelegatedTaskLifecyclePaused(lifecycle) || raw?.workState === "paused";
  const pause =
    lifecycle._tag === "Paused"
      ? lifecycle.pause
      : lifecycle._tag === "Cancelling"
        ? lifecycle.lastPause
        : raw?.pause;
  const cancellationReason =
    lifecycle._tag === "StoppingForTimeout"
      ? "execution_timeout"
      : lifecycle._tag === "Settled"
        ? lifecycle.cancellationReason
        : raw?.cancellationReason;
  const {
    lifecycle: _priorLifecycle,
    pause: _priorPause,
    workState: _priorWorkState,
    cancellationReason: _priorCancellationReason,
    executionTimeoutMs: _priorExecutionTimeoutMs,
    ...entryWithoutPause
  } = base;
  if (isTerminal || isPaused) {
    state.activeToolsByKey.delete(targetKey);
  }
  const next: SubagentTelemetryEntry = {
    ...entryWithoutPause,
    ...(observation === undefined ? {} : { lifecycle: observation }),
    ...(isPaused && pause != null ? { workState: "paused" as const, pause } : {}),
    ...(cancellationReason == null ? {} : { cancellationReason }),
    ...(subagent.executionTimeoutMs === undefined
      ? {}
      : { executionTimeoutMs: subagent.executionTimeoutMs }),
    key: targetKey,
    subagentId: subagent.id,
    owningThreadId: subagent.threadId,
    parentThreadId: subagent.threadId,
    childThreadId: subagent.childThreadId ?? base.childThreadId,
    origin: subagent.origin,
    waveId,
    ...(rosterName === undefined ? {} : { rosterName }),
    ...(seatIndex === undefined ? {} : { seatIndex }),
    title: subagent.title ?? base.title,
    role: base.role ?? subagent.title ?? null,
    providerDriver: subagent.driver,
    providerInstanceId: subagent.providerInstanceId,
    model,
    effort,
    cwd:
      (subagent.childThreadId ?? base.childThreadId) === null
        ? (parentMeta?.cwd ?? parentEntry?.cwd ?? projectWorkspaceRoot ?? base.cwd ?? null)
        : (childMeta?.cwd ??
          base.cwd ??
          parentMeta?.cwd ??
          parentEntry?.cwd ??
          projectWorkspaceRoot ??
          null),
    projectName,
    phase: isPaused ? "interrupted" : phase,
    activeToolName: isTerminal || isPaused ? null : base.activeToolName,
    currentActivityLabel: label,
    latestSnippet: snippet,
    toolCallCount,
    planProgress: base.planProgress ?? priorEntry?.planProgress ?? null,
    tokenUsage: base.tokenUsage ?? priorEntry?.tokenUsage ?? seed?.tokenUsage ?? null,
    pendingActions: mergedPendingActions,
    failureSummary,
    failureClass,
    startedAtMs,
    updatedAtMs,
    ...(isPaused || subagent.status === "pending"
      ? {}
      : {
          lastTurnActivityAtMs: lastTurnActivity(
            base,
            Math.max(eventUpdatedAtMs, seed === undefined ? 0 : nowMs),
          ),
        }),
    completedAtMs,
    ...(migratedFrom !== null ? { supersedes: migratedFrom } : {}),
  };

  state.byOwnerAndSubagent.set(ownerKey, targetKey);
  state.byNode.set(threadNodeKey(subagent.threadId, subagent.id), targetKey);
  if (subagent.providerThreadId !== null) {
    state.byProviderThread.set(subagent.providerThreadId, targetKey);
  }
  if (subagent.childThreadId !== null) {
    state.byThreadId.set(subagent.childThreadId, targetKey);
  }

  return { previous: existingAtTarget ?? priorEntry, next, removedKeys };
}

export type TurnItemUpdateDecision =
  | { readonly kind: "ignore" }
  | {
      readonly kind: "commit";
      readonly previous: SubagentTelemetryEntry;
      readonly next: SubagentTelemetryEntry;
    }
  | { readonly kind: "resolve"; readonly itemUpdatedAtMs: number };

export function beginTurnItemUpdate(
  state: SubagentTelemetryState,
  item: OrchestrationV2TurnItem,
  nowMs: number,
  source: IngestSource,
): TurnItemUpdateDecision {
  const itemUpdatedAtMs = DateTime.toEpochMillis(item.updatedAt);
  const isTerminal =
    item.type === "secret_request"
      ? !(item.status === "waiting" && item.secretStatus === "pending")
      : !isTurnItemActive(item.status);
  const prevVersion = state.turnItemVersions.get(item.id);
  if (prevVersion !== undefined) {
    if (prevVersion.isTerminal && !isTerminal) return { kind: "ignore" };
    if (itemUpdatedAtMs < prevVersion.updatedAtMs) return { kind: "ignore" };
    if (
      source === "sink" &&
      prevVersion.isTerminal === isTerminal &&
      itemUpdatedAtMs <= prevVersion.updatedAtMs
    ) {
      return { kind: "ignore" };
    }
  }
  setBoundedLru(
    state.turnItemVersions,
    item.id,
    {
      isTerminal: isTerminal || (prevVersion?.isTerminal ?? false),
      updatedAtMs: Math.max(itemUpdatedAtMs, prevVersion?.updatedAtMs ?? itemUpdatedAtMs),
    },
    MAX_VERSION_ENTRIES,
  );

  if (item.type === "approval_request") {
    if (!isTurnItemActive(item.status) || state.requestVersions.get(item.requestId)?.isTerminal) {
      state.requestSummaryHints.delete(item.requestId);
    } else {
      const hint = truncateText(
        item.prompt ?? item.reason ?? item.title ?? `Approval required (${item.requestKind})`,
        SUBAGENT_ACTIVITY_LABEL_MAX_CHARS,
      );
      if (hint !== null) {
        setBoundedLru(state.requestSummaryHints, item.requestId, hint, MAX_REQUEST_SUMMARY_HINTS);
      }
    }
  } else if (item.type === "user_input_request") {
    if (!isTurnItemActive(item.status) || state.requestVersions.get(item.requestId)?.isTerminal) {
      state.requestSummaryHints.delete(item.requestId);
    } else {
      const firstQuestion = item.questions[0];
      const hint = truncateText(
        firstQuestion?.header ?? firstQuestion?.question ?? item.title ?? "Input requested",
        SUBAGENT_ACTIVITY_LABEL_MAX_CHARS,
      );
      if (hint !== null) {
        setBoundedLru(state.requestSummaryHints, item.requestId, hint, MAX_REQUEST_SUMMARY_HINTS);
      }
    }
  }

  if (item.type === "subagent") {
    const ownerKey = ownerSubagentKey(item.threadId, item.subagentId);
    const mappedKey = state.byOwnerAndSubagent.get(ownerKey);
    if (mappedKey !== undefined) {
      const existing = state.entries.get(mappedKey);
      if (existing?.subagentId === item.subagentId) {
        const next: SubagentTelemetryEntry = {
          ...withoutSupersedes(existing),
          currentActivityLabel:
            truncateText(item.progress, SUBAGENT_ACTIVITY_LABEL_MAX_CHARS) ??
            existing.currentActivityLabel,
          latestSnippet:
            extractSnippet(item.result) ?? extractSnippet(item.progress) ?? existing.latestSnippet,
          updatedAtMs: Math.max(nowMs, itemUpdatedAtMs),
          lastTurnActivityAtMs: lastTurnActivity(existing, itemUpdatedAtMs),
        };
        return { kind: "commit", previous: existing, next };
      }
    }
    return { kind: "ignore" };
  }

  return { kind: "resolve", itemUpdatedAtMs };
}

export function reduceTurnItemOnEntry(
  state: SubagentTelemetryState,
  entry: SubagentTelemetryEntry,
  item: OrchestrationV2TurnItem,
  itemUpdatedAtMs: number,
  nowMs: number,
): SubagentTelemetryEntry {
  const active = isTurnItemActive(item.status);
  let phase = entry.phase;
  let activeToolName = entry.activeToolName;
  let currentActivityLabel = entry.currentActivityLabel;
  let latestSnippet = entry.latestSnippet;
  let workingSet = entry.workingSet;
  let toolCallCount = entry.toolCallCount ?? 0;
  let planProgress = entry.planProgress;
  let pendingActions = entry.pendingActions;
  let failureSummary = entry.failureSummary ?? null;
  let failureClass = entry.failureClass ?? null;
  const completedAtMs = entry.completedAtMs;

  const applyTrackedTool = (toolName: string, nextLabel: string | null) => {
    if (active) {
      const tracked = trackToolActivity(state, entry.key, item.id, true, toolName, nextLabel);
      activeToolName = tracked.activeToolName;
      if (pendingActions.length === 0) phase = "tool_running";
      currentActivityLabel = nextLabel ?? currentActivityLabel;
      return;
    }
    const tracked = trackToolActivity(state, entry.key, item.id, false, toolName, null);
    if (tracked.activeToolName !== null) {
      activeToolName = tracked.activeToolName;
      if (pendingActions.length === 0) phase = "tool_running";
      currentActivityLabel = tracked.activeLabel ?? currentActivityLabel;
    } else if (activeToolName === toolName) {
      activeToolName = null;
      if (phase === "tool_running") phase = "thinking";
    }
  };

  switch (item.type) {
    case "assistant_message": {
      const snippet = extractSnippet(item.text);
      if (snippet !== null) {
        latestSnippet = snippet;
        if (entry.origin === "root" || entry.childThreadId === item.threadId) {
          markParentAssistantText(state, item.threadId, item.runId);
        }
      }
      if (phase === "starting" && entry.pendingActions.length === 0) {
        phase = "thinking";
      }
      break;
    }
    case "reasoning": {
      if (active && entry.pendingActions.length === 0) {
        phase = "thinking";
        currentActivityLabel =
          truncateText(item.title ?? "Reasoning", SUBAGENT_ACTIVITY_LABEL_MAX_CHARS) ??
          currentActivityLabel;
      } else if (!active && pendingActions.length === 0 && activeToolName !== null) {
        phase = "tool_running";
        currentActivityLabel = latestActiveTool(state, entry.key)?.label ?? currentActivityLabel;
      }
      break;
    }
    case "file_change": {
      toolCallCount = recordToolInvocation(state, entry.key, item.id, toolCallCount);
      const paths: Array<{ readonly path: string; readonly op: SubagentWorkingSetOp }> = [];
      const primaryOp: SubagentWorkingSetOp = item.changes?.some((c) =>
        /create|add|write/i.test(c.operation),
      )
        ? "write"
        : "edit";
      paths.push({ path: item.fileName, op: primaryOp });
      for (const change of item.changes ?? []) {
        const changeOp: SubagentWorkingSetOp = /create|add|write/i.test(change.operation)
          ? "write"
          : "edit";
        paths.push({ path: change.path, op: changeOp });
      }
      workingSet = addWorkingSetItems(workingSet, paths, nowMs);
      applyTrackedTool(
        "file_change",
        truncateText(
          `${primaryOp === "write" ? "Write" : "Edit"} ${basenameOf(item.fileName)}`,
          SUBAGENT_ACTIVITY_LABEL_MAX_CHARS,
        ),
      );
      break;
    }
    case "command_execution": {
      toolCallCount = recordToolInvocation(state, entry.key, item.id, toolCallCount);
      const firstLine = item.input.split(/\r?\n/u, 1)[0]?.trim() ?? "";
      if (firstLine.length > 0) {
        workingSet = addWorkingSetItems(workingSet, [{ path: firstLine, op: "exec" }], nowMs);
      }
      const rawTitle = item.title?.trim() ?? "";
      const specificTitle =
        rawTitle.length > 0 && !GENERIC_COMMAND_TITLES.has(rawTitle) ? rawTitle : null;
      applyTrackedTool(
        "command_execution",
        truncateText(
          specificTitle ?? (firstLine.length > 0 ? `Run ${firstLine}` : "Running command"),
          SUBAGENT_ACTIVITY_LABEL_MAX_CHARS,
        ),
      );
      break;
    }
    case "file_search": {
      toolCallCount = recordToolInvocation(state, entry.key, item.id, toolCallCount);
      const additions: Array<{ readonly path: string; readonly op: SubagentWorkingSetOp }> = [];
      if (item.pattern) additions.push({ path: item.pattern, op: "search" });
      for (const result of (item.results ?? []).slice(0, 4)) {
        additions.push({ path: result.fileName, op: "read" });
      }
      workingSet = addWorkingSetItems(workingSet, additions, nowMs);
      applyTrackedTool(
        "file_search",
        truncateText(
          item.title ?? (item.pattern ? `Search ${item.pattern}` : "Search files"),
          SUBAGENT_ACTIVITY_LABEL_MAX_CHARS,
        ),
      );
      break;
    }
    case "web_search": {
      toolCallCount = recordToolInvocation(state, entry.key, item.id, toolCallCount);
      const firstPattern = item.patterns?.[0];
      if (firstPattern) {
        workingSet = addWorkingSetItems(workingSet, [{ path: firstPattern, op: "search" }], nowMs);
      }
      applyTrackedTool(
        "web_search",
        truncateText(
          item.title ?? (firstPattern ? `Web search ${firstPattern}` : "Web search"),
          SUBAGENT_ACTIVITY_LABEL_MAX_CHARS,
        ),
      );
      break;
    }
    case "dynamic_tool": {
      toolCallCount = recordToolInvocation(state, entry.key, item.id, toolCallCount);
      const toolName = item.toolName ?? "tool";
      const additions = [
        ...extractPathsFromDynamicToolInput(toolName, item.input),
        ...(item.viewedImagePath ? [{ path: item.viewedImagePath, op: "read" as const }] : []),
      ];
      workingSet = addWorkingSetItems(workingSet, additions, nowMs);
      applyTrackedTool(
        toolName,
        truncateText(item.title ?? toolName, SUBAGENT_ACTIVITY_LABEL_MAX_CHARS),
      );
      break;
    }
    case "todo_list": {
      planProgress = planProgressFromSteps(item.steps);
      break;
    }
    case "secret_request": {
      // Strict redaction: carry only the operator-facing label, never values, refs, or inputs.
      const isOpen = item.status === "waiting" && item.secretStatus === "pending";
      const filtered = pendingActions.filter((action) => action.turnItemId !== item.id);
      if (isOpen) {
        const secretAction: SubagentPendingAction = {
          kind: "secret",
          targetThreadId: item.threadId,
          turnItemId: item.id,
          audience: "operator",
          summary: truncateText(item.label, SUBAGENT_ACTIVITY_LABEL_MAX_CHARS) ?? "Secret required",
          awaitingSinceMs:
            item.startedAt !== null ? DateTime.toEpochMillis(item.startedAt) : itemUpdatedAtMs,
        };
        pendingActions = [...filtered, secretAction];
        phase = "awaiting_approval";
      } else {
        pendingActions = filtered;
        if (pendingActions.length === 0 && phase === "awaiting_approval") {
          phase = activeToolName !== null ? "tool_running" : "thinking";
        }
      }
      break;
    }
    case "error": {
      // Non-fatal error turn items surface the message without prematurely marking the entry terminal failed;
      // terminal run/turn/subagent failures own transitioning phase to "failed".
      currentActivityLabel =
        truncateText(item.failure.message, SUBAGENT_ACTIVITY_LABEL_MAX_CHARS) ??
        currentActivityLabel;
      failureSummary =
        truncateText(item.failure.message, SUBAGENT_FAILURE_SUMMARY_MAX_CHARS) ?? failureSummary;
      failureClass =
        truncateText(item.failure.class, SUBAGENT_FAILURE_CLASS_MAX_CHARS) ?? failureClass;
      break;
    }
    default:
      break;
  }

  return {
    ...withoutSupersedes(entry),
    phase,
    activeToolName,
    currentActivityLabel,
    latestSnippet,
    workingSet,
    toolCallCount,
    planProgress,
    pendingActions,
    failureSummary,
    failureClass,
    updatedAtMs: Math.max(nowMs, itemUpdatedAtMs),
    lastTurnActivityAtMs: lastTurnActivity(entry, itemUpdatedAtMs),
    completedAtMs,
  };
}
