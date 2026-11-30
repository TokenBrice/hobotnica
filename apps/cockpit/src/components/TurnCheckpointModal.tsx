import type {
  WireTurnDiffInput,
  WireTurnDiffResult,
  WireWsUnaryRpcMap,
} from "@hobotnica/contracts/cockpitWireTypes";
import { X } from "lucide-react";
import { Suspense, useEffect, useMemo, useRef, useState } from "react";

import { newClientId } from "../state/cockpitHelpers.ts";
import { CockpitRpcError } from "../wire/rpcClient.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import { handleModalFocusTrap, useRestoreFocus } from "../state/modalFocusTrap.ts";
import { retryableLazy } from "./PanelErrorBoundary.tsx";

const UnifiedDiffView = retryableLazy(() =>
  import("./UnifiedDiffView.tsx").then((mod) => ({ default: mod.UnifiedDiffView })),
);

function useTurnDiff(input: WireTurnDiffInput | null) {
  const fetchTurnDiff = useCockpitStore((state) => state.fetchTurnDiff);
  const [load, setLoad] = useState<{
    input: WireTurnDiffInput;
    result: WireTurnDiffResult | null;
  } | null>(null);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- fetches the server's immutable diff for the current selection
  useEffect(() => {
    if (input === null) return;
    let cancelled = false;
    void Promise.resolve()
      .then(() => fetchTurnDiff(input))
      .then(
        (result) => {
          if (!cancelled) setLoad({ input, result });
        },
        () => {
          if (!cancelled) setLoad({ input, result: null });
        },
      );
    return () => {
      cancelled = true;
    };
  }, [fetchTurnDiff, input]);

  return load?.input === input ? load : null;
}

type CheckpointAction = WireWsUnaryRpcMap["threads.applyCheckpoint"]["payload"]["operation"];

function CheckpointControls({
  target,
}: {
  readonly target: Pick<WireTurnDiffInput, "threadId" | "runId">;
}) {
  const shell = useCockpitStore((state) => state.shell.threadsById[target.threadId]);
  const projection = useCockpitStore((state) =>
    state.activeThread.threadId === target.threadId ? state.activeThread.projection : null,
  );
  const operation = projection?.thread.checkpointOperation ?? shell?.checkpointOperation;
  const selected = projection?.runs.find((run) => run.id === target.runId);
  const latest = projection?.runs
    .filter(
      (run) =>
        run.status !== "queued" &&
        run.status !== "rolled_back" &&
        (run.status !== "cancelled" || run.startedAt !== null),
    )
    .reduce<typeof selected>(
      (newest, run) =>
        newest === undefined ||
        (run.completedAt ?? "") > (newest.completedAt ?? "") ||
        (run.completedAt === newest.completedAt && run.ordinal > newest.ordinal)
          ? run
          : newest,
      undefined,
    );
  const session = projection?.providerSessions.find(
    ({ providerInstanceId }) => providerInstanceId === projection.thread.providerInstanceId,
  );
  const [pending, setPending] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [refusal, setRefusal] = useState<{ readonly message: string; readonly fork: boolean }>();
  const current = operation?.targetId === target.runId ? operation : undefined;
  const running =
    operation != null && operation.phase !== "completed" && operation.phase !== "failed";
  const canFork =
    refusal?.fork ||
    current?.failureCode === "fork_available" ||
    session?.capabilities.checkpointing.providerCanRollbackConversation === false;
  const latestRunId = latest?.id ?? shell?.latestRunId;
  const busy =
    shell?.activeRunId != null ||
    projection?.runs.some((run) => run.completedAt === null || run.checkpoint?.state === "pending");
  const run = (action: CheckpointAction) => {
    setPending(true);
    setConfirming(false);
    setRefusal(undefined);
    void useCockpitStore
      .getState()
      .applyCheckpoint({
        ...target,
        commandId: newClientId("checkpoint"),
        operation: action,
      })
      .catch((cause: unknown) => {
        const raw =
          cause instanceof CockpitRpcError
            ? (cause.rawError as { readonly detail?: string; readonly code?: string } | undefined)
            : undefined;
        setRefusal({
          message:
            raw?.detail ?? (cause instanceof Error ? cause.message : "Checkpoint request failed."),
          fork: raw?.code === "fork_available",
        });
      })
      .finally(() => setPending(false));
  };

  return (
    <div className="space-y-2">
      {current !== undefined ? (
        <p role="status">
          {current.detail ??
            (current.phase === "completed"
              ? "Checkpoint operation completed."
              : current.phase === "failed"
                ? "Checkpoint operation failed."
                : current.phase === "repair_required"
                  ? "Checkout repair required."
                  : "Applying checkpoint...")}
        </p>
      ) : null}
      {refusal ? <p role="alert">{refusal.message}</p> : null}
      {confirming ? (
        <p role="note">
          Rewind restores the workspace and conversation to before this turn.
          {selected?.checkpoint?.sharedCheckoutOverlap
            ? " This shared checkout was used by other threads. Their workspace changes may be included."
            : ""}
        </p>
      ) : null}
      {current?.phase === "repair_required" ? (
        <button
          type="button"
          disabled={pending}
          className="rounded-full bg-[var(--surface-hover)] px-2 py-0.5"
          onClick={() => run({ type: "resume", requestId: current.requestId })}
        >
          Resume checkpoint repair
        </button>
      ) : selected?.checkpoint?.state === "ready" &&
        selected.status !== "rolled_back" &&
        !running ? (
        <button
          type="button"
          disabled={pending || (!canFork && (busy || latestRunId == null))}
          className="rounded-full bg-[var(--surface-hover)] px-2 py-0.5"
          onClick={() => {
            if (canFork)
              run({ type: "fork", runId: target.runId, targetThreadId: newClientId("thread") });
            else if (confirming && latestRunId != null)
              run({ type: "rewind", runId: target.runId, expectedLatestRunId: latestRunId });
            else setConfirming(true);
          }}
        >
          {canFork ? "Fork thread at checkpoint" : confirming ? "Confirm rewind" : "Rewind to here"}
        </button>
      ) : null}
    </div>
  );
}

