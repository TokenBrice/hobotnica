import { useChangeBadge } from "./threadChanges.ts";
import { SHORTCUT } from "../state/workspaceShortcuts.ts";
import type {
  WireOrchestrationProjectShell,
  WireOrchestrationV2ThreadShell,
} from "@hobotnica/contracts/cockpitWireTypes";
import {
  AlertTriangle,
  Archive,
  ArchiveRestore,
  ChevronRight,
  Columns2,
  Command,
  Folder,
  GitBranch,
  GitPullRequest,
  PanelLeftClose,
  Search,
  Settings,
  SquarePen,
  Trash2,
  X,
} from "lucide-react";
import {
  memo,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from "react";
import { useShallow } from "zustand/react/shallow";

import { getT, useT, type Translator } from "../i18n/index.ts";
import { resolveThreadAttention } from "../state/attentionInbox.ts";
import {
  useClaudeVillePortraitStatus,
  type ClaudeVillePortraitMood,
} from "../state/claudevillePortraitCache.ts";
import { formatRelativeAge, newClientId } from "../state/cockpitHelpers.ts";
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
import { projectRemovalBlock } from "../state/projectRemoval.ts";
import { getOptionValue, resolveProviderIdentityMeta } from "../state/providerOptions.ts";
import {
  createSettledNavSummaryFromAppThread,
  isListedOrchestratorThread,
  isThreadSettled,
  matchesFlatNavQuery,
  resolveThreadCardStatus,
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
import { ElapsedTimer } from "./ElapsedTimer.tsx";
import { selectNavPlanReadoutOrEmpty, type NavPlanReadout } from "./navThreadPlan.ts";
import { PanelErrorBoundary, retryableLazy } from "./PanelErrorBoundary.tsx";
import { ProjectFavicon } from "./ProjectFavicon.tsx";
import { ProviderIcon, resolveProviderIconKey } from "./ProviderIcons.tsx";

const ProjectSwitcher = retryableLazy(() =>
  import("./ProjectSwitcher.tsx").then((mod) => ({ default: mod.ProjectSwitcher })),
);
const RemoveProjectDialog = retryableLazy(() =>
  import("./RemoveProjectConfirm.tsx").then((mod) => ({ default: mod.RemoveProjectDialog })),
);

type NavProjectRef = Pick<WireOrchestrationProjectShell, "id" | "title" | "workspaceRoot">;

const MINUTE_TICK_MS = 60_000;
const NAV_SEARCH_DEBOUNCE_MS = 180;
const MIN_REMOTE_SEARCH_LENGTH = 2;
const DRAG_ACTIVATION_DISTANCE_PX = 5;
const DRAG_AUTOSCROLL_EDGE_PX = 36;
const DRAG_AUTOSCROLL_MAX_PX = 10;
const ACTIVE_TELEMETRY_PHASES = new Set([
  "starting",
  "thinking",
  "tool_running",
  "awaiting_approval",
]);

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
      "[data-thread-row-actions],[data-thread-delete-confirm],[data-thread-attention],input,textarea,form",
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
    if (!threadId) continue;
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

export interface NavRailProps {
  readonly choosingPane?: boolean;
  readonly searchInputRef: RefObject<HTMLInputElement | null>;
  readonly onStartDraft: (projectId?: string | null) => void;
  readonly isOverlay?: boolean;
  readonly onCloseOverlay?: () => void;
  readonly compactShellHeader?: boolean | undefined;
  /** Opens the thread in a pane beside the current work instead of replacing it. */
  readonly onOpenBeside?: ((threadId: string) => void) | undefined;
}

type AgentTone = "approval" | "input" | "working";

interface TelemetryChildSummary {
  readonly activeCount: number;
  readonly needsApproval: boolean;
  readonly needsInput: boolean;
}

interface RemoteNavSearchRow {
  readonly threadId: string;
  readonly project: WireOrchestrationProjectShell | null;
  readonly title: string;
  readonly snippet: string | null;
  readonly timestamp: string | null;
}

function useNowMinute(): number {
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    const timerId = setInterval(() => {
      setNowMs(Date.now());
    }, MINUTE_TICK_MS);
    return () => clearInterval(timerId);
  }, []);

  return nowMs;
}

function ownPendingCount(summary: FlatNavThreadSummary): number {
  const { thread } = summary;
  if (typeof thread.pendingOperatorActionCount === "number") {
    return Math.max(0, thread.pendingOperatorActionCount);
  }
  return thread.pendingRuntimeRequest !== null ? 1 : 0;
}

function collectPriorProviders(
  currentProviderKey: string,
  history: ReadonlyArray<string> | undefined,
  providerDriverByInstanceId: ReadonlyMap<string, string>,
): ReadonlyArray<string> {
  if (!history || history.length === 0) return [];
  const iconProvider = (instanceId: string) =>
    resolvePortraitProviderDriver(instanceId, providerDriverByInstanceId);
  const seenIconKeys = new Set<string>([resolveProviderIconKey(iconProvider(currentProviderKey))]);
  const priors: string[] = [];
  for (let idx = history.length - 1; idx >= 0; idx -= 1) {
    const candidate = history[idx];
    if (!candidate) continue;
    const provider = iconProvider(candidate);
    const iconKey = resolveProviderIconKey(provider);
    if (seenIconKeys.has(iconKey)) continue;
    seenIconKeys.add(iconKey);
    priors.push(provider ?? candidate);
    if (priors.length >= 2) break;
  }
  return priors;
}

const PORTRAIT_EFFORT_OPTION_IDS: ReadonlyArray<string> = [
  "effort",
  "reasoningEffort",
  "thought_level",
  "thinkingLevel",
  "thinkingEffort",
  "reasoning",
  "thinking",
];

function extractPortraitEffort(
  options: WireOrchestrationV2ThreadShell["modelSelection"]["options"],
): string | null {
  if (!options || options.length === 0) return null;
  for (const optionId of PORTRAIT_EFFORT_OPTION_IDS) {
    const value = getOptionValue(options, optionId);
    if (typeof value === "string") {
      const trimmed = value.trim();
      if (trimmed.length > 0) return trimmed;
    }
  }
  return null;
}

function resolvePortraitProviderDriver(
  instanceId: string | null | undefined,
  providerDriverByInstanceId: ReadonlyMap<string, string>,
): string | null | undefined {
  if (!instanceId) return instanceId;
  const configuredDriver = providerDriverByInstanceId.get(instanceId);
  if (
    configuredDriver === "codex" ||
    configuredDriver === "claudeAgent" ||
    configuredDriver === "antigravity"
  ) {
    return configuredDriver;
  }
  const visualKey = resolveProviderIdentityMeta(configuredDriver, instanceId).key;
  switch (visualKey) {
    case "codex":
      return "codex";
    case "claude":
      return "claudeAgent";
    case "gemini":
      return "antigravity";
    case "glm":
      return instanceId;
    default:
      return configuredDriver || instanceId;
  }
}

