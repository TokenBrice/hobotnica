import type {
  WireOrchestrationProjectShell,
  WireProject,
} from "@hobotnica/contracts/cockpitWireTypes";
import { Check, ChevronDown, Folder, Layers, Plus, Search } from "lucide-react";
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";

import { useT } from "../i18n/index.ts";
import { pushEscapeLayer } from "../state/escapeLayers.ts";
import { useViewportClampX } from "../state/useViewportClampX.ts";
import { ProjectFavicon } from "./ProjectFavicon.tsx";

export type ProjectSwitcherItem = WireProject | WireOrchestrationProjectShell;

export interface ProjectSwitcherProps {
  readonly projects: ReadonlyArray<ProjectSwitcherItem>;
  readonly selectedProjectId: string | null;
  readonly onSelectProject: (projectId: string | null) => void;
  readonly onAddProject: () => void;
  /** Right-click on a project row; the popover stays open behind the menu until `closeSwitcher`. */
  readonly onProjectContextMenu?: (
    project: ProjectSwitcherItem,
    event: ReactMouseEvent<HTMLButtonElement>,
    closeSwitcher: () => void,
  ) => void;
  /** "filter" shows "All projects" (for NavRail); "draft" shows "No project" / "Scratch workspace" (for NewThreadDraft). */
  readonly mode: "filter" | "draft";
  readonly variant?: "default" | "inline-hero" | "icon-trigger" | undefined;
  readonly scratchProjectId?: string | null;
  readonly compact?: boolean;
  readonly className?: string;
}

type SwitcherRow =
  | { readonly kind: "add" }
  | { readonly kind: "all" }
  | { readonly kind: "project"; readonly project: ProjectSwitcherItem }
  | { readonly kind: "scratch" };

const HOME_PREFIX_PATTERN = /^(?:\/(?:home|Users)\/[^/]+|[A-Za-z]:\\Users\\[^\\]+)(?=$|[\\/])/u;

export function shortenHomePath(workspaceRoot: string): string {
  const trimmed = workspaceRoot.trim();
  if (trimmed.length === 0) return "";
  const match = HOME_PREFIX_PATTERN.exec(trimmed);
  if (!match) return trimmed;
  const rest = trimmed.slice(match[0].length).replaceAll("\\", "/");
  return rest.length === 0 ? "~" : `~${rest}`;
}

