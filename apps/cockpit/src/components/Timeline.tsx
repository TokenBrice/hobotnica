import type {
  WireChatAttachment,
  WireOrchestrationV2AssistantMessageTurnItem,
  WireOrchestrationV2DynamicToolTurnItem,
  WireOrchestrationV2ProjectedTurnItem,
  WireOrchestrationV2SubagentSummary,
  WireOrchestrationV2UserMessageTurnItem,
} from "@hobotnica/contracts/cockpitWireTypes";
import {
  ArrowDown,
  Check,
  CheckCircle2,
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
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import {
  extractHtmlRenderMeta,
  extractSentMessage,
  formatRelativeAge,
  type ForwardedShortcutEvent,
  type LightboxImage,
} from "../state/cockpitHelpers.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import {
  buildDelegationWaveLookups,
  groupFleetAgentsByWave,
  isCapabilitiesLookupToolItem,
  matchDelegationToolToWave,
  selectFleetAgentsForThread,
  type FleetWaveGroup,
} from "../state/fleetReducer.ts";
import { resolveProviderVisualMeta } from "../state/providerOptions.ts";
import { selectStickyTodoPlan } from "../state/threadSync.ts";
import { CommandRow } from "./CommandRow.tsx";
import { MarkdownContent } from "./MarkdownContent.tsx";
import { PanelErrorBoundary, retryableLazy } from "./PanelErrorBoundary.tsx";

const DelegationWaveCard = retryableLazy(() =>
  import("./DelegationWaveCard.tsx").then((mod) => ({ default: mod.DelegationWaveCard })),
);

const FOLLOW_BOTTOM_EPSILON_PX = 4;
const JUMP_LATEST_THRESHOLD_PX = 160;
const SCROLL_PERSIST_DEBOUNCE_MS = 250;
const BASE_STREAM_SIDE_PADDING_PX = 16;
const USER_MESSAGE_COLLAPSE_CHAR_THRESHOLD = 600;
const USER_MESSAGE_COLLAPSE_LINE_THRESHOLD = 9;
const EMPTY_SUBAGENT_SUMMARIES: ReadonlyArray<WireOrchestrationV2SubagentSummary> = [];

export interface TimelineProps {
  readonly threadId: string;
  readonly fleetVisible?: boolean;
  readonly onOpenImage: (images: ReadonlyArray<LightboxImage>, index: number) => void;
  readonly onForwardedShortcut?: ((shortcut: ForwardedShortcutEvent) => void) | undefined;
}

