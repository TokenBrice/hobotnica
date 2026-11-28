import type {
  WireOrchestrationProjectShell,
  WireOrchestrationV2SearchThreadsResult,
  WireOrchestrationV2ThreadShell,
} from "@hobotnica/contracts/cockpitWireTypes";
import {
  AlertTriangle,
  Archive,
  ArchiveRestore,
  Check,
  ChevronRight,
  CircleAlert,
  CircleCheck,
  CircleDashed,
  CircleDot,
  CircleDotDashed,
  Command,
  Cpu,
  Folder,
  GitBranch,
  GitPullRequest,
  Keyboard,
  MessageCircleQuestion,
  PanelLeftClose,
  Pin,
  PinOff,
  Plus,
  Search,
  Settings,
  ShieldQuestion,
  SquarePen,
  Trash2,
  X,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type MouseEvent as ReactMouseEvent,
  type RefObject,
} from "react";

import {
  findProviderForCanonicalKey,
  formatRelativeAge,
  newClientId,
  selectNextNeedsYouThreadId,
} from "../state/cockpitHelpers.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import { isNativeEditableContextTarget, openContextMenu } from "../state/contextMenu.ts";
import { CANONICAL_PROVIDER_LIST, type CanonicalProviderKey } from "../state/providerOptions.ts";
import {
  createSettledNavSummaryFromAppThread,
  isListedOrchestratorThread,
  isThreadSettled,
  matchesFlatNavQuery,
  resolveThreadCardStatus,
  selectFlatNavThreads,
  selectOlderSettledCursorForScope,
  type FlatNavThreadSummary,
  type ThreadCardStatus,
} from "../state/shellReducer.ts";
import { ElapsedTimer } from "./ElapsedTimer.tsx";
import { ProjectFavicon } from "./ProjectFavicon.tsx";
import { ProviderIcon, resolveProviderIconKey } from "./ProviderIcons.tsx";

const MINUTE_TICK_MS = 60_000;
const NAV_SEARCH_DEBOUNCE_MS = 180;
const MIN_REMOTE_SEARCH_LENGTH = 2;
const MAX_REMOTE_SEARCH_LENGTH = 200;
const ACTIVE_TELEMETRY_PHASES = new Set([
  "starting",
  "thinking",
  "tool_running",
  "awaiting_approval",
]);

export interface NavRailProps {
  readonly searchInputRef: RefObject<HTMLInputElement | null>;
  readonly onStartDraft: (projectId?: string | null) => void;
  readonly isOverlay?: boolean;
  readonly onCloseOverlay?: () => void;
}

interface TelemetryChildSummary {
  readonly activeCount: number;
  readonly needsApproval: boolean;
}

interface RemoteNavSearchState {
  readonly key: string;
  readonly status: "loading" | "ready" | "error";
  readonly data: WireOrchestrationV2SearchThreadsResult | null;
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

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- refreshes relative age labels once per minute with a single shared timer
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
): ReadonlyArray<string> {
  if (!history || history.length === 0) return [];
  const seenIconKeys = new Set<string>([resolveProviderIconKey(currentProviderKey)]);
  const priors: string[] = [];
  for (let idx = history.length - 1; idx >= 0; idx -= 1) {
    const candidate = history[idx];
    if (!candidate) continue;
    const iconKey = resolveProviderIconKey(candidate);
    if (seenIconKeys.has(iconKey)) continue;
    seenIconKeys.add(iconKey);
    priors.push(candidate);
    if (priors.length >= 2) break;
  }
  return priors;
}

function resolvePullRequestColorClass(
  primaryPullRequest: NonNullable<FlatNavThreadSummary["primaryPullRequest"]>,
): string {
  const state = primaryPullRequest.snapshot?.state;
  if (state === "merged") return "text-[var(--provider-gemini)]";
  if (state === "closed" || primaryPullRequest.snapshot?.checksState === "failing") {
    return "text-[var(--status-failed)]";
  }
  return "text-[var(--status-success)]";
}

