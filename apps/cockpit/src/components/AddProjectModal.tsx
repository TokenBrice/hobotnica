import type {
  WireFilesystemBrowseResult,
  WireProjectCloneSnapshot,
  WireSourceControlCloneProtocol,
  WireSourceControlLookupRepositoryResult,
} from "@hobotnica/contracts/cockpitWireTypes";
import {
  AlertTriangle,
  ArrowLeft,
  ChevronRight,
  Folder,
  FolderGit2,
  FolderOpen,
  FolderPlus,
  Search,
  X,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type FormEvent,
  type KeyboardEvent,
  type ReactNode,
} from "react";

import { newClientId } from "../state/cockpitHelpers.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import { handleModalFocusTrap, useRestoreFocus } from "../state/modalFocusTrap.ts";
import { GitHubLogoIcon, GitLogoIcon } from "./GitIcons.tsx";
import { shortenHomePath } from "./ProjectSwitcher.tsx";

export interface AddProjectModalProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly onProjectCreated?: (projectId: string) => void;
}

type ModalView = "sources" | "new" | "local" | "git-url" | "github";

type SmartSourceMatch =
  | { readonly view: "local"; readonly value: string; readonly label: string }
  | { readonly view: "git-url"; readonly value: string; readonly label: string }
  | { readonly view: "github"; readonly value: string; readonly label: string };

interface SourceOption {
  readonly id: Exclude<ModalView, "sources">;
  readonly title: string;
  readonly description: string;
  readonly keywords: string;
  readonly icon: ReactNode;
}

const GITHUB_SHORTHAND_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]+(?:\.git)?$/u;
const GIT_URL_PATTERN = /^(?:https?:\/\/|ssh:\/\/|git:\/\/|git@[^\s:]+:)/i;
const WINDOWS_DRIVE_PATTERN = /^[A-Za-z]:[\\/]/u;
const WINDOWS_RESERVED_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const HOME_ROOT_PATTERN = /^(\/(?:home|Users)\/[^/]+)(?:\/(.*))?$/u;

const CLONE_PROTOCOL_OPTIONS: ReadonlyArray<{
  readonly id: WireSourceControlCloneProtocol;
  readonly label: string;
}> = [
  { id: "auto", label: "Auto" },
  { id: "ssh", label: "SSH" },
  { id: "https", label: "HTTPS" },
];

export function detectAddProjectInput(raw: string): SmartSourceMatch | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  if (
    trimmed.startsWith("/") ||
    trimmed === "~" ||
    trimmed.startsWith("~/") ||
    trimmed.startsWith("~\\") ||
    WINDOWS_DRIVE_PATTERN.test(trimmed)
  ) {
    return { view: "local", value: trimmed, label: "Local folder" };
  }
  if (GIT_URL_PATTERN.test(trimmed)) {
    return { view: "git-url", value: trimmed, label: "Git URL" };
  }
  if (GITHUB_SHORTHAND_PATTERN.test(trimmed)) {
    return { view: "github", value: trimmed, label: "GitHub repository" };
  }
  return null;
}

function isPathLikeInput(value: string): boolean {
  const trimmed = value.trim();
  return (
    trimmed.startsWith("/") ||
    trimmed === "~" ||
    trimmed.startsWith("~/") ||
    trimmed.startsWith("~\\") ||
    WINDOWS_DRIVE_PATTERN.test(trimmed)
  );
}

function ensureTrailingSlash(dirPath: string): string {
  const trimmed = dirPath.trim();
  if (trimmed.length === 0 || trimmed === "~") return "~/";
  if (trimmed.endsWith("/") || trimmed.endsWith("\\")) return trimmed;
  return `${trimmed}/`;
}

function stripTrailingSlashes(dirPath: string): string {
  const trimmed = dirPath.trim();
  if (trimmed === "/" || trimmed === "\\" || trimmed === "~") return trimmed;
  if (/^[A-Za-z]:[\\/]$/u.test(trimmed)) return trimmed;
  return trimmed.replace(/[\\/]+$/u, "");
}

function inferFolderBasename(dirPath: string): string {
  const cleaned = stripTrailingSlashes(dirPath);
  if (cleaned.length === 0 || cleaned === "/" || cleaned === "~") return "Project";
  const segments = cleaned.split(/[\\/]/u).filter(Boolean);
  return segments.at(-1) ?? "Project";
}

function basenameStartsWithDot(pathValue: string): boolean {
  const trimmed = pathValue.trim();
  if (trimmed.endsWith("/") || trimmed.endsWith("\\")) return false;
  const lastSep = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  const segment = lastSep === -1 ? trimmed : trimmed.slice(lastSep + 1);
  return segment.startsWith(".");
}

function getParentDirectory(dirPath: string): string | null {
  const cleaned = stripTrailingSlashes(dirPath);
  if (
    cleaned.length === 0 ||
    cleaned === "/" ||
    cleaned === "~" ||
    /^[A-Za-z]:[\\/]?$/u.test(cleaned)
  ) {
    return null;
  }
  const lastSep = Math.max(cleaned.lastIndexOf("/"), cleaned.lastIndexOf("\\"));
  if (lastSep <= 0) {
    return cleaned.startsWith("/") ? "/" : null;
  }
  const parent = cleaned.slice(0, lastSep);
  if (/^[A-Za-z]:$/u.test(parent)) {
    return `${parent}\\`;
  }
  return parent.length > 0 ? parent : "/";
}

interface PathBreadcrumbSegment {
  readonly label: string;
  readonly path: string;
}

function buildPathBreadcrumbs(dirPath: string): ReadonlyArray<PathBreadcrumbSegment> {
  const cleaned = stripTrailingSlashes(dirPath);
  if (cleaned.length === 0 || cleaned === "~") {
    return [{ label: "~", path: "~" }];
  }
  if (cleaned === "/") {
    return [{ label: "/", path: "/" }];
  }
  const homeMatch = HOME_ROOT_PATTERN.exec(cleaned);
  if (homeMatch && homeMatch[1]) {
    const homeRoot = homeMatch[1];
    const segments: PathBreadcrumbSegment[] = [{ label: "~", path: homeRoot }];
    const tail = homeMatch[2] ?? "";
    let acc = homeRoot;
    for (const part of tail.split("/").filter(Boolean)) {
      acc = `${acc}/${part}`;
      segments.push({ label: part, path: acc });
    }
    return segments;
  }
  if (cleaned.startsWith("~/")) {
    const segments: PathBreadcrumbSegment[] = [{ label: "~", path: "~" }];
    let acc = "~";
    for (const part of cleaned.slice(2).split("/").filter(Boolean)) {
      acc = `${acc}/${part}`;
      segments.push({ label: part, path: acc });
    }
    return segments;
  }
  if (cleaned.startsWith("/")) {
    const segments: PathBreadcrumbSegment[] = [{ label: "/", path: "/" }];
    let acc = "";
    for (const part of cleaned.slice(1).split("/").filter(Boolean)) {
      acc = `${acc}/${part}`;
      segments.push({ label: part, path: acc });
    }
    return segments;
  }
  const parts = cleaned.split(/[\\/]/u).filter(Boolean);
  const sep = cleaned.includes("\\") ? "\\" : "/";
  const segments: PathBreadcrumbSegment[] = [];
  let acc = "";
  for (const part of parts) {
    acc = acc.length === 0 ? part : `${acc}${sep}${part}`;
    segments.push({ label: part, path: acc });
  }
  return segments;
}

export function deriveNewProjectSlug(name: string): string {
  const slug = name
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+/u, "")
    .slice(0, 64)
    .replace(/-+$/u, "");
  if (slug.length === 0) return "project";
  return WINDOWS_RESERVED_NAME.test(slug) ? `${slug}-project` : slug;
}

