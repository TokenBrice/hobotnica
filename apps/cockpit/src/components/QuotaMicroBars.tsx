import type { WireProviderStatus } from "@hobotnica/contracts/cockpitWireTypes";
import { useMemo } from "react";

import {
  QUOTA_WARNING_COLOR,
  summarizeProviderQuota,
  type QuotaWindowEvaluation,
} from "../state/providerOptions.ts";

export interface QuotaMicroBarWindow extends QuotaWindowEvaluation {
  readonly shortLabel: string;
}

export interface QuotaMicroBarsProps {
  readonly provider: WireProviderStatus | null;
  readonly layout?: "inline" | "stacked" | undefined;
  readonly className?: string | undefined;
}

function resolveShortLabel(win: QuotaWindowEvaluation): string {
  if (win.kind === "session") return "5h";
  if (win.kind === "weekly") return "7d";
  if (win.kind === "monthly") return "30d";
  return win.label;
}

export function selectProviderQuotaWindows(
  provider: WireProviderStatus | null,
): ReadonlyArray<QuotaMicroBarWindow> {
  if (!provider?.usageLimits?.windows.length) return [];
  const anchorMs = Date.parse(provider.usageLimits.checkedAt);
  if (!Number.isFinite(anchorMs)) return [];
  const all = summarizeProviderQuota(provider, anchorMs);
  const session = all.find((win) => win.kind === "session");
  const weekly = all.find((win) => win.kind === "weekly");
  const primary = [session, weekly].filter(
    (win): win is QuotaWindowEvaluation => win !== undefined,
  );
  const selected = primary.length > 0 ? primary : all.slice(0, 2);
  return selected.map((win) => ({
    ...win,
    shortLabel: resolveShortLabel(win),
  }));
}

export function selectPrimaryWarningQuotaWindow(
  provider: WireProviderStatus | null,
): QuotaMicroBarWindow | null {
  const warnings = selectProviderQuotaWindows(provider).filter((win) => win.isWarning);
  if (warnings.length === 0) return null;
  return warnings.reduce((lowest, candidate) =>
    candidate.remainingPercent < lowest.remainingPercent ? candidate : lowest,
  );
}

export function QuotaMicroBars({ provider, layout = "inline", className }: QuotaMicroBarsProps) {
  // Recomputes when provider status updates; avoids wall-clock polling loops.
  const evaluations = useMemo(() => selectProviderQuotaWindows(provider), [provider]);

  if (evaluations.length === 0) return null;

  const isStacked = layout === "stacked";
  const containerClass = isStacked
    ? `flex flex-col gap-1.5 ${className ?? ""}`.trim()
    : `flex items-center gap-3 ${className ?? ""}`.trim();

  return (
    <div data-slot="quota-micro-bars" className={containerClass}>
      {evaluations.map((win) => {
        const remainingRounded = Math.round(win.remainingPercent);
        const barColor = win.isWarning ? QUOTA_WARNING_COLOR : "var(--ink-secondary)";
        const ariaLabel = `${win.label}: ${remainingRounded}% remaining${
          win.resetCountdown ? `, resets in ${win.resetCountdown}` : ""
        }`;
        return (
          <div
            key={win.id}
            aria-label={ariaLabel}
            className={`flex items-center gap-2 text-[10px] ${isStacked ? "w-full" : ""}`}
          >
            <span
              className={`shrink-0 font-mono text-[var(--ink-muted)] ${isStacked ? "w-5" : ""}`}
            >
              {win.shortLabel}
            </span>
            <div
              className={`relative h-[3px] rounded-full bg-white/10 ${
                isStacked ? "min-w-0 flex-1" : "w-11 shrink-0"
              }`}
            >
              <div
                className="h-full rounded-full"
                style={{
                  width: `${remainingRounded}%`,
                  backgroundColor: barColor,
                }}
              />
              {win.paceTickRatio !== null ? (
                <span
                  aria-hidden="true"
                  className="pointer-events-none absolute top-1/2 h-[7px] w-px -translate-y-1/2 bg-[var(--ink-primary)]/55"
                  style={{ left: `${Math.round(win.paceTickRatio * 100)}%` }}
                />
              ) : null}
            </div>
            <span
              className={`tabular-nums shrink-0 font-mono ${isStacked ? "w-7 text-right" : ""}`}
              style={{ color: win.isWarning ? QUOTA_WARNING_COLOR : "var(--ink-muted)" }}
            >
              {remainingRounded}%
            </span>
          </div>
        );
      })}
    </div>
  );
}