function ThreadCardStatusBadge({
  status,
  updatedAt,
  snoozedUntil,
  nowMs,
}: {
  readonly status: ThreadCardStatus;
  readonly updatedAt: string;
  readonly snoozedUntil?: string | null | undefined;
  readonly nowMs: number;
}) {
  if (
    (status.kind === "idle" || status.kind === "done") &&
    snoozedUntil &&
    Date.parse(snoozedUntil) > nowMs
  ) {
    return (
      <span className="inline-flex items-center gap-1 text-[11px] font-medium text-[var(--ink-muted)]">
        <CircleDotDashed className="h-3 w-3 shrink-0" aria-hidden="true" />
        <span>Snoozed</span>
      </span>
    );
  }

  switch (status.kind) {
    case "approval":
      return (
        <span className="inline-flex items-center gap-1 text-[11px] font-medium text-[var(--status-needs-you)] tabular-nums">
          <ShieldQuestion className="h-3 w-3 shrink-0" aria-hidden="true" />
          <span>
            {status.attentionCount > 1 ? `Approval · ${status.attentionCount}` : "Approval"}
          </span>
        </span>
      );
    case "input":
      return (
        <span className="inline-flex items-center gap-1 text-[11px] font-medium text-[var(--status-input)] tabular-nums">
          <MessageCircleQuestion className="h-3 w-3 shrink-0" aria-hidden="true" />
          <span>{status.attentionCount > 1 ? `Input · ${status.attentionCount}` : "Input"}</span>
        </span>
      );
    case "preparing":
      return (
        <span className="inline-flex items-center gap-1 text-[11px] font-medium text-[var(--status-working)]">
          <CircleDashed className="h-3 w-3 shrink-0" aria-hidden="true" />
          <span>Setting up</span>
          {status.startedAtMs !== null ? (
            <ElapsedTimer
              startedAtMs={status.startedAtMs}
              completedAtMs={null}
              format="compact"
              className="text-[11px]"
            />
          ) : null}
        </span>
      );
    case "goal":
      return (
        <span className="inline-flex items-center gap-1 text-[11px] font-medium text-[var(--status-working)]">
          <CircleDashed className="h-3 w-3 shrink-0" aria-hidden="true" />
          <span>Goal</span>
          {status.startedAtMs !== null ? (
            <ElapsedTimer
              startedAtMs={status.startedAtMs}
              completedAtMs={null}
              format="compact"
              className="text-[11px]"
            />
          ) : null}
        </span>
      );
    case "working":
      return (
        <span className="inline-flex items-center gap-1 text-[11px] font-medium text-[var(--status-working)]">
          <CircleDashed className="h-3 w-3 shrink-0" aria-hidden="true" />
          <span>Working</span>
          {status.startedAtMs !== null ? (
            <ElapsedTimer
              startedAtMs={status.startedAtMs}
              completedAtMs={null}
              format="compact"
              className="text-[11px]"
            />
          ) : null}
        </span>
      );
    case "waiting":
      return (
        <span className="inline-flex items-center gap-1 text-[11px] font-medium text-[var(--ink-muted)]">
          <CircleDotDashed className="h-3 w-3 shrink-0" aria-hidden="true" />
          <span>Waiting</span>
          {status.startedAtMs !== null ? (
            <ElapsedTimer
              startedAtMs={status.startedAtMs}
              completedAtMs={null}
              format="compact"
              className="text-[11px]"
            />
          ) : null}
        </span>
      );
    case "limited":
      return (
        <span className="inline-flex items-center gap-1 text-[11px] font-medium text-[var(--status-needs-you)]">
          <CircleAlert className="h-3 w-3 shrink-0" aria-hidden="true" />
          <span>Limited</span>
        </span>
      );
    case "failed":
      return (
        <span className="inline-flex items-center gap-1 text-[11px] font-medium text-[var(--status-failed)]">
          <CircleAlert className="h-3 w-3 shrink-0" aria-hidden="true" />
          <span>Failed</span>
        </span>
      );
    case "done":
      return (
        <span className="inline-flex items-center gap-1 text-[11px] font-medium text-[var(--status-success)]">
          <CircleCheck className="h-3 w-3 shrink-0" aria-hidden="true" />
          <span>Done</span>
        </span>
      );
    case "idle":
      return (
        <span className="text-[11px] text-[var(--ink-muted)] tabular-nums">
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
        aria-label="Rename thread title"
        className={`w-full rounded border border-[var(--hairline-focus)] bg-[var(--surface-panel)] px-1.5 py-0.5 text-[var(--ink-primary)] focus:outline-none ${inputClassName}`}
      />
    </form>
  );
}

function useRowDeleteFocus(confirmDelete: boolean) {
  const cancelDeleteButtonRef = useRef<HTMLButtonElement | null>(null);
  const deleteTriggerButtonRef = useRef<HTMLButtonElement | null>(null);
  const restoreDeleteFocusRef = useRef(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps keyboard focus inside row delete confirmation and restores focus to delete trigger on cancel
  useEffect(() => {
    if (confirmDelete) {
      cancelDeleteButtonRef.current?.focus();
    } else if (restoreDeleteFocusRef.current) {
      restoreDeleteFocusRef.current = false;
      deleteTriggerButtonRef.current?.focus();
    }
  }, [confirmDelete]);

  return { cancelDeleteButtonRef, deleteTriggerButtonRef, restoreDeleteFocusRef };
}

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
      className={`absolute z-10 flex h-5 items-center gap-1 ${className}`}
    >
      <button
        type="button"
        onClick={(event) => {
          event.stopPropagation();
          onConfirm();
        }}
        className="cursor-pointer rounded bg-[var(--status-failed-solid)] px-1.5 py-0.5 text-[10px] font-semibold text-white hover:brightness-110"
      >
        Del
      </button>
      <button
        ref={cancelButtonRef}
        type="button"
        onClick={(event) => {
          event.stopPropagation();
          onCancel();
        }}
        className="cursor-pointer rounded bg-[var(--surface-elevated)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--ink-secondary)] hover:bg-[var(--surface-active)] hover:text-[var(--ink-primary)]"
      >
        No
      </button>
    </div>
  );
}

