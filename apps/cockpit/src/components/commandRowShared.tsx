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
