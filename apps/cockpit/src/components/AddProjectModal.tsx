import type { WireProjectCloneSnapshot } from "@hobotnica/contracts/cockpitWireTypes";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import "../styles/kbd.css";
import { useT } from "../i18n/index.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import { isUnclaimedEscape } from "../state/escapeLayers.ts";
import { handleModalFocusTrap, useRestoreFocus } from "../state/modalFocusTrap.ts";
import { errorMessageOf } from "../state/valueHelpers.ts";
import { ModalShell } from "./ModalShell.tsx";
import {
  AddProjectBackgroundCloneBanner,
  AddProjectCloneStep,
  INITIAL_CLONE_DRAFT,
  prefillCloneDraft,
  type CloneDraft,
} from "./addProject/AddProjectCloneStep.tsx";
import {
  AddProjectLocalBrowserStep,
  INITIAL_LOCAL_BROWSER_DRAFT,
  type LocalBrowserDraft,
} from "./addProject/AddProjectLocalBrowserStep.tsx";
import { AddProjectNewStep, type NewProjectDraft } from "./addProject/AddProjectNewStep.tsx";
import { AddProjectSourcesStep } from "./addProject/AddProjectSourcesStep.tsx";
import {
  buildFooterHints,
  detectAddProjectInput as detectAddProjectInputHelper,
  joinPathDisplay,
  stripTrailingSlashes,
  type ModalView,
  type NewProjectWarning,
} from "./addProject/addProjectHelpers.ts";

export const detectAddProjectInput = detectAddProjectInputHelper;

export interface AddProjectModalProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly onProjectCreated?: (projectId: string) => void;
}

interface AddProjectModalDialogProps {
  readonly onClose: () => void;
  readonly onProjectCreated?: ((projectId: string) => void) | undefined;
}

