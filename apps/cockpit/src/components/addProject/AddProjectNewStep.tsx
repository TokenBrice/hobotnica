import { newProjectFolderName } from "@hobotnica/shared/path";
import { AlertTriangle } from "lucide-react";
import { useEffect, useRef, useState, type FormEvent, type RefObject } from "react";

import { useT } from "../../i18n/index.ts";
import { renderWithSlot } from "../../i18n/renderSlots.ts";
import { useCockpitStore } from "../../state/cockpitStore.ts";
import { errorMessageOf } from "../../state/valueHelpers.ts";
import { shortenHomePath } from "../ProjectSwitcher.tsx";
import {
  handleStepKeyDown,
  joinPathDisplay,
  STEP_CTA_CLASS,
  type NewProjectWarning,
} from "./addProjectHelpers.ts";
import {
  AddProjectField,
  AddProjectStepActions,
  AddProjectStepError,
  AddProjectStepHeader,
} from "./AddProjectSourcesStep.tsx";

export interface NewProjectDraft {
  readonly name: string;
  readonly parent: string;
}

export interface AddProjectNewStepProps {
  readonly draft: NewProjectDraft;
  readonly onDraftChange: (updater: (prev: NewProjectDraft) => NewProjectDraft) => void;
  readonly defaultNewParent: string;
  readonly warning: NewProjectWarning | null;
  readonly onWarningChange: (warning: NewProjectWarning | null) => void;
  readonly onFinishWarning: () => void;
  readonly onBack: () => void;
  readonly onClose: () => void;
  readonly onProjectCreated?: ((projectId: string) => void) | undefined;
  readonly mountedRef: RefObject<boolean>;
  readonly stepActionSeqRef: RefObject<number>;
}

