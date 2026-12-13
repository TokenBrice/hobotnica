import type { WireOrchestrationV2ProjectedTurnItem as Row } from "@hobotnica/contracts/cockpitWireTypes";
import type { PassageAnchor } from "./useFollowBottom.ts";

export const LIVE_ROW_LIMIT = 600;

type EventKey = Pick<Row, "sourceThreadId" | "sourceItemId">;

interface Checkpoint {
  readonly at: number;
  readonly through:
    | (EventKey & { readonly ordinal: number; readonly visibility: Row["visibility"] })
    | null;
  /** A tool may fail or a reply finish in place while another pane is selected. */
  readonly pending: ReadonlyMap<string, { readonly status: string; readonly updatedAt: string }>;
  readonly lookback: number;
}

export interface ThreadReading {
  readonly away?: Checkpoint | undefined;
  readonly passage?: { readonly anchor: PassageAnchor; readonly at: number } | undefined;
}

function eventId(row: EventKey) {
  return row.sourceThreadId.length + ":" + row.sourceThreadId + row.sourceItemId;
}

export function checkpoint(rows: readonly Row[], at: number, end = rows.length - 1): Checkpoint {
  const tail = rows[end];
  const pending = new Map<string, { readonly status: string; readonly updatedAt: string }>();
  let lookback = 0;
  // One whole live window can contain a 100-seat wave. Keep no projection or message text.
  for (let i = end; i >= 0 && i > end - LIVE_ROW_LIMIT; i--) {
    const row = rows[i]!;
    const { item } = row;
    if (
      item.status === "running" ||
      item.status === "waiting" ||
      item.status === "pending" ||
      (item.type === "assistant_message" && item.streaming)
    ) {
      lookback = end - i + 1;
      pending.set(eventId(row), { status: item.status, updatedAt: item.updatedAt });
    }
  }
  return {
    at,
    through: tail
      ? {
          sourceThreadId: tail.sourceThreadId,
          sourceItemId: tail.sourceItemId,
          ordinal: tail.item.ordinal,
          visibility: tail.visibility,
        }
      : null,
    pending,
    lookback,
  };
}

export interface ThreadChanges {
  readonly firstKey: string;
  readonly at: number;
  readonly partial: boolean;
  readonly replies: number;
  readonly failed: number;
  readonly requests: number;
  readonly updates: number;
}

function sameEvent(a: EventKey, b: EventKey) {
  return a.sourceThreadId === b.sourceThreadId && a.sourceItemId === b.sourceItemId;
}

function isProvenOlder(
  row: Row,
  index: number,
  through: NonNullable<Checkpoint["through"]>,
  lastSameSource: number,
  hasMoreHistory: boolean,
) {
  if (row.sourceThreadId === through.sourceThreadId) {
    return row.item.ordinal <= through.ordinal;
  }
  if (index < lastSameSource) return true;
  if (through.visibility === "local" && row.visibility === "inherited") return true;
  if (through.visibility === "inherited" && row.visibility === "local") return false;
  return !hasMoreHistory;
}

export function changesSince(
  mark: Checkpoint | undefined,
  rows: readonly Row[],
  hasMoreHistory: boolean,
): ThreadChanges | null {
  if (!mark || rows.length === 0) return null;
  const { through, pending, at } = mark;
  const last = through ? rows.findLastIndex((row) => sameEvent(row, through)) : -1;
  const covered =
    last < 0 && through
      ? rows.findLastIndex(
          (row) =>
            row.sourceThreadId === through.sourceThreadId &&
            row.item.ordinal <= through.ordinal &&
            row.item.deferredWork !== undefined &&
            row.item.deferredWork.lastOrdinal >= through.ordinal,
        )
      : -1;
  const boundary = last >= 0 ? last : covered;
  const lastSameSource =
    last < 0 && through
      ? rows.findLastIndex((row) => row.sourceThreadId === through.sourceThreadId)
      : -1;
  const coverRow = covered >= 0 ? rows[covered] : undefined;
  let partial =
    last < 0 &&
    (coverRow !== undefined
      ? coverRow.item.deferredWork!.lastOrdinal > through!.ordinal
      : hasMoreHistory);
  let seenPending = 0;
  let firstKey = "";
  let replies = 0,
    failed = 0,
    requests = 0,
    updates = 0;
  for (let i = Math.max(0, boundary + 1 - mark.lookback); i < rows.length; i++) {
    const row = rows[i]!;
    const { item, sourceThreadId, sourceItemId } = row;
    const older =
      i <= boundary ||
      (last < 0 &&
        through !== null &&
        isProvenOlder(row, i, through, lastSameSource, hasMoreHistory));
    if (older) {
      const prior = pending.get(eventId(row));
      if (prior) seenPending++;
      if (!prior || (prior.status === item.status && prior.updatedAt === item.updatedAt)) continue;
    }
    if (item.type === "user_message") continue;
    firstKey ||= sourceThreadId + ":" + sourceItemId;
    if (item.deferredWork) partial = true;
    if (
      item.status === "failed" ||
      (item.type === "command_execution" &&
        (item.outputIndicatesFailure || (item.exitCode != null && item.exitCode !== 0)))
    )
      failed++;
    else if (
      item.type === "assistant_message" &&
      item.status === "completed" &&
      !item.streaming &&
      item.phase !== "commentary" &&
      item.phase !== "partial_answer"
    )
      replies++;
    else if (
      (item.type === "approval_request" ||
        item.type === "user_input_request" ||
        item.type === "secret_request" ||
        item.type === "link_request" ||
        item.type === "feedback_request") &&
      (item.status === "pending" || item.status === "waiting" || item.status === "running")
    )
      requests++;
    else updates++;
  }
  if (coverRow && seenPending < pending.size) partial = true;
  if (!firstKey && coverRow && partial) {
    return {
      firstKey: coverRow.sourceThreadId + ":" + coverRow.sourceItemId,
      at,
      partial: true,
      replies: 0,
      failed: 0,
      requests: 0,
      updates: 1,
    };
  }
  return firstKey ? { firstKey, at, partial, replies, failed, requests, updates } : null;
}