export function TurnCheckpointModal({
  target,
}: {
  readonly target: Pick<WireTurnDiffInput, "threadId" | "runId">;
}) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  useRestoreFocus(true, closeRef);

  const [selection, setSelection] = useState<{
    target: typeof target;
    repositoryId: string;
    filePath: string;
  }>();
  const { repositoryId, filePath } =
    selection?.target === target ? selection : { repositoryId: "", filePath: "" };
  const repositoryRequest = useMemo(
    () => (repositoryId === "" ? null : { ...target, repositoryId }),
    [target, repositoryId],
  );
  const fileRequest = useMemo(
    () =>
      repositoryRequest === null || filePath === "" ? null : { ...repositoryRequest, filePath },
    [repositoryRequest, filePath],
  );
  const overview = useTurnDiff(target);
  const listing = useTurnDiff(repositoryRequest);
  const patch = useTurnDiff(fileRequest);
  const close = () => useCockpitStore.getState().openTurnDiff(null);
  const loading =
    overview === null ||
    (repositoryRequest !== null && listing === null) ||
    (fileRequest !== null && patch === null);
  const failed = overview?.result === null || listing?.result === null || patch?.result === null;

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
        aria-label="Turn changes"
        tabIndex={-1}
        onKeyDown={(event) => handleModalFocusTrap(event, dialogRef.current)}
        className="flex h-[min(720px,calc(100vh-48px))] w-[900px] max-w-[calc(100vw-32px)] flex-col overflow-hidden rounded-[var(--radius-shell)] border border-[var(--hairline-strong)] bg-[var(--surface-popover)] shadow-[var(--shadow-dialog)] focus:outline-none"
      >
        <header className="flex shrink-0 items-start justify-between gap-2 border-b border-[var(--hairline-subtle)] px-4 py-3">
          <h2 className="truncate text-sm font-semibold text-[var(--ink-primary)]">Turn changes</h2>
          <button
            ref={closeRef}
            type="button"
            aria-label="Close turn diff"
            onClick={close}
            className="shrink-0 cursor-pointer rounded-[var(--radius-control)] p-1.5 text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
          >
            <X className="h-4 w-4" />
          </button>
        </header>
        <div className="min-h-0 flex-1 space-y-3 overflow-x-hidden overflow-y-auto p-4 text-xs">
          <CheckpointControls key={`${target.threadId}:${target.runId}`} target={target} />
          {overview?.result ? (
            <label className="flex items-center gap-2">
              Repository
              <select
                value={repositoryId}
                onChange={(event) =>
                  setSelection({ target, repositoryId: event.target.value, filePath: "" })
                }
                className="min-w-0 rounded-[var(--radius-control)] border border-[var(--hairline-strong)] bg-[var(--surface-popover)] p-1.5"
              >
                <option value="">Select a repository</option>
                {overview.result.repositories.map((repo) => (
                  <option key={repo.id} value={repo.id} disabled={repo.state !== "changed"}>
                    {repo.name}
                    {repo.state === "changed"
                      ? ""
                      : repo.state === "unchanged"
                        ? " (no changes)"
                        : " (unavailable)"}
                  </option>
                ))}
              </select>
            </label>
          ) : null}
          {listing?.result ? (
            <label className="flex items-center gap-2">
              File
              <select
                value={filePath}
                onChange={(event) =>
                  setSelection({ target, repositoryId, filePath: event.target.value })
                }
                className="min-w-0 rounded-[var(--radius-control)] border border-[var(--hairline-strong)] bg-[var(--surface-popover)] p-1.5"
              >
                <option value="">Select a changed file</option>
                {listing.result.files.map((file) => (
                  <option key={file} value={file}>
                    {file}
                  </option>
                ))}
              </select>
            </label>
          ) : null}
          {loading ? <p role="status">Loading turn changes...</p> : null}
          {failed ? <p role="alert">Turn diff unavailable.</p> : null}
          {listing?.result?.truncated || patch?.result?.truncated ? (
            <p role="note" className="text-[var(--status-needs-you)]">
              Diff truncated.
            </p>
          ) : null}
          {patch?.result?.patch ? (
            <Suspense fallback={null}>
              <UnifiedDiffView diffStr={patch.result.patch} fileName={filePath} />
            </Suspense>
          ) : null}
        </div>
      </div>
    </div>
  );
}
