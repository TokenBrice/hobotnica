import type { WireTurnDiffInput, WireTurnDiffResult } from "@hobotnica/contracts/cockpitWireTypes";
import { X } from "lucide-react";
import { Suspense, useEffect, useMemo, useRef, useState } from "react";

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
