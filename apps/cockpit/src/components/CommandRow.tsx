import type {
  WireOrchestrationV2ErrorTurnItem,
  WireOrchestrationV2NotificationTurnItem,
  WireOrchestrationV2ProposedPlanTurnItem,
  WireOrchestrationV2SecretRequestStatus,
  WireOrchestrationV2TurnItem,
} from "@hobotnica/contracts/cockpitWireTypes";
import {
  AlertCircle,
  AlertTriangle,
  Ban,
  Brain,
  Check,
  CheckCheck,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  CircleDashed,
  Code2,
  Copy,
  ExternalLink,
  FileDiff,
  Globe,
  Info,
  MessageCircleQuestionMark,
  OctagonX,
  Search,
  Terminal,
  Wrench,
  type LucideIcon,
} from "lucide-react";
import { Suspense, memo, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { useCopyFeedback } from "./useTimedFeedback.ts";
import { useT, type Translator } from "../i18n/index.ts";

import {
  extractHtmlRenderMeta,
  extractSentMessage,
  formatCompactTokens,
  type ForwardedShortcutEvent,
  type LightboxImage,
} from "../state/cockpitHelpers.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import { formatDurationMs } from "../state/elapsedTimer.ts";
import {
  resolveProviderIdentityKey,
  resolveProviderIdentityMeta,
} from "../state/providerOptions.ts";
import "../styles/cyber-hud.css";
import "../styles/hud-workspace.css";
import {
  computeItemDurationMs,
  DiffRatioBar,
  HudTag,
  relativizePath,
  SplitFilePath,
  translateTurnItemStatus,
} from "./commandRowShared.tsx";
import { localizedActivityTitle } from "./activityTitle.ts";
import { resolveWatchPendingAttention, reviewWatchAttention } from "./chiefOfStaffMissions.ts";
import { ThreadWatchTag } from "./TimelineSourceThread.tsx";
import {
  displaySystemNotice,
  displayWorkNotice,
  threadWatchKind,
  threadWatchWakeGroup,
  type ThreadWatchKind,
} from "./workNotice.ts";
import { resolveDynamicToolDisplayLabel } from "./dynamicToolDisplay.ts";
import { ElapsedTimer } from "./ElapsedTimer.tsx";
import { MarkdownContent } from "./MarkdownContent.tsx";
import { MessageAttachments } from "./MessageAttachments.tsx";
import { PanelErrorBoundary, retryableLazy } from "./PanelErrorBoundary.tsx";
import { ProviderIcon } from "./ProviderIcons.tsx";
import { QuoteInReplyButton, readSelectionWithin, useQuoteInReply } from "./QuoteIntoDraft.tsx";
import { pickReplyExcerpt } from "./quoteExcerpt.ts";

const HtmlRenderFrame = retryableLazy(() =>
  import("./HtmlRenderFrame.tsx").then((mod) => ({ default: mod.HtmlRenderFrame })),
);

const LazyCommandRowExpanded = retryableLazy(() =>
  import("./CommandRowExpanded.tsx").then((mod) => ({ default: mod.CommandRowExpanded })),
);

function CommandRowExpanded(props: ComponentProps<typeof LazyCommandRowExpanded>) {
  const t = useT("timeline");
  return (
    <PanelErrorBoundary panelName={t("Tool details")} inline={true}>
      <Suspense fallback={null}>
        <LazyCommandRowExpanded {...props} />
      </Suspense>
    </PanelErrorBoundary>
  );
}

export interface CommandRowProps {
  readonly threadId: string;
  readonly sourceThreadId?: string | null | undefined;
  readonly item: WireOrchestrationV2TurnItem;
  readonly projectRoot?: string | null | undefined;
  readonly onExpandedChange?: (expanded: boolean) => void;
  readonly defaultExpanded?: boolean | undefined;
  readonly recoveredFailure?: boolean | undefined;
  readonly subtle?: boolean | undefined;
  readonly showRawToolName?: boolean | undefined;
  readonly planDeltaLabel?: string | undefined;
  readonly onJumpToPlan?: (() => void) | undefined;
  readonly onOpenImage: (images: ReadonlyArray<LightboxImage>, index: number) => void;
  readonly onForwardedShortcut?: ((shortcut: ForwardedShortcutEvent) => void) | undefined;
}

function ItemDurationMeta({
  item,
  running,
}: {
  readonly item: { readonly startedAt: string | null; readonly completedAt: string | null };
  readonly running: boolean;
}) {
  const t = useT("timeline");
  if (running) {
    const startMs = item.startedAt ? Date.parse(item.startedAt) : Number.NaN;
    if (!Number.isFinite(startMs) || startMs <= 0) return null;
    return (
      <ElapsedTimer
        startedAtMs={startMs}
        completedAtMs={null}
        format="compact"
        className="shrink-0 font-mono text-2xs text-[var(--ink-muted)]"
      />
    );
  }
  const durationMs = computeItemDurationMs(item);
  if (durationMs === null || durationMs < 1_000) return null;
  return (
    <span className="tabular-nums shrink-0 font-mono text-2xs text-[var(--ink-muted)]">
      {formatDurationMs(durationMs, "detailed", t)}
    </span>
  );
}

function RunningDot() {
  return (
    <span
      aria-hidden="true"
      className="mx-[4px] inline-block h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--status-working)]"
    />
  );
}

function DiffStat({
  additions,
  deletions,
}: {
  readonly additions?: number | undefined;
  readonly deletions?: number | undefined;
}) {
  const add = additions ?? 0;
  const del = deletions ?? 0;
  if (add <= 0 && del <= 0) return null;
  return (
    <span className="tabular-nums inline-flex shrink-0 items-center gap-1.5 font-mono text-2xs">
      <span>
        {add > 0 ? <span className="text-[var(--status-success)]">+{add}</span> : null}
        {add > 0 && del > 0 ? " " : null}
        {del > 0 ? <span className="text-[var(--status-failed)]">−{del}</span> : null}
      </span>
      <DiffRatioBar additions={add} deletions={del} />
    </span>
  );
}

type SignalKind = "command" | "file_change" | "search" | "web" | "tool" | "mixed" | "failed";

/** Data attributes for the 2px signal spine; the color lives in hud-workspace.css. */
function signalAttrs(signal: SignalKind, running = false) {
  return { "data-signal": signal, "data-running": running ? "true" : undefined } as const;
}

function commandBinary(input: string): string | null {
  for (const token of input.split(/\s+/u)) {
    if (token.length === 0 || /^[A-Za-z_][A-Za-z0-9_]*=/u.test(token)) continue;
    return token.split("/").at(-1) || null;
  }
  return null;
}

function stripLeadingProjectCd(input: string, projectRoot?: string | null): string {
  if (!projectRoot) return input;
  const normalizedRoot = projectRoot.replace(/\/+$/u, "");
  if (!normalizedRoot) return input;
  const match = /^cd\s+(?:"([^"]+)"|'([^']+)'|(\S+))\s*&&\s*(.+)$/u.exec(input);
  if (!match) return input;
  const targetDir = (match[1] ?? match[2] ?? match[3] ?? "").replace(/\/+$/u, "");
  if (targetDir === normalizedRoot) {
    return match[4]!.trim();
  }
  return input;
}

