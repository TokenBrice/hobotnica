import {
  isSubagentActivityPhaseActive,
  SUBAGENT_ACTIVITY_LABEL_MAX_CHARS,
  SUBAGENT_FAILURE_CLASS_MAX_CHARS,
  SUBAGENT_FAILURE_SUMMARY_MAX_CHARS,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2PlanArtifact,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2Subagent,
  type OrchestrationV2SubagentTelemetryError,
  type OrchestrationV2SubagentTelemetryFrame,
  type OrchestrationV2SubscribeSubagentTelemetryInput,
  type OrchestrationV2TurnItem,
  type ProjectId,
  type RunId,
  type SubagentActivityPhase,
  type SubagentPendingAction,
  type SubagentTelemetryEntry,
  type SubagentTokenUsage,
  type ThreadId,
} from "@hobotnica/contracts";
import type * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import { isDelegatedTaskObservationPaused } from "@hobotnica/shared/delegatedTaskLifecycle";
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
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import type { ProviderEventIngestInput } from "./ProviderEventIngestor.ts";
import {
  extractEffortFromModelSelection,
  planProgressFromSteps,
  tokenUsageFromProviderTurn,
} from "./subagentDiagnostics.ts";
import {
  applyAdmissionState,
  beginTurnItemUpdate,
  commitTelemetryEntry,
  createDefaultThreadEntry,
  createTelemetryState,
  extractSnippet,
  finishSubagentUpdate,
  hasStartingAppOwnedEntry,
  lastTurnActivity,
  lookupExistingEntry,
  mapProviderTurnStatusToPhase,
  mapRunStatusToPhase,
  markParentAssistantText,
  matchesFilter,
  MAX_PROJECT_NAMES,
  MAX_SESSION_META,
  MAX_THREAD_META,
  MAX_VERSION_ENTRIES,
  MAX_WAVE_TRACKERS,
  nativeSubagentEntryKey,
  ownerSubagentKey,
  prepareSubagentUpdate,
  PROJECT_NAME_CACHE_TTL_MS,
  purgeIndexesForKey,
  reduceTurnItemOnEntry,
  runStatusRank,
  setBoundedLru,
  SUBAGENT_HUB_MAX_ENTRIES,
  threadMetadataFrom,
  truncateText,
  withChiefOfStaffScope,
  withoutSupersedes,
  type IngestSource,
  type ProjectInfoSnapshot,
} from "./subagentTelemetryReducer.ts";
import {
  createTelemetrySubscriberHub,
  SUBAGENT_HUB_BRIDGE_THROTTLE_MS,
  SUBAGENT_HUB_COCKPIT_THROTTLE_MS,
} from "./subagentTelemetryThrottle.ts";

export { nativeSubagentEntryKey };

const COMMAND_OUTPUT_ACTIVITY_MIN_INTERVAL_MS = 10_000;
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

function readOptionalSinkField<T extends object, K extends keyof T>(
  target: T,
  key: K,
): T[K] | undefined {
  // Layer.mock proxies return a dying Effect on `get` for omitted optional fields; own-property check skips the trap.
  return Object.hasOwn(target, key) ? target[key] : undefined;
}

const ignoreFailure = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.asVoid,
    Effect.catchCause((cause) => (Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.void)),
  );

