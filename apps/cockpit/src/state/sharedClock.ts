import { useMemo, useSyncExternalStore } from "react";

const TICK_MS = 1_000;
const listeners = new Set<(nowMs: number) => void>();
let intervalId: ReturnType<typeof setInterval> | null = null;
const noop = () => () => {};

function stopIfIdle(): void {
  if (listeners.size === 0 && intervalId !== null) {
    clearInterval(intervalId);
    intervalId = null;
  }
}

export function subscribeSharedTick(listener: (nowMs: number) => void): () => void {
  listeners.add(listener);
  intervalId ??= setInterval(() => {
    const now = Date.now();
    for (const fn of listeners) fn(now);
    stopIfIdle();
  }, TICK_MS);
  return () => {
    listeners.delete(listener);
    stopIfIdle();
  };
}

export function getSharedClockListenerCountForTest(): number {
  return listeners.size;
}

export function resetSharedClockForTest(): void {
  if (intervalId !== null) {
    clearInterval(intervalId);
    intervalId = null;
  }
  listeners.clear();
}

function normalizeGranularityMs(granularityMs: number): number {
  if (!Number.isFinite(granularityMs)) return TICK_MS;
  return Math.max(1, Math.floor(granularityMs));
}

function createClockStore(granularityMs: number, stopAtMs?: number) {
  let current = Date.now();
  const safeGranularity = normalizeGranularityMs(granularityMs);
  const step = safeGranularity >= 500 ? safeGranularity - 50 : safeGranularity;
  const advance = (now: number) => {
    if (Math.abs(now - current) < step) return false;
    current = now;
    return true;
  };
  return {
    subscribe: (notify: () => void) => {
      if (advance(Date.now())) notify();
      if (stopAtMs !== undefined && current >= stopAtMs) {
        return () => {};
      }
      let unsub: (() => void) | null = null;
      unsub = subscribeSharedTick((now) => {
        if (advance(now)) notify();
        if (stopAtMs !== undefined && current >= stopAtMs) {
          unsub?.();
          unsub = null;
        }
      });
      return () => {
        unsub?.();
        unsub = null;
      };
    },
    read: () => current,
  };
}

/**
 * Shares the single 1s interval across elapsed timers and clocks; runs only while at least one
 * subscriber is enabled and re-renders only when time advances by at least `granularityMs`.
 */
export function useSharedClock(
  enabled: boolean,
  granularityMs = TICK_MS,
  stopAtMs?: number,
): number {
  const safeGranularity = normalizeGranularityMs(granularityMs);
  const normalizedStopAtMs =
    stopAtMs !== undefined && Number.isFinite(stopAtMs) ? stopAtMs : undefined;
  const store = useMemo(
    () => createClockStore(safeGranularity, normalizedStopAtMs),
    [safeGranularity, normalizedStopAtMs],
  );
  return useSyncExternalStore(enabled ? store.subscribe : noop, store.read, store.read);
}
