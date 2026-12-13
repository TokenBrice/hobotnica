import { AlertTriangle } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

import { useT } from "../i18n/index.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import { handleModalFocusTrap, useRestoreFocus } from "../state/modalFocusTrap.ts";
import { hasKnownProjectThreads, isProjectNotEmptyError } from "../state/projectRemoval.ts";
import { ModalShell } from "./ModalShell.tsx";
import { shortenHomePath } from "./ProjectSwitcher.tsx";

export interface RemovableProject {
  readonly id: string;
  readonly title: string;
  readonly workspaceRoot: string;
}

type RemoveErrorState =
  | { readonly kind: "fallback" }
  | { readonly kind: "external"; readonly message: string };

function readErrorState(error: unknown): RemoveErrorState {
  return error instanceof Error && error.message.trim().length > 0
    ? { kind: "external", message: error.message }
    : { kind: "fallback" };
}

function renderWithSlot(template: string, slot: ReactNode) {
  const [before, after = ""] = template.split("\0");
  return (
    <>
      {before}
      {slot}
      {after}
    </>
  );
}

export interface RemoveProjectConfirmProps {
  readonly project: RemovableProject;
  /** Each callback names the project it settles, so a parent that moved on can ignore it. */
  readonly onCancel: (projectId: string) => void;
  readonly onRemoved?: (projectId: string) => void;
  readonly onPendingChange?: (projectId: string, pending: boolean) => void;
  /** Focused again when the confirmation goes away without removing the project. */
  readonly returnFocusTo?: HTMLElement | null;
  readonly className?: string;
}

export function RemoveProjectConfirm({
  project,
  onCancel,
  onRemoved,
  onPendingChange,
  returnFocusTo,
  className,
}: RemoveProjectConfirmProps) {
  const t = useT("projects");
  const deleteProject = useCockpitStore((state) => state.deleteProject);
  // Loaded lists omit older settled threads and idle subagent children, so no count is shown.
  const knownThreads = useCockpitStore((state) => hasKnownProjectThreads(state.shell, project.id));
  const [serverReportedThreads, setServerReportedThreads] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<RemoveErrorState | null>(null);
  const cancelRef = useRef<HTMLButtonElement | null>(null);
  const needsForce = knownThreads || serverReportedThreads;

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- moves keyboard focus into the confirmation when it appears and hands it back to the trigger when it goes
  useEffect(() => {
    cancelRef.current?.focus({ preventScroll: true });
    return () => {
      const active = globalThis.document?.activeElement;
      if (returnFocusTo?.isConnected && (active == null || active === globalThis.document?.body)) {
        returnFocusTo.focus({ preventScroll: true });
      }
    };
  }, [returnFocusTo]);

  const settle = (nextPending: boolean) => {
    setPending(nextPending);
    onPendingChange?.(project.id, nextPending);
  };

  const handleRemove = async () => {
    settle(true);
    setError(null);
    try {
      await deleteProject(project.id, needsForce ? { force: true } : undefined);
      settle(false);
      onRemoved?.(project.id);
    } catch (cause) {
      settle(false);
      if (!needsForce && isProjectNotEmptyError(cause)) {
        setServerReportedThreads(true);
        return;
      }
      setError(readErrorState(cause));
    }
  };

  const hasWorkspaceRoot = project.workspaceRoot.trim().length > 0;

  return (
    <div
      role="alertdialog"
      aria-label={t("Remove project {title}", { title: project.title })}
      aria-busy={pending}
      className={`space-y-2 rounded-[var(--radius-control)] border border-[var(--status-failed)]/35 bg-[var(--surface-panel)] px-3 py-2.5 text-2xs text-[var(--ink-secondary)] ${className ?? ""}`}
    >
      <p className="text-xs font-medium text-[var(--ink-primary)]">
        {renderWithSlot(
          t("Remove {title} from Hobotnica?", { title: "\0" }),
          <span className="break-all">{project.title}</span>,
        )}
      </p>
      <p>
        {hasWorkspaceRoot
          ? renderWithSlot(
              t("Only the registration is removed from Hobotnica ({path}).", { path: "\0" }),
              <span className="break-all font-mono">{shortenHomePath(project.workspaceRoot)}</span>,
            )
          : t("Only the registration is removed from Hobotnica.")}
        {needsForce ? null : ` ${t("Your project folder on disk is kept.")}`}
      </p>
      {needsForce ? (
        <p className="flex items-start gap-1.5 text-[var(--status-failed)]">
          <AlertTriangle className="mt-px h-3 w-3 shrink-0" aria-hidden="true" />
          <span>
            {t(
              "All threads in this project (including archived and older threads) will be deleted and any running work will stop. Your project folder on disk is kept (clean thread worktrees may be cleaned up if worktree cleanup on delete is enabled).",
            )}
          </span>
        </p>
      ) : null}
      {error !== null ? (
        <p role="alert" className="break-words text-[var(--status-failed)]">
          {error.kind === "fallback" ? t("Failed to remove project.") : error.message}
        </p>
      ) : null}
      <div className="flex items-center justify-end gap-1.5">
        <button
          ref={cancelRef}
          type="button"
          disabled={pending}
          onClick={() => onCancel(project.id)}
          className="cursor-pointer rounded-[var(--radius-control)] px-2 py-1 font-medium text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)] disabled:cursor-not-allowed disabled:opacity-50"
        >
          {t("Cancel")}
        </button>
        <button
          type="button"
          disabled={pending}
          onClick={() => void handleRemove()}
          className="cursor-pointer rounded-[var(--radius-control)] px-2 py-1 font-medium text-[var(--status-failed)] hover:bg-[var(--status-failed-surface)] disabled:cursor-not-allowed disabled:opacity-50"
        >
          {pending
            ? t("Removing...")
            : needsForce
              ? t("Remove project and threads")
              : t("Remove project")}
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
  const t = useT("projects");
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const pendingRef = useRef(false);
  useRestoreFocus(true);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      event.stopPropagation();
      if (!pendingRef.current) onClose();
    };
    globalThis.window?.addEventListener("keydown", handleKeyDown, true);
    return () => globalThis.window?.removeEventListener("keydown", handleKeyDown, true);
  }, [onClose]);

  const body = globalThis.document?.body;
  if (!body) return null;
  return createPortal(
    <ModalShell
      label={t("Remove project")}
      dialogRef={dialogRef}
      onDismiss={() => {
        if (!pendingRef.current) onClose();
      }}
      onKeyDown={(event) => {
        if (event.key !== "Tab") return;
        handleModalFocusTrap(event, dialogRef.current);
        event.stopPropagation();
      }}
      className="w-full max-w-sm p-1.5"
    >
      <RemoveProjectConfirm
        project={project}
        onCancel={onClose}
        onRemoved={onClose}
        onPendingChange={(_projectId, pending) => {
          pendingRef.current = pending;
        }}
        className="border-transparent"
      />
    </ModalShell>,
    body,
  );
}
