import type { WireProviderStatus } from "@hobotnica/contracts/cockpitWireTypes";
import { useEffect, useMemo, useState } from "react";

const MAX_AGE_MS = 7 * 24 * 60 * 60_000;

// A dashboard reading may outlive the socket that delivered it. Match the local cache's
// expiry even if the dashboard stops updating or the app is disconnected.
export function dashboardSnapshot(providers: ReadonlyArray<WireProviderStatus>, now: number) {
  let deadline = Infinity;
  const currentProviders = providers.map<WireProviderStatus>((provider) => {
    const limits = provider.dashboardUsageLimits;
    if (!limits) return provider;
    const checked = Date.parse(limits.checkedAt);
    const windows = limits.windows.filter((window) => {
      const reset = window.resetsAt
        ? Date.parse(window.resetsAt)
        : checked + (window.windowDurationMins ?? 0) * 60_000;
      const expiry = Math.min(checked + MAX_AGE_MS, reset);
      if (!(expiry > now) || checked > now + 5 * 60_000) return false;
      deadline = Math.min(deadline, expiry);
      return true;
    });
    if (!windows.length) {
      const { dashboardUsageLimits: _expired, ...rest } = provider;
      return rest;
    }
    if (windows.length === limits.windows.length) return provider;
    return { ...provider, dashboardUsageLimits: { ...limits, windows } };
  });
  return { providers: currentProviders, deadline };
}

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
