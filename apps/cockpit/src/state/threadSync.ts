import type {
  WireOrchestrationV2ApprovalRequestTurnItem,
  WireOrchestrationV2DomainEvent,
  WireOrchestrationV2PlanStep,
  WireOrchestrationV2ProjectedTurnItem,
  WireOrchestrationV2RawThreadSnapshotStreamItem,
  WireOrchestrationV2RawThreadStreamItem,
  WireOrchestrationV2Run,
  WireOrchestrationV2RuntimeRequest,
  WireOrchestrationV2SecretRequestTurnItem,
  WireOrchestrationV2Subagent,
  WireOrchestrationV2ThreadHistoryPage,
  WireOrchestrationV2ThreadProjection,
  WireOrchestrationV2TurnItem,
  WireOrchestrationV2UserInputRequestTurnItem,
} from "@hobotnica/contracts/cockpitWireTypes";

import { restoreSnapshotBodies } from "@hobotnica/shared/orchestrationV2DedupedBodies";
import { ACTIVE_RUN_STATUSES } from "@hobotnica/shared/wireConstants";
import { expandThreadIds, INVALID_THREAD_IDS } from "../wire/threadIds.ts";
import {
  applyOrchestrationV2ProjectionEvent,
  getProjectionTurnItemTypeKey,
} from "./orchestrationV2Projection.ts";
import { compareIsoTimestamps } from "./valueHelpers.ts";

export interface ActiveThreadState {
  readonly threadId: string | null;
  readonly snapshotGeneration: number;
  readonly lastSequence: number | null;
  readonly synchronized: boolean;
  /**
   * The projection came from the warm cache and has not caught up yet, so requests it shows as
   * pending may already be answered. Cleared by the next `synchronized` frame.
   */
  readonly warming?: boolean;
  readonly projection: WireOrchestrationV2ThreadProjection | null;
  readonly historyCursor: string | null;
  readonly hasMoreHistory: boolean;
  readonly latestLocalTurnOrdinal: number | null;
  readonly loadingOlderHistory: boolean;
  readonly expandedDeferredWorkAnchors: Readonly<Record<string, boolean>>;
  readonly loadingDeferredWorkCursors: Readonly<Record<string, boolean>>;
  readonly error: string | null;
  readonly unavailable: boolean;
}

export interface StickyTodoPlan {
  readonly planId: string;
  readonly runId: string | null;
  readonly steps: ReadonlyArray<WireOrchestrationV2PlanStep>;
  readonly explanation?: string;
  readonly completed: number;
  readonly running: number;
  readonly failed: number;
  readonly skipped: number;
  readonly total: number;
  readonly activeSteps: ReadonlyArray<WireOrchestrationV2PlanStep>;
  readonly nextPendingStep: WireOrchestrationV2PlanStep | null;
  readonly currentStep: string | null;
  readonly overallState: "running" | "completed" | "failed" | "paused" | "pending";
  readonly isFromActiveRun: boolean;
  readonly isFromEarlierTurn: boolean;
  readonly summaryLabel: string;
}

export type ThreadPendingOperatorAction =
  | {
      readonly kind: "approval";
      readonly id: string;
      readonly requestId: string;
      readonly runtimeRequest: WireOrchestrationV2RuntimeRequest;
      readonly item: WireOrchestrationV2ApprovalRequestTurnItem | null;
    }
  | {
      readonly kind: "question";
      readonly id: string;
      readonly requestId: string;
      readonly runtimeRequest: WireOrchestrationV2RuntimeRequest;
      readonly item: WireOrchestrationV2UserInputRequestTurnItem | null;
    }
  | {
      readonly kind: "secret";
      readonly id: string;
      readonly turnItemId: string;
      readonly item: WireOrchestrationV2SecretRequestTurnItem;
    };

/**
 * Context-window occupancy (usedTokens, percent, token split) plus last-turn and session meters.
 * Last-turn fields come from the newest provider turn; `cost` is the provider's session total.
 */
export interface ThreadContextWindowUsage {
  readonly usedTokens: number;
  readonly maxTokens: number | null;
  readonly percent: number | null;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cachedInputTokens?: number;
  readonly autoCompactThreshold?: number;
  /** When the provider's prompt cache for the newest turn lapses (ISO time). */
  readonly promptCacheExpiresAt?: string | null;
  /** Session cost the provider reported, in its own currency units. */
  readonly cost?: number | null;
  readonly lastTurnDurationMs?: number | null;
  /** Reasoning tokens spent by the newest turn. */
  readonly reasoningTokens?: number | null;
  /** Prompt-cache write tokens spent by the newest turn. */
  readonly cacheWriteTokens?: number | null;
}

type ProviderTurn = WireOrchestrationV2ThreadProjection["providerTurns"][number];

function selectLatestUsageTurn(
  projection: WireOrchestrationV2ThreadProjection,
): ProviderTurn | null {
  let latest: ProviderTurn | null = null;
  for (const turn of projection.providerTurns) {
    if (turn.tokenUsage === undefined && turn.turnTokenUsage === undefined) continue;
    if (latest === null || turn.ordinal >= latest.ordinal) latest = turn;
  }
  return latest;
}

