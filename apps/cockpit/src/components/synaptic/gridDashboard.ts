import type { WireProviderStatus } from "@hobotnica/contracts/cockpitWireTypes";
import { useEffect, useMemo, useState } from "react";

import { dashboardSnapshot } from "../../state/quotaDisplay.ts";
export function useGridProviders(reported: ReadonlyArray<WireProviderStatus>) {
  const [epoch, setEpoch] = useState(Date.now);
  const { providers, deadline } = useMemo(
    () => dashboardSnapshot(reported, epoch),
    [reported, epoch],
  );
  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- expire cached dashboard windows at their actual deadlines and on resuming a hidden lens
  useEffect(() => {
    if (!reported.some((provider) => provider.dashboardUsageLimits)) return;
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