export function AddProjectNewStep({
  draft,
  onDraftChange,
  defaultNewParent,
  warning,
  onWarningChange,
  onFinishWarning,
  onBack,
  onClose,
  onProjectCreated,
  mountedRef,
  stepActionSeqRef,
}: AddProjectNewStepProps) {
  const t = useT("projects");
  const createNewProject = useCockpitStore((state) => state.createNewProject);

  const [creatingNew, setCreatingNew] = useState(false);
  const [newProjectError, setNewProjectError] = useState<string | null>(null);

  const newNameInputRef = useRef<HTMLInputElement | null>(null);
  const newWarningDoneBtnRef = useRef<HTMLButtonElement | null>(null);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- focuses primary control on entering New project step or showing the initial-commit warning
  useEffect(() => {
    if (warning !== null) newWarningDoneBtnRef.current?.focus();
    else newNameInputRef.current?.focus();
  }, [warning]);

  const newProjectSlug = newProjectFolderName(draft.name.trim() || "my-new-app");
  const effectiveNewParentPreview = shortenHomePath(
    draft.parent.trim() || defaultNewParent || "~/Projects",
  );
  const newProjectDestPreview = joinPathDisplay(effectiveNewParentPreview, newProjectSlug);

  const submitNewProject = async () => {
    const trimmedName = draft.name.trim();
    if (trimmedName.length === 0 || creatingNew || warning !== null) return;
    const seq = stepActionSeqRef.current;
    setCreatingNew(true);
    setNewProjectError(null);
    onWarningChange(null);
    const trimmedParent = draft.parent.trim();
    const customParent =
      trimmedParent.length > 0 && trimmedParent !== defaultNewParent ? trimmedParent : undefined;
    try {
      const result = await createNewProject({
        name: trimmedName,
        ...(customParent ? { parentPath: customParent } : {}),
      });
      if (!mountedRef.current || stepActionSeqRef.current !== seq) {
        if (result.commitError) {
          useCockpitStore.getState().setLastError(
            `${t("Project created at {path}, but the initial Git commit failed.", {
              path: shortenHomePath(result.workspaceRoot),
            })} ${result.commitError}`,
          );
        }
        return;
      }
      if (result.commitError) {
        onWarningChange({
          projectId: result.projectId,
          workspaceRoot: result.workspaceRoot,
          commitError: result.commitError,
        });
      } else {
        onProjectCreated?.(result.projectId);
        onClose();
      }
    } catch (error: unknown) {
      const message = errorMessageOf(error);
      if (!mountedRef.current || stepActionSeqRef.current !== seq) {
        useCockpitStore.getState().setLastError(message);
        return;
      }
      setNewProjectError(message);
    } finally {
      if (mountedRef.current && stepActionSeqRef.current === seq) {
        setCreatingNew(false);
      }
    }
  };

  const handleNewProjectSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void submitNewProject();
  };

  return (
    <div
      className="flex min-h-0 flex-1 flex-col"
      onKeyDown={(event) => {
        if (warning !== null) {
          if (event.key === "Enter" && !event.altKey && !event.shiftKey) {
            event.preventDefault();
            onFinishWarning();
            return;
          }
          handleStepKeyDown(event, onFinishWarning, onFinishWarning);
          return;
        }
        handleStepKeyDown(event, () => void submitNewProject(), onBack);
      }}
    >
      <AddProjectStepHeader
        onBack={() => (warning !== null ? onFinishWarning() : onBack())}
        onClose={onClose}
      >
        <span className="text-sm font-semibold text-[var(--ink-primary)]">{t("New project")}</span>
      </AddProjectStepHeader>

      {warning !== null ? (
        <div className="min-h-0 flex-1 space-y-3 overflow-x-hidden overflow-y-auto p-4">
          <div
            role="status"
            className="flex items-start gap-2.5 rounded-[var(--radius-card)] border border-[var(--status-needs-you)]/40 bg-[var(--status-needs-you-surface)] p-3 text-xs"
          >
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-[var(--status-needs-you)]" />
            <div className="min-w-0 space-y-1">
              <p className="font-medium text-[var(--ink-primary)]">
                {renderWithSlot(
                  t("Project created at {path}, but the initial Git commit failed.", {
                    path: "\0",
                  }),
                  <span className="font-mono">{shortenHomePath(warning.workspaceRoot)}</span>,
                )}
              </p>
              <p className="text-2xs text-[var(--ink-secondary)]">{warning.commitError}</p>
            </div>
          </div>
          <div className="flex justify-end">
            <button
              ref={newWarningDoneBtnRef}
              type="button"
              onClick={onFinishWarning}
              className={STEP_CTA_CLASS}
            >
              {t("Done")}
            </button>
          </div>
        </div>
      ) : (
        <form
          onSubmit={handleNewProjectSubmit}
          className="min-h-0 flex-1 space-y-3.5 overflow-x-hidden overflow-y-auto p-4"
        >
          <AddProjectField
            id="add-project-new-name"
            label={t("Project name")}
            inputRef={newNameInputRef}
            mono={false}
            value={draft.name}
            onChange={(name) => onDraftChange((prev) => ({ ...prev, name }))}
            placeholder="my-new-app"
          />
          <AddProjectField
            id="add-project-new-parent"
            label={t("Parent directory")}
            value={draft.parent}
            onChange={(parent) => onDraftChange((prev) => ({ ...prev, parent }))}
            placeholder={defaultNewParent || "~/Projects"}
          />

          <p className="rounded-[var(--radius-control)] border border-[var(--hairline-subtle)] bg-[var(--surface-panel)] px-3 py-2 text-2xs text-[var(--ink-secondary)]">
            {renderWithSlot(
              t("Creates {path} with README & initial Git commit", { path: "\0" }),
              <span className="font-mono text-[var(--ink-primary)]">{newProjectDestPreview}</span>,
            )}
          </p>

          <AddProjectStepError message={newProjectError} />

          <AddProjectStepActions onBack={onBack}>
            <button
              type="submit"
              disabled={draft.name.trim().length === 0 || creatingNew}
              className={STEP_CTA_CLASS}
            >
              {creatingNew ? t("Creating...") : t("Create project")}
            </button>
          </AddProjectStepActions>
        </form>
      )}
    </div>
  );
}