function selectTurnMeters(
  turn: ProviderTurn | null,
  costAmount: number | undefined,
): Pick<
  ThreadContextWindowUsage,
  "promptCacheExpiresAt" | "cost" | "lastTurnDurationMs" | "reasoningTokens" | "cacheWriteTokens"
> {
  const startedMs = turn?.startedAt ? Date.parse(turn.startedAt) : Number.NaN;
  const completedMs = turn?.completedAt ? Date.parse(turn.completedAt) : Number.NaN;
  const durationMs = completedMs - startedMs;
  const promptCacheExpiresAt = turn?.tokenUsage?.promptCacheExpiresAt;
  const reasoningTokens =
    turn?.turnTokenUsage?.reasoningTokens ?? turn?.tokenUsage?.reasoningOutputTokens;
  const cacheWriteTokens = turn?.turnTokenUsage?.cacheCreationTokens;
  // Absent meters stay absent so callers can tell "not reported" from a reported zero.
  return {
    ...(promptCacheExpiresAt === undefined ? {} : { promptCacheExpiresAt }),
    ...(costAmount === undefined ? {} : { cost: costAmount }),
    ...(Number.isFinite(durationMs) && durationMs >= 0 ? { lastTurnDurationMs: durationMs } : {}),
    ...(reasoningTokens === undefined ? {} : { reasoningTokens }),
    ...(cacheWriteTokens === undefined ? {} : { cacheWriteTokens }),
  };
}

const KNOWN_TURN_ITEM_TYPES = {
  notification: true,
  user_message: true,
  assistant_message: true,
  reasoning: true,
  proposed_plan: true,
  todo_list: true,
  user_input_request: true,
  file_change: true,
  command_execution: true,
  file_search: true,
  web_search: true,
  approval_request: true,
  run_interrupt_request: true,
  run_interrupt_result: true,
  system_notice: true,
  error: true,
  compaction: true,
  handoff: true,
  fork: true,
  thread_created: true,
  secret_request: true,
  link_request: true,
  feedback_request: true,
  subagent: true,
  dynamic_tool: true,
} satisfies Record<WireOrchestrationV2TurnItem["type"], true>;

const KNOWN_DOMAIN_EVENT_TYPES = {
  "thread.created": true,
  "thread.deleted": true,
  "thread.settled": true,
  "thread.unsettled": true,
  "thread.snoozed": true,
  "thread.unsnoozed": true,
  "thread.pinned": true,
  "thread.auto-settle-set": true,
  "thread.unpinned": true,
  "thread.pin-reordered": true,
  "thread.active-reordered": true,
  "thread.tags-updated": true,
  "thread.visited": true,
  "thread.marked-unread": true,
  "thread.metadata-updated": true,
  "thread.pull-request-synced": true,
  "thread.issue-synced": true,
  "thread.runtime-mode-updated": true,
  "thread.interaction-mode-updated": true,
  "thread.model-selection-updated": true,
  "thread.provider-switched": true,
  "thread.guest-share-updated": true,
  "thread.pull-request-link-updated": true,
  "thread.visit-recorded": true,
  "run.created": true,
  "run.updated": true,
  "run.checkpoint.updated": true,
  "run.workspace-artifact.updated": true,
  "thread.checkpoint-operation.updated": true,
  "thread.worktree-cleanup.updated": true,
  "run.background-work-cancelled": true,
  "run.output-submitted": true,
  "run-attempt.created": true,
  "run-attempt.updated": true,
  "node.updated": true,
  "subagent.updated": true,
  "delegated_task.paused": true,
  "wake-group.updated": true,
  "wave.created": true,
  "wave.synthesis.updated": true,
  "wave.member.launched": true,
  "wave.member.settled": true,
  "wave.settled": true,
  "wave.stopping": true,
  "provider-session.attached": true,
  "provider-session.updated": true,
  "provider-session.detached": true,
  "provider-thread.updated": true,
  "provider-turn.updated": true,
  "runtime-request.updated": true,
  "message.updated": true,
  "turn-item.updated": true,
  "plan.updated": true,
  "checkpoint-scope.created": true,
  "context-handoff.updated": true,
  "context-transfer.created": true,
  "context-transfer.updated": true,
} satisfies Record<WireOrchestrationV2DomainEvent["type"], true>;

export function createInitialActiveThreadState(): ActiveThreadState {
  return {
    threadId: null,
    snapshotGeneration: 0,
    lastSequence: null,
    synchronized: false,
    projection: null,
    historyCursor: null,
    hasMoreHistory: false,
    latestLocalTurnOrdinal: null,
    loadingOlderHistory: false,
    expandedDeferredWorkAnchors: {},
    loadingDeferredWorkCursors: {},
    error: null,
    unavailable: false,
  };
}

