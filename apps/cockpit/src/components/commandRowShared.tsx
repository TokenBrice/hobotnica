// Shared by CommandRow, Timeline, and lazily loaded CommandRowExpanded.
import type { WireOrchestrationV2TurnItemStatus } from "@hobotnica/contracts/cockpitWireTypes";
import type { ReactNode } from "react";
import type { Translator } from "../i18n/index.ts";
import { splitPathParts } from "../state/formatHelpers.ts";

export type HudTagTone = "cyan" | "brand" | "success" | "warn" | "input" | "fail" | "muted";

export function HudTag({
  tone,
  children,
  className,
}: {
  readonly tone: HudTagTone;
  readonly children: ReactNode;
  readonly className?: string | undefined;
}) {
  return (
    <span
      data-hud-tag={tone}
      data-tone={tone}
      className={className ? `hud-stamp hud-tag ${className}` : "hud-stamp hud-tag"}
    >
      {children}
    </span>
  );
}

export function translateTurnItemStatus(
  status: WireOrchestrationV2TurnItemStatus,
  t: Translator,
): string {
  switch (status) {
    case "cancelled":
      return t("cancelled");
    case "completed":
      return t("completed");
    case "failed":
      return t("failed");
    case "idle":
      return t("idle");
    case "interrupted":
      return t("interrupted");
    case "pending":
      return t("pending");
    case "running":
      return t("running");
    case "waiting":
      return t("waiting");
    default:
      return status;
  }
}

export function computeItemDurationMs(item: {
  readonly startedAt: string | null;
  readonly completedAt: string | null;
}): number | null {
  if (!item.startedAt || !item.completedAt) return null;
  const start = Date.parse(item.startedAt);
  const end = Date.parse(item.completedAt);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return null;
  return end - start;
}

export function relativizePath(rawPath: string, projectRoot?: string | null): string {
  const trimmed = rawPath.trim();
  if (!trimmed || !projectRoot) return trimmed;
  const normRoot = projectRoot.replace(/[\\/]+$/u, "");
  if (normRoot.length === 0) return trimmed;
  if (trimmed === normRoot) return ".";
  if (trimmed.startsWith(`${normRoot}/`) || trimmed.startsWith(`${normRoot}\\`)) {
    return trimmed.slice(normRoot.length + 1);
  }
  return trimmed;
}

export function SplitFilePath({
  path,
  suffix,
  className,
}: {
  readonly path: string;
  readonly suffix?: string | undefined;
  readonly className?: string | undefined;
}) {
  const { dir, base } = splitPathParts(path);
  return (
    <span className={`inline-flex min-w-0 items-baseline font-mono text-xs ${className ?? ""}`}>
      {dir ? <span className="min-w-0 truncate text-[var(--ink-muted)]">{dir}</span> : null}
      <span className="shrink-0 text-[var(--ink-primary)]">
        {base}
        {suffix ?? ""}
      </span>
    </span>
  );
}

const DIFF_RATIO_CELLS = 10;

/** Ten-cell added/removed ratio; any non-zero side keeps at least one cell. */
function diffRatioAddedCells(additions: number, deletions: number): number {
  const total = additions + deletions;
  if (total <= 0) return 0;
  if (deletions <= 0) return DIFF_RATIO_CELLS;
  if (additions <= 0) return 0;
  return Math.min(
    DIFF_RATIO_CELLS - 1,
    Math.max(1, Math.round((additions / total) * DIFF_RATIO_CELLS)),
  );
}

/** Emerald/rose micro-bar beside +a −d; 6px tall so the row keeps its intrinsic height. */
export function DiffRatioBar({
  additions,
  deletions,
}: {
  readonly additions: number;
  readonly deletions: number;
}) {
  if (additions + deletions <= 0) return null;
  const added = diffRatioAddedCells(additions, deletions);
  return (
    <svg
      aria-hidden="true"
      data-diff-ratio={`${added}/${DIFF_RATIO_CELLS}`}
      width={DIFF_RATIO_CELLS * 4 - 1}
      height={6}
      viewBox={`0 0 ${DIFF_RATIO_CELLS * 4 - 1} 6`}
      shapeRendering="crispEdges"
      className="hud-diff-ratio"
    >
      {Array.from({ length: DIFF_RATIO_CELLS }, (_, index) => (
        <rect
          key={index}
          x={index * 4}
          y={0}
          width={3}
          height={6}
          fill={index < added ? "var(--status-success)" : "var(--status-failed)"}
          fillOpacity={0.85}
        />
      ))}
    </svg>
  );
}
