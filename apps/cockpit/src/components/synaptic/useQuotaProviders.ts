import type { WireProviderStatus } from "@hobotnica/contracts/cockpitWireTypes";
import { useEffect, useMemo, useState } from "react";

import { dashboardSnapshot, msUntilAgeChanges } from "../../state/quotaDisplay.ts";
export function useQuotaProviders(reported: ReadonlyArray<WireProviderStatus>) {
  const [epoch, setEpoch] = useState(Date.now);
  const { providers, deadline } = useMemo(
    () => dashboardSnapshot(reported, epoch),
    [reported, epoch],
  );
  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- expire cached dashboard windows at their actual deadlines and on resuming a hidden lens
  useEffect(() => {
    if (!reported.some((provider) => provider.dashboardUsageLimits || provider.dashboardBalance))
      return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      clearTimeout(timer);
      if (document.visibilityState === "hidden") return;
      const now = Date.now();
      setEpoch(now);
      if (Number.isFinite(deadline) && now < deadline) timer = setTimeout(schedule, deadline - now);
    };
    schedule();
    document.addEventListener("visibilitychange", schedule);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", schedule);
    };
  }, [reported, deadline]);
  return providers;
}

/**
 * Recheck the age boundary and active countdowns while visible. React Activity runs the
 * cleanup while the lens is hidden, and a hidden document schedules nothing until it shows again.
 */
export function useQuotaClock(fromIso: string | null, countdown: boolean): number {
  const [now, setNow] = useState(Date.now);
  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- keeps a wall-clock timer and page visibility in step with the shown age label
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const arm = () => {
      clearTimeout(timer);
      timer = undefined;
      if (globalThis.document?.visibilityState === "hidden") return;
      const current = Date.now();
      setNow(current);
      const age = msUntilAgeChanges(fromIso, current);
      const wait = countdown ? Math.min(age ?? Infinity, 60_000) : age;
      if (wait !== null) timer = setTimeout(arm, wait);
    };
    arm();
    globalThis.document?.addEventListener("visibilitychange", arm);
    return () => {
      clearTimeout(timer);
      globalThis.document?.removeEventListener("visibilitychange", arm);
    };
  }, [fromIso, countdown]);
  return now;
}
