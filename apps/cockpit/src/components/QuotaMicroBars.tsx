import { useT, type Translator } from "../i18n/index.ts";
import { useSyncExternalStore } from "react";

import { formatResetCountdown, type QuotaMicroBarWindow } from "../state/providerOptions.ts";
import { formatQuotaWindowLabel, formatResetDuration } from "../state/quotaDisplay.ts";
import { HudLedMeter, type HudMeterTone } from "./synaptic/SynapticMeters.tsx";

const CLOCK_TICK_MS = 1_000;
const clockListeners = new Set<() => void>();
let clockIntervalId: ReturnType<typeof setInterval> | null = null;

function subscribeClock(listener: () => void): () => void {
  clockListeners.add(listener);
  clockIntervalId ??= setInterval(() => {
    for (const notify of clockListeners) notify();
  }, CLOCK_TICK_MS);
  return () => {
    clockListeners.delete(listener);
    if (clockListeners.size === 0 && clockIntervalId !== null) {
      clearInterval(clockIntervalId);
      clockIntervalId = null;
    }
  };
}

const subscribeNever = () => () => undefined;

/**
 * One shared 1s interval for every live countdown; it runs only while a subscriber is enabled.
 * Re-renders happen only when the time crosses a `granularityMs` bucket.
 */
export function useSharedClock(enabled: boolean, granularityMs = CLOCK_TICK_MS): number {
  const readBucket = () => Math.floor(Date.now() / granularityMs) * granularityMs;
  return useSyncExternalStore(enabled ? subscribeClock : subscribeNever, readBucket, readBucket);
}

/** Compact reset readout for a micro bar: `1h42`, `42m`, `3d4h`, or `now`. */
function formatCompactReset(resetsInMs: number, t: Translator): string {
  if (!Number.isFinite(resetsInMs) || resetsInMs <= 0) return t("now");
  const totalMinutes = Math.floor(resetsInMs / 60_000);
  if (totalMinutes < 1) return t("<1m");
  const days = Math.floor(totalMinutes / 1_440);
  const hours = Math.floor((totalMinutes % 1_440) / 60);
  const minutes = totalMinutes % 60;
  if (days > 0) return t("{days}d", { days }) + (hours > 0 ? t("{hours}h", { hours }) : "");
  if (hours > 0) return t("{hours}h", { hours }) + String(minutes).padStart(2, "0");
  return t("{minutes}m", { minutes });
}

type QuotaMicroBarInput = Pick<
  QuotaMicroBarWindow,
  | "id"
  | "label"
  | "shortLabel"
  | "remainingPercent"
  | "resetCountdown"
  | "isWarning"
  | "paceTickRatio"
> &
  Partial<Pick<QuotaMicroBarWindow, "resetsAt">>;

export interface QuotaMicroBarsProps {
  readonly windows: ReadonlyArray<QuotaMicroBarInput>;
  readonly layout?: "inline" | "stacked" | undefined;
  readonly className?: string | undefined;
}

function resolveTone(win: QuotaMicroBarInput): HudMeterTone {
  if (win.remainingPercent < 10) return "critical";
  return win.isWarning ? "warn" : "default";
}

const TONE_INK: Readonly<Record<HudMeterTone, string>> = {
  default: "var(--ink-muted)",
  success: "var(--status-success)",
  warn: "var(--status-needs-you)",
  critical: "var(--status-failed)",
};

export function QuotaMicroBars({ windows, layout = "inline", className }: QuotaMicroBarsProps) {
  const t = useT("shell");
  const quotaT = useT("grid");
  const live = windows.some((win) => typeof win.resetsAt === "string");
  // Minute buckets: the readout never shows seconds, so the shared tick re-renders once a minute.
  const nowMs = useSharedClock(live, 60_000);

  if (windows.length === 0) return null;

  const isStacked = layout === "stacked";
  const containerClass = isStacked
    ? `flex flex-col gap-1.5 ${className ?? ""}`.trim()
    : `flex items-center gap-3 ${className ?? ""}`.trim();

  return (
    <div data-slot="quota-micro-bars" className={containerClass}>
      {windows.map((win) => {
        const remainingRounded = Math.round(win.remainingPercent);
        const tone = resolveTone(win);
        const resetMs = win.resetsAt ? Date.parse(win.resetsAt) : Number.NaN;
        const liveReset = Number.isFinite(resetMs);
        const resetCountdown = liveReset
          ? formatResetCountdown(win.resetsAt ?? undefined, nowMs)
          : win.resetCountdown;
        const ariaLabel = t(
          resetCountdown
            ? "{name}: {percent}% remaining, resets in {time}"
            : "{name}: {percent}% remaining",
          {
            name: formatQuotaWindowLabel(win.label, quotaT),
            percent: remainingRounded,
            time: formatResetDuration(resetCountdown ?? "", quotaT),
          },
        );
        const resetGlyph = liveReset
          ? `↻ ${formatCompactReset(resetMs - nowMs, quotaT)}`
          : win.resetCountdown
            ? `↻ ${formatResetDuration(win.resetCountdown, quotaT)}`
            : null;
        return (
          <div
            key={win.id}
            role="img"
            aria-label={ariaLabel}
            title={!isStacked ? ariaLabel : undefined}
            data-quota-window={win.id}
            className={`flex items-center gap-2 text-2xs ${isStacked ? "w-full" : ""}`}
          >
            <span
              className={`shrink-0 font-mono text-[var(--ink-muted)] ${isStacked ? "min-w-5" : ""}`}
            >
              {formatQuotaWindowLabel(win.shortLabel, quotaT)}
            </span>
            <span
              aria-hidden="true"
              className={`inline-flex items-center ${isStacked ? "min-w-0 flex-1" : "shrink-0"}`}
            >
              <HudLedMeter
                percent={remainingRounded}
                thresholdPercent={win.paceTickRatio === null ? null : win.paceTickRatio * 100}
                segments={isStacked ? 16 : 10}
                width={isStacked ? 96 : 40}
                height={isStacked ? 8 : 6}
                tone={tone}
                ariaLabel={ariaLabel}
              />
            </span>
            <span
              className={`tabular-nums shrink-0 font-mono ${isStacked ? "w-7 text-right" : ""}`}
              style={{ color: TONE_INK[tone] }}
            >
              {remainingRounded}%
            </span>
            {isStacked && resetGlyph !== null ? (
              <span
                data-quota-reset={win.id}
                className="tabular-nums shrink-0 font-mono text-[var(--ink-muted)]"
              >
                {resetGlyph}
              </span>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}
