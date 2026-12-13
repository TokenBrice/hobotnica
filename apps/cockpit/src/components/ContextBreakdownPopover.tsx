import type { WireRunLedgerRollup } from "@hobotnica/contracts/cockpitWireTypes";
import { useEffect, useRef, type RefObject } from "react";

import "../styles/hud-header.css";
import { useT, type Translator } from "../i18n/index.ts";
import { formatCompactTokens } from "../state/cockpitHelpers.ts";
import { formatDurationMs } from "../state/elapsedTimer.ts";
import type { ThreadContextWindowUsage } from "../state/threadSync.ts";
import { useViewportClampX } from "../state/useViewportClampX.ts";
import { useSharedClock } from "./QuotaMicroBars.tsx";

export interface ContextBreakdownPopoverProps {
  readonly usage: ThreadContextWindowUsage;
  readonly runLedger?: WireRunLedgerRollup | undefined;
  readonly containerRef?: RefObject<HTMLElement | null> | undefined;
  readonly onClose: (options?: { readonly restoreFocus?: boolean }) => void;
}

type ContextSegment = "input" | "cached" | "output" | "used";

const STRIP_CELLS = 32;
const STRIP_WIDTH = 256;
const STRIP_HEIGHT = 12;
const CACHE_AMBER_MS = 60_000;

const SEGMENT_FILL: Readonly<Record<ContextSegment, string>> = {
  input: "var(--syn-cyan)",
  cached: "var(--accent-brand)",
  output: "var(--status-success)",
  used: "var(--syn-cyan)",
};

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(100, Math.max(0, value));
}