const AttachmentThumb = memo(function AttachmentThumb({
  attachment,
  onOpenImage,
}: {
  readonly attachment: WireChatAttachment;
  readonly onOpenImage: (images: ReadonlyArray<LightboxImage>, index: number) => void;
}) {
  const mintAssetUrl = useCockpitStore((state) => state.mintAssetUrl);
  const [imageUrl, setImageUrl] = useState<string | null>(null);
  const isImage = attachment.type === "image";

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mints inline asset URL for image message attachments
  useEffect(() => {
    if (!isImage) return;
    let cancelled = false;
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
        if (!cancelled) setImageUrl(res.relativeUrl);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [attachment.id, attachment.mimeType, attachment.name, isImage, mintAssetUrl]);

  if (isImage && imageUrl !== null) {
    return (
      <button
        type="button"
        onClick={() => onOpenImage([{ src: imageUrl, name: attachment.name }], 0)}
        className="cursor-pointer overflow-hidden rounded-md border border-[var(--hairline-strong)] bg-[var(--surface-rail)] hover:border-[var(--ink-secondary)]"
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
    <span className="inline-flex items-center gap-1 rounded-md border border-[var(--hairline-subtle)] bg-[var(--surface-rail)] px-2 py-1 font-mono text-[11px] text-[var(--ink-secondary)]">
      <Paperclip className="h-3 w-3" />
      <span className="max-w-[180px] truncate">{attachment.name}</span>
    </span>
  );
});

const UserMessageRow = memo(function UserMessageRow({
  item,
  onOpenImage,
}: {
  readonly item: WireOrchestrationV2UserMessageTurnItem;
  readonly onOpenImage: (images: ReadonlyArray<LightboxImage>, index: number) => void;
}) {
  const isSteer = item.inputIntent === "steer" || item.inputIntent === "promoted_queued_to_steer";
  const hasMetaChips = isSteer || Boolean(item.freshContext);
  const relativeAge = formatRelativeAge(item.updatedAt);
  const isLongPrompt =
    item.text.length > USER_MESSAGE_COLLAPSE_CHAR_THRESHOLD ||
    item.text.split("\n").length > USER_MESSAGE_COLLAPSE_LINE_THRESHOLD;
  const [expanded, setExpanded] = useState(false);

  return (
    <div
      data-message-role="user"
      data-message-item-id={item.id}
      className="group flex flex-col items-end py-1.5"
    >
      <div className="max-w-[82%] rounded-2xl bg-[var(--surface-message)] px-3.5 py-2.5 text-sm leading-relaxed text-[var(--ink-primary)]">
        {item.text ? (
          <div>
            <div
              className={
                isLongPrompt && !expanded ? "relative max-h-44 overflow-hidden" : undefined
              }
            >
              <div className="whitespace-pre-wrap break-words text-sm leading-relaxed text-[var(--ink-primary)]">
                {item.text}
              </div>
              {isLongPrompt && !expanded ? (
                <div
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-x-0 bottom-0 h-12 bg-gradient-to-t from-[var(--surface-message)] to-transparent"
                />
              ) : null}
            </div>
            {isLongPrompt ? (
              <button
                type="button"
                aria-expanded={expanded}
                onClick={() => setExpanded((prev) => !prev)}
                className="mt-1.5 inline-flex cursor-pointer items-center text-xs font-medium text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
              >
                {expanded ? "Show less" : "Show full message"}
              </button>
            ) : null}
          </div>
        ) : null}

        {item.attachments.length > 0 ? (
          <div className={item.text ? "mt-2 flex flex-wrap gap-2" : "flex flex-wrap gap-2"}>
            {item.attachments.map((attachment) => (
              <AttachmentThumb
                key={attachment.id}
                attachment={attachment}
                onOpenImage={onOpenImage}
              />
            ))}
          </div>
        ) : null}
      </div>

      {hasMetaChips || relativeAge ? (
        <div
          className={`mt-1 flex items-center justify-end gap-1.5 px-1 text-[11px] text-[var(--ink-muted)] ${
            hasMetaChips
              ? ""
              : "opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100"
          }`}
        >
          {isSteer ? (
            <span className="rounded-full bg-[var(--surface-subtle)] px-2 py-0.5 font-mono text-[10px] text-[var(--ink-secondary)]">
              steer
            </span>
          ) : null}
          {item.freshContext ? (
            <span className="rounded-full bg-[var(--surface-subtle)] px-2 py-0.5 font-mono text-[10px] text-[var(--ink-secondary)]">
              fresh context
            </span>
          ) : null}
          {relativeAge ? (
            <span className="tabular-nums font-mono text-[11px] text-[var(--ink-muted)]">
              {relativeAge}
            </span>
          ) : null}
        </div>
      ) : null}
    </div>
  );
});

const AssistantMessageRow = memo(function AssistantMessageRow({
  item,
  projectRoot,
  providerColorVar,
  onOpenImage,
}: {
  readonly item: WireOrchestrationV2AssistantMessageTurnItem;
  readonly projectRoot?: string | null | undefined;
  readonly providerColorVar: string;
  readonly onOpenImage: (images: ReadonlyArray<LightboxImage>, index: number) => void;
}) {
  const [copied, setCopied] = useState(false);

  const handleCopy = () => {
    void globalThis.navigator?.clipboard?.writeText(item.text).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  };

  return (
    <div data-message-role="assistant" data-message-item-id={item.id} className="group py-1.5">
      <MarkdownContent markdown={item.text} projectRoot={projectRoot} onOpenImage={onOpenImage} />

      {item.attachments && item.attachments.length > 0 ? (
        <div className="mt-2 flex flex-wrap gap-2">
          {item.attachments.map((attachment) => (
            <AttachmentThumb
              key={attachment.id}
              attachment={attachment}
              onOpenImage={onOpenImage}
            />
          ))}
        </div>
      ) : null}

      <div className="mt-1 flex items-center justify-between gap-2 text-[11px] text-[var(--ink-muted)]">
        <div className="flex items-center gap-1.5">
          {item.streaming ? (
            <span className="inline-flex items-center gap-1.5 rounded-full border border-[var(--hairline-subtle)] bg-[var(--surface-panel)] px-2 py-0.5 font-mono text-[10.5px] text-[var(--ink-secondary)]">
              <span
                aria-hidden="true"
                className="h-1.5 w-1.5 shrink-0 rounded-full"
                style={{ backgroundColor: providerColorVar }}
              />
              Generating
            </span>
          ) : null}
        </div>
        <div className="flex items-center gap-1.5 opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100">
          <button
            type="button"
            onClick={handleCopy}
            aria-label="Copy assistant response"
            className="inline-flex cursor-pointer items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
          >
            {copied ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
            {copied ? "Copied" : "Copy"}
          </button>
          <span className="tabular-nums font-mono text-[11px]">
            {formatRelativeAge(item.updatedAt)}
          </span>
        </div>
      </div>
    </div>
  );
});

const TimelineRow = memo(function TimelineRow({
  threadId,
  row,
  projectRoot,
  providerColorVar,
  showRawDelegationTools,
  spacingClass,
  loadingDeferred,
  onExpandDeferredWork,
  onOpenImage,
  onForwardedShortcut,
}: {
  readonly threadId: string;
  readonly row: WireOrchestrationV2ProjectedTurnItem;
  readonly projectRoot: string | null;
  readonly providerColorVar: string;
  readonly showRawDelegationTools: boolean;
  readonly spacingClass: string;
  readonly loadingDeferred: boolean;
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

  return (
    <div className={`timeline-item space-y-1.5 ${spacingClass}`.trim()}>
      {deferred !== undefined ? (
        <div className="flex justify-center py-0.5">
          <button
            type="button"
            disabled={loadingDeferred}
            onClick={() => onExpandDeferredWork(deferred.cursor, row.sourceItemId)}
            className="tabular-nums inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-[var(--hairline-strong)] bg-[var(--surface-panel)] px-3 py-1 text-[11px] text-[var(--ink-secondary)] hover:border-[var(--ink-secondary)] hover:text-[var(--ink-primary)] disabled:opacity-50"
          >
            <Layers className="h-3 w-3" />
            {loadingDeferred
              ? "Loading tool activity..."
              : `Show ${deferred.itemCount} collapsed work steps`}
          </button>
        </div>
      ) : null}

      {row.item.type === "user_message" ? (
        <UserMessageRow item={row.item} onOpenImage={onOpenImage} />
      ) : row.item.type === "assistant_message" ? (
        <AssistantMessageRow
          item={row.item}
          projectRoot={projectRoot}
          providerColorVar={providerColorVar}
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
} {
  const count = rows.length;
  const firstType = rows[0]?.item.type;
  const homogeneous = firstType !== undefined && rows.every((row) => row.item.type === firstType);

  if (homogeneous && firstType === "command_execution") {
    return { label: `Ran ${count} commands`, kind: "command" };
  }
  if (homogeneous && firstType === "file_search") {
    return { label: `Searched ${count} files`, kind: "file_search" };
  }
  if (homogeneous && firstType === "file_change") {
    return { label: `Edited ${count} files`, kind: "file_change" };
  }
  if (homogeneous && firstType === "web_search") {
    return { label: `Searched the web ${count} times`, kind: "web_search" };
  }
  return { label: `Ran ${count} actions`, kind: "mixed" };
}

const WorkLogGroupRow = memo(function WorkLogGroupRow({
  threadId,
  rows,
  projectRoot,
  spacingClass,
  onOpenImage,
  onForwardedShortcut,
}: {
  readonly threadId: string;
  readonly rows: ReadonlyArray<WireOrchestrationV2ProjectedTurnItem>;
  readonly projectRoot: string | null;
  readonly spacingClass: string;
  readonly onOpenImage: (images: ReadonlyArray<LightboxImage>, index: number) => void;
  readonly onForwardedShortcut?: ((shortcut: ForwardedShortcutEvent) => void) | undefined;
}) {
  const [expanded, setExpanded] = useState(false);
  const summary = summarizeToolGroup(rows);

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
    <div data-work-log-group="true" className={`timeline-item ${spacingClass}`.trim()}>
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((prev) => !prev)}
        className="flex min-h-6 w-full cursor-pointer items-center gap-2 rounded-md px-1.5 py-0.5 text-left text-[13px] text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-secondary)]"
      >
        <GroupIcon className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]" />
        <span className="min-w-0 flex-1 truncate">{summary.label}</span>
        {expanded ? (
          <ChevronDown className="h-3 w-3 shrink-0 opacity-60" />
        ) : (
          <ChevronRight className="h-3 w-3 shrink-0 opacity-60" />
        )}
      </button>

      {expanded ? (
        <div className="mt-0.5 ml-2.5 space-y-0.5 border-l border-[var(--hairline-subtle)] pl-2.5">
          {rows.map((row) => {
            const owningThreadId = row.sourceThreadId || row.item.threadId || threadId;
            return (
              <CommandRow
                key={`${row.sourceThreadId}:${row.sourceItemId}`}
                threadId={owningThreadId}
                sourceThreadId={row.sourceThreadId}
                item={row.item}
                projectRoot={projectRoot}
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
    }
  | {
      readonly kind: "wave";
      readonly key: string;
      readonly wave: FleetWaveGroup;
      readonly deferredRows: Array<WireOrchestrationV2ProjectedTurnItem>;
      readonly foldedDelegationTools: Array<WireOrchestrationV2DynamicToolTurnItem>;
    };

type TimelineDisplayEntry =
  | RawDisplayEntry
  | {
      readonly kind: "tool_group";
      readonly key: string;
      readonly rows: ReadonlyArray<WireOrchestrationV2ProjectedTurnItem>;
    };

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
      return true;
    case "dynamic_tool":
      return (
        extractHtmlRenderMeta(item.output) === null && extractSentMessage(item.output) === null
      );
    default:
      return false;
  }
}

function isConversationalEntry(entry: TimelineDisplayEntry): boolean {
  return (
    entry.kind === "row" &&
    (entry.row.item.type === "user_message" || entry.row.item.type === "assistant_message")
  );
}

export function Timeline({
  threadId,
  fleetVisible = false,
  onOpenImage,
  onForwardedShortcut,
}: TimelineProps) {
  const projection = useCockpitStore((state) => state.activeThread.projection);
  const hasMoreHistory = useCockpitStore((state) => state.activeThread.hasMoreHistory);
  const loadingOlderHistory = useCockpitStore((state) => state.activeThread.loadingOlderHistory);
  const loadingDeferredWorkCursors = useCockpitStore(
    (state) => state.activeThread.loadingDeferredWorkCursors,
  );
  const activeThreadError = useCockpitStore((state) => state.activeThread.error);
  const subagentTelemetryByKey = useCockpitStore((state) => state.subagentTelemetryByKey);
  const threadSubagentsEntries = useCockpitStore(
    (state) => state.threadSubagentsByThreadId[threadId]?.entries ?? EMPTY_SUBAGENT_SUMMARIES,
  );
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

  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const lastScrollbarGutterRef = useRef<number | null>(null);
  const scrollStateRef = useRef({
    scrollTop: 0,
    isFollowingBottom: true,
    lastScrollHeight: 0,
  });
  const restoredForThreadRef = useRef<string | null>(null);
  const lastContentSignatureRef = useRef<string>("");
  const showJumpLatestRef = useRef(false);
  const persistTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingPersistRef = useRef<{
    readonly threadId: string;
    readonly scrollTop: number;
    readonly followBottom: boolean;
  } | null>(null);

  const [showJumpLatest, setShowJumpLatest] = useState(false);
  const [todoExpanded, setTodoExpanded] = useState(false);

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
  const stickyTodo = selectStickyTodoPlan(projection);
  const providerColorVar = resolveProviderVisualMeta(
    projection?.thread.modelSelection.instanceId ?? projection?.thread.providerInstanceId,
  ).colorVar;

  const fleetAgents = useMemo(
    () =>
      selectFleetAgentsForThread({
        threadId,
        telemetryByKey: subagentTelemetryByKey,
        summaries: threadSubagentsEntries,
        projection,
      }),
    [projection, subagentTelemetryByKey, threadId, threadSubagentsEntries],
  );

  const fleetWaves = useMemo(() => groupFleetAgentsByWave(fleetAgents, "all"), [fleetAgents]);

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

  const displayEntries = useMemo<ReadonlyArray<TimelineDisplayEntry>>(() => {
    const rawEntries: RawDisplayEntry[] = [];
    const waveEntryById = new Map<string, Extract<RawDisplayEntry, { kind: "wave" }>>();

    for (const row of visibleRows) {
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
            wave: matchedWave,
            deferredRows: row.item.deferredWork !== undefined ? [row] : [],
            foldedDelegationTools: [row.item],
          };
          waveEntryById.set(matchedWave.waveId, waveEntry);
          rawEntries.push(waveEntry);
          continue;
        }
      }

      rawEntries.push({
        kind: "row",
        key: `${row.sourceThreadId}:${row.sourceItemId}`,
        row,
      });
    }

    if (showRawDelegationTools) {
      return rawEntries;
    }

    const grouped: TimelineDisplayEntry[] = [];
    let toolRun: Array<Extract<RawDisplayEntry, { kind: "row" }>> = [];

    const flushToolRun = () => {
      if (toolRun.length === 0) return;
      if (toolRun.length === 1) {
        grouped.push(toolRun[0]!);
      } else {
        const first = toolRun[0]!;
        grouped.push({
          kind: "tool_group",
          key: `tool-group:${first.row.sourceThreadId}:${first.row.sourceItemId}`,
          rows: toolRun.map((entry) => entry.row),
        });
      }
      toolRun = [];
    };

    for (const entry of rawEntries) {
      if (entry.kind === "row" && isGroupableCompletedToolRow(entry.row)) {
        toolRun.push(entry);
        continue;
      }
      flushToolRun();
      grouped.push(entry);
    }
    flushToolRun();

    return grouped;
  }, [delegationWaveLookups, showRawDelegationTools, visibleRows, waveByTurnItemId]);

  const lastRow = visibleRows.at(-1);
  const lastRowTextLength =
    lastRow?.item.type === "assistant_message" || lastRow?.item.type === "reasoning"
      ? lastRow.item.text.length
      : 0;
  const contentSignature =
    projection === null
      ? ""
      : `${visibleRows.length}:${lastRow?.sourceThreadId ?? ""}:${lastRow?.sourceItemId ?? ""}:${lastRow?.item.updatedAt ?? ""}:${lastRowTextLength}:${projection.updatedAt}`;

  const flushPendingScrollPersist = useCallback(() => {
    if (persistTimerRef.current !== null) {
      clearTimeout(persistTimerRef.current);
      persistTimerRef.current = null;
    }
    const pending = pendingPersistRef.current;
    if (pending !== null) {
      pendingPersistRef.current = null;
      useCockpitStore.getState().setThreadScrollPosition(pending.threadId, {
        scrollTop: pending.scrollTop,
        followBottom: pending.followBottom,
      });
    }
  }, []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- flushes debounced scroll position on window pagehide, thread switch, and unmount
  useEffect(() => {
    const handlePageHide = () => {
      flushPendingScrollPersist();
    };
    globalThis.window?.addEventListener("pagehide", handlePageHide);
    return () => {
      globalThis.window?.removeEventListener("pagehide", handlePageHide);
      if (pendingPersistRef.current?.threadId === threadId) {
        flushPendingScrollPersist();
      }
    };
  }, [flushPendingScrollPersist, threadId]);

  const hasProjection = projection !== null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- restores initial persisted scroll once per thread and follows bottom only when content updates while anchored
  useLayoutEffect(() => {
    const el = scrollerRef.current;
    if (!el) return;
    syncScrollbarGutter(el);
    if (!hasProjection) return;

    if (restoredForThreadRef.current !== threadId) {
      restoredForThreadRef.current = threadId;
      lastContentSignatureRef.current = contentSignature;
      const initialPersisted = useCockpitStore.getState().scrollByThreadId[threadId] ?? null;
      if (initialPersisted && !initialPersisted.followBottom) {
        el.scrollTop = initialPersisted.scrollTop;
        scrollStateRef.current = {
          scrollTop: initialPersisted.scrollTop,
          isFollowingBottom: false,
          lastScrollHeight: el.scrollHeight,
        };
        const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
        const shouldShow = distanceFromBottom > JUMP_LATEST_THRESHOLD_PX;
        if (showJumpLatestRef.current !== shouldShow) {
          showJumpLatestRef.current = shouldShow;
          setShowJumpLatest(shouldShow);
        }
        return;
      }
      const bottomTop = Math.max(0, el.scrollHeight - el.clientHeight);
      el.scrollTop = bottomTop;
      scrollStateRef.current = {
        scrollTop: bottomTop,
        isFollowingBottom: true,
        lastScrollHeight: el.scrollHeight,
      };
      if (showJumpLatestRef.current) {
        showJumpLatestRef.current = false;
        setShowJumpLatest(false);
      }
      return;
    }

    if (lastContentSignatureRef.current === contentSignature) return;
    lastContentSignatureRef.current = contentSignature;

    if (scrollStateRef.current.isFollowingBottom) {
      const bottomTop = Math.max(0, el.scrollHeight - el.clientHeight);
      el.scrollTop = bottomTop;
      scrollStateRef.current.scrollTop = bottomTop;
    }
    scrollStateRef.current.lastScrollHeight = el.scrollHeight;
  }, [contentSignature, hasProjection, syncScrollbarGutter, threadId]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- re-pins scroll bottom and keeps scrollbar gutter aligned without React re-renders
  useEffect(() => {
    const contentEl = contentRef.current;
    const scrollEl = scrollerRef.current;
    if (!contentEl || typeof globalThis.ResizeObserver === "undefined") return;

    const observer = new globalThis.ResizeObserver(() => {
      const currentScroller = scrollerRef.current;
      if (!currentScroller) return;
      syncScrollbarGutter(currentScroller);
      scrollStateRef.current.lastScrollHeight = currentScroller.scrollHeight;
      if (!scrollStateRef.current.isFollowingBottom) return;
      const bottomTop = Math.max(0, currentScroller.scrollHeight - currentScroller.clientHeight);
      currentScroller.scrollTop = bottomTop;
      scrollStateRef.current.scrollTop = bottomTop;
    });
    observer.observe(contentEl);
    if (scrollEl) {
      observer.observe(scrollEl);
    }
    return () => {
      observer.disconnect();
    };
  }, [syncScrollbarGutter]);

  const handleScroll = useCallback(() => {
    const el = scrollerRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const isFollowingBottom = distanceFromBottom <= FOLLOW_BOTTOM_EPSILON_PX;
    const shouldShowJumpLatest = distanceFromBottom > JUMP_LATEST_THRESHOLD_PX;
    const roundedScrollTop = Math.max(0, Math.round(el.scrollTop));

    scrollStateRef.current.scrollTop = roundedScrollTop;
    scrollStateRef.current.isFollowingBottom = isFollowingBottom;
    scrollStateRef.current.lastScrollHeight = el.scrollHeight;

    if (showJumpLatestRef.current !== shouldShowJumpLatest) {
      showJumpLatestRef.current = shouldShowJumpLatest;
      setShowJumpLatest(shouldShowJumpLatest);
    }

    pendingPersistRef.current = {
      threadId,
      scrollTop: roundedScrollTop,
      followBottom: isFollowingBottom,
    };
    if (persistTimerRef.current !== null) {
      clearTimeout(persistTimerRef.current);
    }
    persistTimerRef.current = setTimeout(() => {
      flushPendingScrollPersist();
    }, SCROLL_PERSIST_DEBOUNCE_MS);
  }, [flushPendingScrollPersist, threadId]);

  const handleJumpToLatest = useCallback(() => {
    const el = scrollerRef.current;
    if (!el) return;
    const bottomTop = Math.max(0, el.scrollHeight - el.clientHeight);
    el.scrollTop = bottomTop;
    scrollStateRef.current = {
      scrollTop: bottomTop,
      isFollowingBottom: true,
      lastScrollHeight: el.scrollHeight,
    };
    if (showJumpLatestRef.current) {
      showJumpLatestRef.current = false;
      setShowJumpLatest(false);
    }
    pendingPersistRef.current = {
      threadId,
      scrollTop: Math.max(0, Math.round(bottomTop)),
      followBottom: true,
    };
    flushPendingScrollPersist();
  }, [flushPendingScrollPersist, threadId]);

  const handleExpandDeferredWork = useCallback(
    (cursor: string, sourceItemId: string) => {
      void expandDeferredWork(cursor, sourceItemId).catch(() => undefined);
    },
    [expandDeferredWork],
  );

  const handleLoadOlder = async () => {
    const el = scrollerRef.current;
    const previousHeight = el?.scrollHeight ?? 0;
    const previousTop = el?.scrollTop ?? 0;
    await loadOlderHistory();
    if (el) {
      const nextHeight = el.scrollHeight;
      el.scrollTop = previousTop + Math.max(0, nextHeight - previousHeight);
      scrollStateRef.current.scrollTop = el.scrollTop;
      scrollStateRef.current.lastScrollHeight = nextHeight;
    }
  };

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      {stickyTodo ? (
        <div className="shrink-0 border-b border-[var(--hairline-subtle)] bg-[var(--surface-panel)] px-4 py-1.5">
          <div className="mx-auto w-full max-w-[var(--stream-measure)]">
            <button
              type="button"
              onClick={() => setTodoExpanded((prev) => !prev)}
              aria-expanded={todoExpanded}
              className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-md py-0.5 text-left text-xs hover:text-[var(--ink-primary)]"
            >
              <span className="flex min-w-0 items-center gap-2">
                {todoExpanded ? (
                  <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]" />
                ) : (
                  <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]" />
                )}
                <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-[var(--status-success)]" />
                <span className="tabular-nums shrink-0 font-mono text-[11px] font-medium text-[var(--ink-primary)]">
                  {stickyTodo.completed}/{stickyTodo.total}
                </span>
                {stickyTodo.currentStep ? (
                  <span className="truncate text-[var(--ink-secondary)]">
                    · {stickyTodo.currentStep}
                  </span>
                ) : null}
              </span>
              <span className="shrink-0 text-[11px] text-[var(--ink-muted)]">
                {todoExpanded ? "Hide plan" : "Plan"}
              </span>
            </button>
            {todoExpanded ? (
              <ul className="mt-1.5 space-y-1 border-t border-[var(--hairline-subtle)] pt-1.5 text-xs">
                {stickyTodo.steps.map((step) => (
                  <li key={step.id} className="flex items-start gap-2">
                    <span className="shrink-0 font-mono text-[10px] text-[var(--ink-muted)]">
                      {step.status === "completed"
                        ? "[x]"
                        : step.status === "running"
                          ? "[>]"
                          : "[ ]"}
                    </span>
                    <span
                      className={
                        step.status === "completed"
                          ? "text-[var(--ink-muted)] line-through"
                          : step.status === "running"
                            ? "font-medium text-[var(--ink-primary)]"
                            : "text-[var(--ink-secondary)]"
                      }
                    >
                      {step.text}
                    </span>
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
        </div>
      ) : null}

      <div
        ref={scrollerRef}
        onScroll={handleScroll}
        className="min-h-0 flex-1 overflow-y-auto scrollbar-gutter-both px-4 py-4"
      >
        <div ref={contentRef} className="mx-auto w-full max-w-[var(--stream-measure)] space-y-1">
          {hasMoreHistory ? (
            <div className="flex justify-center pb-2">
              <button
                type="button"
                disabled={loadingOlderHistory}
                onClick={() => void handleLoadOlder().catch(() => undefined)}
                className="inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-[var(--hairline-strong)] bg-[var(--surface-panel)] px-3 py-1 text-xs text-[var(--ink-secondary)] hover:border-[var(--ink-secondary)] hover:text-[var(--ink-primary)] disabled:opacity-50"
              >
                <History className="h-3.5 w-3.5" />
                {loadingOlderHistory ? "Loading earlier history..." : "Load earlier history"}
              </button>
            </div>
          ) : null}

          {projection === null ? (
            <div className="rounded-lg border border-[var(--hairline-subtle)] bg-[var(--surface-panel)] p-4 text-xs text-[var(--ink-muted)]">
              {activeThreadError ? (
                <span className="text-[var(--status-failed)]">{activeThreadError}</span>
              ) : (
                "Synchronizing thread stream..."
              )}
            </div>
          ) : visibleRows.length === 0 ? (
            <div className="rounded-lg border border-[var(--hairline-subtle)] bg-[var(--surface-panel)] p-6 text-center text-xs text-[var(--ink-muted)]">
              No messages on this thread yet. Send a prompt below to start.
            </div>
          ) : (
            displayEntries.map((entry, index) => {
              const previousEntry = index > 0 ? displayEntries[index - 1] : undefined;
              const spacingClass =
                index === 0
                  ? ""
                  : isConversationalEntry(entry)
                    ? "mt-4"
                    : previousEntry !== undefined && isConversationalEntry(previousEntry)
                      ? "mt-2"
                      : "";

              if (entry.kind === "wave") {
                return (
                  <div
                    key={entry.key}
                    className={`timeline-item space-y-1.5 ${spacingClass}`.trim()}
                  >
                    <PanelErrorBoundary panelName="Delegation Wave" inline={true}>
                      <Suspense fallback={null}>
                        <DelegationWaveCard
                          threadId={threadId}
                          wave={entry.wave}
                          fleetVisible={fleetVisible}
                          foldedDelegationTools={entry.foldedDelegationTools}
                        />
                      </Suspense>
                    </PanelErrorBoundary>
                    {entry.deferredRows.map((deferredRow) => {
                      const deferred = deferredRow.item.deferredWork;
                      if (deferred === undefined) return null;
                      const loadingDeferred = loadingDeferredWorkCursors[deferred.cursor] === true;
                      return (
                        <div
                          key={`deferred:${deferredRow.sourceThreadId}:${deferredRow.sourceItemId}`}
                          className="flex justify-center py-0.5"
                        >
                          <button
                            type="button"
                            disabled={loadingDeferred}
                            onClick={() =>
                              handleExpandDeferredWork(deferred.cursor, deferredRow.sourceItemId)
                            }
                            className="tabular-nums inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-[var(--hairline-strong)] bg-[var(--surface-panel)] px-3 py-1 text-[11px] text-[var(--ink-secondary)] hover:border-[var(--ink-secondary)] hover:text-[var(--ink-primary)] disabled:opacity-50"
                          >
                            <Layers className="h-3 w-3" />
                            {loadingDeferred
                              ? "Loading tool activity..."
                              : `Show ${deferred.itemCount} collapsed work steps`}
                          </button>
                        </div>
                      );
                    })}
                  </div>
                );
              }

              if (entry.kind === "tool_group") {
                return (
                  <WorkLogGroupRow
                    key={entry.key}
                    threadId={threadId}
                    rows={entry.rows}
                    projectRoot={projectRoot}
                    spacingClass={spacingClass}
                    onOpenImage={onOpenImage}
                    onForwardedShortcut={onForwardedShortcut}
                  />
                );
              }

              const { row } = entry;
              const deferred = row.item.deferredWork;
              const loadingDeferred =
                deferred !== undefined && loadingDeferredWorkCursors[deferred.cursor] === true;
              return (
                <TimelineRow
                  key={entry.key}
                  threadId={threadId}
                  row={row}
                  projectRoot={projectRoot}
                  providerColorVar={providerColorVar}
                  showRawDelegationTools={showRawDelegationTools}
                  spacingClass={spacingClass}
                  loadingDeferred={loadingDeferred}
                  onExpandDeferredWork={handleExpandDeferredWork}
                  onOpenImage={onOpenImage}
                  onForwardedShortcut={onForwardedShortcut}
                />
              );
            })
          )}
        </div>
      </div>

      {showJumpLatest ? (
        <div className="pointer-events-none absolute inset-x-0 bottom-3 flex justify-center">
          <button
            type="button"
            onClick={handleJumpToLatest}
            className="pointer-events-auto inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-[var(--hairline-strong)] bg-[var(--surface-popover)] px-3 py-1.5 text-xs font-medium text-[var(--ink-primary)] shadow-[var(--shadow-popover)] hover:bg-[var(--surface-elevated)]"
          >
            <ArrowDown className="h-3.5 w-3.5" />
            Jump to latest
          </button>
        </div>
      ) : null}
    </div>
  );
}
