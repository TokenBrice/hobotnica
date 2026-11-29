import type { WireOrchestrationV2ThreadShell } from "@hobotnica/contracts/cockpitWireTypes";

const ORDER_DIGITS = "abcdefghijklmnopqrstuvwxyz";
const LEADING_ORDER_TIER = "0";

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

function isValidOrderKey(key: string): boolean {
  let body = key;
  if (body.startsWith(LEADING_ORDER_TIER)) {
    body = body.slice(LEADING_ORDER_TIER.length);
  }
  if (body.length === 0) return false;
  for (const char of body) {
    if (!ORDER_DIGITS.includes(char)) return false;
  }
  // Trailing minimum digit leaves no room to insert a key immediately before it.
  return body.at(-1) !== ORDER_DIGITS[0];
}

function orderMidpoint(a: string, b: string): string {
  if (b !== "" && a >= b) {
    throw new Error("orderMidpoint: bounds out of order");
  }
  if (b !== "") {
    let prefixLen = 0;
    while ((a.charAt(prefixLen) || ORDER_DIGITS[0]) === b.charAt(prefixLen)) {
      prefixLen += 1;
    }
    if (prefixLen > 0) {
      return b.slice(0, prefixLen) + orderMidpoint(a.slice(prefixLen), b.slice(prefixLen));
    }
  }
  const digitA = a === "" ? 0 : ORDER_DIGITS.indexOf(a.charAt(0));
  const digitB = b === "" ? ORDER_DIGITS.length : ORDER_DIGITS.indexOf(b.charAt(0));
  if (digitB - digitA > 1) {
    return ORDER_DIGITS.charAt(Math.round((digitA + digitB) / 2));
  }
  if (b.length > 1) return b.charAt(0);
  return ORDER_DIGITS.charAt(digitA) + orderMidpoint(a.slice(1), "");
}

function orderKeyBetween(before: string | null, after: string | null): string | null {
  const a = before ?? "";
  const b = after ?? "";
  if (a !== "" && !isValidOrderKey(a)) return null;
  if (b !== "" && !isValidOrderKey(b)) return null;
  if (b !== "" && a >= b) return null;
  const tier = LEADING_ORDER_TIER;
  if (b.startsWith(tier)) {
    return tier + orderMidpoint(a.slice(tier.length), b.slice(tier.length));
  }
  if (a.startsWith(tier)) {
    return tier + orderMidpoint(a.slice(tier.length), "");
  }
  return orderMidpoint(a, b);
}

function generateSpreadOrderKeys(count: number): ReadonlyArray<string> {
  let width = 2;
  let space = ORDER_DIGITS.length ** width;
  while (space <= (count + 1) * 2) {
    width += 1;
    space *= ORDER_DIGITS.length;
  }
  const step = space / (count + 1);
  const keys: string[] = [];
  for (let idx = 0; idx < count; idx += 1) {
    let value = Math.round(step * (idx + 1));
    if (value % ORDER_DIGITS.length === 0) value += 1;
    let key = "";
    for (let digit = 0; digit < width; digit += 1) {
      key = ORDER_DIGITS.charAt(value % ORDER_DIGITS.length) + key;
      value = Math.floor(value / ORDER_DIGITS.length);
    }
    keys.push(key);
  }
  return keys;
}

export function topOfPinnedOrderKey(
  threads: Iterable<Pick<WireOrchestrationV2ThreadShell, "pinnedAt" | "pinOrderKey">>,
): string | null {
  let firstKey: string | null = null;
  for (const thread of threads) {
    if (thread.pinnedAt == null) continue;
    const key = thread.pinOrderKey;
    if (!key) continue;
    if (firstKey === null || compareOrderKey(key, firstKey) < 0) {
      firstKey = key;
    }
  }
  const between = orderKeyBetween(null, firstKey);
  if (between !== null || firstKey === null) return between;
  // Nothing fits below a corrupt minimum like "a"; the leading tier still sorts ahead of plain keys.
  const leadingKey = LEADING_ORDER_TIER + orderMidpoint("", "");
  return compareOrderKey(leadingKey, firstKey) < 0 ? leadingKey : null;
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
  const spreadKeys = generateSpreadOrderKeys(orderedThreads.length);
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
      const candidate = orderKeyBetween(prevKey, nextKey);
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
    const candidate = prevTier === 2 ? orderKeyBetween(prevKey, null) : orderKeyBetween(null, null);
    if (candidate !== null) {
      return [{ threadId: draggedId, orderKey: candidate }];
    }
    return buildSpreadUpdates(nextOrder, section);
  }

  if (nextTier !== 1) {
    const candidate =
      prev === undefined || prevTier === 1
        ? orderKeyBetween(null, nextKey)
        : orderKeyBetween(prevKey, nextKey);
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
