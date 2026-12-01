import type {
  WireChatAttachment,
  WireComposerContextRecord,
  WireOrchestrationV2AssistantMessageTurnItem,
  WireOrchestrationV2DynamicToolTurnItem,
  WireOrchestrationV2PlanStep,
  WireOrchestrationV2ProjectedTurnItem,
  WireOrchestrationV2Run,
  WireOrchestrationV2UserMessageTurnItem,
} from "@hobotnica/contracts/cockpitWireTypes";
import {
  ArrowDown,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  FileDiff,
  Globe,
  History,
  Layers,
  Paperclip,
  Search,
  Terminal,
  Wrench,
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
  type ReactNode,
} from "react";

import {
  extractHtmlRenderMeta,
  extractSentMessage,
  formatRelativeAge,
  type ForwardedShortcutEvent,
  type LightboxImage,
} from "../state/cockpitHelpers.ts";
import { useCockpitStore, type AttentionScrollRestore } from "../state/cockpitStore.ts";
import { formatDurationMs, formatElapsedDuration } from "../state/elapsedTimer.ts";
import {
  buildDelegationWaveLookups,
  groupFleetAgentsByWave,
  isCapabilitiesLookupToolItem,
  matchDelegationToolToWave,
  selectThreadFleet,
  type FleetWaveGroup,
} from "../state/fleetReducer.ts";
import { resolveProviderVisualMeta } from "../state/providerOptions.ts";
import { selectStickyTodoPlan } from "../state/threadSync.ts";
import { useFollowBottom, type PersistedScrollPosition } from "../state/useFollowBottom.ts";
import { CommandRow } from "./CommandRow.tsx";
import { MarkdownContent, scheduleWordsMarkdownPrefetch } from "./MarkdownContent.tsx";
import { PanelErrorBoundary, retryableLazy } from "./PanelErrorBoundary.tsx";

const DelegationWaveCard = retryableLazy(() =>
  import("./DelegationWaveCard.tsx").then((mod) => ({ default: mod.DelegationWaveCard })),
);

const RunControlBar = retryableLazy(() =>
  import("./RunControlBar.tsx").then((mod) => ({ default: mod.RunControlBar })),
);

const LIVE_ROW_LIMIT = 600;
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
  return `Worked ${formatElapsedDuration(startMs, endMs)}`;
}

