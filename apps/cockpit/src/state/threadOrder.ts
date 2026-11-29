import type { WireOrchestrationV2ThreadShell } from "@hobotnica/contracts/cockpitWireTypes";

import {
  generateSpreadPinOrderKeys,
  LEADING_ORDER_TIER,
  pinOrderKeyBetween,
  topOfPinnedRunOrderKey,
} from "@hobotnica/shared/pinOrderKey";

export type ReorderableThreadSection = "pinned" | "active";
export type ThreadDropPlacement = "before" | "after";

export interface ThreadOrderKeyUpdate {
  readonly threadId: string;
  readonly orderKey: string;
}

export interface ThreadOrderKeyOverride {
  readonly section: ReorderableThreadSection;
  readonly orderKey: string;
}

export function compareOrderKey(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * Active-section tier order: leading-tier keys ("0...") < unkeyed (new/unsettled) < plain keys ("a".."z").
 * Keeping manually ordered threads in the plain tier lets newly created threads land at the top.
 */
export function activeOrderTier(key: string | null | undefined): 0 | 1 | 2 {
  if (!key) return 1;
  return key.startsWith(LEADING_ORDER_TIER) ? 0 : 2;
}

export function topOfPinnedOrderKey(
  threads: Iterable<Pick<WireOrchestrationV2ThreadShell, "pinnedAt" | "pinOrderKey">>,
): string | null {
  const keys: string[] = [];
  for (const thread of threads) {
    if (thread.pinnedAt != null && thread.pinOrderKey) keys.push(thread.pinOrderKey);
  }
  return topOfPinnedRunOrderKey(keys);
}

export function isNoOpVisibleReorder(
  visibleIds: ReadonlyArray<string>,
  draggedId: string,
  targetId: string,
  placement: ThreadDropPlacement,
): boolean {
  if (draggedId === targetId) return true;
  const fromIndex = visibleIds.indexOf(draggedId);
  if (fromIndex === -1) return true;
  const remaining = visibleIds.filter((id) => id !== draggedId);
  const targetIndex = remaining.indexOf(targetId);
  if (targetIndex === -1) return true;
  const insertIndex = placement === "before" ? targetIndex : targetIndex + 1;
  return insertIndex === fromIndex;
}

type OrderableThread = Pick<
  WireOrchestrationV2ThreadShell,
  "id" | "pinOrderKey" | "activeOrderKey"
>;

function readSectionKey(
  thread: OrderableThread | undefined,
  section: ReorderableThreadSection,
): string | null {
  if (!thread) return null;
  const key = section === "pinned" ? thread.pinOrderKey : thread.activeOrderKey;
  return typeof key === "string" && key.length > 0 ? key : null;
}

function buildSpreadUpdates(
  orderedThreads: ReadonlyArray<OrderableThread>,
  section: ReorderableThreadSection,
): ReadonlyArray<ThreadOrderKeyUpdate> {
  const spreadKeys = generateSpreadPinOrderKeys(orderedThreads.length);
  const updates: ThreadOrderKeyUpdate[] = [];
  for (let idx = 0; idx < orderedThreads.length; idx += 1) {
    const thread = orderedThreads[idx]!;
    const nextKey = spreadKeys[idx]!;
    if (readSectionKey(thread, section) !== nextKey) {
      updates.push({ threadId: thread.id, orderKey: nextKey });
    }
  }
  return updates;
}

export function planThreadReorder(input: {
  readonly section: ReorderableThreadSection;
  readonly fullOrderedThreads: ReadonlyArray<OrderableThread>;
  readonly visibleOrderedIds: ReadonlyArray<string>;
  readonly draggedId: string;
  readonly targetId: string;
  readonly placement: ThreadDropPlacement;
}): ReadonlyArray<ThreadOrderKeyUpdate> {
  const { section, fullOrderedThreads, visibleOrderedIds, draggedId, targetId, placement } = input;
  if (isNoOpVisibleReorder(visibleOrderedIds, draggedId, targetId, placement)) {
    return [];
  }

  const fromIndex = fullOrderedThreads.findIndex((thread) => thread.id === draggedId);
  if (fromIndex === -1) return [];
  const draggedThread = fullOrderedThreads[fromIndex]!;
  const remaining = [
    ...fullOrderedThreads.slice(0, fromIndex),
    ...fullOrderedThreads.slice(fromIndex + 1),
  ];
  const targetIndex = remaining.findIndex((thread) => thread.id === targetId);
  if (targetIndex === -1) return [];

  const insertIndex = placement === "before" ? targetIndex : targetIndex + 1;
  const nextOrder = [
    ...remaining.slice(0, insertIndex),
    draggedThread,
    ...remaining.slice(insertIndex),
  ];

  const prev = nextOrder[insertIndex - 1];
  const next = nextOrder[insertIndex + 1];
  const prevKey = readSectionKey(prev, section);
  const nextKey = readSectionKey(next, section);

  if (section === "pinned") {
    if (!prev || prevKey !== null) {
      const candidate = pinOrderKeyBetween(prevKey, nextKey);
      if (candidate !== null) {
        return [{ threadId: draggedId, orderKey: candidate }];
      }
    }
    return buildSpreadUpdates(nextOrder, section);
  }

  // Active section: try a single-thread key update whenever neighbors already bracket a valid tier.
  const prevTier = prev ? activeOrderTier(prevKey) : null;
  const nextTier = next ? activeOrderTier(nextKey) : null;

  if (next === undefined) {
    const candidate =
      prevTier === 2 ? pinOrderKeyBetween(prevKey, null) : pinOrderKeyBetween(null, null);
    if (candidate !== null) {
      return [{ threadId: draggedId, orderKey: candidate }];
    }
    return buildSpreadUpdates(nextOrder, section);
  }

  if (nextTier !== 1) {
    const candidate =
      prev === undefined || prevTier === 1
        ? pinOrderKeyBetween(null, nextKey)
        : pinOrderKeyBetween(prevKey, nextKey);
    if (candidate !== null) {
      const candidateTier = activeOrderTier(candidate);
      const fitsPrev =
        prev === undefined ||
        (prevTier !== null &&
          (prevTier < candidateTier ||
            (prevTier === candidateTier &&
              prevKey !== null &&
              compareOrderKey(prevKey, candidate) < 0)));
      const fitsNext =
        nextTier !== null &&
        (candidateTier < nextTier ||
          (candidateTier === nextTier &&
            nextKey !== null &&
            compareOrderKey(candidate, nextKey) < 0));
      if (fitsPrev && fitsNext) {
        return [{ threadId: draggedId, orderKey: candidate }];
      }
    }
  }

  return buildSpreadUpdates(nextOrder, section);
}
