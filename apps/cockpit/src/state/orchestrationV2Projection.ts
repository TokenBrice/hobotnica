import type {
  WireOrchestrationV2AppThread,
  WireOrchestrationV2DomainEvent,
  WireOrchestrationV2ProviderThread,
  WireOrchestrationV2Run,
  WireOrchestrationV2ThreadProjection,
  WireOrchestrationV2ThreadVisit,
  WireOrchestrationV2TurnItem,
} from "@hobotnica/contracts/cockpitWireTypes";

import {
  createOrchestrationV2TurnItemVisibility,
  isOrchestrationV2TurnItemVisible,
} from "@hobotnica/shared/orchestrationV2Timeline";

import {
  restoreSubagentBodies,
  restoreTurnItemBodies,
  type DedupedBodySource,
} from "./dedupedBodies.ts";
import { applyThreadPullRequestLinkUpdate } from "./threadPullRequests.ts";

export type ApplyOrchestrationV2ProjectionEventOptions = {
  readonly partialTimeline?: boolean;
  readonly latestLocalTurnOrdinal?: number | null;
};

// Only this exact pair differs at one index. Both keys are weak so hints
// neither retain streaming history nor apply to replacement snapshots.
const arrayReplacements = new WeakMap<
  ReadonlyArray<unknown>,
  WeakMap<ReadonlyArray<unknown>, number>
>();

// Stable across unrelated replacements, including batches with no intervening selector reads.
const cachedTurnItemTypes = ["subagent", "secret_request"] as const;
const turnItemTypeKeys = {
  subagent: new WeakMap<ReadonlyArray<unknown>, object>(),
  secret_request: new WeakMap<ReadonlyArray<unknown>, object>(),
};

export function getProjectionTurnItemTypeKey(
  items: ReadonlyArray<unknown>,
  type: (typeof cachedTurnItemTypes)[number],
): object {
  const keys = turnItemTypeKeys[type];
  let key = keys.get(items);
  if (key === undefined) {
    key = {};
    keys.set(items, key);
  }
  return key;
}

export function getProjectionArrayReplacementIndex(
  previous: ReadonlyArray<unknown>,
  next: ReadonlyArray<unknown>,
): number | undefined {
  return arrayReplacements.get(previous)?.get(next);
}

function replaceProjectionArrayItem<T>(
  items: ReadonlyArray<T>,
  index: number,
  item: T,
  previousType: WireOrchestrationV2TurnItem["type"],
  nextType: WireOrchestrationV2TurnItem["type"],
): ReadonlyArray<T> {
  const next = items.slice();
  next[index] = item;
  let replacements = arrayReplacements.get(items);
  if (replacements === undefined) {
    replacements = new WeakMap();
    arrayReplacements.set(items, replacements);
  }
  replacements.set(next, index);
  for (const type of cachedTurnItemTypes) {
    if (type !== previousType && type !== nextType) {
      turnItemTypeKeys[type].set(next, getProjectionTurnItemTypeKey(items, type));
    }
  }
  return next;
}

function upsertEntity<T extends { readonly id: unknown }>(
  items: ReadonlyArray<T>,
  item: T,
): ReadonlyArray<T> {
  const index = items.findIndex((candidate) => candidate.id === item.id);
  if (index === -1) return [...items, item];
  const next = [...items];
  next[index] = item;
  return next;
}

function applyOrchestrationV2ThreadVisit<Thread extends WireOrchestrationV2AppThread>(
  thread: Thread,
  visit: WireOrchestrationV2ThreadVisit,
): Thread {
  return {
    ...thread,
    lastVisitedAt: visit.lastVisitedAt,
    ...(visit.opens === undefined ? {} : { opens: visit.opens }),
  };
}

function isQueuedProviderThreadPlaceholder(
  providerThread: Pick<
    WireOrchestrationV2ProviderThread,
    "status" | "firstRunOrdinal" | "nativeThreadRef" | "providerSessionId"
  >,
): boolean {
  return (
    providerThread.status === "not_loaded" &&
    providerThread.firstRunOrdinal === null &&
    providerThread.nativeThreadRef === null &&
    providerThread.providerSessionId === null
  );
}