function ThreadCard({
  summary,
  telemetrySummary,
  lastVisitedAt,
  nowMs,
  isSelected,
  isRenaming,
  confirmDelete,
  onSelect,
  onTogglePin,
  onToggleSettle,
  onConfirmDeleteChange,
  onDelete,
  onRenameEnd,
}: {
  readonly summary: FlatNavThreadSummary;
  readonly telemetrySummary: TelemetryChildSummary | undefined;
  readonly lastVisitedAt: string | null;
  readonly nowMs: number;
  readonly isSelected: boolean;
  readonly isRenaming: boolean;
  readonly confirmDelete: boolean;
  readonly onSelect: (threadId: string) => void;
  readonly onTogglePin: (summary: FlatNavThreadSummary) => void;
  readonly onToggleSettle: (summary: FlatNavThreadSummary) => void;
  readonly onConfirmDeleteChange: (open: boolean) => void;
  readonly onDelete: (threadId: string) => void;
  readonly onRenameEnd: (nextTitle?: string) => void;
}) {
  const [actionsFocused, setActionsFocused] = useState(false);
  const { cancelDeleteButtonRef, deleteTriggerButtonRef, restoreDeleteFocusRef } =
    useRowDeleteFocus(confirmDelete);

  const { thread, project, settled, activeSubagentCount, primaryPullRequest } = summary;
  const effectiveActiveChildCount = Math.max(
    activeSubagentCount,
    telemetrySummary?.activeCount ?? 0,
  );
  const effectiveChildNeedsApproval =
    summary.childNeedsApproval || (telemetrySummary?.needsApproval ?? false);
  const effectiveChildNeedsInput = summary.childNeedsInput;
  const childPendingCount = Math.max(
    0,
    summary.pendingOperatorActionCount - ownPendingCount(summary),
  );
  const status = resolveThreadCardStatus(thread, {
    activeChildCount: effectiveActiveChildCount,
    childNeedsApproval: effectiveChildNeedsApproval,
    childNeedsInput: effectiveChildNeedsInput,
    childPendingCount,
    lastVisitedAt,
  });

  const isPinned = thread.pinnedAt != null;
  const isEmphasizedTitle =
    isSelected ||
    status.kind === "approval" ||
    status.kind === "input" ||
    status.kind === "preparing" ||
    status.kind === "goal" ||
    status.kind === "working" ||
    status.kind === "done";

  const providerKey = thread.modelSelection.instanceId || thread.providerInstanceId;
  const priorProviders = collectPriorProviders(providerKey, thread.providerInstanceHistory);
  const showBranch =
    primaryPullRequest === null && Boolean(thread.branch && thread.branch.length > 0);

  const cardInner = (
    <>
      <div className="flex h-5 items-center gap-1.5">
        <ProjectFavicon project={project} title={project?.title ?? "Scratch"} size="xs" />
        {isPinned ? (
          <Pin className="h-3 w-3 shrink-0 text-[var(--ink-muted)]" aria-hidden="true" />
        ) : null}
        <span className="min-w-0 flex-1 truncate text-[11.5px] text-[var(--ink-muted)]">
          {project?.title ?? "No project"}
        </span>
        <div
          data-thread-status-slot="true"
          className={`relative ml-auto flex shrink-0 items-center transition-opacity ${
            confirmDelete || actionsFocused || isRenaming ? "opacity-0" : "group-hover:opacity-0"
          }`}
        >
          <ThreadCardStatusBadge
            status={status}
            updatedAt={thread.updatedAt}
            snoozedUntil={thread.snoozedUntil}
            nowMs={nowMs}
          />
        </div>
      </div>

      <div className="mt-0.5 flex min-w-0 items-center">
        {isRenaming ? (
          <InlineTitleRenameForm
            initialTitle={thread.title}
            inputClassName="text-[13px] leading-[1.3]"
            onEnd={onRenameEnd}
          />
        ) : (
          <span
            className={`min-w-0 flex-1 truncate text-[13.5px] leading-[1.3] ${
              isEmphasizedTitle
                ? "font-medium text-[var(--ink-primary)]"
                : "font-normal text-[var(--ink-secondary)] group-hover:text-[var(--ink-primary)]"
            }`}
          >
            {thread.title || "Untitled thread"}
          </span>
        )}
      </div>

      <div className="mt-1 flex h-4 items-center gap-2 text-[11px]">
        {effectiveActiveChildCount > 0 ? (
          <span
            aria-label={`${effectiveActiveChildCount} active subagents`}
            className={`inline-flex shrink-0 items-center gap-1 font-mono text-[11px] font-medium tabular-nums ${
              effectiveChildNeedsApproval
                ? "text-[var(--status-needs-you)]"
                : effectiveChildNeedsInput
                  ? "text-[var(--status-input)]"
                  : "text-[var(--status-success)]"
            }`}
          >
            <CircleDot className="h-3 w-3 shrink-0" aria-hidden="true" />
            <span>{effectiveActiveChildCount}</span>
          </span>
        ) : null}

        {primaryPullRequest !== null ? (
          <span
            className={`inline-flex shrink-0 items-center gap-0.5 font-mono text-[11px] tabular-nums ${resolvePullRequestColorClass(primaryPullRequest)}`}
          >
            <GitPullRequest className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
            <span>#{primaryPullRequest.number}</span>
          </span>
        ) : showBranch ? (
          <span className="inline-flex min-w-0 items-center gap-1 text-[var(--ink-muted)]">
            <GitBranch className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
            <span className="max-w-[96px] truncate">{thread.branch}</span>
          </span>
        ) : null}

        <span className="ml-auto flex shrink-0 items-center gap-1">
          {priorProviders.map((prior) => (
            <ProviderIcon key={prior} provider={prior} size={12} colored className="opacity-50" />
          ))}
          <ProviderIcon provider={providerKey} size={13} colored />
        </span>
      </div>
    </>
  );

  return (
    <div
      data-thread-card={thread.id}
      className={`group relative rounded-md transition-colors ${
        isSelected ? "bg-[var(--surface-active)]" : "bg-transparent hover:bg-[var(--surface-hover)]"
      }`}
    >
      {isRenaming ? (
        <div className="block w-full rounded-md px-2.5 py-2 text-left">{cardInner}</div>
      ) : (
        <button
          type="button"
          onClick={() => onSelect(thread.id)}
          aria-current={isSelected ? "page" : undefined}
          className="block w-full cursor-pointer rounded-md px-2.5 py-2 text-left focus:outline-none"
        >
          {cardInner}
        </button>
      )}

      {confirmDelete ? (
        <RowDeleteConfirm
          className="top-2 right-2"
          cancelButtonRef={cancelDeleteButtonRef}
          onConfirm={() => {
            onConfirmDeleteChange(false);
            onDelete(thread.id);
          }}
          onCancel={() => {
            restoreDeleteFocusRef.current = true;
            onConfirmDeleteChange(false);
          }}
        />
      ) : isRenaming ? null : (
        <div
          data-thread-row-actions="true"
          onFocus={() => setActionsFocused(true)}
          onBlur={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
              setActionsFocused(false);
            }
          }}
          className="pointer-events-none absolute top-2 right-2 z-10 flex h-5 items-center gap-0.5 opacity-0 transition-opacity focus-within:pointer-events-auto focus-within:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100"
        >
          <button
            type="button"
            onClick={(event) => {
              event.stopPropagation();
              onTogglePin(summary);
            }}
            aria-label={isPinned ? "Unpin thread" : "Pin thread"}
            className="inline-flex size-5 cursor-pointer items-center justify-center rounded text-[var(--ink-muted)] hover:bg-[var(--surface-active)] hover:text-[var(--ink-primary)]"
          >
            {isPinned ? <PinOff className="h-3 w-3" /> : <Pin className="h-3 w-3" />}
          </button>
          <button
            type="button"
            onClick={(event) => {
              event.stopPropagation();
              onToggleSettle(summary);
            }}
            aria-label={settled ? "Move thread to active" : "Settle thread"}
            className="inline-flex size-5 cursor-pointer items-center justify-center rounded text-[var(--ink-muted)] hover:bg-[var(--surface-active)] hover:text-[var(--ink-primary)]"
          >
            {settled ? <ArchiveRestore className="h-3 w-3" /> : <Archive className="h-3 w-3" />}
          </button>
          <button
            ref={deleteTriggerButtonRef}
            type="button"
            onClick={(event) => {
              event.stopPropagation();
              setActionsFocused(false);
              onConfirmDeleteChange(true);
            }}
            aria-label="Delete thread"
            className="inline-flex size-5 cursor-pointer items-center justify-center rounded text-[var(--ink-muted)] hover:bg-[var(--surface-active)] hover:text-[var(--status-failed)]"
          >
            <Trash2 className="h-3 w-3" />
          </button>
        </div>
      )}
    </div>
  );
}