function workLogTriggerClass(options: {
  readonly failed?: boolean;
  readonly running?: boolean;
  readonly expanded?: boolean;
  readonly subtle?: boolean;
  readonly signal?: boolean;
}): string {
  const tone = options.failed
    ? "text-[var(--ink-secondary)] hover:bg-[var(--status-failed-surface)]/45"
    : options.running
      ? "text-[var(--ink-primary)] hover:bg-[var(--surface-hover)]"
      : options.expanded
        ? "text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)]"
        : options.subtle
          ? "text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-secondary)]"
          : "text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-secondary)]";
  const signal = options.signal === false ? "" : " hud-signal";
  return `group/row flex min-h-[26px] w-full cursor-pointer items-center gap-2 rounded-[var(--radius-control)] px-1.5 py-0.5 text-left text-ui ${tone}${signal}`;
}

function FailTag({ children }: { readonly children?: ReactNode }) {
  const t = useT("timeline");
  return (
    <HudTag tone="fail" className="tabular-nums">
      {children === undefined ? (
        t("Fail")
      ) : (
        <>
          {t("Fail")} · {children}
        </>
      )}
    </HudTag>
  );
}

const THREAD_WATCH_ICONS: Readonly<Record<ThreadWatchKind, LucideIcon>> = {
  question: MessageCircleQuestionMark,
  approval: AlertTriangle,
  sign_in: AlertTriangle,
  completed: CheckCircle2,
  settled: CheckCircle2,
  failed: AlertCircle,
  cancelled: Ban,
  interrupted: OctagonX,
  group: CheckCheck,
};

/** A wake from a watched thread. Its signal color, from timeline.css, says what the wake asks for. */
function ThreadWatchRow({
  item,
  kind,
}: {
  readonly item: WireOrchestrationV2NotificationTurnItem;
  readonly kind: ThreadWatchKind;
}) {
  const t = useT("timeline");
  const humanWatch =
    item.source.kind === "thread_watch" && (kind === "approval" || kind === "sign_in")
      ? item.source
      : null;
  const canReview = useCockpitStore(
    (state) => humanWatch !== null && resolveWatchPendingAttention(state, humanWatch) !== null,
  );
  const Icon = THREAD_WATCH_ICONS[kind];
  const text = displayWorkNotice(item, t);
  const wakeGroup = threadWatchWakeGroup(item);
  return (
    <div data-thread-watch={kind} className="hud-signal timeline-watch-row">
      <Icon className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
      <span title={text} className="timeline-watch-text">
        {text}
      </span>
      <ThreadWatchTag item={item} />
      {wakeGroup !== null ? (
        <span
          data-watch-wake-group={wakeGroup}
          title={t('Wake group "{name}"', { name: wakeGroup })}
          className="watch-wake-group"
        >
          <HudTag tone="brand">
            <span className="truncate">{wakeGroup}</span>
          </HudTag>
        </span>
      ) : null}
      {canReview && humanWatch !== null ? (
        <button
          type="button"
          data-watch-review={humanWatch.targetThreadId}
          onClick={() => reviewWatchAttention(humanWatch)}
          className="timeline-watch-review"
        >
          {t("Review")}
        </button>
      ) : null}
    </div>
  );
}

function translateSecretStatus(
  status: WireOrchestrationV2SecretRequestStatus,
  t: Translator,
): string {
  switch (status) {
    case "cancelled":
      return t("cancelled");
    case "declined":
      return t("declined");
    case "pending":
      return t("pending");
    case "saved":
      return t("saved");
    default:
      return status;
  }
}

