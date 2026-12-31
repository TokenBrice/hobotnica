import type {
  WireComposerContextRecord,
  WireOrchestrationV2AssistantMessageTurnItem,
  WireOrchestrationV2ModelSwitch,
  WireOrchestrationV2UserMessageTurnItem,
} from "@hobotnica/contracts/cockpitWireTypes";
import { Check, Copy } from "lucide-react";
import { memo, useCallback, useMemo, useRef, useState, type CSSProperties } from "react";

import { useLanguage, useT } from "../../i18n/index.ts";
import { formatRelativeAge, type LightboxImage } from "../../state/cockpitHelpers.ts";
import { useCockpitStore } from "../../state/cockpitStore.ts";
import { useSharedClock } from "../../state/elapsedTimer.ts";
import { localizeModelName, localizeOptionLabel } from "../../state/modelDisplay.ts";
import { formatModelEffortLabel } from "../../state/providerOptions.ts";
import { useObservedMeasurement } from "../../state/useElementSize.ts";
import { HudTag } from "../commandRowShared.tsx";
import { MarkdownContent } from "../MarkdownContent.tsx";
import { MessageAttachments } from "../MessageAttachments.tsx";
import {
  QuoteInReplyButton,
  readSelectionWithin,
  useQuoteInReply,
  useQuoteIntoDraft,
} from "../QuoteIntoDraft.tsx";
import { pickReplyExcerpt } from "../quoteExcerpt.ts";
import { MessageSenderBadge, useMessageSender } from "../TimelineSourceThread.tsx";
import { useCopyFeedback } from "../useTimedFeedback.ts";

const USER_MESSAGE_COLLAPSE_CHAR_THRESHOLD = 600;
const USER_MESSAGE_COLLAPSE_LINE_THRESHOLD = 9;
const USER_MESSAGE_COLLAPSE_MAX_PX = 176;
const USER_MESSAGE_LINE_HEIGHT_PX = 22;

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

const RelativeAgeBadge = memo(function RelativeAgeBadge({
  iso,
  tooltipPlacement = "top",
}: {
  readonly iso: string;
  readonly tooltipPlacement?: "top" | "bottom" | undefined;
}) {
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
          className={
            tooltipPlacement === "bottom"
              ? "msg-age-tooltip-bottom pointer-events-none absolute right-0 bottom-full z-[var(--z-popover)] mb-1 hidden whitespace-nowrap rounded-[var(--radius-chip)] border border-[var(--hairline-strong)] bg-[var(--surface-popover)] px-1.5 py-0.5 font-mono text-2xs text-[var(--ink-primary)] shadow-[var(--shadow-popover)] group-hover/time:block"
              : "pointer-events-none absolute right-0 bottom-full z-[var(--z-popover)] mb-1 hidden whitespace-nowrap rounded-[var(--radius-chip)] border border-[var(--hairline-strong)] bg-[var(--surface-popover)] px-1.5 py-0.5 font-mono text-2xs text-[var(--ink-primary)] shadow-[var(--shadow-popover)] group-hover/time:block"
          }
        >
          {wallTime}
        </span>
      ) : null}
    </span>
  );
});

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

