import type {
  WireProviderStatus,
  WireServerProviderDashboardBalance,
} from "@hobotnica/contracts/cockpitWireTypes";

import type { Translator } from "../../i18n/index.ts";
import {
  QUOTA_LOW_REMAINING_THRESHOLD_PERCENT,
  type QuotaMicroBarWindow,
} from "../../state/providerOptions.ts";
import { parseIsoMs } from "../../state/valueHelpers.ts";
import type { CockpitRpcConnectionState } from "../../wire/rpcClient.ts";
import {
  type GridSource,
  type QuotaFreshnessKind,
  type QuotaReadout,
  quotaFreshness,
  readQuota,
  selectApplicableQuota,
} from "./gridWorkload.ts";

export type CapacityTone = "ok" | "warn" | "fail" | "cyan" | "brand" | "neutral";
export type MeshHealth = "ok" | "auth" | "unavailable";
export type ProviderHealthDetail =
  | "ok"
  | "disabled"
  | "not-installed"
  | "unavailable"
  | "error"
  | "unauthenticated";
export type CapacityAlertKind =
  | "exhausted"
  | "balance-empty"
  | "low"
  | "probe-failed"
  | "stale"
  | null;
export type AllowanceBucket = "healthy" | "low" | "unknown" | "refresh-failed" | "exhausted";

export interface ProviderCapacitySubject {
  readonly provider: WireProviderStatus;
  readonly health?: MeshHealth;
  readonly refreshError?: string | null;
}

export interface AssessProviderCapacityOptions {
  readonly quota?: QuotaReadout;
  readonly model?: string | undefined;
  readonly applicableModels?: ReadonlyArray<string | undefined>;
}

export interface ProviderCapacityAssessment<
  TEntry extends ProviderCapacitySubject = ProviderCapacitySubject,
> {
  readonly entry: TEntry;
  readonly health: MeshHealth;
  readonly detailedHealth: ProviderHealthDetail;
  readonly refreshError: string | null;
  readonly quota: QuotaReadout;
  readonly tightestWindow: QuotaMicroBarWindow | null;
  readonly isPrepaid: boolean;
  readonly balance: WireServerProviderDashboardBalance | undefined;
  readonly checkedAt: string | null;
  readonly probeFailed: boolean;
  readonly freshness: QuotaFreshnessKind;
  readonly reportedFreshness: QuotaFreshnessKind;
  readonly stale: boolean;
  readonly operationalTone: CapacityTone;
  readonly capacityAlert: CapacityAlertKind;
  readonly allowanceBucket: AllowanceBucket;
  readonly isExhausted: boolean;
  readonly isApplicableExhausted: boolean;
  readonly hasRefreshFailure: boolean;
  readonly ledTone: CapacityTone;
  readonly primaryNextStep: "connections" | "limits" | null;
}

export interface RemediationAdvice {
  readonly kind: string;
  readonly text: string;
}

export function providerHealthDetailOf(provider: WireProviderStatus): ProviderHealthDetail {
  if (!provider.enabled || provider.status === "disabled") return "disabled";
  if (!provider.installed) return "not-installed";
  if (provider.availability === "unavailable") return "unavailable";
  if (provider.status === "error") return "error";
  if (provider.auth.status === "unauthenticated") return "unauthenticated";
  return "ok";
}

export function meshHealthOf(provider: WireProviderStatus): MeshHealth {
  const detail = providerHealthDetailOf(provider);
  if (detail === "ok") return "ok";
  if (detail === "unauthenticated") return "auth";
  return "unavailable";
}

/** Shows the instance id when the display name hides it or several instances share a driver. */
export function instanceCaptionOf(
  provider: WireProviderStatus,
  providers: ReadonlyArray<WireProviderStatus>,
): string | null {
  const shared = providers.filter((entry) => entry.driver === provider.driver).length > 1;
  const named =
    provider.displayName !== undefined &&
    provider.displayName.length > 0 &&
    provider.displayName.toLowerCase() !== provider.instanceId.toLowerCase();
  if (provider.driver === provider.instanceId) return shared ? provider.instanceId : null;
  return shared || named ? `${provider.instanceId} · ${provider.driver}` : null;
}

