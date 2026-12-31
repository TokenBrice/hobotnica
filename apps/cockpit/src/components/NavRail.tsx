import { deriveProjectSlug } from "@hobotnica/shared/path";
import { SHORTCUT } from "../state/workspaceShortcuts.ts";
import type {
  WireOrchestrationProjectShell,
  WireOrchestrationV2ChiefOfStaffScope,
  WireOrchestrationV2ThreadShell,
} from "@hobotnica/contracts/cockpitWireTypes";
import {
  Archive,
  ArchiveRestore,
  ChevronDown,
  ChevronRight,
  Columns2,
  CornerDownRight,
  Folder,
  GitBranch,
  Layers,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  Search,
  SquarePen,
  Trash2,
  X,
} from "lucide-react";
import {
  memo,
  Suspense,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FocusEvent as ReactFocusEvent,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from "react";

import { useShallow } from "zustand/react/shallow";
import {
  createNavThreadsSelector,
  createNavTelemetrySelector,
  createNavProviderSelector,
  type TelemetryChildSummary,
  type AgentTone,
} from "../state/navSelectors.ts";
import { getT, useT, type Translator } from "../i18n/index.ts";
import { resolveThreadAttention } from "../state/attentionInbox.ts";
import { useClaudeVillePortraitStatus } from "../state/claudevillePortraitCache.ts";
import { formatRelativeAge, isImeKeyEvent, newClientId } from "../state/cockpitHelpers.ts";
import { useThreadSearch } from "./useThreadSearch.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import {
  closeContextMenu,
  isNativeEditableContextTarget,
  openContextMenu,
  prefersNativeContextMenu,
  resolveContextMenuCoords,
  type ContextMenuPayload,
  type ThreadMenuMove,
} from "../state/contextMenu.ts";
import { handleModalFocusTrap, useRestoreFocus } from "../state/modalFocusTrap.ts";
import { reportCommandFailure } from "../state/useThreadDispatch.ts";
import { projectRemovalBlock } from "../state/projectRemoval.ts";
import {
  chiefOfStaffRank,
  createSettledNavSummaryFromAppThread,
  findOtherChiefOfStaff,
  isListedOrchestratorThread,
  isThreadSettled,
  matchesFlatNavQuery,
  selectFlatNavThreads,
  selectOlderSettledCursorForScope,
  type FlatNavThreadsResult,
  type FlatNavThreadSummary,
  type ThreadCardStatus,
} from "../state/shellReducer.ts";
import {
  isNoOpVisibleReorder,
  planThreadReorder,
  type ThreadDropPlacement,
} from "../state/threadOrder.ts";
import "../styles/cyber-hud.css";
import "../styles/hud-workspace.css";
import "../styles/nav-rail.css";
import { AgentPortrait } from "./AgentPortrait.tsx";
import { resolveContextMenuContent } from "./contextMenuBuilders.ts";
import {
  createMissionStatsReader,
  indexMissionLinks,
  isInMission,
  resolveNavSummaryStatus,
  supervises,
  type MissionStats,
} from "./navMissions.ts";
import { PanelErrorBoundary, retryableLazy } from "./PanelErrorBoundary.tsx";
import { ProjectFavicon } from "./ProjectFavicon.tsx";
import { ProviderIcon } from "./ProviderIcons.tsx";
import { RailTraces } from "./RailTraces.tsx";
import {
  ChiefOfStaffBadge,
  extractPortraitEffort,
  resolvePortraitProviderDriver,
  resolveThreadTone,
  ThreadCardBody,
  ThreadPlanChip,
  ThreadPlanTrace,
  useNowMinute,
  useThreadPlanReadout,
} from "./ThreadCardParts.tsx";

const ProjectSwitcher = retryableLazy(() =>
  import("./ProjectSwitcher.tsx").then((mod) => ({ default: mod.ProjectSwitcher })),
);
const RemoveProjectDialog = retryableLazy(() =>
  import("./RemoveProjectConfirm.tsx").then((mod) => ({ default: mod.RemoveProjectDialog })),
);

type NavProjectRef = Pick<WireOrchestrationProjectShell, "id" | "title" | "workspaceRoot">;

const NAV_SEARCH_DEBOUNCE_MS = 180;
const MIN_REMOTE_SEARCH_LENGTH = 2;
const DRAG_ACTIVATION_DISTANCE_PX = 5;
const DRAG_AUTOSCROLL_EDGE_PX = 36;
const DRAG_AUTOSCROLL_MAX_PX = 10;
const SPINE_MAX_RETICLES = 12;
const NAV_GROUP_BY_PROJECT_KEY = "hobotnica.cockpit.v1.navGroupByProject";
function readGroupByProjectPref(): boolean {
  try {
    return globalThis.window?.localStorage?.getItem(NAV_GROUP_BY_PROJECT_KEY) === "1";
  } catch {
    return false;
  }
}

function writeGroupByProjectPref(enabled: boolean): void {
  try {
    if (enabled) globalThis.window?.localStorage?.setItem(NAV_GROUP_BY_PROJECT_KEY, "1");
    else globalThis.window?.localStorage?.removeItem(NAV_GROUP_BY_PROJECT_KEY);
  } catch {
    // Ignore storage failures in restricted environments.
  }
}

interface ActiveThreadDragState {
  readonly threadId: string;
  readonly targetId: string | null;
  readonly placement: ThreadDropPlacement | null;
}

interface PendingThreadOrderOverride {
  readonly orderKey: string;
  readonly previousKey: string | null;
  readonly settled: boolean;
  readonly token: number;
}

function isNonDraggableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  return (
    target.closest(
      "[data-thread-row-actions],[data-thread-delete-confirm],[data-thread-attention],[data-mission-pill],input,textarea,form",
    ) !== null
  );
}

function resolveSectionDropTarget(
  sectionEl: HTMLElement | null,
  clientY: number,
  visibleIds: ReadonlyArray<string>,
  draggedId: string,
): { readonly targetId: string | null; readonly placement: ThreadDropPlacement | null } {
  if (sectionEl === null || visibleIds.length < 2) {
    return { targetId: null, placement: null };
  }
  const cardEls = Array.from(sectionEl.querySelectorAll<HTMLElement>("[data-thread-card]"));
  if (cardEls.length < 2) {
    return { targetId: null, placement: null };
  }

  let rawTargetId: string | null = null;
  let rawPlacement: ThreadDropPlacement = "after";
  for (const cardEl of cardEls) {
    const threadId = cardEl.dataset.threadCard;
    // Pinned Chief of Staff rows are no drop targets; skipping them resolves to the nearest one.
    if (!threadId || !visibleIds.includes(threadId)) continue;
    const rect = cardEl.getBoundingClientRect();
    const midY = rect.top + rect.height / 2;
    if (clientY < midY) {
      rawTargetId = threadId;
      rawPlacement = "before";
      break;
    }
    rawTargetId = threadId;
    rawPlacement = "after";
  }

  if (
    rawTargetId === null ||
    isNoOpVisibleReorder(visibleIds, draggedId, rawTargetId, rawPlacement)
  ) {
    return { targetId: null, placement: null };
  }
  return { targetId: rawTargetId, placement: rawPlacement };
}

const EMPTY_ORDER_OVERRIDE_STATES: Readonly<Record<string, string | null>> = {};

export interface NavRailProps {
  readonly collapsed?: boolean | undefined;
  readonly choosingPane?: boolean;
  readonly searchInputRef: RefObject<HTMLInputElement | null>;
  readonly onStartDraft: (projectId?: string | null) => void;
  readonly isOverlay?: boolean;
  readonly onCloseOverlay?: () => void;
  /** Opens the thread in a pane beside the current work instead of replacing it. */
  readonly onOpenBeside?: ((threadId: string) => void) | undefined;
}

type SectorPipTone = "needs" | "input" | "failed" | "working";

interface ProjectSectorGroup {
  readonly key: string;
  readonly title: string;
  readonly project: WireOrchestrationProjectShell | null;
  readonly items: ReadonlyArray<FlatNavThreadSummary>;
  readonly aggregateTone: SectorPipTone | null;
}

interface RemoteNavSearchRow {
  readonly threadId: string;
  readonly project: WireOrchestrationProjectShell | null;
  readonly title: string;
  readonly snippet: string | null;
  readonly timestamp: string | null;
  readonly chiefOfStaffScope: WireOrchestrationV2ChiefOfStaffScope | undefined;
}

function formatSpineStatusLabel(status: ThreadCardStatus, t: Translator): string | null {
  switch (status.kind) {
    case "approval":
      return status.attentionCount > 1
        ? t("Approval · {count}", { count: status.attentionCount })
        : t("Approval");
    case "input":
      return status.attentionCount > 1
        ? t("Input · {count}", { count: status.attentionCount })
        : t("Input");
    case "paused":
      return status.attentionCount > 1
        ? t("Paused · {count}", { count: status.attentionCount })
        : t("Paused");
    case "preparing":
      return t("Setting up");
    case "goal":
      return t("Goal");
    case "working":
      return t("Working");
    case "waiting":
      return t("Waiting");
    case "limited":
      return t("Limited");
    case "failed":
      return t("Failed");
    case "done":
      return t("Done");
    case "idle":
      return null;
  }
}

function formatChiefLabel(
  scope: WireOrchestrationV2ChiefOfStaffScope | undefined,
  t: Translator,
): string | null {
  if (scope === undefined) return null;
  return scope === "global" ? t("Global Chief of Staff") : t("Project Chief of Staff");
}

const isChiefRow = ({ thread }: FlatNavThreadSummary) => thread.chiefOfStaffScope !== undefined;

const NavSpineReticle = memo(function NavSpineReticle({
  summary,
  telemetrySummary,
  lastVisitedAt,
  showPortrait,
  providerDriverByInstanceId,
  isSelected,
  lineageRelated,
  onSelect,
  onOpenBeside,
}: {
  readonly summary: FlatNavThreadSummary;
  readonly telemetrySummary: TelemetryChildSummary | undefined;
  readonly lastVisitedAt: string | null;
  readonly showPortrait: boolean;
  readonly providerDriverByInstanceId: ReadonlyMap<string, string>;
  readonly isSelected: boolean;
  readonly lineageRelated: boolean;
  readonly onSelect: (threadId: string) => void;
  readonly onOpenBeside?: ((threadId: string) => void) | undefined;
}) {
  const t = useT("navigation");
  const { thread, project } = summary;
  const paneNumber = useCockpitStore((state) =>
    state.workspace.order.length > 1 || state.workspace.count > 1
      ? state.workspace.order.indexOf(thread.id) + 1
      : 0,
  );
  const status = resolveNavSummaryStatus(summary, telemetrySummary, lastVisitedAt);
  const tone = resolveThreadTone(status);
  const statusLabel = formatSpineStatusLabel(status, t);
  const displayTitle = thread.title || t("Untitled thread");
  const projectLabel = project?.title ?? t("No project");
  const chiefLabel = formatChiefLabel(thread.chiefOfStaffScope, t);
  const tooltip = [projectLabel, displayTitle, chiefLabel, statusLabel].filter(Boolean).join(" · ");
  const providerKey = thread.modelSelection.instanceId || thread.providerInstanceId;
  const portraitProvider = resolvePortraitProviderDriver(providerKey, providerDriverByInstanceId);
  const resolvedEffort = extractPortraitEffort(thread.modelSelection.options);

  return (
    <button
      type="button"
      data-focus-inset="true"
      data-thread-card={thread.id}
      data-nav-spine-item={thread.id}
      data-nav-pane={paneNumber || undefined}
      data-pane-number={paneNumber || undefined}
      data-selected={isSelected ? "true" : undefined}
      data-spine-chief-scope={thread.chiefOfStaffScope}
      data-lineage-related={lineageRelated ? "true" : undefined}
      data-tone={tone}
      aria-label={tooltip}
      title={tooltip}
      aria-current={isSelected ? "page" : undefined}
      onMouseDown={(event) => {
        if (event.button === 1 && onOpenBeside) {
          event.preventDefault();
        }
      }}
      onAuxClick={(event) => {
        if (event.button === 1 && onOpenBeside) {
          event.preventDefault();
          onOpenBeside(thread.id);
        }
      }}
      onClick={(event) => {
        if (event.shiftKey && onOpenBeside) {
          event.preventDefault();
          onOpenBeside(thread.id);
          return;
        }
        onSelect(thread.id);
      }}
      className="nav-spine-item"
    >
      {showPortrait ? (
        <AgentPortrait
          provider={portraitProvider}
          model={thread.modelSelection.model}
          effort={resolvedEffort}
          chiefOfStaffScope={thread.chiefOfStaffScope}
          project={deriveProjectSlug(project)}
          threadId={thread.id}
          identityRevision={thread.activeProviderThreadId}
          size={20}
          fallbackIconSize={12}
          framed={false}
        />
      ) : (
        <ProjectFavicon project={project} title={project?.title ?? t("Scratch")} size="sm" />
      )}
      {chiefLabel !== null ? (
        <span
          aria-hidden="true"
          data-spine-chief-pip={thread.chiefOfStaffScope}
          className="nav-spine-pane-pip nav-spine-chief-pip"
        >
          {thread.chiefOfStaffScope === "global" ? t("G") : t("CoS")}
        </span>
      ) : null}
      {paneNumber > 0 ? (
        <span aria-hidden="true" data-spine-pane-pip={paneNumber} className="nav-spine-pane-pip">
          0{paneNumber}
        </span>
      ) : null}
    </button>
  );
});

function InlineTitleRenameForm({
  initialTitle,
  inputClassName,
  onEnd,
}: {
  readonly initialTitle: string;
  readonly inputClassName: string;
  readonly onEnd: (nextTitle?: string) => void;
}) {
  const t = useT("navigation");
  const commit = (raw: string) => {
    const trimmed = raw.trim();
    onEnd(trimmed.length > 0 && trimmed !== initialTitle ? trimmed : undefined);
  };

  return (
    <form
      onSubmit={(event: FormEvent<HTMLFormElement>) => {
        event.preventDefault();
        const input = event.currentTarget.elements.namedItem("title") as HTMLInputElement | null;
        commit(input?.value ?? "");
      }}
      className="min-w-0 flex-1"
    >
      <input
        name="title"
        type="text"
        autoFocus
        defaultValue={initialTitle}
        onFocus={(event) => event.currentTarget.select()}
        onBlur={(event) => commit(event.currentTarget.value)}
        onKeyDown={(event) => {
          if (event.key === "Escape" && !isImeKeyEvent(event)) {
            event.preventDefault();
            event.stopPropagation();
            onEnd();
          }
        }}
        aria-label={t("Rename thread title")}
        className={`w-full rounded border border-[var(--hairline-focus)] bg-[var(--surface-panel)] px-1.5 py-0.5 text-[var(--ink-primary)] focus:outline-none ${inputClassName}`}
      />
    </form>
  );
}

