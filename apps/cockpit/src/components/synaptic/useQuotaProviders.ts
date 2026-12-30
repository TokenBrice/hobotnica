import type { WireProviderStatus } from "@hobotnica/contracts/cockpitWireTypes";
import { useCallback, useMemo, useSyncExternalStore } from "react";

import { dashboardSnapshot, msUntilAgeChanges } from "../../state/quotaDisplay.ts";

function createTimestampStore() {
  let current = Date.now();
  return {
    publish(next: number): boolean {
      if (current === next) return false;
      current = next;
      return true;
    },
    getSnapshot: () => current,
  };
}

export function useQuotaProviders(reported: ReadonlyArray<WireProviderStatus>) {
  const store = useMemo(() => createTimestampStore(), []);
  const hasDashboard = reported.some(
    (provider) => provider.dashboardUsageLimits || provider.dashboardBalance,
  );

  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      if (!hasDashboard) return () => undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const schedule = () => {
        clearTimeout(timer);
        if (document.visibilityState === "hidden") return;
        const now = Date.now();
        if (store.publish(now)) onStoreChange();
        const { deadline } = dashboardSnapshot(reported, now);
        if (Number.isFinite(deadline) && now < deadline) {
          timer = setTimeout(schedule, deadline - now);
        }
      };
      schedule();
      document.addEventListener("visibilitychange", schedule);
      return () => {
        clearTimeout(timer);
        document.removeEventListener("visibilitychange", schedule);
      };
    },
    [hasDashboard, reported, store],
  );

  const epoch = useSyncExternalStore(subscribe, store.getSnapshot, store.getSnapshot);
  return useMemo(() => dashboardSnapshot(reported, epoch).providers, [reported, epoch]);
}

/**
 * Recheck the earliest age boundary and active countdowns while visible. React Activity runs the
 * cleanup while the lens is hidden, and a hidden document schedules nothing until it shows again.
 * Callers memoize `checkedAts`: a new array re-arms the clock.
 */
export function useQuotaClock(checkedAts: ReadonlyArray<string>, countdown: boolean): number {
  const store = useMemo(() => createTimestampStore(), []);

  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const arm = () => {
        clearTimeout(timer);
        timer = undefined;
        if (globalThis.document?.visibilityState === "hidden") return;
        const current = Date.now();
        if (store.publish(current)) onStoreChange();
        const wait = Math.min(
          countdown ? 60_000 : Infinity,
          ...checkedAts.map((checkedAt) => msUntilAgeChanges(checkedAt, current) ?? Infinity),
        );
        if (Number.isFinite(wait)) timer = setTimeout(arm, wait);
      };
      arm();
      globalThis.document?.addEventListener("visibilitychange", arm);
      return () => {
        clearTimeout(timer);
        globalThis.document?.removeEventListener("visibilitychange", arm);
      };
    },
    [checkedAts, countdown, store],
  );

  return useSyncExternalStore(subscribe, store.getSnapshot, store.getSnapshot);
}