function SettledThreadRow({
  summary,
  nowMs,
  isSelected,
  isRenaming,
  confirmDelete,
  onSelect,
  onToggleSettle,
  onConfirmDeleteChange,
  onDelete,
  onRenameEnd,
}: {
  readonly summary: FlatNavThreadSummary;
  readonly nowMs: number;
  readonly isSelected: boolean;
  readonly isRenaming: boolean;
  readonly confirmDelete: boolean;
  readonly onSelect: (threadId: string) => void;
  readonly onToggleSettle: (summary: FlatNavThreadSummary) => void;
  readonly onConfirmDeleteChange: (open: boolean) => void;
  readonly onDelete: (threadId: string) => void;
  readonly onRenameEnd: (nextTitle?: string) => void;
}) {
  const [actionsFocused, setActionsFocused] = useState(false);
  const { cancelDeleteButtonRef, deleteTriggerButtonRef, restoreDeleteFocusRef } =
    useRowDeleteFocus(confirmDelete);

  const { thread, project } = summary;
  const ageTimestamp = thread.settledAt ?? thread.updatedAt;
  const favicon = (
    <ProjectFavicon
      project={project}
      title={project?.title ?? "Scratch"}
      size="xs"
      className="opacity-65"
    />
  );

  return (
    <div
      data-settled-thread-row={thread.id}
      className={`group relative flex h-8 items-center rounded-md transition-colors ${
        isSelected ? "bg-[var(--surface-active)]" : "bg-transparent hover:bg-[var(--surface-hover)]"
      }`}
    >
      {isRenaming ? (
        <div className="flex h-8 min-w-0 flex-1 items-center gap-2 rounded-md px-2">
          {favicon}
          <InlineTitleRenameForm
            initialTitle={thread.title}
            inputClassName="text-xs"
            onEnd={onRenameEnd}
          />
        </div>
      ) : (
        <button
          type="button"
          onClick={() => onSelect(thread.id)}
          aria-current={isSelected ? "page" : undefined}
          className="flex h-8 min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md px-2 text-left focus:outline-none"
        >
          {favicon}
          <span
            className={`min-w-0 flex-1 truncate text-xs ${
              isSelected
                ? "font-medium text-[var(--ink-primary)]"
                : "text-[var(--ink-secondary)] group-hover:text-[var(--ink-primary)]"
            }`}
          >
            {thread.title || "Untitled thread"}
          </span>
          <span
            className={`ml-auto shrink-0 text-[11px] text-[var(--ink-muted)] tabular-nums transition-opacity ${
              confirmDelete || actionsFocused ? "opacity-0" : "group-hover:opacity-0"
            }`}
          >
            {formatRelativeAge(ageTimestamp, nowMs)}
          </span>
        </button>
      )}

      {confirmDelete ? (
        <RowDeleteConfirm
          className="right-1.5"
          cancelButtonRef={cancelDeleteButtonRef}
          onConfirm={() => {
            onConfirmDeleteChange(false);
            onDelete(thread.id);
          }}
          onCancel={() => {
            restoreDeleteFocusRef.current = true;
            onConfirmDeleteChange(false);
          }}
        />
      ) : isRenaming ? null : (
        <div
          data-thread-row-actions="true"
          onFocus={() => setActionsFocused(true)}
          onBlur={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
              setActionsFocused(false);
            }
          }}
          className="pointer-events-none absolute right-1.5 z-10 flex h-5 items-center gap-0.5 opacity-0 transition-opacity focus-within:pointer-events-auto focus-within:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100"
        >
          <button
            type="button"
            onClick={(event) => {
              event.stopPropagation();
              onToggleSettle(summary);
            }}
            aria-label="Move thread to active"
            className="inline-flex size-5 cursor-pointer items-center justify-center rounded text-[var(--ink-muted)] hover:bg-[var(--surface-active)] hover:text-[var(--ink-primary)]"
          >
            <ArchiveRestore className="h-3 w-3" />
          </button>
          <button
            ref={deleteTriggerButtonRef}
            type="button"
            onClick={(event) => {
              event.stopPropagation();
              setActionsFocused(false);
              onConfirmDeleteChange(true);
            }}
            aria-label="Delete thread"
            className="inline-flex size-5 cursor-pointer items-center justify-center rounded text-[var(--ink-muted)] hover:bg-[var(--surface-active)] hover:text-[var(--status-failed)]"
          >
            <Trash2 className="h-3 w-3" />
          </button>
        </div>
      )}
    </div>
  );
}