// Rows (.nav-thread) publish their opaque fill as --row-bg so hover actions mask text without a notch.
const ROW_ACTION_FADE_CLASS =
  "bg-[var(--row-bg)] pl-1 before:pointer-events-none before:absolute before:inset-y-0 before:-left-4 before:w-4 before:bg-gradient-to-l before:from-[var(--row-bg)] before:to-transparent";

const ROW_CONFIRM_CANCEL_CLASS =
  "cursor-pointer rounded-[var(--radius-chip)] bg-[var(--surface-elevated)] px-1.5 py-0.5 text-2xs font-medium text-[var(--ink-secondary)] hover:bg-[var(--surface-active)] hover:text-[var(--ink-primary)]";

function RowDeleteConfirm({
  className,
  cancelButtonRef,
  onConfirm,
  onCancel,
}: {
  readonly className: string;
  readonly cancelButtonRef: RefObject<HTMLButtonElement | null>;
  readonly onConfirm: () => void;
  readonly onCancel: () => void;
}) {
  const t = useT("navigation");
  return (
    <div
      data-thread-delete-confirm="true"
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          onCancel();
        }
      }}
      className={`absolute z-10 flex h-5 items-center gap-1 rounded-[var(--radius-chip)] ${ROW_ACTION_FADE_CLASS} ${className}`}
    >
      <button
        type="button"
        onClick={(event) => {
          event.stopPropagation();
          onConfirm();
        }}
        className="cursor-pointer rounded-[var(--radius-chip)] bg-[var(--status-failed-solid)] px-1.5 py-0.5 text-2xs font-semibold text-white hover:brightness-110"
      >
        {t("Delete")}
      </button>
      <button
        ref={cancelButtonRef}
        type="button"
        onClick={(event) => {
          event.stopPropagation();
          onCancel();
        }}
        className={ROW_CONFIRM_CANCEL_CLASS}
      >
        {t("Cancel")}
      </button>
    </div>
  );
}

/** Sits below the row content: naming the current holder needs more room than the action corner. */
function RowChiefOfStaffConfirm({
  thread,
  scope,
  onEnd,
}: {
  readonly thread: Pick<WireOrchestrationV2ThreadShell, "id" | "projectId">;
  readonly scope: WireOrchestrationV2ChiefOfStaffScope;
  readonly onEnd: (threadId: string, scope: WireOrchestrationV2ChiefOfStaffScope | null) => void;
}) {
  const t = useT("navigation");
  // Read live, so the question never names a thread that lost the role while it was open.
  const holderTitle = useCockpitStore((state) => {
    const holder = findOtherChiefOfStaff(state.shell.threadsById, thread, scope);
    return holder === null ? null : holder.title || t("Untitled thread");
  });
  const question =
    scope === "global"
      ? holderTitle === null
        ? t("Set as Global Chief of Staff?")
        : t("Replace {title} as Global Chief of Staff?", { title: holderTitle })
      : holderTitle === null
        ? t("Set as Project Chief of Staff?")
        : t("Replace {title} as Project Chief of Staff?", { title: holderTitle });
  const end = (from: HTMLElement, next: WireOrchestrationV2ChiefOfStaffScope | null) => {
    from
      .closest("[data-thread-card],[data-settled-thread-row]")
      ?.querySelector<HTMLElement>(":scope > button")
      ?.focus();
    onEnd(thread.id, next);
  };
  return (
    <div
      role="group"
      aria-label={question}
      data-chief-of-staff-confirm={scope}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          end(event.currentTarget, null);
        }
      }}
      className="relative z-10 flex basis-full flex-wrap items-center gap-1 px-2.5 pb-2 text-2xs text-[var(--ink-primary)]"
    >
      <span className="line-clamp-3 basis-full break-words">{question}</span>
      <button
        type="button"
        onClick={(event) => end(event.currentTarget, scope)}
        className="cursor-pointer rounded-[var(--radius-chip)] border border-[var(--syn-brand-border)] bg-[var(--syn-brand-surface)] px-1.5 py-0.5 text-2xs font-semibold text-[var(--accent-brand)] hover:text-[var(--ink-primary)]"
      >
        {t("Confirm")}
      </button>
      <button
        type="button"
        autoFocus
        onClick={(event) => end(event.currentTarget, null)}
        className={ROW_CONFIRM_CANCEL_CLASS}
      >
        {t("Cancel")}
      </button>
    </div>
  );
}

function ThreadRowActions({
  threadId,
  settled,
  confirmDelete,
  hideActions,
  positionClassName,
  onToggleSettle,
  onConfirmDeleteChange,
  onDelete,
  onOpenBeside,
}: {
  readonly threadId: string;
  readonly settled: boolean;
  readonly confirmDelete: boolean;
  readonly hideActions: boolean;
  readonly positionClassName: string;
  readonly onToggleSettle: (threadId: string, settled: boolean) => void;
  readonly onConfirmDeleteChange: (threadId: string, open: boolean) => void;
  readonly onDelete: (threadId: string) => void;
  readonly onOpenBeside?: ((threadId: string) => void) | undefined;
}) {
  const t = useT("navigation");
  const cancelDeleteButtonRef = useRef<HTMLButtonElement | null>(null);
  const deleteTriggerButtonRef = useRef<HTMLButtonElement | null>(null);
  const restoreDeleteFocusRef = useRef(false);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- keeps keyboard focus inside row delete confirmation and restores focus to delete trigger on cancel
  useEffect(() => {
    if (confirmDelete) {
      cancelDeleteButtonRef.current?.focus();
    } else if (restoreDeleteFocusRef.current) {
      restoreDeleteFocusRef.current = false;
      deleteTriggerButtonRef.current?.focus();
    }
  }, [confirmDelete]);

  if (confirmDelete) {
    return (
      <RowDeleteConfirm
        className={positionClassName}
        cancelButtonRef={cancelDeleteButtonRef}
        onConfirm={() => {
          onConfirmDeleteChange(threadId, false);
          onDelete(threadId);
        }}
        onCancel={() => {
          restoreDeleteFocusRef.current = true;
          onConfirmDeleteChange(threadId, false);
        }}
      />
    );
  }
  if (hideActions) return null;

  return (
    <div
      data-thread-row-actions="true"
      className={`nav-row-actions-blade pointer-events-none absolute z-10 flex h-5 items-stretch opacity-0 transition-opacity focus-within:pointer-events-auto focus-within:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100 ${positionClassName}`}
    >
      {onOpenBeside ? (
        <button
          type="button"
          data-thread-open-beside="true"
          onClick={(event) => {
            event.stopPropagation();
            onOpenBeside(threadId);
          }}
          aria-label={t("Open beside")}
          title={t("Open beside")}
          className="nav-row-action-btn nav-row-action-split"
        >
          <Columns2 className="h-3 w-3" />
        </button>
      ) : null}
      <button
        type="button"
        onClick={(event) => {
          event.stopPropagation();
          onToggleSettle(threadId, settled);
        }}
        aria-label={settled ? t("Move thread to active") : t("Settle thread")}
        className="nav-row-action-btn"
      >
        {settled ? <ArchiveRestore className="h-3 w-3" /> : <Archive className="h-3 w-3" />}
      </button>
      <button
        ref={deleteTriggerButtonRef}
        type="button"
        onClick={(event) => {
          event.stopPropagation();
          onConfirmDeleteChange(threadId, true);
        }}
        aria-label={t("Delete thread")}
        className="nav-row-action-btn nav-row-action-delete"
      >
        <Trash2 className="h-3 w-3" />
      </button>
    </div>
  );
}

/** Counts of the missions a Chief of Staff launched or watches; pressing it isolates them. */
function MissionPill({
  threadId,
  title,
  stats,
  filterActive,
  onToggle,
}: {
  readonly threadId: string;
  readonly title: string;
  readonly stats: MissionStats;
  readonly filterActive: boolean;
  readonly onToggle: (threadId: string) => void;
}) {
  const t = useT("navigation");
  const { total, live, blocked, failed, watching } = stats;
  const parts = [
    { tone: "live", count: live, label: t("{count} LIVE", { count: live }) },
    { tone: "blocked", count: blocked, label: t("{count} BLOCKED", { count: blocked }) },
    { tone: "failed", count: failed, label: t("{count} FAILED", { count: failed }) },
    { tone: "watching", count: watching, label: t("{count} WATCHING", { count: watching }) },
  ].filter(({ count }) => count > 0);
  if (parts.length === 0) {
    const label =
      total === 1
        ? t("{count} MISSION", { count: total })
        : t("{count} MISSIONS", { count: total });
    parts.push({ tone: "quiet", count: total, label });
  }
  const action = t("Filter to missions from {title}", { title });
  return (
    <button
      type="button"
      data-mission-pill={threadId}
      aria-pressed={filterActive}
      aria-label={[...parts.map(({ label }) => label), action].join(" · ")}
      title={filterActive ? t("Clear missions filter") : action}
      onClick={(event) => {
        event.stopPropagation();
        onToggle(threadId);
      }}
      className="nav-mission-pill pointer-events-auto"
    >
      {parts.map(({ tone, label }, index) => (
        <span key={tone} data-mission-count={tone}>
          {index > 0 ? " · " : ""}
          {label}
        </span>
      ))}
    </button>
  );
}

const ThreadCard = memo(function ThreadCard({
  summary,
  telemetrySummary,
  lastVisitedAt,
  nowMs,
  showPortrait,
  providerDriverByInstanceId,
  hideProjectLabel,
  chiefBadgeMode,
  hasGitHobotnicaDraft,
  isSelected,
  isRenaming,
  confirmDelete,
  confirmChiefScope,
  isDragging,
  isAnyDragging,
  dropIndicator,
  lineageRelated,
  launcherTitle,
  watcherTitle,
  missionStats,
  missionFilterActive,
  onToggleMissionFilter,
  onDragPointerDown,
  onSelect,
  onToggleSettle,
  onConfirmDeleteChange,
  onConfirmChiefEnd,
  onDelete,
  onRenameEnd,
  onOpenBeside,
}: {
  readonly summary: FlatNavThreadSummary;
  readonly telemetrySummary: TelemetryChildSummary | undefined;
  readonly lastVisitedAt: string | null;
  readonly nowMs: number;
  readonly showPortrait: boolean;
  readonly providerDriverByInstanceId: ReadonlyMap<string, string>;
  readonly hideProjectLabel: boolean;
  readonly chiefBadgeMode: "badge" | "section";
  readonly hasGitHobotnicaDraft: boolean;
  readonly isSelected: boolean;
  readonly isRenaming: boolean;
  readonly confirmDelete: boolean;
  readonly confirmChiefScope: WireOrchestrationV2ChiefOfStaffScope | null;
  readonly isDragging: boolean;
  readonly isAnyDragging: boolean;
  readonly dropIndicator: ThreadDropPlacement | null;
  readonly lineageRelated: boolean;
  readonly launcherTitle: string | null;
  readonly watcherTitle: string | null;
  readonly missionStats: MissionStats | null;
  readonly missionFilterActive: boolean;
  readonly onToggleMissionFilter: (threadId: string) => void;
  readonly onDragPointerDown: (event: ReactPointerEvent<HTMLDivElement>, threadId: string) => void;
  readonly onSelect: (threadId: string) => void;
  readonly onToggleSettle: (threadId: string, settled: boolean) => void;
  readonly onConfirmDeleteChange: (threadId: string, open: boolean) => void;
  readonly onConfirmChiefEnd: (
    threadId: string,
    scope: WireOrchestrationV2ChiefOfStaffScope | null,
  ) => void;
  readonly onDelete: (threadId: string) => void;
  readonly onRenameEnd: (threadId: string, nextTitle?: string) => void;
  readonly onOpenBeside?: ((threadId: string) => void) | undefined;
}) {
  const t = useT("navigation");

  const { thread, project, settled, activeSubagentCount, primaryPullRequest } = summary;
  const paneNumber = useCockpitStore((state) =>
    state.workspace.order.length > 1 || state.workspace.count > 1
      ? state.workspace.order.indexOf(thread.id) + 1
      : 0,
  );
  const paneCount = useCockpitStore((state) =>
    state.workspace.order.length > 1 || state.workspace.count > 1
      ? Math.max(state.workspace.count, state.workspace.order.length)
      : 0,
  );
  const plan = useThreadPlanReadout(thread.id);
  const effectiveActiveChildCount = Math.max(
    activeSubagentCount,
    telemetrySummary?.activeCount ?? 0,
  );
  const effectiveChildNeedsApproval =
    summary.childNeedsApproval || (telemetrySummary?.needsApproval ?? false);
  const effectiveChildNeedsInput =
    summary.childNeedsInput || (telemetrySummary?.needsInput ?? false);
  const effectiveChildHasPausedTask = summary.childHasPausedTask;
  const status = resolveNavSummaryStatus(summary, telemetrySummary, lastVisitedAt);

  const attentionBadge =
    status.kind === "approval" || status.kind === "input" || status.kind === "paused"
      ? status.kind
      : null;
  const canReview = attentionBadge !== null && !confirmDelete && !isRenaming;
  const tone = resolveThreadTone(status);

  const statusSlotVisibilityClass = confirmDelete || isRenaming ? "opacity-0" : "";
  const displayTitle = thread.title || t("Untitled thread");
  const reviewAriaLabel =
    status.kind === "approval"
      ? t("Review Approval for {title}", { title: displayTitle })
      : status.kind === "input"
        ? t("Review Input for {title}", { title: displayTitle })
        : status.kind === "paused"
          ? t("Review Paused for {title}", { title: displayTitle })
          : t("Review {title}", { title: displayTitle });
  // A card button cannot own another button, so an interactive card layers its content above it.
  const isLayered = canReview || (missionStats !== null && !isRenaming);
  const chiefLabel = formatChiefLabel(thread.chiefOfStaffScope, t);
  const layeredLabel =
    chiefLabel === null
      ? displayTitle
      : [displayTitle, chiefLabel, formatSpineStatusLabel(status, t)].filter(Boolean).join(" · ");
  const agentTone: AgentTone =
    effectiveChildNeedsApproval || effectiveChildHasPausedTask || status.kind === "paused"
      ? "approval"
      : effectiveChildNeedsInput
        ? "input"
        : "working";
  const cardInner = (
    <ThreadCardBody
      thread={thread}
      project={project}
      status={status}
      nowMs={nowMs}
      paneNumber={paneNumber}
      showPaneLocator={paneCount > 0}
      showPaneSpacer={true}
      hideProjectLabel={hideProjectLabel}
      chiefBadgeMode={chiefBadgeMode}
      activeChildCount={effectiveActiveChildCount}
      agentTone={agentTone}
      primaryPullRequest={primaryPullRequest}
      pullRequestCount={summary.pullRequestCount}
      hasGitHobotnicaDraft={hasGitHobotnicaDraft}
      providerDriverByInstanceId={providerDriverByInstanceId}
      plan={plan}
      isSelected={isSelected}
      showPortrait={showPortrait}
      statusSlotVisibilityClass={statusSlotVisibilityClass}
      launcherTitle={launcherTitle}
      watcherTitle={watcherTitle}
      missionReadout={
        missionStats !== null ? (
          <MissionPill
            threadId={thread.id}
            title={displayTitle}
            stats={missionStats}
            filterActive={missionFilterActive}
            onToggle={onToggleMissionFilter}
          />
        ) : undefined
      }
      canReview={canReview}
      reviewAriaLabel={reviewAriaLabel}
      onReviewAttention={
        canReview && attentionBadge !== null
          ? () => {
              const state = useCockpitStore.getState();
              const row = resolveThreadAttention(state.shell, thread.id, attentionBadge);
              state.jumpToAttention(row?.destination ?? thread.id, row?.focus);
            }
          : undefined
      }
      titleOverride={
        isRenaming ? (
          <InlineTitleRenameForm
            initialTitle={thread.title}
            inputClassName="text-ui leading-[1.3]"
            onEnd={(nextTitle) => onRenameEnd(thread.id, nextTitle)}
          />
        ) : undefined
      }
    />
  );

  return (
    <div
      data-thread-card={thread.id}
      data-nav-pane={paneNumber || undefined}
      data-pane-number={paneNumber || undefined}
      data-thread-dragging={isDragging ? "true" : undefined}
      data-thread-drop-indicator={dropIndicator ?? undefined}
      data-selected={isSelected ? "true" : undefined}
      data-chief-scope={thread.chiefOfStaffScope}
      data-lineage-related={lineageRelated ? "true" : undefined}
      data-tone={tone}
      onPointerDown={
        isRenaming || confirmDelete || confirmChiefScope !== null
          ? undefined
          : (event) => onDragPointerDown(event, thread.id)
      }
      className={`nav-thread nav-thread-card group relative rounded-[var(--radius-control)] ${
        isDragging ? "opacity-45" : ""
      }`}
    >
      {plan !== null ? <ThreadPlanTrace plan={plan} /> : null}
      {dropIndicator !== null ? (
        <div
          aria-hidden="true"
          className={`pointer-events-none absolute inset-x-1.5 z-20 h-0.5 rounded-full bg-[var(--accent-brand)] ${
            dropIndicator === "before" ? "-top-px" : "-bottom-px"
          }`}
        >
          <span className="absolute -top-[2px] -left-0.5 size-1.5 rounded-full bg-[var(--accent-brand)]" />
        </div>
      ) : null}

      {isRenaming ? (
        <div className="block w-full rounded-[var(--radius-control)] px-2.5 py-2 text-left">
          {cardInner}
        </div>
      ) : (
        <button
          type="button"
          data-focus-inset="true"
          aria-label={isLayered ? layeredLabel : undefined}
          onClick={() => onSelect(thread.id)}
          aria-current={isSelected ? "page" : undefined}
          className={`block w-full rounded-[var(--radius-control)] px-2.5 py-2 text-left ${isLayered ? "absolute inset-0 h-full" : ""} ${isAnyDragging ? "cursor-grabbing" : "cursor-pointer"}`}
        >
          {isLayered ? null : cardInner}
        </button>
      )}
      {isLayered ? (
        // Positioned so its controls paint over the select button, which takes every other click.
        <div className="pointer-events-none relative px-2.5 py-2 text-left">{cardInner}</div>
      ) : null}
      {confirmChiefScope !== null ? (
        <RowChiefOfStaffConfirm
          thread={thread}
          scope={confirmChiefScope}
          onEnd={onConfirmChiefEnd}
        />
      ) : null}

      <ThreadRowActions
        threadId={thread.id}
        settled={settled}
        confirmDelete={confirmDelete}
        hideActions={isRenaming || isAnyDragging || confirmChiefScope !== null}
        positionClassName="bottom-1.5 right-1.5"
        onToggleSettle={onToggleSettle}
        onConfirmDeleteChange={onConfirmDeleteChange}
        onDelete={onDelete}
        onOpenBeside={onOpenBeside}
      />
    </div>
  );
});