function joinPathDisplay(parent: string, child: string): string {
  const base = stripTrailingSlashes(parent);
  if (base.length === 0) return child;
  if (base === "/") return `/${child}`;
  return `${base}/${child}`;
}

function inferRepoNameFromRemote(remote: string): string {
  const trimmed = remote.trim().replace(/[\\/]+$/u, "");
  if (trimmed.length === 0) return "";
  const scpMatch = /^[^\s@]+@[^\s:]+:(.+)$/u.exec(trimmed);
  const rawPath = scpMatch?.[1] ?? trimmed;
  const withoutQuery = rawPath.split(/[?#]/u)[0] ?? rawPath;
  const lastSegment = withoutQuery.split(/[\\/]/u).filter(Boolean).at(-1) ?? "";
  return lastSegment.replace(/\.git$/i, "");
}

function cloneStageLabel(stage: WireProjectCloneSnapshot["stage"]): string {
  switch (stage) {
    case "connecting":
      return "Connecting";
    case "counting":
      return "Counting objects";
    case "receiving":
      return "Receiving objects";
    case "resolving":
      return "Resolving deltas";
    case "checkout":
      return "Checking out files";
  }
}

function isCloneDonePhase(phase: WireProjectCloneSnapshot["phase"] | string): boolean {
  return phase === "done" || phase === "completed";
}

function clonePhaseBadgeClass(phase: WireProjectCloneSnapshot["phase"] | string): string {
  if (phase === "running") {
    return "bg-[var(--status-working-surface)] text-[var(--status-working)]";
  }
  if (isCloneDonePhase(phase)) {
    return "bg-[var(--status-success-surface)] text-[var(--status-success)]";
  }
  if (phase === "failed") {
    return "bg-[var(--status-failed-surface)] text-[var(--status-failed)]";
  }
  return "bg-[var(--surface-chip)] text-[var(--ink-secondary)]";
}

function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const SOURCE_OPTIONS: ReadonlyArray<SourceOption> = [
  {
    id: "new",
    title: "New project",
    description: "Start a new Git repository from a name",
    keywords: "create init git repo blank",
    icon: <FolderGit2 className="h-4 w-4 shrink-0 text-[var(--ink-secondary)]" />,
  },
  {
    id: "local",
    title: "Local folder",
    description: "Browse a folder on disk",
    keywords: "open directory disk filesystem browse path",
    icon: <Folder className="h-4 w-4 shrink-0 text-[var(--ink-secondary)]" />,
  },
  {
    id: "git-url",
    title: "Git URL",
    description: "Clone from a remote URL",
    keywords: "clone remote ssh https url",
    icon: <GitLogoIcon size={16} />,
  },
  {
    id: "github",
    title: "GitHub repository",
    description: "Clone owner/repo from GitHub",
    keywords: "gh github clone repository owner",
    icon: <GitHubLogoIcon size={16} colored />,
  },
];

interface AddProjectModalDialogProps {
  readonly onClose: () => void;
  readonly onProjectCreated?: ((projectId: string) => void) | undefined;
}

interface ScopedBrowseState {
  readonly targetDir: string;
  readonly isDirectPath: boolean;
  readonly result: WireFilesystemBrowseResult;
}

interface ResolvedGithubRepo {
  readonly forInput: string;
  readonly repo: WireSourceControlLookupRepositoryResult;
}

function AddProjectModalDialog({ onClose, onProjectCreated }: AddProjectModalDialogProps) {
  const serverConfig = useCockpitStore((state) => state.serverConfig.config);
  const settings = useCockpitStore((state) => state.settings);
  const projectsById = useCockpitStore((state) => state.shell.projectsById);
  const projectClonesById = useCockpitStore((state) => state.projectClonesById);
  const browseDirectories = useCockpitStore((state) => state.browseDirectories);
  const createNewProject = useCockpitStore((state) => state.createNewProject);
  const mutateProject = useCockpitStore((state) => state.mutateProject);
  const openInEditor = useCockpitStore((state) => state.openInEditor);
  const lookupRepository = useCockpitStore((state) => state.lookupRepository);
  const subscribeProjectClones = useCockpitStore((state) => state.subscribeProjectClones);
  const unsubscribeProjectClones = useCockpitStore((state) => state.unsubscribeProjectClones);
  const startProjectClone = useCockpitStore((state) => state.startProjectClone);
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

  const [newProjectName, setNewProjectName] = useState("");
  const [newProjectParent, setNewProjectParent] = useState(defaultNewParent);
  const [creatingNew, setCreatingNew] = useState(false);
  const [newProjectError, setNewProjectError] = useState<string | null>(null);
  const [newProjectWarning, setNewProjectWarning] = useState<{
    readonly projectId: string;
    readonly workspaceRoot: string;
    readonly commitError: string;
  } | null>(null);

  const [browseTargetDir, setBrowseTargetDir] = useState(defaultLocalStart);
  const [localFilterText, setLocalFilterText] = useState("");
  const [showHidden, setShowHidden] = useState(false);
  const [browseState, setBrowseState] = useState<ScopedBrowseState | null>(null);
  const [truncatedForDir, setTruncatedForDir] = useState<string | null>(null);
  const [settledBrowseKey, setSettledBrowseKey] = useState<string | null>(null);
  const [browseFetchError, setBrowseFetchError] = useState<{
    readonly key: string;
    readonly message: string;
  } | null>(null);
  const [localActionError, setLocalActionError] = useState<string | null>(null);
  const [localSelectedIndex, setLocalSelectedIndex] = useState(0);
  const [addingLocal, setAddingLocal] = useState(false);

  const [remoteUrlInput, setRemoteUrlInput] = useState("");
  const [githubRepoInput, setGithubRepoInput] = useState("");
  const [resolvedRepo, setResolvedRepo] = useState<ResolvedGithubRepo | null>(null);
  const [lookingUpRepo, setLookingUpRepo] = useState(false);
  const [cloneDestInput, setCloneDestInput] = useState("");
  const [cloneDestEdited, setCloneDestEdited] = useState(false);
  const [cloneProtocol, setCloneProtocol] = useState<WireSourceControlCloneProtocol>("auto");
  const [startingClone, setStartingClone] = useState(false);
  const [cancellingClone, setCancellingClone] = useState(false);
  const [cloneError, setCloneError] = useState<string | null>(null);
  const [activeCloneId, setActiveCloneId] = useState<string | null>(null);

  const dialogRef = useRef<HTMLDivElement | null>(null);
  const sourcesInputRef = useRef<HTMLInputElement | null>(null);
  const newNameInputRef = useRef<HTMLInputElement | null>(null);
  const localFilterInputRef = useRef<HTMLInputElement | null>(null);
  const gitUrlInputRef = useRef<HTMLInputElement | null>(null);
  const githubInputRef = useRef<HTMLInputElement | null>(null);
  const sourceOptionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const localOptionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const requestSeqRef = useRef(0);
  const lookupSeqRef = useRef(0);
  const latestGithubInputRef = useRef("");
  const subscribedClonesRef = useRef(false);
  const startingCloneRef = useRef(false);
  const completedCloneHandledRef = useRef<string | null>(null);

  useRestoreFocus(true, sourcesInputRef);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- traps Tab, binds capture-phase Escape, and cleans up idle clone subscriptions on unmount
  useEffect(() => {
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onClose();
        return;
      }
      handleModalFocusTrap(event, dialogRef.current);
    };
    globalThis.window?.addEventListener("keydown", handleKeyDown, true);
    return () => {
      globalThis.window?.removeEventListener("keydown", handleKeyDown, true);
      lookupSeqRef.current += 1;
      if (subscribedClonesRef.current) {
        subscribedClonesRef.current = false;
        const clones = Object.values(useCockpitStore.getState().projectClonesById);
        const anyRunning =
          startingCloneRef.current || clones.some((snapshot) => snapshot.phase === "running");
        if (!anyRunning) {
          unsubscribeProjectClones();
        }
      }
    };
  }, [onClose, unsubscribeProjectClones]);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- focuses primary input whenever modal switches views
  useEffect(() => {
    if (view === "sources") sourcesInputRef.current?.focus();
    else if (view === "new") newNameInputRef.current?.focus();
    else if (view === "local") localFilterInputRef.current?.focus();
    else if (view === "git-url") gitUrlInputRef.current?.focus();
    else if (view === "github") githubInputRef.current?.focus();
  }, [view]);

  const existingWorkspaceRoots = useMemo(() => {
    const roots = new Set<string>();
    for (const project of Object.values(projectsById)) {
      if (project.archivedAt != null) continue;
      roots.add(stripTrailingSlashes(project.workspaceRoot));
    }
    return roots;
  }, [projectsById]);

  const trimmedLocalFilter = localFilterText.trim();
  const localFilterIsDirectPath = isPathLikeInput(trimmedLocalFilter);
  const effectiveShowHidden =
    showHidden ||
    trimmedLocalFilter.startsWith(".") ||
    (localFilterIsDirectPath && basenameStartsWithDot(trimmedLocalFilter));

  const browseQuery = useMemo(() => {
    if (localFilterIsDirectPath) return trimmedLocalFilter;
    if (trimmedLocalFilter.length > 0 && truncatedForDir === browseTargetDir) {
      return `${ensureTrailingSlash(browseTargetDir)}${trimmedLocalFilter}`;
    }
    return ensureTrailingSlash(browseTargetDir);
  }, [browseTargetDir, localFilterIsDirectPath, trimmedLocalFilter, truncatedForDir]);

  const activeBrowseKey =
    view === "local" ? `${browseQuery}\0${effectiveShowHidden ? "1" : "0"}` : null;
  const browseLoading = activeBrowseKey !== null && settledBrowseKey !== activeBrowseKey;
  const browseError =
    localActionError ??
    (activeBrowseKey !== null && browseFetchError?.key === activeBrowseKey
      ? browseFetchError.message
      : null);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- fetches directory listing for local folder browser with monotonic stale-response guard
  useEffect(() => {
    if (view !== "local" || activeBrowseKey === null) return;
    const seq = ++requestSeqRef.current;
    const isUnfilteredDirQuery =
      !localFilterIsDirectPath && browseQuery === ensureTrailingSlash(browseTargetDir);
    void browseDirectories(browseQuery, { showHidden: effectiveShowHidden })
      .then((result) => {
        if (requestSeqRef.current !== seq) return;
        setBrowseState({
          targetDir: browseTargetDir,
          isDirectPath: localFilterIsDirectPath,
          result,
        });
        if (isUnfilteredDirQuery) {
          setTruncatedForDir(result.truncated === true ? browseTargetDir : null);
        }
        setBrowseFetchError(null);
        setSettledBrowseKey(activeBrowseKey);
      })
      .catch((error: unknown) => {
        if (requestSeqRef.current !== seq) return;
        setBrowseFetchError({ key: activeBrowseKey, message: errorMessageOf(error) });
        setSettledBrowseKey(activeBrowseKey);
      });
    return () => {
      requestSeqRef.current += 1;
    };
  }, [
    activeBrowseKey,
    browseDirectories,
    browseQuery,
    browseTargetDir,
    effectiveShowHidden,
    localFilterIsDirectPath,
    view,
  ]);

  const activeCloneSnapshot: WireProjectCloneSnapshot | null =
    activeCloneId !== null ? (projectClonesById[activeCloneId] ?? null) : null;

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- notifies parent and closes modal once an active project clone reaches terminal completion
  useEffect(() => {
    if (activeCloneSnapshot === null) return;
    if (
      isCloneDonePhase(activeCloneSnapshot.phase) &&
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
      if (cleaned.length === 0) return "";
      return joinPathDisplay(defaultCloneBase, cleaned);
    },
    [defaultCloneBase],
  );

  const navigateToView = useCallback(
    (nextView: ModalView, prefill?: string) => {
      setView(nextView);
      if (nextView === "new") {
        setNewProjectError(null);
        setNewProjectWarning(null);
        if (newProjectParent.length === 0 && defaultNewParent.length > 0) {
          setNewProjectParent(defaultNewParent);
        }
        return;
      }
      if (nextView === "local") {
        setLocalActionError(null);
        setLocalSelectedIndex(0);
        if (prefill) {
          setBrowseTargetDir(stripTrailingSlashes(prefill) || "~");
          setLocalFilterText("");
        }
        return;
      }
      if (nextView === "git-url") {
        setCloneError(null);
        setActiveCloneId(null);
        if (prefill) {
          setRemoteUrlInput(prefill);
          const inferred = inferRepoNameFromRemote(prefill);
          if (inferred.length > 0) {
            setCloneDestInput(deriveDestinationForRepo(inferred));
            setCloneDestEdited(false);
          }
        }
        return;
      }
      if (nextView === "github") {
        setCloneError(null);
        setActiveCloneId(null);
        lookupSeqRef.current += 1;
        setResolvedRepo(null);
        setLookingUpRepo(false);
        if (prefill) {
          latestGithubInputRef.current = prefill;
          setGithubRepoInput(prefill);
          const inferred = inferRepoNameFromRemote(prefill);
          if (inferred.length > 0) {
            setCloneDestInput(deriveDestinationForRepo(inferred));
            setCloneDestEdited(false);
          }
        }
      }
    },
    [defaultNewParent, deriveDestinationForRepo, newProjectParent.length],
  );

  const smartMatch = useMemo(() => detectAddProjectInput(sourcesQuery), [sourcesQuery]);

  const filteredSources = useMemo(() => {
    const lower = sourcesQuery.trim().toLowerCase();
    if (lower.length === 0 || smartMatch !== null) return SOURCE_OPTIONS;
    return SOURCE_OPTIONS.filter(
      (option) =>
        option.title.toLowerCase().includes(lower) ||
        option.description.toLowerCase().includes(lower) ||
        option.keywords.includes(lower),
    );
  }, [smartMatch, sourcesQuery]);

  const clampedSourceIndex =
    filteredSources.length === 0 ? 0 : Math.min(sourceIndex, filteredSources.length - 1);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- scrolls keyboard-selected source option into view inside listbox
  useEffect(() => {
    if (view !== "sources") return;
    sourceOptionRefs.current[clampedSourceIndex]?.scrollIntoView?.({ block: "nearest" });
  }, [clampedSourceIndex, view]);

  const handleSourcesPaste = (event: ClipboardEvent<HTMLInputElement>) => {
    const pasted = event.clipboardData?.getData("text") ?? "";
    const detected = detectAddProjectInput(pasted);
    if (detected !== null) {
      event.preventDefault();
      navigateToView(detected.view, detected.value);
    }
  };

  const handleSourcesKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const targetEl = event.target instanceof HTMLElement ? event.target : null;
    const isInteractiveTarget = targetEl !== null && targetEl.closest("button, a") !== null;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      if (filteredSources.length > 0) {
        setSourceIndex((prev) => (prev + 1) % filteredSources.length);
      }
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      if (filteredSources.length > 0) {
        setSourceIndex((prev) => (prev - 1 + filteredSources.length) % filteredSources.length);
      }
      return;
    }
    if (event.key === "Enter") {
      if (isInteractiveTarget) {
        return;
      }
      event.preventDefault();
      if (smartMatch !== null) {
        navigateToView(smartMatch.view, smartMatch.value);
        return;
      }
      const chosen = filteredSources[clampedSourceIndex];
      if (chosen) {
        navigateToView(chosen.id);
      }
    }
  };

  const newProjectSlug = deriveNewProjectSlug(newProjectName.trim() || "my-new-app");
  const effectiveNewParentPreview = shortenHomePath(
    newProjectParent.trim() || defaultNewParent || "~/Projects",
  );
  const newProjectDestPreview = joinPathDisplay(effectiveNewParentPreview, newProjectSlug);

  const submitNewProject = async () => {
    const trimmedName = newProjectName.trim();
    if (trimmedName.length === 0 || creatingNew) return;
    setCreatingNew(true);
    setNewProjectError(null);
    setNewProjectWarning(null);
    const trimmedParent = newProjectParent.trim();
    const customParent =
      trimmedParent.length > 0 && trimmedParent !== defaultNewParent ? trimmedParent : undefined;
    try {
      const result = await createNewProject({
        name: trimmedName,
        ...(customParent ? { parentPath: customParent } : {}),
      });
      if (result.commitError) {
        setNewProjectWarning({
          projectId: result.projectId,
          workspaceRoot: result.workspaceRoot,
          commitError: result.commitError,
        });
      } else {
        onProjectCreated?.(result.projectId);
        onClose();
      }
    } catch (error: unknown) {
      setNewProjectError(errorMessageOf(error));
    } finally {
      setCreatingNew(false);
    }
  };

  const handleNewProjectSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void submitNewProject();
  };

  const matchingBrowseResult =
    browseState !== null &&
    (localFilterIsDirectPath
      ? browseState.isDirectPath
      : !browseState.isDirectPath && browseState.targetDir === browseTargetDir)
      ? browseState.result
      : null;

  const activeDir =
    !localFilterIsDirectPath && matchingBrowseResult !== null
      ? matchingBrowseResult.parentPath
      : browseTargetDir;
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
    if (view !== "local") return;
    localOptionRefs.current[clampedLocalIndex]?.scrollIntoView?.({ block: "nearest" });
  }, [clampedLocalIndex, view]);

  const addTargetDir = localFilterIsDirectPath
    ? stripTrailingSlashes(trimmedLocalFilter) || activeDir
    : activeDir;

  const navigateLocalDir = (nextDir: string) => {
    setBrowseTargetDir(stripTrailingSlashes(nextDir) || "/");
    setLocalFilterText("");
    setLocalSelectedIndex(0);
    localFilterInputRef.current?.focus();
  };

  const handleAddLocalDirectory = async () => {
    if (addingLocal || addTargetDir.trim().length === 0) return;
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
      onProjectCreated?.(created.id);
      onClose();
    } catch (error: unknown) {
      setLocalActionError(errorMessageOf(error));
    } finally {
      setAddingLocal(false);
    }
  };

  const handleOpenInFiles = () => {
    setLocalActionError(null);
    void openInEditor({ editor: "file-manager", cwd: activeDir }).catch((error: unknown) => {
      setLocalActionError(errorMessageOf(error));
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
      if (!((isFilterInput && localFilterText.length === 0) || isDialogContainer)) {
        return;
      }
      event.preventDefault();
      const parent = getParentDirectory(activeDir);
      if (parent !== null && parent !== activeDir) {
        navigateLocalDir(parent);
      } else {
        setView("sources");
      }
    }
  };

  const trimmedGithubInput = githubRepoInput.trim();
  const activeResolvedRepo =
    resolvedRepo !== null && resolvedRepo.forInput === trimmedGithubInput
      ? resolvedRepo.repo
      : null;

  const handleLookupGithub = async () => {
    const trimmedRepo = githubRepoInput.trim();
    if (trimmedRepo.length === 0 || lookingUpRepo) return;
    const seq = ++lookupSeqRef.current;
    latestGithubInputRef.current = githubRepoInput;
    setLookingUpRepo(true);
    setCloneError(null);
    try {
      const info = await lookupRepository({
        provider: "github",
        repository: trimmedRepo,
      });
      if (lookupSeqRef.current !== seq || latestGithubInputRef.current.trim() !== trimmedRepo) {
        return;
      }
      setResolvedRepo({ forInput: trimmedRepo, repo: info });
      if (!cloneDestEdited) {
        const inferred = inferRepoNameFromRemote(info.nameWithOwner);
        if (inferred.length > 0) {
          setCloneDestInput(deriveDestinationForRepo(inferred));
        }
      }
    } catch (error: unknown) {
      if (lookupSeqRef.current !== seq || latestGithubInputRef.current.trim() !== trimmedRepo) {
        return;
      }
      setResolvedRepo(null);
      setCloneError(errorMessageOf(error));
    } finally {
      if (lookupSeqRef.current === seq) {
        setLookingUpRepo(false);
      }
    }
  };

  const handleStartClone = async (mode: "git-url" | "github") => {
    if (startingClone) return;
    const trimmedDest = cloneDestInput.trim();
    if (trimmedDest.length === 0) {
      setCloneError("Choose a destination directory.");
      return;
    }
    if (mode === "git-url" && remoteUrlInput.trim().length === 0) {
      setCloneError("Enter a Git remote URL.");
      return;
    }
    const matchedGithubRepo =
      resolvedRepo !== null && resolvedRepo.forInput === githubRepoInput.trim()
        ? resolvedRepo.repo
        : null;
    if (mode === "github" && matchedGithubRepo === null) {
      await handleLookupGithub();
      return;
    }

    startingCloneRef.current = true;
    setStartingClone(true);
    setCloneError(null);
    completedCloneHandledRef.current = null;
    if (!subscribedClonesRef.current) {
      subscribedClonesRef.current = true;
      subscribeProjectClones();
    }

    const projectId = newClientId("proj");
    const createdAt = new Date().toISOString();

    try {
      const result =
        mode === "github" && matchedGithubRepo !== null
          ? await startProjectClone({
              projectId,
              title:
                inferRepoNameFromRemote(matchedGithubRepo.nameWithOwner) ||
                inferFolderBasename(trimmedDest),
              createdAt,
              provider: "github",
              repository: matchedGithubRepo.nameWithOwner,
              destinationPath: trimmedDest,
              protocol: cloneProtocol,
            })
          : await startProjectClone({
              projectId,
              title:
                inferRepoNameFromRemote(remoteUrlInput.trim()) || inferFolderBasename(trimmedDest),
              createdAt,
              remoteUrl: remoteUrlInput.trim(),
              destinationPath: trimmedDest,
              protocol: cloneProtocol,
            });
      setActiveCloneId(result.projectId);
    } catch (error: unknown) {
      setCloneError(errorMessageOf(error));
    } finally {
      startingCloneRef.current = false;
      setStartingClone(false);
    }
  };

  const handleCancelClone = async (cloneIdOverride?: string) => {
    const targetCloneId = cloneIdOverride ?? activeCloneId;
    if (targetCloneId === null || cancellingClone) return;
    setCancellingClone(true);
    try {
      await cancelProjectClone(targetCloneId);
    } catch (error: unknown) {
      setCloneError(errorMessageOf(error));
    } finally {
      setCancellingClone(false);
    }
  };

  const backgroundRunningClone = useMemo(() => {
    if (activeCloneSnapshot?.phase === "running") return null;
    return (
      Object.values(projectClonesById).find((snapshot) => snapshot.phase === "running") ?? null
    );
  }, [activeCloneSnapshot, projectClonesById]);

  const handleRetryClone = () => {
    setActiveCloneId(null);
    setCloneError(null);
    if (view === "git-url" || view === "github") {
      void handleStartClone(view);
    }
  };

  const renderCloneProgress = (snapshot: WireProjectCloneSnapshot) => {
    const isRunning = snapshot.phase === "running";
    const isFailed = snapshot.phase === "failed";
    const isCancelled = snapshot.phase === "cancelled";
    const percent = snapshot.percent;
    const stageText = `${cloneStageLabel(snapshot.stage)}${
      snapshot.stalled ? " · Stalled" : snapshot.detail ? ` · ${snapshot.detail}` : ""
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
              {snapshot.phase}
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
                    In progress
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
                  aria-label="Clone in progress"
                  className="h-1 w-full overflow-hidden rounded-full bg-[var(--surface-chip)]"
                >
                  <div className="mx-auto h-full w-1/3 rounded-full bg-[var(--hairline-strong)]" />
                </div>
              )}
              <div className="flex items-center justify-between gap-2 pt-1">
                <span className="text-2xs text-[var(--ink-muted)]">
                  Closing keeps this clone running in the background.
                </span>
                <button
                  type="button"
                  disabled={cancellingClone}
                  onClick={() => void handleCancelClone()}
                  className="shrink-0 cursor-pointer rounded-[var(--radius-control)] px-2.5 py-1 text-xs font-medium text-[var(--ink-secondary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)] disabled:opacity-50"
                >
                  Cancel
                </button>
              </div>
            </div>
          ) : null}

          {isFailed ? (
            <div className="mt-3 space-y-2.5">
              <div
                role="alert"
                className="flex items-start gap-2 rounded-[var(--radius-control)] border border-[var(--status-failed)]/35 bg-[var(--status-failed-surface)] px-3 py-2 text-xs text-[var(--status-failed)]"
              >
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                <span>{snapshot.error || "Clone failed."}</span>
              </div>
              <div className="flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setActiveCloneId(null)}
                  className="cursor-pointer rounded-[var(--radius-control)] px-2.5 py-1 text-xs text-[var(--ink-secondary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
                >
                  Edit
                </button>
                <button
                  type="button"
                  onClick={handleRetryClone}
                  className="cursor-pointer rounded-[var(--radius-control)] bg-[var(--accent-primary)] px-3 py-1 text-xs font-medium text-[var(--accent-primary-foreground)] shadow-[var(--shadow-cta)] transition-colors hover:bg-[var(--accent-primary-hover)]"
                >
                  Retry
                </button>
              </div>
            </div>
          ) : null}

          {isCancelled ? (
            <div className="mt-3 flex items-center justify-between gap-2 text-xs text-[var(--ink-secondary)]">
              <span>Clone cancelled.</span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setActiveCloneId(null)}
                  className="cursor-pointer rounded-[var(--radius-control)] px-2.5 py-1 text-xs text-[var(--ink-secondary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
                >
                  Edit
                </button>
                <button
                  type="button"
                  onClick={handleRetryClone}
                  className="cursor-pointer rounded-[var(--radius-control)] bg-[var(--accent-primary)] px-3 py-1 text-xs font-medium text-[var(--accent-primary-foreground)] shadow-[var(--shadow-cta)] transition-colors hover:bg-[var(--accent-primary-hover)]"
                >
                  Retry
                </button>
              </div>
            </div>
          ) : null}
        </div>
      </div>
    );
  };

  const renderProtocolToggle = () => (
    <div className="space-y-1">
      <span className="block text-2xs font-semibold tracking-wider text-[var(--ink-muted)] uppercase">
        Protocol
      </span>
      <div className="inline-flex rounded-[var(--radius-control)] bg-[var(--surface-subtle)] p-0.5">
        {CLONE_PROTOCOL_OPTIONS.map((option) => {
          const active = cloneProtocol === option.id;
          return (
            <button
              key={option.id}
              type="button"
              aria-pressed={active}
              onClick={() => setCloneProtocol(option.id)}
              className={`cursor-pointer rounded-[var(--radius-control)] px-2.5 py-1 text-xs font-medium transition-colors ${
                active
                  ? "bg-[var(--surface-elevated)] text-[var(--ink-primary)]"
                  : "text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]"
              }`}
            >
              {option.label}
            </button>
          );
        })}
      </div>
    </div>
  );

  const footerHints: ReadonlyArray<{ readonly keycap: string; readonly label: string }> =
    view === "sources"
      ? [
          { keycap: "↑↓", label: "Navigate" },
          { keycap: "Enter", label: "Select" },
          { keycap: "Esc", label: "Close" },
        ]
      : view === "local"
        ? [
            { keycap: "↑↓", label: "Navigate" },
            { keycap: "Enter", label: "Open" },
            { keycap: "Backspace", label: "Up" },
            { keycap: "Ctrl+Enter", label: "Add" },
            { keycap: "Esc", label: "Close" },
          ]
        : view === "new"
          ? [
              { keycap: "Ctrl+Enter", label: "Create" },
              { keycap: "Esc", label: "Close" },
            ]
          : activeCloneSnapshot !== null
            ? [{ keycap: "Esc", label: "Close" }]
            : view === "github" && activeResolvedRepo === null
              ? [
                  { keycap: "Enter", label: "Look up" },
                  { keycap: "Esc", label: "Close" },
                ]
              : [
                  { keycap: "Ctrl+Enter", label: "Clone" },
                  { keycap: "Esc", label: "Close" },
                ];

  return (
    <div
      className="fixed inset-0 z-[var(--z-modal)] flex items-center justify-center bg-[var(--surface-scrim)] p-4"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) {
          onClose();
        }
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="Add project"
        tabIndex={-1}
        className="flex max-h-[calc(100vh-48px)] w-[560px] max-w-[calc(100vw-32px)] flex-col overflow-hidden rounded-[var(--radius-shell)] border border-[var(--hairline-strong)] bg-[var(--surface-popover)] shadow-[var(--shadow-dialog)] focus:outline-none"
      >
        {backgroundRunningClone !== null ? (
          <div
            role="status"
            className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--hairline-subtle)] bg-[var(--surface-panel)] px-4 py-2 text-2xs text-[var(--ink-secondary)]"
          >
            <span className="min-w-0 truncate">
              Cloning{" "}
              <span className="font-mono text-[var(--ink-primary)]">
                {backgroundRunningClone.repository?.nameWithOwner ??
                  backgroundRunningClone.remoteUrl}
              </span>{" "}
              ({cloneStageLabel(backgroundRunningClone.stage)}
              {backgroundRunningClone.percent !== null
                ? ` · ${backgroundRunningClone.percent}%`
                : ""}
              )
            </span>
            <button
              type="button"
              disabled={cancellingClone}
              onClick={() => void handleCancelClone(backgroundRunningClone.projectId)}
              className="shrink-0 cursor-pointer rounded-[var(--radius-control)] px-2 py-0.5 text-2xs font-medium text-[var(--ink-secondary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)] disabled:opacity-50"
            >
              Cancel
            </button>
          </div>
        ) : null}
        {view === "sources" ? (
          <div className="flex min-h-0 flex-1 flex-col" onKeyDown={handleSourcesKeyDown}>
            <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--hairline-subtle)] px-4 py-3">
              <div className="flex items-center gap-2">
                <FolderPlus className="h-4 w-4 text-[var(--ink-secondary)]" />
                <h2 className="text-sm font-semibold text-[var(--ink-primary)]">Add project</h2>
              </div>
              <button
                type="button"
                onClick={onClose}
                aria-label="Close add project dialog"
                className="cursor-pointer rounded-[var(--radius-control)] border border-transparent p-1.5 text-[var(--ink-muted)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="flex shrink-0 items-center gap-2 border-b border-[var(--hairline-subtle)] bg-[var(--surface-panel)] px-4 py-2.5 transition-colors focus-within:border-[var(--ring-focus)]">
              <Search className="h-4 w-4 shrink-0 text-[var(--ink-muted)]" />
              <input
                ref={sourcesInputRef}
                type="text"
                value={sourcesQuery}
                onChange={(event) => {
                  setSourcesQuery(event.target.value);
                  setSourceIndex(0);
                }}
                onPaste={handleSourcesPaste}
                placeholder="Filter sources or paste path / URL / owner/repo..."
                aria-label="Filter sources or paste path, URL, or owner/repo"
                className="min-w-0 flex-1 bg-transparent text-xs text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:outline-none"
              />
            </div>

            {smartMatch !== null ? (
              <div className="shrink-0 border-b border-[var(--hairline-subtle)] bg-[var(--surface-panel)] px-4 py-2">
                <button
                  type="button"
                  onClick={() => navigateToView(smartMatch.view, smartMatch.value)}
                  className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-[var(--radius-control)] bg-[var(--surface-active)] px-2.5 py-1.5 text-left text-xs text-[var(--ink-primary)]"
                >
                  <span className="truncate">
                    Open <span className="font-mono">{smartMatch.value}</span> in{" "}
                    <span className="font-medium">{smartMatch.label}</span>
                  </span>
                  <kbd className="cockpit-kbd shrink-0">Enter</kbd>
                </button>
              </div>
            ) : null}

            <div
              role="listbox"
              aria-label="Project sources"
              className="min-h-0 flex-1 space-y-1 overflow-x-hidden overflow-y-auto p-2"
            >
              {filteredSources.length === 0 ? (
                <p className="px-3 py-6 text-center text-xs text-[var(--ink-muted)]">
                  No matching sources.
                </p>
              ) : (
                filteredSources.map((option, index) => {
                  const isActive = index === clampedSourceIndex;
                  return (
                    <button
                      key={option.id}
                      ref={(el) => {
                        sourceOptionRefs.current[index] = el;
                      }}
                      type="button"
                      role="option"
                      aria-selected={isActive}
                      onMouseEnter={() => setSourceIndex(index)}
                      onClick={() => navigateToView(option.id)}
                      className={`flex w-full cursor-pointer items-center justify-between gap-3 rounded-[var(--radius-card)] px-3 py-2.5 text-left transition-colors ${
                        isActive
                          ? "bg-[var(--surface-active)] text-[var(--ink-primary)]"
                          : "text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
                      }`}
                    >
                      <span className="flex min-w-0 items-center gap-3">
                        <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-[var(--radius-control)] border border-[var(--hairline-subtle)] bg-[var(--surface-canvas)]">
                          {option.icon}
                        </span>
                        <span className="flex min-w-0 flex-col">
                          <span className="text-xs font-medium text-[var(--ink-primary)]">
                            {option.title}
                          </span>
                          <span className="truncate text-2xs text-[var(--ink-muted)]">
                            {option.description}
                          </span>
                        </span>
                      </span>
                      <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]" />
                    </button>
                  );
                })
              )}
            </div>
          </div>
        ) : null}

        {view === "new" ? (
          <div
            className="flex min-h-0 flex-1 flex-col"
            onKeyDown={(event) => {
              if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
                event.preventDefault();
                void submitNewProject();
                return;
              }
              if (
                event.key === "Backspace" &&
                event.target instanceof HTMLElement &&
                !event.target.closest("button, a, input, textarea, select")
              ) {
                event.preventDefault();
                setView("sources");
              }
            }}
          >
            <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--hairline-subtle)] px-4 py-3">
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setView("sources")}
                  aria-label="Back to sources"
                  className="inline-flex cursor-pointer items-center gap-1 rounded-[var(--radius-control)] border border-transparent px-2 py-1 text-xs text-[var(--ink-secondary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
                >
                  <ArrowLeft className="h-3.5 w-3.5" />
                  <span>Sources</span>
                </button>
                <span className="text-[var(--ink-muted)]">/</span>
                <span className="text-sm font-semibold text-[var(--ink-primary)]">New project</span>
              </div>
              <button
                type="button"
                onClick={onClose}
                aria-label="Close add project dialog"
                className="cursor-pointer rounded-[var(--radius-control)] border border-transparent p-1.5 text-[var(--ink-muted)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {newProjectWarning !== null ? (
              <div className="min-h-0 flex-1 space-y-3 overflow-x-hidden overflow-y-auto p-4">
                <div
                  role="status"
                  className="flex items-start gap-2.5 rounded-[var(--radius-card)] border border-[var(--status-needs-you)]/40 bg-[var(--status-needs-you-surface)] p-3 text-xs"
                >
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-[var(--status-needs-you)]" />
                  <div className="min-w-0 space-y-1">
                    <p className="font-medium text-[var(--ink-primary)]">
                      Project created at{" "}
                      <span className="font-mono">
                        {shortenHomePath(newProjectWarning.workspaceRoot)}
                      </span>
                      , but the initial Git commit failed.
                    </p>
                    <p className="text-2xs text-[var(--ink-secondary)]">
                      {newProjectWarning.commitError}
                    </p>
                  </div>
                </div>
                <div className="flex justify-end">
                  <button
                    type="button"
                    onClick={() => {
                      onProjectCreated?.(newProjectWarning.projectId);
                      onClose();
                    }}
                    className="cursor-pointer rounded-[var(--radius-control)] bg-[var(--accent-primary)] px-3.5 py-1.5 text-xs font-medium text-[var(--accent-primary-foreground)] shadow-[var(--shadow-cta)] transition-colors hover:bg-[var(--accent-primary-hover)]"
                  >
                    Done
                  </button>
                </div>
              </div>
            ) : (
              <form
                onSubmit={handleNewProjectSubmit}
                className="min-h-0 flex-1 space-y-3.5 overflow-x-hidden overflow-y-auto p-4"
              >
                <div className="space-y-1">
                  <label
                    htmlFor="add-project-new-name"
                    className="block text-2xs font-semibold tracking-wider text-[var(--ink-muted)] uppercase"
                  >
                    Project name
                  </label>
                  <input
                    id="add-project-new-name"
                    ref={newNameInputRef}
                    type="text"
                    value={newProjectName}
                    onChange={(event) => setNewProjectName(event.target.value)}
                    placeholder="my-new-app"
                    className="w-full rounded-[var(--radius-control)] border border-[var(--hairline-strong)] bg-[var(--surface-canvas)] px-3 py-1.5 text-xs text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:border-[var(--ring-focus)] focus:outline-none"
                  />
                </div>

                <div className="space-y-1">
                  <label
                    htmlFor="add-project-new-parent"
                    className="block text-2xs font-semibold tracking-wider text-[var(--ink-muted)] uppercase"
                  >
                    Parent directory
                  </label>
                  <input
                    id="add-project-new-parent"
                    type="text"
                    value={newProjectParent}
                    onChange={(event) => setNewProjectParent(event.target.value)}
                    placeholder={defaultNewParent || "~/Projects"}
                    className="w-full rounded-[var(--radius-control)] border border-[var(--hairline-strong)] bg-[var(--surface-canvas)] px-3 py-1.5 font-mono text-xs text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:border-[var(--ring-focus)] focus:outline-none"
                  />
                </div>

                <p className="rounded-[var(--radius-control)] border border-[var(--hairline-subtle)] bg-[var(--surface-panel)] px-3 py-2 text-2xs text-[var(--ink-secondary)]">
                  Creates{" "}
                  <span className="font-mono text-[var(--ink-primary)]">
                    {newProjectDestPreview}
                  </span>{" "}
                  with README &amp; initial Git commit
                </p>

                {newProjectError ? (
                  <p
                    role="alert"
                    className="rounded-[var(--radius-control)] border border-[var(--status-failed)]/35 bg-[var(--status-failed-surface)] px-3 py-1.5 text-xs text-[var(--status-failed)]"
                  >
                    {newProjectError}
                  </p>
                ) : null}

                <div className="flex justify-end gap-2 pt-1">
                  <button
                    type="button"
                    onClick={() => setView("sources")}
                    className="cursor-pointer rounded-[var(--radius-control)] px-3 py-1.5 text-xs text-[var(--ink-secondary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
                  >
                    Back
                  </button>
                  <button
                    type="submit"
                    disabled={newProjectName.trim().length === 0 || creatingNew}
                    className="cursor-pointer rounded-[var(--radius-control)] bg-[var(--accent-primary)] px-3.5 py-1.5 text-xs font-medium text-[var(--accent-primary-foreground)] shadow-[var(--shadow-cta)] transition-colors hover:bg-[var(--accent-primary-hover)] disabled:opacity-40"
                  >
                    {creatingNew ? "Creating..." : "Create project"}
                  </button>
                </div>
              </form>
            )}
          </div>
        ) : null}

        {view === "local" ? (
          <div className="flex min-h-0 flex-1 flex-col" onKeyDown={handleLocalKeyDown}>
            <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--hairline-subtle)] px-3 py-2.5">
              <div className="flex min-w-0 flex-1 items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => setView("sources")}
                  aria-label="Back to sources"
                  className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-[var(--radius-control)] border border-transparent px-2 py-1 text-xs text-[var(--ink-secondary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
                >
                  <ArrowLeft className="h-3.5 w-3.5" />
                  <span>Back</span>
                </button>
                <nav
                  aria-label="Current directory path"
                  className="flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto overflow-y-hidden font-mono text-2xs"
                >
                  {breadcrumbs.map((segment, index) => {
                    const isLast = index === breadcrumbs.length - 1;
                    return (
                      <span
                        key={segment.path}
                        className="inline-flex shrink-0 items-center gap-0.5"
                      >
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

              <button
                type="button"
                onClick={onClose}
                aria-label="Close add project dialog"
                className="shrink-0 cursor-pointer rounded-[var(--radius-control)] border border-transparent p-1.5 text-[var(--ink-muted)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="flex shrink-0 items-center gap-2 border-b border-[var(--hairline-subtle)] bg-[var(--surface-panel)] px-3 py-2 transition-colors focus-within:border-[var(--ring-focus)]">
              <Search className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]" />
              <input
                ref={localFilterInputRef}
                type="text"
                value={localFilterText}
                onChange={(event) => {
                  setLocalFilterText(event.target.value);
                  setLocalSelectedIndex(0);
                }}
                placeholder="Filter folders or paste path..."
                aria-label="Filter folders or paste path"
                className="min-w-0 flex-1 bg-transparent font-mono text-xs text-[var(--ink-primary)] placeholder:font-sans placeholder:text-[var(--ink-muted)] focus:outline-none"
              />
              <button
                type="button"
                aria-pressed={showHidden}
                onClick={() => {
                  setShowHidden((prev) => !prev);
                  setLocalSelectedIndex(0);
                }}
                className={`shrink-0 cursor-pointer rounded-full px-2.5 py-0.5 font-mono text-2xs font-medium transition-colors ${
                  showHidden
                    ? "bg-[var(--surface-active)] text-[var(--ink-primary)]"
                    : "bg-[var(--surface-chip)] text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-secondary)]"
                }`}
              >
                .hidden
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
              aria-label="Folders"
              className="h-[280px] min-h-0 flex-1 space-y-0.5 overflow-x-hidden overflow-y-auto p-1.5"
            >
              {browseLoading && visibleEntries.length === 0 ? (
                <p className="px-3 py-8 text-center text-xs text-[var(--ink-muted)]">
                  Loading folders...
                </p>
              ) : visibleEntries.length === 0 ? (
                <p className="px-3 py-8 text-center text-xs text-[var(--ink-muted)]">
                  {trimmedLocalFilter.length > 0
                    ? "No matching folders."
                    : "No subfolders in this directory."}
                </p>
              ) : (
                visibleEntries.map((entry, index) => {
                  const isSelected = index === clampedLocalIndex;
                  const alreadyAdded = existingWorkspaceRoots.has(
                    stripTrailingSlashes(entry.fullPath),
                  );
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
                            Already added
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
                Showing first 500 folders. Type to filter.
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
                    <span>Open in Files</span>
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
                {addingLocal ? "Adding..." : "Add"}
              </button>
            </div>
          </div>
        ) : null}

        {view === "git-url" ? (
          <div
            className="flex min-h-0 flex-1 flex-col"
            onKeyDown={(event) => {
              if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
                event.preventDefault();
                if (activeCloneSnapshot === null) {
                  void handleStartClone("git-url");
                }
                return;
              }
              if (
                event.key === "Backspace" &&
                event.target instanceof HTMLElement &&
                !event.target.closest("button, a, input, textarea, select")
              ) {
                event.preventDefault();
                setActiveCloneId(null);
                setView("sources");
              }
            }}
          >
            <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--hairline-subtle)] px-4 py-3">
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setActiveCloneId(null);
                    setView("sources");
                  }}
                  aria-label="Back to sources"
                  className="inline-flex cursor-pointer items-center gap-1 rounded-[var(--radius-control)] border border-transparent px-2 py-1 text-xs text-[var(--ink-secondary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
                >
                  <ArrowLeft className="h-3.5 w-3.5" />
                  <span>Sources</span>
                </button>
                <span className="text-[var(--ink-muted)]">/</span>
                <GitLogoIcon size={14} />
                <span className="text-sm font-semibold text-[var(--ink-primary)]">Git URL</span>
              </div>
              <button
                type="button"
                onClick={onClose}
                aria-label="Close add project dialog"
                className="cursor-pointer rounded-[var(--radius-control)] border border-transparent p-1.5 text-[var(--ink-muted)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {activeCloneSnapshot !== null ? (
              renderCloneProgress(activeCloneSnapshot)
            ) : (
              <form
                onSubmit={(event) => {
                  event.preventDefault();
                  void handleStartClone("git-url");
                }}
                className="min-h-0 flex-1 space-y-3.5 overflow-x-hidden overflow-y-auto p-4"
              >
                <div className="space-y-1">
                  <label
                    htmlFor="add-project-git-url"
                    className="block text-2xs font-semibold tracking-wider text-[var(--ink-muted)] uppercase"
                  >
                    Remote URL
                  </label>
                  <input
                    id="add-project-git-url"
                    ref={gitUrlInputRef}
                    type="text"
                    value={remoteUrlInput}
                    onChange={(event) => {
                      const nextUrl = event.target.value;
                      setRemoteUrlInput(nextUrl);
                      if (!cloneDestEdited) {
                        const inferred = inferRepoNameFromRemote(nextUrl);
                        setCloneDestInput(
                          inferred.length > 0 ? deriveDestinationForRepo(inferred) : "",
                        );
                      }
                    }}
                    placeholder="https://github.com/org/repo.git or git@github.com:org/repo.git"
                    className="w-full rounded-[var(--radius-control)] border border-[var(--hairline-strong)] bg-[var(--surface-canvas)] px-3 py-1.5 font-mono text-xs text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:border-[var(--ring-focus)] focus:outline-none"
                  />
                </div>

                <div className="space-y-1">
                  <label
                    htmlFor="add-project-git-dest"
                    className="block text-2xs font-semibold tracking-wider text-[var(--ink-muted)] uppercase"
                  >
                    Destination directory
                  </label>
                  <input
                    id="add-project-git-dest"
                    type="text"
                    value={cloneDestInput}
                    onChange={(event) => {
                      setCloneDestInput(event.target.value);
                      setCloneDestEdited(true);
                    }}
                    placeholder={joinPathDisplay(defaultCloneBase, "repo")}
                    className="w-full rounded-[var(--radius-control)] border border-[var(--hairline-strong)] bg-[var(--surface-canvas)] px-3 py-1.5 font-mono text-xs text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:border-[var(--ring-focus)] focus:outline-none"
                  />
                </div>

                {renderProtocolToggle()}

                {cloneError ? (
                  <p
                    role="alert"
                    className="rounded-[var(--radius-control)] border border-[var(--status-failed)]/35 bg-[var(--status-failed-surface)] px-3 py-1.5 text-xs text-[var(--status-failed)]"
                  >
                    {cloneError}
                  </p>
                ) : null}

                <div className="flex justify-end gap-2 pt-1">
                  <button
                    type="button"
                    onClick={() => setView("sources")}
                    className="cursor-pointer rounded-[var(--radius-control)] px-3 py-1.5 text-xs text-[var(--ink-secondary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
                  >
                    Back
                  </button>
                  <button
                    type="submit"
                    disabled={
                      startingClone ||
                      remoteUrlInput.trim().length === 0 ||
                      cloneDestInput.trim().length === 0
                    }
                    className="cursor-pointer rounded-[var(--radius-control)] bg-[var(--accent-primary)] px-3.5 py-1.5 text-xs font-medium text-[var(--accent-primary-foreground)] shadow-[var(--shadow-cta)] transition-colors hover:bg-[var(--accent-primary-hover)] disabled:opacity-40"
                  >
                    {startingClone ? "Starting clone..." : "Clone"}
                  </button>
                </div>
              </form>
            )}
          </div>
        ) : null}

        {view === "github" ? (
          <div
            className="flex min-h-0 flex-1 flex-col"
            onKeyDown={(event) => {
              if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
                event.preventDefault();
                if (activeCloneSnapshot === null) {
                  if (activeResolvedRepo === null) {
                    void handleLookupGithub();
                  } else {
                    void handleStartClone("github");
                  }
                }
                return;
              }
              if (
                event.key === "Backspace" &&
                event.target instanceof HTMLElement &&
                !event.target.closest("button, a, input, textarea, select")
              ) {
                event.preventDefault();
                lookupSeqRef.current += 1;
                setActiveCloneId(null);
                setView("sources");
              }
            }}
          >
            <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--hairline-subtle)] px-4 py-3">
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => {
                    lookupSeqRef.current += 1;
                    setActiveCloneId(null);
                    setView("sources");
                  }}
                  aria-label="Back to sources"
                  className="inline-flex cursor-pointer items-center gap-1 rounded-[var(--radius-control)] border border-transparent px-2 py-1 text-xs text-[var(--ink-secondary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
                >
                  <ArrowLeft className="h-3.5 w-3.5" />
                  <span>Sources</span>
                </button>
                <span className="text-[var(--ink-muted)]">/</span>
                <GitHubLogoIcon size={14} colored />
                <span className="text-sm font-semibold text-[var(--ink-primary)]">
                  GitHub repository
                </span>
              </div>
              <button
                type="button"
                onClick={onClose}
                aria-label="Close add project dialog"
                className="cursor-pointer rounded-[var(--radius-control)] border border-transparent p-1.5 text-[var(--ink-muted)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {activeCloneSnapshot !== null ? (
              renderCloneProgress(activeCloneSnapshot)
            ) : (
              <form
                onSubmit={(event) => {
                  event.preventDefault();
                  if (activeResolvedRepo === null) {
                    void handleLookupGithub();
                  } else {
                    void handleStartClone("github");
                  }
                }}
                className="min-h-0 flex-1 space-y-3.5 overflow-x-hidden overflow-y-auto p-4"
              >
                <div className="space-y-1">
                  <label
                    htmlFor="add-project-github-repo"
                    className="block text-2xs font-semibold tracking-wider text-[var(--ink-muted)] uppercase"
                  >
                    Repository
                  </label>
                  <div className="flex items-center gap-2">
                    <input
                      id="add-project-github-repo"
                      ref={githubInputRef}
                      type="text"
                      value={githubRepoInput}
                      onChange={(event) => {
                        const nextRepo = event.target.value;
                        latestGithubInputRef.current = nextRepo;
                        lookupSeqRef.current += 1;
                        setGithubRepoInput(nextRepo);
                        setResolvedRepo(null);
                        setLookingUpRepo(false);
                        setCloneError(null);
                        if (!cloneDestEdited) {
                          const inferred = inferRepoNameFromRemote(nextRepo);
                          setCloneDestInput(
                            inferred.length > 0 ? deriveDestinationForRepo(inferred) : "",
                          );
                        }
                      }}
                      placeholder="owner/repo"
                      className="min-w-0 flex-1 rounded-[var(--radius-control)] border border-[var(--hairline-strong)] bg-[var(--surface-canvas)] px-3 py-1.5 font-mono text-xs text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:border-[var(--ring-focus)] focus:outline-none"
                    />
                    <button
                      type="button"
                      disabled={lookingUpRepo || githubRepoInput.trim().length === 0}
                      onClick={() => void handleLookupGithub()}
                      className="shrink-0 cursor-pointer rounded-[var(--radius-control)] border border-[var(--hairline-strong)] bg-[var(--surface-elevated)] px-3 py-1.5 text-xs font-medium text-[var(--ink-primary)] transition-colors hover:border-[var(--ink-secondary)] disabled:opacity-40"
                    >
                      {lookingUpRepo ? "Looking up..." : "Look up"}
                    </button>
                  </div>
                </div>

                {activeResolvedRepo !== null ? (
                  <div className="space-y-3">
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

                    <div className="space-y-1">
                      <label
                        htmlFor="add-project-github-dest"
                        className="block text-2xs font-semibold tracking-wider text-[var(--ink-muted)] uppercase"
                      >
                        Destination directory
                      </label>
                      <input
                        id="add-project-github-dest"
                        type="text"
                        value={cloneDestInput}
                        onChange={(event) => {
                          setCloneDestInput(event.target.value);
                          setCloneDestEdited(true);
                        }}
                        placeholder={joinPathDisplay(defaultCloneBase, "repo")}
                        className="w-full rounded-[var(--radius-control)] border border-[var(--hairline-strong)] bg-[var(--surface-canvas)] px-3 py-1.5 font-mono text-xs text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:border-[var(--ring-focus)] focus:outline-none"
                      />
                    </div>

                    {renderProtocolToggle()}
                  </div>
                ) : null}

                {cloneError ? (
                  <p
                    role="alert"
                    className="rounded-[var(--radius-control)] border border-[var(--status-failed)]/35 bg-[var(--status-failed-surface)] px-3 py-1.5 text-xs text-[var(--status-failed)]"
                  >
                    {cloneError}
                  </p>
                ) : null}

                <div className="flex justify-end gap-2 pt-1">
                  <button
                    type="button"
                    onClick={() => {
                      lookupSeqRef.current += 1;
                      setView("sources");
                    }}
                    className="cursor-pointer rounded-[var(--radius-control)] px-3 py-1.5 text-xs text-[var(--ink-secondary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
                  >
                    Back
                  </button>
                  {activeResolvedRepo !== null ? (
                    <button
                      type="submit"
                      disabled={startingClone || cloneDestInput.trim().length === 0}
                      className="cursor-pointer rounded-[var(--radius-control)] bg-[var(--accent-primary)] px-3.5 py-1.5 text-xs font-medium text-[var(--accent-primary-foreground)] shadow-[var(--shadow-cta)] transition-colors hover:bg-[var(--accent-primary-hover)] disabled:opacity-40"
                    >
                      {startingClone ? "Starting clone..." : "Clone"}
                    </button>
                  ) : null}
                </div>
              </form>
            )}
          </div>
        ) : null}

        <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-t border-[var(--hairline-subtle)] bg-[var(--surface-panel)] px-3.5 py-2 text-2xs text-[var(--ink-muted)]">
          {footerHints.map((hint) => (
            <span key={`${hint.keycap}:${hint.label}`} className="inline-flex items-center gap-1">
              <kbd className="cockpit-kbd">{hint.keycap}</kbd>
              <span>{hint.label}</span>
            </span>
          ))}
        </div>
      </div>
    </div>
  );
}

export function AddProjectModal({ open, onClose, onProjectCreated }: AddProjectModalProps) {
  if (!open) return null;
  return <AddProjectModalDialog onClose={onClose} onProjectCreated={onProjectCreated} />;
}