export function NavRail({
  searchInputRef,
  onStartDraft,
  isOverlay = false,
  onCloseOverlay,
}: NavRailProps) {
  const shell = useCockpitStore((state) => state.shell);
  const providers = useCockpitStore((state) => state.providers);
  const globalNeedsYouCount = useCockpitStore((state) => state.globalNeedsYouCount);
  const activeThreadId = useCockpitStore((state) => state.activeThreadId);
  const activeProjectionThread = useCockpitStore(
    (state) => state.activeThread.projection?.thread ?? null,
  );
  const selectedProjectFilterId = useCockpitStore((state) => state.selectedProjectFilterId);
  const subagentTelemetryByKey = useCockpitStore((state) => state.subagentTelemetryByKey);
  const lastVisitedAtByThreadId = useCockpitStore((state) => state.lastVisitedAtByThreadId);
  const settledShelfExpanded = useCockpitStore(
    (state) => state.uiPrefs.settledShelfExpanded === true,
  );
  const setSettledShelfExpanded = useCockpitStore((state) => state.setSettledShelfExpanded);
  const toggleSidebarCollapsed = useCockpitStore((state) => state.toggleSidebarCollapsed);
  const setCommandPaletteOpen = useCockpitStore((state) => state.setCommandPaletteOpen);
  const setSelectedProjectFilterId = useCockpitStore((state) => state.setSelectedProjectFilterId);
  const openAddProjectModal = useCockpitStore((state) => state.openAddProjectModal);
  const openSettingsModal = useCockpitStore((state) => state.openSettingsModal);
  const selectThread = useCockpitStore((state) => state.selectThread);
  const requestFocusNeedsYou = useCockpitStore((state) => state.requestFocusNeedsYou);
  const dispatchCommand = useCockpitStore((state) => state.dispatchCommand);
  const loadOlderSettledThreads = useCockpitStore((state) => state.loadOlderSettledThreads);
  const searchThreads = useCockpitStore((state) => state.searchThreads);

  const [query, setQuery] = useState("");
  const [scopeOpen, setScopeOpen] = useState(false);
  const [remoteSearch, setRemoteSearch] = useState<RemoteNavSearchState | null>(null);
  const [renamingThreadId, setRenamingThreadId] = useState<string | null>(null);
  const [confirmDeleteThreadId, setConfirmDeleteThreadId] = useState<string | null>(null);

  const scopeContainerRef = useRef<HTMLDivElement | null>(null);
  const scopeTriggerRef = useRef<HTMLButtonElement | null>(null);
  const searchSeqRef = useRef(0);
  const nowMs = useNowMinute();

  const closeScopePopover = useCallback((restoreFocus = false) => {
    setScopeOpen(false);
    if (restoreFocus) {
      scopeTriggerRef.current?.focus();
    }
  }, []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- closes project scope popover on outside click or capture-phase Escape
  useEffect(() => {
    if (!scopeOpen) return;
    const handlePointerDown = (event: MouseEvent) => {
      if (scopeContainerRef.current && !scopeContainerRef.current.contains(event.target as Node)) {
        closeScopePopover(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        closeScopePopover(true);
      }
    };
    globalThis.document?.addEventListener("mousedown", handlePointerDown);
    globalThis.window?.addEventListener("keydown", handleKeyDown, true);
    return () => {
      globalThis.document?.removeEventListener("mousedown", handlePointerDown);
      globalThis.window?.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [closeScopePopover, scopeOpen]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- closes overlay navigation drawer on Escape in half-tile mode
  useEffect(() => {
    if (!isOverlay || !onCloseOverlay) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onCloseOverlay();
      }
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

  const flatThreads = useMemo(
    () =>
      selectFlatNavThreads(shell, {
        projectFilterId: effectiveSelectedProjectId,
        query,
      }),
    [effectiveSelectedProjectId, query, shell],
  );

  const telemetryByRootThreadId = useMemo(() => {
    const dedupedByRoot = new Map<
      string,
      Map<
        string,
        {
          readonly updatedAtMs: number;
          readonly needsApproval: boolean;
        }
      >
    >();

    const recordForRoot = (
      rootId: string,
      canonicalKey: string,
      updatedAtMs: number,
      needsApproval: boolean,
    ) => {
      let bucket = dedupedByRoot.get(rootId);
      if (bucket === undefined) {
        bucket = new Map();
        dedupedByRoot.set(rootId, bucket);
      }
      const existing = bucket.get(canonicalKey);
      if (existing === undefined || updatedAtMs >= existing.updatedAtMs) {
        bucket.set(canonicalKey, { updatedAtMs, needsApproval });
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
      recordForRoot(entry.owningThreadId, canonicalKey, entry.updatedAtMs, needsApproval);
      if (entry.parentThreadId && entry.parentThreadId !== entry.owningThreadId) {
        recordForRoot(entry.parentThreadId, canonicalKey, entry.updatedAtMs, needsApproval);
      }
    }

    const result = new Map<string, TelemetryChildSummary>();
    for (const [rootId, bucket] of dedupedByRoot) {
      let needsApproval = false;
      for (const child of bucket.values()) {
        if (child.needsApproval) needsApproval = true;
      }
      result.set(rootId, { activeCount: bucket.size, needsApproval });
    }
    return result;
  }, [subagentTelemetryByKey]);

  const providerSummary = useMemo(() => {
    const canonicalRows = CANONICAL_PROVIDER_LIST.map((meta) => ({
      meta,
      provider: findProviderForCanonicalKey(providers, meta.key as CanonicalProviderKey),
    }));
    const matchedIds = new Set(
      canonicalRows
        .map((row) => row.provider?.instanceId)
        .filter((id): id is string => typeof id === "string"),
    );
    const extraProviders = providers.filter((provider) => !matchedIds.has(provider.instanceId));
    const allProviders = [...canonicalRows.map((row) => row.provider), ...extraProviders];
    const total = canonicalRows.length + extraProviders.length;
    const ready = allProviders.filter(
      (provider) => provider !== null && provider.enabled && provider.status === "ready",
    ).length;
    const hasWarningOrError = allProviders.some(
      (provider) =>
        provider !== null &&
        provider.enabled &&
        (provider.status === "warning" || provider.status === "error"),
    );
    return { ready, total, hasWarningOrError };
  }, [providers]);

  const handleSelectThread = (threadId: string) => {
    selectThread(threadId);
    if (isOverlay) onCloseOverlay?.();
  };

  const handleStartDraftFromNav = (projectId?: string | null) => {
    onStartDraft(projectId);
    if (isOverlay) onCloseOverlay?.();
  };

  const handleOpenAddProject = () => {
    openAddProjectModal();
    if (isOverlay) onCloseOverlay?.();
  };

  const handleJumpNeedsYou = () => {
    const nextId = selectNextNeedsYouThreadId(shell, activeThreadId);
    if (useCockpitStore.getState().compareOpen) {
      useCockpitStore.getState().setCompareOpen(false);
    }
    if (nextId !== null && nextId !== activeThreadId) {
      selectThread(nextId);
    }
    requestFocusNeedsYou();
    if (isOverlay) onCloseOverlay?.();
  };

  const handleTogglePin = (summary: FlatNavThreadSummary) => {
    const isPinned = summary.thread.pinnedAt != null;
    void dispatchCommand(
      isPinned
        ? { type: "thread.unpin", commandId: newClientId("cmd"), threadId: summary.thread.id }
        : { type: "thread.pin", commandId: newClientId("cmd"), threadId: summary.thread.id },
    ).catch(() => undefined);
  };

  const handleToggleSettle = (summary: FlatNavThreadSummary) => {
    void dispatchCommand(
      summary.settled
        ? {
            type: "thread.unsettle",
            commandId: newClientId("cmd"),
            threadId: summary.thread.id,
            reason: "user",
          }
        : {
            type: "thread.settle",
            commandId: newClientId("cmd"),
            threadId: summary.thread.id,
          },
    ).catch(() => undefined);
  };

  const handleDeleteThread = (threadId: string) => {
    void dispatchCommand({
      type: "thread.delete",
      commandId: newClientId("cmd"),
      threadId,
    })
      .then(() => {
        if (activeThreadId === threadId) {
          selectThread(null);
        }
      })
      .catch(() => undefined);
  };

  const handleRenameEnd = (threadId: string, nextTitle?: string) => {
    setRenamingThreadId(null);
    if (!nextTitle) return;
    void dispatchCommand({
      type: "thread.metadata.update",
      commandId: newClientId("cmd"),
      threadId,
      title: nextTitle,
    }).catch(() => undefined);
  };

  const handleNavContextMenu = (event: ReactMouseEvent<HTMLElement>) => {
    if (event.shiftKey || isNativeEditableContextTarget(event.target)) return;
    const rowEl =
      event.target instanceof Element
        ? event.target.closest<HTMLElement>(
            "[data-thread-card],[data-settled-thread-row],[data-remote-active-row],[data-remote-settled-row]",
          )
        : null;
    if (!rowEl) return;
    event.preventDefault();
    openContextMenu(event.clientX, event.clientY, {
      kind: "nav-row",
      rowEl,
      nowMs,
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
      ...(isOverlay && onCloseOverlay ? { onCloseOverlay } : {}),
    });
  };

  const normalizedQuery = query.trim();
  const normalizedQueryLower = normalizedQuery.toLowerCase();
  const olderSettledBefore = shell.olderSettled?.before;
  const remoteSearchKey = `${effectiveSelectedProjectId ?? ""}\0${normalizedQuery}`;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- debounces server-side search across older settled history when sidebar query has 2+ characters
  useEffect(() => {
    if (normalizedQuery.length < MIN_REMOTE_SEARCH_LENGTH) {
      searchSeqRef.current += 1;
      return;
    }
    const cappedQuery = normalizedQuery.slice(0, MAX_REMOTE_SEARCH_LENGTH);
    const seq = ++searchSeqRef.current;
    const timer = setTimeout(() => {
      setRemoteSearch({ key: remoteSearchKey, status: "loading", data: null });
      void searchThreads({
        query: cappedQuery,
        limit: 25,
        ...(effectiveSelectedProjectId !== null
          ? { projectIds: [effectiveSelectedProjectId] }
          : {}),
        ...(olderSettledBefore ? { olderSettledBefore } : {}),
      })
        .then((data) => {
          if (searchSeqRef.current !== seq) return;
          setRemoteSearch({ key: remoteSearchKey, status: "ready", data });
        })
        .catch(() => {
          if (searchSeqRef.current !== seq) return;
          setRemoteSearch({ key: remoteSearchKey, status: "error", data: null });
        });
    }, NAV_SEARCH_DEBOUNCE_MS);

    return () => clearTimeout(timer);
  }, [
    effectiveSelectedProjectId,
    normalizedQuery,
    olderSettledBefore,
    remoteSearchKey,
    searchThreads,
  ]);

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

  const activeRemoteSearch =
    normalizedQuery.length >= MIN_REMOTE_SEARCH_LENGTH && remoteSearch?.key === remoteSearchKey
      ? remoteSearch
      : null;
  const isRemoteSearching = activeRemoteSearch?.status === "loading";

  const { active: remoteActiveSearchRows, settled: remoteSettledSearchRows } = useMemo<{
    readonly active: ReadonlyArray<RemoteNavSearchRow>;
    readonly settled: ReadonlyArray<RemoteNavSearchRow>;
  }>(() => {
    const data = activeRemoteSearch?.status === "ready" ? activeRemoteSearch.data : null;
    if (data === null) return { active: [], settled: [] };

    const { archivedThreadsById, projectsById, threadsById } = shell;
    const localIds = new Set<string>();
    for (const entry of flatThreads.pinned) localIds.add(entry.thread.id);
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
        title: knownThread.title || "Untitled thread",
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
  }, [activeRemoteSearch, effectiveSelectedProjectId, flatThreads, settledRows, shell]);

  const hasVisibleActiveThreads =
    flatThreads.pinned.length > 0 ||
    flatThreads.active.length > 0 ||
    remoteActiveSearchRows.length > 0;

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

  const renderRemoteSearchRow = (row: RemoteNavSearchRow, section: "active" | "settled") => {
    const isSelected = row.threadId === activeThreadId;
    return (
      <button
        key={row.threadId}
        type="button"
        data-remote-active-row={section === "active" ? row.threadId : undefined}
        data-remote-settled-row={section === "settled" ? row.threadId : undefined}
        data-remote-title={row.title}
        data-remote-project={row.project?.id}
        aria-current={isSelected ? "page" : undefined}
        onClick={() => handleSelectThread(row.threadId)}
        className={`flex w-full cursor-pointer items-start gap-2 rounded-md px-2 py-1.5 text-left transition-colors focus:outline-none ${
          isSelected
            ? "bg-[var(--surface-active)]"
            : "bg-transparent hover:bg-[var(--surface-hover)]"
        }`}
      >
        <ProjectFavicon
          project={row.project}
          title={row.project?.title ?? "Scratch"}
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
            <span className="block truncate text-[11px] text-[var(--ink-muted)]">
              {row.snippet}
            </span>
          ) : null}
        </span>
        {row.timestamp ? (
          <span className="ml-auto shrink-0 text-[11px] text-[var(--ink-muted)] tabular-nums">
            {formatRelativeAge(row.timestamp, nowMs)}
          </span>
        ) : null}
      </button>
    );
  };

  const renderThreadCard = (summary: FlatNavThreadSummary) => (
    <ThreadCard
      key={summary.thread.id}
      summary={summary}
      telemetrySummary={telemetryByRootThreadId.get(summary.thread.id)}
      lastVisitedAt={
        lastVisitedAtByThreadId[summary.thread.id] ?? summary.thread.lastVisitedAt ?? null
      }
      nowMs={nowMs}
      isSelected={summary.thread.id === activeThreadId}
      isRenaming={renamingThreadId === summary.thread.id}
      confirmDelete={confirmDeleteThreadId === summary.thread.id}
      onSelect={handleSelectThread}
      onTogglePin={handleTogglePin}
      onToggleSettle={handleToggleSettle}
      onConfirmDeleteChange={(open) => {
        if (open) setRenamingThreadId(null);
        setConfirmDeleteThreadId(open ? summary.thread.id : null);
      }}
      onDelete={handleDeleteThread}
      onRenameEnd={(nextTitle) => handleRenameEnd(summary.thread.id, nextTitle)}
    />
  );

  const railContent = (
    <aside
      aria-label="Workspace navigation"
      className={`flex h-full min-h-0 flex-col border-r bg-[var(--surface-rail)] ${
        isOverlay
          ? "relative z-10 w-[264px] max-w-[85vw] border-[var(--hairline-strong)] shadow-[var(--shadow-dialog)]"
          : "border-[var(--hairline-subtle)]"
      }`}
    >
      <div className="flex h-10 shrink-0 items-center justify-between gap-1.5 px-2.5">
        <div className="flex min-w-0 items-center gap-2">
          <img src="/favicon.svg" alt="" className="h-4 w-4 shrink-0" />
          <span className="truncate text-[13px] font-semibold tracking-tight text-[var(--ink-primary)]">
            Хоботница
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {globalNeedsYouCount > 0 ? (
            <button
              type="button"
              onClick={handleJumpNeedsYou}
              aria-label={`Needs You (${globalNeedsYouCount})`}
              className="inline-flex cursor-pointer items-center gap-1 rounded-full bg-[var(--status-needs-you-surface)] px-2 py-0.5 text-[11px] font-medium text-[var(--status-needs-you)] tabular-nums hover:brightness-110"
            >
              <AlertTriangle className="h-3 w-3 shrink-0" aria-hidden="true" />
              <span>{globalNeedsYouCount}</span>
            </button>
          ) : null}

          {isOverlay && onCloseOverlay ? (
            <button
              type="button"
              onClick={onCloseOverlay}
              aria-label="Close navigation"
              className="inline-flex size-7 cursor-pointer items-center justify-center rounded-md border border-transparent text-[var(--ink-muted)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          ) : (
            <button
              type="button"
              onClick={toggleSidebarCollapsed}
              aria-label="Collapse sidebar"
              className="inline-flex size-7 cursor-pointer items-center justify-center rounded-md border border-transparent text-[var(--ink-muted)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
            >
              <PanelLeftClose className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      </div>

      <div className="flex shrink-0 items-center gap-1 px-2 pb-1.5">
        <div className="flex h-8 min-w-0 flex-1 items-center gap-1.5 rounded-md bg-[var(--surface-subtle)] px-2 text-xs text-[var(--ink-primary)] transition-colors focus-within:bg-[var(--surface-hover)]">
          <Search className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]" aria-hidden="true" />
          <input
            ref={searchInputRef}
            type="text"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search"
            aria-label="Search threads"
            className="min-w-0 flex-1 bg-transparent text-xs text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:outline-none"
          />
          {query.length > 0 ? (
            <button
              type="button"
              onClick={() => {
                setQuery("");
                searchInputRef.current?.focus();
              }}
              aria-label="Clear search"
              className="inline-flex size-4 shrink-0 cursor-pointer items-center justify-center rounded text-[var(--ink-muted)] hover:bg-[var(--surface-active)] hover:text-[var(--ink-primary)]"
            >
              <X className="h-3 w-3" />
            </button>
          ) : null}
        </div>

        <div ref={scopeContainerRef} className="relative shrink-0">
          <button
            ref={scopeTriggerRef}
            type="button"
            onClick={() => setScopeOpen((prev) => !prev)}
            aria-label="Filter by project"
            aria-haspopup="dialog"
            aria-expanded={scopeOpen}
            className={`inline-flex size-7 cursor-pointer items-center justify-center rounded-md border border-transparent transition-colors ${
              scopedProject !== null
                ? "bg-[var(--surface-active)] text-[var(--ink-primary)] hover:bg-[var(--surface-active)]"
                : "text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
            }`}
          >
            {scopedProject !== null ? (
              <ProjectFavicon project={scopedProject} size="xs" />
            ) : (
              <Folder className="h-3.5 w-3.5" />
            )}
          </button>

          {scopeOpen ? (
            <div
              role="dialog"
              aria-label="Filter by project"
              className="absolute top-full right-0 z-40 mt-1 w-52 max-w-[calc(100vw-24px)] overflow-hidden rounded-lg border border-[var(--hairline-strong)] bg-[var(--surface-popover)] p-1 shadow-[var(--shadow-popover)]"
            >
              <div
                role="listbox"
                aria-label="Projects"
                className="max-h-64 space-y-0.5 overflow-y-auto"
              >
                <button
                  type="button"
                  role="option"
                  aria-selected={effectiveSelectedProjectId === null}
                  onClick={() => {
                    setSelectedProjectFilterId(null);
                    closeScopePopover(true);
                  }}
                  className={`flex w-full cursor-pointer items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors ${
                    effectiveSelectedProjectId === null
                      ? "bg-[var(--surface-active)] font-medium text-[var(--ink-primary)]"
                      : "text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
                  }`}
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <Folder className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]" />
                    <span className="truncate">All projects</span>
                  </span>
                  {effectiveSelectedProjectId === null ? (
                    <Check className="h-3.5 w-3.5 shrink-0 text-[var(--ink-primary)]" />
                  ) : null}
                </button>

                {projects.map((project) => {
                  const isCurrent = effectiveSelectedProjectId === project.id;
                  return (
                    <button
                      key={project.id}
                      type="button"
                      role="option"
                      aria-selected={isCurrent}
                      onClick={() => {
                        setSelectedProjectFilterId(project.id);
                        closeScopePopover(true);
                      }}
                      className={`flex w-full cursor-pointer items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors ${
                        isCurrent
                          ? "bg-[var(--surface-active)] font-medium text-[var(--ink-primary)]"
                          : "text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
                      }`}
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        <ProjectFavicon project={project} size="xs" />
                        <span className="truncate">{project.title}</span>
                      </span>
                      {isCurrent ? (
                        <Check className="h-3.5 w-3.5 shrink-0 text-[var(--ink-primary)]" />
                      ) : null}
                    </button>
                  );
                })}
              </div>

              <div className="mt-1 border-t border-[var(--hairline-subtle)] pt-1">
                <button
                  type="button"
                  onClick={() => {
                    closeScopePopover(false);
                    handleOpenAddProject();
                  }}
                  className="flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs font-medium text-[var(--ink-secondary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
                >
                  <Plus className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]" />
                  <span>Add project</span>
                </button>
              </div>
            </div>
          ) : null}
        </div>

        <button
          type="button"
          onClick={() => handleStartDraftFromNav(effectiveSelectedProjectId)}
          aria-label="New thread"
          className="inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-md border border-transparent text-[var(--ink-muted)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
        >
          <SquarePen className="h-3.5 w-3.5" />
        </button>
      </div>

      <nav
        aria-label="Threads"
        onContextMenu={handleNavContextMenu}
        className="flex min-h-0 flex-1 flex-col overflow-y-auto px-2 py-1"
      >
        {!shell.synchronized &&
        !hasVisibleActiveThreads &&
        settledRows.length === 0 &&
        remoteSettledSearchRows.length === 0 ? (
          <div className="px-3 py-8 text-center text-xs text-[var(--ink-muted)]">
            Loading workspace...
          </div>
        ) : !hasVisibleActiveThreads ? (
          normalizedQuery.length > 0 ? (
            settledRows.length === 0 &&
            remoteSettledSearchRows.length === 0 &&
            !isRemoteSearching ? (
              <div className="px-3 py-8 text-center text-xs text-[var(--ink-muted)]">
                {normalizedQuery.length < MIN_REMOTE_SEARCH_LENGTH &&
                flatThreads.unloadedSettledCount > 0
                  ? "No matching threads. Type 2+ characters to search older history."
                  : "No matching threads."}
              </div>
            ) : null
          ) : scopedProject !== null ? (
            <div className="flex flex-col items-center gap-2 px-3 py-8 text-center">
              <p className="text-xs text-[var(--ink-muted)]">
                No active threads in {scopedProject.title}
              </p>
              <button
                type="button"
                onClick={() => setSelectedProjectFilterId(null)}
                className="cursor-pointer rounded-md px-2 py-1 text-xs font-medium text-[var(--ink-secondary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
              >
                Show all projects
              </button>
            </div>
          ) : (
            <div className="px-3 py-8 text-center text-xs text-[var(--ink-muted)]">
              No active threads.
            </div>
          )
        ) : (
          <div>
            {flatThreads.pinned.length > 0 ? (
              <div className="space-y-0.5" data-thread-section="pinned">
                {flatThreads.pinned.map(renderThreadCard)}
              </div>
            ) : null}

            {flatThreads.pinned.length > 0 &&
            (flatThreads.active.length > 0 || remoteActiveSearchRows.length > 0) ? (
              <div role="separator" className="my-1.5 border-t border-[var(--hairline-subtle)]" />
            ) : null}

            {flatThreads.active.length > 0 || remoteActiveSearchRows.length > 0 ? (
              <div className="space-y-0.5" data-thread-section="active">
                {flatThreads.active.map(renderThreadCard)}
                {remoteActiveSearchRows.map((row) => renderRemoteSearchRow(row, "active"))}
              </div>
            ) : null}
          </div>
        )}

        <div className="mt-auto pt-2" data-settled-shelf="true">
          <button
            type="button"
            aria-expanded={isSettledShelfOpen}
            onClick={() => setSettledShelfExpanded(!settledShelfExpanded)}
            className="flex h-8 w-full cursor-pointer items-center justify-between rounded-md px-2 text-xs font-medium text-[var(--ink-muted)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
          >
            <span>Settled</span>
            <span className="inline-flex items-center gap-1">
              <span className="tabular-nums">{displayedSettledCount}</span>
              <ChevronRight
                className={`h-3.5 w-3.5 transition-transform ${
                  isSettledShelfOpen ? "rotate-90" : ""
                }`}
                aria-hidden="true"
              />
            </span>
          </button>

          {visibleSettledRows.length > 0 ||
          (isSettledShelfOpen && remoteSettledSearchRows.length > 0) ? (
            <div className="mt-0.5 space-y-0.5" data-thread-section="settled">
              {visibleSettledRows.map((summary) => (
                <SettledThreadRow
                  key={summary.thread.id}
                  summary={summary}
                  nowMs={nowMs}
                  isSelected={summary.thread.id === activeThreadId}
                  isRenaming={renamingThreadId === summary.thread.id}
                  confirmDelete={confirmDeleteThreadId === summary.thread.id}
                  onSelect={handleSelectThread}
                  onToggleSettle={handleToggleSettle}
                  onConfirmDeleteChange={(open) => {
                    if (open) setRenamingThreadId(null);
                    setConfirmDeleteThreadId(open ? summary.thread.id : null);
                  }}
                  onDelete={handleDeleteThread}
                  onRenameEnd={(nextTitle) => handleRenameEnd(summary.thread.id, nextTitle)}
                />
              ))}
              {isSettledShelfOpen
                ? remoteSettledSearchRows.map((row) => renderRemoteSearchRow(row, "settled"))
                : null}
            </div>
          ) : isSettledShelfOpen && !isRemoteSearching ? (
            <p className="px-2 py-2 text-xs text-[var(--ink-muted)]">No settled threads.</p>
          ) : null}

          {isSettledShelfOpen && isRemoteSearching ? (
            <p className="px-2 py-1.5 text-[11px] text-[var(--ink-muted)]">
              Searching older threads...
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
              className="mt-1 flex h-7 w-full cursor-pointer items-center justify-center rounded-md text-xs text-[var(--ink-muted)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)] disabled:cursor-default disabled:opacity-50"
            >
              {shell.olderSettledLoading ? "Loading..." : "Show 25 more"}
            </button>
          ) : null}
        </div>
      </nav>

      <div className="flex h-9 shrink-0 items-center justify-between border-t border-[var(--hairline-subtle)] px-2">
        <button
          type="button"
          onClick={() => {
            openSettingsModal("general");
            if (isOverlay) onCloseOverlay?.();
          }}
          aria-label="Open settings"
          className="inline-flex size-7 cursor-pointer items-center justify-center rounded-md border border-transparent text-[var(--ink-muted)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
        >
          <Settings className="h-3.5 w-3.5" />
        </button>

        <button
          type="button"
          onClick={() => {
            openSettingsModal("providers");
            if (isOverlay) onCloseOverlay?.();
          }}
          aria-label={`Providers (${providerSummary.ready}/${providerSummary.total} ready)`}
          className="relative inline-flex size-7 cursor-pointer items-center justify-center rounded-md border border-transparent text-[var(--ink-muted)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
        >
          <Cpu className="h-3.5 w-3.5" />
          {providerSummary.hasWarningOrError ? (
            <span
              data-provider-health-dot="warning"
              aria-hidden="true"
              className="absolute top-1 right-1 h-1.5 w-1.5 rounded-full bg-[var(--status-needs-you)]"
            />
          ) : providerSummary.ready > 0 ? (
            <span
              data-provider-health-dot="ready"
              aria-hidden="true"
              className="absolute top-1 right-1 h-1.5 w-1.5 rounded-full bg-[var(--status-success)]"
            />
          ) : null}
        </button>

        <button
          type="button"
          onClick={() => {
            openSettingsModal("keybindings");
            if (isOverlay) onCloseOverlay?.();
          }}
          aria-label="Keyboard shortcuts"
          className="inline-flex size-7 cursor-pointer items-center justify-center rounded-md border border-transparent text-[var(--ink-muted)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
        >
          <Keyboard className="h-3.5 w-3.5" />
        </button>

        <button
          type="button"
          onClick={() => {
            setCommandPaletteOpen(true);
            if (isOverlay) onCloseOverlay?.();
          }}
          aria-label="Open command palette"
          className="inline-flex size-7 cursor-pointer items-center justify-center rounded-md border border-transparent text-[var(--ink-muted)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
        >
          <Command className="h-3.5 w-3.5" />
        </button>
      </div>
    </aside>
  );

  if (isOverlay) {
    return (
      <div
        data-nav-overlay="true"
        className="fixed inset-0 z-40 flex bg-black/72"
        onMouseDown={(event) => {
          if (event.target === event.currentTarget) {
            onCloseOverlay?.();
          }
        }}
      >
        {railContent}
      </div>
    );
  }

  return railContent;
}
