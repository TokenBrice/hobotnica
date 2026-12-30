import type {
  WireProjectCloneSnapshot,
  WireSourceControlCloneProtocol,
} from "@hobotnica/contracts/cockpitWireTypes";
import { AlertTriangle } from "lucide-react";
import { useEffect, useRef, useState, type RefObject } from "react";

import { useT } from "../../i18n/index.ts";
import { renderWithSlot } from "../../i18n/renderSlots.ts";
import { newClientId } from "../../state/cockpitHelpers.ts";
import { useCockpitStore } from "../../state/cockpitStore.ts";
import { errorMessageOf } from "../../state/valueHelpers.ts";
import { GitHubLogoIcon, GitLogoIcon } from "../GitIcons.tsx";
import { shortenHomePath } from "../ProjectSwitcher.tsx";
import {
  CLONE_PROTOCOL_OPTIONS,
  clonePhaseBadgeClass,
  clonePhaseLabel,
  cloneStageLabel,
  handleStepKeyDown,
  inferFolderBasename,
  inferRepoNameFromRemote,
  joinPathDisplay,
  STEP_CTA_CLASS,
  type CloneErrorState,
  type ResolvedGithubRepo,
} from "./addProjectHelpers.ts";
import {
  AddProjectField,
  AddProjectStepActions,
  AddProjectStepError,
  AddProjectStepHeader,
} from "./AddProjectSourcesStep.tsx";

export interface CloneDraft {
  readonly remoteUrlInput: string;
  readonly githubRepoInput: string;
  readonly resolvedRepo: ResolvedGithubRepo | null;
  readonly cloneDestInput: string;
  readonly cloneDestEdited: boolean;
  readonly cloneProtocol: WireSourceControlCloneProtocol;
}

export const INITIAL_CLONE_DRAFT: CloneDraft = {
  remoteUrlInput: "",
  githubRepoInput: "",
  resolvedRepo: null,
  cloneDestInput: "",
  cloneDestEdited: false,
  cloneProtocol: "auto",
};

export function prefillCloneDraft(
  prev: CloneDraft,
  mode: "git-url" | "github",
  prefill: string | undefined,
  deriveDestinationForRepo: (repoName: string) => string,
): CloneDraft {
  if (mode === "git-url") {
    if (!prefill) return prev;
    const inferred = inferRepoNameFromRemote(prefill);
    return {
      ...prev,
      remoteUrlInput: prefill,
      ...(inferred.length > 0
        ? { cloneDestInput: deriveDestinationForRepo(inferred), cloneDestEdited: false }
        : {}),
    };
  }
  if (!prefill) return { ...prev, resolvedRepo: null };
  const inferred = inferRepoNameFromRemote(prefill);
  return {
    ...prev,
    githubRepoInput: prefill,
    resolvedRepo: null,
    ...(inferred.length > 0
      ? { cloneDestInput: deriveDestinationForRepo(inferred), cloneDestEdited: false }
      : {}),
  };
}

export function AddProjectBackgroundCloneBanner({
  snapshot,
  cancelling,
  cancelError,
  onCancel,
}: {
  readonly snapshot: WireProjectCloneSnapshot;
  readonly cancelling: boolean;
  readonly cancelError: string | null;
  readonly onCancel: (cloneId: string) => Promise<void>;
}) {
  const t = useT("projects");
  return (
    <div className="shrink-0 space-y-2 border-b border-[var(--hairline-subtle)] bg-[var(--surface-panel)] px-4 py-2 text-2xs text-[var(--ink-secondary)]">
      <div role="status" className="flex items-center justify-between gap-2">
        <span className="min-w-0 truncate">
          {renderWithSlot(
            t("Cloning {repo} ({stage})", {
              repo: "\0",
              stage: `${cloneStageLabel(snapshot.stage, t)}${
                snapshot.percent !== null ? ` · ${snapshot.percent}%` : ""
              }`,
            }),
            <span className="font-mono text-[var(--ink-primary)]">
              {snapshot.repository?.nameWithOwner ?? snapshot.remoteUrl}
            </span>,
          )}
        </span>
        <button
          type="button"
          disabled={cancelling}
          onClick={() => void onCancel(snapshot.projectId)}
          className="shrink-0 cursor-pointer rounded-[var(--radius-control)] px-2 py-0.5 text-2xs font-medium text-[var(--ink-secondary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)] disabled:opacity-50"
        >
          {t("Cancel")}
        </button>
      </div>
      <AddProjectStepError message={cancelError} />
    </div>
  );
}

