import "../styles/night-panes.css";
import { hudSelectOwnsEscape } from "./hudSelectModel.ts";
import { HudSelect } from "./HudSelect.tsx";
import type {
  WireModelSelection,
  WireOrchestrationV2ThreadLaunchWorkspaceStrategy,
  WireProviderInteractionMode,
  WireRuntimeMode,
  WireVcsRef,
} from "@hobotnica/contracts/cockpitWireTypes";
import { FolderGit2, GitBranch, PanelLeft, PanelLeftOpen } from "lucide-react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from "react";

import { useT } from "../i18n/index.ts";
import { formatRelativeAge } from "../state/cockpitHelpers.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import { NEW_THREAD_DRAFT_KEY } from "../state/store/pendingLaunch.ts";
import type { DraftLaunchSource } from "../state/store/types.ts";
import { pickDefaultModelSelection } from "../state/modelSelection.ts";
import {
  DEFAULT_INTERACTION_MODE,
  resolveEffectiveDefaultRuntimeMode,
} from "../state/providerOptions.ts";
import {
  isListedOrchestratorThread,
  resolveThreadCardStatus,
  selectGlobalNeedsYouCount,
  type ThreadCardStatusKind,
} from "../state/shellReducer.ts";
import { useViewportClampX } from "../state/useViewportClampX.ts";
import { Composer, type ComposerSubmitPayload } from "./Composer.tsx";
import { ProjectSwitcher, shortenHomePath } from "./ProjectSwitcher.tsx";
import { WorktreeSetupStrip } from "./WorktreeSetupStrip.tsx";

export interface NewThreadDraftProps {
  readonly preferredProjectId: string | null;
  readonly preferredProjectNonce?: number | undefined;
  readonly composerTextareaRef: RefObject<HTMLTextAreaElement | null>;
  readonly showNavToggle?: boolean | undefined;
  readonly isSidebarCollapsed?: boolean | undefined;
  readonly onOpenNav?: (() => void) | undefined;
  readonly modelPickerOpenNonce?: number | undefined;
}

const RECENT_THREAD_STATUS_DOT_COLOR: Readonly<Record<ThreadCardStatusKind, string>> = {
  approval: "var(--status-needs-you)",
  input: "var(--status-input)",
  paused: "var(--status-needs-you)",
  preparing: "var(--status-working)",
  goal: "var(--status-working)",
  working: "var(--status-working)",
  waiting: "var(--status-working)",
  limited: "var(--status-needs-you)",
  failed: "var(--status-failed)",
  done: "var(--status-success)",
  idle: "var(--ink-faint)",
};

type WorkspaceChoiceKind = "root" | "worktree" | "existing_worktree";

type ProjectOverride =
  | { readonly navKey: string; readonly kind: "project"; readonly projectId: string }
  | { readonly navKey: string; readonly kind: "scratch" };

interface WorkspaceDraftOverrides {
  readonly projectKey: string;
  readonly kind?: WorkspaceChoiceKind | undefined;
  readonly baseRef: string;
  readonly customBranch: string;
  readonly startFromOrigin?: boolean | undefined;
  readonly existingWorktreePath: string;
}

const EMPTY_WORKSPACE_OVERRIDES: WorkspaceDraftOverrides = {
  projectKey: "",
  baseRef: "",
  customBranch: "",
  existingWorktreePath: "",
};

const MAX_RECENT_THREADS = 3;

function normalizePathForMatch(value: string): string {
  return value.trim().replace(/[\\/]+$/u, "");
}

function resolveDefaultWorktreeBaseRef(
  resolvedRefs: ReadonlyArray<WireVcsRef>,
  startFromOrigin: boolean,
): string {
  return (
    (startFromOrigin
      ? resolvedRefs.find((ref) => ref.isDefault && ref.isRemote)?.name
      : resolvedRefs.find((ref) => ref.isDefault && !ref.isRemote)?.name) ??
    resolvedRefs.find((ref) => ref.isDefault)?.name ??
    resolvedRefs[0]?.name ??
    ""
  );
}

