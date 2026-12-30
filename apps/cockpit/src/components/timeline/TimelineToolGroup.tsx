import type {
  WireOrchestrationV2ProjectedTurnItem,
  WireOrchestrationV2TurnItem,
} from "@hobotnica/contracts/cockpitWireTypes";
import {
  AlertCircle,
  ChevronDown,
  ChevronRight,
  FileDiff,
  Globe,
  Layers,
  Search,
  Terminal,
} from "lucide-react";
import { memo, useEffect, useMemo, useState, type ReactNode } from "react";

import { useT } from "../../i18n/index.ts";
import type { ForwardedShortcutEvent, LightboxImage } from "../../state/cockpitHelpers.ts";
import { useCockpitStore } from "../../state/cockpitStore.ts";
import { formatDurationMs } from "../../state/elapsedTimer.ts";
import { commandOutputKey } from "../../state/store/commandOutput.ts";
import { CommandRow } from "../CommandRow.tsx";
import { DiffRatioBar, HudTag } from "../commandRowShared.tsx";
import { RelatedThreadRow } from "../TimelineSourceThread.tsx";
import { AssistantMessageRow } from "./TimelineMessageCard.tsx";
import {
  resolveSpacingClass,
  summarizeToolGroup,
  type TimelineDisplayEntry,
  type TurnLedgerEntry,
} from "./timelineRows.ts";

const FAILED_PREVIEW_MAX_LINES = 4;
const FILE_CHIP_LIMIT = 3;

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

export function FailedToolOutputPreview({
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

export const WorkLogGroupRow = memo(function WorkLogGroupRow({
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
                <DiffRatioBar additions={summary.additions} deletions={summary.deletions} />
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

export const TurnLedgerRow = memo(function TurnLedgerRow({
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
