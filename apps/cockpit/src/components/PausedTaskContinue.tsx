import type { WireDelegatedTaskPause } from "@hobotnica/contracts/cockpitWireTypes";
import { useState, type FormEvent } from "react";

import { useT } from "../i18n/index.ts";
import { isAwaitingRequestSync } from "../state/approvalResolution.ts";
import { rootSession } from "../state/chatWorkspace.ts";
import { useCockpitStore, type CockpitStoreState } from "../state/cockpitStore.ts";
import { describePausedContinueBlock, formatTurnProgress } from "../state/subagentFormat.ts";

/** A parent that no pane holds, such as a nested seat's, has only the shell to vouch for it. */
function isPauseCurrent(state: CockpitStoreState, parentThreadId: string): boolean {
  const parent = rootSession(state, parentThreadId);
  return parent.threadId === null
    ? state.shell.synchronized && !isAwaitingRequestSync(state, parentThreadId)
    : parent.synchronized;
}

export interface PausedTaskContinueProps {
  readonly parentThreadId: string;
  readonly taskId: string;
  readonly pause: WireDelegatedTaskPause;
  readonly withPrompt?: boolean;
  readonly allowStop?: boolean;
}

export function PausedTaskContinue({
  parentThreadId,
  taskId,
  pause,
  withPrompt = false,
  allowStop = false,
}: PausedTaskContinueProps) {
  const t = useT("approvals");
  const resumeDelegatedTask = useCockpitStore((state) => state.resumeDelegatedTask);
  const stopSubagent = useCockpitStore((state) => state.stopSubagent);
  const pending = useCockpitStore((state) => state.resumingTaskIds[taskId] === true);
  const current = useCockpitStore((state) => isPauseCurrent(state, parentThreadId));
  const [stopping, setStopping] = useState(false);
  const [prompt, setPrompt] = useState("");
  const [error, setError] = useState<string | null>(null);
  const blocked = describePausedContinueBlock(pause);

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (blocked !== null || pending || stopping) return;
    if (!isPauseCurrent(useCockpitStore.getState(), parentThreadId)) return;
    setError(null);
    try {
      await resumeDelegatedTask(parentThreadId, taskId, pause.sourceRunId, prompt);
      setPrompt("");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  };

  const handleStop = async () => {
    if (stopping || pending) return;
    if (!isPauseCurrent(useCockpitStore.getState(), parentThreadId)) return;
    setStopping(true);
    setError(null);
    try {
      await stopSubagent(parentThreadId, { subagentId: taskId });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setStopping(false);
    }
  };

  const form = (
    <form
      onSubmit={(event) => void handleSubmit(event)}
      data-paused-continue="true"
      className="flex min-w-0 flex-wrap items-center gap-1.5"
    >
      {withPrompt && blocked === null ? (
        <input
          type="text"
          value={prompt}
          onChange={(event) => setPrompt(event.target.value)}
          placeholder={t("Optional follow-up")}
          aria-label={t("Continue follow-up prompt")}
          className="min-w-0 flex-1 rounded-[var(--radius-control)] border border-[var(--hairline-strong)] bg-[var(--surface-canvas)] px-2 py-0.5 text-xs text-[var(--ink-primary)] focus:border-[var(--ring-focus)] focus:outline-none"
        />
      ) : null}
      <button
        type="submit"
        disabled={!current || blocked !== null || pending || stopping}
        title={
          blocked ??
          t("Continue in its original session ({count} left)", {
            count: pause.remainingContinuations,
          })
        }
        className="shrink-0 cursor-pointer rounded-[var(--radius-control)] bg-[var(--status-needs-you-surface)] px-2 py-0.5 text-2xs font-medium text-[var(--status-needs-you)] transition-colors hover:bg-[var(--status-needs-you)]/20 disabled:cursor-not-allowed disabled:opacity-50"
      >
        {pending ? t("Continuing...") : t("Continue")}
      </button>
      {blocked !== null ? (
        <span className="text-2xs text-[var(--ink-muted)]">{blocked}</span>
      ) : null}
      {error !== null ? (
        <span role="alert" className="text-2xs text-[var(--status-failed)]">
          {error}
        </span>
      ) : null}
    </form>
  );

  if (!allowStop) return form;

  return (
    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
      {form}
      <button
        type="button"
        disabled={!current || stopping || pending}
        onClick={() => void handleStop()}
        className="shrink-0 cursor-pointer rounded-[var(--radius-control)] border border-[var(--hairline-subtle)] px-2 py-0.5 text-2xs font-medium text-[var(--ink-secondary)] transition-colors hover:border-[var(--status-failed)]/40 hover:bg-[var(--status-failed-surface)] hover:text-[var(--status-failed)] disabled:cursor-not-allowed disabled:opacity-50"
      >
        {stopping ? t("Stopping...") : t("Stop")}
      </button>
    </div>
  );
}

export function TurnProgress({ pause }: { readonly pause: WireDelegatedTaskPause | null }) {
  const progress = formatTurnProgress(pause);
  if (progress === null || pause?.turnCount === undefined || pause.turnLimit === undefined) {
    return null;
  }
  const percent = Math.min(100, Math.max(0, Math.round((pause.turnCount / pause.turnLimit) * 100)));
  return (
    <span
      data-turn-progress={progress.warn ? "warn" : "ok"}
      className={`tabular-nums inline-flex shrink-0 items-center gap-1 font-mono text-2xs ${
        progress.warn ? "text-[var(--status-needs-you)]" : "text-[var(--ink-muted)]"
      }`}
    >
      <span className="h-[2px] w-14 shrink-0 overflow-hidden rounded-full bg-[var(--surface-active)]">
        <span
          className={`block h-full rounded-full ${
            progress.warn ? "bg-[var(--status-needs-you)]" : "bg-[var(--status-working)]"
          }`}
          style={{ width: `${percent}%` }}
        />
      </span>
      {progress.label}
    </span>
  );
}
