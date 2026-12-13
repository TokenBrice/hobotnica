import { getLanguage, getT, type Translator } from "../i18n/index.ts";
import { parseIsoMs } from "./valueHelpers.ts";
import type {
  WireProviderStatus,
  WireServerProviderDashboardBalance,
} from "@hobotnica/contracts/cockpitWireTypes";
import {
  evaluateQuotaWindow,
  resolveQuotaShortLabel,
  selectProviderQuotaWindows,
  type QuotaMicroBarWindow,
} from "./providerOptions.ts";
const MAX_AGE_MS = 7 * 24 * 60 * 60_000;
const USD = {
  en: new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }),
  "sr-Cyrl": new Intl.NumberFormat("sr-Cyrl", { style: "currency", currency: "USD" }),
};

export function formatDashboardMoney(amount: number): string {
  return USD[getLanguage()].format(amount);
}

export function balanceSummary(
  reading: WireServerProviderDashboardBalance,
  t: Translator = getT("grid"),
) {
  const amount = formatDashboardMoney(reading.balance);
  return reading.spentToday === undefined
    ? t("Balance {amount}", { amount })
    : t("{amount} · ~{spent} today", { amount, spent: formatDashboardMoney(reading.spentToday) });
}

// A dashboard reading may outlive the socket that delivered it. Match the local cache's
// expiry even if the dashboard stops updating or the app is disconnected.
export function dashboardSnapshot(providers: ReadonlyArray<WireProviderStatus>, now: number) {
  let deadline = Infinity;
  const currentProviders = providers.map<WireProviderStatus>((provider) => {
    const balance = provider.dashboardBalance;
    if (balance) {
      const checked = Date.parse(balance.checkedAt);
      const expiry = checked + MAX_AGE_MS;
      if (
        !(expiry > now) ||
        checked > now + 5 * 60_000 ||
        !Number.isFinite(balance.balance) ||
        balance.currency !== "USD"
      ) {
        const { dashboardBalance: _expired, ...rest } = provider;
        return rest;
      }
      deadline = Math.min(deadline, expiry);
      // Caelestia estimates spend from same-day samples, using the desktop's local midnight.
      const day = new Date(now);
      const start = day.setHours(0, 0, 0, 0);
      const next = day.setHours(24, 0, 0, 0);
      const since = parseIsoMs(balance.since ?? null);
      const { spentToday, topUp, since: _since, ...account } = balance;
      if (since === null || since < start || since >= next || checked < start || checked >= next) {
        return { ...provider, dashboardBalance: account };
      }
      deadline = Math.min(deadline, next);
      if (topUp || spentToday === undefined || !Number.isFinite(spentToday) || spentToday < 0) {
        return { ...provider, dashboardBalance: topUp ? { ...account, topUp: true } : account };
      }
      return provider;
    }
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
  if (!model || /^(?:(?:google|models)\/)?(?:gemini|gemma)(?:[-._]|$)/i.test(model.trim()))
    return gemini;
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

const KNOWN_QUOTA_WINDOW_LABELS: ReadonlySet<string> = new Set([
  "Gemini 5h",
  "Gemini weekly",
  "Claude/GPT 5h",
  "Claude/GPT weekly",
  "5h",
  "7d",
  "30d",
  "Session",
  "Weekly",
  "Monthly",
  "Monthly credit limit",
  "Monthly spend",
]);

/** Translates server-defined Caelestia/provider quota labels only; arbitrary labels pass through. */
export function formatQuotaWindowLabel(label: string, t: Translator = getT("grid")): string {
  if (KNOWN_QUOTA_WINDOW_LABELS.has(label)) return t(label);
  if (label.startsWith("Weekly · ")) {
    const scope = label.slice("Weekly · ".length);
    if (scope.length > 0) return t("Weekly · {scope}", { scope });
  }
  return label;
}

const RESET_DAYS_HOURS = /^(\d+)d (\d+)h$/u;
const RESET_DAYS = /^(\d+)d$/u;
const RESET_HOURS_MINUTES = /^(\d+)h (\d+)m$/u;
const RESET_HOURS = /^(\d+)h$/u;
const RESET_MINUTES = /^(\d+)m$/u;

export function formatResetDuration(duration: string, t: Translator = getT("grid")): string {
  if (duration === "now") return t("now");
  if (duration === "<1m") return t("<1m");
  let match = RESET_DAYS_HOURS.exec(duration);
  if (match !== null) return t("{days}d {hours}h", { days: match[1]!, hours: match[2]! });
  match = RESET_DAYS.exec(duration);
  if (match !== null) return t("{days}d", { days: match[1]! });
  match = RESET_HOURS_MINUTES.exec(duration);
  if (match !== null) return t("{hours}h {minutes}m", { hours: match[1]!, minutes: match[2]! });
  match = RESET_HOURS.exec(duration);
  if (match !== null) return t("{hours}h", { hours: match[1]! });
  match = RESET_MINUTES.exec(duration);
  if (match !== null) return t("{minutes}m", { minutes: match[1]! });
  return duration;
}

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

/** Milliseconds until `formatAge` would print a different label; null when the time is unknown. */
export function msUntilAgeChanges(fromIso: string | null, nowMs: number): number | null {
  const fromMs = parseIsoMs(fromIso);
  if (fromMs === null) return null;
  const elapsed = Math.max(0, nowMs - fromMs);
  const step = elapsed < 48 * HOUR_MS ? (elapsed < HOUR_MS ? MINUTE_MS : HOUR_MS) : 24 * HOUR_MS;
  const boundary = fromMs + (Math.floor(elapsed / step) + 1) * step;
  const wait = Math.max(1_000, boundary - nowMs);
  // A future-dated report (clock skew) re-checks hourly instead of sleeping until it ages.
  return nowMs < fromMs ? Math.min(HOUR_MS, wait) : wait;
}
