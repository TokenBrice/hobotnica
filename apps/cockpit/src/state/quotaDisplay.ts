import type { WireProviderStatus } from "@hobotnica/contracts/cockpitWireTypes";
import {
  evaluateQuotaWindow,
  resolveQuotaShortLabel,
  selectProviderQuotaWindows,
  type QuotaMicroBarWindow,
} from "./providerOptions.ts";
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

// Gemini and Claude/GPT spend separate Antigravity allowances. A single dial must
// never pair a 5h reading from one family with a weekly reading from the other.
function familyWindows(windows: ReadonlyArray<QuotaMicroBarWindow>, model?: string) {
  const gemini = windows.filter((window) => window.id.startsWith("gemini-"));
  const thirdParty = windows.filter((window) => window.id.startsWith("third-party-"));
  if (!model) return gemini.length > 0 ? gemini : thirdParty;
  if (/gemini/i.test(model)) return gemini;
  if (/claude|gpt/i.test(model)) return thirdParty;
  return [];
}

export function displayQuotaWindows(provider: WireProviderStatus | null, model?: string) {
  const native = selectProviderQuotaWindows(provider, model);
  const dashboard = native.length === 0 ? provider?.dashboardUsageLimits : undefined;
  const limits = dashboard ?? provider?.usageLimits;
  const windows = dashboard
    ? dashboard.windows.map((window) => {
        const value = evaluateQuotaWindow(window, Date.parse(dashboard.checkedAt));
        return { ...value, shortLabel: resolveQuotaShortLabel(value) };
      })
    : native;
  const dialWindows =
    dashboard && provider?.driver === "antigravity" ? familyWindows(windows, model) : windows;
  return { windows, dialWindows, limits, dashboard };
}