export function selectActiveThreadState(
  state: ActiveThreadState,
  threadId: string | null,
): ActiveThreadState {
  return {
    threadId,
    snapshotGeneration: state.snapshotGeneration + 1,
    lastSequence: null,
    synchronized: false,
    projection: null,
    historyCursor: null,
    hasMoreHistory: false,
    latestLocalTurnOrdinal: null,
    loadingOlderHistory: false,
    expandedDeferredWorkAnchors: {},
    loadingDeferredWorkCursors: {},
    error: null,
    unavailable: false,
  };
}

function isKnownTurnItem(item: unknown): item is WireOrchestrationV2TurnItem {
  return (
    typeof item === "object" &&
    item !== null &&
    "type" in item &&
    typeof item.type === "string" &&
    Object.hasOwn(KNOWN_TURN_ITEM_TYPES, item.type)
  );
}

function isKnownDomainEvent(
  event: Extract<WireOrchestrationV2RawThreadStreamItem, { kind: "event" }>["event"],
): event is WireOrchestrationV2DomainEvent {
  return (
    Object.hasOwn(KNOWN_DOMAIN_EVENT_TYPES, event.type) &&
    (event.type !== "turn-item.updated" || isKnownTurnItem(event.payload))
  );
}

function normalizeSnapshotProjection(
  rawProjection: WireOrchestrationV2RawThreadSnapshotStreamItem["projection"],
  turnItemsOmitLocalVisible?: true,
): WireOrchestrationV2ThreadProjection {
  const rawTurnItems = (rawProjection.turnItems ?? []).filter(isKnownTurnItem);
  const rawVisible = (rawProjection.visibleTurnItems ?? []).filter(
    (row): row is WireOrchestrationV2ProjectedTurnItem => isKnownTurnItem(row.item),
  );
  const turnItems = turnItemsOmitLocalVisible
    ? [
        ...rawVisible
          .filter(
            (row) => row.visibility === "local" || row.sourceThreadId === rawProjection.thread.id,
          )
          .map((row) => row.item),
        ...rawTurnItems,
      ]
    : rawTurnItems;
  const normalized: WireOrchestrationV2ThreadProjection = {
    ...rawProjection,
    turnItems,
    visibleTurnItems: rawVisible.map((row, position) =>
      row.position === position ? row : { ...row, position },
    ),
  };
  return restoreSnapshotBodies(normalized);
}

function rowIdentity(
  row: Pick<WireOrchestrationV2ProjectedTurnItem, "sourceThreadId" | "sourceItemId">,
): string {
  return `${row.sourceThreadId}:${row.sourceItemId}`;
}

function renumberRows(
  rows: ReadonlyArray<WireOrchestrationV2ProjectedTurnItem>,
): ReadonlyArray<WireOrchestrationV2ProjectedTurnItem> {
  return rows.map((row, position) => (row.position === position ? row : { ...row, position }));
}

function mergeLocalTurnItems(
  existing: ReadonlyArray<WireOrchestrationV2TurnItem>,
  incomingRows: ReadonlyArray<WireOrchestrationV2ProjectedTurnItem>,
  threadId: string,
  overwriteExisting: boolean,
): ReadonlyArray<WireOrchestrationV2TurnItem> {
  const byId = new Map<string, WireOrchestrationV2TurnItem>();
  for (const item of existing) {
    byId.set(item.id, item);
  }
  for (const row of incomingRows) {
    if (row.visibility !== "local" && row.sourceThreadId !== threadId) continue;
    if (overwriteExisting || !byId.has(row.item.id)) {
      byId.set(row.item.id, row.item);
    }
  }
  return [...byId.values()];
}

function mergeSubagents(
  existing: ReadonlyArray<WireOrchestrationV2Subagent>,
  incoming: ReadonlyArray<WireOrchestrationV2Subagent> | undefined,
): ReadonlyArray<WireOrchestrationV2Subagent> {
  if (!incoming || incoming.length === 0) return existing;
  const byId = new Map<string, WireOrchestrationV2Subagent>();
  for (const subagent of existing) {
    byId.set(subagent.id, subagent);
  }
  for (const subagent of incoming) {
    if (!byId.has(subagent.id)) {
      byId.set(subagent.id, subagent);
    }
  }
  return [...byId.values()];
}