function stripReasoningMarkdown(text: string): string {
  return text
    .replace(/\[([^\]]+)\]\([^)]*\)/gu, "$1")
    .replace(/[*_`#>]/gu, "")
    .replace(/\s+/gu, " ")
    .trim();
}

function formatResetAtHint(resetAt: string | null | undefined, t: Translator): string | null {
  if (!resetAt) return null;
  const ms = Date.parse(resetAt);
  if (!Number.isFinite(ms)) return t("resets {time}", { time: resetAt });
  try {
    return t("resets {time}", {
      time: new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }),
    });
  } catch {
    return t("resets {time}", { time: resetAt });
  }
}

function ErrorRow({ item }: { readonly item: WireOrchestrationV2ErrorTurnItem }) {
  const t = useT("timeline");
  const { copied, copy } = useCopyFeedback();
  const resetHint = formatResetAtHint(item.failure.resetAt, t);
  const retryDelayHint =
    item.retry?.retryDelayMs !== null &&
    item.retry?.retryDelayMs !== undefined &&
    item.retry.retryDelayMs > 0
      ? t("retrying in {duration}", {
          duration: formatDurationMs(item.retry.retryDelayMs, "detailed", t),
        })
      : null;

  const copyPayload = [
    item.title || item.failure.class,
    item.failure.code ? `[${item.failure.code}]` : "",
    item.failure.message,
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <div className="rounded-[var(--radius-card)] border border-[var(--status-failed)]/30 border-l-2 border-l-[var(--status-failed)] bg-[var(--status-failed-surface)]/40 px-3 py-2 text-xs">
      <div className="flex items-start gap-2">
        <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--status-failed)]" />
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-medium text-[var(--status-failed)]">
              {item.title || item.failure.class}
            </span>
            {item.failure.code ? (
              <span className="rounded-[var(--radius-chip)] bg-[var(--status-failed-surface)] px-1.5 py-0.5 font-mono text-2xs text-[var(--status-failed)]">
                {item.failure.code}
              </span>
            ) : null}
            {item.retry ? (
              <span className="tabular-nums font-mono text-2xs text-[var(--ink-muted)]">
                {item.retry.maxAttempts !== null
                  ? t("retry {attempt}/{max}", {
                      attempt: item.retry.attempt,
                      max: item.retry.maxAttempts,
                    })
                  : t("retry {attempt}", { attempt: item.retry.attempt })}
              </span>
            ) : null}
            {retryDelayHint ? (
              <span className="tabular-nums font-mono text-2xs text-[var(--ink-muted)]">
                · {retryDelayHint}
              </span>
            ) : null}
            {resetHint ? (
              <span className="tabular-nums font-mono text-2xs text-[var(--ink-muted)]">
                · {resetHint}
              </span>
            ) : null}
          </div>
          <p className="break-words text-[var(--ink-primary)]">{item.failure.message}</p>
          {item.failure.verificationUrl ? (
            <button
              type="button"
              onClick={() =>
                void useCockpitStore
                  .getState()
                  .openExternal(item.failure.verificationUrl!)
                  .catch(() => undefined)
              }
              className="inline-flex cursor-pointer items-center gap-1 text-2xs text-[var(--ink-secondary)] underline hover:text-[var(--ink-primary)]"
            >
              {t("Verify account")}
              <ExternalLink className="h-3 w-3" />
            </button>
          ) : null}
        </div>
        <button
          type="button"
          onClick={() => copy(copyPayload)}
          aria-label={t("Copy error")}
          className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-[var(--radius-control)] px-1.5 py-0.5 text-2xs text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
        >
          {copied ? (
            <Check className="h-3 w-3 text-[var(--status-success)]" />
          ) : (
            <Copy className="h-3 w-3" />
          )}
          {copied ? t("Copied") : t("Copy")}
        </button>
      </div>
    </div>
  );
}

function ProposedPlanCard({
  item,
  projectRoot,
  onOpenImage,
}: {
  readonly item: WireOrchestrationV2ProposedPlanTurnItem;
  readonly projectRoot?: string | null | undefined;
  readonly onOpenImage: (images: ReadonlyArray<LightboxImage>, index: number) => void;
}) {
  const t = useT("timeline");
  const [collapsed, setCollapsed] = useState(false);
  const { copied, copy } = useCopyFeedback();
  const proseRef = useRef<HTMLDivElement | null>(null);
  const reply = useQuoteInReply();

  return (
    <div className="rounded-[var(--radius-card)] border border-[var(--hairline-subtle)] bg-[var(--surface-panel)] p-3.5 shadow-[var(--edge-light)]">
      <div
        className={`flex items-center justify-between gap-2 text-xs ${
          collapsed ? "" : "mb-2 border-b border-[var(--hairline-subtle)] pb-1.5"
        }`}
      >
        <div className="flex min-w-0 items-center gap-2">
          {item.streaming ? <RunningDot /> : null}
          <span className="truncate font-semibold text-[var(--ink-primary)]">
            {item.title || t("Proposed Plan")}
          </span>
          {item.streaming ? (
            <span className="font-mono text-2xs text-[var(--status-working)]">{t("Drafting")}</span>
          ) : item.status === "failed" ? (
            <HudTag tone="fail">{translateTurnItemStatus(item.status, t)}</HudTag>
          ) : (
            <span className="text-2xs text-[var(--ink-muted)]">
              {translateTurnItemStatus(item.status, t)}
            </span>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            onClick={() => copy(item.markdown)}
            aria-label={t("Copy proposed plan")}
            className="inline-flex cursor-pointer items-center gap-1 rounded-[var(--radius-control)] px-1.5 py-0.5 text-2xs text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
          >
            {copied ? (
              <Check className="h-3 w-3 text-[var(--status-success)]" />
            ) : (
              <Copy className="h-3 w-3" />
            )}
            {copied ? t("Copied") : t("Copy")}
          </button>
          {reply.quote !== null && !item.streaming && item.markdown.trim() !== "" ? (
            <QuoteInReplyButton
              readExcerpt={() =>
                pickReplyExcerpt(item.markdown, readSelectionWithin(proseRef.current))
              }
              onQuote={reply.quote}
            />
          ) : null}
          <button
            type="button"
            aria-expanded={!collapsed}
            onClick={() => setCollapsed((prev) => !prev)}
            className="inline-flex cursor-pointer items-center gap-1 rounded-[var(--radius-control)] px-1.5 py-0.5 text-2xs text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
          >
            {collapsed ? <ChevronRight className="h-3 w-3" /> : <ChevronDown className="h-3 w-3" />}
            {collapsed ? t("Expand") : t("Collapse")}
          </button>
        </div>
      </div>
      {!collapsed ? (
        <div ref={proseRef} className="contents">
          <MarkdownContent
            markdown={item.markdown}
            streaming={item.streaming}
            projectRoot={projectRoot}
            onOpenImage={onOpenImage}
          />
        </div>
      ) : null}
      {reply.receipt}
    </div>
  );
}

function SentMessageCard({
  markdown,
  projectRoot,
  inspectOpen,
  onToggleInspect,
  onOpenImage,
}: {
  readonly markdown: string;
  readonly projectRoot?: string | null | undefined;
  readonly inspectOpen: boolean;
  readonly onToggleInspect: () => void;
  readonly onOpenImage: (images: ReadonlyArray<LightboxImage>, index: number) => void;
}) {
  const t = useT("timeline");
  const { copied, copy } = useCopyFeedback();
  return (
    <div className="group/sent relative rounded-[var(--radius-card)] border border-[var(--hairline-subtle)] bg-[var(--surface-panel)] px-3.5 py-2.5 shadow-[var(--edge-light)]">
      <div
        className={`absolute top-2 right-2 flex items-center gap-1 transition-opacity ${
          copied || inspectOpen
            ? "opacity-100"
            : "opacity-0 group-focus-within/sent:opacity-100 group-hover/sent:opacity-100 [@media(hover:none)]:opacity-100"
        }`}
      >
        <button
          type="button"
          onClick={() => copy(markdown)}
          aria-label={t("Copy sent message")}
          className="inline-flex cursor-pointer items-center gap-1 rounded-[var(--radius-control)] bg-[var(--surface-popover)] px-1.5 py-0.5 text-2xs text-[var(--ink-muted)] hover:bg-[var(--surface-elevated)] hover:text-[var(--ink-primary)]"
        >
          {copied ? (
            <Check className="h-3 w-3 text-[var(--status-success)]" />
          ) : (
            <Copy className="h-3 w-3" />
          )}
          {copied ? t("Copied") : t("Copy")}
        </button>
        <button
          type="button"
          onClick={onToggleInspect}
          aria-expanded={inspectOpen}
          aria-pressed={inspectOpen}
          aria-label={t("Inspect tool call")}
          className={`inline-flex cursor-pointer items-center gap-1 rounded-[var(--radius-control)] px-1.5 py-0.5 text-2xs hover:bg-[var(--surface-elevated)] hover:text-[var(--ink-primary)] ${
            inspectOpen
              ? "bg-[var(--surface-elevated)] text-[var(--ink-primary)]"
              : "bg-[var(--surface-popover)] text-[var(--ink-muted)]"
          }`}
        >
          <Code2 className="h-3 w-3" />
        </button>
      </div>
      <MarkdownContent markdown={markdown} projectRoot={projectRoot} onOpenImage={onOpenImage} />
    </div>
  );
}

function TrailingChevron({ expanded }: { readonly expanded: boolean }) {
  return expanded ? (
    <ChevronDown className="h-3 w-3 shrink-0 text-[var(--ink-muted)] opacity-100" />
  ) : (
    <ChevronRight className="h-3 w-3 shrink-0 text-[var(--ink-muted)] opacity-45 transition-opacity group-focus-within/row:opacity-100 group-hover/row:opacity-100 [@media(hover:none)]:opacity-100" />
  );
}

export const CommandRow = memo(function CommandRow({
  threadId,
  sourceThreadId,
  item,
  projectRoot,
  onExpandedChange,
  defaultExpanded = false,
  recoveredFailure = false,
  subtle = false,
  showRawToolName = false,
  planDeltaLabel,
  onJumpToPlan,
  onOpenImage,
  onForwardedShortcut,
}: CommandRowProps) {
  const t = useT("timeline");
  const targetThreadIdForLookup =
    item.type === "fork" || item.type === "thread_created" ? item.targetThreadId : null;
  const resolvedTargetThreadTitle = useCockpitStore((state) =>
    targetThreadIdForLookup
      ? (state.shell.threadsById[targetThreadIdForLookup]?.title ?? null)
      : null,
  );
  const [expanded, setExpanded] = useState(defaultExpanded);
  const toggleExpanded = () => {
    onExpandedChange?.(!expanded);
    setExpanded(!expanded);
  };

  const itemSourceThreadId =
    (item as { readonly sourceThreadId?: string | null }).sourceThreadId ?? null;
  const owningThreadId = sourceThreadId || itemSourceThreadId || item.threadId || threadId;

  if (item.type === "error") {
    return <ErrorRow item={item} />;
  }

  if (item.type === "proposed_plan") {
    return <ProposedPlanCard item={item} projectRoot={projectRoot} onOpenImage={onOpenImage} />;
  }

  if (item.type === "compaction") {
    return (
      <div className="flex items-center gap-3 py-1.5 text-2xs text-[var(--ink-muted)]">
        <div className="h-px flex-1 bg-[var(--hairline-subtle)]" />
        <span className="inline-flex shrink-0 items-center gap-1.5 font-mono">
          <span>{item.summary || t("Context compacted")}</span>
          {item.beforeTokenCount !== undefined && item.afterTokenCount !== undefined ? (
            <span className="tabular-nums text-[var(--ink-secondary)]">
              {formatCompactTokens(item.beforeTokenCount)} →{" "}
              {formatCompactTokens(item.afterTokenCount)}
            </span>
          ) : null}
        </span>
        <div className="h-px flex-1 bg-[var(--hairline-subtle)]" />
      </div>
    );
  }

  if (item.type === "fork" || item.type === "thread_created") {
    const prefix = item.type === "fork" ? t("Forked thread") : t("Created thread");
    const displayTitle = resolvedTargetThreadTitle || item.targetThreadId;
    return (
      <div className="flex min-h-[26px] items-center gap-2 rounded-[var(--radius-control)] px-1.5 py-0.5 text-ui text-[var(--ink-muted)]">
        <Info className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]" />
        <span className="shrink-0">{prefix}</span>
        <button
          type="button"
          onClick={() => useCockpitStore.getState().selectThread(item.targetThreadId)}
          className="min-w-0 truncate cursor-pointer text-[var(--ink-secondary)] underline decoration-[var(--hairline-strong)] hover:text-[var(--ink-primary)] hover:decoration-[var(--ink-primary)]"
        >
          {displayTitle}
        </button>
      </div>
    );
  }

  if (item.type === "system_notice") {
    const isErr = item.level === "error";
    const isWarn = item.level === "warning";
    return (
      <div
        className={`flex min-h-[26px] items-center gap-2 rounded-[var(--radius-control)] px-2 py-1 text-xs ${
          isErr
            ? "border border-[var(--status-failed)]/30 bg-[var(--status-failed-surface)]/40 text-[var(--status-failed)]"
            : isWarn
              ? "border border-[var(--status-needs-you)]/30 bg-[var(--status-needs-you-surface)]/40 text-[var(--status-needs-you)]"
              : "text-[var(--ink-muted)]"
        }`}
      >
        {isErr ? (
          <AlertCircle className="h-3.5 w-3.5 shrink-0" />
        ) : isWarn ? (
          <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
        ) : (
          <Info className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]" />
        )}
        <span className="min-w-0 flex-1 break-words">{displaySystemNotice(item.message, t)}</span>
      </div>
    );
  }

  if (item.type === "dynamic_tool") {
    const htmlMeta = extractHtmlRenderMeta(item.output);
    const sentMessage = extractSentMessage(item.output);
    const summaryLabel = resolveDynamicToolDisplayLabel(item, {
      showRawToolName,
      projectRoot,
      t,
    });
    const running = item.status === "running" || item.status === "pending";
    const failed = item.status === "failed";
    const hideRedundantBar =
      !showRawToolName &&
      item.status === "completed" &&
      (htmlMeta !== null || sentMessage !== null);

    return (
      <div className="space-y-1">
        {htmlMeta ? (
          <PanelErrorBoundary panelName={t("HTML preview")} inline={true}>
            <Suspense fallback={null}>
              <HtmlRenderFrame
                meta={htmlMeta}
                producingThreadId={owningThreadId}
                onOpenImage={onOpenImage}
                onForwardedShortcut={onForwardedShortcut}
                onInspectToolCall={hideRedundantBar ? toggleExpanded : undefined}
                inspectToolCallOpen={hideRedundantBar ? expanded : undefined}
              />
            </Suspense>
          </PanelErrorBoundary>
        ) : null}

        {sentMessage ? (
          <SentMessageCard
            markdown={sentMessage}
            projectRoot={projectRoot}
            inspectOpen={expanded}
            onToggleInspect={toggleExpanded}
            onOpenImage={onOpenImage}
          />
        ) : null}

        {!hideRedundantBar ? (
          <button
            type="button"
            onClick={toggleExpanded}
            aria-expanded={expanded}
            className={workLogTriggerClass({ failed, running, expanded, subtle })}
            {...signalAttrs(failed ? "failed" : "tool", running)}
          >
            {running ? (
              <RunningDot />
            ) : failed ? (
              <AlertCircle className="h-3.5 w-3.5 shrink-0 text-[var(--status-failed)]" />
            ) : (
              <Wrench className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]" />
            )}
            <span className="min-w-0 flex-1 truncate">{summaryLabel}</span>
            {item.viewedImagePath ? (
              <span className="shrink-0 font-mono text-2xs text-[var(--ink-muted)]">
                {t("image")}
              </span>
            ) : null}
            <ItemDurationMeta item={item} running={running} />
            {failed ? <FailTag /> : null}
            <TrailingChevron expanded={expanded} />
          </button>
        ) : null}

        {expanded ? (
          <CommandRowExpanded
            kind="dynamic_tool"
            threadId={owningThreadId}
            item={item}
            onOpenImage={onOpenImage}
          />
        ) : null}
      </div>
    );
  }

  if (item.type === "subagent") {
    const provider = resolveProviderIdentityKey(item.driver, item.providerInstanceId);
    const meta = resolveProviderIdentityMeta(item.driver, item.providerInstanceId);
    const label = item.title || item.prompt.split("\n")[0] || t("Subagent");
    const running = item.status === "running" || item.status === "pending";
    const failed = item.status === "failed";
    const handleOpenInspector = () => {
      useCockpitStore.getState().inspectSubagent({
        key: item.childThreadId ?? item.subagentId,
        owningThreadId,
        subagentId: item.subagentId,
        childThreadId: item.childThreadId,
        origin: item.origin,
      });
    };
    return (
      <div>
        <div className="group/row flex min-h-[26px] items-center gap-1.5 rounded-[var(--radius-control)] px-1.5 py-0.5 text-ui hover:bg-[var(--surface-hover)]">
          <button
            type="button"
            onClick={handleOpenInspector}
            className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left"
          >
            <span className="inline-flex shrink-0 items-center" aria-label={meta.label}>
              <ProviderIcon provider={provider} size={13} colored />
            </span>
            <span
              className={`min-w-0 flex-1 truncate ${
                running ? "text-[var(--ink-primary)]" : "text-[var(--ink-secondary)]"
              }`}
            >
              {label}
            </span>
            <ItemDurationMeta item={item} running={running} />
            {failed ? (
              <HudTag tone="fail">{translateTurnItemStatus(item.status, t)}</HudTag>
            ) : running ? (
              <RunningDot />
            ) : null}
          </button>
          {item.childThreadId ? (
            <button
              type="button"
              onClick={() => useCockpitStore.getState().selectThread(item.childThreadId)}
              aria-label={t("Open subagent thread")}
              className="shrink-0 cursor-pointer rounded-[var(--radius-control)] px-1.5 py-0.5 text-2xs text-[var(--ink-muted)] hover:bg-[var(--surface-active)] hover:text-[var(--ink-primary)]"
            >
              {t("Open thread")}
            </button>
          ) : null}
          <button
            type="button"
            onClick={toggleExpanded}
            aria-expanded={expanded}
            aria-label={expanded ? t("Collapse subagent details") : t("Expand subagent details")}
            className="inline-flex h-5 w-5 shrink-0 cursor-pointer items-center justify-center rounded-[var(--radius-control)] hover:bg-[var(--surface-active)]"
          >
            <TrailingChevron expanded={expanded} />
          </button>
        </div>
        {expanded ? (
          <CommandRowExpanded
            kind="subagent"
            threadId={owningThreadId}
            item={item}
            projectRoot={projectRoot}
            onOpenImage={onOpenImage}
          />
        ) : null}
      </div>
    );
  }

  if (item.type === "command_execution") {
    const isStopped = item.status === "cancelled" || item.status === "interrupted";
    const failed =
      !isStopped &&
      (item.status === "failed" ||
        item.outputIndicatesFailure ||
        (item.exitCode !== undefined && item.exitCode !== 0));
    const running =
      !failed && !isStopped && (item.status === "running" || item.status === "pending");
    const trimmedTitle = localizedActivityTitle(item, t) ?? item.title?.trim() ?? "";
    const trimmedInput = item.input.trim();
    const displayInput = stripLeadingProjectCd(trimmedInput, projectRoot);
    const hasDistinctTitle = trimmedTitle.length > 0 && trimmedTitle !== trimmedInput;
    const runningBinary = running ? commandBinary(displayInput) : null;

    return (
      <div>
        <button
          type="button"
          onClick={toggleExpanded}
          aria-expanded={expanded}
          title={trimmedInput || trimmedTitle || undefined}
          className={workLogTriggerClass({
            failed: failed && !recoveredFailure,
            running,
            expanded,
            subtle: subtle || recoveredFailure,
          })}
          {...signalAttrs(failed && !recoveredFailure ? "failed" : "command", running)}
        >
          {running ? (
            <RunningDot />
          ) : failed && !recoveredFailure ? (
            <AlertCircle className="h-3.5 w-3.5 shrink-0 text-[var(--status-failed)]" />
          ) : (
            <Terminal className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]" />
          )}
          <span className="flex min-w-0 flex-1 items-baseline gap-2 overflow-hidden">
            {hasDistinctTitle ? (
              <>
                <span className="min-w-0 max-w-[45%] truncate">{trimmedTitle}</span>
                {displayInput ? (
                  <span className="min-w-0 flex-1 truncate font-mono text-xs text-[var(--ink-muted)]">
                    {displayInput}
                  </span>
                ) : null}
              </>
            ) : (
              <span className="min-w-0 flex-1 truncate font-mono text-xs">
                {displayInput || trimmedTitle || t("Command")}
              </span>
            )}
          </span>
          {running && runningBinary !== null ? (
            <HudTag tone="cyan">{t("TOOL_RUN · {tool}", { tool: runningBinary })}</HudTag>
          ) : null}
          <ItemDurationMeta item={item} running={running} />
          {isStopped ? (
            <HudTag tone="muted">{t("stopped")}</HudTag>
          ) : failed && recoveredFailure ? (
            <HudTag tone="muted" className="tabular-nums">
              {item.exitCode !== undefined && item.exitCode !== 0
                ? t("exit {code} · recovered", { code: item.exitCode })
                : t("recovered")}
            </HudTag>
          ) : failed ? (
            <FailTag>
              {item.exitCode !== undefined && item.exitCode !== 0
                ? t("exit {code}", { code: item.exitCode })
                : undefined}
            </FailTag>
          ) : null}
          <TrailingChevron expanded={expanded} />
        </button>
        {expanded ? (
          <CommandRowExpanded kind="command_execution" threadId={owningThreadId} item={item} />
        ) : null}
      </div>
    );
  }

  if (item.type === "reasoning") {
    const stripped = stripReasoningMarkdown(item.text);
    const running =
      Boolean(item.streaming) || item.status === "running" || item.status === "pending";
    const durationMs = computeItemDurationMs(item);
    const tailSnippet = stripped.length > 80 ? `…${stripped.slice(-80).trimStart()}` : stripped;
    const headPreview = stripped.slice(0, 96);

    return (
      <div>
        <button
          type="button"
          onClick={toggleExpanded}
          aria-expanded={expanded}
          className={workLogTriggerClass({ running, expanded, subtle: true, signal: false })}
        >
          {running ? (
            <RunningDot />
          ) : (
            <Brain className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]" />
          )}
          {running ? (
            <span className="flex min-w-0 flex-1 items-baseline gap-1.5 overflow-hidden">
              <HudTag tone="brand">{t("Thinking")}</HudTag>
              <ItemDurationMeta item={item} running={true} />
              {tailSnippet ? (
                <span className="min-w-0 truncate text-xs text-[var(--ink-muted)]">
                  {tailSnippet}
                </span>
              ) : null}
            </span>
          ) : durationMs !== null && durationMs >= 1_000 ? (
            <span className="flex min-w-0 flex-1 items-baseline gap-1.5 overflow-hidden">
              <span className="shrink-0 text-[var(--ink-secondary)]">
                {t("Thought for {duration}", {
                  duration: formatDurationMs(durationMs, "detailed", t),
                })}
              </span>
              {headPreview ? (
                <span className="min-w-0 truncate text-[var(--ink-muted)]">{headPreview}</span>
              ) : null}
            </span>
          ) : (
            <span className="min-w-0 flex-1 truncate">{headPreview || t("Reasoning")}</span>
          )}
          <TrailingChevron expanded={expanded} />
        </button>
        {expanded ? (
          <div className="mt-1 ml-[7px] max-h-80 overflow-x-hidden overflow-y-auto border-l border-[var(--hairline-strong)] pl-4 text-xs text-[var(--ink-secondary)]">
            <MarkdownContent
              markdown={item.text}
              streaming={running}
              compact={true}
              projectRoot={projectRoot}
              onOpenImage={onOpenImage}
            />
          </div>
        ) : null}
      </div>
    );
  }

  if (item.type === "file_change") {
    const failed = item.status === "failed";
    const running = item.status === "running" || item.status === "pending";
    const relPath = relativizePath(item.fileName, projectRoot);
    return (
      <div>
        <button
          type="button"
          onClick={toggleExpanded}
          aria-expanded={expanded}
          className={workLogTriggerClass({ failed, running, expanded, subtle })}
          {...signalAttrs(failed ? "failed" : "file_change", running)}
        >
          {running ? (
            <RunningDot />
          ) : failed ? (
            <AlertCircle className="h-3.5 w-3.5 shrink-0 text-[var(--status-failed)]" />
          ) : (
            <FileDiff className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]" />
          )}
          <span className="flex min-w-0 flex-1 items-baseline gap-1.5 overflow-hidden">
            {item.fileName ? (
              <SplitFilePath path={relPath} />
            ) : (
              <span className="truncate">
                {localizedActivityTitle(item, t) ?? (item.title || t("File change"))}
              </span>
            )}
          </span>
          <DiffStat additions={item.additions} deletions={item.deletions} />
          <ItemDurationMeta item={item} running={running} />
          {failed ? <FailTag /> : null}
          <TrailingChevron expanded={expanded} />
        </button>
        {expanded ? (
          <CommandRowExpanded kind="file_change" item={item} projectRoot={projectRoot} />
        ) : null}
      </div>
    );
  }

  if (item.type === "file_search") {
    const failed = item.status === "failed";
    const running = item.status === "running" || item.status === "pending";
    const matchCount = item.results?.length;
    const rawPattern = item.pattern ? relativizePath(item.pattern, projectRoot) : null;
    return (
      <div>
        <button
          type="button"
          onClick={toggleExpanded}
          aria-expanded={expanded}
          className={workLogTriggerClass({ failed, running, expanded, subtle })}
          {...signalAttrs(failed ? "failed" : "search", running)}
        >
          {running ? (
            <RunningDot />
          ) : failed ? (
            <AlertCircle className="h-3.5 w-3.5 shrink-0 text-[var(--status-failed)]" />
          ) : (
            <Search className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]" />
          )}
          <span className="min-w-0 flex-1 truncate">
            {item.title ? (
              (localizedActivityTitle(item, t) ?? item.title)
            ) : rawPattern ? (
              <span className="font-mono text-xs">{rawPattern}</span>
            ) : (
              t("File search")
            )}
          </span>
          {matchCount !== undefined ? (
            <span className="tabular-nums shrink-0 text-2xs text-[var(--ink-muted)]">
              {t(matchCount === 1 ? "{count} match" : "{count} matches", { count: matchCount })}
            </span>
          ) : null}
          <ItemDurationMeta item={item} running={running} />
          {failed ? <FailTag /> : null}
          <TrailingChevron expanded={expanded} />
        </button>
        {expanded ? (
          <CommandRowExpanded kind="file_search" item={item} projectRoot={projectRoot} />
        ) : null}
      </div>
    );
  }

  if (item.type === "web_search") {
    const failed = item.status === "failed";
    const running = item.status === "running" || item.status === "pending";
    const resultCount = item.results?.length;
    return (
      <div>
        <button
          type="button"
          onClick={toggleExpanded}
          aria-expanded={expanded}
          className={workLogTriggerClass({ failed, running, expanded, subtle })}
          {...signalAttrs(failed ? "failed" : "web", running)}
        >
          {running ? (
            <RunningDot />
          ) : failed ? (
            <AlertCircle className="h-3.5 w-3.5 shrink-0 text-[var(--status-failed)]" />
          ) : (
            <Globe className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]" />
          )}
          <span className="min-w-0 flex-1 truncate">
            {localizedActivityTitle(item, t) ??
              (item.title || item.patterns?.join(", ") || t("Web search"))}
          </span>
          {resultCount !== undefined ? (
            <span className="tabular-nums shrink-0 text-2xs text-[var(--ink-muted)]">
              {t(resultCount === 1 ? "{count} result" : "{count} results", { count: resultCount })}
            </span>
          ) : null}
          <ItemDurationMeta item={item} running={running} />
          {failed ? <FailTag /> : null}
          <TrailingChevron expanded={expanded} />
        </button>
        {expanded ? <CommandRowExpanded kind="web_search" item={item} /> : null}
      </div>
    );
  }

  if (item.type === "todo_list") {
    const doneCount = item.steps.filter((step) => step.status === "completed").length;
    const skippedCount = item.steps.filter((step) => step.status === "skipped").length;
    const hasFailed = item.steps.some((step) => step.status === "failed");
    const hasRunning = item.steps.some((step) => step.status === "running");
    const allDone =
      item.steps.length > 0 && doneCount + skippedCount === item.steps.length && !hasFailed;
    const displayLabel = planDeltaLabel || item.explanation || item.title || t("Checklist update");

    return (
      <div>
        <button
          type="button"
          onClick={toggleExpanded}
          aria-expanded={expanded}
          className={workLogTriggerClass({
            failed: hasFailed,
            running: hasRunning,
            expanded,
            subtle,
            signal: false,
          })}
        >
          {hasFailed ? (
            <AlertCircle className="h-3.5 w-3.5 shrink-0 text-[var(--status-failed)]" />
          ) : allDone ? (
            <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-[var(--status-success)]" />
          ) : hasRunning ? (
            <CircleDashed className="h-3.5 w-3.5 shrink-0 text-[var(--status-working)]" />
          ) : (
            <span
              aria-hidden="true"
              className="inline-block h-3.5 w-3.5 shrink-0 rounded-full border-[1.5px] border-[var(--ink-muted)]"
            />
          )}
          <span className="min-w-0 flex-1 truncate">{displayLabel}</span>
          <span className="tabular-nums shrink-0 font-mono text-2xs text-[var(--ink-muted)]">
            {doneCount}/{item.steps.length}
          </span>
          <TrailingChevron expanded={expanded} />
        </button>
        {expanded ? (
          <CommandRowExpanded kind="todo_list" item={item} onJumpToPlan={onJumpToPlan} />
        ) : null}
      </div>
    );
  }

  if (item.type === "notification") {
    const watchKind = threadWatchKind(item);
    if (watchKind !== null) return <ThreadWatchRow item={item} kind={watchKind} />;
  }

  const questionAttachments =
    item.type === "user_input_request" && item.questionAnswer !== undefined
      ? Object.values(item.questionAnswer.attachmentsByQuestionId).flat()
      : [];
  let compactText = item.title || item.type;
  if (item.type === "notification") compactText = displayWorkNotice(item, t);
  else if (item.type === "handoff")
    compactText = t("Context handoff ({strategy})", { strategy: item.strategy });
  else if (item.type === "run_interrupt_request") {
    compactText =
      item.status === "failed"
        ? t("Stop failed. {message}", { message: item.message })
        : item.unresponsiveAt
          ? t("Stop requested. Provider did not respond.")
          : item.message === "Stopped by user"
            ? t("Stop requested")
            : t("Stop requested · {message}", { message: item.message });
  } else if (item.type === "run_interrupt_result") {
    compactText =
      item.status === "failed"
        ? t("Stop failed. {message}", { message: item.message })
        : item.message === "Stopped by user" || item.message === "Stopped by the provider"
          ? t(item.message)
          : item.message;
  } else if (item.type === "approval_request") {
    compactText =
      item.prompt ||
      t("Approval ({kind}): {status}", {
        kind: item.requestKind,
        status: translateTurnItemStatus(item.status, t),
      });
  } else if (item.type === "user_input_request") {
    compactText = t("Question ({count}): {status}", {
      count: item.questions.length,
      status: translateTurnItemStatus(item.status, t),
    });
  } else if (item.type === "secret_request") {
    compactText = t("Secret request ({label}): {status}", {
      label: item.label,
      status: translateSecretStatus(item.secretStatus, t),
    });
  }

  const failed = item.status === "failed";
  const running = item.status === "running" || item.status === "pending";

  return (
    <>
      <div
        {...(failed ? signalAttrs("failed") : {})}
        className={`flex min-h-[26px] items-center gap-2 rounded-[var(--radius-control)] px-1.5 py-0.5 text-ui ${
          failed
            ? "hud-signal text-[var(--ink-secondary)]"
            : running
              ? "text-[var(--ink-primary)]"
              : "text-[var(--ink-muted)]"
        }`}
      >
        {running ? (
          <RunningDot />
        ) : failed ? (
          <AlertCircle className="h-3.5 w-3.5 shrink-0 text-[var(--status-failed)]" />
        ) : (
          <Info className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]" />
        )}
        <span className="min-w-0 flex-1 truncate">{compactText}</span>
        <ItemDurationMeta item={item} running={running} />
        {failed ? (
          <HudTag tone="fail">{translateTurnItemStatus(item.status, t)}</HudTag>
        ) : item.status === "cancelled" ? (
          <HudTag tone="muted">{translateTurnItemStatus(item.status, t)}</HudTag>
        ) : null}
      </div>
      {questionAttachments.length > 0 ? (
        <MessageAttachments
          attachments={questionAttachments}
          onOpenImage={onOpenImage}
          downloadFiles
        />
      ) : null}
    </>
  );
});
