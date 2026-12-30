import { rootSession } from "../state/chatWorkspace.ts";
import type {
  WireComposerContextRecord,
  WireOrchestrationV2AssistantMessageTurnItem,
  WireOrchestrationV2DynamicToolTurnItem,
  WireOrchestrationV2ModelSwitch,
  WireOrchestrationV2PlanStep,
  WireOrchestrationV2ProjectedTurnItem,
  WireOrchestrationV2Run,
  WireOrchestrationV2ThreadShell,
  WireOrchestrationV2TurnItem,
  WireOrchestrationV2UserMessageTurnItem,
} from "@hobotnica/contracts/cockpitWireTypes";
import {
  AlertCircle,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  FileDiff,
  Globe,
  History,
  Layers,
  Search,
  Terminal,
} from "lucide-react";
import {
  Suspense,
  memo,
  startTransition,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import { shallow } from "zustand/shallow";
import { useShallow } from "zustand/react/shallow";
import { useCopyFeedback } from "./useTimedFeedback.ts";
import { useLanguage, useT, type Translator } from "../i18n/index.ts";

import {
  extractHtmlRenderMeta,
  extractSentMessage,
  formatRelativeAge,
  type ForwardedShortcutEvent,
  type LightboxImage,
} from "../state/cockpitHelpers.ts";
import { useCockpitStore, type AttentionScrollRestore } from "../state/cockpitStore.ts";
import { commandOutputKey } from "../state/store/commandOutput.ts";
import { formatDurationMs, formatElapsedDuration, useSharedClock } from "../state/elapsedTimer.ts";
import {
  buildDelegationWaveLookups,
  isCapabilitiesLookupToolItem,
  matchDelegationToolToWave,
} from "../state/fleetDelegationFolding.ts";
import {
  groupFleetAgentsByWave,
  selectThreadFleet,
  type FleetWaveGroup,
} from "../state/fleetReducer.ts";
import { localizeModelName, localizeOptionLabel } from "../state/modelDisplay.ts";
import { formatModelEffortLabel, resolveProviderVisualMeta } from "../state/providerOptions.ts";
import { selectStickyTodoPlan } from "../state/threadSync.ts";
import { findAnchorElement, toScrollAnchor } from "../state/passageAnchor.ts";
import { useObservedMeasurement } from "../state/useElementSize.ts";
import {
  useFollowBottom,
  type PersistedScrollPosition,
  type ScrollAnchor,
} from "../state/useFollowBottom.ts";
import "../styles/cyber-hud.css";
import "../styles/hud-workspace.css";
import "../styles/timeline.css";
import { ReadingControls, ReadingMarker } from "./ReadingControls.tsx";
import { LIVE_ROW_LIMIT } from "../state/threadReading.ts";
import { useThreadChanges, useReadingBoundary } from "./threadChanges.ts";
import { CommandRow } from "./CommandRow.tsx";
import { HudTag } from "./commandRowShared.tsx";
import { MarkdownContent, scheduleWordsMarkdownPrefetch } from "./MarkdownContent.tsx";
import { MessageAttachments } from "./MessageAttachments.tsx";
import { PanelErrorBoundary, retryableLazy } from "./PanelErrorBoundary.tsx";
import {
  QuoteInReplyButton,
  QuoteInReplyContext,
  QuoteIntoContext,
  readSelectionWithin,
  useQuoteInReply,
  useQuoteIntoDraft,
  type QuoteInReplyContextValue,
  type QuoteIntoContextValue,
} from "./QuoteIntoDraft.tsx";
import { pickReplyExcerpt, type QuoteTarget } from "./quoteExcerpt.ts";
import { groupToolRuns, useToolExpansion } from "./toolRowGrouping.ts";
import { MessageSenderLink, RelatedThreadRow } from "./TimelineSourceThread.tsx";

const DelegationWaveCard = retryableLazy(() =>
  import("./DelegationWaveCard.tsx").then((mod) => ({ default: mod.DelegationWaveCard })),
);

const TimelineFindBar = retryableLazy(() =>
  import("./TimelineFindBar.tsx").then((mod) => ({ default: mod.TimelineFindBar })),
);

const RESTORE_PAGE_LIMIT = 4;
const ROW_BATCH_SIZE = 32;
const BASE_STREAM_SIDE_PADDING_PX = 16;
const USER_MESSAGE_COLLAPSE_CHAR_THRESHOLD = 600;
const USER_MESSAGE_COLLAPSE_LINE_THRESHOLD = 9;
const USER_MESSAGE_COLLAPSE_MAX_PX = 176;
const USER_MESSAGE_LINE_HEIGHT_PX = 22;

export interface TimelineProps {
  readonly threadId: string;
  readonly fleetVisible?: boolean;
  readonly rightColumnVisible?: boolean;
  readonly onOpenImage: (images: ReadonlyArray<LightboxImage>, index: number) => void;
  readonly onForwardedShortcut?: ((shortcut: ForwardedShortcutEvent) => void) | undefined;
  /** Drafts of other open threads that assistant prose may be quoted into; the parent scopes them. */
  readonly quoteTargets?: ReadonlyArray<QuoteTarget> | undefined;
  /** Focuses the composer a quote went into. Without it, this timeline offers no quoting. */
  readonly onQuoteTarget?: ((threadId: string) => void) | undefined;
  readonly findOpen?: boolean | undefined;
  readonly findFocusNonce?: number | undefined;
  readonly onCloseFind?: (() => void) | undefined;
  readonly onOpenAllThreadsSearch?: (() => void) | undefined;
}

function formatWallTime(iso: string | null | undefined): string | undefined {
  if (!iso) return undefined;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return undefined;
  try {
    return new Date(ms).toLocaleString();
  } catch {
    return iso;
  }
}

function formatWorkedDuration(
  item: WireOrchestrationV2AssistantMessageTurnItem,
  run: WireOrchestrationV2Run | null,
  t: Translator,
): string | null {
  if (item.streaming) return null;
  const startIso = run?.startedAt ?? item.startedAt;
  const endIso = item.completedAt ?? run?.completedAt ?? item.updatedAt;
  if (!startIso || !endIso) return null;
  const startMs = Date.parse(startIso);
  const endMs = Date.parse(endIso);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs - startMs < 1_000) {
    return null;
  }
  return t("Worked {duration}", {
    duration: formatElapsedDuration(startMs, endMs, undefined, "detailed", t),
  });
}