export function applyThreadStreamItem(
  state: ActiveThreadState,
  threadId: string,
  item: WireOrchestrationV2RawThreadStreamItem,
): ActiveThreadState {
  if (state.threadId !== threadId) return state;

  if (state.error === INVALID_THREAD_IDS && item.kind !== "snapshot") return state;
  if (item.kind === "synchronized") {
    const { warming: _warming, ...caughtUp } = state;
    return { ...caughtUp, synchronized: true, error: null };
  }

  if (item.kind === "run-ledger") {
    if (state.projection === null) return state;
    return {
      ...state,
      projection: {
        ...state.projection,
        runLedger: item.runLedger,
        waveRunLedgers: item.waveRunLedgers,
      },
    };
  }

  if (item.kind === "unknown-event") {
    const nextSequence = Math.max(state.lastSequence ?? 0, item.sequence);
    return nextSequence === state.lastSequence ? state : { ...state, lastSequence: nextSequence };
  }

  if (item.kind === "snapshot") {
    if ("ids" in item) {
      try {
        item = expandThreadIds(item);
      } catch {
        return { ...state, synchronized: false, lastSequence: null, error: INVALID_THREAD_IDS };
      }
    }
    const projection = normalizeSnapshotProjection(item.projection, item.turnItemsOmitLocalVisible);
    const next = {
      ...state,
      snapshotGeneration: state.snapshotGeneration + 1,
      lastSequence: item.snapshotSequence,
      projection,
      historyCursor: item.historyCursor ?? null,
      hasMoreHistory: item.hasMoreHistory ?? false,
      latestLocalTurnOrdinal: item.latestLocalTurnOrdinal ?? null,
      loadingOlderHistory: false,
      expandedDeferredWorkAnchors: {},
      loadingDeferredWorkCursors: {},
      error: null,
      unavailable: false,
    };
    const previous = state.projection;
    const first = projection.visibleTurnItems[0];
    if (
      previous === null ||
      state.lastSequence === null ||
      previous.thread.id !== projection.thread.id ||
      !next.hasMoreHistory ||
      first === undefined ||
      item.snapshotSequence < state.lastSequence ||
      (state.latestLocalTurnOrdinal !== null &&
        item.latestLocalTurnOrdinal !== undefined &&
        (item.latestLocalTurnOrdinal ?? -1) < state.latestLocalTurnOrdinal)
    ) {
      return next;
    }

    // Positions are renumbered on the wire. A shared first row proves where the windows join.
    const boundary = rowIdentity(first);
    const boundaryIndex = previous.visibleTurnItems.findIndex(
      (row) => rowIdentity(row) === boundary && row.item.ordinal === first.item.ordinal,
    );
    if (boundaryIndex <= 0) return next;
    const olderRows = previous.visibleTurnItems.slice(0, boundaryIndex);
    const previousRunStatuses = new Map(previous.runs.map((run) => [run.id, run.status]));
    const runStatuses = new Map(projection.runs.map((run) => [run.id, run.status]));
    if (
      olderRows.some(({ item, visibility }) => {
        if (
          item.status === "idle" ||
          item.status === "pending" ||
          item.status === "running" ||
          item.status === "waiting"
        ) {
          return true;
        }
        if (item.runId === null) return false;
        const previousStatus = previousRunStatuses.get(item.runId);
        const status = runStatuses.get(item.runId);
        return (
          previousStatus !== status ||
          previousStatus === "queued" ||
          (previousStatus !== undefined &&
            (ACTIVE_RUN_STATUSES as ReadonlyArray<string>).includes(previousStatus)) ||
          (visibility === "local" && status === "rolled_back")
        );
      })
    ) {
      return next;
    }
    const subagentIds = new Set(
      olderRows.flatMap(({ item }) => (item.type === "subagent" ? [item.subagentId] : [])),
    );
    return mergeOlderHistoryPage(next, next.snapshotGeneration, {
      snapshotSequence: item.snapshotSequence,
      items: olderRows,
      subagents: previous.subagents.filter((subagent) => subagentIds.has(subagent.id)),
      nextCursor: state.historyCursor,
      hasMoreHistory: state.hasMoreHistory,
    });
  }

  if (item.kind === "event") {
    if (state.lastSequence !== null && item.sequence <= state.lastSequence) {
      return state;
    }
    if (!isKnownDomainEvent(item.event)) {
      return { ...state, lastSequence: item.sequence };
    }
    const nextProjection = applyOrchestrationV2ProjectionEvent(state.projection, item.event, {
      partialTimeline: state.hasMoreHistory,
      latestLocalTurnOrdinal: state.latestLocalTurnOrdinal,
    });
    return {
      ...state,
      lastSequence: item.sequence,
      projection: nextProjection,
    };
  }

  return state;
}

export function mergeOlderHistoryPage(
  state: ActiveThreadState,
  expectedGeneration: number,
  page: WireOrchestrationV2ThreadHistoryPage,
): ActiveThreadState {
  if (state.snapshotGeneration !== expectedGeneration || state.projection === null) {
    return state;
  }

  const existingRows = state.projection.visibleTurnItems;
  const existingKeys = new Set<string>(existingRows.map(rowIdentity));
  const existingIds = new Set<string>(existingRows.map((row) => row.sourceItemId));
  const prepended: WireOrchestrationV2ProjectedTurnItem[] = [];

  for (const row of page.items) {
    if (!isKnownTurnItem(row.item)) continue;
    const key = rowIdentity(row);
    if (existingKeys.has(key) || existingIds.has(row.sourceItemId)) continue;
    existingKeys.add(key);
    existingIds.add(row.sourceItemId);
    prepended.push(row);
  }

  const visibleTurnItems = renumberRows([...prepended, ...existingRows]);
  const turnItems = mergeLocalTurnItems(
    state.projection.turnItems,
    prepended,
    state.projection.thread.id,
    false,
  );
  const subagents = mergeSubagents(state.projection.subagents, page.subagents);

  return {
    ...state,
    projection: {
      ...state.projection,
      turnItems,
      visibleTurnItems,
      subagents,
    },
    historyCursor: page.nextCursor,
    hasMoreHistory: page.hasMoreHistory,
    loadingOlderHistory: false,
  };
}