export function tightestReportedWindow(
  windows: ReadonlyArray<QuotaMicroBarWindow>,
): QuotaMicroBarWindow | null {
  let tightest: QuotaMicroBarWindow | null = null;
  for (const window of windows) {
    if (
      tightest === null ||
      window.remainingPercent < tightest.remainingPercent ||
      (window.remainingPercent === tightest.remainingPercent &&
        window.isWarning &&
        !tightest.isWarning)
    ) {
      tightest = window;
    }
  }
  return tightest;
}

export function operationalToneOf(health: MeshHealth, refreshError: string | null): CapacityTone {
  if (refreshError !== null || health === "unavailable") return "fail";
  if (health === "auth") return "warn";
  return "ok";
}

export function operationalDetailOf(
  entry: Pick<ProviderCapacitySubject, "provider" | "health">,
  t: Translator,
): string | null {
  const health = entry.health ?? meshHealthOf(entry.provider);
  if (health === "ok") return null;
  if (health === "auth") {
    const message = entry.provider.message?.trim();
    return message !== undefined && message.length > 0
      ? `${t("Not authenticated")} · ${message}`
      : t("Not authenticated");
  }
  const reason = entry.provider.unavailableReason?.trim();
  if (reason !== undefined && reason.length > 0) return reason;
  const message = entry.provider.message?.trim();
  if (message !== undefined && message.length > 0) return message;
  if (!entry.provider.enabled || entry.provider.status === "disabled") return t("Disabled");
  if (!entry.provider.installed) return t("Not installed");
  return t("Provider error");
}

function allowanceBucketOf(
  isPrepaid: boolean,
  balance: WireServerProviderDashboardBalance | undefined,
  quota: QuotaReadout,
  nowMs: number,
): AllowanceBucket {
  if (isPrepaid) {
    if (balance === undefined) return "unknown";
    if (balance.lastProbeFailed) return "refresh-failed";
    return balance.balance <= 0 ? "exhausted" : "healthy";
  }
  if (quota.state === "limited") return "exhausted";
  if (quota.state === "refresh-failed") return "refresh-failed";
  if (quota.state === "reported") {
    return quota.dialWindows.some((window) => isWindowLowAt(window, nowMs)) ? "low" : "healthy";
  }
  return "unknown";
}

/**
 * Single source of truth for provider health, prepaid DeepSeek balance, tightest quota window,
 * freshness (probe-failure vs aged/disconnected), operational tone, and capacity alerts.
 */