function truncatePlanSnippet(text: string, maxChars = 28): string {
  const cleaned = text.trim().replace(/\s+/gu, " ");
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, maxChars - 1)}…`;
}

function computePlanDeltaLabel(
  previousSteps: ReadonlyArray<WireOrchestrationV2PlanStep> | undefined,
  nextSteps: ReadonlyArray<WireOrchestrationV2PlanStep>,
  t: Translator,
): string {
  if (previousSteps === undefined) {
    return t(
      nextSteps.length === 1 ? "Plan created · {count} step" : "Plan created · {count} steps",
      { count: nextSteps.length },
    );
  }

  const prevStatusById = new Map<string, WireOrchestrationV2PlanStep["status"]>();
  for (const step of previousSteps) {
    prevStatusById.set(step.id, step.status);
  }

  const newlyCompleted: WireOrchestrationV2PlanStep[] = [];
  const newlyRunning: WireOrchestrationV2PlanStep[] = [];
  const newlyFailed: WireOrchestrationV2PlanStep[] = [];

  for (const step of nextSteps) {
    const prev = prevStatusById.get(step.id);
    if (prev === step.status) continue;
    if (step.status === "completed") newlyCompleted.push(step);
    else if (step.status === "running") newlyRunning.push(step);
    else if (step.status === "failed") newlyFailed.push(step);
  }

  if (newlyFailed.length > 0) {
    return t("Plan · ✕ {text}", { text: truncatePlanSnippet(newlyFailed[0]!.text) });
  }
  if (newlyCompleted.length > 0 && newlyRunning.length > 0) {
    return t("Plan · ✓ {done} → ◉ {next}", {
      done: truncatePlanSnippet(newlyCompleted[0]!.text),
      next: truncatePlanSnippet(newlyRunning[0]!.text),
    });
  }
  if (newlyCompleted.length > 0) {
    const allDone =
      nextSteps.length > 0 &&
      nextSteps.every((step) => step.status === "completed" || step.status === "skipped");
    if (allDone) {
      return t("Plan completed · {done}/{total}", {
        done: nextSteps.length,
        total: nextSteps.length,
      });
    }
    return t("Plan · ✓ {text}", { text: truncatePlanSnippet(newlyCompleted[0]!.text) });
  }
  if (newlyRunning.length > 0) {
    return t("Plan · ◉ {text}", { text: truncatePlanSnippet(newlyRunning[0]!.text) });
  }
  return t(
    nextSteps.length === 1 ? "Plan updated · {count} step" : "Plan updated · {count} steps",
    { count: nextSteps.length },
  );
}

function formatContextPillLabel(record: WireComposerContextRecord): string {
  if (record.kind === "mention" && "path" in record && typeof record.path === "string") {
    return `@${record.path}`;
  }
  if (record.kind === "skill" && "name" in record && typeof record.name === "string") {
    return `/${record.name}`;
  }
  return record.label;
}

function extractContextThreadRef(
  record: WireComposerContextRecord,
): { readonly threadId: string; readonly title: string } | null {
  if (record.kind === "thread" && "threadId" in record && typeof record.threadId === "string") {
    const title = "title" in record && typeof record.title === "string" ? record.title : "";
    return { threadId: record.threadId, title };
  }
  return null;
}

const RelativeAgeBadge = memo(function RelativeAgeBadge({ iso }: { readonly iso: string }) {
  const nowMs = useSharedClock(true, 60_000);
  const relativeAge = formatRelativeAge(iso, nowMs);
  if (!relativeAge) return null;
  const wallTime = formatWallTime(iso);
  return (
    <span className="group/time relative inline-flex items-center">
      <time
        dateTime={iso}
        aria-label={wallTime ?? relativeAge}
        className="tabular-nums font-mono text-2xs text-[var(--ink-muted)]"
      >
        {relativeAge}
      </time>
      {wallTime ? (
        <span
          role="tooltip"
          className="pointer-events-none absolute right-0 bottom-full z-[var(--z-popover)] mb-1 hidden whitespace-nowrap rounded-[var(--radius-chip)] border border-[var(--hairline-strong)] bg-[var(--surface-popover)] px-1.5 py-0.5 font-mono text-2xs text-[var(--ink-primary)] shadow-[var(--shadow-popover)] group-hover/time:block"
        >
          {wallTime}
        </span>
      ) : null}
    </span>
  );
});

/** Ten-cell added/removed ratio; mirrors CommandRow's per-file bar for a whole tool group. */
function GroupDiffRatio({
  additions,
  deletions,
}: {
  readonly additions: number;
  readonly deletions: number;
}) {
  const total = additions + deletions;
  if (total <= 0) return null;
  const added =
    deletions <= 0
      ? 10
      : additions <= 0
        ? 0
        : Math.min(9, Math.max(1, Math.round((additions / total) * 10)));
  return (
    <svg
      aria-hidden="true"
      data-diff-ratio={`${added}/10`}
      width={39}
      height={6}
      viewBox="0 0 39 6"
      shapeRendering="crispEdges"
      className="hud-diff-ratio"
    >
      {Array.from({ length: 10 }, (_, index) => (
        <rect
          key={index}
          x={index * 4}
          y={0}
          width={3}
          height={6}
          fill={index < added ? "var(--status-success)" : "var(--status-failed)"}
          fillOpacity={0.85}
        />
      ))}
    </svg>
  );
}

function ModelSwitchTag({ from, to }: WireOrchestrationV2ModelSwitch) {
  const t = useT("timeline");
  const composerT = useT("composer");
  const language = useLanguage();
  const providers = useCockpitStore((state) => state.providers);
  const describe = (selection: typeof from) => {
    const provider = providers.find((entry) => entry.instanceId === selection.instanceId);
    const model = provider?.models.find((entry) => entry.slug === selection.model);
    const name = localizeModelName(model?.name ?? selection.model, language, model?.isCustom);
    const effort = formatModelEffortLabel(provider, selection.model, selection.options);
    return { name, effort: localizeOptionLabel(effort ?? "Default", composerT) };
  };
  const before = describe(from);
  const after = describe(to);
  const changed = from.model !== to.model || from.instanceId !== to.instanceId;
  const effortChanged = before.effort !== after.effort;
  const label = t("Switched from {from} to {to}", {
    from: `${before.name} (${before.effort})`,
    to: `${after.name} (${after.effort})`,
  });
  return (
    <HudTag tone="brand">
      <span role="img" title={label} aria-label={label}>
        {changed ? `${before.name} → ${after.name}` : `→ ${after.name}`}
        {effortChanged ? ` (${before.effort} → ${after.effort})` : null}
      </span>
    </HudTag>
  );
}

const UserMessageRow = memo(function UserMessageRow({
  reveal,
  item,
  onOpenImage,
}: {
  readonly reveal: boolean;
  readonly item: WireOrchestrationV2UserMessageTurnItem;
  readonly onOpenImage: (images: ReadonlyArray<LightboxImage>, index: number) => void;
}) {
  const t = useT("timeline");
  const selectThread = useCockpitStore((state) => state.selectThread);

  const isSteer = item.inputIntent === "steer" || item.inputIntent === "promoted_queued_to_steer";
  const hasProvenanceChips =
    isSteer ||
    Boolean(item.freshContext) ||
    Boolean(item.scheduledTaskId) ||
    item.linkedSender !== undefined ||
    item.senderThreadId !== undefined ||
    Boolean(item.workflowScript) ||
    item.modelSwitch !== undefined;

  const lineCount = useMemo(() => item.text.split("\n").length, [item.text]);
  const heuristicLongPrompt =
    item.text.length > USER_MESSAGE_COLLAPSE_CHAR_THRESHOLD ||
    lineCount > USER_MESSAGE_COLLAPSE_LINE_THRESHOLD;

  const textRef = useRef<HTMLDivElement | null>(null);
  const [expanded, setExpanded] = useState(false);
  const { copied, copy } = useCopyFeedback();
  const defaultHiddenLines = Math.max(1, lineCount - 8);
  const initialOverflow = useMemo(
    () => ({ isOverflowing: heuristicLongPrompt, hiddenLines: defaultHiddenLines }),
    [defaultHiddenLines, heuristicLongPrompt],
  );
  const measureOverflow = useCallback(() => {
    const el = textRef.current;
    if (!el || item.text.length === 0) return undefined;
    if (el.scrollHeight > 0) {
      const overflows = el.scrollHeight > USER_MESSAGE_COLLAPSE_MAX_PX;
      if (!overflows) return { isOverflowing: false, hiddenLines: defaultHiddenLines };
      const extraPx = el.scrollHeight - USER_MESSAGE_COLLAPSE_MAX_PX;
      return {
        isOverflowing: true,
        hiddenLines: Math.max(1, Math.round(extraPx / USER_MESSAGE_LINE_HEIGHT_PX)),
      };
    }
    return { isOverflowing: heuristicLongPrompt, hiddenLines: defaultHiddenLines };
  }, [defaultHiddenLines, heuristicLongPrompt, item.text.length]);
  const overflowTargets = useCallback(() => [textRef.current], []);
  const sameOverflow = useCallback(
    (
      left: { readonly isOverflowing: boolean; readonly hiddenLines: number },
      right: { readonly isOverflowing: boolean; readonly hiddenLines: number },
    ) => left.isOverflowing === right.isOverflowing && left.hiddenLines === right.hiddenLines,
    [],
  );
  const { isOverflowing, hiddenLines } = useObservedMeasurement({
    enabled: item.text.length > 0,
    resetKey: `${item.text.length}:${lineCount}`,
    initialValue: initialOverflow,
    targets: overflowTargets,
    measure: measureOverflow,
    equals: sameOverflow,
  });

  const contextRecords = item.context?.records ?? [];

  return (
    <div data-message-role="user" data-message-item-id={item.id} className="group flex flex-col">
      <div className="hud-operator-frame hud-chamfer-sm relative rounded-[var(--radius-card)] border border-[var(--hairline-subtle)] border-l-2 border-l-[var(--syn-cyan)] bg-[var(--surface-panel)] py-2.5 pr-3.5 pl-8 text-sm leading-[22px] text-[var(--ink-primary)] shadow-[var(--edge-light)]">
        <span
          aria-hidden="true"
          className="hud-operator-caret pointer-events-none absolute top-2.5 left-3 select-none font-mono text-sm leading-[22px]"
        >
          ›
        </span>

        {item.text ? (
          <div>
            <div
              className={
                isOverflowing && !expanded && !reveal
                  ? "user-message-clipped relative max-h-44 overflow-hidden"
                  : undefined
              }
            >
              <div
                ref={textRef}
                className="whitespace-pre-wrap break-words text-sm leading-[22px] text-[var(--ink-primary)]"
              >
                {item.text}
              </div>
            </div>
            {isOverflowing && !reveal ? (
              <button
                type="button"
                aria-expanded={expanded}
                onClick={() => setExpanded((prev) => !prev)}
                className="mt-1.5 inline-flex cursor-pointer items-center text-xs font-medium text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
              >
                {expanded
                  ? t("Show less")
                  : t(
                      hiddenLines === 1
                        ? "Show full message (+{count} line)"
                        : "Show full message (+{count} lines)",
                      { count: hiddenLines },
                    )}
              </button>
            ) : null}
          </div>
        ) : null}

        {contextRecords.length > 0 ? (
          <div className={item.text ? "mt-2 flex flex-wrap gap-1.5" : "flex flex-wrap gap-1.5"}>
            {contextRecords.map((record) => {
              const threadRef = extractContextThreadRef(record);
              return threadRef !== null ? (
                <button
                  key={record.contextId}
                  type="button"
                  onClick={() => selectThread(threadRef.threadId)}
                  className="inline-flex cursor-pointer items-center rounded-[var(--radius-chip)] border border-[var(--hairline-subtle)] bg-[var(--surface-subtle)] px-1.5 py-0.5 font-mono text-2xs text-[var(--accent-brand)] hover:border-[var(--hairline-strong)]"
                >
                  {threadRef.title || record.label}
                </button>
              ) : (
                <span
                  key={record.contextId}
                  className="inline-flex items-center rounded-[var(--radius-chip)] border border-[var(--hairline-subtle)] bg-[var(--surface-subtle)] px-1.5 py-0.5 font-mono text-2xs text-[var(--ink-secondary)]"
                >
                  {formatContextPillLabel(record)}
                </span>
              );
            })}
          </div>
        ) : null}

        {item.attachments.length > 0 ? (
          <MessageAttachments
            attachments={item.attachments}
            onOpenImage={onOpenImage}
            className={
              item.text || contextRecords.length > 0
                ? "mt-2 flex flex-wrap gap-2"
                : "flex flex-wrap gap-2"
            }
          />
        ) : null}
      </div>

      <div className="mt-1 flex items-center justify-between gap-2 px-1 text-2xs text-[var(--ink-muted)]">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          {isSteer ? (
            <HudTag tone="cyan">
              {item.providerTurnId === null ? t("interrupt & restart") : t("steer")}
            </HudTag>
          ) : null}
          {item.freshContext ? <HudTag tone="muted">{t("fresh context")}</HudTag> : null}
          {item.scheduledTaskId ? <HudTag tone="muted">{t("scheduled")}</HudTag> : null}
          <MessageSenderLink message={item} />
          {item.workflowScript ? <HudTag tone="muted">{t("workflow")}</HudTag> : null}
          {item.modelSwitch ? <ModelSwitchTag {...item.modelSwitch} /> : null}
        </div>

        <div
          className={`flex shrink-0 items-center gap-1.5 transition-opacity ${
            copied || hasProvenanceChips
              ? "opacity-100"
              : "opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 [@media(hover:none)]:opacity-100"
          }`}
        >
          {item.text ? (
            <button
              type="button"
              onClick={() => copy(item.text)}
              aria-label={t("Copy user message")}
              className="inline-flex cursor-pointer items-center gap-1 rounded-[var(--radius-control)] px-1.5 py-0.5 text-2xs text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
            >
              {copied ? (
                <Check className="h-3 w-3 text-[var(--status-success)]" />
              ) : (
                <Copy className="h-3 w-3" />
              )}
              {copied ? t("Copied") : t("Copy")}
            </button>
          ) : null}
          <RelativeAgeBadge iso={item.updatedAt} />
        </div>
      </div>
    </div>
  );
});

const AssistantMessageRow = memo(function AssistantMessageRow({
  item,
  threadId,
  projectRoot,
  providerColorVar,
  providerSwitchLabel,
  isLatestAnswer = false,
  isNarration,
  workedDuration,
  onOpenImage,
}: {
  readonly threadId: string;
  readonly item: WireOrchestrationV2AssistantMessageTurnItem;
  readonly projectRoot?: string | null | undefined;
  readonly providerColorVar: string;
  readonly providerSwitchLabel?: string | null | undefined;
  readonly isLatestAnswer?: boolean | undefined;
  readonly isNarration: boolean;
  readonly workedDuration: string | null;
  readonly onOpenImage: (images: ReadonlyArray<LightboxImage>, index: number) => void;
}) {
  const t = useT("timeline");
  const { copied, copy } = useCopyFeedback();
  const proseRef = useRef<HTMLDivElement | null>(null);
  const quote = useQuoteIntoDraft({
    markdown: item.text,
    proseRef,
    disabled: isNarration || Boolean(item.streaming),
  });
  const reply = useQuoteInReply();

  return (
    <div
      data-message-role="assistant"
      data-message-item-id={item.id}
      data-streaming={item.streaming ? "true" : undefined}
      data-assistant-narration={isNarration ? "true" : undefined}
      data-latest-answer={isLatestAnswer ? "true" : undefined}
      className="group hud-turn-assistant"
      style={{ "--hud-turn-tint": providerColorVar } as CSSProperties}
    >
      {!isNarration && providerSwitchLabel ? (
        <div className="provider-switch-pill" data-provider-switch-badge="true">
          {providerSwitchLabel}
        </div>
      ) : null}
      <div ref={proseRef} className="contents">
        <MarkdownContent
          markdown={item.text}
          threadId={threadId}
          messageId={item.messageId}
          allowLocalMedia
          projectRoot={projectRoot}
          compact={false}
          streaming={Boolean(item.streaming)}
          caretColorVar={providerColorVar}
          className={isNarration ? "[--prose-ink:var(--ink-secondary)]" : undefined}
          onOpenImage={onOpenImage}
        />
      </div>

      {item.attachments && item.attachments.length > 0 ? (
        <MessageAttachments
          attachments={item.attachments}
          onOpenImage={onOpenImage}
          className="mt-2 flex flex-wrap gap-2"
        />
      ) : null}

      {!isNarration ? (
        <div className="mt-1 flex items-center justify-end gap-2 text-2xs text-[var(--ink-muted)]">
          {workedDuration ? (
            <span
              data-worked-duration=""
              className="tabular-nums font-mono text-2xs text-[var(--ink-muted)]"
            >
              {workedDuration}
            </span>
          ) : null}
          <div
            data-assistant-actions=""
            className={`flex items-center gap-2 transition-opacity ${
              copied
                ? "opacity-100"
                : "opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 [@media(hover:none)]:opacity-100"
            }`}
          >
            <button
              type="button"
              onClick={() => copy(item.text)}
              aria-label={t("Copy assistant response")}
              className="inline-flex cursor-pointer items-center gap-1 rounded-[var(--radius-control)] px-1.5 py-0.5 text-2xs text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
            >
              {copied ? (
                <Check className="h-3 w-3 text-[var(--status-success)]" />
              ) : (
                <Copy className="h-3 w-3" />
              )}
              {copied ? t("Copied") : t("Copy")}
            </button>
            {reply.quote !== null && !item.streaming && item.text.trim() !== "" ? (
              <QuoteInReplyButton
                readExcerpt={() =>
                  pickReplyExcerpt(item.text, readSelectionWithin(proseRef.current))
                }
                onQuote={reply.quote}
              />
            ) : null}
            {quote.trigger}
            <RelativeAgeBadge iso={item.updatedAt} />
          </div>
        </div>
      ) : null}
      {reply.receipt}
      {quote.panel}
    </div>
  );
});

const DeferredWorkDivider = memo(function DeferredWorkDivider({
  itemCount,
  loading,
  onExpand,
}: {
  readonly itemCount: number;
  readonly loading: boolean;
  readonly onExpand: () => void;
}) {
  const t = useT("timeline");
  return (
    <div className="flex items-center gap-3 py-1">
      <div className="h-px flex-1 bg-[var(--hairline-subtle)]" />
      <button
        type="button"
        disabled={loading}
        onClick={onExpand}
        className="tabular-nums inline-flex shrink-0 cursor-pointer items-center gap-1.5 rounded-full border border-[var(--hairline-strong)] bg-[var(--surface-panel)] px-3 py-1 text-2xs text-[var(--ink-secondary)] hover:border-[var(--ink-secondary)] hover:text-[var(--ink-primary)] disabled:opacity-50"
      >
        <Layers className="h-3 w-3" />
        {loading
          ? t("Loading tool activity...")
          : t("Show {count} collapsed work steps", { count: itemCount })}
      </button>
      <div className="h-px flex-1 bg-[var(--hairline-subtle)]" />
    </div>
  );
});

const FAILED_PREVIEW_MAX_LINES = 4;

function isFailedToolItem(item: WireOrchestrationV2TurnItem): boolean {
  switch (item.type) {
    case "command_execution":
      return (
        item.status !== "cancelled" &&
        item.status !== "interrupted" &&
        (item.status === "failed" ||
          Boolean(item.outputIndicatesFailure) ||
          (item.exitCode !== undefined && item.exitCode !== 0))
      );
    case "dynamic_tool":
    case "file_change":
    case "file_search":
    case "web_search":
      return item.status === "failed";
    case "todo_list":
      return item.steps.some((step) => step.status === "failed");
    default:
      return false;
  }
}

function formatFailurePreviewText(raw: string): string | null {
  const trimmed = raw.replace(/^\s*\n|\s+$/gu, "");
  if (trimmed.length === 0) return null;
  const lines = trimmed.split("\n");
  if (lines.length <= FAILED_PREVIEW_MAX_LINES) return trimmed;
  return `…\n${lines.slice(-FAILED_PREVIEW_MAX_LINES).join("\n")}`;
}

function extractFailedContentBlockText(blocks: ReadonlyArray<unknown>): string | null {
  for (const block of blocks) {
    const text =
      typeof block === "object" &&
      block !== null &&
      typeof (block as { text?: unknown }).text === "string"
        ? (block as { text: string }).text
        : null;
    if (!text || text.trim().length === 0) continue;
    try {
      const parsed: unknown = JSON.parse(text);
      if (
        typeof parsed === "object" &&
        parsed !== null &&
        typeof (parsed as { message?: unknown }).message === "string" &&
        (parsed as { message: string }).message.trim().length > 0
      ) {
        return (parsed as { message: string }).message;
      }
    } catch {
      // Plain text failure block.
    }
    return text;
  }
  return null;
}

function extractFailedDynamicToolText(output: unknown, hydrating: boolean): string {
  if (typeof output === "string") return output;
  if (output === undefined || output === null) return "";
  if (Array.isArray(output)) {
    const blockText = extractFailedContentBlockText(output);
    if (blockText !== null) return blockText;
  } else if (typeof output === "object") {
    const record = output as Record<string, unknown>;
    if (typeof record.message === "string" && record.message.trim().length > 0) {
      return record.message;
    }
    if (Array.isArray(record.content)) {
      const blockText = extractFailedContentBlockText(record.content);
      if (blockText !== null) return blockText;
    }
    if (hydrating && record.isError === true && Object.keys(record).length === 1) {
      return "";
    }
  }
  try {
    return JSON.stringify(output, null, 2);
  } catch {
    return String(output);
  }
}

function FailedToolOutputPreview({
  threadId,
  item,
}: {
  readonly threadId: string;
  readonly item: WireOrchestrationV2TurnItem;
}) {
  const t = useT("timeline");
  const subscribeCommandOutput = useCockpitStore((state) => state.subscribeCommandOutput);
  const unsubscribeCommandOutput = useCockpitStore((state) => state.unsubscribeCommandOutput);
  const getTurnItem = useCockpitStore((state) => state.getTurnItem);
  const [requested, setRequested] = useState(false);
  const liveOutput = useCockpitStore((state) =>
    item.type === "command_execution"
      ? (state.commandOutputsByItemId[commandOutputKey(threadId, item.id)] ?? null)
      : null,
  );
  const commandOmitted =
    item.type === "command_execution" && Boolean(item.outputOmitted) && !item.output;
  const toolOmitted = item.type === "dynamic_tool" && Boolean(item.outputOmitted);
  const subscribed = commandOmitted && requested;
  // The stream closed without any output, so the request is over and may be made again.
  if (subscribed && liveOutput?.running === false && liveOutput.text.trim() === "") {
    setRequested(false);
  }

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- holds the command output subscription while a requested failure preview is mounted
  useEffect(() => {
    if (!subscribed) return;
    subscribeCommandOutput(threadId, item.id);
    return () => {
      unsubscribeCommandOutput(threadId, item.id);
    };
  }, [item.id, subscribeCommandOutput, subscribed, threadId, unsubscribeCommandOutput]);

  const request = () => {
    setRequested(true);
    // Loaded output replaces this button; anything else must leave it ready for another try.
    const settle = () => setRequested(false);
    if (toolOmitted) void getTurnItem(threadId, item.id).then(settle, settle);
  };

  let raw = "";
  if (item.type === "command_execution") {
    raw = liveOutput?.text ?? item.output ?? "";
  } else if (item.type === "dynamic_tool") {
    raw = extractFailedDynamicToolText(item.output, toolOmitted);
  }
  const preview = formatFailurePreviewText(raw);
  if (preview === null) {
    if (!toolOmitted && !commandOmitted) return null;
    return (
      <button
        type="button"
        data-failed-tool-request="true"
        disabled={requested}
        onClick={request}
        className="ml-6 cursor-pointer text-2xs text-[var(--ink-muted)] hover:text-[var(--ink-primary)] disabled:cursor-default"
      >
        {requested ? t("Loading...") : t("Show error output")}
      </button>
    );
  }
  return (
    <pre data-failed-tool-preview="true" className="timeline-failed-output">
      {preview}
    </pre>
  );
}

const TimelineRow = memo(function TimelineRow({
  reveal,
  threadId,
  anchorKey,
  onToolExpansion,
  row,
  projectRoot,
  providerColorVar,
  providerSwitchLabel,
  isLatestAnswer,
  recoveredFailure,
  showRawDelegationTools,
  isNarration,
  workedDuration,
  planDeltaLabel,
  spacingClass,
  loadingDeferred,
  onJumpToPlan,
  onExpandDeferredWork,
  onOpenImage,
  onForwardedShortcut,
}: {
  readonly threadId: string;
  readonly anchorKey: string;
  readonly onToolExpansion: (key: string, expanded: boolean) => void;
  readonly row: WireOrchestrationV2ProjectedTurnItem;
  readonly projectRoot: string | null;
  readonly providerColorVar: string;
  readonly providerSwitchLabel?: string | null | undefined;
  readonly isLatestAnswer?: boolean | undefined;
  readonly reveal: boolean;
  readonly recoveredFailure?: boolean | undefined;
  readonly showRawDelegationTools: boolean;
  readonly isNarration: boolean;
  readonly workedDuration: string | null;
  readonly planDeltaLabel?: string | undefined;
  readonly spacingClass: string;
  readonly loadingDeferred: boolean;
  readonly onJumpToPlan: () => void;
  readonly onExpandDeferredWork: (cursor: string, sourceItemId: string) => void;
  readonly onOpenImage: (images: ReadonlyArray<LightboxImage>, index: number) => void;
  readonly onForwardedShortcut?: ((shortcut: ForwardedShortcutEvent) => void) | undefined;
}) {
  const [commandExpanded, setCommandExpanded] = useState(false);
  const deferred = row.item.deferredWork;
  const owningThreadId = row.sourceThreadId || row.item.threadId || threadId;
  const isCompletedCapabilitiesLookup =
    !showRawDelegationTools &&
    row.item.status === "completed" &&
    isCapabilitiesLookupToolItem(row.item);
  const isMessageRow = row.item.type === "user_message" || row.item.type === "assistant_message";
  const intrinsicClass = isMessageRow ? "timeline-item-message" : "timeline-item";
  const showFailedPreview =
    !commandExpanded &&
    !recoveredFailure &&
    (row.item.type === "command_execution" || row.item.type === "dynamic_tool") &&
    isFailedToolItem(row.item);

  return (
    <div
      data-scroll-anchor={anchorKey}
      tabIndex={row.item.type === "user_message" ? -1 : undefined}
      className={`${intrinsicClass} space-y-1.5 ${spacingClass}`.trim()}
    >
      {deferred !== undefined ? (
        <DeferredWorkDivider
          itemCount={deferred.itemCount}
          loading={loadingDeferred}
          onExpand={() => onExpandDeferredWork(deferred.cursor, row.sourceItemId)}
        />
      ) : null}

      {row.item.type === "user_message" ? (
        <UserMessageRow reveal={reveal} item={row.item} onOpenImage={onOpenImage} />
      ) : row.item.type === "assistant_message" ? (
        <AssistantMessageRow
          threadId={threadId}
          item={row.item}
          projectRoot={projectRoot}
          providerColorVar={providerColorVar}
          providerSwitchLabel={providerSwitchLabel}
          isLatestAnswer={isLatestAnswer}
          isNarration={isNarration}
          workedDuration={workedDuration}
          onOpenImage={onOpenImage}
        />
      ) : (
        <>
          <RelatedThreadRow item={row.item}>
            <CommandRow
              threadId={owningThreadId}
              sourceThreadId={row.sourceThreadId}
              item={row.item}
              projectRoot={projectRoot}
              recoveredFailure={recoveredFailure}
              onExpandedChange={(expanded) => {
                setCommandExpanded(expanded);
                onToolExpansion(anchorKey, expanded);
              }}
              subtle={isCompletedCapabilitiesLookup}
              showRawToolName={showRawDelegationTools}
              planDeltaLabel={planDeltaLabel}
              onJumpToPlan={row.item.type === "todo_list" ? onJumpToPlan : undefined}
              onOpenImage={onOpenImage}
              onForwardedShortcut={onForwardedShortcut}
            />
          </RelatedThreadRow>
          {showFailedPreview ? (
            <FailedToolOutputPreview threadId={owningThreadId} item={row.item} />
          ) : null}
        </>
      )}
    </div>
  );
});

const READ_TOOL_NAMES = new Set(["read", "read file", "read_file", "readfile"]);
const SEARCH_TOOL_NAMES = new Set(["grep", "glob", "ls", "search"]);
const FILE_CHIP_LIMIT = 3;

interface EditedFileChip {
  readonly path: string;
  readonly base: string;
  readonly rowKey: string;
}

function fileBasename(filePath: string): string {
  const slash = Math.max(filePath.lastIndexOf("/"), filePath.lastIndexOf("\\"));
  return slash >= 0 ? filePath.slice(slash + 1) : filePath;
}

function commandRecoveryKey(input: string): string | null {
  // Keep cd prefixes, environment, and all arguments. Quoted or escaped whitespace can be significant.
  const command = input.trim();
  if (!command) return null;
  return /["'`\\]/u.test(command) ? command : command.replace(/[ \t]+/gu, " ");
}

