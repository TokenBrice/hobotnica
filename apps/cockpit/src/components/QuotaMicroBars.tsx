import type { WireProviderStatus } from "@hobotnica/contracts/cockpitWireTypes";
import { useMemo } from "react";

import { selectProviderQuotaWindows, type QuotaMicroBarWindow } from "../state/providerOptions.ts";

export interface QuotaMicroBarsProps {
  readonly provider?: WireProviderStatus | null;
  readonly windows?: ReadonlyArray<
    Pick<
      QuotaMicroBarWindow,
      | "id"
      | "label"
      | "shortLabel"
      | "remainingPercent"
      | "resetCountdown"
      | "isWarning"
      | "paceTickRatio"
    >
  >;
  readonly layout?: "inline" | "stacked" | undefined;
  readonly className?: string | undefined;
}

export function QuotaMicroBars({
  provider = null,
  windows,
  layout = "inline",
  className,
}: QuotaMicroBarsProps) {
  // Recomputes when provider status updates; avoids wall-clock polling loops.
  const evaluations = useMemo(
    () => windows ?? selectProviderQuotaWindows(provider),
    [provider, windows],
  );

  if (evaluations.length === 0) return null;

  const isStacked = layout === "stacked";
  const containerClass = isStacked
    ? `flex flex-col gap-1.5 ${className ?? ""}`.trim()
    : `flex items-center gap-3 ${className ?? ""}`.trim();

  return (
    <div data-slot="quota-micro-bars" className={containerClass}>
      {evaluations.map((win) => {
        const remainingRounded = Math.round(win.remainingPercent);
        const barColor = win.isWarning ? "var(--status-needs-you)" : "var(--ink-secondary)";
        const ariaLabel = `${win.label}: ${remainingRounded}% remaining${
          win.resetCountdown ? `, resets in ${win.resetCountdown}` : ""
        }`;
        return (
          <div
            key={win.id}
            role="img"
            aria-label={ariaLabel}
            title={!isStacked ? ariaLabel : undefined}
            className={`flex items-center gap-2 text-2xs ${isStacked ? "w-full" : ""}`}
          >
            <span
              className={`shrink-0 font-mono text-[var(--ink-muted)] ${isStacked && windows === undefined ? "w-5" : ""}`}
            >
              {win.shortLabel}
            </span>
            <div
              className={`relative h-[3px] rounded-full bg-[var(--surface-active)] ${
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
              style={{ color: win.isWarning ? "var(--status-needs-you)" : "var(--ink-muted)" }}
            >
              {remainingRounded}%
            </span>
            {isStacked && win.resetCountdown ? (
              <span className="tabular-nums shrink-0 font-mono text-[var(--ink-muted)]">
                {win.resetCountdown}
              </span>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}
