import type {
  WireOrchestrationV2Run,
  WireWorktreeSetupPhase,
  WireWorktreeSetupSnapshot,
} from "@hobotnica/contracts/cockpitWireTypes";
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  GitBranch,
  RotateCcw,
  Square,
  X,
} from "lucide-react";
import { useState } from "react";

import { useT, type Translator } from "../i18n/index.ts";
import { newClientId } from "../state/cockpitHelpers.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";

export interface WorktreeSetupStripProps {
  readonly threadId: string;
  readonly snapshot: WireWorktreeSetupSnapshot;
  readonly retryableRun: WireOrchestrationV2Run | null;
}

const PHASE_LABELS: Readonly<Record<WireWorktreeSetupPhase, string>> = {
  running: "Setting up worktree",
  failed: "Worktree setup failed",
  cancelled: "Worktree setup cancelled",
  done: "Worktree ready",
};

const STAGE_LABELS: Readonly<Record<string, string>> = {
  fetch: "Fetch",
  checkout: "Checkout",
  submodules: "Submodules",
  "setup-script": "Setup script",
  agent: "Start agent",
};

function formatStageLabel(stageId: string, t: Translator): string {
  const known = STAGE_LABELS[stageId];
  if (known !== undefined) return t(known);
  return stageId
    .replace(/[-_]+/gu, " ")
    .trim()
    .replace(/\b\w/gu, (char) => char.toUpperCase());
}