/** Identifies failed command rows recovered by a later passing run of the same command or clean completion. */
function computeRecoveredFailureKeys(
  rows: ReadonlyArray<WireOrchestrationV2ProjectedTurnItem>,
  runsById: ReadonlyMap<string, WireOrchestrationV2Run>,
): ReadonlySet<string> {
  const recovered = new Set<string>();
  const succeededLaterByRunAndKey = new Map<string, number>();
  const latestFinalAnswerIndexByRun = new Map<string, number>();

  for (let index = 0; index < rows.length; index += 1) {
    const { item } = rows[index]!;
    if (item.runId === null) continue;
    if (
      item.type === "command_execution" &&
      item.status === "completed" &&
      !isFailedToolItem(item)
    ) {
      const cmdKey = commandRecoveryKey(item.input);
      if (cmdKey !== null) {
        succeededLaterByRunAndKey.set(`${item.runId}:${cmdKey}`, index);
      }
    } else if (
      item.type === "assistant_message" &&
      !item.streaming &&
      item.status === "completed" &&
      item.phase !== "commentary" &&
      item.phase !== "partial_answer"
    ) {
      latestFinalAnswerIndexByRun.set(item.runId, index);
    }
  }

  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index]!;
    const { item } = row;
    if (item.type !== "command_execution" || !isFailedToolItem(item)) continue;
    if (item.runId === null) continue;
    const cmdKey = commandRecoveryKey(item.input);
    const laterPassIndex =
      cmdKey !== null ? succeededLaterByRunAndKey.get(`${item.runId}:${cmdKey}`) : undefined;
    const run = runsById.get(item.runId);
    const runCompletedCleanly =
      run?.status === "completed" && (latestFinalAnswerIndexByRun.get(item.runId) ?? -1) > index;
    if ((laterPassIndex !== undefined && laterPassIndex > index) || runCompletedCleanly) {
      recovered.add(`${row.sourceThreadId}:${row.sourceItemId}`);
    }
  }
  return recovered;
}

type ToolGroupKind = "command" | "file_search" | "file_change" | "web_search" | "mixed";

function summarizeToolGroup(
  rows: ReadonlyArray<WireOrchestrationV2ProjectedTurnItem>,
  t: Translator,
  recoveredFailureKeys?: ReadonlySet<string>,
): {
  readonly label: string;
  readonly kind: ToolGroupKind;
  readonly hasFailure: boolean;
  readonly recoveredFailureCount: number;
  readonly editedFileCount: number;
  readonly editedFileChips: ReadonlyArray<EditedFileChip>;
  readonly additions: number;
  readonly deletions: number;
  readonly durationMs: number | null;
  readonly actionCount: number;
  readonly spineColors: ReadonlyArray<string>;
} {
  const toolRows = rows.filter((row) => row.item.type !== "assistant_message");
  const count = toolRows.length;
  const firstType = toolRows[0]?.item.type;
  const homogeneous =
    firstType !== undefined && toolRows.every((row) => row.item.type === firstType);

  const editedFiles = new Map<string, EditedFileChip>();
  let fallbackFileChanges = 0;
  let additions = 0;
  let deletions = 0;
  let minStartMs = Number.POSITIVE_INFINITY;
  let maxEndMs = 0;
  let hasFailure = false;
  let recoveredFailureCount = 0;

  let readCount = 0;
  let searchCount = 0;
  let commandCount = 0;
  let webSearchCount = 0;
  let planCount = 0;
  let thoughtCount = 0;
  let otherToolCount = 0;
  let noteCount = 0;

  for (const row of rows) {
    const { item } = row;
    const rowKey = `${row.sourceThreadId}:${row.sourceItemId}`;
    if (isFailedToolItem(item)) {
      if (recoveredFailureKeys?.has(rowKey)) {
        recoveredFailureCount += 1;
      } else {
        hasFailure = true;
      }
    }
    const startMs = item.startedAt ? Date.parse(item.startedAt) : Number.NaN;
    const endMs = item.completedAt ? Date.parse(item.completedAt) : Number.NaN;
    if (Number.isFinite(startMs) && startMs < minStartMs) minStartMs = startMs;
    if (Number.isFinite(endMs) && endMs > maxEndMs) maxEndMs = endMs;

    if (item.type === "assistant_message") {
      noteCount += 1;
      continue;
    }
    switch (item.type) {
      case "file_change":
        if (item.fileName) {
          if (!editedFiles.has(item.fileName)) {
            editedFiles.set(item.fileName, {
              path: item.fileName,
              base: fileBasename(item.fileName),
              rowKey,
            });
          }
        } else {
          fallbackFileChanges += 1;
        }
        additions += item.additions ?? 0;
        deletions += item.deletions ?? 0;
        break;
      case "command_execution":
        commandCount += 1;
        break;
      case "file_search":
        searchCount += 1;
        break;
      case "web_search":
        webSearchCount += 1;
        break;
      case "todo_list":
        planCount += 1;
        break;
      case "reasoning":
        thoughtCount += 1;
        break;
      case "dynamic_tool": {
        const normalizedName = item.toolName?.trim().toLowerCase() ?? "";
        if (READ_TOOL_NAMES.has(normalizedName)) {
          readCount += 1;
        } else if (SEARCH_TOOL_NAMES.has(normalizedName)) {
          searchCount += 1;
        } else {
          otherToolCount += 1;
        }
        break;
      }
      default:
        otherToolCount += 1;
        break;
    }
  }

  const editedFileChips = Array.from(editedFiles.values());
  const editedFileCount = editedFiles.size + fallbackFileChanges;
  const durationMs =
    Number.isFinite(minStartMs) && maxEndMs > minStartMs && maxEndMs - minStartMs >= 1_000
      ? maxEndMs - minStartMs
      : null;

  const spineColors: string[] = [];
  if (editedFileCount > 0) spineColors.push("var(--status-success)");
  if (commandCount > 0) spineColors.push("var(--syn-cyan)");
  if (searchCount > 0 || readCount > 0) spineColors.push("var(--accent-brand)");
  if (webSearchCount > 0) spineColors.push("var(--provider-deepseek)");
  if (hasFailure) spineColors.push("var(--status-failed)");
  if (spineColors.length === 0) spineColors.push("var(--ink-faint)");

  const noteSuffix =
    noteCount > 0
      ? t(noteCount === 1 ? "{count} note" : "{count} notes", { count: noteCount })
      : null;
  const withNotes = (base: string) => (noteSuffix !== null ? `${base} · ${noteSuffix}` : base);

  const summarize = (kind: ToolGroupKind, label: string) => ({
    label,
    kind,
    hasFailure,
    recoveredFailureCount,
    editedFileCount,
    editedFileChips,
    additions,
    deletions,
    durationMs,
    actionCount: count,
    spineColors,
  });

  if (homogeneous && firstType === "command_execution") {
    return summarize(
      "command",
      withNotes(t(count === 1 ? "Ran {count} command" : "Ran {count} commands", { count })),
    );
  }
  if (homogeneous && firstType === "file_search") {
    return summarize(
      "file_search",
      withNotes(
        t(count === 1 ? "Ran {count} file search" : "Ran {count} file searches", { count }),
      ),
    );
  }
  if (homogeneous && firstType === "file_change") {
    const fileLabelCount = editedFileCount > 0 ? editedFileCount : count;
    return summarize(
      "file_change",
      withNotes(
        t(fileLabelCount === 1 ? "Edited {count} file" : "Edited {count} files", {
          count: fileLabelCount,
        }),
      ),
    );
  }
  if (homogeneous && firstType === "web_search") {
    return summarize(
      "web_search",
      withNotes(
        count === 1 ? t("Searched the web once") : t("Searched the web {count} times", { count }),
      ),
    );
  }

  // Outcome-first ordering: edits and commands lead ahead of reads and searches.
  const parts: string[] = [];
  if (editedFileCount > 0) parts.push(t("Edited {count}", { count: editedFileCount }));
  if (commandCount > 0) {
    parts.push(t(commandCount === 1 ? "{count} cmd" : "{count} cmds", { count: commandCount }));
  }
  if (readCount > 0) parts.push(t("Read {count}", { count: readCount }));
  if (searchCount > 0) {
    parts.push(
      t(searchCount === 1 ? "{count} search" : "{count} searches", { count: searchCount }),
    );
  }
  if (webSearchCount > 0) {
    parts.push(
      t(webSearchCount === 1 ? "{count} web search" : "{count} web searches", {
        count: webSearchCount,
      }),
    );
  }
  if (planCount > 0) {
    parts.push(t(planCount === 1 ? "{count} plan" : "{count} plans", { count: planCount }));
  }
  if (thoughtCount > 0) {
    parts.push(
      t(thoughtCount === 1 ? "{count} thought" : "{count} thoughts", { count: thoughtCount }),
    );
  }
  if (parts.length === 0) {
    return summarize(
      "mixed",
      withNotes(t(count === 1 ? "Ran {count} action" : "Ran {count} actions", { count })),
    );
  }
  if (otherToolCount > 0) {
    parts.push(
      t(otherToolCount === 1 ? "{count} tool" : "{count} tools", { count: otherToolCount }),
    );
  }
  if (noteSuffix !== null) parts.push(noteSuffix);
  return summarize("mixed", parts.join(" · "));
}

