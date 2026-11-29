import type { WireRunLedgerRollup } from "@hobotnica/contracts/cockpitWireTypes";
import { useEffect, useRef, type RefObject } from "react";

import { formatRunLedger } from "../state/subagentFormat.ts";
import type { ThreadContextWindowUsage } from "../state/threadSync.ts";
import { useViewportClampX } from "../state/useViewportClampX.ts";

export interface ContextBreakdownPopoverProps {
  readonly usage: ThreadContextWindowUsage;
  readonly runLedger?: WireRunLedgerRollup | undefined;
  readonly containerRef?: RefObject<HTMLElement | null> | undefined;
  readonly onClose: (options?: { readonly restoreFocus?: boolean }) => void;
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(100, Math.max(0, value));
}

export function ContextBreakdownPopover({
  usage,
  runLedger,
  containerRef,
  onClose,
}: ContextBreakdownPopoverProps) {
  const ledgerText = formatRunLedger(runLedger);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const shiftX = useViewportClampX(
    true,
    popoverRef,
    8,
    `${usage.usedTokens}:${usage.maxTokens ?? "none"}`,
  );

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- dismisses context breakdown popover on outside click or capture-phase Escape restoring trigger focus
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

  const denominator =
    usage.maxTokens !== null && usage.maxTokens > 0
      ? usage.maxTokens
      : Math.max(1, usage.usedTokens);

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
  const fallbackUsedPct = clampPercent(
    usage.percent ?? (usage.maxTokens ? (usage.usedTokens / denominator) * 100 : 100),
  );

  const thresholdPct =
    usage.autoCompactThreshold !== undefined && usage.maxTokens !== null && usage.maxTokens > 0
      ? clampPercent((usage.autoCompactThreshold / usage.maxTokens) * 100)
      : null;

  const badgeClass = isCritical
    ? "bg-[var(--status-failed-surface)] text-[var(--status-failed)]"
    : isWarn
      ? "bg-[var(--status-needs-you-surface)] text-[var(--status-needs-you)]"
      : "bg-[var(--surface-chip)] text-[var(--ink-secondary)]";

  const rows: ReadonlyArray<{
    readonly label: string;
    readonly value: string;
    readonly dotColor?: string;
  }> = [
    { label: "Used", value: usage.usedTokens.toLocaleString() },
    { label: "Max", value: usage.maxTokens !== null ? usage.maxTokens.toLocaleString() : "-" },
    ...(usage.inputTokens !== undefined
      ? [
          {
            label: "Input",
            value: usage.inputTokens.toLocaleString(),
            dotColor: "var(--status-working)",
          },
        ]
      : []),
    ...(usage.cachedInputTokens !== undefined
      ? [
          {
            label: "Cached",
            value: usage.cachedInputTokens.toLocaleString(),
            dotColor: "var(--accent-brand)",
          },
        ]
      : []),
    ...(usage.outputTokens !== undefined
      ? [
          {
            label: "Output",
            value: usage.outputTokens.toLocaleString(),
            dotColor: "var(--status-success)",
          },
        ]
      : []),
    ...(usage.autoCompactThreshold !== undefined
      ? [
          {
            label: "Auto-compact",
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
      aria-label="Context window breakdown"
      data-context-breakdown-popover="true"
      style={shiftX !== 0 ? { transform: `translateX(${shiftX}px)` } : undefined}
      className="absolute top-full right-0 z-[var(--z-popover)] mt-1.5 w-[264px] rounded-[var(--radius-shell)] border border-[var(--hairline-strong)] bg-[var(--surface-popover)] p-3 shadow-[var(--shadow-popover)]"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium text-[var(--ink-primary)]">Context window</span>
        {roundedPercent !== null ? (
          <span
            className={`tabular-nums rounded-[var(--radius-chip)] px-1.5 py-0.5 font-mono text-2xs font-medium ${badgeClass}`}
          >
            {roundedPercent}%
          </span>
        ) : null}
      </div>

      <div className="relative mt-2.5 h-2 w-full rounded-full bg-[var(--surface-active)]">
        <div className="flex h-full w-full overflow-hidden rounded-full">
          {hasBreakdown ? (
            <>
              {inputPct > 0 ? (
                <span
                  data-context-segment="input"
                  className="h-full shrink-0"
                  style={{
                    width: `${inputPct}%`,
                    backgroundColor: "var(--status-working)",
                  }}
                />
              ) : null}
              {cachedPct > 0 ? (
                <span
                  data-context-segment="cached"
                  className="h-full shrink-0"
                  style={{
                    width: `${cachedPct}%`,
                    backgroundColor: "var(--accent-brand)",
                  }}
                />
              ) : null}
              {outputPct > 0 ? (
                <span
                  data-context-segment="output"
                  className="h-full shrink-0"
                  style={{
                    width: `${outputPct}%`,
                    backgroundColor: "var(--status-success)",
                  }}
                />
              ) : null}
            </>
          ) : (
            <span
              data-context-segment="used"
              className="h-full shrink-0"
              style={{
                width: `${fallbackUsedPct}%`,
                backgroundColor: isCritical
                  ? "var(--status-failed)"
                  : isWarn
                    ? "var(--status-needs-you)"
                    : "var(--ink-secondary)",
              }}
            />
          )}
        </div>
        {thresholdPct !== null ? (
          <span
            data-context-threshold-tick="true"
            aria-hidden="true"
            className="pointer-events-none absolute top-1/2 h-3.5 w-px -translate-y-1/2 bg-[var(--status-needs-you)]"
            style={{ left: `${thresholdPct}%` }}
          />
        ) : null}
      </div>

      <dl className="mt-3 grid grid-cols-2 gap-x-3 gap-y-1.5 text-2xs">
        {rows.map((row) => (
          <div key={row.label} className="flex items-center justify-between gap-2">
            <dt className="flex min-w-0 items-center gap-1.5 text-[var(--ink-muted)]">
              {row.dotColor ? (
                <span
                  aria-hidden="true"
                  className="h-1.5 w-1.5 shrink-0 rounded-full"
                  style={{ backgroundColor: row.dotColor }}
                />
              ) : null}
              <span className="truncate">{row.label}</span>
            </dt>
            <dd className="tabular-nums shrink-0 font-mono text-[var(--ink-primary)]">
              {row.value}
            </dd>
          </div>
        ))}
      </dl>

      {ledgerText !== null ? (
        <p
          data-run-ledger="true"
          className="tabular-nums mt-2.5 font-mono text-2xs text-[var(--ink-muted)]"
        >
          {ledgerText}
        </p>
      ) : null}

      <p className="mt-3 border-t border-[var(--hairline-subtle)] pt-2 text-2xs text-[var(--ink-muted)]">
        Type /clear in composer for fresh context.
      </p>
    </div>
  );
}
