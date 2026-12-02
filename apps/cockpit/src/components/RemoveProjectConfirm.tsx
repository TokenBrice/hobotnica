import { AlertTriangle } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { useCockpitStore } from "../state/cockpitStore.ts";
import { handleModalFocusTrap, useRestoreFocus } from "../state/modalFocusTrap.ts";
import { countKnownProjectThreads, isProjectNotEmptyError } from "../state/projectRemoval.ts";
import { shortenHomePath } from "./ProjectSwitcher.tsx";

export interface RemovableProject {
  readonly id: string;
  readonly title: string;
  readonly workspaceRoot: string;
}

function readErrorMessage(error: unknown): string {
  return error instanceof Error && error.message.trim().length > 0
    ? error.message
    : "Failed to remove project.";
}

export interface RemoveProjectConfirmProps {
  readonly project: RemovableProject;
  readonly onCancel: () => void;
  readonly onRemoved?: () => void;
  readonly className?: string;
}

export function RemoveProjectConfirm({
  project,
  onCancel,
  onRemoved,
  className,
}: RemoveProjectConfirmProps) {
  const deleteProject = useCockpitStore((state) => state.deleteProject);
  const knownThreadCount = useCockpitStore((state) =>
    countKnownProjectThreads(state.shell, project.id),
  );
  const [serverReportedThreads, setServerReportedThreads] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const cancelRef = useRef<HTMLButtonElement | null>(null);
  const needsForce = knownThreadCount > 0 || serverReportedThreads;

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- moves keyboard focus into the confirmation when it appears
  useEffect(() => {
    cancelRef.current?.focus({ preventScroll: true });
  }, []);

  const handleRemove = async () => {
    setPending(true);
    setError(null);
    try {
      await deleteProject(project.id, needsForce ? { force: true } : undefined);
      onRemoved?.();
    } catch (cause) {
      setPending(false);
      if (!needsForce && isProjectNotEmptyError(cause)) {
        setServerReportedThreads(true);
        return;
      }
      setError(readErrorMessage(cause));
    }
  };

  const threadWarning =
    knownThreadCount > 0
      ? knownThreadCount === 1
        ? "Its 1 thread and its history will be deleted."
        : `Its ${knownThreadCount} threads and their history will be deleted.`
      : "This project still has threads. Removing it also deletes them and their history.";

  return (
    <div
      role="alertdialog"
      aria-label={`Remove project ${project.title}`}
      className={`space-y-2 rounded-[var(--radius-control)] border border-[var(--status-failed)]/35 bg-[var(--surface-panel)] px-3 py-2.5 text-2xs text-[var(--ink-secondary)] ${className ?? ""}`}
    >
      <p className="text-xs font-medium text-[var(--ink-primary)]">
        Remove <span className="break-all">{project.title}</span> from Hobotnica?
      </p>
      <p>
        Files on disk are kept. Only the registration is removed from Hobotnica
        {project.workspaceRoot.trim().length > 0 ? (
          <>
            {" ("}
            <span className="break-all font-mono">{shortenHomePath(project.workspaceRoot)}</span>
            {")"}
          </>
        ) : null}
        .
      </p>
      {needsForce ? (
        <p className="flex items-start gap-1.5 text-[var(--status-failed)]">
          <AlertTriangle className="mt-px h-3 w-3 shrink-0" aria-hidden="true" />
          <span>{threadWarning}</span>
        </p>
      ) : null}
      {error !== null ? (
        <p role="alert" className="break-words text-[var(--status-failed)]">
          {error}
        </p>
      ) : null}
      <div className="flex items-center justify-end gap-1.5">
        <button
          ref={cancelRef}
          type="button"
          onClick={onCancel}
          className="cursor-pointer rounded-[var(--radius-control)] px-2 py-1 font-medium text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
        >
          Cancel
        </button>
        <button
          type="button"
          disabled={pending}
          onClick={() => void handleRemove()}
          className="cursor-pointer rounded-[var(--radius-control)] px-2 py-1 font-medium text-[var(--status-failed)] hover:bg-[var(--status-failed-surface)] disabled:cursor-not-allowed disabled:opacity-50"
        >
          {pending ? "Removing..." : needsForce ? "Remove project and threads" : "Remove project"}
        </button>
      </div>
    </div>
  );
}

export interface RemoveProjectDialogProps {
  readonly project: RemovableProject;
  readonly onClose: () => void;
}

export function RemoveProjectDialog({ project, onClose }: RemoveProjectDialogProps) {
  const dialogRef = useRef<HTMLDivElement | null>(null);
  useRestoreFocus(true);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- window capture Escape closes this dialog before the app panel cascade closes the nav drawer underneath
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
    };
    globalThis.window?.addEventListener("keydown", handleKeyDown, true);
    return () => globalThis.window?.removeEventListener("keydown", handleKeyDown, true);
  }, [onClose]);

  const body = globalThis.document?.body;
  if (!body) return null;
  return createPortal(
    <div
      className="fixed inset-0 z-[var(--z-modal)] flex items-center justify-center bg-[var(--surface-scrim)] p-4"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="Remove project"
        onKeyDown={(event) => {
          if (event.key !== "Tab") return;
          handleModalFocusTrap(event, dialogRef.current);
          event.stopPropagation();
        }}
        className="w-full max-w-sm rounded-[var(--radius-shell)] border border-[var(--hairline-strong)] bg-[var(--surface-popover)] p-1.5 shadow-[var(--shadow-dialog)]"
      >
        <RemoveProjectConfirm
          project={project}
          onCancel={onClose}
          onRemoved={onClose}
          className="border-transparent"
        />
      </div>
    </div>,
    body,
  );
}