export function NewThreadDraft({
  preferredProjectId,
  preferredProjectNonce,
  composerTextareaRef,
  showNavToggle = false,
  isSidebarCollapsed = false,
  onOpenNav,
  modelPickerOpenNonce,
}: NewThreadDraftProps) {
  const t = useT("composer");
  const shell = useCockpitStore((state) => state.shell);
  const projectsById = shell.projectsById;
  const threadsById = shell.threadsById;
  const providers = useCockpitStore((state) => state.providers);
  const settings = useCockpitStore((state) => state.settings);
  const scratchWorkspaceRoot = useCockpitStore(
    (state) => state.serverConfig.config?.scratchWorkspaceRoot ?? null,
  );
  const selectedProjectFilterId = useCockpitStore((state) => state.selectedProjectFilterId);
  const worktreeSetupByThreadId = useCockpitStore((state) => state.worktreeSetupByThreadId);
  const launchThread = useCockpitStore((state) => state.launchThread);
  const listVcsRefs = useCockpitStore((state) => state.listVcsRefs);
  const ensureScratchProject = useCockpitStore((state) => state.ensureScratchProject);
  const openAddProjectModal = useCockpitStore((state) => state.openAddProjectModal);
  const openSettingsModal = useCockpitStore((state) => state.openSettingsModal);
  const selectThread = useCockpitStore((state) => state.selectThread);
  const setAttentionInboxOpen = useCockpitStore((state) => state.setAttentionInboxOpen);

  const globalNeedsYouCount = useMemo(() => selectGlobalNeedsYouCount(shell), [shell]);

  const projects = useMemo(
    () =>
      Object.values(projectsById)
        .filter((project) => project.archivedAt == null)
        .toSorted((left, right) => left.title.localeCompare(right.title)),
    [projectsById],
  );

  const scratchProjectId = useMemo(() => {
    if (!scratchWorkspaceRoot) return null;
    const normalizedScratch = normalizePathForMatch(scratchWorkspaceRoot);
    if (normalizedScratch.length === 0) return null;
    return (
      projects.find((project) => normalizePathForMatch(project.workspaceRoot) === normalizedScratch)
        ?.id ?? null
    );
  }, [projects, scratchWorkspaceRoot]);

  const nonScratchProjects = useMemo(
    () =>
      scratchProjectId === null
        ? projects
        : projects.filter((project) => project.id !== scratchProjectId),
    [projects, scratchProjectId],
  );

  // Key local project overrides against both project id and nav nonce so A->C->B->A never revives C.
  const navSelectionKey = `${preferredProjectId ?? ""}:${preferredProjectNonce ?? 0}`;
  const [lastNavSelectionKey, setLastNavSelectionKey] = useState(navSelectionKey);
  const [projectOverride, setProjectOverride] = useState<ProjectOverride | null>(null);
  if (lastNavSelectionKey !== navSelectionKey) {
    setLastNavSelectionKey(navSelectionKey);
    if (projectOverride !== null) {
      setProjectOverride(null);
    }
  }
  const activeProjectOverride =
    projectOverride !== null && projectOverride.navKey === navSelectionKey ? projectOverride : null;

  const effectiveProject = useMemo(() => {
    if (activeProjectOverride?.kind === "scratch") {
      return scratchProjectId !== null ? (projectsById[scratchProjectId] ?? null) : null;
    }
    const candidateId =
      activeProjectOverride?.kind === "project"
        ? activeProjectOverride.projectId
        : (preferredProjectId ?? selectedProjectFilterId);
    if (candidateId !== null) {
      const matched = projectsById[candidateId];
      if (matched && matched.archivedAt == null) return matched;
    }
    return nonScratchProjects[0] ?? projects[0] ?? null;
  }, [
    activeProjectOverride,
    nonScratchProjects,
    preferredProjectId,
    projects,
    projectsById,
    scratchProjectId,
    selectedProjectFilterId,
  ]);

  const effectiveProjectId =
    activeProjectOverride?.kind === "scratch" ? scratchProjectId : (effectiveProject?.id ?? null);
  const draftTargetRef = useRef<
    { readonly projectId: string | null; readonly navKey: string } | undefined
  >(undefined);
  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- registers the visible draft project for asynchronous launch acknowledgements
  useLayoutEffect(() => {
    const { setNewThreadDraftProjectId } = useCockpitStore.getState();
    draftTargetRef.current = { projectId: effectiveProjectId, navKey: navSelectionKey };
    setNewThreadDraftProjectId(effectiveProjectId);
    return () => {
      draftTargetRef.current = undefined;
      // Preserve the project for receipts arriving while a draft is hidden or offscreen.
    };
  }, [effectiveProjectId, navSelectionKey]);
  const workspaceProjectKey = effectiveProject?.id ?? "__scratch__";

  const projectOverrides =
    effectiveProject !== null
      ? settings?.projectSettingsOverrides?.[effectiveProject.id]
      : undefined;

  const defaultWorkspaceKind: WorkspaceChoiceKind =
    (projectOverrides?.defaultThreadEnvMode ??
      effectiveProject?.defaultThreadEnvMode ??
      settings?.defaultThreadEnvMode) === "worktree"
      ? "worktree"
      : "root";
  const defaultStartFromOrigin =
    projectOverrides?.newWorktreesStartFromOrigin ?? settings?.newWorktreesStartFromOrigin ?? true;

  const [refsState, setRefsState] = useState<{
    readonly root: string;
    readonly refs: ReadonlyArray<WireVcsRef>;
  } | null>(null);
  const refs =
    effectiveProject?.workspaceRoot && refsState?.root === effectiveProject.workspaceRoot
      ? refsState.refs
      : [];

  const [lastWorkspaceProjectKey, setLastWorkspaceProjectKey] = useState(workspaceProjectKey);
  const [workspaceConfigState, setWorkspaceConfigState] =
    useState<WorkspaceDraftOverrides>(EMPTY_WORKSPACE_OVERRIDES);
  if (lastWorkspaceProjectKey !== workspaceProjectKey) {
    setLastWorkspaceProjectKey(workspaceProjectKey);
    if (workspaceConfigState !== EMPTY_WORKSPACE_OVERRIDES) {
      setWorkspaceConfigState(EMPTY_WORKSPACE_OVERRIDES);
    }
  }
  const activeWorkspaceOverrides =
    workspaceConfigState.projectKey === workspaceProjectKey
      ? workspaceConfigState
      : { ...EMPTY_WORKSPACE_OVERRIDES, projectKey: workspaceProjectKey };
  const effectiveStartFromOrigin =
    activeWorkspaceOverrides.startFromOrigin ?? defaultStartFromOrigin;
  const defaultBaseRef = resolveDefaultWorktreeBaseRef(refs, effectiveStartFromOrigin);
  const defaultExistingWorktreePath =
    refs.find((ref) => ref.worktreePath !== null)?.worktreePath ?? "";
  const workspaceConfig = {
    projectKey: workspaceProjectKey,
    kind: activeWorkspaceOverrides.kind ?? defaultWorkspaceKind,
    baseRef: activeWorkspaceOverrides.baseRef || defaultBaseRef,
    customBranch: activeWorkspaceOverrides.customBranch,
    startFromOrigin: effectiveStartFromOrigin,
    existingWorktreePath:
      activeWorkspaceOverrides.existingWorktreePath || defaultExistingWorktreePath,
  };

  const updateWorkspaceConfig = (patch: Partial<Omit<WorkspaceDraftOverrides, "projectKey">>) => {
    setWorkspaceConfigState((prev) => {
      const base =
        prev.projectKey === workspaceProjectKey
          ? prev
          : { ...EMPTY_WORKSPACE_OVERRIDES, projectKey: workspaceProjectKey };
      return { ...base, ...patch, projectKey: workspaceProjectKey };
    });
  };

  const [workspaceFetchSeq, setWorkspaceFetchSeq] = useState(0);
  const [settledRefsFetchKey, setSettledRefsFetchKey] = useState<string | null>(null);

  const [modelSelectionOverride, setModelSelectionOverride] = useState<WireModelSelection | null>(
    null,
  );
  const [interactionModeOverride, setInteractionModeOverride] =
    useState<WireProviderInteractionMode | null>(null);
  // Keep null until user explicitly picks a runtime mode so late-arriving settings apply cleanly.
  const [runtimeModeOverride, setRuntimeModeOverride] = useState<WireRuntimeMode | null>(null);

  const [workspaceMenuOpen, setWorkspaceMenuOpen] = useState(false);
  const [workspaceFlipUp, setWorkspaceFlipUp] = useState(false);
  const [launchError, setLaunchError] = useState<string | null>(null);
  const launchingThreadId = useCockpitStore((state) => state.launchingThreadId);
  const workspaceMenuRef = useRef<HTMLDivElement | null>(null);
  const workspaceTriggerRef = useRef<HTMLButtonElement | null>(null);
  const workspacePopoverRef = useRef<HTMLDivElement | null>(null);
  const lastFocusedNonceRef = useRef(0);

  const workspaceShiftX = useViewportClampX(
    workspaceMenuOpen,
    workspacePopoverRef,
    8,
    workspaceConfig.kind,
  );

  const measureWorkspaceFlipUp = useCallback((): boolean => {
    const trigger = workspaceTriggerRef.current;
    const viewportHeight = globalThis.window?.innerHeight;
    if (!trigger || !Number.isFinite(viewportHeight) || viewportHeight <= 0) return false;
    const rect = trigger.getBoundingClientRect();
    const spaceBelow = viewportHeight - rect.bottom;
    const spaceAbove = rect.top;
    return spaceBelow < 280 && spaceAbove > spaceBelow;
  }, []);

  useEffect(() => {
    if (!workspaceMenuOpen) return;
    const handleResize = () => {
      setWorkspaceFlipUp(measureWorkspaceFlipUp());
    };
    globalThis.window?.addEventListener("resize", handleResize);
    return () => {
      globalThis.window?.removeEventListener("resize", handleResize);
    };
  }, [measureWorkspaceFlipUp, workspaceMenuOpen]);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- focuses composer textarea once per explicit draft-start nonce even after a delayed lazy chunk mount
  useEffect(() => {
    const nonce = preferredProjectNonce ?? 0;
    if (nonce <= 0 || nonce === lastFocusedNonceRef.current) return;
    lastFocusedNonceRef.current = nonce;
    composerTextareaRef.current?.focus();
  }, [composerTextareaRef, preferredProjectNonce]);

  const settingsLoading = settings === null;
  const projectDefaultModelSelection =
    projectOverrides?.defaultModelSelection ?? effectiveProject?.defaultModelSelection ?? null;

  const effectiveModelSelection = useMemo(
    () =>
      modelSelectionOverride ??
      pickDefaultModelSelection(providers, settings, projectDefaultModelSelection),
    [modelSelectionOverride, projectDefaultModelSelection, providers, settings],
  );

  // A project-file default resolves on the server, so launch omits the mode unless picked or saved.
  const launchInteractionMode = interactionModeOverride ?? projectOverrides?.defaultInteractionMode;
  const interactionMode =
    launchInteractionMode ??
    effectiveProject?.fileDefaultInteractionMode ??
    settings?.defaultInteractionMode ??
    DEFAULT_INTERACTION_MODE;

  const effectiveRuntimeMode = useMemo(
    () =>
      runtimeModeOverride ??
      resolveEffectiveDefaultRuntimeMode({
        projectDefaultRuntimeMode: projectOverrides?.defaultRuntimeMode,
        settingsDefaultRuntimeMode: settings?.defaultRuntimeMode,
      }),
    [projectOverrides?.defaultRuntimeMode, runtimeModeOverride, settings?.defaultRuntimeMode],
  );

  const recentProjectThreads = useMemo(() => {
    if (!effectiveProject) return [];
    return Object.values(threadsById)
      .filter(
        (thread) => thread.projectId === effectiveProject.id && isListedOrchestratorThread(thread),
      )
      .toSorted((left, right) => right.updatedAt.localeCompare(left.updatedAt))
      .slice(0, MAX_RECENT_THREADS);
  }, [effectiveProject, threadsById]);

  const activeRefsFetchKey =
    (workspaceMenuOpen || workspaceConfig.kind === "worktree") && effectiveProject?.workspaceRoot
      ? `${effectiveProject.workspaceRoot}#${workspaceFetchSeq}`
      : null;
  const loadingRefs = activeRefsFetchKey !== null && settledRefsFetchKey !== activeRefsFetchKey;

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- loads Git refs/worktrees for the selected project when workspace menu is opened or worktree strategy is active
  useEffect(() => {
    const root = effectiveProject?.workspaceRoot;
    if (!root || activeRefsFetchKey === null) return;
    let cancelled = false;
    void listVcsRefs(root, { includeMatchingRemoteRefs: true, limit: 60 })
      .then((result) => {
        if (cancelled) return;
        setRefsState({ root, refs: result.refs });
      })
      .catch(() => {
        if (!cancelled) {
          setRefsState((prev) => (prev?.root === root ? prev : null));
        }
      })
      .finally(() => {
        if (!cancelled) {
          setSettledRefsFetchKey(activeRefsFetchKey);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [activeRefsFetchKey, effectiveProject?.workspaceRoot, listVcsRefs]);

  useEffect(() => {
    if (!workspaceMenuOpen) return;
    const handleMouseDown = (event: MouseEvent) => {
      if (workspaceMenuRef.current && !workspaceMenuRef.current.contains(event.target as Node)) {
        setWorkspaceMenuOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !hudSelectOwnsEscape(event.target)) {
        event.preventDefault();
        event.stopPropagation();
        setWorkspaceMenuOpen(false);
        workspaceTriggerRef.current?.focus();
      }
    };
    globalThis.document?.addEventListener("mousedown", handleMouseDown);
    globalThis.window?.addEventListener("keydown", handleKeyDown, true);
    return () => {
      globalThis.document?.removeEventListener("mousedown", handleMouseDown);
      globalThis.window?.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [workspaceMenuOpen]);

  const existingWorktrees = useMemo(() => refs.filter((ref) => ref.worktreePath !== null), [refs]);

  const missingExistingWorktree =
    workspaceConfig.kind === "existing_worktree" &&
    workspaceConfig.existingWorktreePath.trim().length === 0;

  const buildWorkspaceStrategy = (
    resolvedRefs: ReadonlyArray<WireVcsRef> = refs,
  ): WireOrchestrationV2ThreadLaunchWorkspaceStrategy | null => {
    if (workspaceConfig.kind === "worktree") {
      const resolvedBase =
        activeWorkspaceOverrides.baseRef.trim() ||
        resolveDefaultWorktreeBaseRef(resolvedRefs, workspaceConfig.startFromOrigin) ||
        "main";
      const trimmedBranch = workspaceConfig.customBranch.trim();
      return {
        type: "worktree",
        baseRef: resolvedBase,
        ...(trimmedBranch.length > 0 ? { branch: trimmedBranch } : {}),
        startFromOrigin: workspaceConfig.startFromOrigin,
      };
    }
    if (workspaceConfig.kind === "existing_worktree") {
      const trimmedPath = workspaceConfig.existingWorktreePath.trim();
      if (trimmedPath.length === 0) return null;
      const matched = resolvedRefs.find((ref) => ref.worktreePath === trimmedPath);
      return {
        type: "existing_worktree",
        worktreePath: trimmedPath,
        ...(matched ? { branch: matched.name } : {}),
      };
    }
    return { type: "root" };
  };

  const handleSelectProject = (projectId: string | null) => {
    setLaunchError(null);
    setWorkspaceMenuOpen(false);
    if (projectId === null || (scratchProjectId !== null && projectId === scratchProjectId)) {
      setProjectOverride({ navKey: navSelectionKey, kind: "scratch" });
      return;
    }
    setProjectOverride({ navKey: navSelectionKey, kind: "project", projectId });
  };

  const handleLaunchSubmit = async (payload: ComposerSubmitPayload) => {
    if (useCockpitStore.getState().launchingThreadId !== null) {
      throw new Error(t("A thread launch is already in progress."));
    }
    if (settingsLoading) {
      setLaunchError(t("Loading workspace settings..."));
      return;
    }
    if (!payload.modelSelection) {
      setLaunchError(t("Select a configured provider and model first."));
      return;
    }
    // Bind the launch to this draft before any await, so edits or project switches never re-route it.
    const submitted = useCockpitStore.getState().draftsByThreadId[NEW_THREAD_DRAFT_KEY];
    const draftSource: DraftLaunchSource = {
      draft: {
        text: submitted?.text.trim() === payload.text ? submitted.text : payload.text,
        attachmentIds: payload.attachments.map(({ id }) => id),
      },
    };
    let launchRefs = refs;
    if (
      workspaceConfig.kind === "worktree" &&
      activeWorkspaceOverrides.baseRef.trim().length === 0 &&
      effectiveProject?.workspaceRoot &&
      refsState?.root !== effectiveProject.workspaceRoot
    ) {
      try {
        const result = await listVcsRefs(effectiveProject.workspaceRoot, {
          includeMatchingRemoteRefs: true,
          limit: 60,
        });
        launchRefs = result.refs;
        setRefsState({ root: effectiveProject.workspaceRoot, refs: result.refs });
      } catch {
        launchRefs = [];
      }
    }
    const workspaceStrategy = buildWorkspaceStrategy(launchRefs);
    if (workspaceStrategy === null) {
      setLaunchError(t("Select an existing worktree or switch workspace strategy."));
      return;
    }
    setLaunchError(null);

    let projectId = effectiveProject?.id ?? null;
    if (projectId === null) {
      const scratch = await ensureScratchProject();
      projectId = scratch.projectId;
      const target = draftTargetRef.current;
      // Only a draft still on the uncreated Scratch workspace adopts it; a later choice stands.
      if (target?.projectId === null) {
        useCockpitStore.getState().setNewThreadDraftProjectId(projectId);
        if (target.navKey === navSelectionKey) {
          setProjectOverride({ navKey: navSelectionKey, kind: "scratch" });
        }
      }
    }

    const firstLine = payload.text.split("\n")[0]?.trim() ?? "";
    const title = firstLine.slice(0, 72) || "New thread";

    try {
      await launchThread(
        {
          creationSource: "web",
          projectId,
          title,
          generateTitle: true,
          modelSelection: payload.modelSelection,
          selectionSource: modelSelectionOverride === null ? "default" : "explicit",
          runtimeMode: effectiveRuntimeMode,
          ...(launchInteractionMode === undefined
            ? {}
            : { interactionMode: launchInteractionMode }),
          workspaceStrategy,
          initialMessage: {
            text: payload.text,
            attachments: payload.attachments,
            ...(payload.suppressedRosterIds
              ? { suppressedRosterIds: payload.suppressedRosterIds }
              : {}),
          },
        },
        draftSource,
      );
    } catch (error) {
      setLaunchError(error instanceof Error ? error.message : String(error));
      throw error;
    }
  };

  const activeSetupSnapshot =
    launchingThreadId !== null ? (worktreeSetupByThreadId[launchingThreadId] ?? null) : null;

  const workspaceChipLabel =
    workspaceConfig.kind === "root"
      ? t("Project root")
      : workspaceConfig.kind === "worktree"
        ? t("Worktree · {target}", {
            target:
              workspaceConfig.customBranch.trim() || workspaceConfig.baseRef || t("new branch"),
          })
        : t("Worktree · {target}", {
            target: workspaceConfig.existingWorktreePath.split(/[\\/]/u).at(-1) || t("existing"),
          });

  const shortenedWorkspaceRoot = effectiveProject
    ? shortenHomePath(effectiveProject.workspaceRoot)
    : null;

  const noConfiguredProvider = !settingsLoading && effectiveModelSelection === null;

  return (
    <div className="flex h-full min-h-0 flex-col bg-[var(--surface-canvas)]">
      {showNavToggle ? (
        <header className="flex h-[var(--topbar-height)] shrink-0 items-center gap-1.5 px-3.5">
          <button
            type="button"
            onClick={onOpenNav}
            aria-label={t("Open navigation")}
            className="inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-[var(--radius-control)] border border-transparent text-[var(--ink-muted)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
          >
            {isSidebarCollapsed ? (
              <PanelLeftOpen className="h-4 w-4" aria-hidden="true" />
            ) : (
              <PanelLeft className="h-4 w-4" aria-hidden="true" />
            )}
          </button>
          {globalNeedsYouCount > 0 ? (
            <button
              type="button"
              onClick={() => setAttentionInboxOpen(true)}
              data-collapsed-needs-you-badge="true"
              aria-label={t("Open Attention Inbox ({count})", { count: globalNeedsYouCount })}
              className="tabular-nums inline-flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded-full bg-[var(--status-needs-you-surface)] px-2 font-mono text-2xs font-medium text-[var(--status-needs-you)] hover:bg-[var(--status-needs-you)]/20"
            >
              <span
                aria-hidden="true"
                className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--status-needs-you)]"
              />
              <span>{globalNeedsYouCount}</span>
            </button>
          ) : null}
        </header>
      ) : null}

      {launchingThreadId && activeSetupSnapshot ? (
        <WorktreeSetupStrip
          threadId={launchingThreadId}
          snapshot={activeSetupSnapshot}
          retryableRun={null}
        />
      ) : null}

      <div className="flex min-h-0 flex-1 flex-col items-center justify-center overflow-x-hidden overflow-y-auto scrollbar-gutter-both py-8">
        <div className="w-full space-y-5">
          <div className="mx-auto w-full max-w-[var(--stream-measure)] space-y-3 px-4 text-center">
            {effectiveProject ? (
              <div className="flex flex-wrap items-baseline justify-center gap-x-1.5 gap-y-1 text-2xl font-normal tracking-tight text-[var(--ink-primary)]">
                <h2 className="text-2xl font-normal tracking-tight text-[var(--ink-primary)]">
                  {t("What should we build in")}
                </h2>
                <span className="inline-flex items-baseline">
                  <ProjectSwitcher
                    mode="draft"
                    variant="inline-hero"
                    projects={projects}
                    selectedProjectId={effectiveProjectId}
                    scratchProjectId={scratchProjectId}
                    onSelectProject={handleSelectProject}
                    onAddProject={openAddProjectModal}
                  />
                  <span aria-hidden="true">?</span>
                </span>
              </div>
            ) : (
              <div className="space-y-2">
                <h2 className="text-2xl font-normal tracking-tight text-[var(--ink-primary)]">
                  {t("What should we work on?")}
                </h2>
                <div className="flex items-center justify-center gap-2 text-xs text-[var(--ink-muted)]">
                  <ProjectSwitcher
                    mode="draft"
                    variant="inline-hero"
                    projects={projects}
                    selectedProjectId={effectiveProjectId}
                    scratchProjectId={scratchProjectId}
                    onSelectProject={handleSelectProject}
                    onAddProject={openAddProjectModal}
                  />
                  <span>{t("· Scratch workspace")}</span>
                </div>
              </div>
            )}

            {settingsLoading ? (
              <p role="status" className="text-xs text-[var(--ink-muted)]">
                {t("Loading workspace settings...")}
              </p>
            ) : null}

            {noConfiguredProvider ? (
              <div
                role="status"
                data-no-provider-banner="true"
                className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--radius-shell)] border border-[var(--status-needs-you)]/35 bg-[var(--status-needs-you-surface)] px-3.5 py-2.5 text-left text-xs text-[var(--ink-primary)]"
              >
                <span className="min-w-0 text-[var(--status-needs-you)]">
                  {t("No configured model provider is enabled yet.")}
                </span>
                <button
                  type="button"
                  onClick={() => openSettingsModal("providers")}
                  className="shrink-0 cursor-pointer rounded-[var(--radius-control)] border border-[var(--hairline-strong)] bg-[var(--surface-elevated)] px-2.5 py-1 text-xs font-medium text-[var(--ink-primary)] hover:border-[var(--ink-secondary)]"
                >
                  {t("Configure Provider in Settings")}
                </button>
              </div>
            ) : null}

            {missingExistingWorktree ? (
              <p
                role="alert"
                className="rounded-[var(--radius-shell)] border border-[var(--status-needs-you)]/35 bg-[var(--status-needs-you-surface)] px-3 py-2 text-left text-xs text-[var(--status-needs-you)]"
              >
                {t("Select an existing worktree or switch workspace strategy.")}
              </p>
            ) : null}

            {launchError ? (
              <p
                role="alert"
                className="rounded-[var(--radius-shell)] border border-[var(--status-failed)]/40 bg-[var(--status-failed-surface)] px-3 py-2 text-left text-xs text-[var(--status-failed)]"
              >
                {launchError}
              </p>
            ) : null}
          </div>

          <div>
            <Composer
              draftKey={NEW_THREAD_DRAFT_KEY}
              threadId={null}
              providers={providers}
              modelSelection={effectiveModelSelection}
              runtimeMode={effectiveRuntimeMode}
              interactionMode={interactionMode}
              cwd={effectiveProject?.workspaceRoot ?? null}
              projectId={effectiveProjectId}
              hasActiveRun={false}
              canSubmit={
                effectiveModelSelection !== null &&
                !missingExistingWorktree &&
                !settingsLoading &&
                launchingThreadId === null
              }
              showPermissionsPill={true}
              compactBottomSpacing
              placeholder={t("Ask anything · / commands · paste or drop image")}
              textareaRef={composerTextareaRef}
              modelPickerOpenNonce={modelPickerOpenNonce}
              onChangeModelSelection={setModelSelectionOverride}
              onChangeRuntimeMode={setRuntimeModeOverride}
              onChangeInteractionMode={setInteractionModeOverride}
              onSubmitMessage={handleLaunchSubmit}
              clearDraftOnSubmit={false}
            />

            <div className="mx-auto -mt-1 w-full max-w-[var(--stream-measure)] px-4 pb-3.5">
              <div
                data-draft-composer-footer="true"
                className="mx-3 flex min-w-0 items-center gap-1.5 rounded-b-[var(--radius-card)] border border-t-0 border-[var(--hairline-subtle)] bg-[var(--surface-panel)]/60 px-1.5 py-0.5 text-xs text-[var(--ink-muted)]"
              >
                <div ref={workspaceMenuRef} className="relative shrink-0">
                  <button
                    ref={workspaceTriggerRef}
                    type="button"
                    onClick={() => {
                      const opening = !workspaceMenuOpen;
                      setWorkspaceFlipUp(opening ? measureWorkspaceFlipUp() : false);
                      setWorkspaceMenuOpen(opening);
                      if (opening) {
                        setWorkspaceFetchSeq((prev) => prev + 1);
                      }
                    }}
                    aria-expanded={workspaceMenuOpen}
                    className={`inline-flex h-6 cursor-pointer items-center gap-1.5 rounded-[var(--radius-control)] border border-transparent px-2 text-xs font-medium transition-colors ${
                      workspaceMenuOpen
                        ? "bg-[var(--surface-active)] text-[var(--ink-primary)]"
                        : "text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
                    }`}
                  >
                    {workspaceConfig.kind === "root" ? (
                      <GitBranch className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                    ) : (
                      <FolderGit2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                    )}
                    <span className="max-w-[220px] truncate">{workspaceChipLabel}</span>
                  </button>

                  {workspaceMenuOpen ? (
                    <div
                      ref={workspacePopoverRef}
                      role="dialog"
                      aria-label={t("Workspace strategy")}
                      style={
                        workspaceShiftX !== 0
                          ? { transform: `translateX(${workspaceShiftX}px)` }
                          : undefined
                      }
                      className={`absolute left-0 z-[var(--z-popover)] w-80 max-w-[calc(100vw-24px)] space-y-3 rounded-[var(--radius-shell)] border border-[var(--hairline-strong)] bg-[var(--surface-popover)] p-3 text-xs shadow-[var(--shadow-popover)] ${
                        workspaceFlipUp ? "bottom-full mb-1.5" : "top-full mt-1.5"
                      }`}
                    >
                      <div className="grid grid-cols-3 gap-1 rounded-[var(--radius-card)] bg-[var(--surface-subtle)] p-0.5">
                        {(
                          [
                            { id: "root", label: "Project root" },
                            { id: "worktree", label: "New worktree" },
                            { id: "existing_worktree", label: "Existing" },
                          ] as const
                        ).map((opt) => (
                          <button
                            key={opt.id}
                            type="button"
                            onClick={() => {
                              setLaunchError(null);
                              updateWorkspaceConfig({ kind: opt.id });
                            }}
                            className={`cursor-pointer rounded-[var(--radius-control)] py-1 text-2xs font-medium transition-colors ${
                              workspaceConfig.kind === opt.id
                                ? "bg-[var(--surface-elevated)] text-[var(--ink-primary)]"
                                : "text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
                            }`}
                          >
                            {t(opt.label)}
                          </button>
                        ))}
                      </div>

                      {workspaceConfig.kind === "worktree" ? (
                        <div className="space-y-2.5">
                          <div className="space-y-1">
                            <label
                              htmlFor="draft-base-ref"
                              className="block text-2xs font-semibold tracking-wider text-[var(--ink-muted)] uppercase"
                            >
                              {t("Base branch / ref")}
                              {loadingRefs ? ` ${t("(loading...)")}` : ""}
                            </label>
                            {refs.length > 0 ? (
                              <HudSelect
                                mono
                                id="draft-base-ref"
                                value={workspaceConfig.baseRef}
                                onChange={(event) =>
                                  updateWorkspaceConfig({ baseRef: event.target.value })
                                }
                                className="w-full"
                              >
                                {refs.map((ref) => (
                                  <option
                                    key={`${ref.remoteName ?? "local"}:${ref.name}`}
                                    value={ref.name}
                                  >
                                    {ref.name}
                                    {ref.isDefault ? ` ${t("(default)")}` : ""}
                                  </option>
                                ))}
                              </HudSelect>
                            ) : (
                              <input
                                id="draft-base-ref"
                                type="text"
                                value={workspaceConfig.baseRef}
                                onChange={(event) =>
                                  updateWorkspaceConfig({ baseRef: event.target.value })
                                }
                                placeholder="origin/main"
                                className="w-full rounded-[var(--radius-card)] border border-[var(--hairline-strong)] bg-[var(--surface-canvas)] px-2.5 py-1.5 font-mono text-2xs text-[var(--ink-primary)] focus:border-[var(--ring-focus)] focus:outline-none"
                              />
                            )}
                          </div>

                          <div className="space-y-1">
                            <label
                              htmlFor="draft-custom-branch"
                              className="block text-2xs font-semibold tracking-wider text-[var(--ink-muted)] uppercase"
                            >
                              {t("Branch name (optional)")}
                            </label>
                            <input
                              id="draft-custom-branch"
                              type="text"
                              value={workspaceConfig.customBranch}
                              onChange={(event) =>
                                updateWorkspaceConfig({ customBranch: event.target.value })
                              }
                              placeholder={t("auto-generated if empty")}
                              className="w-full rounded-[var(--radius-card)] border border-[var(--hairline-strong)] bg-[var(--surface-canvas)] px-2.5 py-1.5 font-mono text-2xs text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:border-[var(--ring-focus)] focus:outline-none"
                            />
                          </div>

                          <label className="flex cursor-pointer items-center gap-2 text-2xs text-[var(--ink-secondary)]">
                            <input
                              type="checkbox"
                              checked={workspaceConfig.startFromOrigin}
                              onChange={(event) =>
                                updateWorkspaceConfig({ startFromOrigin: event.target.checked })
                              }
                              className="accent-[var(--accent-primary)]"
                            />
                            <span>{t("Fetch latest remote ref before checkout")}</span>
                          </label>
                        </div>
                      ) : workspaceConfig.kind === "existing_worktree" ? (
                        <div className="space-y-1.5">
                          <p className="text-2xs font-semibold tracking-wider text-[var(--ink-muted)] uppercase">
                            {t("Existing worktree")}
                            {loadingRefs ? ` ${t("(loading...)")}` : ""}
                          </p>
                          {existingWorktrees.length > 0 ? (
                            <div className="max-h-36 space-y-1 overflow-x-hidden overflow-y-auto">
                              {existingWorktrees.map((ref) => (
                                <button
                                  key={ref.worktreePath}
                                  type="button"
                                  onClick={() => {
                                    setLaunchError(null);
                                    updateWorkspaceConfig({
                                      existingWorktreePath: ref.worktreePath ?? "",
                                    });
                                    setWorkspaceMenuOpen(false);
                                  }}
                                  className={`flex w-full cursor-pointer flex-col rounded-[var(--radius-card)] border px-2.5 py-1.5 text-left transition-colors ${
                                    workspaceConfig.existingWorktreePath === ref.worktreePath
                                      ? "border-[var(--hairline-strong)] bg-[var(--surface-hover)] text-[var(--ink-primary)]"
                                      : "border-transparent bg-[var(--surface-canvas)] text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)]"
                                  }`}
                                >
                                  <span className="truncate font-mono text-2xs font-medium">
                                    {ref.name}
                                  </span>
                                  <span className="truncate font-mono text-2xs text-[var(--ink-muted)]">
                                    {ref.worktreePath}
                                  </span>
                                </button>
                              ))}
                            </div>
                          ) : (
                            <input
                              type="text"
                              value={workspaceConfig.existingWorktreePath}
                              onChange={(event) => {
                                setLaunchError(null);
                                updateWorkspaceConfig({ existingWorktreePath: event.target.value });
                              }}
                              placeholder="/path/to/existing/worktree"
                              aria-label={t("Existing worktree path")}
                              className="w-full rounded-[var(--radius-card)] border border-[var(--hairline-strong)] bg-[var(--surface-canvas)] px-2.5 py-1.5 font-mono text-2xs text-[var(--ink-primary)] focus:border-[var(--ring-focus)] focus:outline-none"
                            />
                          )}
                        </div>
                      ) : (
                        <p className="text-2xs text-[var(--ink-secondary)]">
                          {t("Runs directly in")}{" "}
                          <code className="font-mono text-[var(--ink-primary)]">
                            {effectiveProject?.workspaceRoot ?? t("project root")}
                          </code>
                          .
                        </p>
                      )}
                    </div>
                  ) : null}
                </div>
                {shortenedWorkspaceRoot ? (
                  <span className="min-w-0 truncate font-mono text-2xs">
                    {shortenedWorkspaceRoot}
                  </span>
                ) : null}
              </div>
            </div>
          </div>

          {recentProjectThreads.length > 0 && effectiveProject ? (
            <div className="mx-auto w-full max-w-[var(--stream-measure)] space-y-2 px-5 pt-1">
              <p className="text-2xs font-medium tracking-wider text-[var(--ink-muted)] uppercase">
                {t("Recent in {project}", { project: effectiveProject.title })}
              </p>
              <div className="flex flex-wrap items-center gap-1.5">
                {recentProjectThreads.map((thread) => {
                  const status = resolveThreadCardStatus(thread);
                  return (
                    <button
                      key={thread.id}
                      type="button"
                      onClick={() => selectThread(thread.id)}
                      className="inline-flex max-w-[260px] cursor-pointer items-center gap-1.5 rounded-full bg-[var(--surface-subtle)] px-2.5 py-1 text-xs text-[var(--ink-muted)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
                    >
                      <span
                        data-thread-status={status.kind}
                        aria-hidden="true"
                        className="h-1.5 w-1.5 shrink-0 rounded-full"
                        style={{ backgroundColor: RECENT_THREAD_STATUS_DOT_COLOR[status.kind] }}
                      />
                      <span className="truncate">{thread.title || t("Untitled thread")}</span>
                      <span className="tabular-nums shrink-0 font-mono text-2xs">
                        {formatRelativeAge(thread.updatedAt)}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}