export function assessProviderCapacity<TEntry extends ProviderCapacitySubject>(
  entry: TEntry,
  now: number,
  connectionState: CockpitRpcConnectionState,
  options?: AssessProviderCapacityOptions,
): ProviderCapacityAssessment<TEntry> {
  const provider = entry.provider;
  const detailedHealth = providerHealthDetailOf(provider);
  const health = entry.health ?? meshHealthOf(provider);
  const refreshError = entry.refreshError ?? provider.modelRefreshError ?? null;
  const quota =
    options?.quota ??
    (options?.applicableModels !== undefined
      ? selectApplicableQuota(provider, options.applicableModels, now)
      : readQuota(provider, options?.model, now));
  const isPrepaid = provider.driver === "deepseek";
  const balance = provider.dashboardBalance;
  const operationalTone = operationalToneOf(health, refreshError);
  const tightestWindow = tightestReportedWindow(quota.windows);
  const hasReportedReading = isPrepaid ? balance !== undefined : quota.windows.length > 0;
  const checkedAt = isPrepaid ? (balance?.checkedAt ?? null) : quota.checkedAt;
  const probeFailed = isPrepaid ? balance?.lastProbeFailed === true : quota.lastProbeFailed;
  const freshness = quotaFreshness(checkedAt, connectionState, probeFailed, now);
  const reportedFreshness: QuotaFreshnessKind = hasReportedReading ? freshness : "unknown";
  const stale =
    freshness === "disconnected" || freshness === "probe-failed" || freshness === "aged";
  const hasExhaustedWindow =
    quota.exhausted ||
    (quota.source === "dashboard" &&
      quota.state === "reported" &&
      quota.windows.some((window) => window.remainingPercent <= 0));
  const hasLowWindow =
    quota.state === "reported" &&
    quota.windows.some((window) => window.remainingPercent > 0 && isWindowLowAt(window, now));
  const isEmptyProbeFailure = quota.windows.length === 0 && quota.state === "refresh-failed";

  let capacityAlert: CapacityAlertKind = null;
  if (health === "ok") {
    if (isPrepaid) {
      if (balance !== undefined && balance.balance <= 0) {
        capacityAlert = "balance-empty";
      } else if (reportedFreshness === "probe-failed") {
        capacityAlert = "probe-failed";
      } else if (reportedFreshness === "aged" || reportedFreshness === "disconnected") {
        capacityAlert = "stale";
      }
    } else if (hasExhaustedWindow) {
      capacityAlert = "exhausted";
    } else if (isEmptyProbeFailure || reportedFreshness === "probe-failed") {
      capacityAlert = "probe-failed";
    } else if (reportedFreshness === "aged" || reportedFreshness === "disconnected") {
      capacityAlert = "stale";
    } else if (hasLowWindow) {
      capacityAlert = "low";
    }
  }

  const isExhausted = capacityAlert === "exhausted" || capacityAlert === "balance-empty";
  const isApplicableExhausted =
    health === "ok" &&
    (isPrepaid ? balance !== undefined && balance.balance <= 0 : quota.exhausted);
  const hasRefreshFailure =
    refreshError !== null ||
    (isPrepaid
      ? balance?.lastProbeFailed === true
      : quota.state === "refresh-failed" || quota.lastProbeFailed);
  const ledTone: CapacityTone =
    operationalTone !== "ok" ? operationalTone : capacityAlert !== null ? "warn" : "ok";
  const primaryNextStep: "connections" | "limits" | null =
    operationalTone !== "ok" ||
    capacityAlert === "balance-empty" ||
    capacityAlert === "probe-failed" ||
    capacityAlert === "stale"
      ? "connections"
      : capacityAlert === "exhausted" || capacityAlert === "low"
        ? "limits"
        : null;
  const allowanceBucket = allowanceBucketOf(isPrepaid, balance, quota, now);

  return {
    entry,
    health,
    detailedHealth,
    refreshError,
    quota,
    tightestWindow,
    isPrepaid,
    balance,
    checkedAt,
    probeFailed,
    freshness,
    reportedFreshness,
    stale,
    operationalTone,
    capacityAlert,
    allowanceBucket,
    isExhausted,
    isApplicableExhausted,
    hasRefreshFailure,
    ledTone,
    primaryNextStep,
  };
}