export interface AddProjectCloneStepProps {
  readonly mode: "git-url" | "github";
  readonly draft: CloneDraft;
  readonly onDraftChange: (updater: (prev: CloneDraft) => CloneDraft) => void;
  readonly defaultCloneBase: string;
  readonly deriveDestinationForRepo: (repoName: string) => string;
  readonly activeCloneId: string | null;
  readonly activeCloneSnapshot: WireProjectCloneSnapshot | null;
  readonly onActiveCloneIdChange: (cloneId: string | null) => void;
  readonly onResetCompletedCloneHandled: () => void;
  readonly cancellingCloneId: string | null;
  readonly cancelCloneErrorById: Readonly<Record<string, string>>;
  readonly onCancelClone: (cloneId?: string) => Promise<void>;
  readonly onClearCancelCloneError: (cloneId: string) => void;
  readonly onBack: () => void;
  readonly onClose: () => void;
  readonly mountedRef: RefObject<boolean>;
  readonly stepActionSeqRef: RefObject<number>;
}

export function AddProjectCloneStep({
  mode,
  draft,
  onDraftChange,
  defaultCloneBase,
  deriveDestinationForRepo,
  activeCloneId,
  activeCloneSnapshot,
  onActiveCloneIdChange,
  onResetCompletedCloneHandled,
  cancellingCloneId,
  cancelCloneErrorById,
  onCancelClone,
  onClearCancelCloneError,
  onBack,
  onClose,
  mountedRef,
  stepActionSeqRef,
}: AddProjectCloneStepProps) {
  const t = useT("projects");
  const lookupRepository = useCockpitStore((state) => state.lookupRepository);
  const startProjectClone = useCockpitStore((state) => state.startProjectClone);

  const [lookingUpRepo, setLookingUpRepo] = useState(false);
  const [startingClone, setStartingClone] = useState(false);
  const [cloneError, setCloneError] = useState<CloneErrorState | null>(null);

  const gitUrlInputRef = useRef<HTMLInputElement | null>(null);
  const githubInputRef = useRef<HTMLInputElement | null>(null);
  const lookupSeqRef = useRef(0);
  const latestGithubInputRef = useRef(draft.githubRepoInput);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- invalidates in-flight GitHub lookups when leaving the clone step
  useEffect(() => {
    return () => {
      lookupSeqRef.current += 1;
    };
  }, []);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- focuses primary clone input when entering git-url or github step
  useEffect(() => {
    if (mode === "git-url") gitUrlInputRef.current?.focus();
    else githubInputRef.current?.focus();
  }, [mode]);

  const trimmedGithubInput = draft.githubRepoInput.trim();
  const activeResolvedRepo =
    draft.resolvedRepo !== null && draft.resolvedRepo.forInput === trimmedGithubInput
      ? draft.resolvedRepo.repo
      : null;
  // A GitHub shorthand must resolve before it can be cloned; a raw URL needs no lookup.
  const cloneSourceReady = mode === "git-url" || activeResolvedRepo !== null;

  const inferCloneDest = (source: string) => {
    if (draft.cloneDestEdited) return;
    const inferred = inferRepoNameFromRemote(source);
    const nextDest = inferred.length > 0 ? deriveDestinationForRepo(inferred) : "";
    onDraftChange((prev) => (prev.cloneDestEdited ? prev : { ...prev, cloneDestInput: nextDest }));
  };

  const handleLookupGithub = async () => {
    const trimmedRepo = draft.githubRepoInput.trim();
    if (trimmedRepo.length === 0 || lookingUpRepo) return;
    const seq = ++lookupSeqRef.current;
    latestGithubInputRef.current = draft.githubRepoInput;
    setLookingUpRepo(true);
    setCloneError(null);
    try {
      const info = await lookupRepository({
        provider: "github",
        repository: trimmedRepo,
      });
      if (
        !mountedRef.current ||
        lookupSeqRef.current !== seq ||
        latestGithubInputRef.current.trim() !== trimmedRepo
      ) {
        return;
      }
      const inferred = inferRepoNameFromRemote(info.nameWithOwner);
      const nextDest = inferred.length > 0 ? deriveDestinationForRepo(inferred) : null;
      onDraftChange((prev) => ({
        ...prev,
        resolvedRepo: { forInput: trimmedRepo, repo: info },
        ...(nextDest !== null && !prev.cloneDestEdited ? { cloneDestInput: nextDest } : {}),
      }));
    } catch (error: unknown) {
      if (
        !mountedRef.current ||
        lookupSeqRef.current !== seq ||
        latestGithubInputRef.current.trim() !== trimmedRepo
      ) {
        return;
      }
      onDraftChange((prev) => ({ ...prev, resolvedRepo: null }));
      setCloneError({ kind: "external", message: errorMessageOf(error) });
    } finally {
      if (mountedRef.current && lookupSeqRef.current === seq) {
        setLookingUpRepo(false);
      }
    }
  };

  const handleStartClone = async () => {
    if (startingClone) return;
    const trimmedDest = draft.cloneDestInput.trim();
    if (trimmedDest.length === 0) {
      setCloneError({ kind: "missing-dest" });
      return;
    }
    if (mode === "git-url" && draft.remoteUrlInput.trim().length === 0) {
      setCloneError({ kind: "missing-url" });
      return;
    }
    if (mode === "github" && activeResolvedRepo === null) {
      await handleLookupGithub();
      return;
    }

    const seq = stepActionSeqRef.current;
    setStartingClone(true);
    setCloneError(null);
    onResetCompletedCloneHandled();

    const projectId = newClientId("proj");
    const createdAt = new Date().toISOString();

    try {
      const result =
        mode === "github" && activeResolvedRepo !== null
          ? await startProjectClone({
              projectId,
              title:
                inferRepoNameFromRemote(activeResolvedRepo.nameWithOwner) ||
                inferFolderBasename(trimmedDest),
              createdAt,
              provider: "github",
              repository: activeResolvedRepo.nameWithOwner,
              destinationPath: trimmedDest,
              protocol: draft.cloneProtocol,
            })
          : await startProjectClone({
              projectId,
              title:
                inferRepoNameFromRemote(draft.remoteUrlInput.trim()) ||
                inferFolderBasename(trimmedDest),
              createdAt,
              remoteUrl: draft.remoteUrlInput.trim(),
              destinationPath: trimmedDest,
              protocol: draft.cloneProtocol,
            });
      if (!mountedRef.current || stepActionSeqRef.current !== seq) return;
      onActiveCloneIdChange(result.projectId);
    } catch (error: unknown) {
      const message = errorMessageOf(error);
      if (!mountedRef.current || stepActionSeqRef.current !== seq) {
        useCockpitStore.getState().setLastError(message);
        return;
      }
      setCloneError({ kind: "external", message });
    } finally {
      if (mountedRef.current && stepActionSeqRef.current === seq) {
        setStartingClone(false);
      }
    }
  };

  const submitCloneStep = () => {
    void (mode === "github" && activeResolvedRepo === null
      ? handleLookupGithub()
      : handleStartClone());
  };

  const handleRetryClone = () => {
    if (activeCloneId !== null) {
      onClearCancelCloneError(activeCloneId);
    }
    onActiveCloneIdChange(null);
    setCloneError(null);
    void handleStartClone();
  };

  const cloneErrorMessage =
    cloneError === null
      ? null
      : cloneError.kind === "missing-dest"
        ? t("Choose a destination directory.")
        : cloneError.kind === "missing-url"
          ? t("Enter a Git remote URL.")
          : cloneError.message;

  const renderCloneRetryActions = () => (
    <div className="flex items-center justify-end gap-2">
      <button
        type="button"
        onClick={() => onActiveCloneIdChange(null)}
        className="cursor-pointer rounded-[var(--radius-control)] px-2.5 py-1 text-xs text-[var(--ink-secondary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
      >
        {t("Edit")}
      </button>
      <button
        type="button"
        onClick={handleRetryClone}
        className="cursor-pointer rounded-[var(--radius-control)] bg-[var(--accent-primary)] px-3 py-1 text-xs font-medium text-[var(--accent-primary-foreground)] shadow-[var(--shadow-cta)] transition-colors hover:bg-[var(--accent-primary-hover)]"
      >
        {t("Retry")}
      </button>
    </div>
  );

  const renderCloneProgress = (snapshot: WireProjectCloneSnapshot) => {
    const isRunning = snapshot.phase === "running";
    const isFailed = snapshot.phase === "failed";
    const isCancelled = snapshot.phase === "cancelled";
    const percent = snapshot.percent;
    const stageText = `${cloneStageLabel(snapshot.stage, t)}${
      snapshot.stalled ? ` · ${t("Stalled")}` : snapshot.detail ? ` · ${snapshot.detail}` : ""
    }`;

    return (
      <div className="scrollbar-gutter-both min-h-0 flex-1 space-y-3 overflow-x-hidden overflow-y-auto p-4">
        <div className="rounded-[var(--radius-card)] border border-[var(--hairline-subtle)] bg-[var(--surface-panel)] p-3.5 shadow-[var(--edge-light)]">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0 space-y-0.5">
              <p className="truncate text-xs font-semibold text-[var(--ink-primary)]">
                {snapshot.repository?.nameWithOwner ?? snapshot.remoteUrl}
              </p>
              <p className="truncate font-mono text-2xs text-[var(--ink-muted)]">
                {shortenHomePath(snapshot.destinationPath)}
              </p>
            </div>
            <span
              className={`shrink-0 rounded-full px-2 py-0.5 font-mono text-2xs font-medium ${clonePhaseBadgeClass(snapshot.phase)}`}
            >
              {clonePhaseLabel(snapshot.phase, t)}
            </span>
          </div>

          {isRunning ? (
            <div className="mt-3 space-y-2">
              <div className="flex items-center justify-between gap-2 text-xs text-[var(--ink-secondary)]">
                <span>{stageText}</span>
                {percent !== null ? (
                  <span className="tabular-nums font-mono text-2xs text-[var(--ink-primary)]">
                    {percent}%
                  </span>
                ) : (
                  <span className="shrink-0 font-mono text-2xs text-[var(--ink-muted)]">
                    {t("In progress")}
                  </span>
                )}
              </div>
              {percent !== null ? (
                <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--surface-chip)]">
                  <div
                    className="h-full rounded-full bg-[var(--accent-primary)]"
                    style={{ width: `${Math.min(100, Math.max(0, percent))}%` }}
                  />
                </div>
              ) : (
                <div
                  aria-label={t("Clone in progress")}
                  className="h-1 w-full overflow-hidden rounded-full bg-[var(--surface-chip)]"
                >
                  <div className="mx-auto h-full w-1/3 rounded-full bg-[var(--hairline-strong)]" />
                </div>
              )}
              <div className="flex items-center justify-between gap-2 pt-1">
                <span className="text-2xs text-[var(--ink-muted)]">
                  {t("Closing keeps this clone running in the background.")}
                </span>
                <button
                  type="button"
                  disabled={cancellingCloneId !== null}
                  onClick={() => void onCancelClone(snapshot.projectId)}
                  className="shrink-0 cursor-pointer rounded-[var(--radius-control)] px-2.5 py-1 text-xs font-medium text-[var(--ink-secondary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)] disabled:opacity-50"
                >
                  {t("Cancel")}
                </button>
              </div>
              <AddProjectStepError message={cancelCloneErrorById[snapshot.projectId] ?? null} />
            </div>
          ) : null}

          {isFailed ? (
            <div className="mt-3 space-y-2.5">
              <div
                role="alert"
                className="flex items-start gap-2 rounded-[var(--radius-control)] border border-[var(--status-failed)]/35 bg-[var(--status-failed-surface)] px-3 py-2 text-xs text-[var(--status-failed)]"
              >
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                <span>{snapshot.error || t("Clone failed.")}</span>
              </div>
              {renderCloneRetryActions()}
            </div>
          ) : null}

          {isCancelled ? (
            <div className="mt-3 flex items-center justify-between gap-2 text-xs text-[var(--ink-secondary)]">
              <span>{t("Clone cancelled.")}</span>
              {renderCloneRetryActions()}
            </div>
          ) : null}
        </div>
      </div>
    );
  };

  return (
    <div
      className="flex min-h-0 flex-1 flex-col"
      onKeyDown={(event) => {
        const submit = () => {
          if (activeCloneSnapshot === null) submitCloneStep();
        };
        handleStepKeyDown(event, submit, onBack);
      }}
    >
      <AddProjectStepHeader onBack={onBack} onClose={onClose}>
        {mode === "github" ? <GitHubLogoIcon size={14} colored /> : <GitLogoIcon size={14} />}
        <span className="text-sm font-semibold text-[var(--ink-primary)]">
          {mode === "github" ? t("GitHub repository") : "Git URL"}
        </span>
      </AddProjectStepHeader>

      {activeCloneSnapshot !== null ? (
        renderCloneProgress(activeCloneSnapshot)
      ) : (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            submitCloneStep();
          }}
          className="min-h-0 flex-1 space-y-3.5 overflow-x-hidden overflow-y-auto p-4"
        >
          {mode === "github" ? (
            <AddProjectField
              id="add-project-github-repo"
              label={t("Repository")}
              inputRef={githubInputRef}
              value={draft.githubRepoInput}
              onChange={(nextRepo) => {
                latestGithubInputRef.current = nextRepo;
                lookupSeqRef.current += 1;
                onDraftChange((prev) => ({
                  ...prev,
                  githubRepoInput: nextRepo,
                  resolvedRepo: null,
                }));
                setLookingUpRepo(false);
                setCloneError(null);
                inferCloneDest(nextRepo);
              }}
              placeholder="owner/repo"
            >
              <button
                type="button"
                disabled={lookingUpRepo || trimmedGithubInput.length === 0}
                onClick={() => void handleLookupGithub()}
                className="shrink-0 cursor-pointer rounded-[var(--radius-control)] border border-[var(--hairline-strong)] bg-[var(--surface-elevated)] px-3 py-1.5 text-xs font-medium text-[var(--ink-primary)] transition-colors hover:border-[var(--ink-secondary)] disabled:opacity-40"
              >
                {lookingUpRepo ? t("Looking up...") : t("Look up")}
              </button>
            </AddProjectField>
          ) : (
            <AddProjectField
              id="add-project-git-url"
              label={t("Remote URL")}
              inputRef={gitUrlInputRef}
              value={draft.remoteUrlInput}
              onChange={(nextUrl) => {
                onDraftChange((prev) => ({ ...prev, remoteUrlInput: nextUrl }));
                inferCloneDest(nextUrl);
              }}
              placeholder={t("https://github.com/org/repo.git or git@github.com:org/repo.git")}
            />
          )}

          {mode === "github" && activeResolvedRepo !== null ? (
            <div className="rounded-[var(--radius-card)] border border-[var(--hairline-subtle)] bg-[var(--surface-panel)] p-3 text-xs shadow-[var(--edge-light)]">
              <div className="flex items-center gap-2 font-semibold text-[var(--ink-primary)]">
                <GitHubLogoIcon size={14} colored />
                <span>{activeResolvedRepo.nameWithOwner}</span>
              </div>
              <dl className="mt-2 space-y-1 font-mono text-2xs text-[var(--ink-secondary)]">
                <div className="flex items-center gap-2">
                  <dt className="w-11 shrink-0 text-[var(--ink-muted)]">HTTPS</dt>
                  <dd className="min-w-0 truncate">{activeResolvedRepo.url}</dd>
                </div>
                <div className="flex items-center gap-2">
                  <dt className="w-11 shrink-0 text-[var(--ink-muted)]">SSH</dt>
                  <dd className="min-w-0 truncate">{activeResolvedRepo.sshUrl}</dd>
                </div>
              </dl>
            </div>
          ) : null}

          {cloneSourceReady ? (
            <>
              <AddProjectField
                id={mode === "github" ? "add-project-github-dest" : "add-project-git-dest"}
                label={t("Destination directory")}
                value={draft.cloneDestInput}
                onChange={(nextDest) => {
                  onDraftChange((prev) => ({
                    ...prev,
                    cloneDestInput: nextDest,
                    cloneDestEdited: true,
                  }));
                }}
                placeholder={joinPathDisplay(defaultCloneBase, "repo")}
              />
              <div className="space-y-1">
                <span className="block text-2xs font-semibold tracking-wider text-[var(--ink-muted)] uppercase">
                  {t("Protocol")}
                </span>
                <div className="inline-flex rounded-[var(--radius-control)] bg-[var(--surface-subtle)] p-0.5">
                  {CLONE_PROTOCOL_OPTIONS.map((option) => {
                    const active = draft.cloneProtocol === option.id;
                    return (
                      <button
                        key={option.id}
                        type="button"
                        aria-pressed={active}
                        onClick={() =>
                          onDraftChange((prev) => ({ ...prev, cloneProtocol: option.id }))
                        }
                        className={`cursor-pointer rounded-[var(--radius-control)] px-2.5 py-1 text-xs font-medium transition-colors ${
                          active
                            ? "bg-[var(--surface-elevated)] text-[var(--ink-primary)]"
                            : "text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]"
                        }`}
                      >
                        {option.id === "auto" ? t("Auto") : option.label}
                      </button>
                    );
                  })}
                </div>
              </div>
            </>
          ) : null}

          <AddProjectStepError message={cloneErrorMessage} />

          <AddProjectStepActions onBack={onBack}>
            {cloneSourceReady ? (
              <button
                type="submit"
                disabled={
                  startingClone ||
                  draft.cloneDestInput.trim().length === 0 ||
                  (mode === "git-url" && draft.remoteUrlInput.trim().length === 0)
                }
                className={STEP_CTA_CLASS}
              >
                {startingClone ? t("Starting clone...") : t("Clone")}
              </button>
            ) : null}
          </AddProjectStepActions>
        </form>
      )}
    </div>
  );
}