function AddProjectModalDialog({ onClose, onProjectCreated }: AddProjectModalDialogProps) {
  const t = useT("projects");
  const serverConfig = useCockpitStore((state) => state.serverConfig.config);
  const settings = useCockpitStore((state) => state.settings);
  const projectClonesById = useCockpitStore((state) => state.projectClonesById);
  const subscribeProjectClones = useCockpitStore((state) => state.subscribeProjectClones);
  const unsubscribeProjectClones = useCockpitStore((state) => state.unsubscribeProjectClones);
  const cancelProjectClone = useCockpitStore((state) => state.cancelProjectClone);

  const defaultNewParent = serverConfig?.newProjectsRoot?.trim() ?? "";
  const defaultCloneBase =
    settings?.addProjectBaseDirectory?.trim() || defaultNewParent || "~/Projects";
  const defaultLocalStart =
    settings?.addProjectBaseDirectory?.trim() || serverConfig?.cwd?.trim() || "~";
  const canOpenFileManager = serverConfig?.availableEditors?.includes("file-manager") ?? false;

  const [view, setView] = useState<ModalView>("sources");
  const [sourcesQuery, setSourcesQuery] = useState("");
  const [sourceIndex, setSourceIndex] = useState(0);
  const [newProjectDraft, setNewProjectDraft] = useState<NewProjectDraft>(() => ({
    name: "",
    parent: defaultNewParent,
  }));
  const [newProjectWarning, setNewProjectWarning] = useState<NewProjectWarning | null>(null);
  const [localBrowserDraft, setLocalBrowserDraft] = useState<LocalBrowserDraft>(
    INITIAL_LOCAL_BROWSER_DRAFT,
  );
  const [cloneDraft, setCloneDraft] = useState<CloneDraft>(INITIAL_CLONE_DRAFT);
  const [activeCloneId, setActiveCloneId] = useState<string | null>(null);
  const [cancellingCloneId, setCancellingCloneId] = useState<string | null>(null);
  const [cancelCloneErrorById, setCancelCloneErrorById] = useState<
    Readonly<Record<string, string>>
  >({});

  const dialogRef = useRef<HTMLDivElement | null>(null);
  const sourcesInputRef = useRef<HTMLInputElement | null>(null);
  const mountedRef = useRef(true);
  const stepActionSeqRef = useRef(0);
  const completedCloneHandledRef = useRef<string | null>(null);
  const finishedWarningProjectIdRef = useRef<string | null>(null);

  useRestoreFocus(true, sourcesInputRef);

  const handleNewProjectWarningChange = useCallback((warning: NewProjectWarning | null) => {
    finishedWarningProjectIdRef.current = null;
    setNewProjectWarning(warning);
  }, []);

  const finishNewProjectWarning = useCallback(() => {
    if (newProjectWarning === null) return;
    if (finishedWarningProjectIdRef.current === newProjectWarning.projectId) return;
    finishedWarningProjectIdRef.current = newProjectWarning.projectId;
    onProjectCreated?.(newProjectWarning.projectId);
    onClose();
  }, [newProjectWarning, onClose, onProjectCreated]);

  const dismissModal = useCallback(() => {
    if (newProjectWarning !== null) {
      finishNewProjectWarning();
      return;
    }
    onClose();
  }, [finishNewProjectWarning, newProjectWarning, onClose]);

  const clearCancelCloneError = useCallback((cloneId: string) => {
    setCancelCloneErrorById((prev) => {
      if (!(cloneId in prev)) return prev;
      const next = { ...prev };
      delete next[cloneId];
      return next;
    });
  }, []);

  const resetCompletedCloneHandled = useCallback(() => {
    completedCloneHandledRef.current = null;
  }, []);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- tracks mount lifecycle across async RPCs and invalidates in-flight step actions on unmount
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      stepActionSeqRef.current += 1;
    };
  }, []);

  useEffect(() => {
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (isUnclaimedEscape(event) && !event.repeat) {
        event.preventDefault();
        event.stopPropagation();
        dismissModal();
        return;
      }
      handleModalFocusTrap(event, dialogRef.current);
    };
    globalThis.window?.addEventListener("keydown", handleKeyDown, true);
    return () => {
      globalThis.window?.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [dismissModal]);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- holds the clone progress stream exactly while the dialog is mounted
  useEffect(() => {
    // Clones outlive the dialog on the server, and each subscription starts with a full snapshot,
    // so a reopened dialog still shows the ones left running.
    subscribeProjectClones();
    return () => unsubscribeProjectClones();
  }, [subscribeProjectClones, unsubscribeProjectClones]);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- restores focus to the sources filter input after returning from a step
  useEffect(() => {
    if (view === "sources") sourcesInputRef.current?.focus();
  }, [view]);

  const activeCloneSnapshot: WireProjectCloneSnapshot | null =
    activeCloneId !== null ? (projectClonesById[activeCloneId] ?? null) : null;

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- notifies parent and closes modal once an active project clone reaches terminal completion
  useEffect(() => {
    if (activeCloneSnapshot === null) return;
    if (
      activeCloneSnapshot.phase === "done" &&
      activeCloneSnapshot.projectId &&
      completedCloneHandledRef.current !== activeCloneSnapshot.projectId
    ) {
      completedCloneHandledRef.current = activeCloneSnapshot.projectId;
      onProjectCreated?.(activeCloneSnapshot.projectId);
      onClose();
    }
  }, [activeCloneSnapshot, onClose, onProjectCreated]);

  const deriveDestinationForRepo = useCallback(
    (repoName: string): string => {
      const cleaned = repoName.trim();
      return cleaned.length === 0 ? "" : joinPathDisplay(defaultCloneBase, cleaned);
    },
    [defaultCloneBase],
  );

  const leaveCurrentStep = useCallback((nextView: ModalView = "sources") => {
    stepActionSeqRef.current += 1;
    setActiveCloneId(null);
    setView(nextView);
  }, []);

  const navigateToView = useCallback(
    (nextView: Exclude<ModalView, "sources">, prefill?: string) => {
      stepActionSeqRef.current += 1;
      setView(nextView);
      if (nextView === "new") {
        finishedWarningProjectIdRef.current = null;
        setNewProjectWarning(null);
        setNewProjectDraft((prev) =>
          prev.parent.length === 0 && defaultNewParent.length > 0
            ? { ...prev, parent: defaultNewParent }
            : prev,
        );
        return;
      }
      if (nextView === "local") {
        if (prefill) {
          setLocalBrowserDraft((prev) => ({
            ...prev,
            browseTargetDir: stripTrailingSlashes(prefill) || "~",
            filterText: "",
          }));
        }
        return;
      }
      setActiveCloneId(null);
      setCloneDraft((prev) => prefillCloneDraft(prev, nextView, prefill, deriveDestinationForRepo));
    },
    [defaultNewParent, deriveDestinationForRepo],
  );

  const handleCancelClone = useCallback(
    async (cloneIdOverride?: string) => {
      const targetCloneId = cloneIdOverride ?? activeCloneId;
      if (targetCloneId === null || cancellingCloneId !== null) return;
      setCancellingCloneId(targetCloneId);
      clearCancelCloneError(targetCloneId);
      try {
        await cancelProjectClone(targetCloneId);
      } catch (error: unknown) {
        const message = errorMessageOf(error);
        if (!mountedRef.current) {
          useCockpitStore.getState().setLastError(message);
          return;
        }
        setCancelCloneErrorById((prev) => ({ ...prev, [targetCloneId]: message }));
      } finally {
        if (mountedRef.current) {
          setCancellingCloneId((current) => (current === targetCloneId ? null : current));
        }
      }
    },
    [activeCloneId, cancelProjectClone, cancellingCloneId, clearCancelCloneError],
  );

  const backgroundRunningClone = useMemo(() => {
    if (activeCloneSnapshot?.phase === "running") return null;
    return (
      Object.values(projectClonesById).find((snapshot) => snapshot.phase === "running") ?? null
    );
  }, [activeCloneSnapshot, projectClonesById]);

  const hasResolvedGithubRepo =
    cloneDraft.resolvedRepo !== null &&
    cloneDraft.resolvedRepo.forInput === cloneDraft.githubRepoInput.trim();

  const footerHints = buildFooterHints({
    view,
    hasNewProjectWarning: newProjectWarning !== null,
    hasActiveClone: activeCloneSnapshot !== null,
    hasResolvedGithubRepo,
    t,
  });

  return (
    <ModalShell
      label={t("Add project")}
      dialogRef={dialogRef}
      onDismiss={dismissModal}
      focusable
      className="flex max-h-[calc(100vh-48px)] w-[560px] max-w-[calc(100vw-32px)] flex-col overflow-hidden"
    >
      {backgroundRunningClone !== null ? (
        <AddProjectBackgroundCloneBanner
          snapshot={backgroundRunningClone}
          cancelling={cancellingCloneId !== null}
          cancelError={cancelCloneErrorById[backgroundRunningClone.projectId] ?? null}
          onCancel={handleCancelClone}
        />
      ) : null}

      {view === "sources" ? (
        <AddProjectSourcesStep
          query={sourcesQuery}
          onQueryChange={setSourcesQuery}
          sourceIndex={sourceIndex}
          onSourceIndexChange={setSourceIndex}
          inputRef={sourcesInputRef}
          detectInput={detectAddProjectInput}
          onSelectView={navigateToView}
          onClose={onClose}
        />
      ) : null}

      {view === "new" ? (
        <AddProjectNewStep
          draft={newProjectDraft}
          onDraftChange={setNewProjectDraft}
          defaultNewParent={defaultNewParent}
          warning={newProjectWarning}
          onWarningChange={handleNewProjectWarningChange}
          onFinishWarning={finishNewProjectWarning}
          onBack={() => leaveCurrentStep("sources")}
          onClose={dismissModal}
          onProjectCreated={onProjectCreated}
          mountedRef={mountedRef}
          stepActionSeqRef={stepActionSeqRef}
        />
      ) : null}

      {view === "local" ? (
        <AddProjectLocalBrowserStep
          draft={localBrowserDraft}
          onDraftChange={setLocalBrowserDraft}
          defaultLocalStart={defaultLocalStart}
          canOpenFileManager={canOpenFileManager}
          dialogRef={dialogRef}
          onBack={() => leaveCurrentStep("sources")}
          onClose={onClose}
          onProjectCreated={onProjectCreated}
          mountedRef={mountedRef}
          stepActionSeqRef={stepActionSeqRef}
        />
      ) : null}

      {view === "git-url" || view === "github" ? (
        <AddProjectCloneStep
          mode={view}
          draft={cloneDraft}
          onDraftChange={setCloneDraft}
          defaultCloneBase={defaultCloneBase}
          deriveDestinationForRepo={deriveDestinationForRepo}
          activeCloneId={activeCloneId}
          activeCloneSnapshot={activeCloneSnapshot}
          onActiveCloneIdChange={setActiveCloneId}
          onResetCompletedCloneHandled={resetCompletedCloneHandled}
          cancellingCloneId={cancellingCloneId}
          cancelCloneErrorById={cancelCloneErrorById}
          onCancelClone={handleCancelClone}
          onClearCancelCloneError={clearCancelCloneError}
          onBack={() => leaveCurrentStep("sources")}
          onClose={onClose}
          mountedRef={mountedRef}
          stepActionSeqRef={stepActionSeqRef}
        />
      ) : null}

      <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-t border-[var(--hairline-subtle)] bg-[var(--surface-panel)] px-3.5 py-2 text-2xs text-[var(--ink-muted)]">
        {footerHints.map((hint) => (
          <span key={`${hint.keycap}:${hint.label}`} className="inline-flex items-center gap-1">
            <kbd className="cockpit-kbd">{hint.keycap}</kbd>
            <span>{hint.label}</span>
          </span>
        ))}
      </div>
    </ModalShell>
  );
}

export function AddProjectModal({ open, onClose, onProjectCreated }: AddProjectModalProps) {
  if (!open) return null;
  return <AddProjectModalDialog onClose={onClose} onProjectCreated={onProjectCreated} />;
}