const SettledThreadRow = memo(function SettledThreadRow({
  summary,
  nowMs,
  showPortrait,
  providerDriverByInstanceId,
  hideProjectLabel,
  hasGitHobotnicaDraft,
  isSelected,
  isRenaming,
  confirmDelete,
  confirmChiefScope,
  lineageRelated,
  onSelect,
  onToggleSettle,
  onConfirmDeleteChange,
  onConfirmChiefEnd,
  onDelete,
  onRenameEnd,
  onOpenBeside,
}: {
  readonly summary: FlatNavThreadSummary;
  readonly nowMs: number;
  readonly showPortrait: boolean;
  readonly providerDriverByInstanceId: ReadonlyMap<string, string>;
  readonly hideProjectLabel: boolean;
  readonly hasGitHobotnicaDraft: boolean;
  readonly isSelected: boolean;
  readonly isRenaming: boolean;
  readonly confirmDelete: boolean;
  readonly confirmChiefScope: WireOrchestrationV2ChiefOfStaffScope | null;
  readonly lineageRelated: boolean;
  readonly onSelect: (threadId: string) => void;
  readonly onToggleSettle: (threadId: string, settled: boolean) => void;
  readonly onConfirmDeleteChange: (threadId: string, open: boolean) => void;
  readonly onConfirmChiefEnd: (
    threadId: string,
    scope: WireOrchestrationV2ChiefOfStaffScope | null,
  ) => void;
  readonly onDelete: (threadId: string) => void;
  readonly onRenameEnd: (threadId: string, nextTitle?: string) => void;
  readonly onOpenBeside?: ((threadId: string) => void) | undefined;
}) {
  const t = useT("navigation");

  const { thread, project } = summary;
  const plan = useThreadPlanReadout(thread.id);
  const ageTimestamp = thread.settledAt ?? thread.updatedAt;
  const providerKey = thread.modelSelection.instanceId || thread.providerInstanceId;
  const portraitProvider = resolvePortraitProviderDriver(providerKey, providerDriverByInstanceId);
  const resolvedEffort = extractPortraitEffort(thread.modelSelection.options);
  const hideTrailingProviderIcon = showPortrait;
  const favicon = (
    <ProjectFavicon
      project={project}
      title={project?.title ?? t("Scratch")}
      size="xs"
      className="mt-0.5 opacity-65"
    />
  );
  const portrait = showPortrait ? (
    <AgentPortrait
      provider={portraitProvider}
      model={thread.modelSelection.model}
      effort={resolvedEffort}
      chiefOfStaffScope={thread.chiefOfStaffScope}
      project={deriveProjectSlug(project)}
      threadId={thread.id}
      identityRevision={thread.activeProviderThreadId}
      mood="done"
      size={20}
      fallbackIconSize={12}
      dimmed={true}
      framed={true}
      className="mt-0.5"
    />
  ) : null;

  return (
    <div
      data-settled-thread-row={thread.id}
      data-selected={isSelected ? "true" : undefined}
      data-lineage-related={lineageRelated ? "true" : undefined}
      className="nav-thread group relative flex flex-wrap items-start rounded-[var(--radius-control)]"
    >
      {plan !== null ? <ThreadPlanTrace plan={plan} /> : null}
      {isRenaming ? (
        <div className="flex min-w-0 flex-1 items-center gap-2 rounded-[var(--radius-control)] px-2 py-1.5">
          {portrait ?? favicon}
          <InlineTitleRenameForm
            initialTitle={thread.title}
            inputClassName="text-xs"
            onEnd={(nextTitle) => onRenameEnd(thread.id, nextTitle)}
          />
        </div>
      ) : (
        <button
          type="button"
          data-focus-inset="true"
          onClick={() => onSelect(thread.id)}
          aria-current={isSelected ? "page" : undefined}
          className="flex min-w-0 flex-1 cursor-pointer items-start gap-2 rounded-[var(--radius-control)] px-2 py-1.5 text-left"
        >
          {portrait ?? favicon}
          <span className="min-w-0 flex-1">
            <span className="flex items-start gap-1.5">
              <span
                data-thread-title="true"
                title={thread.title || undefined}
                className={`line-clamp-2 min-w-0 flex-1 text-xs break-words ${
                  isSelected
                    ? "font-medium text-[var(--ink-primary)]"
                    : "text-[var(--ink-secondary)] group-hover:text-[var(--ink-primary)]"
                }`}
              >
                {thread.title || t("Untitled thread")}
              </span>
              <span
                className={`ml-auto shrink-0 text-2xs text-[var(--ink-muted)] tabular-nums transition-opacity ${
                  confirmDelete ? "opacity-0" : ""
                }`}
              >
                {formatRelativeAge(ageTimestamp, nowMs)}
              </span>
            </span>
            <span className="mt-0.5 flex items-center gap-1.5 text-2xs text-[var(--ink-muted)]">
              {showPortrait ? (
                <ProjectFavicon
                  project={project}
                  title={project?.title ?? t("Scratch")}
                  size="xs"
                  className="opacity-65"
                />
              ) : null}
              {thread.chiefOfStaffScope !== undefined ? (
                <ChiefOfStaffBadge scope={thread.chiefOfStaffScope} />
              ) : null}
              {hideProjectLabel ? null : (
                <span data-thread-project="true" className="min-w-0 truncate">
                  {project?.title ?? t("No project")}
                </span>
              )}
              {plan !== null ? <ThreadPlanChip plan={plan} /> : null}
              {thread.branch ? (
                <span
                  data-thread-branch="true"
                  title={thread.branch}
                  className="inline-flex min-w-0 items-center gap-1 font-mono"
                >
                  <GitBranch className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
                  <span className="min-w-0 truncate">{thread.branch}</span>
                </span>
              ) : null}
              {hasGitHobotnicaDraft ? (
                <span
                  data-githobotnica-draft-badge="true"
                  title={t("Draft waiting from GitHobotnica")}
                  className="inline-flex shrink-0 items-center rounded-[var(--radius-chip)] bg-[var(--surface-chip)] px-1 font-mono text-2xs font-medium text-[var(--accent-brand)]"
                >
                  {t("Draft")}
                </span>
              ) : null}
              {!hideTrailingProviderIcon ? (
                <span className="ml-auto shrink-0">
                  <ProviderIcon provider={portraitProvider} size={11} colored />
                </span>
              ) : null}
            </span>
          </span>
        </button>
      )}
      {confirmChiefScope !== null ? (
        <RowChiefOfStaffConfirm
          thread={thread}
          scope={confirmChiefScope}
          onEnd={onConfirmChiefEnd}
        />
      ) : null}

      <ThreadRowActions
        threadId={thread.id}
        settled={summary.settled}
        confirmDelete={confirmDelete}
        hideActions={isRenaming || confirmChiefScope !== null}
        positionClassName="bottom-1.5 right-1.5"
        onToggleSettle={onToggleSettle}
        onConfirmDeleteChange={onConfirmDeleteChange}
        onDelete={onDelete}
        onOpenBeside={onOpenBeside}
      />
    </div>
  );
});

function withOpenBesideItem(
  payload: ContextMenuPayload,
  threadId: string,
  onOpenBeside: (threadId: string) => void,
): ContextMenuPayload {
  const { label, items } = resolveContextMenuContent(payload);
  if (items.length === 0) return payload;
  const openIndex = items.findIndex((item) => item.id === "open-thread");
  const openBeside = {
    kind: "action" as const,
    id: "open-beside",
    label: getT("navigation")("Open beside"),
    onSelect: () => onOpenBeside(threadId),
  };
  return {
    kind: "custom",
    label,
    items:
      openIndex === -1
        ? [openBeside, { kind: "separator", id: "sep-open-beside" }, ...items]
        : [...items.slice(0, openIndex + 1), openBeside, ...items.slice(openIndex + 1)],
  };
}