function clearOrUpdateDeferredAnchorItem(
  item: WireOrchestrationV2TurnItem,
  page: WireOrchestrationV2ThreadHistoryPage,
): WireOrchestrationV2TurnItem {
  if (item.deferredWork === undefined) return item;
  if (page.hasMoreHistory && page.nextCursor !== null) {
    return {
      ...item,
      deferredWork: {
        ...item.deferredWork,
        cursor: page.nextCursor,
      },
    };
  }
  const { deferredWork: _cleared, ...rest } = item;
  return rest as WireOrchestrationV2TurnItem;
}

export function mergeDeferredWorkPage(
  state: ActiveThreadState,
  expectedGeneration: number,
  anchorItemId: string,
  page: WireOrchestrationV2ThreadHistoryPage,
  requestedCursor?: string,
): ActiveThreadState {
  if (state.snapshotGeneration !== expectedGeneration || state.projection === null) {
    return state;
  }

  const existingRows = state.projection.visibleTurnItems;
  const anchorIndex = existingRows.findIndex((row) => row.sourceItemId === anchorItemId);
  if (anchorIndex === -1) {
    if (requestedCursor !== undefined && requestedCursor in state.loadingDeferredWorkCursors) {
      const { [requestedCursor]: _removed, ...restLoading } = state.loadingDeferredWorkCursors;
      return { ...state, loadingDeferredWorkCursors: restLoading };
    }
    return state;
  }

  const anchorRow = existingRows[anchorIndex]!;
  const updatedAnchorItem = clearOrUpdateDeferredAnchorItem(anchorRow.item, page);
  const updatedAnchorRow: WireOrchestrationV2ProjectedTurnItem = {
    ...anchorRow,
    item: updatedAnchorItem,
  };

  const existingOtherKeys = new Set<string>();
  const existingOtherIds = new Set<string>();
  for (let index = 0; index < existingRows.length; index += 1) {
    if (index === anchorIndex) continue;
    const row = existingRows[index]!;
    existingOtherKeys.add(rowIdentity(row));
    existingOtherIds.add(row.sourceItemId);
  }

  const insertedWork: WireOrchestrationV2ProjectedTurnItem[] = [];
  const seenInserted = new Set<string>([rowIdentity(anchorRow)]);
  const seenInsertedIds = new Set<string>([anchorRow.sourceItemId]);

  for (const row of page.items) {
    if (!isKnownTurnItem(row.item)) continue;
    if (row.sourceItemId === anchorItemId) continue;
    const key = rowIdentity(row);
    if (
      existingOtherKeys.has(key) ||
      existingOtherIds.has(row.sourceItemId) ||
      seenInserted.has(key) ||
      seenInsertedIds.has(row.sourceItemId)
    ) {
      continue;
    }
    seenInserted.add(key);
    seenInsertedIds.add(row.sourceItemId);
    insertedWork.push(row);
  }

  const merged: WireOrchestrationV2ProjectedTurnItem[] = existingRows.map((row, index) =>
    index === anchorIndex ? updatedAnchorRow : row,
  );

  for (const workRow of insertedWork) {
    let firstHigherInSource = -1;
    let lastInSource = -1;
    for (let index = 0; index < merged.length; index += 1) {
      const candidate = merged[index]!;
      if (candidate.sourceThreadId !== workRow.sourceThreadId) continue;
      lastInSource = index;
      if (firstHigherInSource === -1 && candidate.item.ordinal > workRow.item.ordinal) {
        firstHigherInSource = index;
      }
    }
    if (firstHigherInSource !== -1) {
      merged.splice(firstHigherInSource, 0, workRow);
    } else if (lastInSource !== -1) {
      merged.splice(lastInSource + 1, 0, workRow);
    } else {
      const currentAnchorIdx = merged.findIndex((row) => row.sourceItemId === anchorItemId);
      const insertAt =
        currentAnchorIdx === -1
          ? merged.length
          : workRow.item.ordinal < updatedAnchorItem.ordinal
            ? currentAnchorIdx
            : currentAnchorIdx + 1;
      merged.splice(insertAt, 0, workRow);
    }
  }

  const mergedVisible = renumberRows(merged);

  const turnItemsWithAnchor = state.projection.turnItems.map((item) =>
    item.id === updatedAnchorItem.id ? updatedAnchorItem : item,
  );
  const turnItems = mergeLocalTurnItems(
    turnItemsWithAnchor,
    insertedWork,
    state.projection.thread.id,
    false,
  );
  const subagents = mergeSubagents(state.projection.subagents, page.subagents);

  const nextLoading = { ...state.loadingDeferredWorkCursors };
  if (requestedCursor !== undefined) {
    delete nextLoading[requestedCursor];
  }

  const nextExpanded = !page.hasMoreHistory
    ? { ...state.expandedDeferredWorkAnchors, [anchorItemId]: true }
    : state.expandedDeferredWorkAnchors;

  return {
    ...state,
    projection: {
      ...state.projection,
      turnItems,
      visibleTurnItems: mergedVisible,
      subagents,
    },
    expandedDeferredWorkAnchors: nextExpanded,
    loadingDeferredWorkCursors: nextLoading,
  };
}