const WorkLogGroupRow = memo(function WorkLogGroupRow({
  threadId,
  anchorKey,
  onToolExpansion,
  rows,
  projectRoot,
  providerColorVar,
  planDeltaLabels,
  recoveredFailureKeys,
  forceExpanded = false,
  spacingClass,
  onJumpToPlan,
  onOpenImage,
  onForwardedShortcut,
}: {
  readonly threadId: string;
  readonly anchorKey: string;
  readonly onToolExpansion: (key: string, expanded: boolean) => void;
  readonly rows: ReadonlyArray<WireOrchestrationV2ProjectedTurnItem>;
  readonly projectRoot: string | null;
  readonly providerColorVar: string;
  readonly planDeltaLabels: ReadonlyArray<string | undefined>;
  readonly recoveredFailureKeys: ReadonlySet<string>;
  readonly forceExpanded?: boolean | undefined;
  readonly spacingClass: string;
  readonly onJumpToPlan: () => void;
  readonly onOpenImage: (images: ReadonlyArray<LightboxImage>, index: number) => void;
  readonly onForwardedShortcut?: ((shortcut: ForwardedShortcutEvent) => void) | undefined;
}) {
  const t = useT("timeline");
  const summary = useMemo(
    () => summarizeToolGroup(rows, t, recoveredFailureKeys),
    [recoveredFailureKeys, rows, t],
  );
  const [userExpanded, setUserExpanded] = useState<boolean | null>(null);
  const [focusedRowKey, setFocusedRowKey] = useState<string | null>(null);
  const expanded = forceExpanded || (userExpanded ?? summary.hasFailure);

  const GroupIcon = summary.hasFailure
    ? AlertCircle
    : summary.kind === "command"
      ? Terminal
      : summary.kind === "file_search"
        ? Search
        : summary.kind === "file_change"
          ? FileDiff
          : summary.kind === "web_search"
            ? Globe
            : Layers;
  const signal = summary.hasFailure
    ? "failed"
    : summary.kind === "file_search"
      ? "search"
      : summary.kind === "web_search"
        ? "web"
        : summary.kind;

  const visibleChips = summary.editedFileChips.slice(0, FILE_CHIP_LIMIT);
  const extraChipCount = summary.editedFileChips.length - visibleChips.length;

  return (
    <div
      data-work-log-group="true"
      data-scroll-anchor={anchorKey}
      className={`timeline-item ${spacingClass}`.trim()}
    >
      <div
        data-signal={signal}
        className={`hud-signal group/row flex min-h-[26px] w-full flex-wrap items-center gap-x-2 gap-y-1 rounded-[var(--radius-control)] px-1.5 py-0.5 text-left text-ui ${
          summary.hasFailure
            ? "text-[var(--ink-secondary)] hover:bg-[var(--status-failed-surface)]/45"
            : "text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-secondary)]"
        }`}
      >
        <button
          type="button"
          data-signal={signal}
          aria-expanded={expanded}
          onClick={() => {
            const nextExpanded = !expanded;
            onToolExpansion(anchorKey, nextExpanded);
            setUserExpanded(nextExpanded);
            if (!nextExpanded) setFocusedRowKey(null);
          }}
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left"
        >
          <GroupIcon
            className={`h-3.5 w-3.5 shrink-0 ${
              summary.hasFailure ? "text-[var(--status-failed)]" : "text-[var(--ink-muted)]"
            }`}
          />
          <span className="min-w-0 truncate">{summary.label}</span>
          {summary.hasFailure ? <HudTag tone="fail">{t("Fail")}</HudTag> : null}
          {summary.recoveredFailureCount > 0 ? (
            <HudTag tone="muted">
              {t(
                summary.recoveredFailureCount === 1
                  ? "{count} fail recovered"
                  : "{count} fails recovered",
                { count: summary.recoveredFailureCount },
              )}
            </HudTag>
          ) : null}
          {summary.editedFileCount > 0 && (summary.additions > 0 || summary.deletions > 0) ? (
            <span className="tabular-nums ml-auto inline-flex shrink-0 items-center gap-1.5 font-mono text-2xs">
              {summary.additions > 0 ? (
                <span className="text-[var(--status-success)]">+{summary.additions}</span>
              ) : null}
              {summary.deletions > 0 ? (
                <span className="text-[var(--status-failed)]">−{summary.deletions}</span>
              ) : null}
              <span className="timeline-group-ratio inline-flex items-center">
                <GroupDiffRatio additions={summary.additions} deletions={summary.deletions} />
              </span>
            </span>
          ) : null}
          {summary.durationMs !== null ? (
            <span className="tabular-nums shrink-0 font-mono text-2xs text-[var(--ink-muted)]">
              {formatDurationMs(summary.durationMs, "detailed", t)}
            </span>
          ) : null}
          {expanded ? (
            <ChevronDown className="h-3 w-3 shrink-0 text-[var(--ink-muted)]" />
          ) : (
            <ChevronRight className="h-3 w-3 shrink-0 text-[var(--ink-muted)] opacity-45 transition-opacity group-focus-within/row:opacity-100 group-hover/row:opacity-100 [@media(hover:none)]:opacity-100" />
          )}
        </button>

        {!expanded && visibleChips.length > 0 ? (
          <span className="inline-flex min-w-0 flex-wrap items-center gap-1">
            {visibleChips.map((chip) => (
              <button
                key={chip.rowKey}
                type="button"
                title={chip.path}
                onClick={() => {
                  onToolExpansion(anchorKey, true);
                  setUserExpanded(true);
                  setFocusedRowKey(chip.rowKey);
                }}
                className="turn-ledger-chip"
              >
                {chip.base}
              </button>
            ))}
            {extraChipCount > 0 ? (
              <span className="font-mono text-2xs text-[var(--ink-muted)]">+{extraChipCount}</span>
            ) : null}
          </span>
        ) : null}
      </div>

      {expanded ? (
        <div className="timeline-group-nested mt-0.5 ml-[13px] space-y-0.5 border-l border-[var(--hairline-subtle)] pl-3">
          {rows.map((row, index) => {
            const owningThreadId = row.sourceThreadId || row.item.threadId || threadId;
            const rowKey = `${row.sourceThreadId}:${row.sourceItemId}`;
            if (row.item.type === "assistant_message") {
              return (
                <div key={rowKey} data-scroll-anchor={rowKey} className="py-1">
                  <AssistantMessageRow
                    threadId={owningThreadId}
                    item={row.item}
                    projectRoot={projectRoot}
                    providerColorVar={providerColorVar}
                    isNarration={true}
                    workedDuration={null}
                    onOpenImage={onOpenImage}
                  />
                </div>
              );
            }
            return (
              <div key={rowKey} data-scroll-anchor={rowKey}>
                <RelatedThreadRow item={row.item}>
                  <CommandRow
                    key={focusedRowKey === rowKey ? `${rowKey}:open` : rowKey}
                    threadId={owningThreadId}
                    sourceThreadId={row.sourceThreadId}
                    item={row.item}
                    projectRoot={projectRoot}
                    defaultExpanded={focusedRowKey === rowKey}
                    recoveredFailure={recoveredFailureKeys.has(rowKey)}
                    planDeltaLabel={planDeltaLabels[index]}
                    onJumpToPlan={row.item.type === "todo_list" ? onJumpToPlan : undefined}
                    onOpenImage={onOpenImage}
                    onForwardedShortcut={onForwardedShortcut}
                  />
                </RelatedThreadRow>
              </div>
            );
          })}
        </div>
      ) : null}
    </div>
  );
});

type TurnLedgerEntry = {
  readonly kind: "turn_ledger";
  readonly key: string;
  readonly entries: ReadonlyArray<Exclude<TimelineDisplayEntry, { kind: "turn_ledger" }>>;
  readonly allRows: ReadonlyArray<WireOrchestrationV2ProjectedTurnItem>;
  readonly waveCount: number;
  readonly settledWaveSeats: number;
  readonly totalWaveSeats: number;
  readonly durationMs: number | null;
};

const TurnLedgerRow = memo(function TurnLedgerRow({
  anchorKey,
  entry,
  onToolExpansion,
  recoveredFailureKeys,
  forceExpanded = false,
  spacingClass,
  renderChildEntry,
}: {
  readonly anchorKey: string;
  readonly entry: TurnLedgerEntry;
  readonly onToolExpansion: (key: string, expanded: boolean) => void;
  readonly recoveredFailureKeys: ReadonlySet<string>;
  readonly forceExpanded?: boolean | undefined;
  readonly spacingClass: string;
  readonly renderChildEntry: (
    child: Exclude<TimelineDisplayEntry, { kind: "turn_ledger" }>,
    childSpacing: string,
    focusedRowKey: string | null,
  ) => ReactNode;
}) {
  const t = useT("timeline");
  const summary = useMemo(
    () => summarizeToolGroup(entry.allRows, t, recoveredFailureKeys),
    [entry.allRows, recoveredFailureKeys, t],
  );
  const [userExpanded, setUserExpanded] = useState(false);
  const [focusedRowKey, setFocusedRowKey] = useState<string | null>(null);
  const expanded = forceExpanded || userExpanded;

  const durationMs = entry.durationMs ?? summary.durationMs;
  const visibleChips = summary.editedFileChips.slice(0, FILE_CHIP_LIMIT);
  const extraChipCount = summary.editedFileChips.length - visibleChips.length;
  const actionCount = summary.actionCount;

  const toggle = () => {
    const next = !expanded;
    onToolExpansion(anchorKey, next);
    setUserExpanded(next);
    if (!next) setFocusedRowKey(null);
  };

  return (
    <div
      data-turn-ledger="true"
      data-scroll-anchor={anchorKey}
      className={`timeline-item ${spacingClass}`.trim()}
    >
      <div className="turn-ledger-row group/row">
        <span aria-hidden="true" className="turn-ledger-spine">
          {summary.spineColors.slice(0, 4).map((color) => (
            <span key={color} style={{ backgroundColor: color }} />
          ))}
        </span>

        <button
          type="button"
          aria-expanded={expanded}
          onClick={toggle}
          className="inline-flex min-w-0 items-center gap-1.5 text-left"
        >
          {expanded ? (
            <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]" />
          ) : (
            <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)] opacity-60 transition-opacity group-hover/row:opacity-100" />
          )}
          <span className="font-mono text-2xs font-medium text-[var(--ink-primary)]">
            {durationMs !== null
              ? t("Worked {duration}", {
                  duration: formatDurationMs(durationMs, "detailed", t),
                })
              : t(actionCount === 1 ? "{count} action" : "{count} actions", {
                  count: actionCount,
                })}
          </span>
          {durationMs !== null && actionCount > 0 ? (
            <span className="font-mono text-2xs text-[var(--ink-muted)]">
              ·{" "}
              {t(actionCount === 1 ? "{count} action" : "{count} actions", { count: actionCount })}
            </span>
          ) : null}
        </button>

        {visibleChips.length > 0 ? (
          <span className="inline-flex min-w-0 flex-wrap items-center gap-1">
            {visibleChips.map((chip) => (
              <button
                key={chip.rowKey}
                type="button"
                title={chip.path}
                onClick={() => {
                  onToolExpansion(anchorKey, true);
                  setUserExpanded(true);
                  setFocusedRowKey(chip.rowKey);
                }}
                className="turn-ledger-chip"
              >
                {chip.base}
              </button>
            ))}
            {extraChipCount > 0 ? (
              <span className="font-mono text-2xs text-[var(--ink-muted)]">+{extraChipCount}</span>
            ) : null}
          </span>
        ) : null}

        <span className="ml-auto inline-flex shrink-0 flex-wrap items-center gap-2 font-mono text-2xs tabular-nums">
          {summary.editedFileCount > 0 && (summary.additions > 0 || summary.deletions > 0) ? (
            <span className="inline-flex items-center gap-1">
              {summary.additions > 0 ? (
                <span className="text-[var(--status-success)]">+{summary.additions}</span>
              ) : null}
              {summary.deletions > 0 ? (
                <span className="text-[var(--status-failed)]">−{summary.deletions}</span>
              ) : null}
            </span>
          ) : null}
          {entry.waveCount > 0 ? (
            <span className="text-[var(--status-success)]">
              {t("wave {done}/{total}", {
                done: entry.settledWaveSeats,
                total: entry.totalWaveSeats,
              })}
            </span>
          ) : null}
          {summary.recoveredFailureCount > 0 ? (
            <span className="text-[var(--ink-muted)]">
              {t(
                summary.recoveredFailureCount === 1
                  ? "{count} fail recovered"
                  : "{count} fails recovered",
                { count: summary.recoveredFailureCount },
              )}
            </span>
          ) : null}
        </span>
      </div>

      {expanded ? (
        <div className="timeline-group-nested mt-1 ml-[13px] space-y-1 border-l border-[var(--hairline-subtle)] pl-3">
          {entry.entries.map((child, idx) =>
            renderChildEntry(
              child,
              idx === 0 ? "" : resolveSpacingClass(child, entry.entries[idx - 1]),
              focusedRowKey,
            ),
          )}
        </div>
      ) : null}
    </div>
  );
});

type RawDisplayEntry =
  | {
      readonly kind: "row";
      readonly key: string;
      readonly row: WireOrchestrationV2ProjectedTurnItem;
      readonly isNarration: boolean;
      readonly planDeltaLabel: string | undefined;
    }
  | {
      readonly kind: "wave";
      readonly key: string;
      readonly row: WireOrchestrationV2ProjectedTurnItem;
      readonly wave: FleetWaveGroup;
      readonly deferredRows: Array<WireOrchestrationV2ProjectedTurnItem>;
      readonly memberKeys: string[];
      readonly foldedDelegationTools: Array<WireOrchestrationV2DynamicToolTurnItem>;
    };

type TimelineDisplayEntry =
  | RawDisplayEntry
  | {
      readonly kind: "tool_group";
      readonly key: string;
      readonly rows: ReadonlyArray<WireOrchestrationV2ProjectedTurnItem>;
      readonly planDeltaLabels: ReadonlyArray<string | undefined>;
    }
  | TurnLedgerEntry;

function entryContainsRowKey(entry: TimelineDisplayEntry, key: string): boolean {
  if (entry.key === key) return true;
  if (entry.kind === "tool_group") {
    return (
      entry.key === `tool-group:${key}` ||
      entry.rows.some((row) => `${row.sourceThreadId}:${row.sourceItemId}` === key)
    );
  }
  if (entry.kind === "wave") {
    return entry.memberKeys.includes(key);
  }
  if (entry.kind === "turn_ledger") {
    return (
      entry.allRows.some((row) => `${row.sourceThreadId}:${row.sourceItemId}` === key) ||
      entry.entries.some((child) => entryContainsRowKey(child, key))
    );
  }
  return false;
}

