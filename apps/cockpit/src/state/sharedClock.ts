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

function createClockStore(granularityMs: number) {
  let current = Date.now();
  const step = granularityMs >= 500 ? granularityMs - 50 : granularityMs;
  const advance = (now: number) => {
    if (Math.abs(now - current) < step) return false;
    current = now;
    return true;
  };
  return {
    subscribe: (notify: () => void) =>
      subscribeSharedTick((now) => {
        if (advance(now)) notify();
      }),
    read: () => {
      advance(Date.now());
      return current;
    },
  };
}

/**
 * Shares the single 1s interval across elapsed timers and clocks; runs only while at least one
 * subscriber is enabled and re-renders only when time advances by at least `granularityMs`.
 */
export function useSharedClock(enabled: boolean, granularityMs = TICK_MS): number {
  const store = useMemo(() => createClockStore(granularityMs), [granularityMs]);
  return useSyncExternalStore(enabled ? store.subscribe : noop, store.read, store.read);
}