export function resolveProviderRemediation({
  source,
  assessment,
  t,
}: {
  readonly source: GridSource;
  readonly assessment: ProviderCapacityAssessment | null;
  readonly t: Translator;
}): RemediationAdvice | null {
  if (source.kind === "missing") {
    return {
      kind: "missing",
      text: t("Configure instance {instance} in Provider settings or reassign affected seats.", {
        instance: source.instanceId ?? "",
      }),
    };
  }
  if (source.kind === "unknown") {
    return {
      kind: "ambiguous",
      text: t(
        "Assign an exact provider instance ID in the roster or launch settings so seats map unambiguously.",
      ),
    };
  }
  if (source.kind === "inherited") {
    return {
      kind: "inherited",
      text: t(
        "These seats inherit the launching thread's provider unless you target a specific instance.",
      ),
    };
  }
  if (assessment === null) return null;
  if (assessment.health === "unavailable") {
    return {
      kind: "unavailable",
      text: t(
        "Install, enable, or repair this provider in Provider settings and inspect Diagnostics.",
      ),
    };
  }
  if (assessment.health === "auth") {
    return {
      kind: "auth",
      text: t("Sign in to this provider in Provider settings before launching seats."),
    };
  }
  const { quota, freshness, isPrepaid, balance, refreshError } = assessment;
  if (refreshError !== null || quota.state === "refresh-failed" || freshness === "probe-failed") {
    return {
      kind: "refresh-failed",
      text: t("Retry Refresh All in Diagnostics or verify credentials in Provider settings."),
    };
  }
  if (isPrepaid) {
    if (balance === undefined) {
      return {
        kind: "balance-unavailable",
        text: t("Check DeepSeek credentials in Provider settings or refresh Caelestia."),
      };
    }
    if (balance.balance <= 0) {
      return {
        kind: "exhausted",
        text: t("Top up this DeepSeek account or pick another provider for planned seats."),
      };
    }
    if (balance.topUp) {
      return {
        kind: "prepaid-top-up",
        text: t(
          "A balance top-up reset today's baseline; daily spend resumes after the next day's samples.",
        ),
      };
    }
    if (balance.spentToday === undefined) {
      return {
        kind: "prepaid-no-daily",
        text: t(
          "Keep working normally; today's estimate appears after a second balance sample today.",
        ),
      };
    }
    if (freshness === "disconnected") {
      return {
        kind: "stale",
        text: t(
          "Wait for the local server to reconnect before relying on cached allowance readings.",
        ),
      };
    }
    return null;
  }
  if (quota.exhausted) {
    return {
      kind: "exhausted",
      text: t(
        "Wait for the reset, pick another provider for planned seats, or review failover in Provider settings.",
      ),
    };
  }
  if (freshness === "disconnected") {
    return {
      kind: "stale",
      text: t(
        "Wait for the local server to reconnect before relying on cached allowance readings.",
      ),
    };
  }
  if (freshness === "aged") {
    return {
      kind: "stale",
      text: t(
        "This reading is older than 6 hours. Run Refresh All in Diagnostics to verify current allowance.",
      ),
    };
  }
  if (quota.state === "unsupported") {
    return {
      kind: "quota-unsupported",
      text: t(
        "This CLI does not report usage windows; monitor limits on the provider's own dashboard.",
      ),
    };
  }
  if (quota.state === "unknown") {
    return {
      kind: "quota-unknown",
      text: t(
        "No allowance window is reported yet. Run Refresh All in Diagnostics or check Provider settings.",
      ),
    };
  }
  return null;
}

export interface WindowPaceEvaluation {
  /** Expected remaining percentage at `nowMs` (0..100), or null when reset/duration is unknown. */
  readonly paceTickPercent: number | null;
  /** True when consumption outpaces elapsed window time (remaining < expected remaining). */
  readonly isBehindPace: boolean;
}

const DEFAULT_PACE_DURATION_MINS: Readonly<Record<QuotaMicroBarWindow["kind"], number | null>> = {
  session: 5 * 60,
  weekly: 7 * 24 * 60,
  monthly: 30 * 24 * 60,
  other: null,
};

/**
 * Computes a remaining-bar pace tick position (0..100%) and behind-pace flag against `nowMs`.
 * Falls back to the window's pre-evaluated pace ratio when reset timing is unavailable.
 */
export function evaluateWindowPace(
  window: QuotaMicroBarWindow,
  nowMs: number,
): WindowPaceEvaluation {
  const resetMs = parseIsoMs(window.resetsAt);
  if (nowMs > 0 && resetMs !== null) {
    if (resetMs <= nowMs) {
      return { paceTickPercent: null, isBehindPace: false };
    }
    let durationMs: number | null = null;
    if (
      window.resetsInMs !== null &&
      window.elapsedRatio !== null &&
      window.elapsedRatio > 0 &&
      window.elapsedRatio < 0.9999
    ) {
      durationMs = window.resetsInMs / (1 - window.elapsedRatio);
    } else {
      const fallbackMins = DEFAULT_PACE_DURATION_MINS[window.kind];
      if (fallbackMins !== null) durationMs = fallbackMins * 60_000;
    }
    if (durationMs !== null && durationMs > 0) {
      const remainingMs = resetMs - nowMs;
      const remainingRatio = Math.max(0, Math.min(1, remainingMs / durationMs));
      const paceTickPercent = Math.round(remainingRatio * 100);
      return {
        paceTickPercent,
        isBehindPace: window.remainingPercent < remainingRatio * 100,
      };
    }
  }
  return {
    paceTickPercent: window.paceTickRatio === null ? null : Math.round(window.paceTickRatio * 100),
    isBehindPace: window.isBehindPace,
  };
}