function firstRowOfEntry(entry: TimelineDisplayEntry): WireOrchestrationV2ProjectedTurnItem {
  if (entry.kind === "tool_group") return entry.rows[0]!;
  if (entry.kind === "turn_ledger") return entry.allRows[0]!;
  return entry.row;
}

function isLedgerFoldableEntry(
  entry: Exclude<TimelineDisplayEntry, { kind: "turn_ledger" }>,
  recoveredFailureKeys: ReadonlySet<string>,
  runsById: ReadonlyMap<string, WireOrchestrationV2Run>,
  groupingStops: ReadonlySet<string>,
): boolean {
  if (groupingStops.has(entry.key)) return false;
  if (entry.kind === "tool_group") {
    return entry.rows.every((row) => {
      const rk = `${row.sourceThreadId}:${row.sourceItemId}`;
      if (groupingStops.has(rk) || groupingStops.has(`tool-group:${rk}`)) return false;
      if (row.item.deferredWork !== undefined) return false;
      return !isFailedToolItem(row.item) || recoveredFailureKeys.has(rk);
    });
  }
  if (entry.kind === "wave") {
    if (entry.deferredRows.length > 0) return false;
    if (
      entry.memberKeys.some((mk) => groupingStops.has(mk) || groupingStops.has(`tool-group:${mk}`))
    ) {
      return false;
    }
    const { wave } = entry;
    return (
      wave.activeCount === 0 &&
      wave.needsYouCount === 0 &&
      wave.failedCount === 0 &&
      wave.completedCount > 0
    );
  }
  const { row, isNarration } = entry;
  const { item } = row;
  const rk = `${row.sourceThreadId}:${row.sourceItemId}`;
  if (groupingStops.has(rk) || groupingStops.has(`tool-group:${rk}`)) return false;
  if (item.deferredWork !== undefined) return false;
  if (item.runId !== null) {
    const run = runsById.get(item.runId);
    if (
      run &&
      (run.status === "running" || run.status === "queued" || run.status === "preparing")
    ) {
      return false;
    }
  }
  if (item.type === "assistant_message") {
    return isNarration && !item.streaming && (!item.attachments || item.attachments.length === 0);
  }
  if (item.type === "error" || item.type === "user_message" || item.type === "proposed_plan") {
    return false;
  }
  if (item.type === "dynamic_tool") {
    if (extractHtmlRenderMeta(item.output) !== null || extractSentMessage(item.output) !== null) {
      return false;
    }
  }
  if (isFailedToolItem(item)) {
    return recoveredFailureKeys.has(rk);
  }
  return item.status === "completed";
}

const EMPTY_GROUPING_STOPS: ReadonlySet<string> = new Set();

function foldFinishedTurnsIntoLedgers(
  entries: ReadonlyArray<Exclude<TimelineDisplayEntry, { kind: "turn_ledger" }>>,
  recoveredFailureKeys: ReadonlySet<string>,
  runsById: ReadonlyMap<string, WireOrchestrationV2Run>,
  groupingStops: ReadonlySet<string>,
): ReadonlyArray<TimelineDisplayEntry> {
  const result: TimelineDisplayEntry[] = [];
  let index = 0;

  while (index < entries.length) {
    const current = entries[index]!;
    if (current.kind === "row" && current.row.item.type === "user_message") {
      result.push(current);
      index += 1;
      continue;
    }

    // Collect a contiguous span of work entries leading up to a concluding non-narration answer.
    const workSpan: Array<Exclude<TimelineDisplayEntry, { kind: "turn_ledger" }>> = [];
    let scan = index;
    while (scan < entries.length) {
      const candidate = entries[scan]!;
      if (candidate.kind === "row" && candidate.row.item.type === "user_message") break;
      if (
        candidate.kind === "row" &&
        candidate.row.item.type === "assistant_message" &&
        !candidate.isNarration
      ) {
        break;
      }
      workSpan.push(candidate);
      scan += 1;
    }

    const conclusion = scan < entries.length ? entries[scan] : undefined;
    const hasCleanConclusion =
      conclusion !== undefined &&
      conclusion.kind === "row" &&
      conclusion.row.item.type === "assistant_message" &&
      !conclusion.isNarration &&
      !conclusion.row.item.streaming &&
      conclusion.row.item.status === "completed";

    const conclusionRun =
      hasCleanConclusion && conclusion.row.item.runId !== null
        ? runsById.get(conclusion.row.item.runId)
        : undefined;
    const runIsActive =
      conclusionRun !== undefined &&
      (conclusionRun.status === "running" ||
        conclusionRun.status === "queued" ||
        conclusionRun.status === "preparing");

    const ledgerKey = workSpan.length > 0 ? `turn-ledger:${workSpan[0]!.key}` : "";
    const ledgerStops = groupingStops.has(ledgerKey) ? EMPTY_GROUPING_STOPS : groupingStops;

    if (
      hasCleanConclusion &&
      !runIsActive &&
      workSpan.length > 0 &&
      workSpan.every((e) => isLedgerFoldableEntry(e, recoveredFailureKeys, runsById, ledgerStops))
    ) {
      const allRows: WireOrchestrationV2ProjectedTurnItem[] = [];
      let waveCount = 0;
      let settledWaveSeats = 0;
      let totalWaveSeats = 0;
      for (const workEntry of workSpan) {
        if (workEntry.kind === "tool_group") {
          allRows.push(...workEntry.rows);
        } else if (workEntry.kind === "wave") {
          waveCount += 1;
          settledWaveSeats += workEntry.wave.completedCount;
          totalWaveSeats += workEntry.wave.agents.length;
          allRows.push(workEntry.row);
        } else {
          allRows.push(workEntry.row);
        }
      }

      // Only roll up turns with >= 2 underlying work items or a wave + tool work.
      if (allRows.length >= 2 || waveCount > 0) {
        const startIso =
          conclusionRun?.startedAt ?? allRows[0]?.item.startedAt ?? allRows[0]?.item.updatedAt;
        const endIso =
          conclusion.row.item.completedAt ??
          conclusionRun?.completedAt ??
          conclusion.row.item.updatedAt;
        const startMs = startIso ? Date.parse(startIso) : Number.NaN;
        const endMs = endIso ? Date.parse(endIso) : Number.NaN;
        const durationMs =
          Number.isFinite(startMs) && Number.isFinite(endMs) && endMs - startMs >= 1_000
            ? endMs - startMs
            : null;
        result.push({
          kind: "turn_ledger",
          key: `turn-ledger:${workSpan[0]!.key}`,
          entries: workSpan,
          allRows,
          waveCount,
          settledWaveSeats,
          totalWaveSeats,
          durationMs,
        });
        result.push(conclusion);
        index = scan + 1;
        continue;
      }
    }

    for (const workEntry of workSpan) result.push(workEntry);
    if (scan === index) {
      result.push(current);
      index += 1;
    } else {
      index = scan;
    }
  }
  return result;
}

/** Finished low-level tool rows that Synapse narrative focus folds behind a summary chip. */
function isNarrativeFoldableRow(row: WireOrchestrationV2ProjectedTurnItem): boolean {
  const { item } = row;
  if (item.deferredWork !== undefined || item.status !== "completed") return false;
  switch (item.type) {
    case "command_execution":
      return !item.outputIndicatesFailure && (item.exitCode === undefined || item.exitCode === 0);
    case "file_search":
    case "file_change":
    case "web_search":
      return true;
    case "dynamic_tool":
      // A capabilities lookup already renders as one subtle line.
      return (
        extractHtmlRenderMeta(item.output) === null &&
        extractSentMessage(item.output) === null &&
        !isCapabilitiesLookupToolItem(item)
      );
    default:
      return false;
  }
}

function sameItems<T>(previous: ReadonlyArray<T>, next: ReadonlyArray<T>): boolean {
  return previous.length === next.length && previous.every((item, index) => item === next[index]);
}

function sameDisplayEntry(previous: TimelineDisplayEntry, next: TimelineDisplayEntry): boolean {
  if (previous === next) return true;
  if (previous.key !== next.key || previous.kind !== next.kind) return false;
  switch (previous.kind) {
    case "row":
      return (
        next.kind === "row" &&
        previous.row === next.row &&
        previous.isNarration === next.isNarration &&
        previous.planDeltaLabel === next.planDeltaLabel
      );
    case "tool_group":
      return (
        next.kind === "tool_group" &&
        previous.rows === next.rows &&
        previous.planDeltaLabels === next.planDeltaLabels
      );
    case "wave":
      return (
        next.kind === "wave" &&
        previous.wave === next.wave &&
        sameItems(previous.deferredRows, next.deferredRows) &&
        sameItems(previous.foldedDelegationTools, next.foldedDelegationTools)
      );
    case "turn_ledger":
      return (
        next.kind === "turn_ledger" &&
        previous.durationMs === next.durationMs &&
        previous.waveCount === next.waveCount &&
        previous.settledWaveSeats === next.settledWaveSeats &&
        previous.totalWaveSeats === next.totalWaveSeats &&
        previous.entries.length === next.entries.length &&
        previous.entries.every((child, idx) => sameDisplayEntry(child, next.entries[idx]!))
      );
  }
}

/** Returns the previous value while the next one is equal, so memoized rows keep their props. */
function createStableSelector<T>(same: (previous: T, next: T) => boolean) {
  let held: { readonly value: T } | undefined;
  return (next: T): T => {
    if (held === undefined || !same(held.value, next)) held = { value: next };
    return held.value;
  };
}

const EMPTY_QUOTE_TARGETS: ReadonlyArray<QuoteTarget> = [];

function sameQuoteTargets(
  previous: ReadonlyArray<QuoteTarget>,
  next: ReadonlyArray<QuoteTarget>,
): boolean {
  return (
    previous.length === next.length &&
    previous.every((target, index) => shallow(target, next[index]))
  );
}

// The batch comparison may skip these: find and scroll anchors read them from the entries.
function sameReusableEntry(previous: TimelineDisplayEntry, next: TimelineDisplayEntry): boolean {
  if (!sameDisplayEntry(previous, next)) return false;
  if (previous.kind === "wave") {
    return (
      next.kind === "wave" &&
      previous.row === next.row &&
      sameItems(previous.memberKeys, next.memberKeys)
    );
  }
  if (previous.kind === "turn_ledger") {
    return (
      next.kind === "turn_ledger" &&
      sameItems(previous.allRows, next.allRows) &&
      previous.entries.every((child, index) => sameReusableEntry(child, next.entries[index]!))
    );
  }
  return true;
}

/** Keeps unchanged entries by identity when a turn end or a new row rebuilds the whole list. */
function createEntryReuse() {
  let held: ReadonlyArray<TimelineDisplayEntry> = [];
  return (next: ReadonlyArray<TimelineDisplayEntry>): ReadonlyArray<TimelineDisplayEntry> => {
    const previousByKey = new Map(held.map((entry) => [entry.key, entry]));
    const reused = next.map((entry) => {
      const previous = previousByKey.get(entry.key);
      return previous !== undefined && sameReusableEntry(previous, entry) ? previous : entry;
    });
    if (!sameItems(held, reused)) held = reused;
    return held;
  };
}

function classifyNarration(rows: ReadonlyArray<WireOrchestrationV2ProjectedTurnItem>) {
  const narrationKeys = new Set<string>();
  let nextWork = rows.length;
  let nextRunIndex = rows.length;
  let nextDifferentRun = rows.length;
  let nextRunId: string | null = null;
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const { item, sourceThreadId, sourceItemId } = rows[index]!;
    if (item.type === "user_message") {
      nextWork = nextRunIndex = nextDifferentRun = rows.length;
      nextRunId = null;
      continue;
    }
    if (item.type === "assistant_message") {
      const runBoundary =
        item.runId === null
          ? rows.length
          : item.runId === nextRunId
            ? nextDifferentRun
            : nextRunIndex;
      if (
        item.phase === "commentary" ||
        (item.phase !== "final_answer" && nextWork < runBoundary)
      ) {
        narrationKeys.add(`${sourceThreadId}:${sourceItemId}`);
      }
    }
    switch (item.type) {
      case "command_execution":
      case "file_change":
      case "file_search":
      case "web_search":
      case "dynamic_tool":
      case "subagent":
      case "reasoning":
      case "todo_list":
      case "proposed_plan":
        nextWork = index;
        break;
    }
    if (item.runId !== null) {
      if (item.runId !== nextRunId) nextDifferentRun = nextRunIndex;
      nextRunId = item.runId;
      nextRunIndex = index;
    }
  }
  return narrationKeys;
}

function resolveSpacingClass(
  entry: TimelineDisplayEntry,
  previousEntry: TimelineDisplayEntry | undefined,
): string {
  if (previousEntry === undefined) return "";
  const isUser = entry.kind === "row" && entry.row.item.type === "user_message";
  if (isUser) return "mt-8";

  const prevIsUser = previousEntry.kind === "row" && previousEntry.row.item.type === "user_message";
  if (prevIsUser) return "mt-4";

  const isAssistant = entry.kind === "row" && entry.row.item.type === "assistant_message";
  const prevIsAssistant =
    previousEntry.kind === "row" && previousEntry.row.item.type === "assistant_message";
  if (isAssistant || prevIsAssistant) return "mt-3";

  return "mt-0.5";
}

// Streaming replacements keep the settled prefix by identity. Only the last batch needs
// the fresh text while narration, grouping, spacing and ordinal boundaries stay unchanged.
function createLayoutSelector() {
  type Rows = ReadonlyArray<WireOrchestrationV2ProjectedTurnItem>;
  let layout: Rows = [];
  return (rows: Rows) => {
    if (layout === rows) return layout;
    const prev = layout.at(-1);
    const tail = rows.at(-1);
    if (
      prev &&
      tail &&
      layout.length === rows.length &&
      prev.sourceThreadId === tail.sourceThreadId &&
      prev.sourceItemId === tail.sourceItemId &&
      prev.item.ordinal === tail.item.ordinal &&
      prev.item.runId === tail.item.runId &&
      ((prev.item.type === "assistant_message" &&
        tail.item.type === "assistant_message" &&
        prev.item.phase === tail.item.phase &&
        prev.item.streaming === tail.item.streaming &&
        prev.item.status === tail.item.status) ||
        (prev.item.type === "reasoning" &&
          tail.item.type === "reasoning" &&
          prev.item.streaming &&
          tail.item.streaming))
    ) {
      let index = rows.length - 2;
      while (index >= 0 && rows[index] === layout[index]) index--;
      if (index < 0) return layout;
    }
    layout = rows;
    return rows;
  };
}

