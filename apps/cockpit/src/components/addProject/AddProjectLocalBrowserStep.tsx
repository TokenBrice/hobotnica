import { isPathLikeInput } from "@hobotnica/shared/path";
import { ArrowLeft, ChevronRight, Folder, FolderOpen, Search } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type RefObject } from "react";

import { useT } from "../../i18n/index.ts";
import { newClientId } from "../../state/cockpitHelpers.ts";
import { useCockpitStore } from "../../state/cockpitStore.ts";
import { errorMessageOf } from "../../state/valueHelpers.ts";
import { shortenHomePath } from "../ProjectSwitcher.tsx";
import {
  basenameStartsWithDot,
  buildPathBreadcrumbs,
  ensureTrailingSlash,
  getParentDirectory,
  inferFolderBasename,
  stripTrailingSlashes,
  type ScopedBrowseState,
} from "./addProjectHelpers.ts";
import { CloseAddProjectButton } from "./AddProjectSourcesStep.tsx";

export interface LocalBrowserDraft {
  readonly browseTargetDir: string | null;
  readonly filterText: string;
  readonly showHidden: boolean;
  readonly browseState: ScopedBrowseState | null;
  readonly truncatedForDir: string | null;
  readonly settledBrowseKey: string | null;
  readonly browseFetchError: { readonly key: string; readonly message: string } | null;
}

export const INITIAL_LOCAL_BROWSER_DRAFT: LocalBrowserDraft = {
  browseTargetDir: null,
  filterText: "",
  showHidden: false,
  browseState: null,
  truncatedForDir: null,
  settledBrowseKey: null,
  browseFetchError: null,
};

export interface AddProjectLocalBrowserStepProps {
  readonly draft: LocalBrowserDraft;
  readonly onDraftChange: (updater: (prev: LocalBrowserDraft) => LocalBrowserDraft) => void;
  readonly defaultLocalStart: string;
  readonly canOpenFileManager: boolean;
  readonly dialogRef: RefObject<HTMLDivElement | null>;
  readonly onBack: () => void;
  readonly onClose: () => void;
  readonly onProjectCreated?: ((projectId: string) => void) | undefined;
  readonly mountedRef: RefObject<boolean>;
  readonly stepActionSeqRef: RefObject<number>;
}