function resolvePortraitMood(status: ThreadCardStatus): ClaudeVillePortraitMood | undefined {
  switch (status.kind) {
    case "approval":
    case "input":
    case "paused":
    case "failed":
    case "limited":
      return "blocked";
    case "preparing":
    case "goal":
    case "working":
      return "working";
    case "waiting":
      return "paused";
    case "done":
      return "done";
    case "idle":
      return undefined;
  }
}

function resolvePortraitStatusPip(status: ThreadCardStatus): {
  readonly colorVar: string | null;
  readonly active: boolean;
} {
  switch (status.kind) {
    case "approval":
    case "paused":
    case "limited":
      return { colorVar: "--status-needs-you", active: true };
    case "input":
      return { colorVar: "--status-input", active: true };
    case "failed":
      return { colorVar: "--status-failed", active: true };
    case "preparing":
    case "goal":
    case "working":
      return { colorVar: "--status-working", active: true };
    case "done":
      return { colorVar: "--status-success", active: false };
    case "idle":
    case "waiting":
      return { colorVar: null, active: false };
  }
}

function resolvePullRequestColorClass(
  primaryPullRequest: NonNullable<FlatNavThreadSummary["primaryPullRequest"]>,
): string {
  const state = primaryPullRequest.snapshot?.state;
  if (state === "merged") return "text-[var(--status-merged)]";
  if (state === "closed" || primaryPullRequest.snapshot?.checksState === "failing") {
    return "text-[var(--status-failed)]";
  }
  return "text-[var(--status-success)]";
}

function ThreadCardStatusBadge({
  status,
  updatedAt,
  nowMs,
}: {
  readonly status: ThreadCardStatus;
  readonly updatedAt: string;
  readonly nowMs: number;
}) {
  const t = useT("navigation");
  switch (status.kind) {
    case "approval":
      return (
        <span className="inline-flex items-center gap-1 text-2xs font-medium text-[var(--status-needs-you)] tabular-nums">
          <span className="hud-rail-tag">
            {status.attentionCount > 1
              ? t("Approval · {count}", { count: status.attentionCount })
              : t("Approval")}
          </span>
        </span>
      );
    case "input":
      return (
        <span className="inline-flex items-center gap-1 text-2xs font-medium text-[var(--status-input)] tabular-nums">
          <span className="hud-rail-tag">
            {status.attentionCount > 1
              ? t("Input · {count}", { count: status.attentionCount })
              : t("Input")}
          </span>
        </span>
      );
    case "paused":
      return (
        <span className="inline-flex items-center gap-1 text-2xs font-medium text-[var(--status-needs-you)] tabular-nums">
          <span className="hud-rail-tag">
            {status.attentionCount > 1
              ? t("Paused · {count}", { count: status.attentionCount })
              : t("Paused")}
          </span>
        </span>
      );
    case "preparing":
      return (
        <span className="inline-flex items-center gap-1 text-2xs font-medium text-[var(--status-working)]">
          <span className="hud-rail-tag">{t("Setting up")}</span>
          {status.startedAtMs !== null ? (
            <ElapsedTimer
              startedAtMs={status.startedAtMs}
              completedAtMs={null}
              format="compact"
              className="text-2xs"
            />
          ) : null}
        </span>
      );
    case "goal":
      return (
        <span className="inline-flex items-center gap-1 text-2xs font-medium text-[var(--status-working)]">
          <span className="hud-rail-tag">{t("Goal")}</span>
          {status.startedAtMs !== null ? (
            <ElapsedTimer
              startedAtMs={status.startedAtMs}
              completedAtMs={null}
              format="compact"
              className="text-2xs"
            />
          ) : null}
        </span>
      );
    case "working":
      return (
        <span className="inline-flex items-center gap-1 text-2xs font-medium text-[var(--status-working)]">
          <span className="hud-rail-tag">{t("Working")}</span>
          {status.startedAtMs !== null ? (
            <ElapsedTimer
              startedAtMs={status.startedAtMs}
              completedAtMs={null}
              format="compact"
              className="text-2xs"
            />
          ) : null}
        </span>
      );
    case "waiting":
      return (
        <span className="inline-flex items-center gap-1 text-2xs font-medium text-[var(--ink-muted)]">
          <span className="hud-rail-tag">{t("Waiting")}</span>
          {status.startedAtMs !== null ? (
            <ElapsedTimer
              startedAtMs={status.startedAtMs}
              completedAtMs={null}
              format="compact"
              className="text-2xs"
            />
          ) : null}
        </span>
      );
    case "limited":
      return (
        <span className="inline-flex items-center gap-1 text-2xs font-medium text-[var(--status-needs-you)]">
          <span className="hud-rail-tag">{t("Limited")}</span>
        </span>
      );
    case "failed":
      return (
        <span className="inline-flex items-center gap-1 text-2xs font-medium text-[var(--status-failed)]">
          <span className="hud-rail-tag">{t("Failed")}</span>
        </span>
      );
    case "done":
      return (
        <span className="inline-flex items-center gap-1 text-2xs font-medium text-[var(--status-success)]">
          <span className="hud-rail-tag">{t("Done")}</span>
        </span>
      );
    case "idle":
      return (
        <span className="text-2xs text-[var(--ink-muted)] tabular-nums">
          {formatRelativeAge(updatedAt, nowMs)}
        </span>
      );
  }
}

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
          if (event.key === "Escape") {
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
        className="cursor-pointer rounded-[var(--radius-chip)] bg-[var(--surface-elevated)] px-1.5 py-0.5 text-2xs font-medium text-[var(--ink-secondary)] hover:bg-[var(--surface-active)] hover:text-[var(--ink-primary)]"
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
  onFocusChange,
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
  readonly onFocusChange: (focused: boolean) => void;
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
      onFocus={() => onFocusChange(true)}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
          onFocusChange(false);
        }
      }}
      className={`pointer-events-none absolute z-10 flex h-6 items-center gap-0.5 rounded-[var(--radius-chip)] opacity-0 transition-opacity focus-within:pointer-events-auto focus-within:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100 ${ROW_ACTION_FADE_CLASS} ${positionClassName}`}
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
          className="inline-flex size-6 cursor-pointer items-center justify-center rounded-[var(--radius-chip)] text-[var(--ink-muted)] hover:bg-[var(--surface-active)] hover:text-[var(--syn-cyan)]"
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
        className="inline-flex size-6 cursor-pointer items-center justify-center rounded-[var(--radius-chip)] text-[var(--ink-muted)] hover:bg-[var(--surface-active)] hover:text-[var(--ink-primary)]"
      >
        {settled ? <ArchiveRestore className="h-3 w-3" /> : <Archive className="h-3 w-3" />}
      </button>
      <button
        ref={deleteTriggerButtonRef}
        type="button"
        onClick={(event) => {
          event.stopPropagation();
          onFocusChange(false);
          onConfirmDeleteChange(threadId, true);
        }}
        aria-label={t("Delete thread")}
        className="inline-flex size-6 cursor-pointer items-center justify-center rounded-[var(--radius-chip)] text-[var(--ink-muted)] hover:bg-[var(--surface-active)] hover:text-[var(--status-failed)]"
      >
        <Trash2 className="h-3 w-3" />
      </button>
    </div>
  );
}