const TimelineRowBatch = memo(
  function TimelineRowBatch({
    entries,
    liveTail,
    marker,
    firstSpacing,
    renderEntry,
  }: {
    readonly entries: ReadonlyArray<TimelineDisplayEntry>;
    readonly liveTail: WireOrchestrationV2ProjectedTurnItem | undefined;
    readonly marker: { readonly key: string; readonly node: ReactNode } | undefined;
    readonly firstSpacing: string;
    readonly renderEntry: (entry: TimelineDisplayEntry, spacingClass: string) => ReactNode;
  }) {
    const children = entries.map((entry, index) =>
      renderEntry(
        liveTail && index === entries.length - 1 && entry.kind === "row"
          ? { ...entry, row: liveTail }
          : entry,
        index === 0 ? firstSpacing : resolveSpacingClass(entry, entries[index - 1]),
      ),
    );
    if (marker)
      children.splice(
        entries.findIndex((entry) => entry.key === marker.key),
        0,
        marker.node,
      );
    return children;
  },
  (previous, next) =>
    previous.marker === next.marker &&
    previous.renderEntry === next.renderEntry &&
    previous.firstSpacing === next.firstSpacing &&
    previous.liveTail === next.liveTail &&
    (previous.entries === next.entries ||
      (previous.entries.length === next.entries.length &&
        previous.entries.every((entry, index) => sameDisplayEntry(entry, next.entries[index]!)))),
);

function readThreadScrollPosition(threadId: string): PersistedScrollPosition | null {
  return useCockpitStore.getState().scrollByThreadId[threadId] ?? null;
}

function persistThreadScrollPosition(threadId: string, position: PersistedScrollPosition): void {
  useCockpitStore.getState().setThreadScrollPosition(
    threadId,
    position.anchor === undefined
      ? { scrollTop: position.scrollTop, followBottom: position.followBottom }
      : {
          scrollTop: position.scrollTop,
          followBottom: position.followBottom,
          anchor: toScrollAnchor(position.anchor),
        },
  );
}

function consumeTimelineRestore(restore: AttentionScrollRestore): void {
  useCockpitStore.getState().consumeAttentionScrollRestore("timeline", restore);
}

const paneFindRanges = new Map<Element, ReadonlyArray<Range>>();

/** The highlight registry is document-wide, so every pane's ranges share one entry. */
function publishPaneFindRanges(pane: Element, ranges: ReadonlyArray<Range>): void {
  if (ranges.length === 0) paneFindRanges.delete(pane);
  else paneFindRanges.set(pane, ranges);
  if (typeof Highlight === "undefined" || !globalThis.CSS?.highlights) return;
  const all = [...paneFindRanges.values()].flat();
  if (all.length === 0) CSS.highlights.delete("pane-find");
  else CSS.highlights.set("pane-find", new Highlight(...all));
}