export const UserMessageRow = memo(function UserMessageRow({
  threadId,
  reveal,
  item,
  onOpenImage,
}: {
  readonly threadId?: string | undefined;
  readonly reveal: boolean;
  readonly item: WireOrchestrationV2UserMessageTurnItem;
  readonly onOpenImage: (images: ReadonlyArray<LightboxImage>, index: number) => void;
}) {
  const t = useT("timeline");
  const selectThread = useCockpitStore((state) => state.selectThread);
  const sender = useMessageSender(item, threadId);
  const isDispatched = sender.tier !== "human";

  const isSteer = item.inputIntent === "steer" || item.inputIntent === "promoted_queued_to_steer";
  const hasSecondaryProvenanceChips =
    isSteer ||
    Boolean(item.freshContext) ||
    Boolean(item.scheduledTaskId) ||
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
  const cardAriaLabel =
    sender.tier === "global-cos"
      ? sender.title
        ? t("Global Chief of Staff message from {sender}", { sender: sender.title })
        : t("Global Chief of Staff message")
      : sender.tier === "project-cos"
        ? sender.title
          ? t("Project Chief of Staff message from {sender}", { sender: sender.title })
          : t("Project Chief of Staff message")
        : sender.tier === "agent"
          ? sender.title
            ? t("Thread message from {sender}", { sender: sender.title })
            : t("Message from another thread")
          : item.createdBy === "user"
            ? t("Human message")
            : t("Automatic message");
  const dispatchGlyph =
    sender.tier === "global-cos" ? "»" : sender.tier === "project-cos" ? "▸" : "▹";

  const copyButton = item.text ? (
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
  ) : null;

  const messageBody = (
    <>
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
    </>
  );

  const secondaryChips = hasSecondaryProvenanceChips ? (
    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
      {isSteer ? (
        <HudTag tone="cyan">
          {item.providerTurnId === null ? t("interrupt & restart") : t("steer")}
        </HudTag>
      ) : null}
      {item.freshContext ? <HudTag tone="muted">{t("fresh context")}</HudTag> : null}
      {item.scheduledTaskId ? <HudTag tone="muted">{t("scheduled")}</HudTag> : null}
      {item.workflowScript ? <HudTag tone="muted">{t("workflow")}</HudTag> : null}
      {item.modelSwitch ? <ModelSwitchTag {...item.modelSwitch} /> : null}
    </div>
  ) : null;

  return (
    <div
      data-message-role="user"
      data-message-item-id={item.id}
      data-sender-tier={sender.tier}
      className="group flex flex-col"
    >
      <article
        aria-label={cardAriaLabel}
        data-sender-tier={sender.tier}
        className="hud-operator-frame hud-chamfer-sm relative rounded-[var(--radius-card)] border border-[var(--hairline-subtle)] border-l-2 border-l-[var(--syn-cyan)] bg-[var(--surface-panel)] py-2.5 pr-3.5 pl-8 text-sm leading-[22px] text-[var(--ink-primary)] shadow-[var(--edge-light)]"
      >
        {isDispatched ? (
          <>
            <div className="msg-dispatch-head">
              <MessageSenderBadge sender={sender} variant="pill" />
              <div className="msg-dispatch-actions">
                {copyButton}
                <RelativeAgeBadge iso={item.updatedAt} tooltipPlacement="bottom" />
              </div>
            </div>
            <div className="msg-dispatch-body">
              {item.text ? (
                <span
                  aria-hidden="true"
                  className="hud-operator-caret msg-dispatch-caret pointer-events-none select-none font-mono text-sm leading-[22px]"
                >
                  {dispatchGlyph}
                </span>
              ) : null}
              {messageBody}
            </div>
          </>
        ) : (
          <>
            <span
              aria-hidden="true"
              className="hud-operator-caret pointer-events-none absolute top-2.5 left-3 select-none font-mono text-sm leading-[22px]"
            >
              ›
            </span>
            {messageBody}
          </>
        )}
      </article>

      {isDispatched ? (
        secondaryChips !== null ? (
          <div className="mt-1 flex items-center justify-between gap-2 px-1 text-2xs text-[var(--ink-muted)]">
            {secondaryChips}
          </div>
        ) : null
      ) : (
        <div className="mt-1 flex items-center justify-between gap-2 px-1 text-2xs text-[var(--ink-muted)]">
          {secondaryChips ?? <div className="flex min-w-0 flex-wrap items-center gap-1.5" />}

          <div
            className={`flex shrink-0 items-center gap-1.5 transition-opacity ${
              copied || hasSecondaryProvenanceChips
                ? "opacity-100"
                : "opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 [@media(hover:none)]:opacity-100"
            }`}
          >
            {copyButton}
            <RelativeAgeBadge iso={item.updatedAt} />
          </div>
        </div>
      )}
    </div>
  );
});

export const AssistantMessageRow = memo(function AssistantMessageRow({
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
