import {
  isSubagentActivityPhaseActive,
  SUBAGENT_ACTIVITY_LABEL_MAX_CHARS,
  SUBAGENT_FAILURE_CLASS_MAX_CHARS,
  SUBAGENT_FAILURE_SUMMARY_MAX_CHARS,
  SUBAGENT_LATEST_SNIPPET_MAX_CHARS,
  SUBAGENT_WORKING_SET_MAX_ENTRIES,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2PlanArtifact,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2Run,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2Subagent,
  type OrchestrationV2SubagentTelemetryFrame,
  type OrchestrationV2SubscribeSubagentTelemetryInput,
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
  OrchestrationV2SubagentTelemetryError,
} from "@hobotnica/contracts";
import type * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import {
  decodeDelegatedTaskLifecycle,
  isDelegatedTaskLifecyclePaused,
  isDelegatedTaskObservationPaused,
  observeDelegatedTaskLifecycle,
} from "@hobotnica/shared/delegatedTaskLifecycle";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import { withoutParentSpan } from "../serverActivation.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import type { HydratedDelegatedTask } from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import type { ProviderEventIngestInput } from "./ProviderEventIngestor.ts";
import {
  extractEffortFromModelSelection,
  planProgressFromSteps,
  tokenUsageFromProviderTurn,
  truncateBoundedText,
} from "./subagentDiagnostics.ts";

const SUBAGENT_HUB_MAX_ENTRIES = 256;
const SUBAGENT_HUB_COCKPIT_THROTTLE_MS = 250;
const SUBAGENT_HUB_BRIDGE_THROTTLE_MS = 125;
const MAX_WAVE_TRACKERS = 512;
const MAX_THREAD_META = 1024;
const MAX_SESSION_META = 1024;
const MAX_REQUEST_SUMMARY_HINTS = 1024;
const MAX_PROJECT_NAMES = 512;
const MAX_VERSION_ENTRIES = 2048;
const MAX_SEEN_TOOL_ITEMS_PER_ENTRY = 2048;
const MAX_ACTIVE_TOOLS_PER_ENTRY = 64;
const COMMAND_OUTPUT_ACTIVITY_MIN_INTERVAL_MS = 10_000;
const PROJECT_NAME_CACHE_TTL_MS = 60_000;
const GENERIC_COMMAND_TITLES: ReadonlySet<string> = new Set([
  "Ran command",
  "Run command",
  "Running command",
]);
const RESUBSCRIBE_MAX_DELAY_MS = 30_000;
/** Failures closer together than the window wait this long even after applying an event. */
const RESUBSCRIBE_MIN_DELAY_MS = 500;
const RESUBSCRIBE_RAPID_WINDOW_MS = 5_000;
/** Failures in a row at one sequence before the stream skips to the latest event. */
const RESUBSCRIBE_STALLED_LIMIT = 3;

export interface SubagentActivityHubOptions {
  readonly maxEntries?: number;
  readonly cockpitThrottleMs?: number;
  readonly bridgeThrottleMs?: number;
}

export interface SubagentActivityHubShape {
  readonly ingestProviderEvent: (input: ProviderEventIngestInput) => Effect.Effect<void>;
  readonly ingestDomainEvent: (event: OrchestrationV2DomainEvent) => Effect.Effect<void>;
  readonly getSnapshot: (
    options?: OrchestrationV2SubscribeSubagentTelemetryInput,
  ) => Effect.Effect<ReadonlyArray<SubagentTelemetryEntry>>;
  readonly getOverlayForThread: (
    threadId: ThreadId,
  ) => Effect.Effect<ReadonlyMap<string, SubagentTelemetryEntry>>;
  readonly subscribe: (
    input?: OrchestrationV2SubscribeSubagentTelemetryInput,
  ) => Stream.Stream<OrchestrationV2SubagentTelemetryFrame, OrchestrationV2SubagentTelemetryError>;
  readonly subscribeBridge: () => Stream.Stream<
    OrchestrationV2SubagentTelemetryFrame,
    OrchestrationV2SubagentTelemetryError
  >;
}

export class SubagentActivityHub extends Context.Service<
  SubagentActivityHub,
  SubagentActivityHubShape
>()("hobotnica/orchestration-v2/SubagentActivityHub") {}

type IngestSource = "tap" | "sink";

interface WaveTracker {
  batchIndex: number;
  inDelegationBurst: boolean;
  readonly subagentWaves: Map<string, string>;
}

interface CachedThreadMetadata {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly title: string;
  readonly providerInstanceId: string;
  readonly model: string;
  readonly effort: string | null;
  readonly cwd: string | null;
  readonly projectName: string | null;
  readonly isSubagent: boolean;
  readonly parentThreadId: ThreadId | null;
  readonly origin: SubagentActivityOrigin;
  readonly updatedAtMs: number;
}

interface CachedProjectName {
  readonly title: string;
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

interface Subscriber {
  readonly parentThreadId: ThreadId | undefined;
  readonly bridge: boolean;
  readonly dirtyKeys: Set<string>;
  readonly removedKeys: Set<string>;
  readonly pendingSupersedes: Map<string, string>;
  readonly wake: Queue.Queue<void>;
  readonly urgentWake: Queue.Queue<void>;
  urgent: boolean;
}

/** Owner-qualified public entry key for provider_native subagents without a child thread. */
export function nativeSubagentEntryKey(owningThreadId: ThreadId, subagentId: string): string {
  return `${owningThreadId}:${subagentId}`;
}

function ownerSubagentKey(owningThreadId: string, subagentId: string): string {
  return `${owningThreadId}\u0000${subagentId}`;
}

function threadNodeKey(threadId: string, nodeId: string): string {
  return `${threadId}\u0000${nodeId}`;
}

function waveTrackerKey(owningThreadId: string, runId: string): string {
  return `${owningThreadId}\u0000${runId}`;
}

function readOptionalSinkField<T extends object, K extends keyof T>(
  target: T,
  key: K,
): T[K] | undefined {
  // Layer.mock proxies return a dying Effect on `get` for omitted optional fields; own-property check skips the trap.
  return Object.hasOwn(target, key) ? target[key] : undefined;
}

function setBoundedLru<K, V>(map: Map<K, V>, key: K, value: V, maxSize: number): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > maxSize) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

const ignoreFailure = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.asVoid,
    Effect.catchCause((cause) => (Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.void)),
  );

function lastTurnActivity(entry: SubagentTelemetryEntry, occurredAtMs: number) {
  return Math.max(entry.lastTurnActivityAtMs ?? occurredAtMs, occurredAtMs);
}

function withoutSupersedes(entry: SubagentTelemetryEntry): SubagentTelemetryEntry {
  if (entry.supersedes === undefined) return entry;
  const { supersedes: _supersedes, ...rest } = entry;
  return rest;
}

const truncateText = truncateBoundedText;