/** True when a non-expired window is at or below the low-remaining quota threshold (~20%). */
export function isWindowLowAt(window: QuotaMicroBarWindow, nowMs: number): boolean {
  const resetMs = parseIsoMs(window.resetsAt);
  if (nowMs > 0 && resetMs !== null && resetMs <= nowMs) return false;
  return window.remainingPercent <= QUOTA_LOW_REMAINING_THRESHOLD_PERCENT;
}

/** True when burn pace materially outstrips elapsed time, used for muted Inspector telemetry only. */
export function isMateriallyBehindPace(window: QuotaMicroBarWindow, nowMs: number): boolean {
  if (window.remainingPercent <= 0) return false;
  const pace = evaluateWindowPace(window, nowMs);
  if (pace.paceTickPercent === null) return false;
  const elapsedPercent = 100 - pace.paceTickPercent;
  return elapsedPercent >= 15 && pace.paceTickPercent - window.remainingPercent >= 15;
}

export interface SecondaryPoolSummary {
  readonly family: string;
  readonly windows: ReadonlyArray<QuotaMicroBarWindow>;
  readonly tightest: QuotaMicroBarWindow;
}

/**
 * Extracts a secondary quota pool when a provider reports separate model-family buckets
 * (for example Antigravity's Gemini and Claude/GPT pools) without mixing them onto one bar.
 */
export function secondaryQuotaPoolOf(
  provider: WireProviderStatus | null,
  quota: QuotaReadout,
): SecondaryPoolSummary | null {
  if (provider?.driver !== "antigravity" || quota.windows.length <= quota.dialWindows.length) {
    return null;
  }
  const primaryIds = new Set(quota.dialWindows.map((window) => window.id));
  const otherWindows = quota.windows.filter((window) => !primaryIds.has(window.id));
  const tightest = tightestReportedWindow(otherWindows);
  if (tightest === null) return null;
  const family = otherWindows.some((window) => window.id.startsWith("third-party-"))
    ? "Claude/GPT"
    : otherWindows.some((window) => window.id.startsWith("gemini-"))
      ? "Gemini"
      : null;
  if (family === null) return null;
  return { family, windows: otherWindows, tightest };
}

/** Finds the newest allowance sample timestamp and whether any window carries a reset countdown. */
export function summarizeProviderClock(
  readouts: ReadonlyArray<{
    readonly provider: WireProviderStatus;
    readonly quota: QuotaReadout;
  }>,
): { readonly newestCheckedAt: string | null; readonly hasResetCountdown: boolean } {
  let newestCheckedAt: string | null = null;
  let newestCheckedMs = -Infinity;
  let hasResetCountdown = false;
  for (const { provider, quota } of readouts) {
    const isPrepaid = provider.driver === "deepseek";
    const checkedAt = isPrepaid ? (provider.dashboardBalance?.checkedAt ?? null) : quota.checkedAt;
    const checkedMs = parseIsoMs(checkedAt);
    if (checkedAt !== null && checkedMs !== null && checkedMs > newestCheckedMs) {
      newestCheckedMs = checkedMs;
      newestCheckedAt = checkedAt;
    }
    if (
      !isPrepaid &&
      (provider.usageLimits?.windows.some((window) => window.resetsAt !== undefined) ||
        quota.windows.some((window) => window.resetsAt !== null && window.resetsAt !== undefined))
    ) {
      hasResetCountdown = true;
    }
  }
  return { newestCheckedAt, hasResetCountdown };
}