export interface ExpectedTurnItemRevision {
  readonly updatedAt?: string | null;
  readonly revision?: number | null;
}

export function applyFetchedTurnItem(
  state: ActiveThreadState,
  expectedGeneration: number,
  fetchedItem: WireOrchestrationV2TurnItem,
  expectedItemRevision?: string | null | ExpectedTurnItemRevision,
): ActiveThreadState {
  if (state.snapshotGeneration !== expectedGeneration || state.projection === null) {
    return state;
  }

  const existingLocalItem = state.projection.turnItems.find((item) => item.id === fetchedItem.id);
  const existingVisibleRow = state.projection.visibleTurnItems.find(
    (row) => row.sourceItemId === fetchedItem.id,
  );
  const existingItem = existingLocalItem ?? existingVisibleRow?.item;

  const expectedUpdatedAt =
    typeof expectedItemRevision === "string"
      ? expectedItemRevision
      : (expectedItemRevision?.updatedAt ?? null);
  const expectedRevision =
    typeof expectedItemRevision === "object" && expectedItemRevision !== null
      ? (expectedItemRevision.revision ?? null)
      : null;

  if (existingItem !== undefined) {
    if (
      expectedUpdatedAt !== null &&
      compareIsoTimestamps(existingItem.updatedAt, expectedUpdatedAt) > 0
    ) {
      return state;
    }
    if (compareIsoTimestamps(existingItem.updatedAt, fetchedItem.updatedAt) > 0) {
      return state;
    }
    if (expectedRevision !== null) {
      const currentRevision = (existingItem as { readonly revision?: unknown }).revision;
      if (typeof currentRevision === "number" && currentRevision > expectedRevision) {
        return state;
      }
    }
  }

  const mergedItem: WireOrchestrationV2TurnItem =
    existingItem?.deferredWork !== undefined && fetchedItem.deferredWork === undefined
      ? { ...fetchedItem, deferredWork: existingItem.deferredWork }
      : fetchedItem;

  const isLocalItem =
    existingLocalItem !== undefined || fetchedItem.threadId === state.projection.thread.id;
  const turnItems =
    existingLocalItem !== undefined
      ? state.projection.turnItems.map((item) => (item.id === mergedItem.id ? mergedItem : item))
      : isLocalItem
        ? [...state.projection.turnItems, mergedItem]
        : state.projection.turnItems;

  const visibleTurnItems = state.projection.visibleTurnItems.map((row) =>
    row.sourceItemId === mergedItem.id ? { ...row, item: mergedItem } : row,
  );

  return {
    ...state,
    projection: {
      ...state.projection,
      turnItems,
      visibleTurnItems,
    },
  };
}

export function selectActiveRun(
  projection: WireOrchestrationV2ThreadProjection | null,
): WireOrchestrationV2Run | null {
  if (projection === null) return null;
  let active: WireOrchestrationV2Run | null = null;
  for (const run of projection.runs) {
    if (!(ACTIVE_RUN_STATUSES as ReadonlyArray<string>).includes(run.status)) continue;
    if (active === null || run.ordinal >= active.ordinal) {
      active = run;
    }
  }
  return active;
}

export function selectQueuedRuns(
  projection: WireOrchestrationV2ThreadProjection | null,
): ReadonlyArray<WireOrchestrationV2Run> {
  if (projection === null) return [];
  return projection.runs
    .filter((run) => run.status === "queued")
    .toSorted((left, right) => {
      const leftPos = left.queuePosition ?? Number.MAX_SAFE_INTEGER;
      const rightPos = right.queuePosition ?? Number.MAX_SAFE_INTEGER;
      if (leftPos !== rightPos) return leftPos - rightPos;
      return left.ordinal - right.ordinal;
    });
}

