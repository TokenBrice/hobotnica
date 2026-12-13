import type { WireOrchestrationV2ProjectedTurnItem as Row } from "@hobotnica/contracts/cockpitWireTypes";
import type { PassageAnchor } from "./useFollowBottom.ts";

export const LIVE_ROW_LIMIT = 600;

type EventKey = Pick<Row, "sourceThreadId" | "sourceItemId">;

interface Checkpoint {
  readonly at: number;
  readonly through: (EventKey & { readonly ordinal: number }) | null;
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

export function changesSince(
  mark: Checkpoint | undefined,
  rows: readonly Row[],
  hasMoreHistory: boolean,
): ThreadChanges | null {
  if (!mark || rows.length === 0) return null;
  const { through, pending, at } = mark;
  const last = through ? rows.findLastIndex((row) => sameEvent(row, through)) : -1;
  let partial = hasMoreHistory && last < 0;
  let firstKey = "";
  let replies = 0,
    failed = 0,
    requests = 0,
    updates = 0;
  for (let i = Math.max(0, last + 1 - mark.lookback); i < rows.length; i++) {
    const row = rows[i]!;
    const { item, sourceThreadId, sourceItemId } = row;
    if (i <= last) {
      const prior = pending.get(eventId(row));
      if (!prior || (prior.status === item.status && prior.updatedAt === item.updatedAt)) continue;
    } else if (
      last < 0 &&
      through &&
      !partial &&
      (sourceThreadId !== through.sourceThreadId || item.ordinal <= through.ordinal)
    ) {
      // A rollback or a collapsed history window can remove the boundary. Never count older rows as new.
      continue;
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
  return firstKey ? { firstKey, at, partial, replies, failed, requests, updates } : null;
}