export const NavRail = memo(function NavRail({
  collapsed = false,
  searchInputRef,
  onStartDraft,
  isOverlay = false,
  onCloseOverlay,
  choosingPane = false,
  onOpenBeside,
}: NavRailProps) {
  const t = useT("navigation");
  const isSpine = collapsed && !isOverlay;
  const projectsById = useCockpitStore((state) => state.shell.projectsById);
  const synchronized = useCockpitStore((state) => state.shell.synchronized);
  const olderSettledLoading = useCockpitStore((state) => state.shell.olderSettledLoading);
  const providerDriverByInstanceId = useCockpitStore(
    useMemo(() => createNavProviderSelector(), []),
  );
  const workspaceOrder = useCockpitStore((state) => state.workspace.order);
  const paneChoice = useCockpitStore((state) => (choosingPane ? state.workspace : null));
  const activeThreadId = useCockpitStore((state) => state.activeThreadId);
  const activeProjectionThread = useCockpitStore((state) => {
    const thread = state.activeThread.projection?.thread;
    return thread && isThreadSettled(thread) ? thread : null;
  });
  const selectedProjectFilterId = useCockpitStore((state) => state.selectedProjectFilterId);
  const telemetryByRootThreadId = useCockpitStore(useMemo(() => createNavTelemetrySelector(), []));
  const pendingGitHobotnicaDrafts = useCockpitStore((state) => state.pendingGitHobotnicaDrafts);
  const lastVisitedAtByThreadId = useCockpitStore((state) => state.lastVisitedAtByThreadId);
  const settledShelfExpanded = useCockpitStore(
    (state) => state.uiPrefs.settledShelfExpanded === true,
  );
  const showClaudeVillePortraits = useCockpitStore(
    (state) => state.uiPrefs.showClaudeVillePortraits !== false,
  );
  const claudeVillePortraitStatus = useClaudeVillePortraitStatus(showClaudeVillePortraits);
  const portraitsEnabledAndAvailable =
    showClaudeVillePortraits && claudeVillePortraitStatus.available;
  const setSettledShelfExpanded = useCockpitStore((state) => state.setSettledShelfExpanded);
  const setSidebarCollapsed = useCockpitStore((state) => state.setSidebarCollapsed);
  const toggleSidebarCollapsed = useCockpitStore((state) => state.toggleSidebarCollapsed);
  const setNavOverlayOpen = useCockpitStore((state) => state.setNavOverlayOpen);
  const setSelectedProjectFilterId = useCockpitStore((state) => state.setSelectedProjectFilterId);
  const openAddProjectModal = useCockpitStore((state) => state.openAddProjectModal);
  const selectThread = useCockpitStore((state) => state.selectThread);
  const dispatchCommand = useCockpitStore((state) => state.dispatchCommand);
  const setThreadChiefOfStaff = useCockpitStore((state) => state.setThreadChiefOfStaff);
  const loadOlderSettledThreads = useCockpitStore((state) => state.loadOlderSettledThreads);

  const [query, setQuery] = useState("");
  const [groupByProject, setGroupByProject] = useState<boolean>(readGroupByProjectPref);
  const [collapsedSectors, setCollapsedSectors] = useState<Readonly<Record<string, boolean>>>({});
  const [renamingThreadId, setRenamingThreadId] = useState<string | null>(null);
  const [confirmDeleteThreadId, setConfirmDeleteThreadId] = useState<string | null>(null);
  const [chiefConfirm, setChiefConfirm] = useState<{
    readonly threadId: string;
    readonly scope: WireOrchestrationV2ChiefOfStaffScope;
    /** The view the question was asked in; it goes stale with that view. */
    readonly context: string;
    /** Asked from the spine and waiting for the sidebar to expand. */
    readonly onSpine: boolean;
  } | null>(null);
  const [missionFilterId, setMissionFilterId] = useState<string | null>(null);
  const [lineageAnchorId, setLineageAnchorId] = useState<string | null>(null);
  const [removeProjectTarget, setRemoveProjectTarget] = useState<NavProjectRef | null>(null);
  const [dragState, setDragState] = useState<ActiveThreadDragState | null>(null);
  const [pendingOrderOverrides, setPendingOrderOverrides] = useState<
    Readonly<Record<string, PendingThreadOrderOverride>>
  >({});

  const navRef = useRef<HTMLElement | null>(null);
  const chiefSectionHeadingId = useId();
  const sessionsSectionHeadingId = useId();
  const spineExpandRef = useRef<HTMLButtonElement | null>(null);
  const railCollapseRef = useRef<HTMLButtonElement | null>(null);
  const pendingToggleFocusRef = useRef<"expand" | "collapse" | null>(null);
  const overlayDialogRef = useRef<HTMLDivElement | null>(null);
  const orderBatchTokenRef = useRef(0);
  const dragCleanupRef = useRef<(() => void) | null>(null);
  const clickSuppressCleanupRef = useRef<(() => void) | null>(null);
  const nowMs = useNowMinute();

  useRestoreFocus(isOverlay, searchInputRef);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- cleans up window pointer drag listeners and body cursor state if NavRail unmounts mid-drag
  useEffect(
    () => () => {
      dragCleanupRef.current?.();
      clickSuppressCleanupRef.current?.();
    },
    [],
  );

  const projects = useMemo<ReadonlyArray<WireOrchestrationProjectShell>>(
    () =>
      Object.values(projectsById)
        .filter((project) => project.archivedAt == null)
        .toSorted((left, right) => {
          const leftPinned = left.pinnedAt != null ? 1 : 0;
          const rightPinned = right.pinnedAt != null ? 1 : 0;
          if (leftPinned !== rightPinned) return rightPinned - leftPinned;
          return left.title.localeCompare(right.title);
        }),
    [projectsById],
  );

  const scopedProject = useMemo(
    () =>
      selectedProjectFilterId !== null
        ? (projects.find((project) => project.id === selectedProjectFilterId) ?? null)
        : null,
    [projects, selectedProjectFilterId],
  );
  const effectiveSelectedProjectId = scopedProject?.id ?? null;

  const confirmContext = JSON.stringify([activeThreadId, effectiveSelectedProjectId, query]);
  // Another selection, search, project or a collapse makes an open replacement question stale.
  if (chiefConfirm !== null) {
    if (chiefConfirm.context !== confirmContext || (isSpine && !chiefConfirm.onSpine)) {
      setChiefConfirm(null);
    } else if (!isSpine && chiefConfirm.onSpine) {
      setChiefConfirm({ ...chiefConfirm, onSpine: false });
    }
  }

  const missionLauncher = useCockpitStore((state) => {
    const thread = missionFilterId === null ? undefined : state.shell.threadsById[missionFilterId];
    return thread?.chiefOfStaffScope !== undefined &&
      isListedOrchestratorThread(thread) &&
      (thread.chiefOfStaffScope === "global" ||
        effectiveSelectedProjectId === null ||
        thread.projectId === effectiveSelectedProjectId)
      ? thread
      : null;
  });
  // A launcher that lost its role or left the project scope takes its filter with it for good.
  if (missionFilterId !== null && missionLauncher === null) setMissionFilterId(null);
  // The spine has no chip to clear the filter with, so it keeps showing every thread.
  const activeMission = isSpine ? null : missionLauncher;
  const activeMissionId = activeMission?.id ?? null;

  const orderOverrideStates = useCockpitStore(
    useShallow((state) => {
      const entries = Object.entries(pendingOrderOverrides);
      if (entries.length === 0) return EMPTY_ORDER_OVERRIDE_STATES;
      const next: Record<string, string | null> = {};
      for (const [threadId, entry] of entries) {
        const thread = state.shell.threadsById[threadId];
        if (!thread) {
          if (entry.settled) next[threadId] = null;
          continue;
        }
        const currentKey = thread.activeOrderKey || null;
        if (entry.settled && (currentKey === entry.orderKey || currentKey !== entry.previousKey)) {
          next[threadId] = null;
          continue;
        }
        next[threadId] = entry.orderKey;
      }
      return next;
    }),
  );
  // Permanently drop echoed/superseded settled overrides so a later move back to previousKey cannot resurrect them.
  const obsoleteOrderOverrideIds = Object.entries(orderOverrideStates)
    .filter(([, value]) => value === null)
    .map(([threadId]) => threadId);
  if (obsoleteOrderOverrideIds.length > 0) {
    setPendingOrderOverrides((prev) => {
      let changed = false;
      const next: Record<string, PendingThreadOrderOverride> = { ...prev };
      for (const threadId of obsoleteOrderOverrideIds) {
        if (next[threadId]?.settled) {
          delete next[threadId];
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }
  const activeOrderKeyOverrides = useMemo(() => {
    let next: Record<string, string> | undefined;
    for (const [threadId, orderKey] of Object.entries(orderOverrideStates)) {
      if (orderKey === null) continue;
      next ??= {};
      next[threadId] = orderKey;
    }
    return next;
  }, [orderOverrideStates]);

  const selectThreads = useMemo(
    () =>
      createNavThreadsSelector({
        projectFilterId: effectiveSelectedProjectId,
        query,
        ...(activeOrderKeyOverrides ? { orderKeyOverrides: activeOrderKeyOverrides } : {}),
      }),
    [activeOrderKeyOverrides, effectiveSelectedProjectId, query],
  );
  const scopedThreads = useCockpitStore(selectThreads);
  const flatThreads = useMemo<FlatNavThreadsResult>(() => {
    if (activeMission === null) return scopedThreads;
    const keep = ({ thread }: FlatNavThreadSummary) => isInMission(thread, activeMission);
    const settled = scopedThreads.settled.filter(keep);
    return {
      active: scopedThreads.active.filter(keep),
      settled,
      settledTotalCount: settled.length,
      unloadedSettledCount: scopedThreads.unloadedSettledCount,
    };
  }, [activeMission, scopedThreads]);

  // Lineage spans projects and searches, so it reads the whole loaded fleet, not the filtered rows.
  const selectFleet = useMemo(() => createNavThreadsSelector(), []);
  const isNarrowed = effectiveSelectedProjectId !== null || query.trim().length > 0;
  const fleetThreads = useCockpitStore(isNarrowed ? selectFleet : selectThreads);
  const fleetById = useMemo(
    () =>
      new Map(
        [...fleetThreads.active, ...fleetThreads.settled].map(({ thread }) => [thread.id, thread]),
      ),
    [fleetThreads],
  );
  const missionLinks = useMemo(() => indexMissionLinks(fleetThreads), [fleetThreads]);
  const readMissionStats = useMemo(() => createMissionStatsReader(), []);
  const missionStatsBySupervisor = useMemo(
    () => readMissionStats(missionLinks, telemetryByRootThreadId),
    [missionLinks, readMissionStats, telemetryByRootThreadId],
  );
  const lineageAnchor = lineageAnchorId === null ? undefined : fleetById.get(lineageAnchorId);
  const isLineageRelated = ({ thread }: FlatNavThreadSummary) =>
    lineageAnchor !== undefined &&
    (supervises(lineageAnchor, thread) || supervises(thread, lineageAnchor));

  const showProjectSectors = groupByProject && scopedProject === null;
  // The command tier above everything else. Grouping leaves each project's own role in its sector.
  const commandTierRows = flatThreads.active.filter((summary) =>
    showProjectSectors ? summary.thread.chiefOfStaffScope === "global" : isChiefRow(summary),
  );
  const regularRows = flatThreads.active.filter((summary) => !isChiefRow(summary));

  const projectSectors = useMemo<ReadonlyArray<ProjectSectorGroup>>(() => {
    if (!showProjectSectors) return [];
    const toneRank = (tone: SectorPipTone | null): number => {
      switch (tone) {
        case "needs":
          return 4;
        case "failed":
          return 3;
        case "input":
          return 2;
        case "working":
          return 1;
        case null:
          return 0;
      }
    };
    const byKey = new Map<
      string,
      {
        readonly key: string;
        readonly title: string;
        readonly project: WireOrchestrationProjectShell | null;
        readonly items: FlatNavThreadSummary[];
        aggregateTone: SectorPipTone | null;
      }
    >();
    // Sectors follow the first thread that is not a Project Chief of Staff: a reorder never gives
    // that row a key, so counting it would move its sector past the ones just reordered.
    // The global role coordinates every project and sits above all sectors instead.
    const isProjectChief = ({ thread }: FlatNavThreadSummary) =>
      thread.chiefOfStaffScope === "project";
    const sectorOrder = [
      ...flatThreads.active.filter((summary) => !isChiefRow(summary)),
      ...flatThreads.active
        .filter(isProjectChief)
        .toSorted((left, right) =>
          (left.project?.title ?? "").localeCompare(right.project?.title ?? ""),
        ),
    ];
    for (const summary of sectorOrder) {
      const key = summary.project?.id ?? "__no_project__";
      let sector = byKey.get(key);
      if (sector === undefined) {
        sector = {
          key,
          title: summary.project?.title ?? t("No project"),
          project: summary.project,
          items: [],
          aggregateTone: null,
        };
        byKey.set(key, sector);
      }
      sector.items.push(summary);
      const status = resolveNavSummaryStatus(
        summary,
        telemetryByRootThreadId.get(summary.thread.id),
        lastVisitedAtByThreadId[summary.thread.id] ?? summary.thread.lastVisitedAt ?? null,
      );
      const tone = resolveThreadTone(status);
      const pipTone: SectorPipTone | null = tone && tone !== "done" ? tone : null;
      if (toneRank(pipTone) > toneRank(sector.aggregateTone)) {
        sector.aggregateTone = pipTone;
      }
    }
    for (const sector of byKey.values()) {
      sector.items.sort(
        (left, right) => chiefOfStaffRank(left.thread) - chiefOfStaffRank(right.thread),
      );
    }
    return Array.from(byKey.values());
  }, [flatThreads.active, lastVisitedAtByThreadId, showProjectSectors, t, telemetryByRootThreadId]);

  const spineEntries = useMemo(() => {
    const all = flatThreads.active;
    const openIds = new Set([...workspaceOrder, activeThreadId]);
    // Chiefs of Staff and open threads never overflow; the rest fill the remaining reticles.
    const picked = new Set(
      all.flatMap((entry) =>
        isChiefRow(entry) || openIds.has(entry.thread.id) ? [entry.thread.id] : [],
      ),
    );
    for (const entry of all) {
      if (picked.size >= SPINE_MAX_RETICLES) break;
      picked.add(entry.thread.id);
    }
    const visible = all.filter((entry) => picked.has(entry.thread.id));
    return {
      chiefs: visible.filter(isChiefRow),
      regular: visible.filter((entry) => !isChiefRow(entry)),
      overflowCount: all.length - visible.length,
    };
  }, [activeThreadId, flatThreads.active, workspaceOrder]);

  const latestNavRef = useRef<{
    readonly flatThreads: FlatNavThreadsResult;
    readonly orderKeyOverrides: typeof activeOrderKeyOverrides;
    readonly showProjectSectors: boolean;
    readonly projectSectors: ReadonlyArray<ProjectSectorGroup>;
    readonly confirmContext: string;
  }>({
    flatThreads,
    orderKeyOverrides: activeOrderKeyOverrides,
    showProjectSectors,
    projectSectors,
    confirmContext,
  });

  const handleSelectThread = useCallback(
    (threadId: string) => {
      if (choosingPane && onOpenBeside) {
        setQuery("");
        onOpenBeside(threadId);
        return;
      }
      selectThread(threadId);
      if (isOverlay) onCloseOverlay?.();
    },
    [selectThread, isOverlay, onCloseOverlay, choosingPane, onOpenBeside],
  );

  const handleStartDraftFromNav = (projectId?: string | null) => {
    onStartDraft(projectId);
    if (isOverlay && !choosingPane) onCloseOverlay?.();
  };

  const handleOpenAddProject = () => {
    openAddProjectModal();
    if (isOverlay) onCloseOverlay?.();
  };

  const closeRemoveProjectDialog = useCallback(() => setRemoveProjectTarget(null), []);

  const handleProjectContextMenu = (
    project: NavProjectRef,
    event: ReactMouseEvent<HTMLButtonElement>,
    closeSwitcher: () => void,
  ) => {
    if (prefersNativeContextMenu(event)) return;
    event.preventDefault();
    event.stopPropagation();
    const { x, y } = resolveContextMenuCoords(event, event.currentTarget);
    const block = projectRemovalBlock(project, useCockpitStore.getState().serverConfig.config);
    openContextMenu(
      x,
      y,
      {
        kind: "custom",
        label: t("Project {project}", { project: project.title }),
        items: [
          {
            kind: "action",
            id: "select-project",
            label: t("Select project"),
            checked: selectedProjectFilterId === project.id,
            onSelect: () => {
              closeSwitcher();
              setSelectedProjectFilterId(project.id);
            },
          },
          { kind: "separator", id: "project-separator" },
          {
            kind: "action",
            id: "remove-project",
            label:
              block === "built-in"
                ? t("Built-in workspace cannot be removed")
                : block === "loading"
                  ? t("Remove project (loading settings)")
                  : t("Remove project"),
            danger: block === null,
            disabled: block !== null,
            onSelect: () => {
              closeSwitcher();
              setRemoveProjectTarget(project);
            },
          },
        ],
      },
      { returnFocusTo: event.currentTarget },
    );
  };

  const readReorderScope = (threadId: string) => {
    // Pinned Chief of Staff rows keep their place, and the server rejects reordering them.
    const reorderableIds = (items: ReadonlyArray<FlatNavThreadSummary>) =>
      items.flatMap(({ thread }) => (thread.chiefOfStaffScope === undefined ? [thread.id] : []));
    const current = latestNavRef.current;
    if (current.showProjectSectors) {
      const sector = current.projectSectors.find((group) =>
        group.items.some((entry) => entry.thread.id === threadId),
      );
      if (sector !== undefined) {
        const containerEl =
          Array.from(
            navRef.current?.querySelectorAll<HTMLElement>("[data-sector-threads]") ?? [],
          ).find((el) => el.dataset.sectorThreads === sector.key) ?? null;
        return {
          visibleIds: reorderableIds(sector.items),
          containerEl,
        };
      }
    }
    return {
      visibleIds: reorderableIds(current.flatThreads.active),
      containerEl:
        navRef.current?.querySelector<HTMLElement>('[data-thread-section="active"]') ?? null,
    };
  };

  const commitActiveReorder = (
    draggedId: string,
    targetId: string,
    placement: ThreadDropPlacement,
  ) => {
    const currentShell = useCockpitStore.getState().shell;
    const { orderKeyOverrides } = latestNavRef.current;
    const visibleOrderedIds = readReorderScope(draggedId).visibleIds;
    const fullFlat = selectFlatNavThreads(
      currentShell,
      orderKeyOverrides ? { orderKeyOverrides } : undefined,
    );
    const fullOrderedThreads = fullFlat.active
      .map((entry) => entry.thread)
      .filter((thread) => thread.chiefOfStaffScope === undefined);
    const updates = planThreadReorder({
      fullOrderedThreads,
      visibleOrderedIds,
      draggedId,
      targetId,
      placement,
    });
    if (updates.length === 0) return;

    const batchToken = ++orderBatchTokenRef.current;
    setPendingOrderOverrides((prev) => {
      const next: Record<string, PendingThreadOrderOverride> = { ...prev };
      for (const update of updates) {
        const thread = currentShell.threadsById[update.threadId];
        next[update.threadId] = {
          orderKey: update.orderKey,
          previousKey: thread?.activeOrderKey || null,
          settled: false,
          token: batchToken,
        };
      }
      return next;
    });

    void Promise.allSettled(
      updates.map((update) =>
        dispatchCommand({
          type: "thread.active.reorder",
          commandId: newClientId("cmd"),
          threadId: update.threadId,
          orderKey: update.orderKey,
        }),
      ),
    ).then((results) => {
      const latestThreads = useCockpitStore.getState().shell.threadsById;
      setPendingOrderOverrides((prev) => {
        let changed = false;
        const next: Record<string, PendingThreadOrderOverride> = { ...prev };
        for (let idx = 0; idx < updates.length; idx += 1) {
          const { threadId } = updates[idx]!;
          const existing = next[threadId];
          if (!existing || existing.token !== batchToken) continue;
          changed = true;
          const latestThread = latestThreads[threadId];
          const latestKey = latestThread?.activeOrderKey || null;
          if (
            results[idx]?.status === "rejected" ||
            !latestThread ||
            latestKey === existing.orderKey ||
            latestKey !== existing.previousKey
          ) {
            delete next[threadId];
          } else {
            next[threadId] = { ...existing, settled: true };
          }
        }
        return changed ? next : prev;
      });
    });
  };

  const handleCardDragPointerDown = (
    event: ReactPointerEvent<HTMLDivElement>,
    threadId: string,
  ) => {
    if (event.button !== 0 || event.pointerType === "touch") return;
    if (query.trim().length > 0) return;
    if (isNonDraggableTarget(event.target)) return;

    const { visibleIds } = readReorderScope(threadId);
    if (visibleIds.length < 2 || !visibleIds.includes(threadId)) return;

    const win = globalThis.window;
    if (!win) return;

    dragCleanupRef.current?.();
    clickSuppressCleanupRef.current?.();

    const startX = event.clientX;
    const startY = event.clientY;
    const pointerId = event.pointerId;
    let activated = false;
    let latestClientY = startY;
    let latestTargetId: string | null = null;
    let latestPlacement: ThreadDropPlacement | null = null;
    let scrollRafId: number | null = null;
    let prevUserSelect: string | null = null;
    let prevCursor: string | null = null;

    const resolveDropTargetAt = (clientY: number) => {
      const scope = readReorderScope(threadId);
      return resolveSectionDropTarget(scope.containerEl, clientY, scope.visibleIds, threadId);
    };

    const updateDropTarget = (clientY: number) => {
      const next = resolveDropTargetAt(clientY);
      if (next.targetId !== latestTargetId || next.placement !== latestPlacement) {
        latestTargetId = next.targetId;
        latestPlacement = next.placement;
        setDragState({
          threadId,
          targetId: next.targetId,
          placement: next.placement,
        });
      }
    };

    const stopAutoScroll = () => {
      if (scrollRafId !== null) {
        win.cancelAnimationFrame(scrollRafId);
        scrollRafId = null;
      }
    };

    const stepAutoScroll = () => {
      scrollRafId = null;
      if (!activated) return;
      const navEl = navRef.current;
      if (!navEl || navEl.scrollHeight <= navEl.clientHeight) return;
      const rect = navEl.getBoundingClientRect();
      let delta = 0;
      if (latestClientY < rect.top + DRAG_AUTOSCROLL_EDGE_PX) {
        const ratio = Math.min(
          1,
          (rect.top + DRAG_AUTOSCROLL_EDGE_PX - latestClientY) / DRAG_AUTOSCROLL_EDGE_PX,
        );
        delta = -Math.ceil(ratio * DRAG_AUTOSCROLL_MAX_PX);
      } else if (latestClientY > rect.bottom - DRAG_AUTOSCROLL_EDGE_PX) {
        const ratio = Math.min(
          1,
          (latestClientY - (rect.bottom - DRAG_AUTOSCROLL_EDGE_PX)) / DRAG_AUTOSCROLL_EDGE_PX,
        );
        delta = Math.ceil(ratio * DRAG_AUTOSCROLL_MAX_PX);
      }
      if (delta === 0) return;
      const before = navEl.scrollTop;
      navEl.scrollTop = Math.max(
        0,
        Math.min(navEl.scrollHeight - navEl.clientHeight, before + delta),
      );
      if (navEl.scrollTop !== before) {
        updateDropTarget(latestClientY);
        scrollRafId = win.requestAnimationFrame(stepAutoScroll);
      }
    };

    const maybeStartAutoScroll = () => {
      const navEl = navRef.current;
      if (!navEl || navEl.scrollHeight <= navEl.clientHeight) {
        stopAutoScroll();
        return;
      }
      const rect = navEl.getBoundingClientRect();
      const nearEdge =
        latestClientY < rect.top + DRAG_AUTOSCROLL_EDGE_PX ||
        latestClientY > rect.bottom - DRAG_AUTOSCROLL_EDGE_PX;
      if (!nearEdge) {
        stopAutoScroll();
        return;
      }
      if (scrollRafId === null) {
        scrollRafId = win.requestAnimationFrame(stepAutoScroll);
      }
    };

    const cleanup = () => {
      stopAutoScroll();
      win.removeEventListener("pointermove", onPointerMove);
      win.removeEventListener("pointerup", onPointerUp);
      win.removeEventListener("pointercancel", onCancel);
      win.removeEventListener("keydown", onKeyDown, true);
      win.removeEventListener("blur", onCancel);
      if (prevUserSelect !== null) {
        document.body.style.userSelect = prevUserSelect;
        prevUserSelect = null;
      }
      if (prevCursor !== null) {
        document.body.style.cursor = prevCursor;
        prevCursor = null;
      }
      if (dragCleanupRef.current === cleanup) {
        dragCleanupRef.current = null;
      }
      if (activated) {
        setDragState(null);
      }
    };

    const installClickSuppression = (ignoreEvent?: Event) => {
      const clearSuppression = (event?: Event) => {
        if (ignoreEvent !== undefined && event === ignoreEvent) return;
        win.removeEventListener("click", onClickCapture, true);
        win.removeEventListener("pointerdown", clearSuppression, true);
        win.removeEventListener("keydown", clearSuppression, true);
        if (clickSuppressCleanupRef.current === clearSuppression) {
          clickSuppressCleanupRef.current = null;
        }
      };
      const onClickCapture = (clickEvent: MouseEvent) => {
        clickEvent.preventDefault();
        clickEvent.stopPropagation();
        clearSuppression();
      };
      win.addEventListener("click", onClickCapture, true);
      win.addEventListener("pointerdown", clearSuppression, true);
      win.addEventListener("keydown", clearSuppression, true);
      clickSuppressCleanupRef.current = clearSuppression;
    };

    const onPointerMove = (moveEvent: PointerEvent) => {
      if (moveEvent.pointerId !== pointerId) return;
      latestClientY = moveEvent.clientY;
      if (!activated) {
        if (
          Math.hypot(moveEvent.clientX - startX, moveEvent.clientY - startY) <
          DRAG_ACTIVATION_DISTANCE_PX
        ) {
          return;
        }
        activated = true;
        closeContextMenu();
        win.getSelection()?.removeAllRanges();
        prevUserSelect = document.body.style.userSelect;
        prevCursor = document.body.style.cursor;
        document.body.style.userSelect = "none";
        document.body.style.cursor = "grabbing";
        setDragState({
          threadId,
          targetId: null,
          placement: null,
        });
      }
      updateDropTarget(moveEvent.clientY);
      maybeStartAutoScroll();
    };

    const onPointerUp = (upEvent: PointerEvent) => {
      if (upEvent.pointerId !== pointerId) return;
      const didDrag = activated;
      // Re-resolve against the rendered cards: a shell update may have moved them since the last pointermove.
      const drop = didDrag ? resolveDropTargetAt(upEvent.clientY) : null;
      cleanup();
      if (drop === null) return;
      installClickSuppression();
      if (drop.targetId !== null && drop.placement !== null) {
        commitActiveReorder(threadId, drop.targetId, drop.placement);
      }
    };

    const onCancel = () => {
      const didDrag = activated;
      cleanup();
      if (didDrag) {
        installClickSuppression();
      }
    };

    const onKeyDown = (keyEvent: KeyboardEvent) => {
      if (keyEvent.key !== "Escape" || !activated) return;
      keyEvent.preventDefault();
      keyEvent.stopPropagation();
      cleanup();
      installClickSuppression(keyEvent);
    };

    dragCleanupRef.current = cleanup;
    win.addEventListener("pointermove", onPointerMove);
    win.addEventListener("pointerup", onPointerUp);
    win.addEventListener("pointercancel", onCancel);
    win.addEventListener("keydown", onKeyDown, true);
    win.addEventListener("blur", onCancel);
  };
  const dragPointerDownRef = useRef(handleCardDragPointerDown);
  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- pointer events and drops need the committed drag handler and visible order across card memoization
  useLayoutEffect(() => {
    dragPointerDownRef.current = handleCardDragPointerDown;
    latestNavRef.current = {
      flatThreads,
      orderKeyOverrides: activeOrderKeyOverrides,
      showProjectSectors,
      projectSectors,
      confirmContext,
    };
  });
  const onCardDragPointerDown = useCallback<typeof handleCardDragPointerDown>(
    (event, threadId) => dragPointerDownRef.current(event, threadId),
    [],
  );

  const handleToggleSettle = useCallback(
    (threadId: string, settled: boolean) => {
      void dispatchCommand(
        settled
          ? {
              type: "thread.unsettle",
              commandId: newClientId("cmd"),
              threadId,
              reason: "user",
            }
          : {
              type: "thread.settle",
              commandId: newClientId("cmd"),
              threadId,
            },
      ).catch((error: unknown) =>
        reportCommandFailure(settled ? "move thread to active" : "settle thread", error),
      );
    },
    [dispatchCommand],
  );

  const handleDeleteThread = useCallback(
    (threadId: string) => {
      void dispatchCommand({
        type: "thread.delete",
        commandId: newClientId("cmd"),
        threadId,
      })
        .then(() => {
          const state = useCockpitStore.getState();
          if (state.workspace.order.includes(threadId)) state.closePane(threadId);
          else if (state.activeThreadId === threadId) state.selectThread(null);
        })
        .catch((error: unknown) => reportCommandFailure("delete thread", error));
    },
    [dispatchCommand],
  );

  const handleRenameEnd = useCallback(
    (threadId: string, nextTitle?: string) => {
      setRenamingThreadId(null);
      if (!nextTitle) return;
      void dispatchCommand({
        type: "thread.metadata.update",
        commandId: newClientId("cmd"),
        threadId,
        title: nextTitle,
      }).catch((error: unknown) => reportCommandFailure("rename thread", error));
    },
    [dispatchCommand],
  );

  const handleConfirmDeleteChange = useCallback((threadId: string, open: boolean) => {
    if (open) {
      setRenamingThreadId(null);
      setChiefConfirm(null);
    }
    setConfirmDeleteThreadId(open ? threadId : null);
  }, []);

  const handleConfirmChiefEnd = useCallback(
    (threadId: string, scope: WireOrchestrationV2ChiefOfStaffScope | null) => {
      setChiefConfirm(null);
      if (scope !== null) void setThreadChiefOfStaff(threadId, scope);
    },
    [setThreadChiefOfStaff],
  );

  const changeMissionFilter = useCallback((launcherId: string | null) => {
    setChiefConfirm(null);
    setMissionFilterId(launcherId);
  }, []);
  const handleToggleMissionFilter = useCallback(
    (threadId: string) => changeMissionFilter(threadId === activeMissionId ? null : threadId),
    [activeMissionId, changeMissionFilter],
  );

  const trackLineage = (target: EventTarget | null) => {
    const row =
      dragState === null && target instanceof Element
        ? target.closest<HTMLElement>("[data-thread-card],[data-settled-thread-row]")
        : null;
    const id = row?.dataset.threadCard ?? row?.dataset.settledThreadRow;
    // Rows without lineage highlight nothing, so hovering them must not re-render the rail.
    const hasLineage =
      id !== undefined &&
      (missionStatsBySupervisor.has(id) ||
        missionLinks.watchersByTarget.has(id) ||
        fleetById.get(id)?.launchedByThreadId !== undefined);
    setLineageAnchorId(hasLineage ? id : null);
  };
  const lineageHandlers = {
    onPointerOver: (event: ReactPointerEvent<HTMLElement>) => trackLineage(event.target),
    onPointerLeave: () => setLineageAnchorId(null),
    onFocus: (event: ReactFocusEvent<HTMLElement>) => trackLineage(event.target),
    onBlur: (event: ReactFocusEvent<HTMLElement>) => {
      if (!event.currentTarget.contains(event.relatedTarget)) setLineageAnchorId(null);
    },
  };

  const handleMoveThread = (threadId: string, move: ThreadMenuMove) => {
    const visibleIds = readReorderScope(threadId).visibleIds;
    const index = visibleIds.indexOf(threadId);
    const targetId =
      move === "top" ? visibleIds[0] : visibleIds[move === "up" ? index - 1 : index + 1];
    if (index === -1 || targetId === undefined || targetId === threadId) return;
    commitActiveReorder(threadId, targetId, move === "down" ? "after" : "before");
  };

  const revealThreadRow = (threadId: string) => {
    if (isSpine) {
      setSidebarCollapsed(false);
      // The spine ignores the mission filter, which could hide the row once expanded.
      setMissionFilterId(null);
    }
    const sector = latestNavRef.current.projectSectors.find((group) =>
      group.items.some((entry) => entry.thread.id === threadId),
    );
    if (sector !== undefined) setCollapsedSectors((prev) => ({ ...prev, [sector.key]: false }));
  };

  const handleNavContextMenu = (event: ReactMouseEvent<HTMLElement>) => {
    if (prefersNativeContextMenu(event) || isNativeEditableContextTarget(event.target)) return;
    const rowEl =
      event.target instanceof Element
        ? event.target.closest<HTMLElement>(
            "[data-thread-card],[data-settled-thread-row],[data-remote-active-row],[data-remote-settled-row]",
          )
        : null;
    if (!rowEl) return;
    event.preventDefault();
    const cardId = rowEl.dataset.threadCard;
    const section = rowEl.closest<HTMLElement>("[data-thread-section]")?.dataset.threadSection;
    const reorderable =
      !isSpine && cardId !== undefined && query.trim().length === 0 && section === "active";
    const sectionIds = reorderable ? readReorderScope(cardId).visibleIds : [];
    const rowIndex = cardId !== undefined ? sectionIds.indexOf(cardId) : -1;
    const rowButton =
      rowEl instanceof HTMLButtonElement
        ? rowEl
        : rowEl.querySelector<HTMLElement>(":scope > button");
    const { x, y } = resolveContextMenuCoords(event, rowButton ?? rowEl);
    const rowThreadId =
      cardId ??
      rowEl.dataset.settledThreadRow ??
      rowEl.dataset.remoteActiveRow ??
      rowEl.dataset.remoteSettledRow;
    const isActiveMission = rowThreadId !== undefined && rowThreadId === activeMissionId;
    const rowPayload: ContextMenuPayload = {
      kind: "nav-row",
      rowEl,
      onStartDraft: handleStartDraftFromNav,
      onSelect: handleSelectThread,
      onRename: (id) => {
        revealThreadRow(id);
        setConfirmDeleteThreadId(null);
        setChiefConfirm(null);
        setRenamingThreadId(id);
      },
      onRequestDelete: (id) => {
        revealThreadRow(id);
        setRenamingThreadId(null);
        setChiefConfirm(null);
        setConfirmDeleteThreadId(id);
      },
      onRequestChiefOfStaffReplace: (id, scope) => {
        revealThreadRow(id);
        setRenamingThreadId(null);
        setConfirmDeleteThreadId(null);
        setChiefConfirm({
          threadId: id,
          scope,
          context: latestNavRef.current.confirmContext,
          onSpine: isSpine,
        });
      },
      ...(reorderable && cardId !== undefined && rowIndex !== -1
        ? {
            reorder: {
              canMoveUp: rowIndex > 0,
              canMoveDown: rowIndex < sectionIds.length - 1,
              onMove: (move: ThreadMenuMove) => handleMoveThread(cardId, move),
            },
          }
        : {}),
      ...(rowThreadId !== undefined &&
      (isActiveMission || missionStatsBySupervisor.has(rowThreadId))
        ? {
            missionFilter: {
              active: isActiveMission,
              onToggle: () => {
                if (isSpine) setSidebarCollapsed(false);
                changeMissionFilter(isActiveMission ? null : rowThreadId);
              },
            },
          }
        : {}),
    };
    openContextMenu(
      x,
      y,
      onOpenBeside && rowThreadId
        ? withOpenBesideItem(rowPayload, rowThreadId, onOpenBeside)
        : rowPayload,
      rowButton ? { returnFocusTo: rowButton } : undefined,
    );
  };

  const normalizedQuery = query.trim();
  const normalizedQueryLower = normalizedQuery.toLowerCase();
  const {
    data: activeRemoteSearch,
    loading: isRemoteSearching,
    error: searchError,
    continueSearch,
  } = useThreadSearch(normalizedQuery, NAV_SEARCH_DEBOUNCE_MS, effectiveSelectedProjectId);

  const synthesizedActiveSettledSummary = useMemo<FlatNavThreadSummary | null>(() => {
    if (activeThreadId === null) return null;
    if (flatThreads.settled.some((entry) => entry.thread.id === activeThreadId)) return null;
    if (activeProjectionThread === null || activeProjectionThread.id !== activeThreadId) {
      return null;
    }
    if (
      !isListedOrchestratorThread(activeProjectionThread) ||
      !isThreadSettled(activeProjectionThread)
    ) {
      return null;
    }
    if (
      effectiveSelectedProjectId !== null &&
      activeProjectionThread.projectId !== effectiveSelectedProjectId
    ) {
      return null;
    }
    if (activeMission !== null && !isInMission(activeProjectionThread, activeMission)) {
      return null;
    }
    const project = projectsById[activeProjectionThread.projectId] ?? null;
    if (project?.archivedAt != null) return null;
    const summary = createSettledNavSummaryFromAppThread(activeProjectionThread, project);
    return matchesFlatNavQuery(summary, normalizedQueryLower) ? summary : null;
  }, [
    activeMission,
    activeProjectionThread,
    activeThreadId,
    effectiveSelectedProjectId,
    flatThreads.settled,
    normalizedQueryLower,
    projectsById,
  ]);

  const settledRows = useMemo(
    () =>
      synthesizedActiveSettledSummary !== null
        ? [synthesizedActiveSettledSummary, ...flatThreads.settled]
        : flatThreads.settled,
    [flatThreads.settled, synthesizedActiveSettledSummary],
  );

  const activeSettledSummary = useMemo(
    () =>
      activeThreadId !== null
        ? (settledRows.find((entry) => entry.thread.id === activeThreadId) ?? null)
        : null,
    [activeThreadId, settledRows],
  );

  const searchThreads = useCockpitStore(
    useShallow((state) => {
      if (!activeRemoteSearch) return null;
      const { threadsById, archivedThreadsById } = state.shell;
      const matches = new Map<string, WireOrchestrationV2ThreadShell | null>();
      for (const { threadId } of activeRemoteSearch.matches) {
        matches.set(threadId, threadsById[threadId] ?? null);
      }
      for (const thread of activeRemoteSearch.threads ?? []) {
        matches.set(thread.id, threadsById[thread.id] ?? thread);
      }
      for (const id of matches.keys()) {
        if (id in archivedThreadsById) matches.delete(id);
      }
      return matches;
    }),
  );
  const { active: remoteActiveSearchRows, settled: remoteSettledSearchRows } = useMemo<{
    readonly active: ReadonlyArray<RemoteNavSearchRow>;
    readonly settled: ReadonlyArray<RemoteNavSearchRow>;
  }>(() => {
    const data = activeRemoteSearch;
    if (data === null || !searchThreads) return { active: [], settled: [] };

    const localIds = new Set<string>();
    for (const entry of flatThreads.active) localIds.add(entry.thread.id);
    for (const entry of settledRows) localIds.add(entry.thread.id);

    const seen = new Set<string>();
    const activeRows: RemoteNavSearchRow[] = [];
    const settledRemoteRows: RemoteNavSearchRow[] = [];

    const tryPush = (
      knownThread: WireOrchestrationV2ThreadShell | null,
      snippet: string | null,
      fallbackTimestamp: string | null,
    ) => {
      if (knownThread === null) return;
      const threadId = knownThread.id;
      if (seen.has(threadId) || localIds.has(threadId)) {
        return;
      }
      if (!isListedOrchestratorThread(knownThread)) return;
      if (
        effectiveSelectedProjectId !== null &&
        knownThread.projectId !== effectiveSelectedProjectId
      )
        return;
      if (activeMission !== null && !isInMission(knownThread, activeMission)) return;
      const project = projectsById[knownThread.projectId] ?? null;
      if (project?.archivedAt != null) return;
      seen.add(threadId);
      const isSettled = isThreadSettled(knownThread);
      const row: RemoteNavSearchRow = {
        threadId,
        project,
        title: knownThread.title || t("Untitled thread"),
        snippet,
        timestamp: isSettled
          ? (knownThread.settledAt ?? knownThread.updatedAt ?? fallbackTimestamp)
          : (knownThread.updatedAt ?? fallbackTimestamp),
        chiefOfStaffScope: knownThread.chiefOfStaffScope,
      };
      if (isSettled) {
        settledRemoteRows.push(row);
      } else {
        activeRows.push(row);
      }
    };

    for (const match of data.matches) {
      const knownThread = searchThreads.get(match.threadId) ?? null;
      tryPush(knownThread, match.snippet || null, match.messageCreatedAt ?? null);
    }

    for (const remoteThread of data.threads ?? []) {
      tryPush(
        searchThreads.get(remoteThread.id) ?? null,
        null,
        remoteThread.settledAt ?? remoteThread.updatedAt,
      );
    }

    return { active: activeRows, settled: settledRemoteRows };
  }, [
    activeMission,
    activeRemoteSearch,
    effectiveSelectedProjectId,
    flatThreads,
    settledRows,
    projectsById,
    searchThreads,
    t,
  ]);

  const hasVisibleActiveThreads =
    flatThreads.active.length > 0 || remoteActiveSearchRows.length > 0;

  const isSettledShelfOpen =
    settledShelfExpanded ||
    (normalizedQuery.length > 0 &&
      (settledRows.length > 0 || remoteSettledSearchRows.length > 0 || isRemoteSearching));
  const visibleSettledRows = isSettledShelfOpen
    ? settledRows
    : activeSettledSummary !== null
      ? [activeSettledSummary]
      : [];
  const displayedSettledCount =
    normalizedQuery.length > 0
      ? settledRows.length + remoteSettledSearchRows.length
      : flatThreads.settledTotalCount;
  const canLoadMoreSettled = useCockpitStore(
    ({ shell }) =>
      selectOlderSettledCursorForScope(shell, effectiveSelectedProjectId) !== null &&
      (shell.olderSettled === null ||
        shell.olderSettled.counts.length === 0 ||
        flatThreads.unloadedSettledCount > 0),
  );

  const isRemoteInCommandTier = (row: RemoteNavSearchRow) =>
    showProjectSectors ? row.chiefOfStaffScope === "global" : row.chiefOfStaffScope !== undefined;
  const remoteCommandTierRows = remoteActiveSearchRows.filter(isRemoteInCommandTier);
  const remoteRegularActiveRows = remoteActiveSearchRows.filter(
    (row) => !isRemoteInCommandTier(row),
  );
  const commandTierEntries = [
    ...commandTierRows.map((summary) => ({
      kind: "local" as const,
      rank: chiefOfStaffRank(summary.thread),
      summary,
    })),
    ...remoteCommandTierRows.map((row) => ({
      kind: "remote" as const,
      rank: row.chiefOfStaffScope === "global" ? 0 : 1,
      row,
    })),
  ].toSorted((left, right) => left.rank - right.rank);

  const firstCommandTierThreadId =
    commandTierEntries[0] === undefined
      ? null
      : commandTierEntries[0].kind === "local"
        ? commandTierEntries[0].summary.thread.id
        : commandTierEntries[0].row.threadId;

  const firstVisibleActiveThreadId = showProjectSectors
    ? (firstCommandTierThreadId ??
      projectSectors.find((sector) => collapsedSectors[sector.key] !== true)?.items[0]?.thread.id ??
      remoteRegularActiveRows[0]?.threadId ??
      null)
    : (firstCommandTierThreadId ??
      regularRows[0]?.thread.id ??
      remoteRegularActiveRows[0]?.threadId ??
      null);

  const firstVisibleThreadId =
    firstVisibleActiveThreadId ??
    visibleSettledRows[0]?.thread.id ??
    remoteSettledSearchRows[0]?.threadId ??
    null;

  const handleSearchKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (isImeKeyEvent(event)) return;
    if (event.key === "Escape") {
      if (query.length > 0) {
        event.preventDefault();
        event.stopPropagation();
        setQuery("");
      } else {
        event.currentTarget.blur();
      }
      return;
    }
    if (event.key === "ArrowDown") {
      event.preventDefault();
      const firstRowBtn = navRef.current?.querySelector<HTMLButtonElement>(
        "[data-thread-card] > button, [data-settled-thread-row] > button, [data-remote-active-row], [data-remote-settled-row]",
      );
      firstRowBtn?.focus();
      return;
    }
    if (event.key === "Enter" && firstVisibleThreadId !== null) {
      event.preventDefault();
      handleSelectThread(firstVisibleThreadId);
    }
  };

  const renderRemoteSearchRow = (
    row: RemoteNavSearchRow,
    section: "active" | "settled",
    inCommandTier = false,
  ) => {
    const isSelected = row.threadId === activeThreadId;
    const remoteChiefLabel = formatChiefLabel(row.chiefOfStaffScope, t);
    return (
      <button
        key={row.threadId}
        type="button"
        data-focus-inset="true"
        data-remote-active-row={section === "active" ? row.threadId : undefined}
        data-remote-settled-row={section === "settled" ? row.threadId : undefined}
        data-remote-title={row.title}
        data-remote-project={row.project?.id}
        data-chief-scope={section === "active" ? row.chiefOfStaffScope : undefined}
        aria-current={isSelected ? "page" : undefined}
        onClick={() => handleSelectThread(row.threadId)}
        className={`flex w-full cursor-pointer items-start gap-2 rounded-[var(--radius-control)] px-2 py-1.5 text-left transition-colors ${
          isSelected
            ? "bg-[var(--surface-active)]"
            : "bg-transparent hover:bg-[var(--surface-hover)]"
        }`}
      >
        <ProjectFavicon
          project={row.project}
          title={row.project?.title ?? t("Scratch")}
          size="xs"
          className={section === "settled" ? "mt-0.5 opacity-65" : "mt-0.5"}
        />
        <span className="min-w-0 flex-1">
          {inCommandTier && remoteChiefLabel !== null ? (
            <span className="sr-only">{remoteChiefLabel} </span>
          ) : null}
          {inCommandTier && row.chiefOfStaffScope === "global" ? (
            <span className="nav-global-cue-row">
              <span
                aria-hidden="true"
                data-chief-of-staff-badge="global"
                title={t("Global Chief of Staff")}
                className="nav-global-cue"
              >
                {t("Global")}
              </span>
            </span>
          ) : null}
          <span className="flex items-center gap-1.5">
            {!inCommandTier && row.chiefOfStaffScope !== undefined ? (
              <ChiefOfStaffBadge scope={row.chiefOfStaffScope} />
            ) : null}
            <span
              className={`block min-w-0 flex-1 truncate text-xs ${
                isSelected ? "font-medium text-[var(--ink-primary)]" : "text-[var(--ink-secondary)]"
              }`}
            >
              {row.title}
            </span>
          </span>
          {row.snippet ? (
            <span className="block truncate text-2xs text-[var(--ink-muted)]">{row.snippet}</span>
          ) : null}
        </span>
        {row.timestamp ? (
          <span className="ml-auto shrink-0 text-2xs text-[var(--ink-muted)] tabular-nums">
            {formatRelativeAge(row.timestamp, nowMs)}
          </span>
        ) : null}
      </button>
    );
  };

  const gitHobotnicaDraftThreadIds = useMemo(() => {
    const ids = new Set<string>();
    for (const draft of pendingGitHobotnicaDrafts) {
      if (draft.targetThreadId !== null) ids.add(draft.targetThreadId);
    }
    return ids;
  }, [pendingGitHobotnicaDrafts]);

  const renderThreadCard = (
    summary: FlatNavThreadSummary,
    // The pinned global role may belong to another project than the scoped one.
    hideProject = scopedProject !== null && summary.thread.projectId === scopedProject.id,
    chiefBadgeMode: "badge" | "section" = "section",
  ) => {
    const launcherId = summary.thread.launchedByThreadId;
    const launcher =
      launcherId === undefined || launcherId === activeMissionId
        ? undefined
        : fleetById.get(launcherId);
    // One origin per card: the launcher names it, and a watching role only when no launcher does.
    const watcher =
      launcher === undefined
        ? missionLinks.watchersByTarget
            .get(summary.thread.id)
            ?.find(
              ({ id, chiefOfStaffScope }) =>
                chiefOfStaffScope !== undefined && id !== launcherId && id !== activeMissionId,
            )
        : undefined;
    const isDragging = dragState?.threadId === summary.thread.id;
    const dropIndicator =
      dragState !== null && dragState.targetId === summary.thread.id ? dragState.placement : null;
    return (
      <ThreadCard
        key={summary.thread.id}
        summary={summary}
        telemetrySummary={telemetryByRootThreadId.get(summary.thread.id)}
        lastVisitedAt={
          lastVisitedAtByThreadId[summary.thread.id] ?? summary.thread.lastVisitedAt ?? null
        }
        nowMs={nowMs}
        showPortrait={portraitsEnabledAndAvailable}
        providerDriverByInstanceId={providerDriverByInstanceId}
        hideProjectLabel={hideProject}
        chiefBadgeMode={chiefBadgeMode}
        hasGitHobotnicaDraft={gitHobotnicaDraftThreadIds.has(summary.thread.id)}
        isSelected={summary.thread.id === activeThreadId}
        isRenaming={renamingThreadId === summary.thread.id}
        confirmDelete={confirmDeleteThreadId === summary.thread.id}
        confirmChiefScope={chiefConfirm?.threadId === summary.thread.id ? chiefConfirm.scope : null}
        isDragging={isDragging}
        isAnyDragging={dragState !== null}
        dropIndicator={dropIndicator}
        lineageRelated={isLineageRelated(summary)}
        launcherTitle={launcher === undefined ? null : launcher.title || t("Untitled thread")}
        watcherTitle={watcher === undefined ? null : watcher.title || t("Untitled thread")}
        missionStats={
          isChiefRow(summary) ? (missionStatsBySupervisor.get(summary.thread.id) ?? null) : null
        }
        missionFilterActive={summary.thread.id === activeMissionId}
        onToggleMissionFilter={handleToggleMissionFilter}
        onDragPointerDown={onCardDragPointerDown}
        onSelect={handleSelectThread}
        onToggleSettle={handleToggleSettle}
        onConfirmDeleteChange={handleConfirmDeleteChange}
        onConfirmChiefEnd={handleConfirmChiefEnd}
        onDelete={handleDeleteThread}
        onRenameEnd={handleRenameEnd}
        onOpenBeside={onOpenBeside}
      />
    );
  };

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- restores keyboard focus to the counterpart toggle after switching between expanded rail and 44px spine
  useLayoutEffect(() => {
    const target = pendingToggleFocusRef.current;
    if (target === null) return;
    if (target === "expand" && isSpine) {
      pendingToggleFocusRef.current = null;
      spineExpandRef.current?.focus();
    } else if (target === "collapse" && !isSpine) {
      pendingToggleFocusRef.current = null;
      railCollapseRef.current?.focus();
    }
  }, [isSpine]);

  // Inside a project sector, Project CoS sits next to regular threads and hides the project name, so keep its inline CoS badge.
  const renderSectorCard = (summary: FlatNavThreadSummary) =>
    renderThreadCard(summary, true, "badge");

  const renderSpineReticle = (summary: FlatNavThreadSummary) => (
    <NavSpineReticle
      key={summary.thread.id}
      summary={summary}
      telemetrySummary={telemetryByRootThreadId.get(summary.thread.id)}
      lastVisitedAt={
        lastVisitedAtByThreadId[summary.thread.id] ?? summary.thread.lastVisitedAt ?? null
      }
      showPortrait={portraitsEnabledAndAvailable}
      providerDriverByInstanceId={providerDriverByInstanceId}
      isSelected={summary.thread.id === activeThreadId}
      lineageRelated={isLineageRelated(summary)}
      onSelect={handleSelectThread}
      onOpenBeside={onOpenBeside}
    />
  );

  if (isSpine) {
    return (
      <aside
        aria-label={t("Workspace navigation")}
        data-thread-library=""
        data-nav-collapsed="true"
        className="nav-spine flex h-full min-h-0 flex-col items-center border-r border-[var(--hairline-subtle)] bg-[var(--surface-rail)]"
      >
        <div className="nav-spine-head">
          <button
            ref={spineExpandRef}
            type="button"
            onClick={() => {
              pendingToggleFocusRef.current = "collapse";
              setNavOverlayOpen(false);
              setSidebarCollapsed(false);
            }}
            aria-label={t("Open navigation")}
            title={t("Expand sidebar ({keys})", { keys: SHORTCUT.threads })}
            className="inline-flex size-7 cursor-pointer items-center justify-center rounded-[var(--radius-control)] border border-transparent text-[var(--ink-muted)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
          >
            <PanelLeftOpen className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </div>

        <div className="nav-spine-tools">
          <button
            type="button"
            onClick={() => handleStartDraftFromNav(effectiveSelectedProjectId)}
            aria-label={t("New thread")}
            title={t("New thread")}
            className="inline-flex size-7 cursor-pointer items-center justify-center rounded-[2px] border border-[var(--syn-brand-border)] bg-[var(--syn-brand-surface)] text-[var(--accent-brand)] transition-colors hover:border-[var(--accent-brand)] hover:text-[var(--ink-primary)]"
          >
            <Plus className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </div>

        <nav
          ref={navRef}
          aria-label={t("Threads")}
          onContextMenu={handleNavContextMenu}
          {...lineageHandlers}
          className="nav-spine-list"
        >
          {spineEntries.chiefs.map(renderSpineReticle)}
          {spineEntries.chiefs.length > 0 && spineEntries.regular.length > 0 ? (
            <div role="separator" data-command-divider="spine" className="nav-command-divider" />
          ) : null}
          {spineEntries.regular.map(renderSpineReticle)}
          {spineEntries.overflowCount > 0 ? (
            <button
              type="button"
              data-nav-spine-overflow="true"
              onClick={() => {
                setNavOverlayOpen(false);
                setSidebarCollapsed(false);
              }}
              aria-label={t("{count} more active threads", { count: spineEntries.overflowCount })}
              title={t("{count} more active threads", { count: spineEntries.overflowCount })}
              className="nav-spine-overflow"
            >
              +{spineEntries.overflowCount}
            </button>
          ) : null}
        </nav>
      </aside>
    );
  }

  // The launcher coordinates other projects too, so its missions can all sit outside this one.
  const hasMissionsOnlyElsewhere =
    scopedProject !== null &&
    activeMissionId !== null &&
    normalizedQuery.length === 0 &&
    missionStatsBySupervisor.has(activeMissionId) &&
    [...flatThreads.active, ...flatThreads.settled].every(
      ({ thread }) => thread.id === activeMissionId,
    );
  const emptyProjectHint =
    scopedProject !== null ? (
      <div className="flex flex-col items-center gap-2 px-3 py-8 text-center">
        <p className="text-xs text-[var(--ink-muted)]">
          {hasMissionsOnlyElsewhere
            ? t("No missions in {project}", { project: scopedProject.title })
            : t("No active threads in {project}", { project: scopedProject.title })}
        </p>
        <button
          type="button"
          onClick={() => setSelectedProjectFilterId(null)}
          className="cursor-pointer rounded-[var(--radius-control)] px-2 py-1 text-xs font-medium text-[var(--ink-secondary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
        >
          {t("Show all projects")}
        </button>
      </div>
    ) : null;
  // The global role of another project stays pinned here without making this one look busy.
  const isScopedProjectIdle =
    scopedProject !== null &&
    normalizedQuery.length === 0 &&
    activeMissionId === null &&
    flatThreads.active.every(({ thread }) => thread.projectId !== scopedProject.id);

  const regularActiveCount = regularRows.length + remoteRegularActiveRows.length;
  const showSessionsSection =
    !showProjectSectors && commandTierEntries.length > 0 && regularActiveCount > 0;

  const railContent = (
    <aside
      aria-label={t("Workspace navigation")}
      data-thread-library=""
      className={`flex h-full min-h-0 flex-col border-r bg-[var(--surface-rail)] ${
        isOverlay
          ? "relative z-10 w-[264px] max-w-[85vw] border-[var(--hairline-strong)] shadow-[var(--shadow-dialog)]"
          : "border-[var(--hairline-subtle)]"
      }`}
    >
      <div className="nav-library-head">
        <span className="nav-library-name">
          {paneChoice ? (
            <span role="status" className="text-[var(--syn-cyan)]">
              {t("Choose pane {current} of {total}", {
                current: Math.min(paneChoice.order.length + 1, paneChoice.count),
                total: paneChoice.count,
              })}
            </span>
          ) : (
            t("Threads")
          )}
        </span>
        {paneChoice ? null : (
          <>
            <span className="nav-library-count" title={t("Active threads in this view")}>
              {String(flatThreads.active.length + remoteActiveSearchRows.length).padStart(2, "0")}
            </span>
            <RailTraces className="nav-library-traces" />
          </>
        )}
        {isOverlay && onCloseOverlay ? (
          <button
            type="button"
            onClick={onCloseOverlay}
            aria-label={t("Close navigation")}
            className="inline-flex size-6 cursor-pointer items-center justify-center rounded-[var(--radius-control)] border border-transparent text-[var(--ink-muted)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        ) : (
          <button
            ref={railCollapseRef}
            type="button"
            onClick={() => {
              pendingToggleFocusRef.current = "expand";
              setNavOverlayOpen(false);
              toggleSidebarCollapsed();
            }}
            aria-label={t("Collapse sidebar")}
            className="inline-flex size-6 cursor-pointer items-center justify-center rounded-[var(--radius-control)] border border-transparent text-[var(--ink-muted)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
          >
            <PanelLeftClose className="h-3.5 w-3.5" />
          </button>
        )}
      </div>

      <div className="nav-library-tools flex shrink-0 items-center px-2 pb-1.5">
        <div className="nav-library-tools-bar flex min-w-0 flex-1 items-stretch">
          <div className="nav-library-search flex min-w-0 flex-1 items-center gap-1.5 px-2 text-xs text-[var(--ink-primary)]">
            <Search className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]" aria-hidden="true" />
            <input
              ref={searchInputRef}
              type="text"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={handleSearchKeyDown}
              placeholder={t("Search")}
              aria-label={t("Search threads")}
              title={t("Search threads") + " (" + SHORTCUT.search + ")"}
              className="min-w-0 flex-1 bg-transparent text-xs text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:outline-none"
            />
            {query.length > 0 ? (
              <button
                type="button"
                onClick={() => {
                  setQuery("");
                  searchInputRef.current?.focus();
                }}
                aria-label={t("Clear search")}
                className="inline-flex size-4 shrink-0 cursor-pointer items-center justify-center rounded-[var(--radius-chip)] text-[var(--ink-muted)] hover:bg-[var(--surface-active)] hover:text-[var(--ink-primary)]"
              >
                <X className="h-3 w-3" />
              </button>
            ) : (
              <kbd aria-hidden="true">{SHORTCUT.search}</kbd>
            )}
          </div>

          <div className="nav-library-tool-slot flex shrink-0 items-stretch">
            <PanelErrorBoundary panelName={t("Project filter")} inline={true}>
              <Suspense
                fallback={
                  <button
                    type="button"
                    aria-haspopup="dialog"
                    aria-expanded={false}
                    aria-label={t("Filter by project")}
                    className={`nav-library-tool-btn inline-flex shrink-0 cursor-pointer items-center justify-center transition-colors ${
                      scopedProject !== null
                        ? "bg-[var(--surface-active)] text-[var(--ink-primary)]"
                        : "text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
                    }`}
                  >
                    {scopedProject !== null ? (
                      <ProjectFavicon project={scopedProject} size="xs" />
                    ) : (
                      <Folder className="h-3.5 w-3.5" aria-hidden="true" />
                    )}
                  </button>
                }
              >
                <ProjectSwitcher
                  projects={projects}
                  selectedProjectId={effectiveSelectedProjectId}
                  onSelectProject={(projectId) => setSelectedProjectFilterId(projectId)}
                  onAddProject={handleOpenAddProject}
                  onProjectContextMenu={handleProjectContextMenu}
                  mode="filter"
                  variant="icon-trigger"
                  className="nav-library-tool-btn shrink-0"
                />
              </Suspense>
            </PanelErrorBoundary>
          </div>

          <button
            type="button"
            data-nav-group-toggle="true"
            aria-pressed={groupByProject}
            aria-label={t("Group by project")}
            title={t("Group by project")}
            onClick={() => {
              const next = !groupByProject;
              setGroupByProject(next);
              writeGroupByProjectPref(next);
            }}
            className="nav-group-toggle nav-library-tool-btn inline-flex shrink-0 cursor-pointer items-center justify-center text-[var(--ink-muted)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
          >
            <Layers className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </div>
      </div>

      {scopedProject !== null ? (
        <div
          className="flex shrink-0 items-center px-2 pb-1.5"
          data-active-project-filter-chip="true"
        >
          <span className="inline-flex max-w-full items-center gap-1.5 rounded-[var(--radius-chip)] border border-[var(--hairline-subtle)] bg-[var(--surface-chip)] py-0.5 pr-1 pl-1.5 text-2xs text-[var(--ink-primary)]">
            <ProjectFavicon project={scopedProject} size="xs" />
            <span className="truncate font-medium">{scopedProject.title}</span>
            <button
              type="button"
              onClick={() => setSelectedProjectFilterId(null)}
              aria-label={t("Clear {project} filter", { project: scopedProject.title })}
              className="inline-flex size-4 shrink-0 cursor-pointer items-center justify-center rounded-[var(--radius-chip)] text-[var(--ink-muted)] transition-colors hover:bg-[var(--surface-active)] hover:text-[var(--ink-primary)]"
            >
              <X className="h-3 w-3" />
            </button>
          </span>
        </div>
      ) : null}

      {missionLauncher !== null ? (
        <div
          className="flex shrink-0 items-center px-2 pb-1.5"
          data-active-mission-filter-chip={missionLauncher.id}
        >
          <span className="nav-mission-chip">
            <CornerDownRight className="h-3 w-3 shrink-0" aria-hidden="true" />
            <span className="truncate font-medium">
              {t("Missions from {title}", {
                title: missionLauncher.title || t("Untitled thread"),
              })}
            </span>
            <button
              type="button"
              onClick={() => changeMissionFilter(null)}
              aria-label={t("Clear missions filter")}
              title={t("Clear missions filter")}
              className="inline-flex size-4 shrink-0 cursor-pointer items-center justify-center rounded-[var(--radius-chip)] text-[var(--ink-muted)] transition-colors hover:bg-[var(--surface-active)] hover:text-[var(--ink-primary)]"
            >
              <X className="h-3 w-3" />
            </button>
          </span>
        </div>
      ) : null}

      <nav
        ref={navRef}
        aria-label={t("Threads")}
        onContextMenu={handleNavContextMenu}
        {...lineageHandlers}
        className="flex min-h-0 flex-1 flex-col overflow-x-hidden overflow-y-auto px-2 py-1"
      >
        {continueSearch ? (
          <button
            type="button"
            disabled={isRemoteSearching}
            onClick={() => {
              continueSearch();
              searchInputRef.current?.focus();
            }}
            className="shrink-0 cursor-pointer rounded-[var(--radius-control)] px-2 py-2 text-xs text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)]"
          >
            {searchError ? t("Search failed. Retry") : t("Search incomplete. Continue search")}
          </button>
        ) : null}
        {!synchronized &&
        !hasVisibleActiveThreads &&
        settledRows.length === 0 &&
        remoteSettledSearchRows.length === 0 ? (
          <div className="px-3 py-8 text-center text-xs text-[var(--ink-muted)]">
            {t("Loading workspace...")}
          </div>
        ) : !hasVisibleActiveThreads ? (
          normalizedQuery.length > 0 ? (
            settledRows.length === 0 &&
            remoteSettledSearchRows.length === 0 &&
            !isRemoteSearching &&
            !continueSearch ? (
              <div className="px-3 py-8 text-center text-xs text-[var(--ink-muted)]">
                {normalizedQuery.length < MIN_REMOTE_SEARCH_LENGTH &&
                flatThreads.unloadedSettledCount > 0
                  ? t("No matching threads. Type 2+ characters to search older history.")
                  : t("No matching threads.")}
              </div>
            ) : null
          ) : emptyProjectHint !== null ? (
            emptyProjectHint
          ) : (
            <div className="flex flex-col items-center gap-2.5 px-3 py-8 text-center">
              <p className="text-xs text-[var(--ink-muted)]">{t("No active threads.")}</p>
              <button
                type="button"
                onClick={() => handleStartDraftFromNav(null)}
                className="inline-flex cursor-pointer items-center gap-1.5 rounded-[var(--radius-control)] border border-[var(--hairline-strong)] bg-[var(--surface-panel)] px-2.5 py-1 text-xs font-medium text-[var(--ink-primary)] transition-colors hover:bg-[var(--surface-hover)]"
              >
                <SquarePen className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{t("New thread")}</span>
              </button>
            </div>
          )
        ) : (
          <div>
            {flatThreads.active.length > 0 || remoteActiveSearchRows.length > 0 ? (
              <div className="space-y-0.5" data-thread-section="active">
                {commandTierEntries.length > 0 ? (
                  <>
                    <div
                      id={chiefSectionHeadingId}
                      data-nav-section-header="chief-of-staff"
                      className="nav-section-head nav-section-chief"
                    >
                      <span>{t("Chief of Staff")}</span>
                      {!showProjectSectors ? (
                        <span aria-hidden="true" className="nav-section-count">
                          {commandTierEntries.length}
                        </span>
                      ) : null}
                    </div>
                    <div
                      role="group"
                      aria-labelledby={chiefSectionHeadingId}
                      className="nav-command-tier"
                      data-command-tier={showProjectSectors ? "global" : "pinned"}
                    >
                      {commandTierEntries.map((entry) =>
                        entry.kind === "local"
                          ? renderThreadCard(entry.summary)
                          : renderRemoteSearchRow(entry.row, "active", true),
                      )}
                    </div>
                  </>
                ) : null}
                {showSessionsSection ? (
                  <>
                    <div
                      role="separator"
                      data-command-divider="rail"
                      className="nav-command-divider"
                    />
                    <div
                      id={sessionsSectionHeadingId}
                      data-nav-section-header="sessions"
                      className="nav-section-head"
                    >
                      <span>{t("Sessions")}</span>
                      <span aria-hidden="true" className="nav-section-count">
                        {regularActiveCount}
                      </span>
                    </div>
                  </>
                ) : null}
                {showProjectSectors ? (
                  <>
                    {projectSectors.map((sector) => {
                      const isSectorCollapsed = collapsedSectors[sector.key] === true;
                      return (
                        <div
                          key={sector.key}
                          data-project-sector={sector.key}
                          className="nav-project-sector"
                        >
                          <button
                            type="button"
                            aria-expanded={!isSectorCollapsed}
                            onClick={() =>
                              setCollapsedSectors((prev) => ({
                                ...prev,
                                [sector.key]: !isSectorCollapsed,
                              }))
                            }
                            className="nav-sector-head"
                          >
                            {isSectorCollapsed ? (
                              <ChevronRight className="h-3 w-3 shrink-0" aria-hidden="true" />
                            ) : (
                              <ChevronDown className="h-3 w-3 shrink-0" aria-hidden="true" />
                            )}
                            <span className="nav-sector-title">{sector.title}</span>
                            <span aria-hidden="true">·</span>
                            <span className="nav-sector-count">
                              {String(sector.items.length).padStart(2, "0")}
                            </span>
                            {sector.aggregateTone !== null ? (
                              <span
                                aria-hidden="true"
                                data-sector-pip={sector.aggregateTone}
                                data-tone={sector.aggregateTone}
                                className="nav-sector-pip"
                              />
                            ) : null}
                          </button>
                          {!isSectorCollapsed ? (
                            <div className="space-y-0.5" data-sector-threads={sector.key}>
                              {sector.items.filter(isChiefRow).map(renderSectorCard)}
                              {isChiefRow(sector.items[0]!) && !isChiefRow(sector.items.at(-1)!) ? (
                                <div
                                  role="separator"
                                  data-command-divider="sector"
                                  className="nav-command-divider"
                                />
                              ) : null}
                              {sector.items
                                .filter((summary) => !isChiefRow(summary))
                                .map(renderSectorCard)}
                            </div>
                          ) : null}
                        </div>
                      );
                    })}
                    {remoteRegularActiveRows.map((row) => renderRemoteSearchRow(row, "active"))}
                  </>
                ) : showSessionsSection ? (
                  <div
                    role="group"
                    aria-labelledby={sessionsSectionHeadingId}
                    data-sessions-group="true"
                    className="space-y-0.5"
                  >
                    {regularRows.map((summary) => renderThreadCard(summary))}
                    {remoteRegularActiveRows.map((row) => renderRemoteSearchRow(row, "active"))}
                  </div>
                ) : (
                  <>
                    {regularRows.map((summary) => renderThreadCard(summary))}
                    {remoteRegularActiveRows.map((row) => renderRemoteSearchRow(row, "active"))}
                  </>
                )}
              </div>
            ) : null}
            {isScopedProjectIdle || hasMissionsOnlyElsewhere ? emptyProjectHint : null}
          </div>
        )}

        {visibleSettledRows.length > 0 || isSettledShelfOpen ? (
          <div
            className="mt-3 border-t border-[var(--hairline-subtle)] pt-1.5"
            data-settled-shelf="true"
          >
            {visibleSettledRows.length > 0 ||
            (isSettledShelfOpen && remoteSettledSearchRows.length > 0) ? (
              <div className="mt-0.5 space-y-0.5" data-thread-section="settled">
                {visibleSettledRows.map((summary) => (
                  <SettledThreadRow
                    key={summary.thread.id}
                    summary={summary}
                    nowMs={nowMs}
                    showPortrait={portraitsEnabledAndAvailable}
                    providerDriverByInstanceId={providerDriverByInstanceId}
                    hideProjectLabel={scopedProject !== null}
                    hasGitHobotnicaDraft={gitHobotnicaDraftThreadIds.has(summary.thread.id)}
                    isSelected={summary.thread.id === activeThreadId}
                    isRenaming={renamingThreadId === summary.thread.id}
                    confirmDelete={confirmDeleteThreadId === summary.thread.id}
                    confirmChiefScope={
                      chiefConfirm?.threadId === summary.thread.id ? chiefConfirm.scope : null
                    }
                    lineageRelated={isLineageRelated(summary)}
                    onSelect={handleSelectThread}
                    onToggleSettle={handleToggleSettle}
                    onConfirmDeleteChange={handleConfirmDeleteChange}
                    onConfirmChiefEnd={handleConfirmChiefEnd}
                    onDelete={handleDeleteThread}
                    onRenameEnd={handleRenameEnd}
                    onOpenBeside={onOpenBeside}
                  />
                ))}
                {isSettledShelfOpen
                  ? remoteSettledSearchRows.map((row) => renderRemoteSearchRow(row, "settled"))
                  : null}
              </div>
            ) : isSettledShelfOpen && !isRemoteSearching ? (
              <p className="px-2 py-2 text-xs text-[var(--ink-muted)]">
                {t("No settled threads.")}
              </p>
            ) : null}

            {isSettledShelfOpen && isRemoteSearching ? (
              <p className="px-2 py-1.5 text-2xs text-[var(--ink-muted)]">
                {t("Searching older threads...")}
              </p>
            ) : null}

            {isSettledShelfOpen && normalizedQuery.length === 0 && canLoadMoreSettled ? (
              <button
                type="button"
                disabled={olderSettledLoading}
                onClick={() => {
                  void (
                    effectiveSelectedProjectId !== null
                      ? loadOlderSettledThreads([effectiveSelectedProjectId])
                      : loadOlderSettledThreads()
                  ).catch(() => undefined);
                }}
                className="mt-1 flex h-7 w-full cursor-pointer items-center justify-center rounded-[var(--radius-control)] text-xs text-[var(--ink-muted)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)] disabled:cursor-default disabled:opacity-50"
              >
                {olderSettledLoading ? t("Loading...") : t("Show 25 more")}
              </button>
            ) : null}
          </div>
        ) : null}
      </nav>

      <div className="shrink-0 border-t border-[var(--hairline-subtle)] px-2 pt-1 pb-1.5">
        <button
          type="button"
          data-settled-toggle="true"
          aria-expanded={isSettledShelfOpen}
          onClick={() => {
            const expanding = !settledShelfExpanded;
            setSettledShelfExpanded(expanding);
            if (!expanding) return;
            globalThis.window?.requestAnimationFrame(() => {
              navRef.current
                ?.querySelector('[data-settled-shelf="true"]')
                ?.scrollIntoView?.({ block: "nearest" });
            });
          }}
          className="flex h-8 w-full cursor-pointer items-center justify-between rounded-[var(--radius-control)] px-2 text-xs font-medium text-[var(--ink-muted)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
        >
          <span className="nav-library-archive">
            <Archive size={13} aria-hidden="true" />
            {t("Settled")}
          </span>
          <span className="inline-flex items-center gap-1">
            <span className="tabular-nums">{displayedSettledCount}</span>
            <ChevronRight
              className={`h-3.5 w-3.5 transition-transform ${
                isSettledShelfOpen ? "rotate-90" : "-rotate-90"
              }`}
              aria-hidden="true"
            />
          </span>
        </button>
      </div>
      {removeProjectTarget !== null ? (
        <PanelErrorBoundary panelName={t("Remove project")} inline={true}>
          <Suspense fallback={null}>
            <RemoveProjectDialog project={removeProjectTarget} onClose={closeRemoveProjectDialog} />
          </Suspense>
        </PanelErrorBoundary>
      ) : null}
    </aside>
  );

  if (isOverlay) {
    return (
      <div
        data-nav-overlay="true"
        className="fixed inset-0 z-[var(--z-drawer)] flex bg-[var(--surface-scrim)]"
        onMouseDown={(event) => {
          if (event.target === event.currentTarget) {
            onCloseOverlay?.();
          }
        }}
        onKeyDown={(event) => {
          handleModalFocusTrap(event, overlayDialogRef.current);
        }}
      >
        <div
          ref={overlayDialogRef}
          role="dialog"
          aria-modal="true"
          aria-label={t("Workspace navigation")}
          tabIndex={-1}
          className="flex h-full focus:outline-none"
        >
          {railContent}
        </div>
      </div>
    );
  }

  return railContent;
});