// A deduped item repeats a record the stream just sent, so search newest first.
function latestBodies(projection: WireOrchestrationV2ThreadProjection): DedupedBodySource {
  return {
    messageText: (id) => projection.messages.findLast((message) => message.id === id)?.text,
    subagent: (id) => projection.subagents.findLast((subagent) => subagent.id === id),
  };
}

function removeVisibleItem(
  rows: WireOrchestrationV2ThreadProjection["visibleTurnItems"],
  sourceItemId: WireOrchestrationV2TurnItem["id"],
): WireOrchestrationV2ThreadProjection["visibleTurnItems"] {
  const index = rows.findIndex((row) => row.sourceItemId === sourceItemId);
  if (index === -1) return rows;
  return renumberVisibleItems([...rows.slice(0, index), ...rows.slice(index + 1)]);
}

function renumberVisibleItems(
  rows: WireOrchestrationV2ThreadProjection["visibleTurnItems"],
): WireOrchestrationV2ThreadProjection["visibleTurnItems"] {
  return rows.map((row, position) => (row.position === position ? row : { ...row, position }));
}

function shouldShowLocalTurnItem(
  projection: WireOrchestrationV2ThreadProjection,
  item: WireOrchestrationV2TurnItem,
): boolean {
  return isOrchestrationV2TurnItemVisible({
    item,
    runs: projection.runs,
    attempts: projection.attempts,
    items: projection.turnItems,
  });
}

function activeVisibleTurnItems(
  projection: WireOrchestrationV2ThreadProjection,
): WireOrchestrationV2ThreadProjection["visibleTurnItems"] {
  const rows = projection.visibleTurnItems;
  const isVisible = createOrchestrationV2TurnItemVisibility({
    runs: projection.runs,
    attempts: projection.attempts,
    items: projection.turnItems,
  });
  let next: Array<(typeof rows)[number]> | null = null;
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index]!;
    const keep = row.visibility !== "local" || isVisible(row.item);
    if (!keep) {
      next ??= rows.slice(0, index);
      continue;
    }
    next?.push(row);
  }
  return next === null ? rows : renumberVisibleItems(next);
}

function oldestLocalTurnOrdinal(
  rows: WireOrchestrationV2ThreadProjection["visibleTurnItems"],
): number | null {
  let oldest: number | null = null;
  for (const row of rows) {
    if (row.visibility !== "local") continue;
    if (oldest === null || row.item.ordinal < oldest) {
      oldest = row.item.ordinal;
    }
  }
  return oldest;
}

const UNFINISHED_RUN_STATUSES: ReadonlySet<WireOrchestrationV2Run["status"]> = new Set([
  "preparing",
  "queued",
  "starting",
  "running",
  "waiting",
]);

function shouldDropMissingPartialTurnItem(
  projection: WireOrchestrationV2ThreadProjection,
  item: WireOrchestrationV2TurnItem,
  latestLocalTurnOrdinal: number | null | undefined,
): boolean {
  if (projection.visibleTurnItems.some((row) => row.sourceItemId === item.id)) {
    return false;
  }
  if (item.runId === null) {
    return isBelowPartialWindow(projection, item, latestLocalTurnOrdinal);
  }
  // A queued run keeps the ordinal it got when queued, so a steer sent later
  // can raise the watermark past it. Items of a run that has not finished are
  // new, not unloaded history: the first lands while the run is still queued,
  // and a bounded window can start after the ones before it.
  if (
    projection.runs.some((run) => run.id === item.runId && UNFINISHED_RUN_STATUSES.has(run.status))
  ) {
    return false;
  }
  if (
    projection.visibleTurnItems.some(
      (row) =>
        row.visibility === "local" &&
        row.item.runId === item.runId &&
        row.item.ordinal <= item.ordinal,
    )
  ) {
    return false;
  }
  return isBelowPartialWindow(projection, item, latestLocalTurnOrdinal);
}

function isBelowPartialWindow(
  projection: WireOrchestrationV2ThreadProjection,
  item: WireOrchestrationV2TurnItem,
  latestLocalTurnOrdinal: number | null | undefined,
): boolean {
  if (
    latestLocalTurnOrdinal !== null &&
    latestLocalTurnOrdinal !== undefined &&
    item.ordinal <= latestLocalTurnOrdinal
  ) {
    return true;
  }
  const oldest = oldestLocalTurnOrdinal(projection.visibleTurnItems);
  return oldest !== null && item.ordinal < oldest;
}

