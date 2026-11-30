import type { WireVerifyGateStatusResult } from "@hobotnica/contracts/cockpitWireTypes";
import { ShieldCheck } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

import { useCockpitStore } from "../state/cockpitStore.ts";
import { CockpitRpcError } from "../wire/rpcClient.ts";
import { PullRequestPill, type PullRequestPillProps } from "./PullRequestPill.tsx";

export function StreamVerificationControls({
  thread,
  showPullRequest,
  checkout,
}: {
  readonly thread: PullRequestPillProps["thread"] & { readonly id: string };
  readonly showPullRequest: boolean;
  readonly checkout: string;
}) {
  const connection = useCockpitStore((state) => state.connectionState);
  const approvals = useCockpitStore(
    (state) => state.settings?.projectSettingsOverrides?.[thread.projectId]?.verifyGates,
  );
  const lastReceipt = useCockpitStore(
    (state) =>
      state.activeThread.projection?.turnItems.findLast(
        (item) => item.type === "dynamic_tool" && item.verifyGate && item.completedAt !== null,
      )?.id,
  );
  const revision = JSON.stringify([
    checkout,
    lastReceipt,
    approvals?.map(({ definitionHash, approvedAt }) => [definitionHash, approvedAt]),
  ]);
  const [snapshot, setSnapshot] = useState<{
    readonly revision: string;
    readonly result: WireVerifyGateStatusResult;
  } | null>(null);
  const status = snapshot?.revision === revision ? snapshot.result : null;
  const [error, setError] = useState<string | null>(null);
  const [running, setRunning] = useState<string | null>(null);
  const request = useRef(0);

  const refresh = useCallback(
    async (revision: string) => {
      const current = ++request.current;
      try {
        const result = await useCockpitStore.getState().fetchVerifyGateStatus(thread.id);
        if (current === request.current) {
          setSnapshot({ revision, result });
          setError(null);
        }
      } catch (cause) {
        if (current === request.current) {
          setSnapshot(null);
          setError(
            cause instanceof CockpitRpcError &&
              cause.rawError &&
              (cause.rawError as { readonly code?: string }).code === "owner_required"
              ? "Verification requires a local owner session."
              : "Could not read verification status.",
          );
        }
      }
    },
    [thread.id],
  );

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- refreshes the server checkout snapshot on connection, checkout, receipt, approval and window focus changes
  useEffect(() => {
    if (connection !== "connected") return;
    let mounted = true;
    const onFocus = () => void refresh(revision);
    queueMicrotask(() => {
      if (mounted) onFocus();
    });
    window.addEventListener("focus", onFocus);
    return () => {
      mounted = false;
      request.current++;
      window.removeEventListener("focus", onFocus);
    };
  }, [refresh, connection, revision]);

  const run = async (gate: string) => {
    setRunning(gate);
    setError(null);
    try {
      await useCockpitStore.getState().runVerifyGate(thread.id, gate);
      await refresh(revision);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setRunning(null);
    }
  };

  const gates = status?.gates ?? [];
  const label =
    running !== null || gates.some((gate) => gate.running)
      ? "Verifying"
      : gates.some((gate) => gate.status === "failed")
        ? "Verification failed"
        : gates.length > 0 && gates.every((gate) => gate.status === "green")
          ? "Verified"
          : "Verification";

  return (
    <>
      {showPullRequest ? <PullRequestPill thread={thread} verificationStatus={status} /> : null}
      <details className="relative shrink-0">
        <summary
          aria-label={label}
          title={label}
          className="inline-flex h-7 cursor-pointer list-none items-center gap-1.5 rounded-md px-2 font-mono text-xs text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
          onClick={() => void refresh(revision)}
        >
          <ShieldCheck className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span className="hidden @[480px]/header:inline">{label}</span>
        </summary>
        <div className="absolute left-0 top-full z-20 mt-1 w-64 space-y-2 rounded-[var(--radius-card)] border border-[var(--hairline-subtle)] bg-[var(--surface-panel)] p-2 text-xs shadow-lg">
          {gates.map((gate) => (
            <div key={gate.gate} className="flex items-center justify-between gap-2">
              <span className="min-w-0 truncate" title={gate.refusalReason}>
                {gate.gate} · {gate.running || running === gate.gate ? "running" : gate.status}
              </span>
              <button
                type="button"
                aria-label={`Run gate ${gate.gate}`}
                title={gate.refusalReason}
                disabled={!gate.canRun || gate.running || running !== null}
                className="shrink-0 cursor-pointer rounded-[var(--radius-control)] px-2 py-1 text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] disabled:opacity-40"
                onClick={() => void run(gate.gate)}
              >
                Run gate
              </button>
            </div>
          ))}
          {status?.snapshotUnavailable ? <p>Checkout snapshot unavailable.</p> : null}
          {error ? <p role="alert">{error}</p> : null}
          <button
            type="button"
            className="cursor-pointer rounded-[var(--radius-control)] px-2 py-1 text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)]"
            onClick={() => void refresh(revision)}
          >
            Refresh
          </button>
        </div>
      </details>
    </>
  );
}