export function selectStickyTodoPlan(
  projection: WireOrchestrationV2ThreadProjection | null,
): StickyTodoPlan | null {
  if (projection === null) return null;
  const runsById = new Map<string, WireOrchestrationV2Run>();
  let latestStartedRunOrdinal = -1;
  for (const run of projection.runs) {
    runsById.set(run.id, run);
    if (run.status !== "queued" && run.ordinal > latestStartedRunOrdinal) {
      latestStartedRunOrdinal = run.ordinal;
    }
  }
  const activeRun = selectActiveRun(projection);

  let chosen: Extract<
    WireOrchestrationV2ThreadProjection["plans"][number],
    { readonly kind: "todo_list" }
  > | null = null;
  let chosenScore = -1;

  for (const plan of projection.plans) {
    if (plan.kind !== "todo_list" || plan.status === "superseded" || plan.steps.length === 0) {
      continue;
    }
    const runOrdinal = plan.runId === null ? 0 : (runsById.get(plan.runId)?.ordinal ?? 0);
    const activeBonus = activeRun !== null && plan.runId === activeRun.id ? 1_000_000 : 0;
    const score = activeBonus + runOrdinal;
    if (score >= chosenScore) {
      chosen = plan;
      chosenScore = score;
    }
  }

  if (chosen === null) return null;

  const total = chosen.steps.length;
  let completed = 0;
  let running = 0;
  let failed = 0;
  let skipped = 0;
  const activeSteps: WireOrchestrationV2PlanStep[] = [];
  let nextPendingStep: WireOrchestrationV2PlanStep | null = null;

  for (const step of chosen.steps) {
    switch (step.status) {
      case "completed":
        completed += 1;
        break;
      case "running":
        running += 1;
        activeSteps.push(step);
        break;
      case "failed":
        failed += 1;
        break;
      case "skipped":
        skipped += 1;
        break;
      case "pending":
        if (nextPendingStep === null) {
          nextPendingStep = step;
        }
        break;
    }
  }

  const owningRun = chosen.runId !== null ? (runsById.get(chosen.runId) ?? null) : null;
  const isFromActiveRun = activeRun !== null && chosen.runId === activeRun.id;
  const planRunOrdinal = owningRun?.ordinal ?? null;
  const hasNewerRun =
    !isFromActiveRun &&
    ((activeRun !== null && (planRunOrdinal === null || activeRun.ordinal > planRunOrdinal)) ||
      (planRunOrdinal !== null && latestStartedRunOrdinal > planRunOrdinal));

  const isAllTerminal = completed + skipped === total && failed === 0;
  if (hasNewerRun && isAllTerminal) {
    return null;
  }

  const isFromEarlierTurn = hasNewerRun;
  const currentStep = activeSteps[0]?.text ?? null;

  let overallState: StickyTodoPlan["overallState"];
  if (failed > 0 || owningRun?.status === "failed") {
    overallState = "failed";
  } else if (isAllTerminal && completed > 0) {
    overallState = "completed";
  } else if (isAllTerminal) {
    overallState = "paused";
  } else if (running > 0) {
    overallState = "running";
  } else if (
    owningRun?.status === "interrupted" ||
    owningRun?.status === "cancelled" ||
    (!isFromActiveRun && (completed > 0 || skipped > 0 || owningRun?.status === "completed"))
  ) {
    overallState = "paused";
  } else {
    overallState = "pending";
  }

  const summaryLabel =
    currentStep !== null
      ? `${completed} / ${total} · ${currentStep}`
      : failed > 0
        ? `${completed} / ${total} · ${failed} failed`
        : skipped > 0
          ? `${completed} / ${total} (${skipped} skipped)`
          : `${completed} / ${total}`;

  return {
    planId: chosen.id,
    runId: chosen.runId,
    steps: chosen.steps,
    ...(chosen.explanation === undefined ? {} : { explanation: chosen.explanation }),
    completed,
    running,
    failed,
    skipped,
    total,
    activeSteps,
    nextPendingStep,
    currentStep,
    overallState,
    isFromActiveRun,
    isFromEarlierTurn,
    summaryLabel,
  };
}

export function selectVisibleStickyTodoPlan(
  projection: WireOrchestrationV2ThreadProjection | null,
  dismissedKey: string | null,
): StickyTodoPlan | null {
  const plan = selectStickyTodoPlan(projection);
  if (
    plan !== null &&
    dismissedKey === plan.planId &&
    !plan.isFromActiveRun &&
    (plan.overallState === "completed" || plan.isFromEarlierTurn)
  ) {
    return null;
  }
  return plan;
}

const pendingOperatorActionsByProjection = new WeakMap<
  WireOrchestrationV2ThreadProjection,
  boolean
>();
const pendingSecretsByItems = new WeakMap<object, boolean>();

function isPendingSecretRequest(
  item: WireOrchestrationV2TurnItem,
): item is WireOrchestrationV2SecretRequestTurnItem {
  return (
    item.type === "secret_request" && item.secretStatus === "pending" && item.status === "waiting"
  );
}

export function hasPendingOperatorActions(
  projection: WireOrchestrationV2ThreadProjection | null,
): boolean {
  if (projection === null) return false;
  const cached = pendingOperatorActionsByProjection.get(projection);
  if (cached !== undefined) return cached;
  const isSubagentThread = projection.thread.lineage.relationshipToParent === "subagent";
  for (const request of projection.runtimeRequests) {
    if (request.status === "pending" && (request.kind !== "user_input" || !isSubagentThread)) {
      pendingOperatorActionsByProjection.set(projection, true);
      return true;
    }
  }
  const key = getProjectionTurnItemTypeKey(projection.turnItems, "secret_request");
  let pending = pendingSecretsByItems.get(key);
  if (pending === undefined) {
    pending = projection.turnItems.some(isPendingSecretRequest);
    pendingSecretsByItems.set(key, pending);
  }
  pendingOperatorActionsByProjection.set(projection, pending);
  return pending;
}

