import type { WireVerifyGateDiffResult } from "@hobotnica/contracts/cockpitWireTypes";
import { X } from "lucide-react";
import { Suspense, useEffect, useRef, useState } from "react";

import { newClientId } from "../state/cockpitHelpers.ts";
import { CockpitRpcError } from "../wire/rpcClient.ts";
import { useCockpitStore, type VerifyGateDiffTarget } from "../state/cockpitStore.ts";
import { handleModalFocusTrap, useRestoreFocus } from "../state/modalFocusTrap.ts";
import { retryableLazy } from "./PanelErrorBoundary.tsx";

const UnifiedDiffView = retryableLazy(() =>
  import("./UnifiedDiffView.tsx").then((mod) => ({ default: mod.UnifiedDiffView })),
);

type DiffLoad =
  | { readonly key: string; readonly result: WireVerifyGateDiffResult }
  | { readonly key: string; readonly error: string };

function targetKey(target: VerifyGateDiffTarget): string {
  return `${target.threadId}:${target.treeOid}:${target.baseCommitOid ?? ""}:${target.resultId ?? ""}`;
}

export function VerifyGateDiffModal({ target }: { readonly target: VerifyGateDiffTarget }) {
  const fetchVerifyGateDiff = useCockpitStore((state) => state.fetchVerifyGateDiff);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const [load, setLoad] = useState<DiffLoad | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [failure, setFailure] = useState<string>();
  const confirming = useCockpitStore((state) => state.verifyGateConfirming);
  const setConfirming = useCockpitStore((state) => state.setVerifyGateConfirming);
  const shell = useCockpitStore((state) => state.shell.threadsById[target.threadId]);
  const projection = useCockpitStore((state) =>
    state.activeThread.threadId === target.threadId ? state.activeThread.projection : null,
  );
  const operation = projection?.thread.checkpointOperation ?? shell?.checkpointOperation;
  const greenOperation =
    operation?.kind === "restore_green" && operation.targetId === target.resultId
      ? operation
      : undefined;
  const fenced =
    operation != null && operation.phase !== "completed" && operation.phase !== "failed";
  const idle =
    shell?.activeRunId == null &&
    (shell?.activityRunStatus ?? null) === null &&
    !projection?.runs.some(
      (run) => run.completedAt === null || run.checkpoint?.state === "pending",
    );
  const key = targetKey(target);
  useRestoreFocus(true, closeRef);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- fetches the read-only diff from the server for the requested verified tree
  useEffect(() => {
    let cancelled = false;
    fetchVerifyGateDiff({
      threadId: target.threadId,
      treeOid: target.treeOid,
      ...(target.resultId === undefined ? {} : { resultId: target.resultId }),
      ...(target.baseCommitOid === undefined ? {} : { baseCommitOid: target.baseCommitOid }),
    }).then(
      (result) => {
        if (!cancelled) setLoad({ key, result });
      },
      (error: unknown) => {
        if (!cancelled) {
          setLoad({ key, error: error instanceof Error ? error.message : String(error) });
        }
      },
    );
    return () => {
      cancelled = true;
    };
  }, [
    fetchVerifyGateDiff,
    key,
    target.baseCommitOid,
    target.threadId,
    target.treeOid,
    target.resultId,
  ]);

  const current = load?.key === key ? load : null;
  const close = () => useCockpitStore.getState().openVerifyGateDiff(null);
  const eligible =
    current !== null &&
    "result" in current &&
    current.result.restoreResultId !== undefined &&
    idle &&
    !fenced;
  const request = (
    operation:
      | { type: "restore_green"; expectedResultId: string }
      | { type: "resume"; requestId: string },
  ) => {
    setConfirming(false);
    setSubmitting(true);
    setFailure(undefined);
    void useCockpitStore
      .getState()
      .applyCheckpoint({
        threadId: target.threadId,
        commandId: newClientId("checkpoint"),
        operation,
      })
      .catch((cause: unknown) => {
        const raw =
          cause instanceof CockpitRpcError
            ? (cause.rawError as { readonly detail?: string } | undefined)
            : undefined;
        setFailure(
          raw?.detail ?? (cause instanceof Error ? cause.message : "Restore request failed."),
        );
      })
      .finally(() => setSubmitting(false));
  };

  return (
    <div
      className="fixed inset-0 z-[var(--z-modal)] flex items-center justify-center bg-[var(--surface-scrim)] p-4"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) close();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label={`Diff since last green: ${target.gate}`}
        tabIndex={-1}
        onKeyDown={(event) => handleModalFocusTrap(event, dialogRef.current)}
        className="flex h-[min(720px,calc(100vh-48px))] w-[900px] max-w-[calc(100vw-32px)] flex-col overflow-hidden rounded-[var(--radius-shell)] border border-[var(--hairline-strong)] bg-[var(--surface-popover)] shadow-[var(--shadow-dialog)] focus:outline-none"
      >
        <header className="flex shrink-0 items-start justify-between gap-2 border-b border-[var(--hairline-subtle)] px-4 py-3">
          <div className="min-w-0 space-y-0.5">
            <h2 className="truncate text-sm font-semibold text-[var(--ink-primary)]">
              Diff since last green · {target.gate}
            </h2>
            <p className="text-2xs text-[var(--ink-muted)]">
              Read-only comparison of the current workspace against verified tree{" "}
              <code className="font-mono">{target.treeOid.slice(0, 12)}</code>.
            </p>
          </div>
          <button
            ref={closeRef}
            type="button"
            onClick={close}
            aria-label="Close diff"
            className="shrink-0 cursor-pointer rounded-[var(--radius-control)] p-1.5 text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
          >
            <X className="h-4 w-4" />
          </button>
        </header>
        <div className="min-h-0 flex-1 space-y-3 overflow-x-hidden overflow-y-auto p-4 text-xs">
          {greenOperation ? (
            <p role="status">
              {greenOperation.detail ??
                (greenOperation.phase === "completed"
                  ? "Verified workspace restored."
                  : greenOperation.phase === "failed"
                    ? "Restore failed."
                    : greenOperation.phase === "repair_required"
                      ? "Checkout repair required."
                      : "Restoring workspace...")}
            </p>
          ) : null}
          {failure ? (
            <p role="alert" className="text-[var(--status-failed)]">
              {failure}
            </p>
          ) : null}
          {greenOperation?.phase === "repair_required" ? (
            <button
              type="button"
              disabled={submitting}
              className="rounded-full bg-[var(--surface-hover)] px-2 py-0.5"
              onClick={() => request({ type: "resume", requestId: greenOperation.requestId })}
            >
              Resume checkpoint repair
            </button>
          ) : eligible ? (
            <div className="space-y-2">
              {confirming ? (
                <p role="note">
                  Restores this repository and its populated submodules. It restores verified
                  untracked files, removes later non-ignored untracked files, and leaves ignored
                  files alone. Staging resets to the recorded HEAD. Conversation history is
                  preserved.
                </p>
              ) : null}
              <button
                type="button"
                disabled={submitting}
                className="rounded-full bg-[var(--surface-hover)] px-2 py-0.5"
                onClick={() => {
                  if (confirming && current.result.restoreResultId !== undefined)
                    request({
                      type: "restore_green",
                      expectedResultId: current.result.restoreResultId,
                    });
                  else setConfirming(true);
                }}
              >
                {confirming ? "Confirm restore" : "Restore last verified green"}
              </button>
              {confirming ? (
                <button type="button" className="px-2 py-0.5" onClick={() => setConfirming(false)}>
                  Cancel
                </button>
              ) : null}
            </div>
          ) : null}
          {current === null ? (
            <p role="status" className="text-[var(--ink-muted)]">
              Loading diff...
            </p>
          ) : "error" in current ? (
            <p role="alert" className="text-[var(--status-failed)]">
              {current.error}
            </p>
          ) : (
            <>
              <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-2xs">
                <dt className="text-[var(--ink-muted)]">Verified tree</dt>
                <dd className="break-all font-mono">{current.result.treeOid}</dd>
                <dt className="text-[var(--ink-muted)]">Current HEAD</dt>
                <dd className="break-all font-mono">{current.result.headSha}</dd>
              </dl>
              {current.result.truncated ? (
                <p
                  role="note"
                  className="rounded-[var(--radius-control)] border border-[var(--status-needs-you)]/40 bg-[var(--status-needs-you-surface)] px-2.5 py-1.5 text-2xs text-[var(--status-needs-you)]"
                >
                  Diff truncated. Inspect the full change locally with git.
                </p>
              ) : null}
              {current.result.changedFiles.length > 0 ? (
                <section aria-label="Changed files" className="space-y-1">
                  <h3 className="text-2xs font-semibold uppercase tracking-wide text-[var(--ink-muted)]">
                    Changed files ({current.result.changedFiles.length})
                  </h3>
                  <ul className="space-y-0.5 font-mono text-2xs text-[var(--ink-secondary)]">
                    {current.result.changedFiles.map((file) => (
                      <li key={file} className="break-all">
                        {file}
                      </li>
                    ))}
                  </ul>
                </section>
              ) : (
                <p className="text-[var(--ink-muted)]">No changes since the last green tree.</p>
              )}
              {current.result.diff.length > 0 ? (
                <Suspense fallback={null}>
                  <UnifiedDiffView diffStr={current.result.diff} />
                </Suspense>
              ) : null}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