function truncatePlanSnippet(text: string, maxChars = 28): string {
  const cleaned = text.trim().replace(/\s+/gu, " ");
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, maxChars - 1)}…`;
}

function computePlanDeltaLabel(
  previousSteps: ReadonlyArray<WireOrchestrationV2PlanStep> | undefined,
  nextSteps: ReadonlyArray<WireOrchestrationV2PlanStep>,
): string {
  if (previousSteps === undefined) {
    return `Plan created · ${nextSteps.length} ${nextSteps.length === 1 ? "step" : "steps"}`;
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
    return `Plan · ✕ ${truncatePlanSnippet(newlyFailed[0]!.text)}`;
  }
  if (newlyCompleted.length > 0 && newlyRunning.length > 0) {
    return `Plan · ✓ ${truncatePlanSnippet(newlyCompleted[0]!.text)} → ◉ ${truncatePlanSnippet(newlyRunning[0]!.text)}`;
  }
  if (newlyCompleted.length > 0) {
    const allDone =
      nextSteps.length > 0 &&
      nextSteps.every((step) => step.status === "completed" || step.status === "skipped");
    if (allDone) {
      return `Plan completed · ${nextSteps.length}/${nextSteps.length}`;
    }
    return `Plan · ✓ ${truncatePlanSnippet(newlyCompleted[0]!.text)}`;
  }
  if (newlyRunning.length > 0) {
    return `Plan · ◉ ${truncatePlanSnippet(newlyRunning[0]!.text)}`;
  }
  return `Plan updated · ${nextSteps.length} ${nextSteps.length === 1 ? "step" : "steps"}`;
}

const MessageAttachments = memo(function MessageAttachments({
  attachments,
  onOpenImage,
  className,
}: {
  readonly attachments: ReadonlyArray<WireChatAttachment>;
  readonly onOpenImage: (images: ReadonlyArray<LightboxImage>, index: number) => void;
  readonly className?: string | undefined;
}) {
  const mintAssetUrl = useCockpitStore((state) => state.mintAssetUrl);
  const [urlsById, setUrlsById] = useState<Readonly<Record<string, string>>>({});

  const imageAttachments = useMemo(
    () => attachments.filter((attachment) => attachment.type === "image"),
    [attachments],
  );

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- mints inline asset URLs for all image attachments in a message so lightbox receives full gallery
  useEffect(() => {
    if (imageAttachments.length === 0) return;
    let cancelled = false;
    for (const attachment of imageAttachments) {
      void mintAssetUrl({
        resource: {
          _tag: "attachment",
          attachmentId: attachment.id,
          fileName: attachment.name,
          mimeType: attachment.mimeType,
          disposition: "inline",
        },
      })
        .then((res) => {
          if (cancelled) return;
          setUrlsById((prev) =>
            prev[attachment.id] === res.relativeUrl
              ? prev
              : { ...prev, [attachment.id]: res.relativeUrl },
          );
        })
        .catch(() => undefined);
    }
    return () => {
      cancelled = true;
    };
  }, [imageAttachments, mintAssetUrl]);

  const handleOpenImageAttachment = (clickedId: string) => {
    const gallery: LightboxImage[] = [];
    let targetIndex = 0;
    for (const att of imageAttachments) {
      const src = urlsById[att.id];
      if (!src) continue;
      if (att.id === clickedId) {
        targetIndex = gallery.length;
      }
      gallery.push({ src, name: att.name });
    }
    if (gallery.length > 0) {
      onOpenImage(gallery, targetIndex);
    }
  };

  return (
    <div className={className ?? "flex flex-wrap gap-2"}>
      {attachments.map((attachment) => {
        const imageUrl = attachment.type === "image" ? urlsById[attachment.id] : undefined;
        if (attachment.type === "image" && imageUrl !== undefined) {
          return (
            <button
              key={attachment.id}
              type="button"
              onClick={() => handleOpenImageAttachment(attachment.id)}
              className="cursor-pointer overflow-hidden rounded-[var(--radius-control)] border border-[var(--hairline-strong)] bg-[var(--surface-rail)] hover:border-[var(--ink-secondary)]"
            >
              <img
                src={imageUrl}
                alt={attachment.name}
                className="h-20 w-24 object-cover"
                loading="lazy"
              />
            </button>
          );
        }
        return (
          <span
            key={attachment.id}
            className="inline-flex items-center gap-1 rounded-[var(--radius-control)] border border-[var(--hairline-subtle)] bg-[var(--surface-rail)] px-2 py-1 font-mono text-2xs text-[var(--ink-secondary)]"
          >
            <Paperclip className="h-3 w-3" />
            <span className="max-w-[180px] truncate">{attachment.name}</span>
          </span>
        );
      })}
    </div>
  );
});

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

function RelativeAgeBadge({
  iso,
  relativeAge,
}: {
  readonly iso: string;
  readonly relativeAge: string;
}) {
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
}

const UserMessageRow = memo(function UserMessageRow({
  item,
  onOpenImage,
}: {
  readonly item: WireOrchestrationV2UserMessageTurnItem;
  readonly onOpenImage: (images: ReadonlyArray<LightboxImage>, index: number) => void;
}) {
  const selectThread = useCockpitStore((state) => state.selectThread);
  const senderThreadId = item.linkedSender?.threadId ?? item.senderThreadId ?? null;
  const senderTitleFromStore = useCockpitStore((state) =>
    senderThreadId ? (state.shell.threadsById[senderThreadId]?.title ?? null) : null,
  );
  const senderTitle = item.linkedSender?.title ?? senderTitleFromStore;

  const isSteer = item.inputIntent === "steer" || item.inputIntent === "promoted_queued_to_steer";
  const hasProvenanceChips =
    isSteer ||
    Boolean(item.freshContext) ||
    Boolean(item.scheduledTaskId) ||
    senderThreadId !== null ||
    Boolean(item.workflowScript) ||
    item.modelSwitch !== undefined;
  const relativeAge = formatRelativeAge(item.updatedAt);

  const lineCount = useMemo(() => item.text.split("\n").length, [item.text]);
  const heuristicLongPrompt =
    item.text.length > USER_MESSAGE_COLLAPSE_CHAR_THRESHOLD ||
    lineCount > USER_MESSAGE_COLLAPSE_LINE_THRESHOLD;

  const textRef = useRef<HTMLDivElement | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [isOverflowing, setIsOverflowing] = useState(heuristicLongPrompt);
  const [hiddenLines, setHiddenLines] = useState(() => Math.max(1, lineCount - 8));
  const [copied, setCopied] = useState(false);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- clears pending copy confirmation timer on unmount
  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- measures real prompt DOM overflow height while falling back deterministically when layout metrics are zero
  useLayoutEffect(() => {
    const el = textRef.current;
    if (!el || item.text.length === 0) return;
    if (el.scrollHeight > 0) {
      const overflows = el.scrollHeight > USER_MESSAGE_COLLAPSE_MAX_PX;
      setIsOverflowing(overflows);
      if (overflows) {
        const extraPx = el.scrollHeight - USER_MESSAGE_COLLAPSE_MAX_PX;
        setHiddenLines(Math.max(1, Math.round(extraPx / USER_MESSAGE_LINE_HEIGHT_PX)));
      }
    } else {
      setIsOverflowing(heuristicLongPrompt);
      setHiddenLines(Math.max(1, lineCount - 8));
    }
  }, [heuristicLongPrompt, item.text.length, lineCount]);

  const handleCopy = () => {
    void globalThis.navigator?.clipboard?.writeText(item.text).then(() => {
      setCopied(true);
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = setTimeout(() => {
        copyTimerRef.current = null;
        setCopied(false);
      }, 1_500);
    });
  };

  const contextRecords = item.context?.records ?? [];

  return (
    <div data-message-role="user" data-message-item-id={item.id} className="group flex flex-col">
      <div className="relative rounded-[var(--radius-card)] border border-[var(--hairline-subtle)] bg-[var(--surface-panel)] py-2.5 pr-3.5 pl-8 text-sm leading-[22px] text-[var(--ink-primary)] shadow-[var(--edge-light)]">
        <span
          aria-hidden="true"
          className="pointer-events-none absolute top-2.5 left-3 select-none font-mono text-sm leading-[22px] text-[var(--ink-muted)]"
        >
          ›
        </span>

        {item.text ? (
          <div>
            <div
              className={
                isOverflowing && !expanded ? "relative max-h-44 overflow-hidden" : undefined
              }
            >
              <div
                ref={textRef}
                className="whitespace-pre-wrap break-words text-sm leading-[22px] text-[var(--ink-primary)]"
              >
                {item.text}
              </div>
              {isOverflowing && !expanded ? (
                <div
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-x-0 bottom-0 h-12 bg-gradient-to-t from-[var(--surface-panel)] to-transparent"
                />
              ) : null}
            </div>
            {isOverflowing ? (
              <button
                type="button"
                aria-expanded={expanded}
                onClick={() => setExpanded((prev) => !prev)}
                className="mt-1.5 inline-flex cursor-pointer items-center text-xs font-medium text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
              >
                {expanded
                  ? "Show less"
                  : `Show full message (+${hiddenLines} ${hiddenLines === 1 ? "line" : "lines"})`}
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
            <span className="rounded-[var(--radius-chip)] bg-[var(--surface-subtle)] px-1.5 py-0.5 font-mono text-2xs text-[var(--ink-secondary)]">
              steer
            </span>
          ) : null}
          {item.freshContext ? (
            <span className="rounded-[var(--radius-chip)] bg-[var(--surface-subtle)] px-1.5 py-0.5 font-mono text-2xs text-[var(--ink-secondary)]">
              fresh context
            </span>
          ) : null}
          {item.scheduledTaskId ? (
            <span className="rounded-[var(--radius-chip)] bg-[var(--surface-subtle)] px-1.5 py-0.5 font-mono text-2xs text-[var(--ink-secondary)]">
              scheduled
            </span>
          ) : null}
          {senderThreadId !== null ? (
            <button
              type="button"
              onClick={() => selectThread(senderThreadId)}
              className="cursor-pointer rounded-[var(--radius-chip)] bg-[var(--surface-subtle)] px-1.5 py-0.5 font-mono text-2xs text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
            >
              from {senderTitle || "thread"}
            </button>
          ) : null}
          {item.workflowScript ? (
            <span className="rounded-[var(--radius-chip)] bg-[var(--surface-subtle)] px-1.5 py-0.5 font-mono text-2xs text-[var(--ink-secondary)]">
              workflow
            </span>
          ) : null}
          {item.modelSwitch ? (
            <span className="rounded-[var(--radius-chip)] bg-[var(--surface-subtle)] px-1.5 py-0.5 font-mono text-2xs text-[var(--ink-secondary)]">
              → {item.modelSwitch.to.model}
            </span>
          ) : null}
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
              onClick={handleCopy}
              aria-label="Copy user message"
              className="inline-flex cursor-pointer items-center gap-1 rounded-[var(--radius-control)] px-1.5 py-0.5 text-2xs text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
            >
              {copied ? (
                <Check className="h-3 w-3 text-[var(--status-success)]" />
              ) : (
                <Copy className="h-3 w-3" />
              )}
              {copied ? "Copied" : "Copy"}
            </button>
          ) : null}
          {relativeAge ? <RelativeAgeBadge iso={item.updatedAt} relativeAge={relativeAge} /> : null}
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
  isNarration,
  workedDuration,
  onOpenImage,
}: {
  readonly threadId: string;
  readonly item: WireOrchestrationV2AssistantMessageTurnItem;
  readonly projectRoot?: string | null | undefined;
  readonly providerColorVar: string;
  readonly isNarration: boolean;
  readonly workedDuration: string | null;
  readonly onOpenImage: (images: ReadonlyArray<LightboxImage>, index: number) => void;
}) {
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- clears pending copy confirmation timer on unmount
  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  const handleCopy = () => {
    void globalThis.navigator?.clipboard?.writeText(item.text).then(() => {
      setCopied(true);
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = setTimeout(() => {
        copyTimerRef.current = null;
        setCopied(false);
      }, 1_500);
    });
  };

  const relativeAge = formatRelativeAge(item.updatedAt);

  return (
    <div
      data-message-role="assistant"
      data-message-item-id={item.id}
      data-assistant-narration={isNarration ? "true" : undefined}
      className="group"
    >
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

      {item.attachments && item.attachments.length > 0 ? (
        <MessageAttachments
          attachments={item.attachments}
          onOpenImage={onOpenImage}
          className="mt-2 flex flex-wrap gap-2"
        />
      ) : null}

      {!isNarration ? (
        <div
          className={`mt-1 flex items-center justify-end gap-2 text-2xs text-[var(--ink-muted)] transition-opacity ${
            copied
              ? "opacity-100"
              : "opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 [@media(hover:none)]:opacity-100"
          }`}
        >
          {workedDuration ? (
            <span className="tabular-nums font-mono text-2xs text-[var(--ink-muted)]">
              {workedDuration}
            </span>
          ) : null}
          <button
            type="button"
            onClick={handleCopy}
            aria-label="Copy assistant response"
            className="inline-flex cursor-pointer items-center gap-1 rounded-[var(--radius-control)] px-1.5 py-0.5 text-2xs text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
          >
            {copied ? (
              <Check className="h-3 w-3 text-[var(--status-success)]" />
            ) : (
              <Copy className="h-3 w-3" />
            )}
            {copied ? "Copied" : "Copy"}
          </button>
          {relativeAge ? <RelativeAgeBadge iso={item.updatedAt} relativeAge={relativeAge} /> : null}
        </div>
      ) : null}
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
        {loading ? "Loading tool activity..." : `Show ${itemCount} collapsed work steps`}
      </button>
      <div className="h-px flex-1 bg-[var(--hairline-subtle)]" />
    </div>
  );
});

const TimelineRow = memo(function TimelineRow({
  threadId,
  anchorKey,
  row,
  projectRoot,
  providerColorVar,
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
  readonly row: WireOrchestrationV2ProjectedTurnItem;
  readonly projectRoot: string | null;
  readonly providerColorVar: string;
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
  const deferred = row.item.deferredWork;
  const owningThreadId = row.sourceThreadId || row.item.threadId || threadId;
  const isCompletedCapabilitiesLookup =
    !showRawDelegationTools &&
    row.item.status === "completed" &&
    isCapabilitiesLookupToolItem(row.item);
  const isMessageRow = row.item.type === "user_message" || row.item.type === "assistant_message";
  const intrinsicClass = isMessageRow ? "timeline-item-message" : "timeline-item";

  return (
    <div
      data-scroll-anchor={anchorKey}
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
        <UserMessageRow item={row.item} onOpenImage={onOpenImage} />
      ) : row.item.type === "assistant_message" ? (
        <AssistantMessageRow
          threadId={threadId}
          item={row.item}
          projectRoot={projectRoot}
          providerColorVar={providerColorVar}
          isNarration={isNarration}
          workedDuration={workedDuration}
          onOpenImage={onOpenImage}
        />
      ) : (
        <CommandRow
          threadId={owningThreadId}
          sourceThreadId={row.sourceThreadId}
          item={row.item}
          projectRoot={projectRoot}
          subtle={isCompletedCapabilitiesLookup}
          showRawToolName={showRawDelegationTools}
          planDeltaLabel={planDeltaLabel}
          onJumpToPlan={row.item.type === "todo_list" ? onJumpToPlan : undefined}
          onOpenImage={onOpenImage}
          onForwardedShortcut={onForwardedShortcut}
        />
      )}
    </div>
  );
});

function summarizeToolGroup(rows: ReadonlyArray<WireOrchestrationV2ProjectedTurnItem>): {
  readonly label: string;
  readonly kind: "command" | "file_search" | "file_change" | "web_search" | "mixed";
  readonly editedFileCount: number;
  readonly additions: number;
  readonly deletions: number;
  readonly durationMs: number | null;
} {
  const count = rows.length;
  const firstType = rows[0]?.item.type;
  const homogeneous = firstType !== undefined && rows.every((row) => row.item.type === firstType);

  const editedFiles = new Set<string>();
  let fallbackFileChanges = 0;
  let additions = 0;
  let deletions = 0;
  let minStartMs = Number.POSITIVE_INFINITY;
  let maxEndMs = 0;

  for (const row of rows) {
    const { item } = row;
    if (item.type === "file_change") {
      if (item.fileName) {
        editedFiles.add(item.fileName);
      } else {
        fallbackFileChanges += 1;
      }
      additions += item.additions ?? 0;
      deletions += item.deletions ?? 0;
    }
    const startMs = item.startedAt ? Date.parse(item.startedAt) : Number.NaN;
    const endMs = item.completedAt ? Date.parse(item.completedAt) : Number.NaN;
    if (Number.isFinite(startMs) && startMs < minStartMs) minStartMs = startMs;
    if (Number.isFinite(endMs) && endMs > maxEndMs) maxEndMs = endMs;
  }

  const editedFileCount = editedFiles.size + fallbackFileChanges;
  const durationMs =
    Number.isFinite(minStartMs) && maxEndMs > minStartMs && maxEndMs - minStartMs >= 1_000
      ? maxEndMs - minStartMs
      : null;

  if (homogeneous && firstType === "command_execution") {
    return {
      label: `Ran ${count} commands`,
      kind: "command",
      editedFileCount,
      additions,
      deletions,
      durationMs,
    };
  }
  if (homogeneous && firstType === "file_search") {
    return {
      label: `Ran ${count} file ${count === 1 ? "search" : "searches"}`,
      kind: "file_search",
      editedFileCount,
      additions,
      deletions,
      durationMs,
    };
  }
  if (homogeneous && firstType === "file_change") {
    const fileLabelCount = editedFileCount > 0 ? editedFileCount : count;
    return {
      label: `Edited ${fileLabelCount} ${fileLabelCount === 1 ? "file" : "files"}`,
      kind: "file_change",
      editedFileCount,
      additions,
      deletions,
      durationMs,
    };
  }
  if (homogeneous && firstType === "web_search") {
    return {
      label: `Searched the web ${count} times`,
      kind: "web_search",
      editedFileCount,
      additions,
      deletions,
      durationMs,
    };
  }
  return {
    label: `Ran ${count} actions`,
    kind: "mixed",
    editedFileCount,
    additions,
    deletions,
    durationMs,
  };
}

const WorkLogGroupRow = memo(function WorkLogGroupRow({
  threadId,
  anchorKey,
  rows,
  projectRoot,
  planDeltaLabels,
  spacingClass,
  onJumpToPlan,
  onOpenImage,
  onForwardedShortcut,
}: {
  readonly threadId: string;
  readonly anchorKey: string;
  readonly rows: ReadonlyArray<WireOrchestrationV2ProjectedTurnItem>;
  readonly projectRoot: string | null;
  readonly planDeltaLabels: ReadonlyArray<string | undefined>;
  readonly spacingClass: string;
  readonly onJumpToPlan: () => void;
  readonly onOpenImage: (images: ReadonlyArray<LightboxImage>, index: number) => void;
  readonly onForwardedShortcut?: ((shortcut: ForwardedShortcutEvent) => void) | undefined;
}) {
  const [expanded, setExpanded] = useState(false);
  const summary = useMemo(() => summarizeToolGroup(rows), [rows]);

  const GroupIcon =
    summary.kind === "command"
      ? Terminal
      : summary.kind === "file_search"
        ? Search
        : summary.kind === "file_change"
          ? FileDiff
          : summary.kind === "web_search"
            ? Globe
            : Wrench;

  return (
    <div
      data-work-log-group="true"
      data-scroll-anchor={anchorKey}
      className={`timeline-item ${spacingClass}`.trim()}
    >
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((prev) => !prev)}
        className="group/row flex min-h-[26px] w-full cursor-pointer items-center gap-2 rounded-[var(--radius-control)] px-1.5 py-0.5 text-left text-ui text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-secondary)]"
      >
        <GroupIcon className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]" />
        <span className="min-w-0 flex-1 truncate">{summary.label}</span>
        {summary.editedFileCount > 0 ? (
          <span className="tabular-nums inline-flex shrink-0 items-center gap-1 rounded-[var(--radius-chip)] bg-[var(--surface-subtle)] px-1.5 py-0.5 font-mono text-2xs text-[var(--ink-secondary)]">
            <span>
              {summary.editedFileCount} {summary.editedFileCount === 1 ? "file" : "files"}
            </span>
            {summary.additions > 0 ? (
              <span className="text-[var(--status-success)]">+{summary.additions}</span>
            ) : null}
            {summary.deletions > 0 ? (
              <span className="text-[var(--status-failed)]">−{summary.deletions}</span>
            ) : null}
          </span>
        ) : null}
        {summary.durationMs !== null ? (
          <span className="tabular-nums shrink-0 font-mono text-2xs text-[var(--ink-muted)]">
            {formatDurationMs(summary.durationMs)}
          </span>
        ) : null}
        {expanded ? (
          <ChevronDown className="h-3 w-3 shrink-0 text-[var(--ink-muted)]" />
        ) : (
          <ChevronRight className="h-3 w-3 shrink-0 text-[var(--ink-muted)] opacity-0 transition-opacity group-focus-within/row:opacity-100 group-hover/row:opacity-100 [@media(hover:none)]:opacity-100" />
        )}
      </button>

      {expanded ? (
        <div className="mt-0.5 ml-[13px] space-y-0.5 border-l border-[var(--hairline-subtle)] pl-3">
          {rows.map((row, index) => {
            const owningThreadId = row.sourceThreadId || row.item.threadId || threadId;
            const rowKey = `${row.sourceThreadId}:${row.sourceItemId}`;
            return (
              <CommandRow
                key={rowKey}
                threadId={owningThreadId}
                sourceThreadId={row.sourceThreadId}
                item={row.item}
                projectRoot={projectRoot}
                planDeltaLabel={planDeltaLabels[index]}
                onJumpToPlan={row.item.type === "todo_list" ? onJumpToPlan : undefined}
                onOpenImage={onOpenImage}
                onForwardedShortcut={onForwardedShortcut}
              />
            );
          })}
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
      readonly foldedDelegationTools: Array<WireOrchestrationV2DynamicToolTurnItem>;
    };

type TimelineDisplayEntry =
  | RawDisplayEntry
  | {
      readonly kind: "checkpoint";
      readonly key: string;
      readonly row: WireOrchestrationV2ProjectedTurnItem;
      readonly run: WireOrchestrationV2Run;
    }
  | {
      readonly kind: "tool_group";
      readonly key: string;
      readonly rows: ReadonlyArray<WireOrchestrationV2ProjectedTurnItem>;
      readonly planDeltaLabels: ReadonlyArray<string | undefined>;
    };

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
    case "checkpoint":
      return next.kind === "checkpoint" && previous.run === next.run && previous.row === next.row;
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
  }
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

function isGroupableCompletedToolRow(row: WireOrchestrationV2ProjectedTurnItem): boolean {
  const { item } = row;
  if (item.deferredWork !== undefined) return false;
  if (item.status !== "completed") return false;

  switch (item.type) {
    case "command_execution":
      return !item.outputIndicatesFailure && (item.exitCode === undefined || item.exitCode === 0);
    case "file_search":
    case "file_change":
    case "web_search":
    case "todo_list":
      return true;
    case "reasoning":
      return !item.streaming;
    case "dynamic_tool":
      return (
        extractHtmlRenderMeta(item.output) === null && extractSentMessage(item.output) === null
      );
    default:
      return false;
  }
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

const TimelineRowBatch = memo(
  function TimelineRowBatch({
    entries,
    firstSpacing,
    renderEntry,
  }: {
    readonly entries: ReadonlyArray<TimelineDisplayEntry>;
    readonly firstSpacing: string;
    readonly renderEntry: (entry: TimelineDisplayEntry, spacingClass: string) => ReactNode;
  }) {
    return entries.map((entry, index) =>
      renderEntry(
        entry,
        index === 0 ? firstSpacing : resolveSpacingClass(entry, entries[index - 1]),
      ),
    );
  },
  (previous, next) =>
    previous.renderEntry === next.renderEntry &&
    previous.firstSpacing === next.firstSpacing &&
    previous.entries.length === next.entries.length &&
    previous.entries.every((entry, index) => sameDisplayEntry(entry, next.entries[index]!)),
);

function readThreadScrollPosition(threadId: string): PersistedScrollPosition | null {
  return useCockpitStore.getState().scrollByThreadId[threadId] ?? null;
}

function persistThreadScrollPosition(threadId: string, position: PersistedScrollPosition): void {
  useCockpitStore.getState().setThreadScrollPosition(threadId, position);
}

function consumeTimelineRestore(restore: AttentionScrollRestore): void {
  useCockpitStore.getState().consumeAttentionScrollRestore("timeline", restore);
}

export const Timeline = memo(function Timeline({
  threadId,
  fleetVisible = false,
  rightColumnVisible,
  onOpenImage,
  onForwardedShortcut,
}: TimelineProps) {
  const scrollRestore = useCockpitStore((state) => state.attentionScrollRestores.timeline);
  const projection = useCockpitStore((state) => state.activeThread.projection);
  const hasMoreHistory = useCockpitStore((state) => state.activeThread.hasMoreHistory);
  const historyCursor = useCockpitStore((state) => state.activeThread.historyCursor);
  const loadingOlderHistory = useCockpitStore((state) => state.activeThread.loadingOlderHistory);
  const loadingDeferredWorkCursors = useCockpitStore(
    (state) => state.activeThread.loadingDeferredWorkCursors,
  );
  const activeThreadError = useCockpitStore((state) => state.activeThread.error);
  const threadsById = useCockpitStore((state) => state.shell.threadsById);
  const fleetAgents = useCockpitStore((state) => selectThreadFleet(state, threadId));
  const showRawDelegationTools = useCockpitStore((state) => state.uiPrefs.showRawDelegationTools);
  const projectRoot = useCockpitStore((state) => {
    const proj = state.activeThread.projection;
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
  const [anchorRevealPending, setAnchorRevealPending] = useState(true);
  const [revealedRestore, setRevealedRestore] = useState<AttentionScrollRestore>();
  const [attemptedRestorePage, setAttemptedRestorePage] = useState<{
    readonly restore: AttentionScrollRestore;
    readonly cursor: string;
  }>();
  const [pendingReveal, setPendingReveal] = useState<{
    readonly fromKey: string;
    readonly sawLoading: boolean;
  } | null>(null);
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

  const runsById = useMemo(() => {
    const map = new Map<string, WireOrchestrationV2Run>();
    for (const run of projection?.runs ?? []) {
      map.set(run.id, run);
    }
    return map;
  }, [projection?.runs]);

  const fleetWaves = useMemo(
    () => groupFleetAgentsByWave(fleetAgents, "all", threadsById, projection?.waveSynthesis),
    [fleetAgents, projection?.waveSynthesis, threadsById],
  );
  const shouldMountRunControlBar = useMemo(
    () => selectStickyTodoPlan(projection) !== null,
    [projection],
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

  const planDeltaByKey = useMemo(() => {
    const deltas = new Map<string, string>();
    const lastStepsByPlanId = new Map<string, ReadonlyArray<WireOrchestrationV2PlanStep>>();
    for (const row of visibleRows) {
      if (row.item.type !== "todo_list") continue;
      const key = `${row.sourceThreadId}:${row.sourceItemId}`;
      const previousSteps = lastStepsByPlanId.get(row.item.planId);
      deltas.set(key, computePlanDeltaLabel(previousSteps, row.item.steps));
      lastStepsByPlanId.set(row.item.planId, row.item.steps);
    }
    return deltas;
  }, [visibleRows]);

  const narrationKeys = useMemo(() => classifyNarration(visibleRows), [visibleRows]);

  const displayEntries = useMemo<ReadonlyArray<TimelineDisplayEntry>>(() => {
    const rawEntries: RawDisplayEntry[] = [];
    const waveEntryById = new Map<string, Extract<RawDisplayEntry, { kind: "wave" }>>();

    const synthesisWavesByRun = new Map<string, FleetWaveGroup[]>();
    for (const wave of fleetWaves) {
      if (wave.synthesis === undefined) continue;
      const runId = wave.synthesis.parentRunId;
      const waves = synthesisWavesByRun.get(runId);
      if (waves === undefined) synthesisWavesByRun.set(runId, [wave]);
      else waves.push(wave);
    }

    for (const row of visibleRows) {
      const runId = row.item.runId;
      const synthesisWaves = runId === null ? undefined : synthesisWavesByRun.get(runId);
      if (runId !== null && synthesisWaves !== undefined && row.sourceThreadId === threadId) {
        synthesisWavesByRun.delete(runId);
        if (row.item.type === "user_message") {
          rawEntries.push({
            kind: "row",
            key: `${row.sourceThreadId}:${row.sourceItemId}`,
            row,
            isNarration: false,
            planDeltaLabel: undefined,
          });
        }
        for (const wave of synthesisWaves) {
          const waveEntry: Extract<RawDisplayEntry, { kind: "wave" }> = {
            kind: "wave",
            key: `wave:${wave.waveId}`,
            row,
            wave,
            deferredRows: [],
            foldedDelegationTools: [],
          };
          waveEntryById.set(wave.waveId, waveEntry);
          rawEntries.push(waveEntry);
        }
        if (row.item.type === "user_message") continue;
      }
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

    const lastByRun = new Map<string, RawDisplayEntry>();
    for (const entry of rawEntries) {
      const runId = entry.row.item.runId;
      if (runId !== null && runsById.get(runId)?.checkpoint !== undefined) {
        lastByRun.set(runId, entry);
      }
    }

    const grouped: TimelineDisplayEntry[] = [];
    let toolRun: Array<Extract<RawDisplayEntry, { kind: "row" }>> = [];

    const flushToolRun = () => {
      if (toolRun.length === 0) return;
      if (toolRun.length === 1) {
        grouped.push(toolRun[0]!);
      } else {
        const first = toolRun[0]!;
        const previous = toolGroups.get(first.row);
        const sameLength = previous?.rows.length === toolRun.length;
        const rows =
          sameLength && toolRun.every(({ row }, index) => row === previous.rows[index])
            ? previous.rows
            : toolRun.map((entry) => entry.row);
        const planDeltaLabels =
          sameLength &&
          toolRun.every(
            ({ planDeltaLabel }, index) => planDeltaLabel === previous.planDeltaLabels[index],
          )
            ? previous.planDeltaLabels
            : toolRun.map((entry) => entry.planDeltaLabel);
        if (previous?.rows === rows && previous.planDeltaLabels === planDeltaLabels) {
          grouped.push(previous);
        } else {
          const group = {
            kind: "tool_group" as const,
            key: `tool-group:${first.key}`,
            rows,
            planDeltaLabels,
          };
          toolGroups.set(first.row, group);
          grouped.push(group);
        }
      }
      toolRun = [];
    };

    for (const entry of rawEntries) {
      const firstTool = toolRun[0]?.row;
      if (
        !showRawDelegationTools &&
        entry.kind === "row" &&
        isGroupableCompletedToolRow(entry.row)
      ) {
        if (
          firstTool !== undefined &&
          (firstTool.item.runId !== entry.row.item.runId ||
            firstTool.sourceThreadId !== entry.row.sourceThreadId)
        )
          flushToolRun();
        toolRun.push(entry);
      } else {
        flushToolRun();
        grouped.push(entry);
      }
      const runId = entry.row.item.runId;
      if (runId !== null && lastByRun.get(runId) === entry) {
        flushToolRun();
        const run = runsById.get(runId)!;
        grouped.push({
          kind: "checkpoint",
          key: `checkpoint:${run.threadId}:${runId}`,
          row: entry.row,
          run,
        });
      }
    }
    flushToolRun();

    return grouped;
  }, [
    delegationWaveLookups,
    fleetWaves,
    narrationKeys,
    planDeltaByKey,
    runsById,
    showRawDelegationTools,
    threadId,
    toolGroups,
    visibleRows,
    waveByTurnItemId,
  ]);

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
  const anchorKey = pendingRestore?.position.anchor?.itemKey;
  const canPageForAnchor =
    pendingRestore !== undefined &&
    projection !== null &&
    anchorKey !== undefined &&
    historyCursor !== null &&
    hasMoreHistory &&
    !displayEntries.some((entry) => entry.key === anchorKey);
  const shouldPageForAnchor =
    canPageForAnchor &&
    (attemptedRestorePage?.restore !== pendingRestore ||
      attemptedRestorePage.cursor !== historyCursor);
  const waitingForAnchor = canPageForAnchor && (shouldPageForAnchor || loadingOlderHistory);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- reloads history pages for an interrupted-work anchor once per cursor before falling back to the saved pixel offset
  useEffect(() => {
    if (!shouldPageForAnchor || loadingOlderHistory) return;
    // oxlint-disable-next-line react/set-state-in-effect -- records the external cursor before the fetch so a failed request cannot reissue the same page
    setAttemptedRestorePage({ restore: pendingRestore, cursor: historyCursor });
    void loadOlderHistory().catch(() => undefined);
  }, [historyCursor, loadOlderHistory, loadingOlderHistory, pendingRestore, shouldPageForAnchor]);

  // Render the restored anchor before useFollowBottom positions the viewport.
  if (
    projection !== null &&
    !waitingForAnchor &&
    (anchorRevealPending || (pendingRestore && revealedRestore !== pendingRestore))
  ) {
    setAnchorRevealPending(false);
    setRevealedRestore(pendingRestore);
    const persisted = pendingRestore?.position ?? readThreadScrollPosition(threadId);
    const key = persisted?.followBottom === false ? persisted.anchor?.itemKey : undefined;
    const anchorIndex =
      key === undefined ? -1 : displayEntries.findIndex((entry) => entry.key === key);
    if (anchorIndex >= 0 && anchorIndex < displayEntries.length - visibleLimit) {
      setVisibleLimit(displayEntries.length - anchorIndex);
    }
  }

  const hiddenCount = Math.max(0, displayEntries.length - visibleLimit);
  // Loaded history lands above the live window; widen it in the same render so prepended rows are not hidden.
  if (pendingReveal !== null) {
    if (firstRowKey !== pendingReveal.fromKey) {
      setPendingReveal(null);
      if (hiddenCount > 0) setVisibleLimit(displayEntries.length);
    } else if (loadingOlderHistory !== pendingReveal.sawLoading) {
      setPendingReveal(loadingOlderHistory ? { ...pendingReveal, sawLoading: true } : null);
    }
  }

  const handleShowEarlierRef = useRef<() => void>(() => undefined);
  const handleReachTop = useCallback(() => handleShowEarlierRef.current(), []);
  const {
    scrollerRef,
    contentRef,
    showJumpLatest,
    hasNewActivity,
    handleScroll,
    jumpToLatest,
    captureScrollBaseline,
  } = useFollowBottom({
    scopeKey: threadId,
    attentionScope: `timeline:${threadId}`,
    scrollRestore: pendingRestore,
    onScrollRestored: consumeTimelineRestore,
    contentSignature,
    topSignature: `${firstRowKey}:${visibleLimit}`,
    ready: projection !== null && !waitingForAnchor,
    readPersistedScroll: readThreadScrollPosition,
    onPersistScroll: persistThreadScrollPosition,
    onMeasure: syncScrollbarGutter,
    onReachTop: handleReachTop,
  });

  const handleShowEarlier = useCallback(() => {
    if (hiddenCount === 0 || scrollerRef.current === null) return;
    captureScrollBaseline();
    startTransition(() => {
      setVisibleLimit((limit) => Math.max(limit, visibleLimit + LIVE_ROW_LIMIT));
    });
  }, [captureScrollBaseline, hiddenCount, scrollerRef, visibleLimit]);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- keeps the stable onReachTop callback pointed at the latest windowed show-earlier handler
  useLayoutEffect(() => {
    handleShowEarlierRef.current = handleShowEarlier;
  }, [handleShowEarlier]);

  const handleExpandDeferredWork = useCallback(
    (cursor: string, sourceItemId: string) => {
      void expandDeferredWork(cursor, sourceItemId).catch(() => undefined);
    },
    [expandDeferredWork],
  );

  const handleJumpToPlan = useCallback(() => {
    if (shouldMountRunControlBar) {
      setRunControlBarExpanded(threadId, true);
    }
  }, [setRunControlBarExpanded, shouldMountRunControlBar, threadId]);

  const handleLoadOlder = () => {
    setPendingReveal({ fromKey: firstRowKey, sawLoading: false });
    captureScrollBaseline();
    void loadOlderHistory().catch(() => undefined);
  };

  const effectiveRightColumnVisible = rightColumnVisible ?? fleetVisible;

  const renderEntry = useCallback(
    (entry: TimelineDisplayEntry, spacingClass: string) => {
      if (entry.kind === "wave") {
        return (
          <div
            key={entry.key}
            data-scroll-anchor={entry.key}
            className={`timeline-item space-y-1.5 ${spacingClass}`.trim()}
          >
            <PanelErrorBoundary panelName="Delegation Wave" inline={true}>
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

      if (entry.kind === "checkpoint") {
        const { run } = entry;
        const checkpoint = run.checkpoint!;
        const label =
          run.status === "rolled_back"
            ? "Rolled back"
            : checkpoint.state === "pending"
              ? "Capturing turn changes"
              : checkpoint.state === "unavailable"
                ? "Turn diff unavailable"
                : checkpoint.state === "partial"
                  ? "Partial turn diff"
                  : checkpoint.changedRepositoryCount === 0
                    ? "No turn changes"
                    : "View turn diff";
        const canOpen =
          checkpoint.state === "partial" ||
          (checkpoint.state === "ready" &&
            (checkpoint.changedRepositoryCount > 0 || run.status !== "rolled_back"));
        return (
          <div data-scroll-anchor={entry.key} className={spacingClass}>
            <button
              type="button"
              disabled={!canOpen}
              onClick={() =>
                useCockpitStore.getState().openTurnDiff({ threadId: run.threadId, runId: run.id })
              }
              className="inline-flex cursor-pointer items-center gap-1 rounded-full bg-[var(--surface-hover)] px-2 py-0.5 text-2xs text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
            >
              <FileDiff className="h-3 w-3" />
              {label}
              {checkpoint.sharedCheckoutOverlap ? " · Shared checkout" : ""}
              {checkpoint.postRestart ? " · After restart" : ""}
            </button>
          </div>
        );
      }

      if (entry.kind === "tool_group") {
        const updatedAt = entry.rows.reduce(
          (newest, { item }) => (item.updatedAt > newest ? item.updatedAt : newest),
          "",
        );
        return (
          <PanelErrorBoundary
            key={entry.key}
            panelName="Tool group"
            inline={true}
            resetKey={updatedAt}
          >
            <WorkLogGroupRow
              threadId={threadId}
              anchorKey={entry.key}
              rows={entry.rows}
              projectRoot={projectRoot}
              planDeltaLabels={entry.planDeltaLabels}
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
            )
          : null;

      return (
        <PanelErrorBoundary
          key={entry.key}
          panelName="Message"
          inline={true}
          resetKey={row.item.updatedAt}
        >
          <TimelineRow
            threadId={threadId}
            anchorKey={entry.key}
            row={row}
            projectRoot={projectRoot}
            providerColorVar={providerColorVar}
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
      handleExpandDeferredWork,
      handleJumpToPlan,
      loadingDeferredWorkCursors,
      onForwardedShortcut,
      onOpenImage,
      projectRoot,
      providerColorVar,
      runsById,
      showRawDelegationTools,
      threadId,
    ],
  );

  // Stable ordinal boundaries keep settled batches mounted when the live tail grows or history is prepended.
  const batches = useMemo(() => {
    const batches: Array<{ key: string; entries: TimelineDisplayEntry[]; firstSpacing: string }> =
      [];
    const occurrences = new Map<string, number>();
    let currentBucket: string | undefined;
    for (let index = hiddenCount; index < displayEntries.length; index += 1) {
      const entry = displayEntries[index]!;
      const row = entry.kind === "tool_group" ? entry.rows[0]! : entry.row;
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
    <div className="relative flex min-h-[min(160px,28vh)] flex-1 flex-col">
      {shouldMountRunControlBar ? (
        <PanelErrorBoundary panelName="Run controls" inline={true}>
          <Suspense fallback={null}>
            <RunControlBar threadId={threadId} fleetAgents={fleetAgents} fleetWaves={fleetWaves} />
          </Suspense>
        </PanelErrorBoundary>
      ) : null}

      <div
        ref={scrollerRef}
        onScroll={handleScroll}
        className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto scrollbar-gutter-both px-4 pt-4 pb-10"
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
                {loadingOlderHistory ? "Loading earlier history..." : "Load earlier history"}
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
                Show earlier {hiddenCount} {hiddenCount === 1 ? "item" : "items"}
              </button>
            </div>
          ) : null}

          {projection === null && activeThreadError ? (
            <div
              role="alert"
              className="rounded-[var(--radius-card)] border border-[var(--status-failed)]/30 border-l-2 border-l-[var(--status-failed)] bg-[var(--status-failed-surface)]/40 px-3 py-2 text-xs break-words text-[var(--status-failed)]"
            >
              {activeThreadError}
            </div>
          ) : projection === null ? (
            <p role="status" className="py-6 text-center text-xs text-[var(--ink-muted)]">
              Synchronizing thread stream...
            </p>
          ) : visibleRows.length === 0 ? (
            <p className="py-6 text-center text-xs text-[var(--ink-muted)]">
              No messages on this thread yet. Send a prompt below to start.
            </p>
          ) : (
            batches.map(({ key, entries, firstSpacing }) => (
              <TimelineRowBatch
                key={key}
                entries={entries}
                firstSpacing={firstSpacing}
                renderEntry={renderEntry}
              />
            ))
          )}
        </div>
      </div>

      {showJumpLatest ? (
        <div className="pointer-events-none absolute inset-x-0 bottom-3 flex justify-center">
          <button
            type="button"
            onClick={jumpToLatest}
            aria-label="Jump to latest"
            className="pointer-events-auto inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-[var(--hairline-strong)] bg-[var(--surface-popover)] px-3 py-1.5 text-xs font-medium text-[var(--ink-primary)] shadow-[var(--shadow-popover)] hover:bg-[var(--surface-elevated)]"
          >
            {hasNewActivity ? (
              <span
                aria-hidden="true"
                className="h-1.5 w-1.5 shrink-0 rounded-full"
                style={{ backgroundColor: providerColorVar }}
              />
            ) : (
              <ArrowDown className="h-3.5 w-3.5" />
            )}
            {hasNewActivity ? "New activity" : "Jump to latest"}
          </button>
        </div>
      ) : null}
    </div>
  );
});
