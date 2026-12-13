import { useMemo } from "react";

import "../../styles/cyber-hud.css";
import { useCockpitStore, type SynapticLens } from "../../state/cockpitStore.ts";
import { selectThreadFleet } from "../../state/fleetReducer.ts";
import { isLiveShellThread } from "../../state/shellReducer.ts";

interface CouncilCandidate {
  readonly id: string;
  readonly title: string;
  readonly seatCount: number;
  readonly updatedAt: string;
}

export function CouncilLensPicker({
  onOpenThread,
  onOpenLens,
}: {
  readonly onOpenThread: (threadId: string) => void;
  readonly onOpenLens: (lens: SynapticLens) => void;
}) {
  const threadsById = useCockpitStore((state) => state.shell.threadsById);
  const activeThread = useCockpitStore((state) => state.activeThread);
  const subagentTelemetryByKey = useCockpitStore((state) => state.subagentTelemetryByKey);
  const threadSubagentsByThreadId = useCockpitStore((state) => state.threadSubagentsByThreadId);

  const candidates = useMemo(() => {
    const fleetState = { activeThread, subagentTelemetryByKey, threadSubagentsByThreadId };
    const result: CouncilCandidate[] = [];
    for (const thread of Object.values(threadsById)) {
      if (!isLiveShellThread(thread) || thread.lineage.relationshipToParent === "subagent") {
        continue;
      }
      // Completed waves have no active seats left, so the fleet roster counts them too.
      const seatCount = Math.max(
        selectThreadFleet(fleetState, thread.id).length,
        thread.activeSubagentCount ?? 0,
      );
      if (seatCount < 2) continue;
      result.push({
        id: thread.id,
        title: thread.title,
        seatCount,
        updatedAt: thread.updatedAt,
      });
    }
    return result.toSorted((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  }, [activeThread, subagentTelemetryByKey, threadSubagentsByThreadId, threadsById]);

  return (
    <main className="syn-topo-canvas flex min-h-0 flex-1 items-center justify-center p-6">
      <section className="syn-surface-rim flex max-h-full w-full max-w-lg flex-col gap-4 rounded-[var(--radius-shell)] p-6">
        <div className="space-y-1">
          <p className="font-mono text-2xs tracking-wider text-[var(--syn-cyan)] uppercase">
            Council Verdict Matrix
          </p>
          <h1 className="text-base font-semibold text-[var(--ink-primary)]">
            Select a multi-seat mission to compare
          </h1>
          <p className="text-xs text-[var(--ink-secondary)]">
            Open any thread with two or more parallel subagent seats to compare verdicts, inspect
            divergences, and synthesize a remediation wave.
          </p>
        </div>
        {candidates.length > 0 ? (
          <div
            aria-label="Council candidates"
            className="min-h-0 space-y-1.5 overflow-x-hidden overflow-y-auto"
          >
            {candidates.map((candidate) => (
              <button
                key={candidate.id}
                type="button"
                data-council-candidate={candidate.id}
                onClick={() => onOpenThread(candidate.id)}
                className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-[var(--radius-card)] border border-[var(--hairline-subtle)] bg-[var(--surface-canvas)] px-3 py-2 text-left text-xs transition-colors hover:border-[var(--syn-cyan-border)]"
              >
                <span className="truncate font-medium text-[var(--ink-primary)]">
                  {candidate.title || "Untitled mission"}
                </span>
                <span className="shrink-0 font-mono text-2xs text-[var(--syn-cyan)]">
                  {candidate.seatCount} seats
                </span>
              </button>
            ))}
          </div>
        ) : null}
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => onOpenLens("constellation")}
            className="cursor-pointer rounded-[var(--radius-control)] bg-[var(--accent-primary)] px-3 py-1.5 text-xs font-medium text-[var(--accent-primary-foreground)] hover:bg-[var(--accent-primary-hover)]"
          >
            Open Constellation
          </button>
          <button
            type="button"
            onClick={() => onOpenLens("synapse")}
            className="cursor-pointer rounded-[var(--radius-control)] border border-[var(--hairline-strong)] px-3 py-1.5 text-xs text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]"
          >
            Return to Synapse
          </button>
        </div>
      </section>
    </main>
  );
}
