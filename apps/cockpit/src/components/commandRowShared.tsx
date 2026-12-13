// Shared by CommandRow and its lazily loaded CommandRowExpanded.
import type { WireOrchestrationV2TurnItemStatus } from "@hobotnica/contracts/cockpitWireTypes";
import type { Translator } from "../i18n/index.ts";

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

function splitPathParts(displayPath: string): { readonly dir: string; readonly base: string } {
  const lastSep = Math.max(displayPath.lastIndexOf("/"), displayPath.lastIndexOf("\\"));
  if (lastSep === -1) return { dir: "", base: displayPath };
  return {
    dir: displayPath.slice(0, lastSep + 1),
    base: displayPath.slice(lastSep + 1),
  };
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