type ThreadTone = "needs" | "input" | "failed" | "working" | "done";

function resolveThreadTone(status: ThreadCardStatus): ThreadTone | undefined {
  switch (status.kind) {
    case "approval":
    case "paused":
    case "limited":
      return "needs";
    case "input":
      return "input";
    case "failed":
      return "failed";
    case "preparing":
    case "goal":
    case "working":
      return "working";
    case "done":
      return "done";
    case "idle":
    case "waiting":
      return undefined;
  }
}

// Seams stop reading as steps past this count; the trace then draws as one continuous run.
const PLAN_TRACE_MAX_SEAMS = 24;

function useThreadPlanReadout(threadId: string): NavPlanReadout | null {
  const readout = useCockpitStore(
    useShallow((state) => selectNavPlanReadoutOrEmpty(state, threadId)),
  );
  return readout.total > 0 ? readout : null;
}

function describePlanState(plan: NavPlanReadout, t: Translator): string {
  switch (plan.state) {
    case "completed":
      return t("plan complete");
    case "failed":
      return t("failed steps: {count}", { count: plan.failed });
    case "paused":
      return t("plan paused");
    case "running":
      return t("plan running");
    case "pending":
      return t("plan queued");
  }
}

function ThreadPlanChip({ plan }: { readonly plan: NavPlanReadout }) {
  const t = useT("navigation");
  const label = t("Plan {done} of {count} steps, {state}", {
    done: plan.completed,
    count: plan.total,
    state: describePlanState(plan, t),
  });
  return (
    <span
      data-thread-plan={plan.planId}
      data-plan-state={plan.state}
      role="img"
      aria-label={label}
      title={label}
      className="nav-chip nav-plan-chip"
    >
      <span aria-hidden="true" className="nav-chip-label">
        {t("Plan")}
      </span>
      <span aria-hidden="true" className="nav-chip-value">
        {plan.completed}/{plan.total}
      </span>
    </span>
  );
}

function ThreadPlanTrace({ plan }: { readonly plan: NavPlanReadout }) {
  return (
    <span
      aria-hidden="true"
      data-plan-trace={plan.state}
      data-seams={plan.total <= PLAN_TRACE_MAX_SEAMS ? "true" : undefined}
      className="nav-plan-trace"
      style={
        {
          "--nav-plan-fill": `${(plan.completed / plan.total) * 100}%`,
          "--nav-plan-steps": plan.total,
        } as CSSProperties
      }
    />
  );
}

function AgentCountChip({ count, tone }: { readonly count: number; readonly tone: AgentTone }) {
  const t = useT("navigation");
  return (
    <span
      role="img"
      aria-label={t("{count} active subagents", { count })}
      data-agent-tone={tone}
      className={`nav-chip nav-agent-chip ${
        tone === "approval"
          ? "text-[var(--status-needs-you)]"
          : tone === "input"
            ? "text-[var(--status-input)]"
            : "text-[var(--status-working)]"
      }`}
    >
      <span aria-hidden="true" className="nav-chip-label">
        {t("Agents")}
      </span>
      <span aria-hidden="true" className="nav-chip-value">
        {count}
      </span>
    </span>
  );
}