export function ProjectSwitcher({
  projects,
  selectedProjectId,
  onSelectProject,
  onAddProject,
  onProjectContextMenu,
  mode,
  variant = "default",
  scratchProjectId = null,
  compact = false,
  className,
}: ProjectSwitcherProps) {
  const t = useT("navigation");
  const [open, setOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);

  const containerRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const listId = useId();

  const clampX = useViewportClampX(
    open,
    popoverRef,
    8,
    `${mode}:${variant}:${selectedProjectId ?? "all"}`,
  );

  const selectableProjects = useMemo(() => {
    if (mode === "draft" && scratchProjectId !== null) {
      return projects.filter((project) => project.id !== scratchProjectId);
    }
    return projects;
  }, [mode, projects, scratchProjectId]);

  const isScratchSelected =
    mode === "draft" &&
    (selectedProjectId === null ||
      (scratchProjectId !== null && selectedProjectId === scratchProjectId));

  const selectedProject = useMemo(() => {
    if (selectedProjectId === null || isScratchSelected) return null;
    return selectableProjects.find((project) => project.id === selectedProjectId) ?? null;
  }, [isScratchSelected, selectableProjects, selectedProjectId]);

  const normalizedQuery = searchQuery.trim().toLowerCase();

  const filteredProjects = useMemo(() => {
    if (normalizedQuery.length === 0) return selectableProjects;
    return selectableProjects.filter(
      (project) =>
        project.title.toLowerCase().includes(normalizedQuery) ||
        project.workspaceRoot.toLowerCase().includes(normalizedQuery) ||
        shortenHomePath(project.workspaceRoot).toLowerCase().includes(normalizedQuery),
    );
  }, [normalizedQuery, selectableProjects]);

  const allProjectsLabel = t("All projects");
  const matchesAllProjectsQuery = (lower: string) =>
    lower.length === 0 ||
    "all projects".includes(lower) ||
    allProjectsLabel.toLowerCase().includes(lower);
  const showAllRow = mode === "filter" && matchesAllProjectsQuery(normalizedQuery);

  const rows = useMemo<ReadonlyArray<SwitcherRow>>(() => {
    const next: SwitcherRow[] = [{ kind: "add" }];
    if (showAllRow) {
      next.push({ kind: "all" });
    }
    for (const project of filteredProjects) {
      next.push({ kind: "project", project });
    }
    if (mode === "draft") {
      next.push({ kind: "scratch" });
    }
    return next;
  }, [filteredProjects, mode, showAllRow]);

  const computeDefaultIndex = useCallback(
    (nextRows: ReadonlyArray<SwitcherRow>, query: string): number => {
      if (query.trim().length > 0) {
        const firstProjectIdx = nextRows.findIndex((row) => row.kind === "project");
        if (firstProjectIdx !== -1) return firstProjectIdx;
        const firstAllIdx = nextRows.findIndex((row) => row.kind === "all");
        if (firstAllIdx !== -1) return firstAllIdx;
        return 0;
      }
      if (mode === "filter" && selectedProjectId === null) {
        const allIdx = nextRows.findIndex((row) => row.kind === "all");
        if (allIdx !== -1) return allIdx;
      }
      if (selectedProject !== null) {
        const activeProjIdx = nextRows.findIndex(
          (row) => row.kind === "project" && row.project.id === selectedProject.id,
        );
        if (activeProjIdx !== -1) return activeProjIdx;
      }
      if (isScratchSelected) {
        const scratchIdx = nextRows.findIndex((row) => row.kind === "scratch");
        if (scratchIdx !== -1) return scratchIdx;
      }
      const firstSelectable = nextRows.findIndex(
        (row) => row.kind === "all" || row.kind === "project",
      );
      return firstSelectable !== -1 ? firstSelectable : 0;
    },
    [isScratchSelected, mode, selectedProject, selectedProjectId],
  );

  const closePopover = useCallback((options?: { readonly restoreFocus?: boolean }) => {
    setOpen(false);
    setSearchQuery("");
    if (options?.restoreFocus) {
      triggerRef.current?.focus();
    }
  }, []);

  const openPopover = useCallback(() => {
    setSearchQuery("");
    const initialRows: SwitcherRow[] = [{ kind: "add" }];
    if (mode === "filter") initialRows.push({ kind: "all" });
    for (const project of selectableProjects) {
      initialRows.push({ kind: "project", project });
    }
    if (mode === "draft") initialRows.push({ kind: "scratch" });
    setActiveIndex(computeDefaultIndex(initialRows, ""));
    setOpen(true);
  }, [computeDefaultIndex, mode, selectableProjects]);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- registers the open popover with the shared Escape layer stack and closes it on outside presses
  useEffect(() => {
    if (!open) return;
    searchInputRef.current?.focus();
    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target;
      if (target instanceof Element && target.closest("[data-context-menu-root]")) return;
      if (containerRef.current && !containerRef.current.contains(target as Node)) {
        closePopover();
      }
    };
    const popEscapeLayer = pushEscapeLayer(() => {
      if (containerRef.current?.closest("[inert]")) return false;
      closePopover({ restoreFocus: true });
      return true;
    });
    globalThis.document?.addEventListener("mousedown", handlePointerDown);
    return () => {
      globalThis.document?.removeEventListener("mousedown", handlePointerDown);
      popEscapeLayer();
    };
  }, [closePopover, open]);

  const clampedIndex = rows.length === 0 ? 0 : Math.min(activeIndex, rows.length - 1);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- keeps keyboard-highlighted project option scrolled into view inside overflow listbox
  useEffect(() => {
    if (!open) return;
    optionRefs.current[clampedIndex]?.scrollIntoView?.({ block: "nearest" });
  }, [clampedIndex, open]);

  const executeRow = (row: SwitcherRow | undefined) => {
    if (!row) return;
    if (row.kind === "add") {
      closePopover();
      onAddProject();
      return;
    }
    if (row.kind === "all") {
      onSelectProject(null);
      closePopover({ restoreFocus: true });
      return;
    }
    if (row.kind === "scratch") {
      onSelectProject(scratchProjectId ?? null);
      closePopover({ restoreFocus: true });
      return;
    }
    onSelectProject(row.project.id);
    closePopover({ restoreFocus: true });
  };

  const handlePopoverKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      if (rows.length > 0) {
        setActiveIndex((prev) => (prev + 1) % rows.length);
      }
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      if (rows.length > 0) {
        setActiveIndex((prev) => (prev - 1 + rows.length) % rows.length);
      }
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      executeRow(rows[clampedIndex]);
    }
  };

  const triggerLabel =
    selectedProject?.title ?? (mode === "filter" ? allProjectsLabel : t("No project"));
  const isInlineHero = variant === "inline-hero";
  const isIconTrigger = variant === "icon-trigger";

  const addRowIndex = 0;
  const allRowIndex = showAllRow ? 1 : -1;
  const projectStartIndex = showAllRow ? 2 : 1;
  const scratchRowIndex = mode === "draft" ? projectStartIndex + filteredProjects.length : -1;
  const activeOptionId = rows.length > 0 ? `${listId}-opt-${clampedIndex}` : undefined;

  return (
    <div ref={containerRef} className={`relative inline-flex ${className ?? ""}`}>
      <button
        ref={triggerRef}
        type="button"
        onClick={() => {
          if (open) {
            closePopover();
          } else {
            openPopover();
          }
        }}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={
          isIconTrigger
            ? t("Filter by project")
            : mode === "filter"
              ? t("Filter by project: {project}", { project: triggerLabel })
              : t("Project: {project}", { project: triggerLabel })
        }
        className={
          isIconTrigger
            ? `inline-flex size-7 cursor-pointer items-center justify-center rounded-[var(--radius-control)] border border-transparent transition-colors ${
                selectedProject !== null
                  ? "bg-[var(--surface-active)] text-[var(--ink-primary)] hover:bg-[var(--surface-active)]"
                  : "text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
              }`
            : isInlineHero
              ? "inline-flex max-w-full cursor-pointer items-center gap-1.5 border-b border-[var(--hairline-strong)] pb-0.5 text-[var(--ink-primary)] transition-colors hover:border-[var(--hairline-focus)]"
              : `inline-flex min-w-0 cursor-pointer items-center justify-between gap-1.5 rounded-[var(--radius-card)] border border-[var(--hairline-subtle)] bg-[var(--surface-panel)] text-xs text-[var(--ink-primary)] transition-colors hover:border-[var(--hairline-strong)] hover:bg-[var(--surface-hover)] ${
                  compact ? "px-2 py-1" : "px-2.5 py-1.5"
                } ${className?.includes("w-full") ? "w-full" : ""}`
        }
      >
        {isIconTrigger ? (
          selectedProject !== null ? (
            <ProjectFavicon project={selectedProject} size="xs" />
          ) : (
            <Folder className="h-3.5 w-3.5" aria-hidden="true" />
          )
        ) : (
          <>
            <span className="flex min-w-0 items-center gap-1.5">
              {selectedProject !== null ? (
                <ProjectFavicon project={selectedProject} size="sm" />
              ) : mode === "filter" ? (
                <Layers className="h-3.5 w-3.5 shrink-0 text-[var(--ink-secondary)]" />
              ) : (
                <Folder className="h-3.5 w-3.5 shrink-0 text-[var(--ink-secondary)]" />
              )}
              <span className="truncate font-medium">{triggerLabel}</span>
            </span>
            <ChevronDown
              className={
                isInlineHero
                  ? "h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)] opacity-70"
                  : "h-3 w-3 shrink-0 text-[var(--ink-muted)]"
              }
              aria-hidden="true"
            />
          </>
        )}
      </button>

      {open ? (
        <div
          ref={popoverRef}
          role="dialog"
          aria-label={isIconTrigger ? t("Filter by project") : t("Project switcher")}
          onKeyDown={handlePopoverKeyDown}
          style={clampX !== 0 ? { transform: `translateX(${clampX}px)` } : undefined}
          className="absolute top-full left-0 z-[var(--z-popover)] mt-2 w-[300px] max-w-[calc(100vw-24px)] overflow-hidden rounded-[var(--radius-shell)] border border-[var(--hairline-strong)] bg-[var(--surface-popover)] text-left text-xs font-normal tracking-normal shadow-[var(--shadow-popover)]"
        >
          <div className="flex items-center gap-2 border-b border-[var(--hairline-subtle)] px-3 py-2 transition-colors focus-within:border-[var(--ring-focus)]">
            <Search className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]" aria-hidden="true" />
            <input
              ref={searchInputRef}
              type="text"
              value={searchQuery}
              onChange={(event) => {
                const nextQuery = event.target.value;
                setSearchQuery(nextQuery);
                const lower = nextQuery.trim().toLowerCase();
                const nextFiltered =
                  lower.length === 0
                    ? selectableProjects
                    : selectableProjects.filter(
                        (project) =>
                          project.title.toLowerCase().includes(lower) ||
                          project.workspaceRoot.toLowerCase().includes(lower) ||
                          shortenHomePath(project.workspaceRoot).toLowerCase().includes(lower),
                      );
                const nextRows: SwitcherRow[] = [{ kind: "add" }];
                if (mode === "filter" && matchesAllProjectsQuery(lower)) {
                  nextRows.push({ kind: "all" });
                }
                for (const project of nextFiltered) {
                  nextRows.push({ kind: "project", project });
                }
                if (mode === "draft") {
                  nextRows.push({ kind: "scratch" });
                }
                setActiveIndex(computeDefaultIndex(nextRows, nextQuery));
              }}
              placeholder={t("Search projects...")}
              aria-label={t("Search projects")}
              aria-controls={listId}
              aria-activedescendant={activeOptionId}
              className="min-w-0 flex-1 bg-transparent text-xs text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:outline-none"
            />
          </div>

          <div id={listId} role="listbox" aria-label={t("Projects")} className="p-1.5">
            <button
              ref={(el) => {
                optionRefs.current[addRowIndex] = el;
              }}
              id={`${listId}-opt-${addRowIndex}`}
              type="button"
              role="option"
              aria-selected={false}
              data-highlighted={clampedIndex === addRowIndex ? "true" : undefined}
              onMouseEnter={() => setActiveIndex(addRowIndex)}
              onClick={() => executeRow(rows[addRowIndex])}
              className={`flex w-full cursor-pointer items-center gap-2 rounded-[var(--radius-control)] px-2 py-1.5 text-left text-xs font-medium transition-colors ${
                clampedIndex === addRowIndex
                  ? "bg-[var(--surface-active)] text-[var(--ink-primary)]"
                  : "text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
              }`}
            >
              <Plus className="h-3.5 w-3.5 shrink-0 text-[var(--ink-secondary)]" />
              <span>{t("Add project")}</span>
            </button>

            {showAllRow ? (
              <button
                ref={(el) => {
                  optionRefs.current[allRowIndex] = el;
                }}
                id={`${listId}-opt-${allRowIndex}`}
                type="button"
                role="option"
                aria-selected={selectedProjectId === null}
                data-highlighted={clampedIndex === allRowIndex ? "true" : undefined}
                onMouseEnter={() => setActiveIndex(allRowIndex)}
                onClick={() => executeRow(rows[allRowIndex])}
                className={`mt-0.5 flex w-full cursor-pointer items-center justify-between gap-2 rounded-[var(--radius-control)] px-2 py-1.5 text-left text-xs transition-colors ${
                  clampedIndex === allRowIndex
                    ? "bg-[var(--surface-active)] text-[var(--ink-primary)]"
                    : "text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
                }`}
              >
                <span className="flex min-w-0 items-center gap-2">
                  <Layers className="h-3.5 w-3.5 shrink-0 text-[var(--ink-secondary)]" />
                  <span className="truncate font-medium">{allProjectsLabel}</span>
                </span>
                {selectedProjectId === null ? (
                  <Check className="h-3.5 w-3.5 shrink-0 text-[var(--ink-primary)]" />
                ) : null}
              </button>
            ) : null}

            <div className="mt-1 max-h-64 space-y-0.5 overflow-x-hidden overflow-y-auto border-t border-[var(--hairline-subtle)] pt-1">
              {filteredProjects.length === 0 ? (
                <p className="px-2 py-3 text-center text-2xs text-[var(--ink-muted)]">
                  {selectableProjects.length === 0
                    ? t("No projects yet.")
                    : t("No matching projects.")}
                </p>
              ) : (
                filteredProjects.map((project, index) => {
                  const rowIndex = projectStartIndex + index;
                  const isHighlighted = clampedIndex === rowIndex;
                  const isSelected = selectedProject?.id === project.id;
                  const shortenedPath = shortenHomePath(project.workspaceRoot);
                  return (
                    <button
                      key={project.id}
                      ref={(el) => {
                        optionRefs.current[rowIndex] = el;
                      }}
                      id={`${listId}-opt-${rowIndex}`}
                      type="button"
                      role="option"
                      aria-selected={isSelected}
                      data-highlighted={isHighlighted ? "true" : undefined}
                      onMouseEnter={() => setActiveIndex(rowIndex)}
                      onClick={() => executeRow(rows[rowIndex])}
                      onContextMenu={
                        onProjectContextMenu === undefined
                          ? undefined
                          : (event) => {
                              setActiveIndex(rowIndex);
                              onProjectContextMenu(project, event, () =>
                                closePopover({ restoreFocus: true }),
                              );
                            }
                      }
                      className={`flex w-full cursor-pointer items-center justify-between gap-2 rounded-[var(--radius-control)] px-2 py-1.5 text-left transition-colors ${
                        isHighlighted
                          ? "bg-[var(--surface-active)] text-[var(--ink-primary)]"
                          : "text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
                      }`}
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        <ProjectFavicon project={project} size="sm" />
                        <span className="flex min-w-0 flex-col">
                          <span className="truncate text-xs font-medium text-[var(--ink-primary)]">
                            {project.title}
                          </span>
                          <span className="truncate font-mono text-2xs text-[var(--ink-muted)]">
                            {shortenedPath}
                          </span>
                        </span>
                      </span>
                      {isSelected ? (
                        <Check className="h-3.5 w-3.5 shrink-0 text-[var(--ink-primary)]" />
                      ) : null}
                    </button>
                  );
                })
              )}
            </div>

            {mode === "draft" ? (
              <div className="mt-1 border-t border-[var(--hairline-subtle)] pt-1">
                <button
                  ref={(el) => {
                    optionRefs.current[scratchRowIndex] = el;
                  }}
                  id={`${listId}-opt-${scratchRowIndex}`}
                  type="button"
                  role="option"
                  aria-selected={isScratchSelected}
                  data-highlighted={clampedIndex === scratchRowIndex ? "true" : undefined}
                  onMouseEnter={() => setActiveIndex(scratchRowIndex)}
                  onClick={() => executeRow(rows[scratchRowIndex])}
                  className={`flex w-full cursor-pointer items-center justify-between gap-2 rounded-[var(--radius-control)] px-2 py-1.5 text-left transition-colors ${
                    clampedIndex === scratchRowIndex
                      ? "bg-[var(--surface-active)] text-[var(--ink-primary)]"
                      : "text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
                  }`}
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <Folder className="h-3.5 w-3.5 shrink-0 text-[var(--ink-secondary)]" />
                    <span className="flex min-w-0 flex-col">
                      <span className="truncate text-xs font-medium text-[var(--ink-primary)]">
                        {t("No project")}
                      </span>
                      <span className="truncate text-2xs text-[var(--ink-muted)]">
                        {t("Scratch workspace")}
                      </span>
                    </span>
                  </span>
                  {isScratchSelected ? (
                    <Check className="h-3.5 w-3.5 shrink-0 text-[var(--ink-primary)]" />
                  ) : null}
                </button>
              </div>
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}