function upsertVisibleTurnItem(
  projection: WireOrchestrationV2ThreadProjection,
  item: WireOrchestrationV2TurnItem,
  partialTimeline: boolean,
  latestLocalTurnOrdinal: number | null | undefined,
): WireOrchestrationV2ThreadProjection["visibleTurnItems"] {
  const rows = projection.visibleTurnItems;
  // Streamed updates land on the newest rows. Item ids are unique, so the
  // search can start there.
  let index = rows.length - 1;
  while (index >= 0 && rows[index]!.sourceItemId !== item.id) index -= 1;
  const next = {
    position: 0,
    visibility: "local" as const,
    sourceThreadId: item.threadId,
    sourceItemId: item.id,
    item,
  };
  const previous = index === -1 ? undefined : rows[index]!;
  if (
    previous !== undefined &&
    previous.visibility === next.visibility &&
    previous.sourceThreadId === next.sourceThreadId
  ) {
    if (previous.item === item) return rows;
    if (previous.item.ordinal === item.ordinal) {
      return replaceProjectionArrayItem(
        rows,
        index,
        { ...next, position: previous.position },
        previous.item.type,
        item.type,
      );
    }
  }
  if (
    index === -1 &&
    partialTimeline &&
    shouldDropMissingPartialTurnItem(projection, item, latestLocalTurnOrdinal)
  ) {
    return rows;
  }
  // The item goes before the first later local row, as if its old row were
  // removed first. Inserts, reorders, and inherited-to-local changes need
  // this ordering pass; replacements above preserve every other row.
  let insertion = rows.length;
  for (let candidate = 0; candidate < rows.length; candidate += 1) {
    const row = rows[candidate]!;
    if (
      candidate !== index &&
      row.visibility === "local" &&
      (row.item.ordinal > item.ordinal ||
        (row.item.ordinal === item.ordinal &&
          String(row.item.id).localeCompare(String(item.id)) > 0))
    ) {
      insertion = candidate;
      break;
    }
  }
  const updated: Array<(typeof rows)[number]> = [];
  for (let source = 0; source < rows.length; source += 1) {
    if (source === insertion) updated.push(next);
    if (source !== index) updated.push(rows[source]!);
  }
  if (insertion === rows.length) updated.push(next);
  for (let position = 0; position < updated.length; position += 1) {
    const row = updated[position]!;
    if (row.position !== position) updated[position] = { ...row, position };
  }
  return updated;
}

// A user item retained for a queued run stays hidden until the run leaves the
// queue, and its update can arrive before or after that run update. Items in
// `turnItems` were loaded or streamed, so they skip the partial-window check;
// items never received stay absent.
function restoreQueuedUserItems(
  projection: WireOrchestrationV2ThreadProjection,
  runId: WireOrchestrationV2Run["id"],
): WireOrchestrationV2ThreadProjection["visibleTurnItems"] {
  let visibleTurnItems = projection.visibleTurnItems;
  for (const item of projection.turnItems) {
    if (item.runId !== runId || item.type !== "user_message" || item.inputIntent !== "queued_turn")
      continue;
    if (!shouldShowLocalTurnItem(projection, item)) continue;
    visibleTurnItems = upsertVisibleTurnItem(
      { ...projection, visibleTurnItems },
      item,
      false,
      null,
    );
  }
  return visibleTurnItems;
}