function extractSnippet(text: string | null | undefined): string | null {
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

function runStatusRank(status: OrchestrationV2Run["status"]): number {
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

function mapRunStatusToPhase(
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

function mapProviderTurnStatusToPhase(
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

function matchesFilter(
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

export const make = Effect.fn("SubagentActivityHub.make")(function* (
  options: SubagentActivityHubOptions = {},
) {
  const maxEntries = options.maxEntries ?? SUBAGENT_HUB_MAX_ENTRIES;
  const cockpitThrottleMs = options.cockpitThrottleMs ?? SUBAGENT_HUB_COCKPIT_THROTTLE_MS;
  const bridgeThrottleMs = options.bridgeThrottleMs ?? SUBAGENT_HUB_BRIDGE_THROTTLE_MS;

  const eventSink = yield* Effect.serviceOption(EventSink.EventSinkV2);
  const projectStore = yield* Effect.serviceOption(ProjectStore.ProjectStoreV2);
  const effectOutbox = yield* Effect.serviceOption(EffectOutbox.EffectOutboxV2);

  const entries = new Map<string, SubagentTelemetryEntry>();
  const byOwnerAndSubagent = new Map<string, string>();
  const byNode = new Map<string, string>();
  const byProviderThread = new Map<string, string>();
  const byThreadId = new Map<string, string>();
  const threadMeta = new Map<string, CachedThreadMetadata>();
  const checkedNonChildThreads = new Map<string, true>();
  const requestSummaryHints = new Map<string, string>();
  const projectNames = new Map<string, CachedProjectName>();
  const sessionMeta = new Map<
    string,
    { readonly cwd: string | null; readonly model: string | null }
  >();
  const waveTrackers = new Map<string, WaveTracker>();
  const waveTeams = new Map<string, { readonly threadId: ThreadId; readonly name: string }>();
  const requestVersions = new Map<string, RequestVersion>();
  const turnItemVersions = new Map<string, TurnItemVersion>();
  const subagentVersions = new Map<string, SubagentVersion>();
  const providerThreadVersions = new Map<string, ProviderThreadVersion>();
  const runVersions = new Map<string, RunVersion>();
  const threadRunOwners = new Map<ThreadId, ThreadRunOwner>();
  const deletedThreadIds = new Map<ThreadId, number>();
  const seenToolItemIdsByKey = new Map<string, Set<string>>();
  const activeToolsByKey = new Map<
    string,
    Map<string, { readonly toolName: string; readonly label: string | null }>
  >();
  const subscribers = new Set<Subscriber>();
  let awaitingAdmissionThreads = new Set<ThreadId>();
  let admissionGeneration = 0;
  let admissionRefreshPending = false;
  const admissionWake = yield* Queue.sliding<void>(1);

  const isEntryAwaitingAdmission = (entry: SubagentTelemetryEntry): boolean =>
    entry.origin === "app_owned" &&
    entry.childThreadId !== null &&
    !isDelegatedTaskObservationPaused(entry) &&
    isSubagentActivityPhaseActive(entry.phase) &&
    entry.pendingActions.length === 0 &&
    entry.activeToolName === null &&
    (entry.phase === "starting" || entry.phase === "thinking") &&
    awaitingAdmissionThreads.has(entry.childThreadId);

  const applyAdmissionState = (entry: SubagentTelemetryEntry): SubagentTelemetryEntry => {
    if (isEntryAwaitingAdmission(entry)) {
      if (entry.awaitingAdmission === true && entry.phase === "starting") return entry;
      return { ...entry, phase: "starting", awaitingAdmission: true };
    }
    if (entry.awaitingAdmission !== true) return entry;
    const { awaitingAdmission: _removed, ...rest } = entry;
    return rest;
  };

  const hasStartingAppOwnedEntry = () => {
    for (const entry of entries.values()) {
      if (entry.origin === "app_owned" && entry.phase === "starting") return true;
    }
    return false;
  };

  const pokeAdmissionRefresh = (force: boolean) => {
    if (Option.isNone(effectOutbox)) return Effect.void;
    if (force) admissionRefreshPending = true;
    admissionGeneration += 1;
    return Queue.offer(admissionWake, undefined).pipe(Effect.asVoid);
  };

  const recordToolInvocation = (entryKey: string, itemId: string, currentCount: number): number => {
    let seen = seenToolItemIdsByKey.get(entryKey);
    if (seen === undefined) {
      seen = new Set<string>();
      seenToolItemIdsByKey.set(entryKey, seen);
    }
    if (seen.has(itemId)) return currentCount;
    if (seen.size >= MAX_SEEN_TOOL_ITEMS_PER_ENTRY) {
      const oldest = seen.values().next().value;
      if (oldest !== undefined) seen.delete(oldest);
    }
    seen.add(itemId);
    return currentCount + 1;
  };

  const latestActiveTool = (
    entryKey: string,
  ): { readonly toolName: string; readonly label: string | null } | undefined => {
    const activeTools = activeToolsByKey.get(entryKey);
    if (activeTools === undefined || activeTools.size === 0) return undefined;
    let latest: { readonly toolName: string; readonly label: string | null } | undefined;
    for (const value of activeTools.values()) latest = value;
    return latest;
  };

  const trackToolActivity = (
    entryKey: string,
    itemId: string,
    active: boolean,
    toolName: string,
    label: string | null,
  ): { readonly activeToolName: string | null; readonly activeLabel: string | null } => {
    let activeTools = activeToolsByKey.get(entryKey);
    if (active) {
      if (activeTools === undefined) {
        activeTools = new Map();
        activeToolsByKey.set(entryKey, activeTools);
      }
      setBoundedLru(activeTools, itemId, { toolName, label }, MAX_ACTIVE_TOOLS_PER_ENTRY);
      return { activeToolName: toolName, activeLabel: label };
    }
    if (activeTools !== undefined) {
      activeTools.delete(itemId);
      if (activeTools.size === 0) {
        activeToolsByKey.delete(entryKey);
      } else {
        const latest = latestActiveTool(entryKey);
        if (latest !== undefined) {
          return { activeToolName: latest.toolName, activeLabel: latest.label };
        }
      }
    }
    return { activeToolName: null, activeLabel: null };
  };

  const resolveProjectName = Effect.fnUntraced(function* (
    projectId: ProjectId,
    nowMs: number,
  ): Effect.fn.Return<string | null> {
    const cached = projectNames.get(projectId);
    if (cached !== undefined && nowMs - cached.fetchedAtMs < PROJECT_NAME_CACHE_TTL_MS) {
      return cached.title;
    }
    if (Option.isNone(projectStore)) {
      return cached?.title ?? null;
    }
    const fetched = yield* projectStore.value
      .getShell(projectId)
      .pipe(Effect.orElseSucceed(() => Option.none()));
    if (Option.isSome(fetched)) {
      setBoundedLru(
        projectNames,
        projectId,
        { title: fetched.value.title, fetchedAtMs: nowMs },
        MAX_PROJECT_NAMES,
      );
      return fetched.value.title;
    }
    return cached?.title ?? null;
  });

  const refreshProjectNames = Effect.gen(function* () {
    if (Option.isNone(projectStore)) return;
    const nowMs = yield* Clock.currentTimeMillis;
    const shells = yield* projectStore.value.listShells().pipe(Effect.orElseSucceed(() => []));
    for (const shell of shells) {
      setBoundedLru(
        projectNames,
        shell.id,
        { title: shell.title, fetchedAtMs: nowMs },
        MAX_PROJECT_NAMES,
      );
    }
  });
  yield* refreshProjectNames;

  const assignWaveId = (
    owningThreadId: ThreadId,
    parentRunId: RunId | null,
    subagentId: string,
  ): string | null => {
    if (parentRunId === null) return null;
    const trackerId = waveTrackerKey(owningThreadId, parentRunId);
    let tracker = waveTrackers.get(trackerId);
    if (tracker === undefined) {
      tracker = { batchIndex: 0, inDelegationBurst: false, subagentWaves: new Map() };
      setBoundedLru(waveTrackers, trackerId, tracker, MAX_WAVE_TRACKERS);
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
  };

  const markParentAssistantText = (owningThreadId: ThreadId, runId: RunId | null) => {
    if (runId === null) return;
    const tracker = waveTrackers.get(waveTrackerKey(owningThreadId, runId));
    if (tracker !== undefined && tracker.inDelegationBurst) {
      tracker.inDelegationBurst = false;
    }
  };

  const purgeIndexesForKey = (key: string) => {
    for (const [k, v] of byOwnerAndSubagent) if (v === key) byOwnerAndSubagent.delete(k);
    for (const [k, v] of byNode) if (v === key) byNode.delete(k);
    for (const [k, v] of byProviderThread) if (v === key) byProviderThread.delete(k);
    for (const [k, v] of byThreadId) if (v === key) byThreadId.delete(k);
    seenToolItemIdsByKey.delete(key);
    activeToolsByKey.delete(key);
  };

  const notifySubscribers = (
    upserted: ReadonlyArray<SubagentTelemetryEntry>,
    removed: ReadonlyArray<string>,
    urgentBridge: boolean,
  ) =>
    Effect.forEach(
      subscribers,
      (subscriber) => {
        let changed = false;
        for (const entry of upserted) {
          if (matchesFilter(entry, subscriber.parentThreadId)) {
            subscriber.removedKeys.delete(entry.key);
            subscriber.dirtyKeys.add(entry.key);
            if (typeof entry.supersedes === "string" && entry.supersedes.length > 0) {
              subscriber.pendingSupersedes.set(entry.key, entry.supersedes);
            }
            changed = true;
          }
        }
        for (const key of removed) {
          subscriber.dirtyKeys.delete(key);
          subscriber.pendingSupersedes.delete(key);
          subscriber.removedKeys.add(key);
          changed = true;
        }
        if (!changed) return Effect.void;
        if (subscriber.bridge && urgentBridge) {
          subscriber.urgent = true;
          return Queue.offer(subscriber.wake, undefined).pipe(
            Effect.andThen(Queue.offer(subscriber.urgentWake, undefined)),
            Effect.asVoid,
          );
        }
        return Queue.offer(subscriber.wake, undefined).pipe(Effect.asVoid);
      },
      { discard: true },
    );

  const evictIfNeeded = (protectedKey?: string): Array<string> => {
    if (entries.size <= maxEntries) return [];
    const evictable = [...entries.values()]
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
    let excess = entries.size - maxEntries;
    for (const candidate of evictable) {
      if (excess <= 0) break;
      entries.delete(candidate.key);
      purgeIndexesForKey(candidate.key);
      evicted.push(candidate.key);
      excess -= 1;
    }
    return evicted;
  };

  const makeDefaultEntry = (input: {
    readonly key: string;
    readonly subagentId: string;
    readonly owningThreadId: ThreadId;
    readonly parentThreadId: ThreadId | null;
    readonly childThreadId: ThreadId | null;
    readonly origin: SubagentActivityOrigin;
    readonly nowMs: number;
    readonly meta?: CachedThreadMetadata | undefined;
  }): SubagentTelemetryEntry => ({
    key: input.key,
    subagentId: input.subagentId,
    owningThreadId: input.owningThreadId,
    parentThreadId: input.parentThreadId,
    childThreadId: input.childThreadId,
    origin: input.origin,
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
  });

  const resolveOrCreateEntry = Effect.fnUntraced(function* (input: {
    readonly threadId: ThreadId;
    readonly nodeId?: string | null | undefined;
    readonly providerThreadId?: string | null | undefined;
    readonly nowMs: number;
  }): Effect.fn.Return<{ readonly entry: SubagentTelemetryEntry; readonly created: boolean }> {
    if (input.nodeId != null) {
      const nodeKey = byNode.get(threadNodeKey(input.threadId, input.nodeId));
      if (nodeKey !== undefined) {
        const found = entries.get(nodeKey);
        if (found !== undefined) return { entry: found, created: false };
      }
    }
    if (input.providerThreadId != null) {
      const ptKey = byProviderThread.get(input.providerThreadId);
      if (ptKey !== undefined) {
        const found = entries.get(ptKey);
        if (found !== undefined) return { entry: found, created: false };
      }
    }
    const existingThreadKey = byThreadId.get(input.threadId);
    if (existingThreadKey !== undefined) {
      const found = entries.get(existingThreadKey);
      if (found !== undefined) return { entry: found, created: false };
    }
    const cachedBeforeLookup = threadMeta.get(input.threadId);
    const findByChild = Option.isSome(eventSink)
      ? readOptionalSinkField(eventSink.value, "findDelegatedTaskByChildThread")
      : undefined;
    if (
      cachedBeforeLookup?.isSubagent !== false &&
      !checkedNonChildThreads.has(input.threadId) &&
      findByChild !== undefined
    ) {
      const hydrated = yield* findByChild(input.threadId).pipe(Effect.orElseSucceed(() => null));
      const concurrentKey = byThreadId.get(input.threadId);
      if (concurrentKey !== undefined) {
        const found = entries.get(concurrentKey);
        if (found !== undefined) return { entry: found, created: false };
      }
      if (hydrated !== null) {
        yield* hydrateDelegatedTask(hydrated);
        const hydratedKey = byThreadId.get(input.threadId);
        if (hydratedKey !== undefined) {
          const found = entries.get(hydratedKey);
          if (found !== undefined) return { entry: found, created: false };
        }
      } else {
        setBoundedLru(checkedNonChildThreads, input.threadId, true, MAX_THREAD_META);
      }
    }
    const cachedMeta = threadMeta.get(input.threadId);
    const hydratedMeta =
      cachedMeta !== undefined && cachedMeta.projectName === null
        ? {
            ...cachedMeta,
            projectName: yield* resolveProjectName(cachedMeta.projectId, input.nowMs),
          }
        : cachedMeta;
    if (hydratedMeta !== undefined && hydratedMeta !== cachedMeta) {
      setBoundedLru(threadMeta, input.threadId, hydratedMeta, MAX_THREAD_META);
    }
    const rootEntry = makeDefaultEntry({
      key: input.threadId,
      subagentId: input.threadId,
      owningThreadId:
        hydratedMeta?.isSubagent === true
          ? (hydratedMeta.parentThreadId ?? input.threadId)
          : input.threadId,
      parentThreadId: hydratedMeta?.isSubagent === true ? hydratedMeta.parentThreadId : null,
      childThreadId: hydratedMeta?.isSubagent === true ? input.threadId : null,
      origin: hydratedMeta?.origin ?? "root",
      nowMs: input.nowMs,
      meta: hydratedMeta,
    });
    entries.set(rootEntry.key, rootEntry);
    byThreadId.set(input.threadId, rootEntry.key);
    return { entry: rootEntry, created: true };
  });

  const commitEntry = Effect.fnUntraced(function* (
    previous: SubagentTelemetryEntry | undefined,
    rawNext: SubagentTelemetryEntry,
    extraRemoved: ReadonlyArray<string> = [],
  ) {
    const next = applyAdmissionState(rawNext);
    entries.set(next.key, next);
    const evicted = evictIfNeeded(next.key);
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
    const urgentBridge =
      isNew ||
      nativeIdChanged ||
      pendingChanged ||
      enteredTerminal ||
      enteredStart ||
      resumed ||
      extraRemoved.length > 0;

    yield* notifySubscribers([next], removed, urgentBridge);
  });

  const handleSubagentUpdated = Effect.fnUntraced(function* (
    subagent: OrchestrationV2Subagent,
    nowMs: number,
    source: IngestSource,
    seed?: {
      readonly toolCallCount: number;
      readonly tokenUsage: SubagentTokenUsage | null;
    },
  ) {
    if (subagent.childThreadId !== null) {
      checkedNonChildThreads.delete(subagent.childThreadId);
    }
    const ownerKey = ownerSubagentKey(subagent.threadId, subagent.id);
    const eventUpdatedAtMs = DateTime.toEpochMillis(subagent.updatedAt);
    const targetKey =
      subagent.childThreadId ?? nativeSubagentEntryKey(subagent.threadId, subagent.id);
    const existingAtTarget = entries.get(targetKey);
    const priorKey = byOwnerAndSubagent.get(ownerKey);
    if (
      existingAtTarget?.lifecycle &&
      existingAtTarget.subagentId !== subagent.id &&
      (priorKey === targetKey ||
        (subagent.startedAt !== null &&
          DateTime.toEpochMillis(subagent.startedAt) < existingAtTarget.startedAtMs))
    ) {
      // An acknowledgement for an earlier task cannot retake the shared child entry.
      return;
    }
    const nextRank = subagentStatusRank(subagent.status, subagent.origin);
    const prevVersion = subagentVersions.get(ownerKey);
    if (prevVersion !== undefined) {
      if (eventUpdatedAtMs < prevVersion.updatedAtMs) return;
      if (eventUpdatedAtMs === prevVersion.updatedAtMs && nextRank < prevVersion.statusRank) {
        return;
      }
      if (
        prevVersion.hasChildThreadId &&
        subagent.childThreadId === null &&
        eventUpdatedAtMs <= prevVersion.updatedAtMs
      ) {
        return;
      }
      if (source === "sink" && prevVersion.statusRank >= 2 && nextRank < 2) {
        return;
      }
    }
    setBoundedLru(
      subagentVersions,
      ownerKey,
      {
        statusRank: Math.max(
          nextRank,
          prevVersion?.updatedAtMs === eventUpdatedAtMs ? prevVersion.statusRank : nextRank,
        ),
        updatedAtMs: Math.max(eventUpdatedAtMs, prevVersion?.updatedAtMs ?? eventUpdatedAtMs),
        hasChildThreadId:
          subagent.childThreadId !== null || (prevVersion?.hasChildThreadId ?? false),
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
      priorEntry = entries.get(priorKey);
      priorSeenToolIds = seenToolItemIdsByKey.get(priorKey);
      priorActiveTools = activeToolsByKey.get(priorKey);
      entries.delete(priorKey);
      purgeIndexesForKey(priorKey);
      migratedFrom = priorKey;
      removedKeys.push(priorKey);
    }

    if (priorSeenToolIds !== undefined) {
      const targetSeen = seenToolItemIdsByKey.get(targetKey);
      if (targetSeen === undefined) {
        seenToolItemIdsByKey.set(targetKey, priorSeenToolIds);
      } else {
        for (const id of priorSeenToolIds) {
          if (targetSeen.size < MAX_SEEN_TOOL_ITEMS_PER_ENTRY) {
            targetSeen.add(id);
          }
        }
      }
    }
    if (priorActiveTools !== undefined) {
      const targetActive = activeToolsByKey.get(targetKey);
      if (targetActive === undefined) {
        activeToolsByKey.set(targetKey, priorActiveTools);
      } else {
        for (const [id, info] of priorActiveTools) {
          setBoundedLru(targetActive, id, info, MAX_ACTIVE_TOOLS_PER_ENTRY);
        }
      }
    }
    const childMeta =
      subagent.childThreadId !== null ? threadMeta.get(subagent.childThreadId) : undefined;
    const parentMeta = threadMeta.get(subagent.threadId);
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

    const mergedPendingActions =
      priorEntry !== undefined && existingAtTarget !== undefined
        ? existingAtTarget.pendingActions.length > 0
          ? existingAtTarget.pendingActions
          : priorEntry.pendingActions
        : base.pendingActions;
    const waveId =
      subagent.waveId ??
      base.waveId ??
      assignWaveId(subagent.threadId, subagent.runId, subagent.id);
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
      seenToolItemIdsByKey.get(targetKey)?.size ?? 0,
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
    const parentEntry = entries.get(subagent.threadId);
    let projectName =
      base.projectName ??
      childMeta?.projectName ??
      parentEntry?.projectName ??
      parentMeta?.projectName ??
      null;
    if (projectName === null) {
      const projectId = childMeta?.projectId ?? parentMeta?.projectId;
      if (projectId !== undefined) {
        projectName = yield* resolveProjectName(projectId, nowMs);
      }
    }
    const rosterName =
      subagent.rosterName ??
      (waveId === null ? undefined : waveTeams.get(waveId)?.name) ??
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
      activeToolsByKey.delete(targetKey);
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
      cwd: base.cwd ?? childMeta?.cwd ?? parentEntry?.cwd ?? parentMeta?.cwd ?? null,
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

    byOwnerAndSubagent.set(ownerKey, targetKey);
    byNode.set(threadNodeKey(subagent.threadId, subagent.id), targetKey);
    if (subagent.providerThreadId !== null) {
      byProviderThread.set(subagent.providerThreadId, targetKey);
    }
    if (subagent.childThreadId !== null) {
      byThreadId.set(subagent.childThreadId, targetKey);
    }

    yield* commitEntry(existingAtTarget ?? priorEntry, next, removedKeys);
  });

  const handleProviderThreadUpdated = Effect.fnUntraced(function* (
    threadId: ThreadId,
    providerThread: OrchestrationV2ProviderThread,
    nowMs: number,
  ) {
    const eventUpdatedAtMs = DateTime.toEpochMillis(providerThread.updatedAt);
    const nativeId = providerThread.nativeThreadRef?.nativeId ?? null;
    const prevVersion = providerThreadVersions.get(providerThread.id);
    if (prevVersion !== undefined) {
      if (eventUpdatedAtMs < prevVersion.updatedAtMs) return;
      if (
        prevVersion.hasNativeSessionId &&
        nativeId === null &&
        eventUpdatedAtMs <= prevVersion.updatedAtMs
      ) {
        return;
      }
    }
    setBoundedLru(
      providerThreadVersions,
      providerThread.id,
      {
        updatedAtMs: Math.max(eventUpdatedAtMs, prevVersion?.updatedAtMs ?? eventUpdatedAtMs),
        hasNativeSessionId: nativeId !== null || (prevVersion?.hasNativeSessionId ?? false),
      },
      MAX_VERSION_ENTRIES,
    );

    const targetThreadId = providerThread.appThreadId ?? threadId;
    const { entry, created } = yield* resolveOrCreateEntry({
      threadId: targetThreadId,
      nodeId: providerThread.ownerNodeId,
      providerThreadId: providerThread.id,
      nowMs,
    });
    byProviderThread.set(providerThread.id, entry.key);
    const nativeSessionId = nativeId ?? entry.nativeSessionId;
    const sessionInfo =
      providerThread.providerSessionId !== null
        ? sessionMeta.get(providerThread.providerSessionId)
        : undefined;
    const next: SubagentTelemetryEntry = {
      ...withoutSupersedes(entry),
      providerDriver: providerThread.driver,
      providerInstanceId: providerThread.providerInstanceId,
      nativeSessionId,
      cwd: entry.cwd ?? sessionInfo?.cwd ?? null,
      model: entry.model ?? sessionInfo?.model ?? null,
      updatedAtMs: Math.max(nowMs, eventUpdatedAtMs),
    };
    yield* commitEntry(created ? undefined : entry, next);
  });

  const handleProviderTurnUpdated = Effect.fnUntraced(function* (
    threadId: ThreadId,
    driver: string,
    providerInstanceId: string,
    providerTurn: OrchestrationV2ProviderTurn,
    nowMs: number,
  ) {
    const { entry, created } = yield* resolveOrCreateEntry({
      threadId,
      nodeId: providerTurn.nodeId,
      providerThreadId: providerTurn.providerThreadId,
      nowMs,
    });
    byProviderThread.set(providerTurn.providerThreadId, entry.key);
    if (providerTurn.status !== "pending") {
      const removedThread = awaitingAdmissionThreads.delete(threadId);
      const removedChild =
        entry.childThreadId !== null && awaitingAdmissionThreads.delete(entry.childThreadId);
      if (removedThread || removedChild) admissionGeneration += 1;
    }
    const usage = tokenUsageFromProviderTurn(providerTurn);
    const phase = mapProviderTurnStatusToPhase(
      providerTurn.status,
      entry.phase,
      entry.pendingActions.length > 0,
    );
    const isTerminal = !isSubagentActivityPhaseActive(phase);
    if (isTerminal) {
      activeToolsByKey.delete(entry.key);
    }
    const next: SubagentTelemetryEntry = {
      ...withoutSupersedes(entry),
      providerDriver: entry.providerDriver ?? driver,
      providerInstanceId: entry.providerInstanceId ?? providerInstanceId,
      phase,
      activeToolName: isTerminal ? null : entry.activeToolName,
      tokenUsage: usage ?? entry.tokenUsage,
      ...(providerTurn.status === "completed" ? { failureSummary: null, failureClass: null } : {}),
      updatedAtMs: nowMs,
      ...(providerTurn.status === "pending"
        ? {}
        : {
            lastTurnActivityAtMs: lastTurnActivity(
              entry,
              DateTime.toEpochMillis(
                providerTurn.completedAt ?? providerTurn.startedAt ?? DateTime.makeUnsafe(nowMs),
              ),
            ),
          }),
      completedAtMs: entry.lifecycle
        ? entry.completedAtMs
        : isTerminal
          ? providerTurn.completedAt !== null
            ? DateTime.toEpochMillis(providerTurn.completedAt)
            : (entry.completedAtMs ?? nowMs)
          : null,
    };
    yield* commitEntry(created ? undefined : entry, next);
  });

  const handleMessageUpdated = Effect.fnUntraced(function* (
    message: OrchestrationV2ConversationMessage,
    nowMs: number,
  ) {
    if (message.role !== "assistant") return;
    const snippet = extractSnippet(message.text);
    if (snippet === null) return;
    const { entry, created } = yield* resolveOrCreateEntry({
      threadId: message.threadId,
      nodeId: message.nodeId,
      nowMs,
    });
    // Only non-empty assistant text from the owning thread (not a provider-native child) closes a wave burst.
    if (entry.origin === "root" || entry.childThreadId === message.threadId) {
      markParentAssistantText(message.threadId, message.runId);
    }
    const phase: SubagentActivityPhase =
      entry.phase === "starting"
        ? entry.pendingActions.length > 0
          ? "awaiting_approval"
          : "thinking"
        : entry.phase;
    const next: SubagentTelemetryEntry = {
      ...withoutSupersedes(entry),
      phase,
      latestSnippet: snippet,
      updatedAtMs: Math.max(nowMs, DateTime.toEpochMillis(message.updatedAt)),
      lastTurnActivityAtMs: lastTurnActivity(entry, DateTime.toEpochMillis(message.updatedAt)),
    };
    yield* commitEntry(created ? undefined : entry, next);
  });

  const handleTurnItemUpdated = Effect.fnUntraced(function* (
    item: OrchestrationV2TurnItem,
    nowMs: number,
    source: IngestSource,
  ) {
    const itemUpdatedAtMs = DateTime.toEpochMillis(item.updatedAt);
    const isTerminal =
      item.type === "secret_request"
        ? !(item.status === "waiting" && item.secretStatus === "pending")
        : !isTurnItemActive(item.status);
    const prevVersion = turnItemVersions.get(item.id);
    if (prevVersion !== undefined) {
      if (prevVersion.isTerminal && !isTerminal) return;
      if (itemUpdatedAtMs < prevVersion.updatedAtMs) return;
      if (
        source === "sink" &&
        prevVersion.isTerminal === isTerminal &&
        itemUpdatedAtMs <= prevVersion.updatedAtMs
      ) {
        return;
      }
    }
    setBoundedLru(
      turnItemVersions,
      item.id,
      {
        isTerminal: isTerminal || (prevVersion?.isTerminal ?? false),
        updatedAtMs: Math.max(itemUpdatedAtMs, prevVersion?.updatedAtMs ?? itemUpdatedAtMs),
      },
      MAX_VERSION_ENTRIES,
    );

    if (item.type === "approval_request") {
      if (!isTurnItemActive(item.status) || requestVersions.get(item.requestId)?.isTerminal) {
        requestSummaryHints.delete(item.requestId);
      } else {
        const hint = truncateText(
          item.prompt ?? item.reason ?? item.title ?? `Approval required (${item.requestKind})`,
          SUBAGENT_ACTIVITY_LABEL_MAX_CHARS,
        );
        if (hint !== null) {
          setBoundedLru(requestSummaryHints, item.requestId, hint, MAX_REQUEST_SUMMARY_HINTS);
        }
      }
    } else if (item.type === "user_input_request") {
      if (!isTurnItemActive(item.status) || requestVersions.get(item.requestId)?.isTerminal) {
        requestSummaryHints.delete(item.requestId);
      } else {
        const firstQuestion = item.questions[0];
        const hint = truncateText(
          firstQuestion?.header ?? firstQuestion?.question ?? item.title ?? "Input requested",
          SUBAGENT_ACTIVITY_LABEL_MAX_CHARS,
        );
        if (hint !== null) {
          setBoundedLru(requestSummaryHints, item.requestId, hint, MAX_REQUEST_SUMMARY_HINTS);
        }
      }
    }

    if (item.type === "subagent") {
      const ownerKey = ownerSubagentKey(item.threadId, item.subagentId);
      const mappedKey = byOwnerAndSubagent.get(ownerKey);
      if (mappedKey !== undefined) {
        const existing = entries.get(mappedKey);
        if (existing?.subagentId === item.subagentId) {
          const next: SubagentTelemetryEntry = {
            ...withoutSupersedes(existing),
            currentActivityLabel:
              truncateText(item.progress, SUBAGENT_ACTIVITY_LABEL_MAX_CHARS) ??
              existing.currentActivityLabel,
            latestSnippet:
              extractSnippet(item.result) ??
              extractSnippet(item.progress) ??
              existing.latestSnippet,
            updatedAtMs: Math.max(nowMs, itemUpdatedAtMs),
            lastTurnActivityAtMs: lastTurnActivity(existing, itemUpdatedAtMs),
          };
          yield* commitEntry(existing, next);
        }
      }
      return;
    }

    const { entry, created } = yield* resolveOrCreateEntry({
      threadId: item.threadId,
      nodeId: item.nodeId,
      providerThreadId: item.providerThreadId,
      nowMs,
    });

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
        const tracked = trackToolActivity(entry.key, item.id, true, toolName, nextLabel);
        activeToolName = tracked.activeToolName;
        if (pendingActions.length === 0) phase = "tool_running";
        currentActivityLabel = nextLabel ?? currentActivityLabel;
        return;
      }
      const tracked = trackToolActivity(entry.key, item.id, false, toolName, null);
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
            markParentAssistantText(item.threadId, item.runId);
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
          currentActivityLabel = latestActiveTool(entry.key)?.label ?? currentActivityLabel;
        }
        break;
      }
      case "file_change": {
        toolCallCount = recordToolInvocation(entry.key, item.id, toolCallCount);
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
        toolCallCount = recordToolInvocation(entry.key, item.id, toolCallCount);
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
        toolCallCount = recordToolInvocation(entry.key, item.id, toolCallCount);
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
        toolCallCount = recordToolInvocation(entry.key, item.id, toolCallCount);
        const firstPattern = item.patterns?.[0];
        if (firstPattern) {
          workingSet = addWorkingSetItems(
            workingSet,
            [{ path: firstPattern, op: "search" }],
            nowMs,
          );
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
        toolCallCount = recordToolInvocation(entry.key, item.id, toolCallCount);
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
            summary:
              truncateText(item.label, SUBAGENT_ACTIVITY_LABEL_MAX_CHARS) ?? "Secret required",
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

    const next: SubagentTelemetryEntry = {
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
    yield* commitEntry(created ? undefined : entry, next);
  });

  const handleRuntimeRequestUpdated = Effect.fnUntraced(function* (
    threadId: ThreadId,
    request: OrchestrationV2RuntimeRequest,
    nowMs: number,
    source: IngestSource,
    occurredAtMs?: number,
  ) {
    const isTerminal = request.status !== "pending";
    const eventTimeMs =
      request.resolvedAt !== null
        ? DateTime.toEpochMillis(request.resolvedAt)
        : Math.max(DateTime.toEpochMillis(request.createdAt), occurredAtMs ?? 0);
    const prevVersion = requestVersions.get(request.id);
    if (prevVersion !== undefined) {
      // Never allow a lagging event to reopen a resolved/terminal runtime request.
      if (prevVersion.isTerminal && !isTerminal) return;
      if (prevVersion.isTerminal === isTerminal && eventTimeMs < prevVersion.eventTimeMs) return;
      if (
        source === "sink" &&
        prevVersion.isTerminal &&
        isTerminal &&
        eventTimeMs <= prevVersion.eventTimeMs
      ) {
        return;
      }
    }
    setBoundedLru(
      requestVersions,
      request.id,
      {
        isTerminal: isTerminal || (prevVersion?.isTerminal ?? false),
        eventTimeMs: Math.max(eventTimeMs, prevVersion?.eventTimeMs ?? eventTimeMs),
      },
      MAX_VERSION_ENTRIES,
    );

    const { entry, created } = yield* resolveOrCreateEntry({
      threadId,
      nodeId: request.nodeId,
      nowMs,
    });
    const filtered = entry.pendingActions.filter((action) => action.requestId !== request.id);
    let pendingActions = filtered;
    let phase = entry.phase;

    if (!isTerminal) {
      const isQuestion = request.kind === "user_input";
      const kind = isQuestion ? ("question" as const) : ("approval" as const);
      const audience =
        isQuestion && entry.origin !== "root" ? ("parent" as const) : ("operator" as const);
      const hint = requestSummaryHints.get(request.id);
      const fallbackSummary = isQuestion
        ? "Question awaiting response"
        : `Approval required (${request.kind})`;
      const action: SubagentPendingAction = {
        kind,
        targetThreadId: threadId,
        requestId: request.id,
        audience,
        summary:
          truncateText(hint ?? fallbackSummary, SUBAGENT_ACTIVITY_LABEL_MAX_CHARS) ??
          fallbackSummary,
        awaitingSinceMs: DateTime.toEpochMillis(request.createdAt),
      };
      pendingActions = [...filtered, action];
      phase = "awaiting_approval";
    } else {
      requestSummaryHints.delete(request.id);
      if (pendingActions.length === 0 && phase === "awaiting_approval") {
        phase = entry.activeToolName !== null ? "tool_running" : "thinking";
      }
    }

    const next: SubagentTelemetryEntry = {
      ...withoutSupersedes(entry),
      phase,
      pendingActions,
      updatedAtMs: nowMs,
      lastTurnActivityAtMs: lastTurnActivity(entry, eventTimeMs),
    };
    yield* commitEntry(created ? undefined : entry, next);
  });

  const handlePlanUpdated = Effect.fnUntraced(function* (
    plan: OrchestrationV2PlanArtifact,
    nowMs: number,
  ) {
    if (plan.kind !== "todo_list") return;
    const { entry, created } = yield* resolveOrCreateEntry({
      threadId: plan.threadId,
      nodeId: plan.nodeId,
      nowMs,
    });
    const next: SubagentTelemetryEntry = {
      ...withoutSupersedes(entry),
      planProgress: planProgressFromSteps(plan.steps),
      updatedAtMs: nowMs,
      lastTurnActivityAtMs: lastTurnActivity(entry, nowMs),
    };
    yield* commitEntry(created ? undefined : entry, next);
  });

  const handleTurnTerminal = Effect.fnUntraced(function* (
    threadId: ThreadId,
    runId: RunId | undefined,
    event: Extract<ProviderAdapter.ProviderAdapterV2Event, { readonly type: "turn.terminal" }>,
    nowMs: number,
  ) {
    if (runId !== undefined) {
      const prevRun = runVersions.get(runId);
      setBoundedLru(
        runVersions,
        runId,
        {
          status: event.status,
          statusRank: 2,
          eventTimeMs: Math.max(nowMs, prevRun?.eventTimeMs ?? nowMs),
          wasActive: true,
        },
        MAX_VERSION_ENTRIES,
      );
    }
    const { entry, created } = yield* resolveOrCreateEntry({
      threadId,
      providerThreadId: event.providerThreadId,
      nowMs,
    });
    const phase: SubagentActivityPhase =
      event.status === "completed"
        ? "completed"
        : event.status === "failed"
          ? "failed"
          : "interrupted";
    activeToolsByKey.delete(entry.key);
    const next: SubagentTelemetryEntry = {
      ...withoutSupersedes(entry),
      phase,
      activeToolName: null,
      currentActivityLabel:
        event.status === "failed"
          ? (truncateText(event.failure.message, SUBAGENT_ACTIVITY_LABEL_MAX_CHARS) ??
            entry.currentActivityLabel)
          : entry.currentActivityLabel,
      failureSummary:
        event.status === "failed"
          ? (truncateText(event.failure.message, SUBAGENT_FAILURE_SUMMARY_MAX_CHARS) ??
            entry.failureSummary ??
            null)
          : event.status === "completed"
            ? null
            : (entry.failureSummary ?? null),
      failureClass:
        event.status === "failed"
          ? (truncateText(event.failure.class, SUBAGENT_FAILURE_CLASS_MAX_CHARS) ??
            entry.failureClass ??
            null)
          : event.status === "completed"
            ? null
            : (entry.failureClass ?? null),
      updatedAtMs: nowMs,
      lastTurnActivityAtMs: lastTurnActivity(entry, nowMs),
      completedAtMs: entry.lifecycle ? entry.completedAtMs : nowMs,
    };
    yield* commitEntry(created ? undefined : entry, next);
  });

  /** Caches thread metadata in a bounded LRU and updates any existing active entry without spawning phantom idle entries. */
  const handleThreadMetadata = Effect.fnUntraced(function* (
    thread: Extract<OrchestrationV2DomainEvent, { readonly type: "thread.created" }>["payload"],
    nowMs: number,
  ) {
    const isSubagent = thread.lineage.relationshipToParent === "subagent";
    const origin: SubagentActivityOrigin = isSubagent
      ? thread.creationSource === "provider"
        ? "provider_native"
        : "app_owned"
      : "root";
    const updatedAtMs = DateTime.toEpochMillis(thread.updatedAt);
    const prevMeta = threadMeta.get(thread.id);
    const projectName =
      (yield* resolveProjectName(thread.projectId, nowMs)) ?? prevMeta?.projectName ?? null;
    const effort = extractEffortFromModelSelection(thread.modelSelection);
    const cached: CachedThreadMetadata = {
      threadId: thread.id,
      projectId: thread.projectId,
      title: thread.title,
      providerInstanceId: thread.providerInstanceId,
      model: thread.modelSelection.model,
      effort,
      cwd: thread.worktreePath ?? prevMeta?.cwd ?? null,
      projectName,
      isSubagent,
      parentThreadId: isSubagent ? thread.lineage.parentThreadId : null,
      origin,
      updatedAtMs,
    };
    setBoundedLru(threadMeta, thread.id, cached, MAX_THREAD_META);
    if (isSubagent) {
      checkedNonChildThreads.delete(thread.id);
    }

    const existingKey = byThreadId.get(thread.id) ?? thread.id;
    const existing = entries.get(existingKey);
    if (existing === undefined) {
      return;
    }
    const promotedFromRoot = isSubagent && existing.origin === "root";
    const next: SubagentTelemetryEntry = {
      ...withoutSupersedes(existing),
      owningThreadId: isSubagent
        ? promotedFromRoot
          ? (thread.lineage.parentThreadId ?? existing.owningThreadId)
          : (existing.owningThreadId ?? thread.lineage.parentThreadId ?? thread.id)
        : thread.id,
      parentThreadId: isSubagent
        ? (thread.lineage.parentThreadId ?? existing.parentThreadId)
        : null,
      childThreadId: isSubagent ? thread.id : existing.childThreadId,
      origin: promotedFromRoot ? origin : existing.origin,
      title: thread.title,
      providerInstanceId: thread.providerInstanceId,
      model: thread.modelSelection.model,
      effort,
      cwd: thread.worktreePath ?? existing.cwd,
      projectName: projectName ?? existing.projectName,
      updatedAtMs: Math.max(nowMs, updatedAtMs),
    };
    byThreadId.set(thread.id, next.key);
    yield* commitEntry(existing, next);
  });

  const hydrateDelegatedTask = Effect.fnUntraced(function* (
    hydrated: HydratedDelegatedTask,
  ): Effect.fn.Return<void> {
    yield* handleThreadMetadata(hydrated.childThread, hydrated.lastActivityAtMs);
    yield* handleSubagentUpdated(hydrated.subagent, hydrated.lastActivityAtMs, "sink", {
      toolCallCount: hydrated.toolCallCount,
      tokenUsage: hydrated.tokenUsage,
    });
  });

  const syncWaveTeam = Effect.fn("SubagentActivityHub.syncWaveTeam")(function* (
    event: Extract<OrchestrationV2DomainEvent, { readonly type: "wave.created" | "wave.settled" }>,
  ) {
    const { waveId } = event.payload;
    if (event.type === "wave.created") {
      const name = event.payload.rosterName ?? event.payload.title;
      if (name === undefined) return;
      setBoundedLru(waveTeams, waveId, { threadId: event.threadId, name }, MAX_WAVE_TRACKERS);
    } else if (!waveTeams.delete(waveId)) {
      return;
    }

    const entry = entries.get(byThreadId.get(event.threadId) ?? event.threadId);
    if (entry?.origin !== "root") return;
    const nextTeam = [...waveTeams.values()].findLast((wave) => wave.threadId === event.threadId);
    const { rosterName: previousName, ...rest } = withoutSupersedes(entry);
    if (nextTeam?.name === previousName) return;
    yield* commitEntry(entry, {
      ...rest,
      ...(nextTeam === undefined ? {} : { rosterName: nextTeam.name }),
      updatedAtMs: Math.max(entry.updatedAtMs, DateTime.toEpochMillis(event.occurredAt)),
    });
  });

  const handleCommandOutputDelta = Effect.fnUntraced(function* (threadId: ThreadId, nowMs: number) {
    const key = byThreadId.get(threadId) ?? threadId;
    const entry = entries.get(key);
    if (
      entry === undefined ||
      !isSubagentActivityPhaseActive(entry.phase) ||
      isDelegatedTaskObservationPaused(entry)
    ) {
      return;
    }
    const lastActivity = entry.lastTurnActivityAtMs ?? entry.updatedAtMs;
    if (nowMs - lastActivity < COMMAND_OUTPUT_ACTIVITY_MIN_INTERVAL_MS) return;
    const next: SubagentTelemetryEntry = {
      ...withoutSupersedes(entry),
      updatedAtMs: Math.max(nowMs, entry.updatedAtMs),
      lastTurnActivityAtMs: lastTurnActivity(entry, nowMs),
    };
    yield* commitEntry(entry, next);
  });

  const ingestProviderEvent: SubagentActivityHubShape["ingestProviderEvent"] = (input) =>
    Effect.flatMap(Clock.currentTimeMillis, (nowMs) => {
      if (deletedThreadIds.has(input.threadId)) return Effect.void;
      const event = input.event;
      switch (event.type) {
        case "command_output.delta":
          return handleCommandOutputDelta(event.threadId, nowMs);
        case "app_thread.created":
          return handleThreadMetadata(event.appThread, nowMs);
        case "provider_session.updated":
          return Effect.sync(() => {
            setBoundedLru(
              sessionMeta,
              event.providerSession.id,
              {
                cwd: event.providerSession.cwd,
                model: event.providerSession.model,
              },
              MAX_SESSION_META,
            );
          });
        case "provider_thread.updated":
          return handleProviderThreadUpdated(input.threadId, event.providerThread, nowMs);
        case "provider_turn.updated":
          return handleProviderTurnUpdated(
            event.threadId ?? input.threadId,
            event.driver,
            input.providerInstanceId,
            event.providerTurn,
            nowMs,
          );
        case "subagent.updated":
          return handleSubagentUpdated(event.subagent, nowMs, "tap");
        case "message.updated":
          return handleMessageUpdated(event.message, nowMs);
        case "turn_item.updated":
          return handleTurnItemUpdated(event.turnItem, nowMs, "tap");
        case "runtime_request.updated":
          return handleRuntimeRequestUpdated(
            event.threadId ?? input.threadId,
            event.runtimeRequest,
            nowMs,
            "tap",
          );
        case "plan.updated":
          return handlePlanUpdated(event.plan, nowMs);
        case "turn.terminal":
          return handleTurnTerminal(input.threadId, input.runId, event, nowMs);
        default:
          return Effect.void;
      }
    });

  const ingestDomainEvent: SubagentActivityHubShape["ingestDomainEvent"] = (event) =>
    Effect.flatMap(Clock.currentTimeMillis, (nowMs) => {
      const occurredAtMs = DateTime.toEpochMillis(event.occurredAt);
      if (event.type === "thread.created") {
        if (event.payload.deletedAt === null) deletedThreadIds.delete(event.threadId);
        return handleThreadMetadata(event.payload, nowMs);
      }
      if (event.type !== "thread.deleted" && deletedThreadIds.has(event.threadId)) {
        return Effect.void;
      }
      switch (event.type) {
        case "wave.created":
        case "wave.settled":
          return syncWaveTeam(event);
        case "thread.metadata-updated":
        case "thread.model-selection-updated":
          return handleThreadMetadata(event.payload, nowMs);
        case "thread.deleted": {
          setBoundedLru(deletedThreadIds, event.threadId, occurredAtMs, MAX_THREAD_META);
          threadRunOwners.delete(event.threadId);
          threadMeta.delete(event.threadId);
          checkedNonChildThreads.delete(event.threadId);
          const removedAdmission = awaitingAdmissionThreads.delete(event.threadId);
          if (removedAdmission) admissionGeneration += 1;
          const key = byThreadId.get(event.threadId);
          const refresh =
            awaitingAdmissionThreads.size > 0 ? pokeAdmissionRefresh(true) : Effect.void;
          if (key === undefined || !entries.has(key)) return refresh;
          entries.delete(key);
          purgeIndexesForKey(key);
          return notifySubscribers([], [key], true).pipe(Effect.andThen(refresh));
        }
        case "run.created":
        case "run.updated": {
          return Effect.gen(function* () {
            const run = event.payload;
            const nextRank = runStatusRank(run.status);
            const runTimeMs = Math.max(
              occurredAtMs,
              run.completedAt !== null ? DateTime.toEpochMillis(run.completedAt) : 0,
              run.startedAt !== null ? DateTime.toEpochMillis(run.startedAt) : 0,
              DateTime.toEpochMillis(run.requestedAt),
            );
            const requestedAtMs = DateTime.toEpochMillis(run.requestedAt);
            const prevRun = runVersions.get(run.id);
            const isPreparedRetry =
              event.type === "run.updated" &&
              prevRun !== undefined &&
              prevRun.status === "failed" &&
              run.status === "preparing" &&
              run.completedAt === null &&
              occurredAtMs >= prevRun.eventTimeMs;
            if (prevRun !== undefined && !isPreparedRetry) {
              if (prevRun.statusRank >= 2 && nextRank < 2) return;
              if (runTimeMs < prevRun.eventTimeMs) return;
              if (runTimeMs === prevRun.eventTimeMs && nextRank < prevRun.statusRank) return;
            }
            const runWasActive =
              (prevRun?.wasActive ?? false) ||
              run.status === "preparing" ||
              run.status === "starting" ||
              run.status === "running" ||
              run.status === "waiting" ||
              run.startedAt !== null;
            setBoundedLru(
              runVersions,
              run.id,
              {
                status: run.status,
                statusRank: isPreparedRetry
                  ? nextRank
                  : Math.max(
                      nextRank,
                      prevRun?.eventTimeMs === runTimeMs ? prevRun.statusRank : nextRank,
                    ),
                eventTimeMs: Math.max(runTimeMs, prevRun?.eventTimeMs ?? runTimeMs),
                wasActive: runWasActive,
              },
              MAX_VERSION_ENTRIES,
            );
            const isQueuedOnly =
              run.status === "queued" ||
              ((run.status === "cancelled" || run.status === "rolled_back") && !runWasActive);
            const currentOwner = threadRunOwners.get(run.threadId);
            if (currentOwner !== undefined && currentOwner.runId !== run.id) {
              if (isQueuedOnly) return;
              if (run.ordinal < currentOwner.ordinal) return;
              if (
                run.ordinal === currentOwner.ordinal &&
                (requestedAtMs < currentOwner.requestedAtMs ||
                  (requestedAtMs === currentOwner.requestedAtMs &&
                    runStatusRank(currentOwner.status) < 2 &&
                    nextRank >= 2))
              ) {
                return;
              }
            }
            if (!isQueuedOnly) {
              setBoundedLru(
                threadRunOwners,
                run.threadId,
                {
                  runId: run.id,
                  ordinal: run.ordinal,
                  status: run.status,
                  requestedAtMs,
                },
                MAX_THREAD_META,
              );
            }

            const { entry, created } = yield* resolveOrCreateEntry({
              threadId: run.threadId,
              nowMs,
            });
            if (run.status === "starting") {
              if (run.delegatedAdmissionLimit !== undefined) {
                yield* pokeAdmissionRefresh(true);
              }
            } else {
              const removedAdmission = awaitingAdmissionThreads.delete(run.threadId);
              if (removedAdmission) admissionGeneration += 1;
              if (
                run.status !== "running" &&
                run.status !== "preparing" &&
                awaitingAdmissionThreads.size > 0
              ) {
                yield* pokeAdmissionRefresh(true);
              }
            }
            const phase = mapRunStatusToPhase(
              run.status,
              entry.phase,
              entry.pendingActions.length > 0,
            );
            const isTerminal = !isSubagentActivityPhaseActive(phase);
            if (isTerminal) {
              activeToolsByKey.delete(entry.key);
            }
            const activityTime = run.completedAt ?? run.startedAt;
            const clearFailure =
              run.status === "completed" ||
              ((run.status === "preparing" || run.status === "starting") &&
                entry.phase === "failed");
            const next: SubagentTelemetryEntry = {
              ...withoutSupersedes(entry),
              providerInstanceId: run.providerInstanceId,
              model: run.modelSelection.model,
              effort: extractEffortFromModelSelection(run.modelSelection) ?? entry.effort ?? null,
              phase,
              activeToolName: isTerminal ? null : entry.activeToolName,
              ...(clearFailure ? { failureSummary: null, failureClass: null } : {}),
              startedAtMs:
                entry.lifecycle === undefined && run.startedAt !== null
                  ? DateTime.toEpochMillis(run.startedAt)
                  : entry.startedAtMs,
              updatedAtMs: nowMs,
              ...(activityTime === null
                ? {}
                : {
                    lastTurnActivityAtMs: lastTurnActivity(
                      entry,
                      DateTime.toEpochMillis(activityTime),
                    ),
                  }),
              completedAtMs: entry.lifecycle
                ? entry.completedAtMs
                : isTerminal
                  ? run.completedAt !== null
                    ? DateTime.toEpochMillis(run.completedAt)
                    : (entry.completedAtMs ?? nowMs)
                  : null,
            };
            yield* commitEntry(created ? undefined : entry, next);
          });
        }
        case "run-attempt.created":
        case "run-attempt.updated": {
          return Effect.gen(function* () {
            const attempt = event.payload;
            if (attempt.nativeThreadId == null) return;
            const { entry, created } = yield* resolveOrCreateEntry({
              threadId: event.threadId,
              nowMs,
            });
            if (entry.nativeSessionId === attempt.nativeThreadId) return;
            const next: SubagentTelemetryEntry = {
              ...withoutSupersedes(entry),
              nativeSessionId: attempt.nativeThreadId,
              updatedAtMs: nowMs,
            };
            yield* commitEntry(created ? undefined : entry, next);
          });
        }
        case "delegated_task.paused":
        case "subagent.updated":
          return handleSubagentUpdated(event.payload, nowMs, "sink");
        case "runtime-request.updated":
          return handleRuntimeRequestUpdated(
            event.threadId,
            event.payload,
            nowMs,
            "sink",
            occurredAtMs,
          );
        case "provider-thread.updated":
          return handleProviderThreadUpdated(event.threadId, event.payload, nowMs);
        case "turn-item.updated":
          return event.payload.type === "secret_request" ||
            event.payload.type === "approval_request" ||
            event.payload.type === "user_input_request" ||
            event.payload.type === "error"
            ? handleTurnItemUpdated(event.payload, nowMs, "sink")
            : Effect.void;
        default:
          return Effect.void;
      }
    });

  if (Option.isSome(eventSink)) {
    const sink = eventSink.value;
    let afterSequence = yield* sink.latestSequence().pipe(Effect.orElseSucceed(() => 0));
    const openDelegatedTasks = readOptionalSinkField(sink, "openDelegatedTasks");
    const pausedDelegatedTasks = readOptionalSinkField(sink, "pausedDelegatedTasks");
    const hydrateDelegatedTasks = Effect.gen(function* () {
      if (openDelegatedTasks !== undefined) {
        const openTasks = yield* openDelegatedTasks.pipe(Effect.orElseSucceed(() => []));
        yield* Effect.forEach(openTasks, hydrateDelegatedTask, { discard: true });
      } else if (pausedDelegatedTasks !== undefined) {
        const paused = yield* pausedDelegatedTasks.pipe(Effect.orElseSucceed(() => []));
        const now = yield* Clock.currentTimeMillis;
        yield* Effect.forEach(paused, (task) => handleSubagentUpdated(task, now, "sink"), {
          discard: true,
        });
      }
    });
    yield* hydrateDelegatedTasks;

    // Skipped events may have ended or deleted what an active entry shows, and none will follow to
    // say so. Drop the active entries the stored tasks do not confirm; a live thread's next event
    // recreates its entry. A pending request stays, since nothing may follow it until it is answered.
    const dropUnconfirmedEntries = Effect.fnUntraced(function* () {
      if (openDelegatedTasks === undefined) return;
      // Chosen before the read, so a task that appears during it is not mistaken for a finished one.
      const active = [...entries.values()].filter((entry) =>
        entry.lifecycle
          ? entry.lifecycle.phase !== "settled"
          : isDelegatedTaskObservationPaused(entry) || isSubagentActivityPhaseActive(entry.phase),
      );
      const open = new Set(
        (yield* openDelegatedTasks).map(({ subagent }) =>
          ownerSubagentKey(subagent.threadId, subagent.id),
        ),
      );
      const dropped = active.filter(
        (entry) =>
          entries.has(entry.key) &&
          !open.has(ownerSubagentKey(entry.owningThreadId, entry.subagentId)) &&
          (entry.childThreadId !== null || entry.pendingActions.length === 0),
      );
      for (const entry of dropped) {
        entries.delete(entry.key);
        purgeIndexesForKey(entry.key);
        if (entry.childThreadId !== null) awaitingAdmissionThreads.delete(entry.childThreadId);
      }
      if (dropped.length > 0) {
        yield* notifySubscribers(
          [],
          dropped.map((entry) => entry.key),
          true,
        );
      }
    });

    let stalledFailures = 0;
    let lastFailureAtMs = Number.NEGATIVE_INFINITY;
    const resubscribe = Effect.fnUntraced(function* (cause: Cause.Cause<unknown>, from: number) {
      stalledFailures = afterSequence > from ? 0 : stalledFailures + 1;
      const failedAtMs = yield* Clock.currentTimeMillis;
      const rapid = failedAtMs - lastFailureAtMs < RESUBSCRIBE_RAPID_WINDOW_MS;
      lastFailureAtMs = failedAtMs;
      yield* Effect.logWarning("Subagent telemetry stream failed; resubscribing", {
        afterSequence,
        stalledFailures,
        cause,
      });
      if (stalledFailures > 0) {
        yield* Effect.sleep(Math.min(500 * 2 ** stalledFailures, RESUBSCRIBE_MAX_DELAY_MS));
      } else if (rapid) {
        // A sustained burst overflows again after each event; without a wait it spins on replays.
        yield* Effect.sleep(RESUBSCRIBE_MIN_DELAY_MS);
      }
      // Resuming after the last applied event replays tasks that settled during the gap, which
      // hydration omits. Skip ahead only when an event keeps failing to load.
      if (stalledFailures >= RESUBSCRIBE_STALLED_LIMIT) {
        yield* sink.latestSequence().pipe(
          // Read before the stored tasks, so an event committed in between is still replayed.
          Effect.tap(() => dropUnconfirmedEntries()),
          Effect.tap((latest) =>
            Effect.sync(() => {
              afterSequence = latest;
            }),
          ),
          Effect.catch((cause) =>
            Effect.logWarning("Subagent telemetry could not skip ahead", { afterSequence, cause }),
          ),
        );
      }
      yield* ignoreFailure(hydrateDelegatedTasks);
      if (entries.size > 0) yield* pokeAdmissionRefresh(true);
      return true;
    });
    const streamDomainEvents = Effect.suspend(() => {
      const from = afterSequence;
      return sink.stream({ afterSequence: from, bounded: true }).pipe(
        Stream.runForEach((stored) =>
          ignoreFailure(ingestDomainEvent(stored.event)).pipe(
            Effect.andThen(
              Effect.sync(() => {
                afterSequence = stored.sequence;
              }),
            ),
          ),
        ),
        Effect.as(false),
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterruptsOnly(cause),
          (cause) => resubscribe(cause, from),
        ),
      );
    });
    yield* withoutParentSpan(
      streamDomainEvents.pipe(Effect.repeat({ while: (failed) => failed })),
    ).pipe(Effect.forkScoped);
  }

  if (Option.isSome(effectOutbox)) {
    const outbox = effectOutbox.value;
    const refreshAwaitingAdmission = Effect.gen(function* () {
      while (true) {
        const generation = admissionGeneration;
        if (
          !admissionRefreshPending &&
          awaitingAdmissionThreads.size === 0 &&
          !hasStartingAppOwnedEntry()
        ) {
          return;
        }
        admissionRefreshPending = false;
        const fetched = yield* outbox.listThreadsAwaitingDelegatedAdmission.pipe(Effect.option);
        if (Option.isNone(fetched)) return;
        // A newer run event or deletion invalidated this read before it resolved; retry once.
        if (admissionGeneration !== generation) continue;
        const nextWaiting = new Set(fetched.value);
        const changed = new Set<ThreadId>();
        for (const threadId of awaitingAdmissionThreads) {
          if (!nextWaiting.has(threadId)) changed.add(threadId);
        }
        for (const threadId of nextWaiting) {
          if (!awaitingAdmissionThreads.has(threadId)) changed.add(threadId);
        }
        awaitingAdmissionThreads = nextWaiting;
        if (changed.size === 0) return;
        const nowMs = yield* Clock.currentTimeMillis;
        for (const threadId of changed) {
          const key = byThreadId.get(threadId) ?? threadId;
          const existing = entries.get(key);
          if (existing === undefined) continue;
          const updated = applyAdmissionState(existing);
          if (updated === existing) continue;
          yield* commitEntry(existing, {
            ...updated,
            updatedAtMs: Math.max(nowMs, existing.updatedAtMs),
          });
        }
        return;
      }
    });
    if (entries.size > 0) {
      admissionRefreshPending = true;
      yield* refreshAwaitingAdmission;
    }
    const awaitOutboxChange = yield* outbox.watchAdmissionChanges;
    yield* withoutParentSpan(
      Effect.gen(function* () {
        while (true) {
          yield* Effect.raceFirst(Queue.take(admissionWake), awaitOutboxChange);
          yield* ignoreFailure(refreshAwaitingAdmission);
        }
      }),
    ).pipe(Effect.forkScoped);
  }

  const getSnapshot: SubagentActivityHubShape["getSnapshot"] = (input) =>
    Effect.sync(() =>
      [...entries.values()].filter((entry) => matchesFilter(entry, input?.parentThreadId)),
    );

  const getOverlayForThread: SubagentActivityHubShape["getOverlayForThread"] = (threadId) =>
    Effect.sync(() => {
      const result = new Map<string, SubagentTelemetryEntry>();
      for (const entry of entries.values()) {
        if (entry.owningThreadId !== threadId && entry.parentThreadId !== threadId) continue;
        if (entry.origin === "root") continue;
        result.set(entry.subagentId, entry);
        result.set(entry.key, entry);
      }
      return result;
    });

  const subscribeInternal = (
    parentThreadId: ThreadId | undefined,
    bridge: boolean,
  ): Stream.Stream<OrchestrationV2SubagentTelemetryFrame, OrchestrationV2SubagentTelemetryError> =>
    Stream.unwrap(
      Effect.gen(function* () {
        const wake = yield* Queue.sliding<void>(1);
        const urgentWake = yield* Queue.sliding<void>(1);
        const subscriber: Subscriber = {
          parentThreadId,
          bridge,
          dirtyKeys: new Set<string>(),
          removedKeys: new Set<string>(),
          pendingSupersedes: new Map<string, string>(),
          wake,
          urgentWake,
          urgent: false,
        };
        subscribers.add(subscriber);
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            subscribers.delete(subscriber);
          }),
        );

        const initialNowMs = yield* Clock.currentTimeMillis;
        const initialEntries = [...entries.values()].filter((entry) =>
          matchesFilter(entry, parentThreadId),
        );
        const initialFrame: OrchestrationV2SubagentTelemetryFrame = {
          type: "snapshot",
          entries: initialEntries,
          serverTimeMs: initialNowMs,
        };

        const throttleMs = bridge ? bridgeThrottleMs : cockpitThrottleMs;
        let lastEmitAtMs: number | undefined = initialNowMs;

        const nextBatch = Effect.gen(function* () {
          yield* Queue.take(wake);
          if (!subscriber.urgent && lastEmitAtMs !== undefined && throttleMs > 0) {
            const now = yield* Clock.currentTimeMillis;
            const elapsed = now - lastEmitAtMs;
            if (elapsed < throttleMs) {
              const waitMs = throttleMs - elapsed;
              if (bridge) {
                yield* Queue.take(urgentWake).pipe(
                  Effect.asVoid,
                  Effect.timeoutOption(waitMs),
                  Effect.asVoid,
                );
              } else {
                yield* Effect.sleep(waitMs);
              }
            }
          }
          subscriber.urgent = false;
          // Drain any stale urgent signal accumulated before emission without blocking.
          yield* Queue.clear(urgentWake);

          const emitNowMs = yield* Clock.currentTimeMillis;
          lastEmitAtMs = emitNowMs;

          const frames: Array<OrchestrationV2SubagentTelemetryFrame> = [];
          if (subscriber.removedKeys.size > 0) {
            const keys = [...subscriber.removedKeys];
            subscriber.removedKeys.clear();
            frames.push({ type: "remove", keys, serverTimeMs: emitNowMs });
          }
          if (subscriber.dirtyKeys.size > 0) {
            const upserts: Array<SubagentTelemetryEntry> = [];
            for (const key of subscriber.dirtyKeys) {
              const current = entries.get(key);
              if (current !== undefined && matchesFilter(current, parentThreadId)) {
                const pendingSupersedes = subscriber.pendingSupersedes.get(key);
                subscriber.pendingSupersedes.delete(key);
                if (pendingSupersedes !== undefined && current.supersedes === undefined) {
                  upserts.push({ ...current, supersedes: pendingSupersedes });
                } else {
                  upserts.push(current);
                }
              } else {
                subscriber.pendingSupersedes.delete(key);
              }
            }
            subscriber.dirtyKeys.clear();
            if (upserts.length > 0) {
              frames.push({ type: "upsert", entries: upserts, serverTimeMs: emitNowMs });
            }
          }
          return frames;
        });

        const updates = Stream.fromEffectRepeat(nextBatch).pipe(
          Stream.flatMap(Stream.fromIterable),
        );
        return Stream.concat(Stream.make(initialFrame), updates);
      }),
    );

  const subscribe: SubagentActivityHubShape["subscribe"] = (input) =>
    subscribeInternal(input?.parentThreadId, false);

  const subscribeBridge: SubagentActivityHubShape["subscribeBridge"] = () =>
    subscribeInternal(undefined, true);

  return SubagentActivityHub.of({
    ingestProviderEvent,
    ingestDomainEvent,
    getSnapshot,
    getOverlayForThread,
    subscribe,
    subscribeBridge,
  });
});

export const layer: Layer.Layer<SubagentActivityHub, never, EventSink.EventSinkV2> = Layer.effect(
  SubagentActivityHub,
  make(),
);