export function AddProjectLocalBrowserStep({
  draft,
  onDraftChange,
  defaultLocalStart,
  canOpenFileManager,
  dialogRef,
  onBack,
  onClose,
  onProjectCreated,
  mountedRef,
  stepActionSeqRef,
}: AddProjectLocalBrowserStepProps) {
  const t = useT("projects");
  const projectsById = useCockpitStore((state) => state.shell.projectsById);
  const browseDirectories = useCockpitStore((state) => state.browseDirectories);
  const mutateProject = useCockpitStore((state) => state.mutateProject);
  const openInEditor = useCockpitStore((state) => state.openInEditor);

  const [localActionError, setLocalActionError] = useState<string | null>(null);
  const [localSelectedIndex, setLocalSelectedIndex] = useState(0);
  const [addingLocal, setAddingLocal] = useState(false);

  const localFilterInputRef = useRef<HTMLInputElement | null>(null);
  const localOptionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const requestSeqRef = useRef(0);

  useEffect(() => {
    localFilterInputRef.current?.focus();
  }, []);

  const existingWorkspaceRoots = useMemo(() => {
    const roots = new Set<string>();
    for (const project of Object.values(projectsById)) {
      if (project.archivedAt != null) continue;
      roots.add(stripTrailingSlashes(project.workspaceRoot));
    }
    return roots;
  }, [projectsById]);

  const effectiveBrowseTargetDir = draft.browseTargetDir ?? defaultLocalStart;
  const trimmedLocalFilter = draft.filterText.trim();
  const localFilterIsDirectPath = isPathLikeInput(trimmedLocalFilter);
  const effectiveShowHidden =
    draft.showHidden ||
    trimmedLocalFilter.startsWith(".") ||
    (localFilterIsDirectPath && basenameStartsWithDot(trimmedLocalFilter));

  const browseQuery = useMemo(() => {
    if (localFilterIsDirectPath) return trimmedLocalFilter;
    if (trimmedLocalFilter.length > 0 && draft.truncatedForDir === effectiveBrowseTargetDir) {
      return `${ensureTrailingSlash(effectiveBrowseTargetDir)}${trimmedLocalFilter}`;
    }
    return ensureTrailingSlash(effectiveBrowseTargetDir);
  }, [
    draft.truncatedForDir,
    effectiveBrowseTargetDir,
    localFilterIsDirectPath,
    trimmedLocalFilter,
  ]);

  const activeBrowseKey = `${browseQuery}\0${effectiveShowHidden ? "1" : "0"}`;
  const browseLoading = draft.settledBrowseKey !== activeBrowseKey;
  const browseError =
    localActionError ??
    (draft.browseFetchError?.key === activeBrowseKey ? draft.browseFetchError.message : null);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- fetches directory listing for local folder browser with monotonic stale-response guard
  useEffect(() => {
    const seq = ++requestSeqRef.current;
    const isUnfilteredDirQuery =
      !localFilterIsDirectPath && browseQuery === ensureTrailingSlash(effectiveBrowseTargetDir);
    void browseDirectories(browseQuery, { showHidden: effectiveShowHidden })
      .then((result) => {
        if (requestSeqRef.current !== seq) return;
        onDraftChange((prev) => ({
          ...prev,
          browseState: {
            browseKey: activeBrowseKey,
            targetDir: effectiveBrowseTargetDir,
            isDirectPath: localFilterIsDirectPath,
            result,
          },
          truncatedForDir: isUnfilteredDirQuery
            ? result.truncated === true
              ? effectiveBrowseTargetDir
              : null
            : prev.truncatedForDir,
          browseFetchError: null,
          settledBrowseKey: activeBrowseKey,
        }));
      })
      .catch((error: unknown) => {
        if (requestSeqRef.current !== seq) return;
        const message = errorMessageOf(error);
        onDraftChange((prev) => ({
          ...prev,
          browseState:
            prev.browseState !== null &&
            (localFilterIsDirectPath || prev.browseState.browseKey === activeBrowseKey)
              ? null
              : prev.browseState,
          browseFetchError: { key: activeBrowseKey, message },
          settledBrowseKey: activeBrowseKey,
        }));
      });
    return () => {
      requestSeqRef.current += 1;
    };
  }, [
    activeBrowseKey,
    browseDirectories,
    browseQuery,
    effectiveBrowseTargetDir,
    effectiveShowHidden,
    localFilterIsDirectPath,
    onDraftChange,
  ]);

  const matchingBrowseResult =
    draft.browseState !== null &&
    draft.browseFetchError?.key !== activeBrowseKey &&
    (localFilterIsDirectPath
      ? draft.browseState.isDirectPath && draft.browseState.browseKey === activeBrowseKey
      : !draft.browseState.isDirectPath && draft.browseState.targetDir === effectiveBrowseTargetDir)
      ? draft.browseState.result
      : null;

  const activeDir =
    !localFilterIsDirectPath && matchingBrowseResult !== null
      ? matchingBrowseResult.parentPath
      : effectiveBrowseTargetDir;
  const breadcrumbs = useMemo(() => buildPathBreadcrumbs(activeDir), [activeDir]);

  const visibleEntries = useMemo(() => {
    const entries = matchingBrowseResult?.entries ?? [];
    const lowerFilter = localFilterIsDirectPath ? "" : trimmedLocalFilter.toLowerCase();
    return entries.filter((entry) => {
      if (!effectiveShowHidden && entry.name.startsWith(".")) return false;
      if (lowerFilter.length > 0 && !entry.name.toLowerCase().includes(lowerFilter)) {
        return false;
      }
      return true;
    });
  }, [effectiveShowHidden, localFilterIsDirectPath, matchingBrowseResult, trimmedLocalFilter]);

  const clampedLocalIndex =
    visibleEntries.length === 0 ? 0 : Math.min(localSelectedIndex, visibleEntries.length - 1);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- scrolls keyboard-selected folder entry into view inside overflow listbox
  useEffect(() => {
    localOptionRefs.current[clampedLocalIndex]?.scrollIntoView?.({ block: "nearest" });
  }, [clampedLocalIndex]);

  const addTargetDir = localFilterIsDirectPath
    ? stripTrailingSlashes(trimmedLocalFilter) || activeDir
    : activeDir;

  const navigateLocalDir = (nextDir: string) => {
    onDraftChange((prev) => ({
      ...prev,
      browseTargetDir: stripTrailingSlashes(nextDir) || "/",
      filterText: "",
    }));
    setLocalSelectedIndex(0);
    localFilterInputRef.current?.focus();
  };

  const handleAddLocalDirectory = async () => {
    if (addingLocal || addTargetDir.trim().length === 0) return;
    const seq = stepActionSeqRef.current;
    setAddingLocal(true);
    setLocalActionError(null);
    try {
      const created = await mutateProject({
        type: "project.create",
        commandId: newClientId("cmd"),
        projectId: newClientId("proj"),
        title: inferFolderBasename(addTargetDir),
        workspaceRoot: addTargetDir,
      });
      if (!mountedRef.current || stepActionSeqRef.current !== seq) return;
      onProjectCreated?.(created.id);
      onClose();
    } catch (error: unknown) {
      const message = errorMessageOf(error);
      if (!mountedRef.current || stepActionSeqRef.current !== seq) {
        useCockpitStore.getState().setLastError(message);
        return;
      }
      setLocalActionError(message);
    } finally {
      if (mountedRef.current && stepActionSeqRef.current === seq) {
        setAddingLocal(false);
      }
    }
  };

  const handleOpenInFiles = () => {
    setLocalActionError(null);
    const seq = stepActionSeqRef.current;
    void openInEditor({ editor: "file-manager", cwd: activeDir }).catch((error: unknown) => {
      const message = errorMessageOf(error);
      if (!mountedRef.current || stepActionSeqRef.current !== seq) {
        useCockpitStore.getState().setLastError(message);
        return;
      }
      setLocalActionError(message);
    });
  };

  const handleLocalKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const targetEl = event.target instanceof HTMLElement ? event.target : null;
    const isInteractiveTarget = targetEl !== null && targetEl.closest("button, a") !== null;
    if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
      event.preventDefault();
      void handleAddLocalDirectory();
      return;
    }
    if (event.key === "ArrowDown") {
      event.preventDefault();
      if (visibleEntries.length > 0) {
        setLocalSelectedIndex((prev) => (prev + 1) % visibleEntries.length);
      }
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      if (visibleEntries.length > 0) {
        setLocalSelectedIndex((prev) => (prev - 1 + visibleEntries.length) % visibleEntries.length);
      }
      return;
    }
    if (event.key === "Enter") {
      if (isInteractiveTarget) {
        return;
      }
      event.preventDefault();
      if (localFilterIsDirectPath) {
        navigateLocalDir(trimmedLocalFilter);
        return;
      }
      const chosen = visibleEntries[clampedLocalIndex];
      if (chosen) {
        navigateLocalDir(chosen.fullPath);
      }
      return;
    }
    if (event.key === "Backspace") {
      if (isInteractiveTarget) {
        return;
      }
      const isFilterInput = targetEl === localFilterInputRef.current;
      const isDialogContainer = targetEl === dialogRef.current || targetEl === event.currentTarget;
      if (!((isFilterInput && draft.filterText.length === 0) || isDialogContainer)) {
        return;
      }
      event.preventDefault();
      const parent = getParentDirectory(activeDir);
      if (parent !== null && parent !== activeDir) {
        navigateLocalDir(parent);
      } else {
        onBack();
      }
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col" onKeyDown={handleLocalKeyDown}>
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--hairline-subtle)] px-3 py-2.5">
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          <button
            type="button"
            onClick={onBack}
            aria-label={t("Back to sources")}
            className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-[var(--radius-control)] border border-transparent px-2 py-1 text-xs text-[var(--ink-secondary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            <span>{t("Back")}</span>
          </button>
          <nav
            aria-label={t("Current directory path")}
            className="flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto overflow-y-hidden font-mono text-2xs"
          >
            {breadcrumbs.map((segment, index) => {
              const isLast = index === breadcrumbs.length - 1;
              return (
                <span key={segment.path} className="inline-flex shrink-0 items-center gap-0.5">
                  {index > 0 ? <span className="text-[var(--ink-muted)]">/</span> : null}
                  <button
                    type="button"
                    onClick={() => navigateLocalDir(segment.path)}
                    className={`cursor-pointer rounded-[var(--radius-chip)] px-1.5 py-0.5 transition-colors hover:bg-[var(--surface-hover)] ${
                      isLast
                        ? "font-semibold text-[var(--ink-primary)]"
                        : "text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]"
                    }`}
                  >
                    {segment.label}
                  </button>
                </span>
              );
            })}
          </nav>
        </div>

        <CloseAddProjectButton onClose={onClose} shrink />
      </div>

      <div className="flex shrink-0 items-center gap-2 border-b border-[var(--hairline-subtle)] bg-[var(--surface-panel)] px-3 py-2 transition-colors focus-within:border-[var(--ring-focus)]">
        <Search className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]" />
        <input
          ref={localFilterInputRef}
          type="text"
          value={draft.filterText}
          onChange={(event) => {
            const nextFilter = event.target.value;
            onDraftChange((prev) => ({ ...prev, filterText: nextFilter }));
            setLocalSelectedIndex(0);
          }}
          placeholder={t("Filter folders or paste path...")}
          aria-label={t("Filter folders or paste path")}
          className="min-w-0 flex-1 bg-transparent font-mono text-xs text-[var(--ink-primary)] placeholder:font-sans placeholder:text-[var(--ink-muted)] focus:outline-none"
        />
        <button
          type="button"
          aria-pressed={draft.showHidden}
          onClick={() => {
            onDraftChange((prev) => ({ ...prev, showHidden: !prev.showHidden }));
            setLocalSelectedIndex(0);
          }}
          className={`shrink-0 cursor-pointer rounded-full px-2.5 py-0.5 font-mono text-2xs font-medium transition-colors ${
            draft.showHidden
              ? "bg-[var(--surface-active)] text-[var(--ink-primary)]"
              : "bg-[var(--surface-chip)] text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-secondary)]"
          }`}
        >
          {t(".hidden")}
        </button>
      </div>

      {browseError ? (
        <div
          role="alert"
          className="shrink-0 border-b border-[var(--status-failed)]/35 bg-[var(--status-failed-surface)] px-3 py-2 text-xs text-[var(--status-failed)]"
        >
          {browseError}
        </div>
      ) : null}

      <div
        role="listbox"
        aria-label={t("Folders")}
        className="h-[280px] min-h-0 flex-1 space-y-0.5 overflow-x-hidden overflow-y-auto p-1.5"
      >
        {browseLoading && visibleEntries.length === 0 ? (
          <p className="px-3 py-8 text-center text-xs text-[var(--ink-muted)]">
            {t("Loading folders...")}
          </p>
        ) : visibleEntries.length === 0 ? (
          <p className="px-3 py-8 text-center text-xs text-[var(--ink-muted)]">
            {trimmedLocalFilter.length > 0
              ? t("No matching folders.")
              : t("No subfolders in this directory.")}
          </p>
        ) : (
          visibleEntries.map((entry, index) => {
            const isSelected = index === clampedLocalIndex;
            const alreadyAdded = existingWorkspaceRoots.has(stripTrailingSlashes(entry.fullPath));
            return (
              <button
                key={entry.fullPath}
                ref={(el) => {
                  localOptionRefs.current[index] = el;
                }}
                type="button"
                role="option"
                aria-selected={isSelected}
                onMouseEnter={() => setLocalSelectedIndex(index)}
                onClick={() => navigateLocalDir(entry.fullPath)}
                className={`flex w-full cursor-pointer items-center justify-between gap-2 rounded-[var(--radius-control)] px-2.5 py-1.5 text-left text-xs transition-colors ${
                  isSelected
                    ? "bg-[var(--surface-active)] text-[var(--ink-primary)]"
                    : "text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
                }`}
              >
                <span className="flex min-w-0 items-center gap-2">
                  <Folder className="h-3.5 w-3.5 shrink-0 text-[var(--ink-secondary)]" />
                  <span className="truncate font-medium">{entry.name}</span>
                  {alreadyAdded ? (
                    <span
                      className={`shrink-0 rounded-full px-2 py-0.5 text-2xs ${
                        isSelected
                          ? "bg-[var(--surface-kbd)] text-[var(--ink-secondary)]"
                          : "bg-[var(--surface-chip)] text-[var(--ink-muted)]"
                      }`}
                    >
                      {t("Already added")}
                    </span>
                  ) : null}
                </span>
                <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]" />
              </button>
            );
          })
        )}
      </div>

      {matchingBrowseResult?.truncated === true ? (
        <div className="shrink-0 border-t border-[var(--hairline-subtle)] bg-[var(--surface-panel)] px-3 py-1.5 text-2xs text-[var(--ink-muted)]">
          {t("Showing first 500 folders. Type to filter.")}
        </div>
      ) : null}

      <div className="flex shrink-0 items-center justify-between gap-2 border-t border-[var(--hairline-subtle)] bg-[var(--surface-popover)] px-3.5 py-2.5">
        <div className="flex min-w-0 items-center gap-2">
          {canOpenFileManager ? (
            <button
              type="button"
              onClick={handleOpenInFiles}
              className="inline-flex shrink-0 cursor-pointer items-center gap-1.5 rounded-[var(--radius-control)] border border-[var(--hairline-strong)] bg-[var(--surface-elevated)] px-2.5 py-1.5 text-2xs font-medium text-[var(--ink-secondary)] transition-colors hover:border-[var(--ink-secondary)] hover:text-[var(--ink-primary)]"
            >
              <FolderOpen className="h-3.5 w-3.5" />
              <span>{t("Open in Files")}</span>
            </button>
          ) : null}
          <span className="truncate font-mono text-2xs text-[var(--ink-muted)]">
            {shortenHomePath(addTargetDir)}
          </span>
        </div>
        <button
          type="button"
          disabled={addingLocal || addTargetDir.trim().length === 0}
          onClick={() => void handleAddLocalDirectory()}
          className="inline-flex shrink-0 cursor-pointer items-center rounded-[var(--radius-control)] bg-[var(--accent-primary)] px-3.5 py-1.5 text-xs font-medium text-[var(--accent-primary-foreground)] shadow-[var(--shadow-cta)] transition-colors hover:bg-[var(--accent-primary-hover)] disabled:opacity-40"
        >
          {addingLocal ? t("Adding...") : t("Add")}
        </button>
      </div>
    </div>
  );
}