/** Slot chip and 1-3 slanted cuts matching the open pane; keeps unopened rows aligned. */
function PaneLocator({ slot }: { readonly slot: number }) {
  const t = useT("navigation");
  if (slot === 0) {
    return <span aria-hidden="true" data-pane-locator-spacer="" className="nav-pane-locator" />;
  }
  return (
    <span
      data-open-pane={slot}
      data-pane-number={slot}
      title={t("Open in pane {slot}", { slot })}
      className="nav-pane-locator"
    >
      <span className="nav-pane-slot">
        <span className="sr-only">{t("Pane")} </span>0{slot}
      </span>
      <span aria-hidden="true" data-pane-cuts={slot} className="nav-pane-cuts">
        {[1, 2, 3].map((cut) => (
          <span key={cut} data-lit={cut <= slot ? "true" : undefined} />
        ))}
      </span>
    </span>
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
  hasGitHobotnicaDraft,
  isSelected,
  isRenaming,
  confirmDelete,
  isDragging,
  isAnyDragging,
  dropIndicator,
  onDragPointerDown,
  onSelect,
  onToggleSettle,
  onConfirmDeleteChange,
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
  readonly hasGitHobotnicaDraft: boolean;
  readonly isSelected: boolean;
  readonly isRenaming: boolean;
  readonly confirmDelete: boolean;
  readonly isDragging: boolean;
  readonly isAnyDragging: boolean;
  readonly dropIndicator: ThreadDropPlacement | null;
  readonly onDragPointerDown: (event: ReactPointerEvent<HTMLDivElement>, threadId: string) => void;
  readonly onSelect: (threadId: string) => void;
  readonly onToggleSettle: (threadId: string, settled: boolean) => void;
  readonly onConfirmDeleteChange: (threadId: string, open: boolean) => void;
  readonly onDelete: (threadId: string) => void;
  readonly onRenameEnd: (threadId: string, nextTitle?: string) => void;
  readonly onOpenBeside?: ((threadId: string) => void) | undefined;
}) {
  const t = useT("navigation");
  const [actionsFocused, setActionsFocused] = useState(false);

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
  const change = useChangeBadge(thread.id);
  const effectiveActiveChildCount = Math.max(
    activeSubagentCount,
    telemetrySummary?.activeCount ?? 0,
  );
  const effectiveChildNeedsApproval =
    summary.childNeedsApproval || (telemetrySummary?.needsApproval ?? false);
  const effectiveChildNeedsInput =
    summary.childNeedsInput || (telemetrySummary?.needsInput ?? false);
  const effectiveChildHasPausedTask = summary.childHasPausedTask;
  const childPendingCount = Math.max(
    0,
    summary.pendingOperatorActionCount - ownPendingCount(summary),
  );
  const status = resolveThreadCardStatus(thread, {
    activeChildCount: effectiveActiveChildCount,
    childNeedsApproval: effectiveChildNeedsApproval,
    childNeedsInput: effectiveChildNeedsInput,
    childHasPausedTask: effectiveChildHasPausedTask,
    childPendingCount,
    lastVisitedAt,
  });

  const attentionBadge =
    status.kind === "approval" || status.kind === "input" || status.kind === "paused"
      ? status.kind
      : null;
  const canReview = attentionBadge !== null && !confirmDelete && !isRenaming;
  const isEmphasizedTitle =
    isSelected ||
    status.kind === "approval" ||
    status.kind === "input" ||
    status.kind === "paused" ||
    status.kind === "preparing" ||
    status.kind === "goal" ||
    status.kind === "working" ||
    status.kind === "done";

  const providerKey = thread.modelSelection.instanceId || thread.providerInstanceId;
  const portraitProvider = resolvePortraitProviderDriver(providerKey, providerDriverByInstanceId);
  const priorProviders = collectPriorProviders(
    providerKey,
    thread.providerInstanceHistory,
    providerDriverByInstanceId,
  );
  const resolvedEffort = extractPortraitEffort(thread.modelSelection.options);
  const portraitStatusPip = resolvePortraitStatusPip(status);
  const hideCurrentProviderIcon = showPortrait;
  const showBranch = Boolean(thread.branch && thread.branch.length > 0);
  const showProviderIcons = priorProviders.length > 0 || !hideCurrentProviderIcon;
  const hasMetaRow =
    hasGitHobotnicaDraft ||
    plan !== null ||
    effectiveActiveChildCount > 0 ||
    primaryPullRequest !== null ||
    showBranch ||
    showProviderIcons;

  const tone = resolveThreadTone(status);

  const statusSlotVisibilityClass =
    confirmDelete || isRenaming
      ? "opacity-0"
      : isAnyDragging || canReview
        ? ""
        : status.kind === "failed"
          ? actionsFocused
            ? onOpenBeside
              ? "mr-[90px]"
              : "mr-[68px]"
            : onOpenBeside
              ? "group-hover:mr-[90px]"
              : "group-hover:mr-[68px]"
          : actionsFocused
            ? "opacity-0"
            : "group-hover:opacity-0";

  // Static class strings so Tailwind sees every variant.
  const reviewPadClass = onOpenBeside
    ? actionsFocused
      ? "pr-[78px]"
      : "group-hover:pr-[78px]"
    : actionsFocused
      ? "pr-14"
      : "group-hover:pr-14";
  const displayTitle = thread.title || t("Untitled thread");
  const reviewAriaLabel =
    status.kind === "approval"
      ? t("Review Approval for {title}", { title: displayTitle })
      : status.kind === "input"
        ? t("Review Input for {title}", { title: displayTitle })
        : status.kind === "paused"
          ? t("Review Paused for {title}", { title: displayTitle })
          : t("Review {title}", { title: displayTitle });
  const cardLines = (
    <>
      <div className="flex h-5 items-center gap-1.5">
        <ProjectFavicon project={project} title={project?.title ?? t("Scratch")} size="xs" />
        {paneCount > 0 ? <PaneLocator slot={paneNumber} /> : null}
        {hideProjectLabel ? null : (
          <span data-thread-project="true" className="nav-thread-project min-w-0 flex-1 truncate">
            {project?.title ?? t("No project")}
          </span>
        )}
        <div
          data-thread-status-slot="true"
          className={`relative ml-auto flex shrink-0 items-center transition-[opacity,margin] ${statusSlotVisibilityClass}`}
        >
          {canReview ? (
            <button
              type="button"
              data-thread-attention=""
              aria-label={reviewAriaLabel}
              onClick={() => {
                const state = useCockpitStore.getState();
                const row = resolveThreadAttention(state.shell, thread.id, attentionBadge);
                state.jumpToAttention(row?.destination ?? thread.id, row?.focus);
              }}
              className="pointer-events-auto inline-flex h-5 cursor-pointer items-center rounded-[var(--radius-chip)] hover:bg-[var(--surface-active)]"
            >
              <ThreadCardStatusBadge status={status} updatedAt={thread.updatedAt} nowMs={nowMs} />
            </button>
          ) : (
            <ThreadCardStatusBadge status={status} updatedAt={thread.updatedAt} nowMs={nowMs} />
          )}
        </div>
      </div>

      <div className={`mt-0.5 flex min-w-0 items-start ${canReview ? reviewPadClass : ""}`}>
        {isRenaming ? (
          <InlineTitleRenameForm
            initialTitle={thread.title}
            inputClassName="text-ui leading-[1.3]"
            onEnd={(nextTitle) => onRenameEnd(thread.id, nextTitle)}
          />
        ) : (
          <span
            data-thread-title="true"
            title={thread.title || undefined}
            className={`line-clamp-2 min-w-0 flex-1 text-ui leading-[1.3] break-words ${
              isEmphasizedTitle
                ? "font-medium text-[var(--ink-primary)]"
                : "font-normal text-[var(--ink-secondary)] group-hover:text-[var(--ink-primary)]"
            }`}
          >
            {displayTitle}
          </span>
        )}
      </div>

      {change && !isRenaming && !confirmDelete ? (
        <span data-thread-changes={change.tone} className="nav-changes" title={change.description}>
          {change.label}
        </span>
      ) : null}
      {hasMetaRow ? (
        <div className="nav-thread-meta mt-1 text-2xs">
          {hasGitHobotnicaDraft ? (
            <span
              data-githobotnica-draft-badge="true"
              title={t("Draft waiting from GitHobotnica")}
              className="inline-flex shrink-0 items-center rounded-[var(--radius-chip)] bg-[var(--surface-chip)] px-1 font-mono text-2xs font-medium text-[var(--accent-brand)]"
            >
              {t("Draft")}
            </span>
          ) : null}

          {plan !== null ? <ThreadPlanChip plan={plan} /> : null}

          {effectiveActiveChildCount > 0 ? (
            <AgentCountChip
              count={effectiveActiveChildCount}
              tone={
                effectiveChildNeedsApproval ||
                effectiveChildHasPausedTask ||
                status.kind === "paused"
                  ? "approval"
                  : effectiveChildNeedsInput
                    ? "input"
                    : "working"
              }
            />
          ) : null}

          {primaryPullRequest !== null ? (
            <span
              className={`inline-flex shrink-0 items-center gap-0.5 font-mono text-2xs tabular-nums ${resolvePullRequestColorClass(primaryPullRequest)}`}
            >
              <GitPullRequest className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
              <span>
                #{primaryPullRequest.number}
                {summary.pullRequestCount > 1 ? ` +${summary.pullRequestCount - 1}` : ""}
              </span>
            </span>
          ) : null}
          {showBranch ? (
            <span
              data-thread-branch="true"
              title={thread.branch ?? undefined}
              className="inline-flex min-w-0 items-center gap-1 font-mono text-[var(--ink-muted)]"
            >
              <GitBranch className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
              <span className="min-w-0 truncate">{thread.branch}</span>
            </span>
          ) : null}

          {showProviderIcons ? (
            <span className="nav-thread-providers ml-auto flex items-center gap-1">
              {priorProviders.map((prior) => (
                <ProviderIcon
                  key={prior}
                  provider={prior}
                  size={12}
                  colored
                  className="opacity-50"
                />
              ))}
              {!hideCurrentProviderIcon ? (
                <ProviderIcon provider={portraitProvider} size={13} colored />
              ) : null}
            </span>
          ) : null}
        </div>
      ) : null}
    </>
  );

  const cardInner = showPortrait ? (
    <div className="flex min-w-0 items-start gap-2">
      <AgentPortrait
        provider={portraitProvider}
        model={thread.modelSelection.model}
        effort={resolvedEffort}
        threadId={thread.id}
        nativeSessionId={thread.activeProviderThreadId}
        mood={resolvePortraitMood(status)}
        size={28}
        fallbackIconSize={14}
        framed={true}
        statusDotColorVar={portraitStatusPip.colorVar}
        statusActive={portraitStatusPip.active}
        statusRingClass="ring-[var(--row-bg)]"
        className="mt-0.5"
      />
      <div className="min-w-0 flex-1">{cardLines}</div>
    </div>
  ) : (
    cardLines
  );

  return (
    <div
      data-thread-card={thread.id}
      data-nav-pane={paneNumber || undefined}
      data-pane-number={paneNumber || undefined}
      data-thread-dragging={isDragging ? "true" : undefined}
      data-thread-drop-indicator={dropIndicator ?? undefined}
      data-selected={isSelected ? "true" : undefined}
      data-tone={tone}
      onPointerDown={
        isRenaming || confirmDelete ? undefined : (event) => onDragPointerDown(event, thread.id)
      }
      className={`nav-thread group relative rounded-[var(--radius-control)] ${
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
          aria-label={canReview ? displayTitle : undefined}
          onClick={() => onSelect(thread.id)}
          aria-current={isSelected ? "page" : undefined}
          className={`block w-full rounded-[var(--radius-control)] px-2.5 py-2 text-left ${canReview ? "absolute inset-0 h-full" : ""} ${isAnyDragging ? "cursor-grabbing" : "cursor-pointer"}`}
        >
          {canReview ? null : cardInner}
        </button>
      )}
      {canReview ? (
        <div className="pointer-events-none px-2.5 py-2 text-left">{cardInner}</div>
      ) : null}

      <ThreadRowActions
        threadId={thread.id}
        settled={settled}
        confirmDelete={confirmDelete}
        hideActions={isRenaming || isAnyDragging}
        positionClassName={canReview ? "top-7 right-2" : "top-2 right-2"}
        onFocusChange={setActionsFocused}
        onToggleSettle={onToggleSettle}
        onConfirmDeleteChange={onConfirmDeleteChange}
        onDelete={onDelete}
        onOpenBeside={onOpenBeside}
      />
    </div>
  );
});

function SettledThreadRow({
  summary,
  nowMs,
  showPortrait,
  providerDriverByInstanceId,
  hideProjectLabel,
  hasGitHobotnicaDraft,
  isSelected,
  isRenaming,
  confirmDelete,
  onSelect,
  onToggleSettle,
  onConfirmDeleteChange,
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
  readonly onSelect: (threadId: string) => void;
  readonly onToggleSettle: (threadId: string, settled: boolean) => void;
  readonly onConfirmDeleteChange: (threadId: string, open: boolean) => void;
  readonly onDelete: (threadId: string) => void;
  readonly onRenameEnd: (threadId: string, nextTitle?: string) => void;
  readonly onOpenBeside?: ((threadId: string) => void) | undefined;
}) {
  const t = useT("navigation");
  const [actionsFocused, setActionsFocused] = useState(false);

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
      threadId={thread.id}
      nativeSessionId={thread.activeProviderThreadId}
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
      className="nav-thread group relative flex items-start rounded-[var(--radius-control)]"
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
                  confirmDelete || actionsFocused ? "opacity-0" : "group-hover:opacity-0"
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

      <ThreadRowActions
        threadId={thread.id}
        settled={summary.settled}
        confirmDelete={confirmDelete}
        hideActions={isRenaming}
        positionClassName="top-1.5 right-1.5"
        onFocusChange={setActionsFocused}
        onToggleSettle={onToggleSettle}
        onConfirmDeleteChange={onConfirmDeleteChange}
        onDelete={onDelete}
        onOpenBeside={onOpenBeside}
      />
    </div>
  );
}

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
  searchInputRef,
  onStartDraft,
  isOverlay = false,
  onCloseOverlay,
  compactShellHeader = false,
  choosingPane = false,
  onOpenBeside,
}: NavRailProps) {
  const t = useT("navigation");
  const shell = useCockpitStore((state) => state.shell);
  const providers = useCockpitStore((state) => state.providers);
  const paneChoice = useCockpitStore((state) => (choosingPane ? state.workspace : null));
  const globalNeedsYouCount = useCockpitStore((state) => state.globalNeedsYouCount);
  const activeThreadId = useCockpitStore((state) => state.activeThreadId);
  const activeProjectionThread = useCockpitStore((state) => {
    const thread = state.activeThread.projection?.thread;
    return thread && isThreadSettled(thread) ? thread : null;
  });
  const selectedProjectFilterId = useCockpitStore((state) => state.selectedProjectFilterId);
  const subagentTelemetryByKey = useCockpitStore((state) => state.subagentTelemetryByKey);
  const pendingGitHobotnicaDrafts = useCockpitStore((state) => state.pendingGitHobotnicaDrafts);
  const lastVisitedAtByThreadId = useCockpitStore((state) => state.lastVisitedAtByThreadId);
  const settledShelfExpanded = useCockpitStore(
    (state) => state.uiPrefs.settledShelfExpanded === true,
  );
  const serverVersion = useCockpitStore((state) => state.environment?.serverVersion ?? null);
  const appVersionLabel =
    serverVersion && serverVersion.trim().length > 0
      ? `v${serverVersion.trim().replace(/^v/i, "")}`
      : null;
  const showClaudeVillePortraits = useCockpitStore(
    (state) => state.uiPrefs.showClaudeVillePortraits !== false,
  );
  const claudeVillePortraitStatus = useClaudeVillePortraitStatus(showClaudeVillePortraits);
  const portraitsEnabledAndAvailable =
    showClaudeVillePortraits && claudeVillePortraitStatus.available;
  const setSettledShelfExpanded = useCockpitStore((state) => state.setSettledShelfExpanded);
  const toggleSidebarCollapsed = useCockpitStore((state) => state.toggleSidebarCollapsed);
  const setNavOverlayOpen = useCockpitStore((state) => state.setNavOverlayOpen);
  const setCommandPaletteOpen = useCockpitStore((state) => state.setCommandPaletteOpen);
  const setSelectedProjectFilterId = useCockpitStore((state) => state.setSelectedProjectFilterId);
  const openAddProjectModal = useCockpitStore((state) => state.openAddProjectModal);
  const openSettingsModal = useCockpitStore((state) => state.openSettingsModal);
  const selectThread = useCockpitStore((state) => state.selectThread);
  const setAttentionInboxOpen = useCockpitStore((state) => state.setAttentionInboxOpen);
  const dispatchCommand = useCockpitStore((state) => state.dispatchCommand);
  const loadOlderSettledThreads = useCockpitStore((state) => state.loadOlderSettledThreads);

  const [query, setQuery] = useState("");
  const [renamingThreadId, setRenamingThreadId] = useState<string | null>(null);
  const [confirmDeleteThreadId, setConfirmDeleteThreadId] = useState<string | null>(null);
  const [removeProjectTarget, setRemoveProjectTarget] = useState<NavProjectRef | null>(null);
  const [dragState, setDragState] = useState<ActiveThreadDragState | null>(null);
  const [pendingOrderOverrides, setPendingOrderOverrides] = useState<
    Readonly<Record<string, PendingThreadOrderOverride>>
  >({});

  const navRef = useRef<HTMLElement | null>(null);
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

  useEffect(() => {
    if (!isOverlay || !onCloseOverlay) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (
        event.key !== "Escape" ||
        event.defaultPrevented ||
        event.isComposing ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey
      ) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      onCloseOverlay();
    };
    globalThis.window?.addEventListener("keydown", handleKeyDown);
    return () => {
      globalThis.window?.removeEventListener("keydown", handleKeyDown);
    };
  }, [isOverlay, onCloseOverlay]);

  const projects = useMemo<ReadonlyArray<WireOrchestrationProjectShell>>(
    () =>
      Object.values(shell.projectsById)
        .filter((project) => project.archivedAt == null)
        .toSorted((left, right) => {
          const leftPinned = left.pinnedAt != null ? 1 : 0;
          const rightPinned = right.pinnedAt != null ? 1 : 0;
          if (leftPinned !== rightPinned) return rightPinned - leftPinned;
          return left.title.localeCompare(right.title);
        }),
    [shell.projectsById],
  );

  const scopedProject = useMemo(
    () =>
      selectedProjectFilterId !== null
        ? (projects.find((project) => project.id === selectedProjectFilterId) ?? null)
        : null,
    [projects, selectedProjectFilterId],
  );
  const effectiveSelectedProjectId = scopedProject?.id ?? null;

  const activeOrderKeyOverrides = useMemo<Readonly<Record<string, string>> | undefined>(() => {
    const entries = Object.entries(pendingOrderOverrides);
    if (entries.length === 0) return undefined;
    const next: Record<string, string> = {};
    let hasAny = false;
    for (const [threadId, entry] of entries) {
      const thread = shell.threadsById[threadId];
      if (!thread) continue;
      const currentKey = thread.activeOrderKey || null;
      if (entry.settled && (currentKey === entry.orderKey || currentKey !== entry.previousKey)) {
        continue;
      }
      next[threadId] = entry.orderKey;
      hasAny = true;
    }
    return hasAny ? next : undefined;
  }, [pendingOrderOverrides, shell.threadsById]);

  const flatThreads = useMemo(
    () =>
      selectFlatNavThreads(shell, {
        projectFilterId: effectiveSelectedProjectId,
        query,
        ...(activeOrderKeyOverrides ? { orderKeyOverrides: activeOrderKeyOverrides } : {}),
      }),
    [activeOrderKeyOverrides, effectiveSelectedProjectId, query, shell],
  );
  const latestNavRef = useRef<{
    readonly flatThreads: FlatNavThreadsResult;
    readonly orderKeyOverrides: typeof activeOrderKeyOverrides;
  }>({ flatThreads, orderKeyOverrides: activeOrderKeyOverrides });

  const telemetryByRootThreadId = useMemo(() => {
    const dedupedByRoot = new Map<
      string,
      Map<string, { readonly updatedAtMs: number; readonly tone: AgentTone }>
    >();

    const recordForRoot = (
      rootId: string,
      canonicalKey: string,
      updatedAtMs: number,
      tone: AgentTone,
    ) => {
      let bucket = dedupedByRoot.get(rootId);
      if (bucket === undefined) {
        bucket = new Map();
        dedupedByRoot.set(rootId, bucket);
      }
      const existing = bucket.get(canonicalKey);
      if (existing === undefined || updatedAtMs >= existing.updatedAtMs) {
        bucket.set(canonicalKey, { updatedAtMs, tone });
      }
    };

    for (const entry of Object.values(subagentTelemetryByKey)) {
      if (entry.origin === "root") continue;
      if (!ACTIVE_TELEMETRY_PHASES.has(entry.phase)) continue;
      const canonicalKey = entry.childThreadId ?? entry.subagentId;
      const operatorActions = entry.pendingActions.filter((action) => action.audience !== "parent");
      const needsApproval =
        entry.pendingActions.length > 0
          ? operatorActions.some((action) => action.kind !== "question")
          : entry.phase === "awaiting_approval";
      const tone: AgentTone = needsApproval
        ? "approval"
        : operatorActions.length > 0
          ? "input"
          : "working";
      recordForRoot(entry.owningThreadId, canonicalKey, entry.updatedAtMs, tone);
      if (entry.parentThreadId && entry.parentThreadId !== entry.owningThreadId) {
        recordForRoot(entry.parentThreadId, canonicalKey, entry.updatedAtMs, tone);
      }
    }

    const result = new Map<string, TelemetryChildSummary>();
    for (const [rootId, bucket] of dedupedByRoot) {
      let needsApproval = false;
      let needsInput = false;
      for (const child of bucket.values()) {
        if (child.tone === "approval") needsApproval = true;
        if (child.tone === "input") needsInput = true;
      }
      result.set(rootId, { activeCount: bucket.size, needsApproval, needsInput });
    }
    return result;
  }, [subagentTelemetryByKey]);

  const providerDriverByInstanceId = useMemo(() => {
    const map = new Map<string, string>();
    for (const provider of providers) {
      if (provider.driver) {
        map.set(provider.instanceId, provider.driver);
      }
    }
    return map;
  }, [providers]);

  const hasProviderWarning = useMemo(
    () =>
      providers.some(
        (provider) =>
          provider.enabled && (provider.status === "warning" || provider.status === "error"),
      ),
    [providers],
  );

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

  const readVisibleIds = () =>
    latestNavRef.current.flatThreads.active.map((entry) => entry.thread.id);

  const commitActiveReorder = (
    draggedId: string,
    targetId: string,
    placement: ThreadDropPlacement,
  ) => {
    const currentShell = useCockpitStore.getState().shell;
    const { orderKeyOverrides } = latestNavRef.current;
    const visibleOrderedIds = readVisibleIds();
    const fullFlat = selectFlatNavThreads(
      currentShell,
      orderKeyOverrides ? { orderKeyOverrides } : undefined,
    );
    const fullOrderedThreads = fullFlat.active.map((entry) => entry.thread);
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
          if (results[idx]?.status === "rejected" || latestKey === existing.orderKey) {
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

    if (readVisibleIds().length < 2) return;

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
      const sectionEl =
        navRef.current?.querySelector<HTMLElement>('[data-thread-section="active"]') ?? null;
      return resolveSectionDropTarget(sectionEl, clientY, readVisibleIds(), threadId);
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
    latestNavRef.current = { flatThreads, orderKeyOverrides: activeOrderKeyOverrides };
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
      ).catch(() => undefined);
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
        .catch(() => undefined);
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
      }).catch(() => undefined);
    },
    [dispatchCommand],
  );

  const handleConfirmDeleteChange = useCallback((threadId: string, open: boolean) => {
    if (open) setRenamingThreadId(null);
    setConfirmDeleteThreadId(open ? threadId : null);
  }, []);

  const handleMoveThread = (threadId: string, move: ThreadMenuMove) => {
    const visibleIds = readVisibleIds();
    const index = visibleIds.indexOf(threadId);
    const targetId =
      move === "top" ? visibleIds[0] : visibleIds[move === "up" ? index - 1 : index + 1];
    if (index === -1 || targetId === undefined || targetId === threadId) return;
    commitActiveReorder(threadId, targetId, move === "down" ? "after" : "before");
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
    const reorderable = cardId !== undefined && query.trim().length === 0 && section === "active";
    const sectionIds = reorderable ? readVisibleIds() : [];
    const rowIndex = cardId !== undefined ? sectionIds.indexOf(cardId) : -1;
    const rowButton =
      rowEl instanceof HTMLButtonElement
        ? rowEl
        : rowEl.querySelector<HTMLElement>(":scope > button");
    const { x, y } = resolveContextMenuCoords(event, rowButton ?? rowEl);
    const rowPayload: ContextMenuPayload = {
      kind: "nav-row",
      rowEl,
      onStartDraft: handleStartDraftFromNav,
      onSelect: handleSelectThread,
      onRename: (id) => {
        setConfirmDeleteThreadId(null);
        setRenamingThreadId(id);
      },
      onRequestDelete: (id) => {
        setRenamingThreadId(null);
        setConfirmDeleteThreadId(id);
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
    };
    const rowThreadId =
      cardId ??
      rowEl.dataset.settledThreadRow ??
      rowEl.dataset.remoteActiveRow ??
      rowEl.dataset.remoteSettledRow;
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
    const project = shell.projectsById[activeProjectionThread.projectId] ?? null;
    if (project?.archivedAt != null) return null;
    const summary = createSettledNavSummaryFromAppThread(activeProjectionThread, project);
    return matchesFlatNavQuery(summary, normalizedQueryLower) ? summary : null;
  }, [
    activeProjectionThread,
    activeThreadId,
    effectiveSelectedProjectId,
    flatThreads.settled,
    normalizedQueryLower,
    shell.projectsById,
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

  const { active: remoteActiveSearchRows, settled: remoteSettledSearchRows } = useMemo<{
    readonly active: ReadonlyArray<RemoteNavSearchRow>;
    readonly settled: ReadonlyArray<RemoteNavSearchRow>;
  }>(() => {
    const data = activeRemoteSearch;
    if (data === null) return { active: [], settled: [] };

    const { archivedThreadsById, projectsById, threadsById } = shell;
    const localIds = new Set<string>();
    for (const entry of flatThreads.active) localIds.add(entry.thread.id);
    for (const entry of settledRows) localIds.add(entry.thread.id);

    const remoteThreadsById = new Map<string, WireOrchestrationV2ThreadShell>();
    for (const remoteThread of data.threads ?? []) {
      remoteThreadsById.set(remoteThread.id, remoteThread);
    }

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
      if (seen.has(threadId) || localIds.has(threadId) || threadId in archivedThreadsById) {
        return;
      }
      if (!isListedOrchestratorThread(knownThread)) return;
      if (
        effectiveSelectedProjectId !== null &&
        knownThread.projectId !== effectiveSelectedProjectId
      )
        return;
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
      };
      if (isSettled) {
        settledRemoteRows.push(row);
      } else {
        activeRows.push(row);
      }
    };

    for (const match of data.matches) {
      const knownThread =
        remoteThreadsById.get(match.threadId) ?? threadsById[match.threadId] ?? null;
      tryPush(knownThread, match.snippet || null, match.messageCreatedAt ?? null);
    }

    for (const remoteThread of data.threads ?? []) {
      tryPush(remoteThread, null, remoteThread.settledAt ?? remoteThread.updatedAt);
    }

    return { active: activeRows, settled: settledRemoteRows };
  }, [activeRemoteSearch, effectiveSelectedProjectId, flatThreads, settledRows, shell, t]);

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
  const scopeOlderSettledCursor = selectOlderSettledCursorForScope(
    shell,
    effectiveSelectedProjectId,
  );
  const canLoadMoreSettled =
    scopeOlderSettledCursor !== null &&
    (shell.olderSettled === null ||
      shell.olderSettled.counts.length === 0 ||
      flatThreads.unloadedSettledCount > 0);

  const firstVisibleThreadId =
    flatThreads.active[0]?.thread.id ??
    remoteActiveSearchRows[0]?.threadId ??
    visibleSettledRows[0]?.thread.id ??
    remoteSettledSearchRows[0]?.threadId ??
    null;

  const handleSearchKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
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

  const renderRemoteSearchRow = (row: RemoteNavSearchRow, section: "active" | "settled") => {
    const isSelected = row.threadId === activeThreadId;
    return (
      <button
        key={row.threadId}
        type="button"
        data-focus-inset="true"
        data-remote-active-row={section === "active" ? row.threadId : undefined}
        data-remote-settled-row={section === "settled" ? row.threadId : undefined}
        data-remote-title={row.title}
        data-remote-project={row.project?.id}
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
          <span
            className={`block truncate text-xs ${
              isSelected ? "font-medium text-[var(--ink-primary)]" : "text-[var(--ink-secondary)]"
            }`}
          >
            {row.title}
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

  const renderThreadCard = (summary: FlatNavThreadSummary) => {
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
        hideProjectLabel={scopedProject !== null}
        hasGitHobotnicaDraft={gitHobotnicaDraftThreadIds.has(summary.thread.id)}
        isSelected={summary.thread.id === activeThreadId}
        isRenaming={renamingThreadId === summary.thread.id}
        confirmDelete={confirmDeleteThreadId === summary.thread.id}
        isDragging={isDragging}
        isAnyDragging={dragState !== null}
        dropIndicator={dropIndicator}
        onDragPointerDown={onCardDragPointerDown}
        onSelect={handleSelectThread}
        onToggleSettle={handleToggleSettle}
        onConfirmDeleteChange={handleConfirmDeleteChange}
        onDelete={handleDeleteThread}
        onRenameEnd={handleRenameEnd}
        onOpenBeside={onOpenBeside}
      />
    );
  };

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
      {compactShellHeader ? (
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
              <svg
                className="nav-library-traces"
                viewBox="0 0 86 24"
                fill="none"
                stroke="currentColor"
                aria-hidden="true"
              >
                <path d="M0 7H24L35 18H62L78 2" opacity=".42" />
                <path d="M4 12H23L32 21H66L81 6" />
                <path d="M23 3H41L48 10H61L65 6" stroke="var(--accent-brand)" />
                <path d="M8 4h7m35 10h12m5 6 12-12" strokeWidth="2.5" opacity=".4" />
                <circle cx="4" cy="12" r="2.5" fill="currentColor" />
                <circle cx="65" cy="6" r="2.5" fill="var(--accent-brand)" stroke="none" />
              </svg>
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
              type="button"
              onClick={() => {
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
      ) : (
        <div className="shrink-0 px-2 pt-2 pb-1.5">
          <div
            data-slot="sidebar-brand-banner"
            className="cockpit-brand-banner relative flex items-center justify-between gap-2 overflow-hidden px-2 py-2 pl-2.5"
          >
            <div className="flex min-w-0 flex-1 items-center gap-2.5">
              <img
                src="/favicon.svg"
                alt=""
                className="h-10 w-10 shrink-0 rounded-[9px] shadow-[0_2px_10px_rgba(0,0,0,0.55)]"
              />
              <div className="flex min-w-0 flex-col gap-1">
                <span className="cockpit-brand-wordmark truncate text-base leading-[1.05] font-bold tracking-[-0.025em]">
                  Хоботница
                </span>
                <div className="flex min-w-0 items-center gap-1.5">
                  <span
                    className="inline-flex shrink-0 items-center gap-[2.5px]"
                    aria-hidden="true"
                  >
                    <span className="h-1 w-1 rounded-[1px] bg-[var(--provider-claude)]" />
                    <span className="h-1 w-1 rounded-[1px] bg-[var(--provider-gemini)]" />
                    <span className="h-1 w-1 rounded-[1px] bg-[var(--provider-codex)]" />
                    <span className="h-1 w-1 rounded-[1px] bg-[var(--provider-glm)]" />
                    <span className="h-1 w-1 rounded-[1px] bg-[var(--status-success)]" />
                  </span>
                  <span className="truncate font-mono text-[10px] font-medium tracking-wider text-[var(--ink-muted)] uppercase">
                    {t("cockpit")}
                  </span>
                  {appVersionLabel ? (
                    <span
                      data-slot="sidebar-app-version"
                      className="shrink-0 font-mono text-[10px] font-medium tracking-normal text-[var(--accent-brand)] tabular-nums"
                    >
                      {appVersionLabel}
                    </span>
                  ) : null}
                </div>
              </div>
            </div>

            <div
              className={`flex shrink-0 flex-col items-end ${
                globalNeedsYouCount > 0 ? "justify-between gap-1 self-stretch" : "justify-center"
              }`}
            >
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
                  type="button"
                  onClick={() => {
                    setNavOverlayOpen(false);
                    toggleSidebarCollapsed();
                  }}
                  aria-label={t("Collapse sidebar")}
                  className="inline-flex size-6 cursor-pointer items-center justify-center rounded-[var(--radius-control)] border border-transparent text-[var(--ink-muted)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
                >
                  <PanelLeftClose className="h-3.5 w-3.5" />
                </button>
              )}

              {globalNeedsYouCount > 0 ? (
                <button
                  type="button"
                  onClick={() => {
                    setAttentionInboxOpen(true);
                    if (isOverlay) onCloseOverlay?.();
                  }}
                  aria-label={t("Open Attention Inbox ({count})", { count: globalNeedsYouCount })}
                  className="inline-flex cursor-pointer items-center gap-1 rounded-full bg-[var(--status-needs-you-surface)] px-1.5 py-0.5 text-[10px] leading-none font-semibold text-[var(--status-needs-you)] tabular-nums hover:brightness-110"
                >
                  <AlertTriangle className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
                  <span>{globalNeedsYouCount}</span>
                </button>
              ) : null}
            </div>
          </div>
        </div>
      )}

      <div className="nav-library-tools flex shrink-0 items-center gap-1 px-2 pb-1.5">
        <div className="nav-library-search flex h-8 min-w-0 flex-1 items-center gap-1.5 rounded-[var(--radius-control)] border border-transparent bg-[var(--surface-subtle)] px-2 text-xs text-[var(--ink-primary)] transition-colors focus-within:border-[var(--ring-focus)] focus-within:bg-[var(--surface-hover)]">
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

        <PanelErrorBoundary panelName={t("Project filter")} inline={true}>
          <Suspense
            fallback={
              <button
                type="button"
                aria-haspopup="dialog"
                aria-expanded={false}
                aria-label={t("Filter by project")}
                className={`inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-[var(--radius-control)] border border-transparent transition-colors ${
                  scopedProject !== null
                    ? "bg-[var(--surface-active)] text-[var(--ink-primary)] hover:bg-[var(--surface-active)]"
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
              className="shrink-0"
            />
          </Suspense>
        </PanelErrorBoundary>

        <button
          type="button"
          onClick={() => handleStartDraftFromNav(effectiveSelectedProjectId)}
          aria-label={t("New thread")}
          className="inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-[var(--radius-control)] border border-transparent text-[var(--ink-muted)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
        >
          <SquarePen className="h-3.5 w-3.5" />
        </button>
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

      <nav
        ref={navRef}
        aria-label={t("Threads")}
        onContextMenu={handleNavContextMenu}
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
        {!shell.synchronized &&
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
          ) : scopedProject !== null ? (
            <div className="flex flex-col items-center gap-2 px-3 py-8 text-center">
              <p className="text-xs text-[var(--ink-muted)]">
                {t("No active threads in {project}", { project: scopedProject.title })}
              </p>
              <button
                type="button"
                onClick={() => setSelectedProjectFilterId(null)}
                className="cursor-pointer rounded-[var(--radius-control)] px-2 py-1 text-xs font-medium text-[var(--ink-secondary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
              >
                {t("Show all projects")}
              </button>
            </div>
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
                {flatThreads.active.map((summary) => renderThreadCard(summary))}
                {remoteActiveSearchRows.map((row) => renderRemoteSearchRow(row, "active"))}
              </div>
            ) : null}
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
                    onSelect={handleSelectThread}
                    onToggleSettle={handleToggleSettle}
                    onConfirmDeleteChange={handleConfirmDeleteChange}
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
                disabled={shell.olderSettledLoading}
                onClick={() => {
                  void (
                    effectiveSelectedProjectId !== null
                      ? loadOlderSettledThreads([effectiveSelectedProjectId])
                      : loadOlderSettledThreads()
                  ).catch(() => undefined);
                }}
                className="mt-1 flex h-7 w-full cursor-pointer items-center justify-center rounded-[var(--radius-control)] text-xs text-[var(--ink-muted)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)] disabled:cursor-default disabled:opacity-50"
              >
                {shell.olderSettledLoading ? t("Loading...") : t("Show 25 more")}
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

        {compactShellHeader ? null : (
          <div className="mt-0.5 flex items-center justify-between">
            <button
              type="button"
              onClick={() => {
                openSettingsModal(hasProviderWarning ? "providers" : "general");
                if (isOverlay) onCloseOverlay?.();
              }}
              aria-label={
                hasProviderWarning
                  ? t("Open settings, provider needs attention")
                  : t("Open settings")
              }
              title={
                hasProviderWarning
                  ? t("Settings ({keys}) · provider needs attention", { keys: SHORTCUT.settings })
                  : t("Settings ({keys})", { keys: SHORTCUT.settings })
              }
              className="relative inline-flex size-7 cursor-pointer items-center justify-center rounded-[var(--radius-control)] border border-transparent text-[var(--ink-muted)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
            >
              <Settings className="h-3.5 w-3.5" />
              {hasProviderWarning ? (
                <span
                  data-provider-health-dot="warning"
                  aria-hidden="true"
                  className="absolute top-1 right-1 h-1.5 w-1.5 rounded-full bg-[var(--status-needs-you)]"
                />
              ) : null}
            </button>

            <button
              type="button"
              onClick={() => {
                setCommandPaletteOpen(true);
                if (isOverlay) onCloseOverlay?.();
              }}
              aria-label={t("Open command palette")}
              title={t("Command palette ({keys})", { keys: SHORTCUT.palette })}
              className="inline-flex size-7 cursor-pointer items-center justify-center rounded-[var(--radius-control)] border border-transparent text-[var(--ink-muted)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
            >
              <Command className="h-3.5 w-3.5" />
            </button>
          </div>
        )}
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