export const Timeline = memo(function Timeline({
  threadId,
  fleetVisible = false,
  rightColumnVisible,
  onOpenImage,
  onForwardedShortcut,
  quoteTargets,
  onQuoteTarget,
  findOpen = false,
  findFocusNonce = 0,
  onCloseFind,
  onOpenAllThreadsSearch,
}: TimelineProps) {
  const t = useT("timeline");
  const scrollRestore = useCockpitStore((state) => state.attentionScrollRestores.timeline);
  const projection = useCockpitStore((state) => rootSession(state, threadId).projection);
  const hasMoreHistory = useCockpitStore((state) => rootSession(state, threadId).hasMoreHistory);
  const historyCursor = useCockpitStore((state) => rootSession(state, threadId).historyCursor);
  const loadingOlderHistory = useCockpitStore(
    (state) => rootSession(state, threadId).loadingOlderHistory,
  );
  const loadingDeferredWorkCursors = useCockpitStore(
    (state) => rootSession(state, threadId).loadingDeferredWorkCursors,
  );
  const activeThreadError = useCockpitStore((state) => rootSession(state, threadId).error);
  const fleetAgents = useCockpitStore((state) => selectThreadFleet(state, threadId));
  const childShellsById = useCockpitStore(
    useShallow((state) => {
      const children: Record<string, WireOrchestrationV2ThreadShell> = Object.create(null);
      for (const { childThreadId } of fleetAgents) {
        const child = childThreadId === null ? undefined : state.shell.threadsById[childThreadId];
        if (child) children[child.id] = child;
      }
      return children;
    }),
  );
  const showRawDelegationTools = useCockpitStore((state) => state.uiPrefs.showRawDelegationTools);
  // Production never sets the deprecated flag, so `toolGroupingMode` alone decides there.
  const toolGroupingMode = useCockpitStore((state) =>
    state.synapseNarrativeFocus === false ? "off" : state.toolGroupingMode,
  );
  const effectiveGroupingMode = showRawDelegationTools ? "off" : toolGroupingMode;
  const narrativeFocus = effectiveGroupingMode !== "off";
  const foldFinishedTurns = effectiveGroupingMode === "turns";
  const projectRoot = useCockpitStore((state) => {
    const proj = rootSession(state, threadId).projection;
    if (!proj) return null;
    return (
      proj.thread.worktreePath ??
      state.shell.projectsById[proj.thread.projectId]?.workspaceRoot ??
      null
    );
  });
  const loadOlderHistory = useCockpitStore((state) => state.loadOlderHistory);
  const expandDeferredWork = useCockpitStore((state) => state.expandDeferredWork);
  const setRunControlBarExpanded = useCockpitStore((state) => state.setRunControlBarExpanded);

  const lastScrollbarGutterRef = useRef<number | null>(null);
  const [visibleLimit, setVisibleLimit] = useState(LIVE_ROW_LIMIT);
  const [initialPosition] = useState(() => readThreadScrollPosition(threadId));
  const [revealed, setRevealed] = useState<{
    readonly restore: AttentionScrollRestore | undefined;
    readonly anchor?: ScrollAnchor;
  }>();
  const [attempts, setAttempts] = useState<{
    readonly restore: AttentionScrollRestore | undefined;
    readonly cursors: readonly string[];
  }>();
  const [pendingReveal, setPendingReveal] = useState<{
    readonly fromKey: string;
    readonly sawLoading: boolean;
  } | null>(null);
  const { expandedTools, onToolExpansion } = useToolExpansion();
  const [jumpRowKey, setJumpRowKey] = useState<string | null>(null);
  const [activeFindMatch, setActiveFindMatch] = useState<{
    readonly rowKey: string;
    readonly query: string;
  } | null>(null);
  const findRevealRowKey = findOpen ? (jumpRowKey ?? activeFindMatch?.rowKey ?? null) : null;
  const handleActiveMatchChange = useCallback((match: typeof activeFindMatch) => {
    setJumpRowKey(null);
    setActiveFindMatch(match);
  }, []);
  const changes = useThreadChanges(threadId);
  const boundaryKey = changes?.firstKey;
  const groupingStops = useMemo(() => {
    if (!boundaryKey) return expandedTools;
    const stops = new Set(expandedTools);
    stops.add("tool-group:" + boundaryKey);
    return stops;
  }, [boundaryKey, expandedTools]);
  const [toolGroups] = useState(
    () =>
      new WeakMap<
        WireOrchestrationV2ProjectedTurnItem,
        Extract<TimelineDisplayEntry, { kind: "tool_group" }>
      >(),
  );

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- prefetches the lazy Markdown renderer during browser idle time and cancels the schedule on unmount
  useEffect(scheduleWordsMarkdownPrefetch, []);

  const syncScrollbarGutter = useCallback((el: HTMLDivElement) => {
    const gutter = Math.max(0, (el.offsetWidth - el.clientWidth) / 2);
    if (lastScrollbarGutterRef.current === gutter) return;
    lastScrollbarGutterRef.current = gutter;
    const sidePadding = Math.max(0, BASE_STREAM_SIDE_PADDING_PX - gutter);
    el.style.paddingLeft = `${sidePadding}px`;
    el.style.paddingRight = `${sidePadding}px`;
  }, []);

  const visibleRows: ReadonlyArray<WireOrchestrationV2ProjectedTurnItem> =
    projection?.visibleTurnItems ?? [];
  const providerColorVar = resolveProviderVisualMeta(
    projection?.thread.modelSelection.instanceId ?? projection?.thread.providerInstanceId,
  ).colorVar;

  const [keepRuns] = useState(() =>
    createStableSelector<ReadonlyMap<string, WireOrchestrationV2Run>>(shallow),
  );
  const runsById = useMemo(
    () => keepRuns(new Map((projection?.runs ?? []).map((run) => [run.id, run]))),
    [keepRuns, projection?.runs],
  );

  const fleetWaves = useMemo(
    () => groupFleetAgentsByWave(fleetAgents, "all", childShellsById),
    [childShellsById, fleetAgents],
  );

  const delegationWaveLookups = useMemo(() => buildDelegationWaveLookups(fleetWaves), [fleetWaves]);

  const waveByTurnItemId = useMemo(() => {
    const byTurnItemId = new Map<string, FleetWaveGroup>();
    for (const wave of fleetWaves) {
      for (const agent of wave.agents) {
        if (agent.turnItemId !== null) {
          byTurnItemId.set(agent.turnItemId, wave);
        }
      }
    }
    return byTurnItemId;
  }, [fleetWaves]);

  const [selectLayout] = useState(createLayoutSelector);
  const layoutRows = useMemo(() => selectLayout(visibleRows), [selectLayout, visibleRows]);
  const planDeltaByKey = useMemo(() => {
    const deltas = new Map<string, string>();
    const lastStepsByPlanId = new Map<string, ReadonlyArray<WireOrchestrationV2PlanStep>>();
    for (const row of layoutRows) {
      if (row.item.type !== "todo_list") continue;
      const key = `${row.sourceThreadId}:${row.sourceItemId}`;
      const previousSteps = lastStepsByPlanId.get(row.item.planId);
      deltas.set(key, computePlanDeltaLabel(previousSteps, row.item.steps, t));
      lastStepsByPlanId.set(row.item.planId, row.item.steps);
    }
    return deltas;
  }, [layoutRows, t]);

  const narrationKeys = useMemo(() => classifyNarration(layoutRows), [layoutRows]);
  const [keepRecoveredKeys] = useState(() => createStableSelector<ReadonlySet<string>>(shallow));
  const recoveredFailureKeys = useMemo(
    () => keepRecoveredKeys(computeRecoveredFailureKeys(layoutRows, runsById)),
    [keepRecoveredKeys, layoutRows, runsById],
  );
  const language = useLanguage();
  const composerT = useT("composer");

  const [keepSwitchLabels] = useState(() =>
    createStableSelector<ReadonlyMap<string, string>>(shallow),
  );
  const { latestAnswerKey, providerSwitchLabelByKey } = useMemo(() => {
    let latest: string | null = null;
    const switchLabels = new Map<string, string>();
    let previousProviderKey: string | null = null;

    for (const row of layoutRows) {
      if (row.item.type !== "assistant_message") continue;
      const key = `${row.sourceThreadId}:${row.sourceItemId}`;
      if (narrationKeys.has(key)) continue;
      latest = key;
      const run = row.item.runId !== null ? runsById.get(row.item.runId) : undefined;
      if (!run) continue;
      const selection = run.modelSelection;
      const nextKey = `${selection.instanceId}:${selection.model}`;
      if (previousProviderKey !== null && previousProviderKey !== nextKey) {
        const modelLabel = localizeModelName(selection.model, language);
        const rawEffort = formatModelEffortLabel(null, selection.model, selection.options);
        const effortLabel = rawEffort ? localizeOptionLabel(rawEffort, composerT) : null;
        switchLabels.set(key, effortLabel ? `${modelLabel} · ${effortLabel}` : modelLabel);
      }
      previousProviderKey = nextKey;
    }

    return { latestAnswerKey: latest, providerSwitchLabelByKey: keepSwitchLabels(switchLabels) };
  }, [composerT, keepSwitchLabels, language, layoutRows, narrationKeys, runsById]);

  const [reuseEntries] = useState(createEntryReuse);
  const displayEntries = useMemo<ReadonlyArray<TimelineDisplayEntry>>(() => {
    const rawEntries: RawDisplayEntry[] = [];
    const waveEntryById = new Map<string, Extract<RawDisplayEntry, { kind: "wave" }>>();

    for (const row of layoutRows) {
      if (row.item.type === "subagent") {
        const wave =
          waveByTurnItemId.get(row.item.id) ??
          delegationWaveLookups.waveBySubagentId.get(row.item.subagentId) ??
          (row.item.childThreadId
            ? (delegationWaveLookups.waveByChildThreadId?.get(row.item.childThreadId) ??
              delegationWaveLookups.waveBySubagentId.get(row.item.childThreadId))
            : undefined);
        if (wave !== undefined) {
          const existing = waveEntryById.get(wave.waveId);
          if (existing !== undefined) {
            existing.memberKeys.push(row.sourceThreadId + ":" + row.sourceItemId);
            if (row.item.deferredWork !== undefined) {
              existing.deferredRows.push(row);
            }
            continue;
          }
          const waveEntry: Extract<RawDisplayEntry, { kind: "wave" }> = {
            kind: "wave",
            key: `wave:${wave.waveId}:${row.sourceThreadId}:${row.sourceItemId}`,
            row,
            wave,
            memberKeys: [row.sourceThreadId + ":" + row.sourceItemId],
            deferredRows: row.item.deferredWork !== undefined ? [row] : [],
            foldedDelegationTools: [],
          };
          waveEntryById.set(wave.waveId, waveEntry);
          rawEntries.push(waveEntry);
          continue;
        }
      }

      if (!showRawDelegationTools && row.item.type === "dynamic_tool") {
        const matchedWave = matchDelegationToolToWave(row.item, delegationWaveLookups);
        if (matchedWave !== null) {
          const existing = waveEntryById.get(matchedWave.waveId);
          if (existing !== undefined) {
            existing.memberKeys.push(row.sourceThreadId + ":" + row.sourceItemId);
            existing.foldedDelegationTools.push(row.item);
            if (row.item.deferredWork !== undefined) {
              existing.deferredRows.push(row);
            }
            continue;
          }
          const waveEntry: Extract<RawDisplayEntry, { kind: "wave" }> = {
            kind: "wave",
            key: `wave:${matchedWave.waveId}:${row.sourceThreadId}:${row.sourceItemId}`,
            row,
            wave: matchedWave,
            memberKeys: [row.sourceThreadId + ":" + row.sourceItemId],
            deferredRows: row.item.deferredWork !== undefined ? [row] : [],
            foldedDelegationTools: [row.item],
          };
          waveEntryById.set(matchedWave.waveId, waveEntry);
          rawEntries.push(waveEntry);
          continue;
        }
      }

      const key = `${row.sourceThreadId}:${row.sourceItemId}`;
      rawEntries.push({
        kind: "row",
        key,
        row,
        isNarration: narrationKeys.has(key),
        planDeltaLabel: planDeltaByKey.get(key),
      });
    }

    const makeToolGroup = (
      toolRun: ReadonlyArray<Extract<RawDisplayEntry, { kind: "row" }>>,
    ): Extract<TimelineDisplayEntry, { kind: "tool_group" }> => {
      const first = toolRun[0]!;
      const previous = toolGroups.get(first.row);
      const nextRows = toolRun.map((entry) => entry.row);
      const nextLabels = toolRun.map((entry) => entry.planDeltaLabel);
      const rows = previous && sameItems(previous.rows, nextRows) ? previous.rows : nextRows;
      const planDeltaLabels =
        previous && sameItems(previous.planDeltaLabels, nextLabels)
          ? previous.planDeltaLabels
          : nextLabels;
      if (previous?.rows === rows && previous.planDeltaLabels === planDeltaLabels) {
        return previous;
      }
      const group = {
        kind: "tool_group" as const,
        key: `tool-group:${first.key}`,
        rows,
        planDeltaLabels,
      };
      toolGroups.set(first.row, group);
      return group;
    };

    const grouped = groupToolRuns(
      rawEntries,
      (entry) =>
        !showRawDelegationTools &&
        entry.kind === "row" &&
        // Narrative focus keeps plans in the stream instead of inside a tool group.
        !(narrativeFocus && entry.row.item.type === "todo_list")
          ? entry.row
          : null,
      (run) => makeToolGroup(run as ReadonlyArray<Extract<RawDisplayEntry, { kind: "row" }>>),
      groupingStops,
      (entry) =>
        !showRawDelegationTools &&
        entry.kind === "row" &&
        entry.isNarration &&
        entry.row.item.type === "assistant_message"
          ? entry.row
          : null,
      recoveredFailureKeys,
    );
    const withLoneFolds = !narrativeFocus
      ? grouped
      : // Lone tool rows fold into the same summary chip a run of them gets; an expanded row stays open.
        grouped.map((entry) =>
          entry.kind === "row" && !groupingStops.has(entry.key) && isNarrativeFoldableRow(entry.row)
            ? makeToolGroup([entry])
            : entry,
        );
    return reuseEntries(
      foldFinishedTurns
        ? foldFinishedTurnsIntoLedgers(withLoneFolds, recoveredFailureKeys, runsById, groupingStops)
        : withLoneFolds,
    );
  }, [
    delegationWaveLookups,
    foldFinishedTurns,
    groupingStops,
    narrationKeys,
    narrativeFocus,
    planDeltaByKey,
    recoveredFailureKeys,
    reuseEntries,
    runsById,
    showRawDelegationTools,
    toolGroups,
    layoutRows,
    waveByTurnItemId,
  ]);

  const marker = useMemo(() => {
    if (!changes) return;
    const index = displayEntries.findIndex((entry) => entryContainsRowKey(entry, changes.firstKey));
    const entry = displayEntries[index];
    if (!entry) return;
    return {
      index,
      key: entry.key,
      node: <ReadingMarker key="change-marker" id={threadId} changes={changes} />,
    };
  }, [changes, displayEntries, threadId]);

  const firstRow = visibleRows[0];
  const lastRow = visibleRows.at(-1);
  const lastRowTextLength =
    lastRow?.item.type === "assistant_message" || lastRow?.item.type === "reasoning"
      ? lastRow.item.text.length
      : 0;
  const firstRowKey = firstRow ? `${firstRow.sourceThreadId}:${firstRow.sourceItemId}` : "";
  const contentSignature =
    projection === null
      ? ""
      : `${displayEntries.length}:${visibleRows.length}:${firstRowKey}:${lastRow?.sourceThreadId ?? ""}:${lastRow?.sourceItemId ?? ""}:${lastRow?.item.updatedAt ?? ""}:${lastRowTextLength}:${projection.updatedAt}`;

  const pendingRestore = scrollRestore?.key === threadId ? scrollRestore : undefined;
  const restoring = !revealed || (pendingRestore && revealed.restore !== pendingRestore);
  const position = pendingRestore?.position ?? initialPosition;
  const anchorKey =
    restoring && position?.followBottom === false ? position.anchor?.itemKey : undefined;
  const anchorIndex =
    anchorKey === undefined
      ? -1
      : displayEntries.findIndex((entry) => entryContainsRowKey(entry, anchorKey));
  const attempted = attempts && attempts.restore === pendingRestore ? attempts.cursors : [];
  const waitingForAnchor =
    projection !== null &&
    anchorKey !== undefined &&
    anchorIndex < 0 &&
    historyCursor !== null &&
    hasMoreHistory &&
    (loadingOlderHistory ||
      (attempted.length < RESTORE_PAGE_LIMIT && !attempted.includes(historyCursor)));

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- fetches one history page per cursor until the saved row appears or the user takes over
  useEffect(() => {
    if (!waitingForAnchor || historyCursor === null) return;
    const controller = new AbortController();
    queueMicrotask(() => {
      const current = rootSession(useCockpitStore.getState(), threadId);
      if (
        controller.signal.aborted ||
        current.threadId !== threadId ||
        current.historyCursor !== historyCursor
      ) {
        return;
      }
      setAttempts((previous) => ({
        restore: pendingRestore,
        cursors: [
          ...(previous && previous.restore === pendingRestore ? previous.cursors : []),
          historyCursor,
        ],
      }));
      if (!current.loadingOlderHistory)
        void loadOlderHistory(controller.signal, threadId).catch(() => undefined);
    });
    return () => controller.abort();
  }, [historyCursor, loadOlderHistory, pendingRestore, threadId, waitingForAnchor]);

  const cancelRestore = () => {
    setRevealed({ restore: pendingRestore });
    if (pendingRestore) consumeTimelineRestore(pendingRestore);
  };

  // Render the restored anchor before useFollowBottom positions the viewport.
  if (projection !== null && !waitingForAnchor && restoring) {
    const entry = displayEntries[anchorIndex];
    // An offset inside expanded output can be taller than the entire collapsed group.
    setRevealed({
      restore: pendingRestore,
      ...(entry && entry.key !== anchorKey && { anchor: { itemKey: entry.key, offsetPx: 0 } }),
    });
    if (anchorIndex >= 0 && anchorIndex < displayEntries.length - visibleLimit) {
      setVisibleLimit(displayEntries.length - anchorIndex);
    }
  }

  const windowStart = Math.max(0, displayEntries.length - visibleLimit);
  // Loaded history lands above the live window; widen it in the same render so prepended rows are not hidden.
  if (pendingReveal !== null) {
    if (firstRowKey !== pendingReveal.fromKey) {
      setPendingReveal(null);
      if (windowStart > 0) setVisibleLimit(displayEntries.length);
    } else if (loadingOlderHistory !== pendingReveal.sawLoading) {
      setPendingReveal(loadingOlderHistory ? { ...pendingReveal, sawLoading: true } : null);
    }
  }

  const nearTopRef = useRef<(atTop: boolean) => boolean>(() => false);
  const handleNearTop = useCallback((atTop: boolean) => nearTopRef.current(atTop), []);
  const follow = useFollowBottom({
    scopeKey: threadId,
    attentionScope: `timeline:${threadId}`,
    scrollRestore: pendingRestore,
    restoreAnchor: revealed?.anchor,
    onScrollRestored: consumeTimelineRestore,
    contentSignature,
    topSignature: `${firstRowKey}:${visibleLimit}`,
    ready: projection !== null && !waitingForAnchor,
    onCancelRestore: waitingForAnchor ? cancelRestore : undefined,
    readPersistedScroll: readThreadScrollPosition,
    onPersistScroll: persistThreadScrollPosition,
    onMeasure: syncScrollbarGutter,
    onNearTop: handleNearTop,
  });

  const { jumpToLatest } = follow;
  const readingFollow = {
    ...follow,
    jumpToLatest: () => {
      jumpToLatest();
      setVisibleLimit(LIVE_ROW_LIMIT);
    },
  };

  // Sliding the live window while reading can evict the anchor before scroll compensation runs.
  const [readingStart, setReadingStart] = useState<number | null>(null);
  const heldStart = follow.showJumpLatest
    ? Math.min(readingStart ?? windowStart, windowStart)
    : null;
  if (heldStart !== readingStart) setReadingStart(heldStart);
  const hiddenCount = heldStart ?? windowStart;
  const { scrollerRef, contentRef, handleScroll, handleKeyDown, captureScrollBaseline } = follow;
  useReadingBoundary(
    threadId,
    visibleRows,
    scrollerRef,
    projection !== null && !waitingForAnchor,
    follow.showJumpLatest,
    changes,
  );

  const handleShowEarlier = useCallback(() => {
    if (hiddenCount === 0 || scrollerRef.current === null) return;
    captureScrollBaseline();
    startTransition(() => {
      setVisibleLimit((limit) =>
        Math.max(limit, displayEntries.length - hiddenCount + LIVE_ROW_LIMIT),
      );
    });
  }, [captureScrollBaseline, displayEntries.length, hiddenCount, scrollerRef]);

  const handleLoadOlder = useCallback(() => {
    setPendingReveal({ fromKey: firstRowKey, sawLoading: false });
    captureScrollBaseline();
    void loadOlderHistory(undefined, threadId).catch(() => undefined);
  }, [captureScrollBaseline, firstRowKey, loadOlderHistory, threadId]);

  const loadNearTop = useCallback(
    (atTop: boolean) => {
      if (hiddenCount > 0) {
        if (atTop) handleShowEarlier();
        return false;
      }
      const session = rootSession(useCockpitStore.getState(), threadId);
      // Find keeps its matches still, and after a failure only the button tries again.
      if (
        findOpen ||
        session.threadId !== threadId ||
        session.error !== null ||
        !session.hasMoreHistory ||
        session.historyCursor === null ||
        session.loadingOlderHistory
      ) {
        return false;
      }
      handleLoadOlder();
      return true;
    },
    [findOpen, handleLoadOlder, handleShowEarlier, hiddenCount, threadId],
  );

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- keeps the stable onNearTop callback pointed at the latest history handler
  useLayoutEffect(() => {
    nearTopRef.current = loadNearTop;
  }, [loadNearTop]);

  const handleExpandDeferredWork = useCallback(
    (cursor: string, sourceItemId: string) => {
      void expandDeferredWork(cursor, sourceItemId, threadId).catch(() => undefined);
    },
    [expandDeferredWork, threadId],
  );

  // The Synaptic plan strip and the run control bar both expand from this flag, so jumps work in either.
  const handleJumpToPlan = useCallback(() => {
    const current = rootSession(useCockpitStore.getState(), threadId).projection;
    if (selectStickyTodoPlan(current) !== null) setRunControlBarExpanded(threadId, true);
  }, [setRunControlBarExpanded, threadId]);

  const effectiveRightColumnVisible = rightColumnVisible ?? fleetVisible;
  // The parent rebuilds its targets on every shell update; equal ones must not reach each reply.
  const [keepTargets] = useState(() => createStableSelector(sameQuoteTargets));
  const stableTargets = useMemo(
    () => keepTargets(quoteTargets ?? EMPTY_QUOTE_TARGETS),
    [keepTargets, quoteTargets],
  );
  const quoteContext = useMemo<QuoteIntoContextValue | null>(
    () =>
      stableTargets.length > 0 && onQuoteTarget !== undefined
        ? { sourceThreadId: threadId, targets: stableTargets, onQuoteTarget }
        : null,
    [onQuoteTarget, stableTargets, threadId],
  );
  const replyContext = useMemo<QuoteInReplyContextValue | null>(
    () => (onQuoteTarget === undefined ? null : { threadId, onQuoteTarget }),
    [onQuoteTarget, threadId],
  );

  const resolveRowProviderColorVar = useCallback(
    (row: WireOrchestrationV2ProjectedTurnItem): string => {
      const run = row.item.runId !== null ? runsById.get(row.item.runId) : undefined;
      if (run) {
        return resolveProviderVisualMeta(run.modelSelection.instanceId).colorVar;
      }
      return providerColorVar;
    },
    [providerColorVar, runsById],
  );

  const renderNonLedgerEntry = useCallback(
    (
      entry: Exclude<TimelineDisplayEntry, { kind: "turn_ledger" }>,
      spacingClass: string,
      focusedRowKey: string | null = null,
    ): ReactNode => {
      if (entry.kind === "wave") {
        return (
          <div
            key={entry.key}
            data-scroll-anchor={entry.key}
            className={`timeline-item space-y-1.5 ${spacingClass}`.trim()}
          >
            <PanelErrorBoundary panelName={t("Delegation Wave")} inline={true}>
              <Suspense fallback={null}>
                <DelegationWaveCard
                  threadId={threadId}
                  wave={entry.wave}
                  fleetVisible={effectiveRightColumnVisible}
                  foldedDelegationTools={entry.foldedDelegationTools}
                />
              </Suspense>
            </PanelErrorBoundary>
            {entry.deferredRows.map((deferredRow) => {
              const deferred = deferredRow.item.deferredWork;
              if (deferred === undefined) return null;
              const loadingDeferred = loadingDeferredWorkCursors[deferred.cursor] === true;
              return (
                <DeferredWorkDivider
                  key={`deferred:${deferredRow.sourceThreadId}:${deferredRow.sourceItemId}`}
                  itemCount={deferred.itemCount}
                  loading={loadingDeferred}
                  onExpand={() =>
                    handleExpandDeferredWork(deferred.cursor, deferredRow.sourceItemId)
                  }
                />
              );
            })}
          </div>
        );
      }

      if (entry.kind === "tool_group") {
        const updatedAt = entry.rows.reduce(
          (newest, { item }) => (item.updatedAt > newest ? item.updatedAt : newest),
          "",
        );
        const groupMatchesFocus =
          focusedRowKey !== null &&
          entry.rows.some((r) => `${r.sourceThreadId}:${r.sourceItemId}` === focusedRowKey);
        return (
          <PanelErrorBoundary
            key={entry.key}
            panelName={t("Tool group")}
            inline={true}
            resetKey={updatedAt}
          >
            <WorkLogGroupRow
              threadId={threadId}
              anchorKey={entry.key}
              onToolExpansion={onToolExpansion}
              rows={entry.rows}
              projectRoot={projectRoot}
              providerColorVar={resolveRowProviderColorVar(entry.rows[0]!)}
              planDeltaLabels={entry.planDeltaLabels}
              recoveredFailureKeys={recoveredFailureKeys}
              forceExpanded={groupMatchesFocus}
              spacingClass={spacingClass}
              onJumpToPlan={handleJumpToPlan}
              onOpenImage={onOpenImage}
              onForwardedShortcut={onForwardedShortcut}
            />
          </PanelErrorBoundary>
        );
      }

      const { row, isNarration } = entry;
      const deferred = row.item.deferredWork;
      const loadingDeferred =
        deferred !== undefined && loadingDeferredWorkCursors[deferred.cursor] === true;
      const workedDuration =
        row.item.type === "assistant_message" && !isNarration
          ? formatWorkedDuration(
              row.item,
              row.item.runId !== null ? (runsById.get(row.item.runId) ?? null) : null,
              t,
            )
          : null;

      return (
        <PanelErrorBoundary
          key={entry.key}
          panelName={t("Message")}
          inline={true}
          resetKey={row.item.updatedAt}
        >
          <TimelineRow
            threadId={threadId}
            anchorKey={entry.key}
            onToolExpansion={onToolExpansion}
            row={row}
            projectRoot={projectRoot}
            providerColorVar={resolveRowProviderColorVar(row)}
            providerSwitchLabel={providerSwitchLabelByKey.get(entry.key) ?? null}
            reveal={entry.key === focusedRowKey}
            isLatestAnswer={entry.key === latestAnswerKey}
            recoveredFailure={recoveredFailureKeys.has(entry.key)}
            showRawDelegationTools={showRawDelegationTools}
            isNarration={isNarration}
            workedDuration={workedDuration}
            planDeltaLabel={entry.planDeltaLabel}
            spacingClass={spacingClass}
            loadingDeferred={loadingDeferred}
            onJumpToPlan={handleJumpToPlan}
            onExpandDeferredWork={handleExpandDeferredWork}
            onOpenImage={onOpenImage}
            onForwardedShortcut={onForwardedShortcut}
          />
        </PanelErrorBoundary>
      );
    },
    [
      effectiveRightColumnVisible,
      onToolExpansion,
      handleExpandDeferredWork,
      handleJumpToPlan,
      latestAnswerKey,
      loadingDeferredWorkCursors,
      onForwardedShortcut,
      onOpenImage,
      projectRoot,
      providerSwitchLabelByKey,
      recoveredFailureKeys,
      resolveRowProviderColorVar,
      runsById,
      showRawDelegationTools,
      t,
      threadId,
    ],
  );

  const renderLedgerChild = useCallback(
    (
      child: Exclude<TimelineDisplayEntry, { kind: "turn_ledger" }>,
      childSpacing: string,
      focusedRowKey: string | null,
    ) => renderNonLedgerEntry(child, childSpacing, findRevealRowKey ?? focusedRowKey),
    [findRevealRowKey, renderNonLedgerEntry],
  );

  const renderEntry = useCallback(
    (entry: TimelineDisplayEntry, spacingClass: string): ReactNode => {
      if (entry.kind === "turn_ledger") {
        const ledgerMatchesFind =
          findRevealRowKey !== null && entryContainsRowKey(entry, findRevealRowKey);
        return (
          <PanelErrorBoundary key={entry.key} panelName={t("Turn summary")} inline={true}>
            <TurnLedgerRow
              anchorKey={entry.key}
              entry={entry}
              onToolExpansion={onToolExpansion}
              recoveredFailureKeys={recoveredFailureKeys}
              forceExpanded={ledgerMatchesFind}
              spacingClass={spacingClass}
              renderChildEntry={renderLedgerChild}
            />
          </PanelErrorBoundary>
        );
      }
      return renderNonLedgerEntry(entry, spacingClass, findRevealRowKey);
    },
    [
      findRevealRowKey,
      onToolExpansion,
      recoveredFailureKeys,
      renderLedgerChild,
      renderNonLedgerEntry,
      t,
    ],
  );

  const scrollToRowKey = useCallback(
    (rowKey: string, focusRow = false) => {
      const container = contentRef.current;
      if (!container) return;
      const directEl = findAnchorElement(container, rowKey);
      const targetEl =
        directEl ??
        (() => {
          const containing = displayEntries.find((entry) => entryContainsRowKey(entry, rowKey));
          return containing ? findAnchorElement(container, containing.key) : null;
        })();
      if (!targetEl) return;
      targetEl.scrollIntoView?.({ block: "center" });
      if (focusRow && targetEl instanceof HTMLElement) {
        targetEl.focus({ preventScroll: true });
      }
    },
    [contentRef, displayEntries],
  );

  const findJumpRafRef = useRef<number | null>(null);
  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- cancels a pending browser requestAnimationFrame handle on unmount
  useEffect(
    () => () => {
      if (findJumpRafRef.current !== null) {
        cancelAnimationFrame(findJumpRafRef.current);
        findJumpRafRef.current = null;
      }
    },
    [],
  );

  const handleFindJumpToRow = useCallback(
    (rowKey: string) => {
      const entryIndex = displayEntries.findIndex((entry) => entryContainsRowKey(entry, rowKey));
      if (entryIndex >= 0 && entryIndex < displayEntries.length - visibleLimit) {
        setVisibleLimit(displayEntries.length - entryIndex);
      }
      setJumpRowKey(rowKey);
      if (findJumpRafRef.current !== null) {
        cancelAnimationFrame(findJumpRafRef.current);
      }
      findJumpRafRef.current = requestAnimationFrame(() => {
        findJumpRafRef.current = null;
        scrollToRowKey(rowKey, false);
      });
    },
    [displayEntries, scrollToRowKey, visibleLimit],
  );

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- applies non-invasive CSS Custom Highlight API + row outline attribute for active in-pane Find match without re-rendering settled batches
  useLayoutEffect(() => {
    const container = contentRef.current;
    if (!container || activeFindMatch === null) return;

    const containing = displayEntries.find((entry) =>
      entryContainsRowKey(entry, activeFindMatch.rowKey),
    );
    const rowEl =
      findAnchorElement(container, activeFindMatch.rowKey) ??
      (containing ? findAnchorElement(container, containing.key) : null);
    if (!rowEl) return;

    rowEl.setAttribute("data-find-active", "true");

    if (activeFindMatch.query.length > 0) {
      const needle = activeFindMatch.query.toLowerCase();
      const ranges: Range[] = [];
      const walker = document.createTreeWalker(rowEl, NodeFilter.SHOW_TEXT);
      let node = walker.nextNode();
      while (node !== null && ranges.length < 64) {
        const text = node.textContent ?? "";
        const lower = text.toLowerCase();
        let pos = lower.indexOf(needle);
        // Case conversion can expand one UTF-16 unit into several (İ becomes i + combining dot).
        const offsets: number[] = [];
        if (pos !== -1 && lower.length !== text.length) {
          for (let i = 0; i < text.length; i++) {
            const width = text.charAt(i).toLowerCase().length;
            for (let j = 0; j < width; j++) offsets.push(i);
          }
        }
        while (pos !== -1 && ranges.length < 64) {
          const last = pos + needle.length - 1;
          const start = offsets[pos] ?? pos;
          const end = (offsets[last] ?? last) + 1;
          if (start < end && end <= text.length) {
            const range = document.createRange();
            range.setStart(node, start);
            range.setEnd(node, end);
            ranges.push(range);
          }
          pos = lower.indexOf(needle, last + 1);
        }
        node = walker.nextNode();
      }
      publishPaneFindRanges(container, ranges);
    }

    return () => {
      rowEl.removeAttribute("data-find-active");
      publishPaneFindRanges(container, []);
    };
  }, [activeFindMatch, contentRef, displayEntries]);

  const promptJumpRafRef = useRef<number | null>(null);
  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- cancels any pending Alt+Up/Down focus jump on unmount
  useEffect(
    () => () => {
      if (promptJumpRafRef.current !== null) {
        cancelAnimationFrame(promptJumpRafRef.current);
        promptJumpRafRef.current = null;
      }
    },
    [],
  );

  // Alt+Up / Alt+Down steps cleanly prompt-to-prompt inside the focused timeline.
  const handleTimelineKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (
        event.altKey &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.shiftKey &&
        (event.key === "ArrowUp" || event.key === "ArrowDown")
      ) {
        const scroller = scrollerRef.current;
        const container = contentRef.current;
        if (!scroller || !container) return;
        const userKeys = displayEntries
          .filter((entry) => entry.kind === "row" && entry.row.item.type === "user_message")
          .map((entry) => entry.key);
        if (userKeys.length === 0) return;

        event.preventDefault();
        event.stopPropagation();

        const up = event.key === "ArrowUp";
        const focused = document.activeElement?.closest<HTMLElement>("[data-scroll-anchor]");
        const index = userKeys.indexOf(focused?.dataset.scrollAnchor ?? "");
        let targetKey: string | undefined;
        if (index >= 0 && focused && container.contains(focused)) {
          targetKey = userKeys[index + (up ? -1 : 1)] ?? userKeys[index];
        } else {
          const top = scroller.getBoundingClientRect().top + 16;
          const mounted = container.querySelectorAll<HTMLElement>(
            '[data-scroll-anchor][tabindex="-1"]',
          );
          for (const el of mounted) {
            const offset = el.getBoundingClientRect().top - top;
            if (up ? offset < -4 : offset > 8) {
              targetKey = el.dataset.scrollAnchor;
              if (!up) break;
            }
          }
          targetKey ??= up ? userKeys[0] : userKeys.at(-1);
        }

        if (targetKey) {
          const entryIndex = displayEntries.findIndex((entry) => entry.key === targetKey);
          if (entryIndex >= 0 && entryIndex < displayEntries.length - visibleLimit) {
            setVisibleLimit(displayEntries.length - entryIndex);
          }
          if (promptJumpRafRef.current !== null) {
            cancelAnimationFrame(promptJumpRafRef.current);
          }
          promptJumpRafRef.current = requestAnimationFrame(() => {
            promptJumpRafRef.current = null;
            const active = document.activeElement;
            const shouldFocus =
              active === null ||
              active === document.body ||
              Boolean(scrollerRef.current?.contains(active));
            scrollToRowKey(targetKey!, shouldFocus);
          });
        }
        return;
      }
      handleKeyDown(event);
    },
    [contentRef, displayEntries, handleKeyDown, scrollToRowKey, scrollerRef, visibleLimit],
  );

  // Stable ordinal boundaries keep settled batches mounted when the live tail grows or history is prepended.
  const batches = useMemo(() => {
    const batches: Array<{ key: string; entries: TimelineDisplayEntry[]; firstSpacing: string }> =
      [];
    const occurrences = new Map<string, number>();
    let currentBucket: string | undefined;
    for (let index = hiddenCount; index < displayEntries.length; index += 1) {
      const entry = displayEntries[index]!;
      const row = firstRowOfEntry(entry);
      const bucket = `${row.sourceThreadId}:${Math.floor(row.item.ordinal / ROW_BATCH_SIZE)}`;
      if (bucket !== currentBucket) {
        const occurrence = occurrences.get(bucket) ?? 0;
        occurrences.set(bucket, occurrence + 1);
        currentBucket = bucket;
        batches.push({
          key: `${bucket}:${occurrence}`,
          entries: [],
          firstSpacing: resolveSpacingClass(
            entry,
            index === hiddenCount ? undefined : displayEntries[index - 1],
          ),
        });
      }
      batches.at(-1)!.entries.push(entry);
    }
    return batches;
  }, [displayEntries, hiddenCount]);

  return (
    <QuoteInReplyContext.Provider value={replyContext}>
      <QuoteIntoContext.Provider value={quoteContext}>
        <div
          data-thread-timeline=""
          className="relative flex min-h-[min(160px,28vh)] flex-1 flex-col"
        >
          {findOpen && onCloseFind ? (
            <Suspense fallback={null}>
              <TimelineFindBar
                rows={visibleRows}
                focusNonce={findFocusNonce}
                hasMoreHistory={hasMoreHistory}
                loadingOlderHistory={loadingOlderHistory}
                onLoadOlderHistory={handleLoadOlder}
                onJumpToRow={handleFindJumpToRow}
                onActiveMatchChange={handleActiveMatchChange}
                onOpenAllThreadsSearch={onOpenAllThreadsSearch}
                onClose={() => {
                  setActiveFindMatch(null);
                  setJumpRowKey(null);
                  onCloseFind();
                }}
              />
            </Suspense>
          ) : null}
          <div
            ref={scrollerRef}
            onScroll={handleScroll}
            onKeyDown={handleTimelineKeyDown}
            tabIndex={0}
            role="region"
            aria-label={t("Thread history")}
            className="timeline-scroller min-h-0 flex-1 overflow-x-hidden overflow-y-auto scrollbar-gutter-both px-4 pt-4 pb-10"
          >
            <div ref={contentRef} className="mx-auto w-full max-w-[var(--stream-measure)]">
              {hasMoreHistory && hiddenCount === 0 ? (
                <div className="flex justify-center pb-3">
                  <button
                    type="button"
                    disabled={loadingOlderHistory}
                    onClick={handleLoadOlder}
                    className="inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-[var(--hairline-strong)] bg-[var(--surface-panel)] px-3 py-1 text-xs text-[var(--ink-secondary)] hover:border-[var(--ink-secondary)] hover:text-[var(--ink-primary)] disabled:opacity-50"
                  >
                    <History className="h-3.5 w-3.5" />
                    {loadingOlderHistory
                      ? t("Loading earlier history...")
                      : t("Load earlier history")}
                  </button>
                </div>
              ) : null}

              {hiddenCount > 0 ? (
                <div className="flex justify-center pb-3">
                  <button
                    type="button"
                    onClick={handleShowEarlier}
                    className="inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-[var(--hairline-strong)] bg-[var(--surface-panel)] px-3 py-1 text-xs text-[var(--ink-secondary)] hover:border-[var(--ink-secondary)] hover:text-[var(--ink-primary)]"
                  >
                    <History className="h-3.5 w-3.5" />
                    {t(
                      hiddenCount === 1
                        ? "Show earlier {count} item"
                        : "Show earlier {count} items",
                      {
                        count: hiddenCount,
                      },
                    )}
                  </button>
                </div>
              ) : null}

              {activeThreadError ? (
                <div
                  role="alert"
                  className="rounded-[var(--radius-card)] border border-[var(--status-failed)]/30 border-l-2 border-l-[var(--status-failed)] bg-[var(--status-failed-surface)]/40 px-3 py-2 text-xs break-words text-[var(--status-failed)]"
                >
                  {activeThreadError}
                </div>
              ) : null}
              {projection === null ? (
                activeThreadError ? null : (
                  <p role="status" className="py-6 text-center text-xs text-[var(--ink-muted)]">
                    {t("Synchronizing thread stream...")}
                  </p>
                )
              ) : visibleRows.length === 0 ? (
                <p className="py-6 text-center text-xs text-[var(--ink-muted)]">
                  {t("No messages on this thread yet. Send a prompt below to start.")}
                </p>
              ) : (
                batches.map(({ key, entries, firstSpacing }) => (
                  <TimelineRowBatch
                    key={key}
                    entries={entries}
                    marker={
                      marker && entries.some((entry) => entry.key === marker.key)
                        ? marker
                        : undefined
                    }
                    liveTail={
                      layoutRows !== visibleRows && entries === batches.at(-1)?.entries
                        ? lastRow
                        : undefined
                    }
                    firstSpacing={firstSpacing}
                    renderEntry={renderEntry}
                  />
                ))
              )}
            </div>
          </div>

          {projection !== null && !waitingForAnchor ? (
            <ReadingControls changes={marker ? changes : null} follow={readingFollow} />
          ) : null}
        </div>
      </QuoteIntoContext.Provider>
    </QuoteInReplyContext.Provider>
  );
});