export function applyOrchestrationV2ProjectionEvent(
  projection: WireOrchestrationV2ThreadProjection | null,
  event: WireOrchestrationV2DomainEvent,
  options?: ApplyOrchestrationV2ProjectionEventOptions,
): WireOrchestrationV2ThreadProjection | null {
  if (projection === null || event.threadId !== projection.thread.id) return projection;

  const partialTimeline = options?.partialTimeline === true;
  const latestLocalTurnOrdinal = options?.latestLocalTurnOrdinal;
  const base = { ...projection, updatedAt: event.occurredAt };
  switch (event.type) {
    case "wave.created": {
      if (event.payload.synthesisStartPolicy === undefined) return projection;
      const title = event.payload.title ?? event.payload.rosterName;
      return {
        ...base,
        waveSynthesis: {
          ...base.waveSynthesis,
          [event.payload.waveId]: {
            parentRunId: event.runId,
            seatIndex: event.payload.members.length - 1,
            createdAt: event.occurredAt,
            status: "waiting",
            ...(title === undefined ? {} : { title }),
          },
        },
      };
    }
    case "wave.synthesis.updated":
    case "wave.member.launched":
    case "wave.member.settled": {
      const { waveId, seatIndex } = event.payload;
      const synthesis = base.waveSynthesis?.[waveId];
      if (synthesis?.seatIndex !== seatIndex) return projection;
      return {
        ...base,
        waveSynthesis: {
          ...base.waveSynthesis,
          [waveId]:
            event.type === "wave.member.launched"
              ? { ...synthesis, status: "running", taskId: event.payload.taskId }
              : {
                  ...synthesis,
                  status: event.payload.status,
                  ...("reason" in event.payload ? { reason: event.payload.reason } : {}),
                },
        },
      };
    }
    case "thread.worktree-cleanup.updated":
    case "thread.checkpoint-operation.updated":
      return { ...projection, thread: { ...projection.thread, ...event.payload } };
    case "run.workspace-artifact.updated":
      return {
        ...projection,
        runs: projection.runs.map((run) =>
          run.id === event.payload.runId && run.workspace === undefined
            ? { ...run, workspace: event.payload.workspace }
            : run,
        ),
      };
    case "run.checkpoint.updated":
      return {
        ...projection,
        runs: projection.runs.map((run) =>
          run.id === event.payload.runId ? { ...run, checkpoint: event.payload.checkpoint } : run,
        ),
      };
    case "thread.pull-request-link-updated":
      return {
        ...base,
        thread: applyThreadPullRequestLinkUpdate(projection.thread, event.payload),
      };
    case "thread.created":
    case "thread.deleted":
    case "thread.settled":
    case "thread.unsettled":
    case "thread.snoozed":
    case "thread.unsnoozed":
    case "thread.auto-settle-set":
    case "thread.pinned":
    case "thread.unpinned":
    case "thread.pin-reordered":
    case "thread.active-reordered":
    case "thread.metadata-updated":
    case "thread.pull-request-synced":
    case "thread.issue-synced":
    case "thread.runtime-mode-updated":
    case "thread.interaction-mode-updated":
    case "thread.model-selection-updated":
    case "thread.provider-switched":
    case "thread.guest-share-updated":
      return {
        ...base,
        thread:
          projection.thread.checkpointOperation === undefined
            ? event.payload
            : { ...event.payload, checkpointOperation: projection.thread.checkpointOperation },
      };
    // Visited tracking and tags are not activity: skip the updatedAt bump.
    case "thread.visited":
    case "thread.tags-updated":
    case "thread.marked-unread":
      return {
        ...projection,
        thread:
          projection.thread.checkpointOperation === undefined
            ? event.payload
            : { ...event.payload, checkpointOperation: projection.thread.checkpointOperation },
      };
    case "thread.visit-recorded":
      return {
        ...projection,
        thread: applyOrchestrationV2ThreadVisit(projection.thread, event.payload),
      };
    case "run.created":
    case "run.updated": {
      // Lifecycle updates carry the run as it was when the turn started. What the run returned
      // is written by its own event, and an update without it must not take it away.
      const known = base.runs.find((run) => run.id === event.payload.id);
      const run = {
        ...event.payload,
        ...(known?.output === undefined ? {} : { output: known.output }),
        ...(known?.checkpoint === undefined ? {} : { checkpoint: known.checkpoint }),
        ...(known?.workspace === undefined ? {} : { workspace: known.workspace }),
        ...(known?.rolledBackAt === undefined ? {} : { rolledBackAt: known.rolledBackAt }),
      };
      const next = { ...base, runs: upsertEntity(base.runs, run) };
      const visible = { ...next, visibleTurnItems: activeVisibleTurnItems(next) };
      const wasQueued = known?.status === "queued";
      return wasQueued && event.payload.status !== "queued"
        ? { ...visible, visibleTurnItems: restoreQueuedUserItems(visible, event.payload.id) }
        : visible;
    }
    case "run.background-work-cancelled":
      return {
        ...base,
        runs: base.runs.map((run) =>
          run.id === event.payload.runId
            ? {
                ...run,
                restartCancelledBackgroundWork: event.payload.restartCancelledBackgroundWork,
              }
            : run,
        ),
      };
    case "run.output-submitted":
      return {
        ...base,
        runs: base.runs.map((run) =>
          run.id === event.payload.runId ? { ...run, output: event.payload.output } : run,
        ),
      };
    case "run-attempt.created":
    case "run-attempt.updated": {
      const next = { ...base, attempts: upsertEntity(base.attempts, event.payload) };
      return { ...next, visibleTurnItems: activeVisibleTurnItems(next) };
    }
    case "node.updated":
      return { ...base, nodes: upsertEntity(base.nodes, event.payload) };
    case "delegated_task.paused":
    case "subagent.updated":
      return {
        ...base,
        subagents: upsertEntity(
          base.subagents,
          restoreSubagentBodies(
            event.payload,
            base.subagents.find((subagent) => subagent.id === event.payload.id),
          ),
        ),
      };
    case "provider-session.attached":
    case "provider-session.updated":
      return {
        ...base,
        providerSessions: upsertEntity(base.providerSessions, event.payload),
      };
    case "provider-session.detached":
      return {
        ...base,
        providerSessions: base.providerSessions.filter(
          (session) => session.id !== event.payload.providerSessionId,
        ),
      };
    case "provider-thread.updated":
      return {
        ...base,
        thread:
          event.payload.appThreadId === base.thread.id &&
          !isQueuedProviderThreadPlaceholder(event.payload)
            ? { ...base.thread, activeProviderThreadId: event.payload.id }
            : base.thread,
        providerThreads: upsertEntity(base.providerThreads, event.payload),
      };
    case "provider-turn.updated": {
      const previousTokenUsage = base.providerTurns.find(
        (turn) => turn.id === event.payload.id,
      )?.tokenUsage;
      const tokenUsage = event.payload.tokenUsage ?? previousTokenUsage;
      return {
        ...base,
        providerTurns: upsertEntity(base.providerTurns, {
          ...event.payload,
          ...(tokenUsage === undefined ? {} : { tokenUsage }),
        }),
      };
    }
    case "runtime-request.updated":
      return { ...base, runtimeRequests: upsertEntity(base.runtimeRequests, event.payload) };
    case "message.updated":
      return { ...base, messages: upsertEntity(base.messages, event.payload) };
    case "plan.updated":
      return { ...base, plans: upsertEntity(base.plans, event.payload) };
    case "turn-item.updated": {
      let payload = restoreTurnItemBodies(event.payload, latestBodies(projection));
      // Streamed updates land on the newest items, so search from the end.
      let itemIndex = projection.turnItems.length - 1;
      while (itemIndex >= 0 && projection.turnItems[itemIndex]!.id !== payload.id) {
        itemIndex -= 1;
      }
      const previous = projection.turnItems[itemIndex];
      const deferredWork = previous?.deferredWork;
      if (deferredWork !== undefined) payload = { ...payload, deferredWork };
      if (
        partialTimeline &&
        itemIndex === -1 &&
        shouldDropMissingPartialTurnItem(projection, payload, latestLocalTurnOrdinal)
      ) {
        return projection;
      }
      const turnItems =
        previous === undefined
          ? [...projection.turnItems, payload]
          : replaceProjectionArrayItem(
              projection.turnItems,
              itemIndex,
              payload,
              previous.type,
              payload.type,
            );
      const next = { ...base, turnItems };
      // Only interrupt requests can change another item's visibility. Streaming
      // text/tool updates must not recheck every row against every run.
      const visible =
        payload.type === "run_interrupt_request" || previous?.type === "run_interrupt_request"
          ? { ...next, visibleTurnItems: activeVisibleTurnItems(next) }
          : next;
      return {
        ...next,
        visibleTurnItems: shouldShowLocalTurnItem(next, payload)
          ? upsertVisibleTurnItem(visible, payload, partialTimeline, latestLocalTurnOrdinal)
          : removeVisibleItem(visible.visibleTurnItems, payload.id),
      };
    }
    case "checkpoint-scope.created":
      return { ...base, checkpointScopes: upsertEntity(base.checkpointScopes, event.payload) };
    case "context-handoff.updated":
      return { ...base, contextHandoffs: upsertEntity(base.contextHandoffs, event.payload) };
    case "context-transfer.created":
    case "context-transfer.updated":
      return { ...base, contextTransfers: upsertEntity(base.contextTransfers, event.payload) };
    default:
      return projection;
  }
}