export function selectPendingOperatorActions(
  projection: WireOrchestrationV2ThreadProjection | null,
): ReadonlyArray<ThreadPendingOperatorAction> {
  if (projection === null) return [];
  const actions: ThreadPendingOperatorAction[] = [];

  const approvalItemsByRequestId = new Map<string, WireOrchestrationV2ApprovalRequestTurnItem>();
  const questionItemsByRequestId = new Map<string, WireOrchestrationV2UserInputRequestTurnItem>();

  for (const item of projection.turnItems) {
    if (item.type === "approval_request") {
      approvalItemsByRequestId.set(item.requestId, item);
    } else if (item.type === "user_input_request") {
      questionItemsByRequestId.set(item.requestId, item);
    }
  }

  const isSubagentThread = projection.thread.lineage.relationshipToParent === "subagent";

  for (const request of projection.runtimeRequests) {
    if (request.status !== "pending") continue;
    if (request.kind === "user_input") {
      // Subagent user_input questions are parent-audience (answered by the parent agent, not the operator).
      if (isSubagentThread) continue;
      actions.push({
        kind: "question",
        id: `question:${request.id}`,
        requestId: request.id,
        runtimeRequest: request,
        item: questionItemsByRequestId.get(request.id) ?? null,
      });
    } else {
      actions.push({
        kind: "approval",
        id: `approval:${request.id}`,
        requestId: request.id,
        runtimeRequest: request,
        item: approvalItemsByRequestId.get(request.id) ?? null,
      });
    }
  }

  for (const item of projection.turnItems) {
    if (isPendingSecretRequest(item)) {
      actions.push({
        kind: "secret",
        id: `secret:${item.id}`,
        turnItemId: item.id,
        item,
      });
    }
  }

  return actions;
}

export function selectContextWindowUsage(
  projection: WireOrchestrationV2ThreadProjection | null,
): ThreadContextWindowUsage | null {
  if (projection === null) return null;

  const activeProviderThread =
    projection.thread.activeProviderThreadId === null
      ? projection.providerThreads.at(-1)
      : projection.providerThreads.find(
          (providerThread) => providerThread.id === projection.thread.activeProviderThreadId,
        );

  const contextUsage = activeProviderThread?.contextUsage;
  const latestTurn = selectLatestUsageTurn(projection);
  if (contextUsage != null) {
    const maxTokens = contextUsage.maxTokens ?? null;
    const percent =
      maxTokens !== null && maxTokens > 0
        ? Math.min(100, Math.max(0, (contextUsage.usedTokens / maxTokens) * 100))
        : null;
    return {
      usedTokens: contextUsage.usedTokens,
      maxTokens,
      percent,
      ...(contextUsage.inputTokens === undefined ? {} : { inputTokens: contextUsage.inputTokens }),
      ...(contextUsage.outputTokens === undefined
        ? {}
        : { outputTokens: contextUsage.outputTokens }),
      ...(contextUsage.cachedInputTokens === undefined
        ? {}
        : { cachedInputTokens: contextUsage.cachedInputTokens }),
      ...(contextUsage.autoCompactThreshold === undefined
        ? {}
        : { autoCompactThreshold: contextUsage.autoCompactThreshold }),
      ...selectTurnMeters(latestTurn, contextUsage.cost?.amount),
    };
  }

  let latestTurnUsage: NonNullable<
    WireOrchestrationV2ThreadProjection["providerTurns"][number]["tokenUsage"]
  > | null = null;
  let latestOrdinal = -1;
  for (const turn of projection.providerTurns) {
    if (turn.tokenUsage === undefined) continue;
    if (turn.ordinal >= latestOrdinal) {
      latestOrdinal = turn.ordinal;
      latestTurnUsage = turn.tokenUsage;
    }
  }

  if (latestTurnUsage === null) return null;
  const maxTokens = latestTurnUsage.maxTokens ?? null;
  const percent =
    maxTokens !== null && maxTokens > 0
      ? Math.min(100, Math.max(0, (latestTurnUsage.usedTokens / maxTokens) * 100))
      : null;
  return {
    usedTokens: latestTurnUsage.usedTokens,
    maxTokens,
    percent,
    ...(latestTurnUsage.inputTokens === undefined
      ? {}
      : { inputTokens: latestTurnUsage.inputTokens }),
    ...(latestTurnUsage.outputTokens === undefined
      ? {}
      : { outputTokens: latestTurnUsage.outputTokens }),
    ...(latestTurnUsage.cachedInputTokens === undefined
      ? {}
      : { cachedInputTokens: latestTurnUsage.cachedInputTokens }),
    ...(latestTurnUsage.autoCompactThreshold === undefined
      ? {}
      : { autoCompactThreshold: latestTurnUsage.autoCompactThreshold }),
    ...selectTurnMeters(latestTurn, undefined),
  };
}