export const make = Effect.fn("SubagentActivityHub.make")(function* (
  options: SubagentActivityHubOptions = {},
) {
  const maxEntries = options.maxEntries ?? SUBAGENT_HUB_MAX_ENTRIES;
  const cockpitThrottleMs = options.cockpitThrottleMs ?? SUBAGENT_HUB_COCKPIT_THROTTLE_MS;
  const bridgeThrottleMs = options.bridgeThrottleMs ?? SUBAGENT_HUB_BRIDGE_THROTTLE_MS;

  const eventSink = yield* Effect.serviceOption(EventSink.EventSinkV2);
  const projectStore = yield* Effect.serviceOption(ProjectStore.ProjectStoreV2);
  const projectionStore = yield* Effect.serviceOption(ProjectionStore.ProjectionStoreV2);
  const effectOutbox = yield* Effect.serviceOption(EffectOutbox.EffectOutboxV2);

  const state = createTelemetryState(maxEntries);
  const { notifySubscribers, subscribe, subscribeBridge } = createTelemetrySubscriberHub({
    entries: state.entries,
    cockpitThrottleMs,
    bridgeThrottleMs,
  });
  const admissionWake = yield* Queue.sliding<void>(1);

  const pokeAdmissionRefresh = (force: boolean) => {
    if (Option.isNone(effectOutbox)) return Effect.void;
    if (force) state.admissionRefreshPending = true;
    state.admissionGeneration += 1;
    return Queue.offer(admissionWake, undefined).pipe(Effect.asVoid);
  };

  const shouldRefreshProjectInfo = (projectId: ProjectId, nowMs: number): boolean => {
    const cached = state.projectInfo.get(projectId);
    return cached === undefined || nowMs - cached.fetchedAtMs >= PROJECT_NAME_CACHE_TTL_MS;
  };

  const resolveProjectInfo = Effect.fnUntraced(function* (
    projectId: ProjectId,
    nowMs: number,
    options?: { readonly force?: boolean },
  ): Effect.fn.Return<ProjectInfoSnapshot | null> {
    const cached = state.projectInfo.get(projectId);
    if (
      options?.force !== true &&
      cached !== undefined &&
      nowMs - cached.fetchedAtMs < PROJECT_NAME_CACHE_TTL_MS
    ) {
      return cached;
    }
    if (Option.isNone(projectStore)) {
      return cached ?? null;
    }
    const fetched = yield* projectStore.value
      .getShell(projectId)
      .pipe(Effect.orElseSucceed(() => Option.none()));
    if (Option.isSome(fetched)) {
      const next = {
        title: fetched.value.title,
        workspaceRoot: fetched.value.workspaceRoot,
        fetchedAtMs: nowMs,
      };
      setBoundedLru(state.projectInfo, projectId, next, MAX_PROJECT_NAMES);
      return next;
    }
    return cached ?? null;
  });

  const refreshProjectInfo = Effect.gen(function* () {
    if (Option.isNone(projectStore)) return;
    const nowMs = yield* Clock.currentTimeMillis;
    const shells = yield* projectStore.value.listShells().pipe(Effect.orElseSucceed(() => []));
    for (const shell of shells) {
      setBoundedLru(
        state.projectInfo,
        shell.id,
        {
          title: shell.title,
          workspaceRoot: shell.workspaceRoot,
          fetchedAtMs: nowMs,
        },
        MAX_PROJECT_NAMES,
      );
    }
  });
  yield* refreshProjectInfo;

  const commitEntry = Effect.fnUntraced(function* (
    previous: SubagentTelemetryEntry | undefined,
    rawNext: SubagentTelemetryEntry,
    extraRemoved: ReadonlyArray<string> = [],
  ) {
    const { next, removed, urgentBridge } = commitTelemetryEntry(
      state,
      previous,
      rawNext,
      extraRemoved,
    );
    yield* notifySubscribers([next], removed, urgentBridge);
  });

  const resolveOrCreateEntry = Effect.fnUntraced(function* (input: {
    readonly threadId: ThreadId;
    readonly nodeId?: string | null | undefined;
    readonly providerThreadId?: string | null | undefined;
    readonly nowMs: number;
  }): Effect.fn.Return<{ readonly entry: SubagentTelemetryEntry; readonly created: boolean }> {
    const existing = lookupExistingEntry(state, input);
    if (existing !== undefined) return { entry: existing, created: false };

    const cachedBeforeLookup = state.threadMeta.get(input.threadId);
    const findByChild = Option.isSome(eventSink)
      ? readOptionalSinkField(eventSink.value, "findDelegatedTaskByChildThread")
      : undefined;
    if (
      cachedBeforeLookup?.isSubagent !== false &&
      !state.checkedNonChildThreads.has(input.threadId) &&
      findByChild !== undefined
    ) {
      const hydrated = yield* findByChild(input.threadId).pipe(Effect.orElseSucceed(() => null));
      const concurrentKey = state.byThreadId.get(input.threadId);
      if (concurrentKey !== undefined) {
        const found = state.entries.get(concurrentKey);
        if (found !== undefined) return { entry: found, created: false };
      }
      if (hydrated !== null) {
        yield* hydrateDelegatedTask(hydrated);
        const hydratedKey = state.byThreadId.get(input.threadId);
        if (hydratedKey !== undefined) {
          const found = state.entries.get(hydratedKey);
          if (found !== undefined) return { entry: found, created: false };
        }
      } else {
        setBoundedLru(state.checkedNonChildThreads, input.threadId, true, MAX_THREAD_META);
      }
    }
    // Threads created before this server started, or evicted from the cache, are only in the store.
    if (!state.threadMeta.has(input.threadId) && Option.isSome(projectionStore)) {
      const stored = yield* projectionStore.value
        .findThread(input.threadId)
        .pipe(Effect.orElseSucceed(() => null));
      if (stored !== null && !state.threadMeta.has(input.threadId)) {
        const cachedProject = state.projectInfo.get(stored.projectId);
        const freshProject =
          cachedProject !== undefined &&
          input.nowMs - cachedProject.fetchedAtMs < PROJECT_NAME_CACHE_TTL_MS
            ? cachedProject
            : null;
        setBoundedLru(
          state.threadMeta,
          input.threadId,
          threadMetadataFrom(stored, undefined, freshProject),
          MAX_THREAD_META,
        );
      }
    }
    const meta = state.threadMeta.get(input.threadId);
    if (
      meta !== undefined &&
      (meta.projectName === null ||
        meta.cwd === null ||
        shouldRefreshProjectInfo(meta.projectId, input.nowMs))
    ) {
      const projectInfo = yield* resolveProjectInfo(meta.projectId, input.nowMs);
      // Read again: an event applied during the lookup may have changed the role, project, or title.
      const latest = state.threadMeta.get(input.threadId);
      if (latest !== undefined && latest.projectId === meta.projectId && projectInfo !== null) {
        setBoundedLru(
          state.threadMeta,
          input.threadId,
          {
            ...latest,
            projectName: projectInfo.title,
            cwd: latest.worktreePath ?? projectInfo.workspaceRoot,
          },
          MAX_THREAD_META,
        );
      }
    }
    const concurrent = lookupExistingEntry(state, input);
    if (concurrent !== undefined) return { entry: concurrent, created: false };
    const rootEntry = createDefaultThreadEntry(
      state,
      input.threadId,
      input.nowMs,
      state.threadMeta.get(input.threadId),
    );
    return { entry: rootEntry, created: true };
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
    const prepared = prepareSubagentUpdate(state, subagent, nowMs, source);
    if (prepared === null) return;
    const resolvedProject =
      prepared.projectIdToResolve !== undefined
        ? yield* resolveProjectInfo(prepared.projectIdToResolve, nowMs)
        : null;
    const projectName = prepared.projectName ?? resolvedProject?.title ?? null;
    const result = finishSubagentUpdate(
      state,
      prepared,
      projectName,
      seed,
      resolvedProject?.workspaceRoot ?? null,
    );
    yield* commitEntry(result.previous, result.next, result.removedKeys);
  });

  const handleProviderThreadUpdated = Effect.fnUntraced(function* (
    threadId: ThreadId,
    providerThread: OrchestrationV2ProviderThread,
    nowMs: number,
  ) {
    const eventUpdatedAtMs = DateTime.toEpochMillis(providerThread.updatedAt);
    const nativeId = providerThread.nativeThreadRef?.nativeId ?? null;
    const prevVersion = state.providerThreadVersions.get(providerThread.id);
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
      state.providerThreadVersions,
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
    state.byProviderThread.set(providerThread.id, entry.key);
    const nativeSessionId = nativeId ?? entry.nativeSessionId;
    const sessionInfo =
      providerThread.providerSessionId !== null
        ? state.sessionMeta.get(providerThread.providerSessionId)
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
    state.byProviderThread.set(providerTurn.providerThreadId, entry.key);
    if (providerTurn.status !== "pending") {
      const removedThread = state.awaitingAdmissionThreads.delete(threadId);
      const removedChild =
        entry.childThreadId !== null && state.awaitingAdmissionThreads.delete(entry.childThreadId);
      if (removedThread || removedChild) state.admissionGeneration += 1;
    }
    const usage = tokenUsageFromProviderTurn(providerTurn);
    const phase = mapProviderTurnStatusToPhase(
      providerTurn.status,
      entry.phase,
      entry.pendingActions.length > 0,
    );
    const isTerminal = !isSubagentActivityPhaseActive(phase);
    if (isTerminal) {
      state.activeToolsByKey.delete(entry.key);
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
      markParentAssistantText(state, message.threadId, message.runId);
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
    const decision = beginTurnItemUpdate(state, item, nowMs, source);
    if (decision.kind === "ignore") return;
    if (decision.kind === "commit") {
      yield* commitEntry(decision.previous, decision.next);
      return;
    }
    const { entry, created } = yield* resolveOrCreateEntry({
      threadId: item.threadId,
      nodeId: item.nodeId,
      providerThreadId: item.providerThreadId,
      nowMs,
    });
    const next = reduceTurnItemOnEntry(state, entry, item, decision.itemUpdatedAtMs, nowMs);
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
    const prevVersion = state.requestVersions.get(request.id);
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
      state.requestVersions,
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
      const hint = state.requestSummaryHints.get(request.id);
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
      state.requestSummaryHints.delete(request.id);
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
      const prevRun = state.runVersions.get(runId);
      setBoundedLru(
        state.runVersions,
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
    state.activeToolsByKey.delete(entry.key);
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

  const syncOwnedNativeSubagents = Effect.fnUntraced(function* (
    owningThreadId: ThreadId,
    cwd: string | null,
    projectName: string | null,
    nowMs: number,
  ) {
    const candidates = [...state.entries.values()].filter(
      (candidate) =>
        candidate.owningThreadId === owningThreadId &&
        candidate.origin !== "root" &&
        candidate.childThreadId === null &&
        (candidate.cwd !== cwd || candidate.projectName !== projectName),
    );
    for (const candidate of candidates) {
      yield* commitEntry(candidate, {
        ...withoutSupersedes(candidate),
        cwd,
        projectName,
        updatedAtMs: Math.max(nowMs, candidate.updatedAtMs),
      });
    }
  });

  /** Caches thread metadata in a bounded LRU and updates any existing active entry without spawning phantom idle entries. */
  const handleThreadMetadata = Effect.fnUntraced(function* (
    thread: OrchestrationV2AppThread,
    nowMs: number,
  ) {
    const prevMeta = state.threadMeta.get(thread.id);
    const projectChanged = prevMeta !== undefined && prevMeta.projectId !== thread.projectId;
    const projectInfo = yield* resolveProjectInfo(thread.projectId, nowMs, {
      force: projectChanged,
    });
    const cached = threadMetadataFrom(thread, prevMeta, projectInfo);
    const { isSubagent, origin, effort, updatedAtMs } = cached;
    setBoundedLru(state.threadMeta, thread.id, cached, MAX_THREAD_META);
    if (isSubagent) {
      state.checkedNonChildThreads.delete(thread.id);
    }

    const existingKey = state.byThreadId.get(thread.id) ?? thread.id;
    const existing = state.entries.get(existingKey);
    if (existing === undefined) {
      yield* syncOwnedNativeSubagents(thread.id, cached.cwd, cached.projectName, nowMs);
      return;
    }
    const promotedFromRoot = isSubagent && existing.origin === "root";
    const nextCwd =
      thread.worktreePath ?? projectInfo?.workspaceRoot ?? (projectChanged ? null : existing.cwd);
    const nextProjectName = projectInfo?.title ?? (projectChanged ? null : existing.projectName);
    const next: SubagentTelemetryEntry = {
      ...withChiefOfStaffScope(withoutSupersedes(existing), thread.chiefOfStaffScope),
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
      cwd: nextCwd,
      projectName: nextProjectName,
      updatedAtMs: Math.max(nowMs, updatedAtMs),
    };
    state.byThreadId.set(thread.id, next.key);
    yield* commitEntry(existing, next);
    if (nextCwd !== existing.cwd || nextProjectName !== existing.projectName) {
      yield* syncOwnedNativeSubagents(thread.id, nextCwd, nextProjectName, nowMs);
    }
  });

  /** Applies only the role: a tracked entry keeps the model and title its current run reported. */
  const handleChiefOfStaffUpdated = Effect.fnUntraced(function* (
    thread: OrchestrationV2AppThread,
    nowMs: number,
  ) {
    const scope = thread.chiefOfStaffScope;
    // The event carries the whole thread, so an uncached one needs no store read.
    const cachedProject = state.projectInfo.get(thread.projectId);
    const freshProject =
      cachedProject !== undefined && nowMs - cachedProject.fetchedAtMs < PROJECT_NAME_CACHE_TTL_MS
        ? cachedProject
        : null;
    const meta =
      state.threadMeta.get(thread.id) ?? threadMetadataFrom(thread, undefined, freshProject);
    setBoundedLru(state.threadMeta, thread.id, withChiefOfStaffScope(meta, scope), MAX_THREAD_META);

    const existing = state.entries.get(state.byThreadId.get(thread.id) ?? thread.id);
    if (existing === undefined || existing.chiefOfStaffScope === scope) return;
    yield* commitEntry(existing, {
      ...withChiefOfStaffScope(withoutSupersedes(existing), scope),
      updatedAtMs: Math.max(nowMs, existing.updatedAtMs),
    });
  });

  const hydrateDelegatedTask = Effect.fnUntraced(function* (
    hydrated: ProjectionStore.HydratedDelegatedTask,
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
      setBoundedLru(state.waveTeams, waveId, { threadId: event.threadId, name }, MAX_WAVE_TRACKERS);
    } else if (!state.waveTeams.delete(waveId)) {
      return;
    }

    const entry = state.entries.get(state.byThreadId.get(event.threadId) ?? event.threadId);
    if (entry?.origin !== "root") return;
    const nextTeam = [...state.waveTeams.values()].findLast(
      (wave) => wave.threadId === event.threadId,
    );
    const { rosterName: previousName, ...rest } = withoutSupersedes(entry);
    if (nextTeam?.name === previousName) return;
    yield* commitEntry(entry, {
      ...rest,
      ...(nextTeam === undefined ? {} : { rosterName: nextTeam.name }),
      updatedAtMs: Math.max(entry.updatedAtMs, DateTime.toEpochMillis(event.occurredAt)),
    });
  });

  const handleCommandOutputDelta = Effect.fnUntraced(function* (threadId: ThreadId, nowMs: number) {
    const key = state.byThreadId.get(threadId) ?? threadId;
    const entry = state.entries.get(key);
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
      if (state.deletedThreadIds.has(input.threadId)) return Effect.void;
      const event = input.event;
      switch (event.type) {
        case "command_output.delta":
          return handleCommandOutputDelta(event.threadId, nowMs);
        case "app_thread.created":
          return handleThreadMetadata(event.appThread, nowMs);
        case "provider_session.updated":
          return Effect.sync(() => {
            setBoundedLru(
              state.sessionMeta,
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
        if (event.payload.deletedAt === null) state.deletedThreadIds.delete(event.threadId);
        return handleThreadMetadata(event.payload, nowMs);
      }
      if (event.type !== "thread.deleted" && state.deletedThreadIds.has(event.threadId)) {
        return Effect.void;
      }
      switch (event.type) {
        case "wave.created":
        case "wave.settled":
          return syncWaveTeam(event);
        case "thread.metadata-updated":
        case "thread.model-selection-updated":
          return handleThreadMetadata(event.payload, nowMs);
        case "thread.chief-of-staff-updated":
          return handleChiefOfStaffUpdated(event.payload, nowMs);
        case "thread.deleted": {
          setBoundedLru(state.deletedThreadIds, event.threadId, occurredAtMs, MAX_THREAD_META);
          state.threadRunOwners.delete(event.threadId);
          state.threadMeta.delete(event.threadId);
          state.checkedNonChildThreads.delete(event.threadId);
          const removedAdmission = state.awaitingAdmissionThreads.delete(event.threadId);
          if (removedAdmission) state.admissionGeneration += 1;
          const key = state.byThreadId.get(event.threadId);
          const refresh =
            state.awaitingAdmissionThreads.size > 0 ? pokeAdmissionRefresh(true) : Effect.void;
          if (key === undefined || !state.entries.has(key)) return refresh;
          state.entries.delete(key);
          purgeIndexesForKey(state, key);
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
            const prevRun = state.runVersions.get(run.id);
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
              state.runVersions,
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
            const currentOwner = state.threadRunOwners.get(run.threadId);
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
                state.threadRunOwners,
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

            // Refresh project metadata BEFORE reading the live entry so concurrent provider events
            // arriving during the async ProjectStore.getShell lookup are never overwritten.
            const preRunMeta = state.threadMeta.get(run.threadId);
            if (preRunMeta !== undefined && shouldRefreshProjectInfo(preRunMeta.projectId, nowMs)) {
              yield* resolveProjectInfo(preRunMeta.projectId, nowMs);
            }

            const { entry, created } = yield* resolveOrCreateEntry({
              threadId: run.threadId,
              nowMs,
            });
            // Always reconcile against the latest cached project info (even when another thread
            // refreshed the project TTL first), preserving explicit worktree paths and overwriting
            // any provisional session cwd once authoritative workspaceRoot is known.
            let refreshedProjectName = entry.projectName;
            let refreshedCwd = entry.cwd;
            const latestMeta = state.threadMeta.get(run.threadId);
            const cachedProject =
              latestMeta !== undefined ? state.projectInfo.get(latestMeta.projectId) : undefined;
            if (latestMeta !== undefined && cachedProject !== undefined) {
              const authoritativeCwd = latestMeta.worktreePath ?? cachedProject.workspaceRoot;
              refreshedProjectName = cachedProject.title;
              refreshedCwd = authoritativeCwd;
              if (
                latestMeta.projectName !== cachedProject.title ||
                latestMeta.cwd !== authoritativeCwd
              ) {
                setBoundedLru(
                  state.threadMeta,
                  run.threadId,
                  {
                    ...latestMeta,
                    projectName: cachedProject.title,
                    cwd: authoritativeCwd,
                  },
                  MAX_THREAD_META,
                );
              }
            }
            if (run.status === "starting") {
              if (run.delegatedAdmissionLimit !== undefined) {
                yield* pokeAdmissionRefresh(true);
              }
            } else {
              const removedAdmission = state.awaitingAdmissionThreads.delete(run.threadId);
              if (removedAdmission) state.admissionGeneration += 1;
              if (
                run.status !== "running" &&
                run.status !== "preparing" &&
                state.awaitingAdmissionThreads.size > 0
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
              state.activeToolsByKey.delete(entry.key);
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
              cwd: refreshedCwd,
              projectName: refreshedProjectName,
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
            if (refreshedCwd !== entry.cwd || refreshedProjectName !== entry.projectName) {
              yield* syncOwnedNativeSubagents(
                run.threadId,
                refreshedCwd,
                refreshedProjectName,
                nowMs,
              );
            }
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
        case "provider-session.attached":
        case "provider-session.updated": {
          return Effect.gen(function* () {
            const session = event.payload;
            setBoundedLru(
              state.sessionMeta,
              session.id,
              {
                cwd: session.cwd,
                model: session.model,
              },
              MAX_SESSION_META,
            );
            const metaBefore = state.threadMeta.get(event.threadId);
            if (
              metaBefore !== undefined &&
              metaBefore.worktreePath === null &&
              shouldRefreshProjectInfo(metaBefore.projectId, nowMs)
            ) {
              yield* resolveProjectInfo(metaBefore.projectId, nowMs);
            }
            // Re-read entry after any async project lookup so concurrent events are preserved.
            const existingKey = state.byThreadId.get(event.threadId) ?? event.threadId;
            const existing = state.entries.get(existingKey);
            if (existing === undefined) return;
            const latestMeta = state.threadMeta.get(event.threadId);
            const cachedProject =
              latestMeta !== undefined ? state.projectInfo.get(latestMeta.projectId) : undefined;
            const authoritativeCwd =
              latestMeta?.worktreePath ?? cachedProject?.workspaceRoot ?? latestMeta?.cwd ?? null;
            const nextCwd = authoritativeCwd ?? existing.cwd ?? session.cwd;
            const nextProjectName = cachedProject?.title ?? existing.projectName;
            const nextModel = existing.model ?? session.model;
            if (latestMeta !== undefined && cachedProject !== undefined) {
              const reconciledCwd = latestMeta.worktreePath ?? cachedProject.workspaceRoot;
              if (
                latestMeta.projectName !== cachedProject.title ||
                latestMeta.cwd !== reconciledCwd
              ) {
                setBoundedLru(
                  state.threadMeta,
                  event.threadId,
                  {
                    ...latestMeta,
                    projectName: cachedProject.title,
                    cwd: reconciledCwd,
                  },
                  MAX_THREAD_META,
                );
              }
            }
            if (
              nextCwd === existing.cwd &&
              nextProjectName === existing.projectName &&
              nextModel === existing.model
            ) {
              return;
            }
            yield* commitEntry(existing, {
              ...withoutSupersedes(existing),
              cwd: nextCwd,
              projectName: nextProjectName,
              model: nextModel,
              updatedAtMs: Math.max(nowMs, existing.updatedAtMs),
            });
            if (nextCwd !== existing.cwd || nextProjectName !== existing.projectName) {
              yield* syncOwnedNativeSubagents(event.threadId, nextCwd, nextProjectName, nowMs);
            }
          });
        }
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
      const active = [...state.entries.values()].filter((entry) =>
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
          state.entries.has(entry.key) &&
          !open.has(ownerSubagentKey(entry.owningThreadId, entry.subagentId)) &&
          (entry.childThreadId !== null || entry.pendingActions.length === 0),
      );
      for (const entry of dropped) {
        state.entries.delete(entry.key);
        purgeIndexesForKey(state, entry.key);
        if (entry.childThreadId !== null)
          state.awaitingAdmissionThreads.delete(entry.childThreadId);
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
      if (state.entries.size > 0) yield* pokeAdmissionRefresh(true);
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
        const generation = state.admissionGeneration;
        if (
          !state.admissionRefreshPending &&
          state.awaitingAdmissionThreads.size === 0 &&
          !hasStartingAppOwnedEntry(state)
        ) {
          return;
        }
        state.admissionRefreshPending = false;
        const fetched = yield* outbox.listThreadsAwaitingDelegatedAdmission.pipe(Effect.option);
        if (Option.isNone(fetched)) return;
        // A newer run event or deletion invalidated this read before it resolved; retry once.
        if (state.admissionGeneration !== generation) continue;
        const nextWaiting = new Set(fetched.value);
        const changed = new Set<ThreadId>();
        for (const threadId of state.awaitingAdmissionThreads) {
          if (!nextWaiting.has(threadId)) changed.add(threadId);
        }
        for (const threadId of nextWaiting) {
          if (!state.awaitingAdmissionThreads.has(threadId)) changed.add(threadId);
        }
        state.awaitingAdmissionThreads = nextWaiting;
        if (changed.size === 0) return;
        const nowMs = yield* Clock.currentTimeMillis;
        for (const threadId of changed) {
          const key = state.byThreadId.get(threadId) ?? threadId;
          const existing = state.entries.get(key);
          if (existing === undefined) continue;
          const updated = applyAdmissionState(state, existing);
          if (updated === existing) continue;
          yield* commitEntry(existing, {
            ...updated,
            updatedAtMs: Math.max(nowMs, existing.updatedAtMs),
          });
        }
        return;
      }
    });
    if (state.entries.size > 0) {
      state.admissionRefreshPending = true;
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
      [...state.entries.values()].filter((entry) => matchesFilter(entry, input?.parentThreadId)),
    );

  const getOverlayForThread: SubagentActivityHubShape["getOverlayForThread"] = (threadId) =>
    Effect.sync(() => {
      const result = new Map<string, SubagentTelemetryEntry>();
      for (const entry of state.entries.values()) {
        if (entry.owningThreadId !== threadId && entry.parentThreadId !== threadId) continue;
        if (entry.origin === "root") continue;
        result.set(entry.subagentId, entry);
        result.set(entry.key, entry);
      }
      return result;
    });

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