function finiteOrNull(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function shareOf(part: number | null, whole: number | null): string | null {
  if (part === null || whole === null || whole <= 0) return null;
  return `${Math.round(clampPercent((part / whole) * 100))}%`;
}

/** Splits the strip into cells per share; any non-zero share keeps at least one cell. */
function allocateCells(
  shares: ReadonlyArray<{ readonly segment: ContextSegment; readonly percent: number }>,
): ReadonlyArray<ContextSegment> {
  const cells: ContextSegment[] = [];
  for (const { segment, percent } of shares) {
    if (percent <= 0) continue;
    const count = Math.max(1, Math.round((percent / 100) * STRIP_CELLS));
    for (let index = 0; index < count && cells.length < STRIP_CELLS; index += 1) {
      cells.push(segment);
    }
  }
  return cells;
}

function formatCacheCountdown(remainingMs: number): string {
  const totalSeconds = Math.max(0, Math.ceil(remainingMs / 1_000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

function formatCost(cost: number): string {
  return `$${cost.toFixed(cost < 1 ? 3 : 2)}`;
}

function formatLocalizedRunLedger(
  ledger: WireRunLedgerRollup | undefined,
  t: Translator,
): string | null {
  if (ledger === undefined || ledger.runs <= 0) return null;
  const parts = [
    ledger.runs === 1
      ? t("{count} run", { count: ledger.runs })
      : t("{count} runs", { count: ledger.runs }),
    formatDurationMs(Math.floor(ledger.wallMs / 1_000) * 1_000),
  ];
  if (
    ledger.usageStatus !== "unknown" &&
    (ledger.inputTokens !== null || ledger.outputTokens !== null)
  ) {
    const tokens = formatCompactTokens((ledger.inputTokens ?? 0) + (ledger.outputTokens ?? 0));
    parts.push(
      ledger.usageStatus === "partial"
        ? t("{tokens} tok (partial)", { tokens })
        : t("{tokens} tok", { tokens }),
    );
  }
  if (ledger.pausedCount > 0) {
    parts.push(t("{count} paused", { count: ledger.pausedCount }));
  }
  return parts.join(" · ");
}

function ContextStrip({
  cells,
  thresholdPct,
}: {
  readonly cells: ReadonlyArray<ContextSegment>;
  readonly thresholdPct: number | null;
}) {
  const edge = (index: number) => Math.round((index * (STRIP_WIDTH + 1)) / STRIP_CELLS);
  return (
    <svg
      aria-hidden="true"
      data-context-strip="true"
      className="hud-ctx-strip"
      width={STRIP_WIDTH}
      height={STRIP_HEIGHT + 4}
      viewBox={`0 0 ${STRIP_WIDTH} ${STRIP_HEIGHT + 4}`}
      shapeRendering="crispEdges"
    >
      {Array.from({ length: STRIP_CELLS }, (_, index) => {
        const x = edge(index);
        const cellWidth = Math.max(1, edge(index + 1) - 1 - x);
        const segment = cells[index];
        if (segment === undefined) {
          return (
            <rect
              key={index}
              x={x + 0.5}
              y={2.5}
              width={Math.max(0, cellWidth - 1)}
              height={STRIP_HEIGHT - 1}
              fill="none"
              stroke="var(--ink-faint)"
              strokeOpacity={0.55}
            />
          );
        }
        return (
          <rect
            key={index}
            data-context-segment={segment}
            x={x}
            y={2}
            width={cellWidth}
            height={STRIP_HEIGHT}
            fill={SEGMENT_FILL[segment]}
            fillOpacity={segment === "cached" ? 0.72 : 1}
          />
        );
      })}
      {thresholdPct === null ? null : (
        <rect
          data-context-threshold-tick="true"
          x={Math.min(STRIP_WIDTH - 1, Math.round((thresholdPct / 100) * STRIP_WIDTH))}
          y={0}
          width={1}
          height={STRIP_HEIGHT + 4}
          fill="var(--status-needs-you)"
        />
      )}
    </svg>
  );
}

export function ContextBreakdownPopover({
  usage,
  runLedger,
  containerRef,
  onClose,
}: ContextBreakdownPopoverProps) {
  const t = useT("composer");
  const ledgerText = formatLocalizedRunLedger(runLedger, t);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const shiftX = useViewportClampX(
    true,
    popoverRef,
    8,
    `${usage.usedTokens}:${usage.maxTokens ?? "none"}`,
  );

  const cacheExpiresMs = usage.promptCacheExpiresAt
    ? Date.parse(usage.promptCacheExpiresAt)
    : Number.NaN;
  const cacheTracked = Number.isFinite(cacheExpiresMs);
  // An unsubscribed read gives this render's time bucket; the shared tick then runs only while
  // this popover is mounted and the cache is still warm.
  const renderNowMs = useSharedClock(false);
  const cacheWarm = cacheTracked && cacheExpiresMs > renderNowMs;
  const nowMs = useSharedClock(cacheWarm);

  useEffect(() => {
    const handleMouseDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (popoverRef.current?.contains(target)) return;
      if (containerRef?.current?.contains(target)) return;
      onClose();
    };
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      onClose({ restoreFocus: true });
    };
    globalThis.document?.addEventListener("mousedown", handleMouseDown);
    globalThis.window?.addEventListener("keydown", handleKeyDown, true);
    return () => {
      globalThis.document?.removeEventListener("mousedown", handleMouseDown);
      globalThis.window?.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [containerRef, onClose]);

  const roundedPercent = usage.percent !== null ? Math.round(usage.percent) : null;
  const isCritical = usage.percent !== null && usage.percent >= 92;
  const isWarn =
    (usage.percent !== null && usage.percent >= 80) ||
    (usage.autoCompactThreshold !== undefined && usage.usedTokens >= usage.autoCompactThreshold);
  const tone = isCritical ? "critical" : isWarn ? "warn" : "default";

  const maxTokens = usage.maxTokens !== null && usage.maxTokens > 0 ? usage.maxTokens : null;
  const denominator = maxTokens ?? Math.max(1, usage.usedTokens);

  const hasBreakdown =
    usage.inputTokens !== undefined ||
    usage.cachedInputTokens !== undefined ||
    usage.outputTokens !== undefined;

  const rawInput = usage.inputTokens ?? 0;
  const rawCached = usage.cachedInputTokens ?? 0;
  const rawOutput = usage.outputTokens ?? 0;
  const cachedTokens = Math.min(rawCached, rawInput > 0 ? rawInput : rawCached);
  const uncachedInputTokens = Math.max(0, rawInput - cachedTokens);

  const inputPct = hasBreakdown ? clampPercent((uncachedInputTokens / denominator) * 100) : 0;
  const cachedPct = hasBreakdown
    ? Math.min(100 - inputPct, clampPercent((cachedTokens / denominator) * 100))
    : 0;
  const outputPct = hasBreakdown
    ? Math.min(100 - inputPct - cachedPct, clampPercent((rawOutput / denominator) * 100))
    : 0;
  // Without a known window there is no honest fill, so the strip stays hollow.
  const fallbackUsedPct = maxTokens === null ? 0 : clampPercent(usage.percent ?? 0);

  const cells = allocateCells(
    hasBreakdown
      ? [
          { segment: "input", percent: inputPct },
          { segment: "cached", percent: cachedPct },
          { segment: "output", percent: outputPct },
        ]
      : [{ segment: "used", percent: fallbackUsedPct }],
  );

  const thresholdPct =
    usage.autoCompactThreshold !== undefined && maxTokens !== null
      ? clampPercent((usage.autoCompactThreshold / maxTokens) * 100)
      : null;

  const headroomTokens = maxTokens === null ? null : Math.max(0, maxTokens - usage.usedTokens);
  const toCompactTokens =
    usage.autoCompactThreshold === undefined ? null : usage.autoCompactThreshold - usage.usedTokens;

  const cacheReadShare = shareOf(
    finiteOrNull(usage.cachedInputTokens),
    finiteOrNull(usage.inputTokens),
  );
  const cacheWriteShare = shareOf(
    finiteOrNull(usage.cacheWriteTokens),
    finiteOrNull(usage.inputTokens),
  );
  const reasoningShare = shareOf(
    finiteOrNull(usage.reasoningTokens),
    finiteOrNull(usage.outputTokens),
  );
  const lastTurnDurationMs = finiteOrNull(usage.lastTurnDurationMs);
  const cost = finiteOrNull(usage.cost);
  const cacheRemainingMs = cacheTracked ? (cacheWarm ? cacheExpiresMs - nowMs : 0) : null;

  const turnReadouts: ReadonlyArray<{
    readonly key: string;
    readonly label: string;
    readonly value: string;
  }> = [
    ...(cacheReadShare === null
      ? []
      : [{ key: "cache-read", label: t("Cache read"), value: cacheReadShare }]),
    ...(cacheWriteShare === null
      ? []
      : [{ key: "cache-write", label: t("Cache write"), value: cacheWriteShare }]),
    ...(reasoningShare === null
      ? []
      : [{ key: "reasoning", label: t("Reasoning"), value: reasoningShare }]),
    ...(lastTurnDurationMs === null
      ? []
      : [{ key: "duration", label: t("Turn"), value: formatDurationMs(lastTurnDurationMs) }]),
    ...(cost === null ? [] : [{ key: "cost", label: t("Cost"), value: formatCost(cost) }]),
  ];

  const rows: ReadonlyArray<{
    readonly key: string;
    readonly label: string;
    readonly value: string;
    readonly dotColor?: string;
  }> = [
    { key: "used", label: t("Used"), value: usage.usedTokens.toLocaleString() },
    {
      key: "max",
      label: t("Max"),
      value: usage.maxTokens !== null ? usage.maxTokens.toLocaleString() : "-",
    },
    ...(usage.inputTokens !== undefined
      ? [
          {
            key: "input",
            label: t("Input"),
            value: usage.inputTokens.toLocaleString(),
            dotColor: SEGMENT_FILL.input,
          },
        ]
      : []),
    ...(usage.cachedInputTokens !== undefined
      ? [
          {
            key: "cached",
            label: t("Cached"),
            value: usage.cachedInputTokens.toLocaleString(),
            dotColor: SEGMENT_FILL.cached,
          },
        ]
      : []),
    ...(usage.outputTokens !== undefined
      ? [
          {
            key: "output",
            label: t("Output"),
            value: usage.outputTokens.toLocaleString(),
            dotColor: SEGMENT_FILL.output,
          },
        ]
      : []),
    ...(usage.autoCompactThreshold !== undefined
      ? [
          {
            key: "auto-compact",
            label: t("Auto-compact"),
            value: usage.autoCompactThreshold.toLocaleString(),
            dotColor: "var(--status-needs-you)",
          },
        ]
      : []),
  ];

  return (
    <div
      ref={popoverRef}
      role="dialog"
      aria-label={t("Context window breakdown")}
      data-context-breakdown-popover="true"
      data-tone={tone}
      style={shiftX !== 0 ? { transform: `translateX(${shiftX}px)` } : undefined}
      className="hud-ctx-popover"
    >
      <div className="hud-ctx-head">
        <span className="hud-ctx-title">{t("Context window")}</span>
        {roundedPercent !== null ? (
          <span className="hud-ctx-badge" data-tone={tone}>
            {roundedPercent}%
          </span>
        ) : null}
      </div>

      <ContextStrip cells={cells} thresholdPct={thresholdPct} />

      <div className="hud-ctx-readouts" data-context-readouts="true">
        <div className="hud-ctx-readout">
          <span className="hud-ctx-eyebrow">{t("Occupancy")}</span>
          <span className="hud-ctx-value" data-context-occupancy="true">
            {roundedPercent !== null ? `${roundedPercent}%` : formatCompactTokens(usage.usedTokens)}
          </span>
        </div>
        <div className="hud-ctx-readout">
          <span className="hud-ctx-eyebrow">{t("Headroom")}</span>
          <span className="hud-ctx-value" data-context-headroom="true">
            {headroomTokens === null ? "--" : formatCompactTokens(headroomTokens)}
          </span>
        </div>
        {toCompactTokens === null ? null : (
          <span
            className="hud-ctx-compact"
            data-context-to-compact="true"
            data-due={toCompactTokens <= 0 ? "true" : "false"}
          >
            {toCompactTokens > 0
              ? t("▸ {tokens} to compact", { tokens: formatCompactTokens(toCompactTokens) })
              : t("▸ compact due")}
          </span>
        )}
      </div>

      <dl className="hud-ctx-grid">
        {rows.map((row) => (
          <div key={row.key} className="hud-ctx-row">
            <dt className="hud-ctx-row-label">
              {row.dotColor ? (
                <span
                  aria-hidden="true"
                  className="hud-ctx-dot"
                  style={{ backgroundColor: row.dotColor }}
                />
              ) : null}
              <span className="truncate">{row.label}</span>
            </dt>
            <dd className="hud-ctx-row-value">{row.value}</dd>
          </div>
        ))}
      </dl>

      {turnReadouts.length > 0 || cacheRemainingMs !== null ? (
        <section aria-label={t("Last turn")} className="hud-ctx-turn" data-context-last-turn="true">
          <span className="hud-ctx-eyebrow">{t("Last turn")}</span>
          <div className="hud-ctx-turn-chips">
            {turnReadouts.map((readout) => (
              <span key={readout.key} className="hud-ctx-chip" data-turn-readout={readout.key}>
                <span className="hud-ctx-chip-label">{readout.label}</span>
                <span className="hud-ctx-chip-value">{readout.value}</span>
              </span>
            ))}
            {cacheRemainingMs === null ? null : (
              <span
                className="hud-ctx-cache"
                data-cache-state={
                  cacheRemainingMs <= 0
                    ? "cold"
                    : cacheRemainingMs < CACHE_AMBER_MS
                      ? "cooling"
                      : "hot"
                }
              >
                {cacheRemainingMs > 0
                  ? t("CACHE HOT · {countdown}", {
                      countdown: formatCacheCountdown(cacheRemainingMs),
                    })
                  : t("CACHE COLD")}
              </span>
            )}
          </div>
        </section>
      ) : null}

      {ledgerText !== null ? (
        <p data-run-ledger="true" className="hud-ctx-ledger">
          {ledgerText}
        </p>
      ) : null}

      <p className="hud-ctx-foot">{t("Type /clear in composer for fresh context.")}</p>
    </div>
  );
}
