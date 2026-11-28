import type {
  WireOrchestrationV2Run,
  WireWorktreeSetupSnapshot,
} from "@hobotnica/contracts/cockpitWireTypes";
import { AlertTriangle, CheckCircle2, GitBranch, RotateCcw, Square } from "lucide-react";
import { useState } from "react";

import { newClientId } from "../state/cockpitHelpers.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";

export interface WorktreeSetupStripProps {
  readonly threadId: string;
  readonly snapshot: WireWorktreeSetupSnapshot;
  readonly retryableRun: WireOrchestrationV2Run | null;
}

export function WorktreeSetupStrip({ threadId, snapshot, retryableRun }: WorktreeSetupStripProps) {
  const cancelWorktreeSetup = useCockpitStore((state) => state.cancelWorktreeSetup);
  const dispatchCommand = useCockpitStore((state) => state.dispatchCommand);
  const subscribeWorktreeSetup = useCockpitStore((state) => state.subscribeWorktreeSetup);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  if (snapshot.phase === "done") return null;

  const isRunning = snapshot.phase === "running";
  const isFailed = snapshot.phase === "failed";
  const activeStage =
    snapshot.stages.find((stage) => stage.status === "running") ??
    snapshot.stages.find((stage) => stage.status === "failed") ??
    snapshot.stages.at(-1) ??
    null;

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
        className={`mx-auto w-full max-w-[var(--stream-measure)] space-y-2 rounded-xl border bg-[var(--surface-panel)] px-3.5 py-2.5 text-xs ${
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
              Worktree setup · {snapshot.phase}
            </span>
            {snapshot.branch ? (
              <span className="truncate rounded-md bg-[var(--surface-subtle)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--ink-secondary)]">
                {snapshot.branch}
              </span>
            ) : null}
            {snapshot.baseRef ? (
              <span className="truncate font-mono text-[11px] text-[var(--ink-muted)]">
                from {snapshot.baseRef}
              </span>
            ) : null}
          </div>

          <div className="flex items-center gap-1.5">
            {isRunning ? (
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleCancel()}
                className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-md px-2 text-[11px] font-medium text-[var(--ink-secondary)] hover:bg-[var(--status-failed-surface)] hover:text-[var(--status-failed)] disabled:opacity-50"
              >
                <Square className="h-3 w-3" />
                Cancel
              </button>
            ) : retryableRun ? (
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleRetry()}
                className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-md bg-[var(--surface-elevated)] px-2.5 text-[11px] font-medium text-[var(--ink-primary)] hover:bg-[var(--surface-active)] disabled:opacity-50"
              >
                <RotateCcw className="h-3 w-3" />
                Retry setup
              </button>
            ) : null}
          </div>
        </div>

        <div className="flex flex-wrap gap-1.5">
          {snapshot.stages.map((stage) => (
            <span
              key={stage.id}
              className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 font-mono text-[10.5px] ${
                stage.status === "failed"
                  ? "bg-[var(--status-failed-surface)] text-[var(--status-failed)]"
                  : stage.status === "running"
                    ? "bg-[var(--status-working-surface)] text-[var(--status-working)]"
                    : stage.status === "done"
                      ? "bg-[var(--status-success-surface)] text-[var(--status-success)]"
                      : "bg-[var(--surface-subtle)] text-[var(--ink-muted)]"
              }`}
            >
              {stage.status === "done" ? <CheckCircle2 className="h-2.5 w-2.5" /> : null}
              <span>{stage.id}</span>
              {stage.percent !== null ? (
                <span className="tabular-nums">{Math.round(stage.percent)}%</span>
              ) : null}
            </span>
          ))}
        </div>

        {snapshot.error ? (
          <p className="rounded-lg bg-[var(--status-failed-surface)] px-2.5 py-1.5 font-mono text-[11px] text-[var(--status-failed)]">
            {snapshot.error}
          </p>
        ) : null}

        {actionError ? (
          <p
            role="alert"
            className="rounded-lg bg-[var(--status-failed-surface)] px-2.5 py-1.5 font-mono text-[11px] text-[var(--status-failed)]"
          >
            {actionError}
          </p>
        ) : null}

        {activeStage && activeStage.tail.length > 0 ? (
          <pre className="max-h-24 overflow-y-auto rounded-lg border border-[var(--hairline-subtle)] bg-[var(--surface-canvas)] px-2.5 py-1.5 font-mono text-[11px] leading-snug text-[var(--ink-secondary)]">
            {activeStage.tail.slice(-8).join("\n")}
          </pre>
        ) : null}
      </div>
    </div>
  );
}