export function WorktreeSetupStrip({ threadId, snapshot, retryableRun }: WorktreeSetupStripProps) {
  const t = useT("composer");
  const cancelWorktreeSetup = useCockpitStore((state) => state.cancelWorktreeSetup);
  const dispatchCommand = useCockpitStore((state) => state.dispatchCommand);
  const subscribeWorktreeSetup = useCockpitStore((state) => state.subscribeWorktreeSetup);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [dismissedKey, setDismissedKey] = useState<string | null>(null);
  const [logsToggle, setLogsToggle] = useState<{
    readonly key: string;
    readonly expanded: boolean;
  } | null>(null);

  const scriptStage = snapshot.stages.find((stage) => stage.id === "setup-script");
  const scriptFailed = scriptStage?.status === "failed";
  const isRunning = snapshot.phase === "running";
  const canCancel =
    isRunning &&
    snapshot.stages.some((stage) => stage.id === "agent" && stage.status === "pending");
  const isFailed = snapshot.phase === "failed" || scriptFailed;
  const canRetry = !isRunning && snapshot.phase !== "done" && retryableRun !== null;
  const canDismiss = !isRunning && !canRetry;
  const dismissKey = `${threadId}:${snapshot.startedAt}:${snapshot.endedAt ?? ""}:${snapshot.sequence}`;

  if ((snapshot.phase === "done" && !scriptFailed) || (canDismiss && dismissedKey === dismissKey))
    return null;

  const activeStage =
    snapshot.stages.find((stage) => stage.status === "failed") ??
    snapshot.stages.find((stage) => stage.status === "running") ??
    snapshot.stages.at(-1) ??
    null;
  const script = activeStage?.id === "setup-script" ? snapshot.setupScript : null;
  const tailLines = activeStage ? activeStage.tail.slice(-8) : [];
  const logsKey = `${threadId}:${snapshot.startedAt}:${snapshot.phase}`;
  const logsExpanded =
    logsToggle !== null && logsToggle.key === logsKey ? logsToggle.expanded : isFailed;

  const handleCancel = async () => {
    if (busy) return;
    setBusy(true);
    setActionError(null);
    try {
      await cancelWorktreeSetup(threadId);
    } catch (error) {
      setActionError(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  const handleRetry = async () => {
    if (busy || !retryableRun) return;
    setBusy(true);
    setActionError(null);
    try {
      await dispatchCommand({
        type: "prepared-run.retry",
        commandId: newClientId("cmd"),
        threadId,
        runId: retryableRun.id,
      });
      subscribeWorktreeSetup(threadId, {
        ignoreTerminalBefore: snapshot.endedAt ?? snapshot.startedAt ?? null,
      });
    } catch (error) {
      setActionError(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="shrink-0 px-4 pt-2.5">
      <div
        className={`mx-auto w-full max-w-[var(--stream-measure)] space-y-2 rounded-[var(--radius-card)] border bg-[var(--surface-panel)] px-3.5 py-2.5 text-xs ${
          isFailed ? "border-[var(--status-failed)]/40" : "border-[var(--hairline-subtle)]"
        }`}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            {isFailed ? (
              <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-[var(--status-failed)]" />
            ) : (
              <GitBranch className="h-3.5 w-3.5 shrink-0 text-[var(--status-working)]" />
            )}
            <span className="font-medium text-[var(--ink-primary)]">
              {snapshot.phase === "done" && scriptFailed
                ? t("Setup script failed")
                : t(PHASE_LABELS[snapshot.phase])}
            </span>
            {snapshot.branch ? (
              <span className="truncate rounded-[var(--radius-chip)] bg-[var(--surface-subtle)] px-1.5 py-0.5 font-mono text-2xs text-[var(--ink-secondary)]">
                {snapshot.branch}
              </span>
            ) : null}
            {snapshot.baseRef ? (
              <span className="truncate font-mono text-2xs text-[var(--ink-muted)]">
                {t("from {ref}", { ref: snapshot.baseRef })}
              </span>
            ) : null}
          </div>

          <div className="flex items-center gap-1.5">
            {canCancel ? (
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleCancel()}
                className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-[var(--radius-control)] px-2 text-2xs font-medium text-[var(--ink-secondary)] hover:bg-[var(--status-failed-surface)] hover:text-[var(--status-failed)] disabled:opacity-50"
              >
                <Square className="h-3 w-3" aria-hidden="true" />
                {t("Cancel")}
              </button>
            ) : canRetry ? (
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleRetry()}
                className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-[var(--radius-control)] bg-[var(--surface-elevated)] px-2.5 text-2xs font-medium text-[var(--ink-primary)] hover:bg-[var(--surface-active)] disabled:opacity-50"
              >
                <RotateCcw className="h-3 w-3" aria-hidden="true" />
                {t("Retry setup")}
              </button>
            ) : canDismiss ? (
              <button
                type="button"
                onClick={() => setDismissedKey(dismissKey)}
                aria-label={t("Dismiss worktree setup notice")}
                className="inline-flex size-7 cursor-pointer items-center justify-center rounded-[var(--radius-control)] text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
              >
                <X className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            ) : null}
          </div>
        </div>

        <div className="flex flex-wrap gap-1.5">
          {snapshot.stages.map((stage) => (
            <span
              key={stage.id}
              className={`inline-flex items-center gap-1 rounded-[var(--radius-control)] px-2 py-0.5 font-mono text-2xs ${
                stage.status === "failed"
                  ? "bg-[var(--status-failed-surface)] text-[var(--status-failed)]"
                  : stage.status === "running"
                    ? "bg-[var(--status-working-surface)] text-[var(--status-working)]"
                    : stage.status === "done"
                      ? "bg-[var(--status-success-surface)] text-[var(--status-success)]"
                      : stage.status === "warning"
                        ? "bg-[var(--status-needs-you-surface)] text-[var(--status-needs-you)]"
                        : stage.status === "skipped"
                          ? "bg-[var(--surface-subtle)] text-[var(--ink-muted)] line-through opacity-55"
                          : "bg-[var(--surface-subtle)] text-[var(--ink-muted)]"
              }`}
            >
              {stage.status === "done" ? (
                <CheckCircle2 className="h-2.5 w-2.5" aria-hidden="true" />
              ) : stage.status === "warning" ? (
                <AlertTriangle className="h-2.5 w-2.5" aria-hidden="true" />
              ) : null}
              <span>{formatStageLabel(stage.id, t)}</span>
              {stage.percent !== null ? (
                <span className="tabular-nums">{Math.round(stage.percent)}%</span>
              ) : null}
            </span>
          ))}
        </div>

        {script && activeStage?.detail ? (
          <p className="break-words font-mono text-2xs text-[var(--ink-secondary)]">
            {script.name} {activeStage.detail}
          </p>
        ) : null}

        {snapshot.error ? (
          <p className="rounded-[var(--radius-card)] bg-[var(--status-failed-surface)] px-2.5 py-1.5 font-mono text-2xs text-[var(--status-failed)]">
            {snapshot.error}
          </p>
        ) : null}

        {actionError ? (
          <p
            role="alert"
            className="rounded-[var(--radius-card)] bg-[var(--status-failed-surface)] px-2.5 py-1.5 font-mono text-2xs text-[var(--status-failed)]"
          >
            {actionError}
          </p>
        ) : null}

        {script || tailLines.length > 0 ? (
          <div className="space-y-1.5">
            <button
              type="button"
              aria-expanded={logsExpanded}
              onClick={() => setLogsToggle({ key: logsKey, expanded: !logsExpanded })}
              className="inline-flex cursor-pointer items-center gap-1 rounded-[var(--radius-control)] px-1.5 py-0.5 text-2xs font-medium text-[var(--ink-muted)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
            >
              {logsExpanded ? (
                <ChevronDown className="h-3 w-3" aria-hidden="true" />
              ) : (
                <ChevronRight className="h-3 w-3" aria-hidden="true" />
              )}
              <span>
                {script
                  ? t("Terminal output · {id}", { id: script.terminalId })
                  : tailLines.length === 1
                    ? t("Logs ({count} line)", { count: tailLines.length })
                    : t("Logs ({count} lines)", { count: tailLines.length })}
              </span>
            </button>
            {logsExpanded ? (
              <pre className="max-h-24 overflow-x-hidden overflow-y-auto whitespace-pre-wrap break-words rounded-[var(--radius-card)] border border-[var(--hairline-subtle)] bg-[var(--surface-canvas)] px-2.5 py-1.5 font-mono text-2xs leading-snug text-[var(--ink-secondary)]">
                {tailLines.join("\n") || t("No output captured.")}
              </pre>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}
