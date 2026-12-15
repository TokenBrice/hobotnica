import { useStoppedRun } from "../state/useStoppedRun.ts";
import { registerVoicePaneTarget, queueSubmitAfterVoice } from "../state/voiceBridge.ts";
import { rootSession } from "../state/chatWorkspace.ts";
import type {
  WireChatAttachment,
  WireModelSelection,
  WireOrchestrationV2Run,
  WireOrchestrationV2ThreadProjection,
  WireOrchestrationV2ThreadShell,
  WirePastedTextAttachmentSource,
  WireProviderInteractionMode,
  WireProviderStatus,
  WireRuntimeMode,
  WireSendableChatAttachment,
  WireTeamRoster,
} from "@hobotnica/contracts/cockpitWireTypes";
import { matchRosters, resolveRosters } from "@hobotnica/shared/rosterMatch";
import {
  ArrowUp,
  Check,
  CircleDashed,
  CornerDownRight,
  ListPlus,
  RotateCw,
  Sparkles,
  Square,
  X,
} from "lucide-react";
import {
  memo,
  Suspense,
  useDeferredValue,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ClipboardEvent,
  type CSSProperties,
  type DragEvent,
  type KeyboardEvent,
  type RefObject,
} from "react";
import { useShallow } from "zustand/react/shallow";

import { PanelErrorBoundary, retryableLazy } from "./PanelErrorBoundary.tsx";
import { localizedActivityTitle } from "./activityTitle.ts";
import { useT, type Translator } from "../i18n/index.ts";
import {
  beginDraftSubmission,
  endDraftSubmission,
  hasBlockingDraftUploads,
} from "../state/boardFeedbackRouting.ts";
import {
  clipboardFiles,
  IS_MAC,
  isImeKeyEvent,
  parseBuiltinSlashCommand,
  resolveComposerSendIntent,
  type ComposerSendIntent,
  type ComposerSubmitPayload,
} from "../state/cockpitHelpers.ts";
import { useCockpitStore, type PendingDraftUpload } from "../state/cockpitStore.ts";
import {
  ACTION_LABEL,
  activeMessageAction,
  deliveryReceipt,
  stopStatus as selectStopStatus,
} from "../state/composerDispatch.ts";
import {
  classifyDeliveryReceipt,
  classifyStopStatus,
  clearDraftRunAnchor,
  ensureDraftRunAnchor,
  evaluateRunChange,
  getDraftRunAnchor,
  getSentMessageId,
  isSubmissionConsistentWithLiveRun,
  resolveRunIdentity,
  runChangeCopy,
  setDraftRunAnchor,
  setSentMessageId,
  shouldBindOrUpgradeAnchor,
  subscribeComposerSteering,
  submittingFeedbackMessage,
} from "../state/composerSteering.ts";
import { selectThreadFleet } from "../state/fleetReducer.ts";
import type { ComposerDraft } from "../state/localPersistence.ts";
import {
  applyUltrathinkOption,
  clearNonStickyOptionsAfterSend,
  filterSlashCommands,
  isUltrathinkActive,
  resolveEffectiveDefaultRuntimeMode,
  resolveModelOptionDescriptors,
  resolveProviderIdentityMeta,
  RUNTIME_MODE_OPTIONS,
  type CockpitSlashCommandDefinition,
} from "../state/providerOptions.ts";
import { summarizeFleet, type FleetSummaryCounts } from "../state/subagentFormat.ts";
import { rosterSeatCount } from "../state/teamRosters.ts";
import { selectActiveRun, selectContextWindowUsage } from "../state/threadSync.ts";
import "../styles/cyber-hud.css";
import "../styles/hud-workspace.css";
import "../styles/hud-composer.css";
import { ElapsedTimer } from "./ElapsedTimer.tsx";
import { GitHobotnicaDraftStrip } from "./GitHobotnicaDraftUI.tsx";
import { ModelPicker } from "./ModelPicker.tsx";
import { HudLedMeter } from "./synaptic/SynapticMeters.tsx";

function supportsFieldSizingContent(): boolean {
  return (
    typeof globalThis.CSS !== "undefined" &&
    typeof globalThis.CSS.supports === "function" &&
    globalThis.CSS.supports("field-sizing", "content")
  );
}

const DEFAULT_TEXTAREA_MIN_HEIGHT = 48;
const DEFAULT_TEXTAREA_MAX_HEIGHT = 220;

interface ComposerHeightBudget {
  readonly maxTextareaHeight: number;
  readonly needsScrollFallback: boolean;
}

function computeComposerHeightBudget(input: {
  readonly availableComposerHeight: number | null;
  readonly composerChromeHeight: number;
  readonly minTextareaHeight: number;
}): ComposerHeightBudget {
  if (input.availableComposerHeight === null) {
    return { maxTextareaHeight: DEFAULT_TEXTAREA_MAX_HEIGHT, needsScrollFallback: false };
  }
  const remaining = Math.floor(input.availableComposerHeight - input.composerChromeHeight);
  if (remaining < input.minTextareaHeight) {
    return { maxTextareaHeight: input.minTextareaHeight, needsScrollFallback: true };
  }
  return {
    maxTextareaHeight: Math.min(DEFAULT_TEXTAREA_MAX_HEIGHT, remaining),
    needsScrollFallback: false,
  };
}

function elementBoxHeight(el: HTMLElement): number {
  const offset = el.offsetHeight;
  if (offset > 0) return offset;
  return el.getBoundingClientRect().height;
}

function resolveTextareaMinHeight(el: HTMLTextAreaElement): number {
  const computed = Number.parseFloat(globalThis.getComputedStyle(el).minHeight);
  return Number.isFinite(computed) && computed > 0 ? computed : DEFAULT_TEXTAREA_MIN_HEIGHT;
}

function measurePaneComposerBudget(
  shell: HTMLElement,
  inner: HTMLElement,
  card: HTMLElement,
  textarea: HTMLTextAreaElement,
): ComposerHeightBudget {
  const pane = shell.parentElement;
  if (pane === null || !pane.hasAttribute("data-chat-pane") || pane.clientHeight <= 0) {
    return { maxTextareaHeight: DEFAULT_TEXTAREA_MAX_HEIGHT, needsScrollFallback: false };
  }
  const minTextareaHeight = resolveTextareaMinHeight(textarea);

  let reservedSiblings = 0;
  for (const child of Array.from(pane.children)) {
    if (!(child instanceof HTMLElement) || child === shell) continue;
    const style = globalThis.getComputedStyle(child);
    if (style.position === "absolute" || style.position === "fixed" || style.display === "none") {
      continue;
    }
    if (Number.parseFloat(style.flexGrow) > 0) {
      const minH = Number.parseFloat(style.minHeight);
      if (Number.isFinite(minH) && minH > 0) reservedSiblings += minH;
      continue;
    }
    reservedSiblings +=
      elementBoxHeight(child) +
      (Number.parseFloat(style.marginTop) || 0) +
      (Number.parseFloat(style.marginBottom) || 0);
  }

  const shellStyle = globalThis.getComputedStyle(shell);
  const shellPadY =
    (Number.parseFloat(shellStyle.paddingTop) || 0) +
    (Number.parseFloat(shellStyle.paddingBottom) || 0);
  let innerExtras = 0;
  for (const child of Array.from(inner.children)) {
    if (!(child instanceof HTMLElement) || child === card) continue;
    const style = globalThis.getComputedStyle(child);
    if (style.position === "absolute" || style.position === "fixed" || style.display === "none") {
      continue;
    }
    innerExtras += elementBoxHeight(child);
  }
  const cardStyle = globalThis.getComputedStyle(card);
  const cardOverhead =
    (Number.parseFloat(cardStyle.borderTopWidth) || 0) +
    (Number.parseFloat(cardStyle.borderBottomWidth) || 0) +
    (Number.parseFloat(cardStyle.paddingTop) || 0) +
    (Number.parseFloat(cardStyle.paddingBottom) || 0);
  let cardExtras = 0;
  for (const child of Array.from(card.children)) {
    if (!(child instanceof HTMLElement) || child === textarea || child.contains(textarea)) continue;
    const style = globalThis.getComputedStyle(child);
    if (style.position === "absolute" || style.position === "fixed" || style.display === "none") {
      continue;
    }
    cardExtras += elementBoxHeight(child);
  }

  return computeComposerHeightBudget({
    availableComposerHeight: Math.max(0, pane.clientHeight - reservedSiblings),
    composerChromeHeight: Math.ceil(shellPadY + innerExtras + cardOverhead + cardExtras),
    minTextareaHeight,
  });
}

function measureFallbackTextareaHeight(
  el: HTMLTextAreaElement,
  maxHeight = DEFAULT_TEXTAREA_MAX_HEIGHT,
  minHeight = DEFAULT_TEXTAREA_MIN_HEIGHT,
): void {
  el.style.height = "auto";
  const nextHeight = Math.min(maxHeight, Math.max(minHeight, el.scrollHeight));
  el.style.height = `${nextHeight}px`;
}

function syncComposerLayoutHeight(
  shell: HTMLElement | null,
  inner: HTMLElement | null,
  card: HTMLElement | null,
  textarea: HTMLTextAreaElement | null,
): boolean {
  if (!textarea) return false;
  let maxHeight = DEFAULT_TEXTAREA_MAX_HEIGHT;
  let needsScroll = false;
  let constrained = false;
  if (shell && inner && card) {
    const pane = shell.parentElement;
    if (pane !== null && pane.hasAttribute("data-chat-pane") && pane.clientHeight > 0) {
      const budget = measurePaneComposerBudget(shell, inner, card, textarea);
      maxHeight = budget.maxTextareaHeight;
      needsScroll = budget.needsScrollFallback;
      constrained = true;
    }
  }
  if (shell) {
    if (constrained) {
      shell.style.setProperty("--hud-composer-input-max", `${maxHeight}px`);
    } else {
      shell.style.removeProperty("--hud-composer-input-max");
    }
    if (needsScroll) {
      const firstClip = !shell.hasAttribute("data-composer-scroll");
      shell.setAttribute("data-composer-scroll", "true");
      if (firstClip && card?.hasAttribute("data-run-change")) shell.scrollTop = shell.scrollHeight;
    } else {
      shell.removeAttribute("data-composer-scroll");
    }
  }
  if (textarea.value.length === 0) {
    textarea.style.height = "";
    return needsScroll;
  }
  if (supportsFieldSizingContent()) return needsScroll;
  measureFallbackTextareaHeight(textarea, maxHeight, resolveTextareaMinHeight(textarea));
  return needsScroll;
}

interface ComposerContextAlert {
  readonly band: "warn" | "critical" | null;
  readonly percent: number;
  readonly thresholdPercent: number | null;
}

const NO_CONTEXT_ALERT: ComposerContextAlert = { band: null, percent: 0, thresholdPercent: null };

/** Mirrors the StreamHeader context bands so the composer warns before the send that compacts. */
function selectComposerContextAlert(
  projection: WireOrchestrationV2ThreadProjection | null,
  threadId: string | null,
): ComposerContextAlert {
  if (projection === null || threadId === null || projection.thread.id !== threadId) {
    return NO_CONTEXT_ALERT;
  }
  const usage = selectContextWindowUsage(projection);
  if (usage === null || usage.percent === null) return NO_CONTEXT_ALERT;
  const pastCompactThreshold =
    usage.autoCompactThreshold !== undefined && usage.usedTokens >= usage.autoCompactThreshold;
  const band =
    usage.percent >= 92 ? "critical" : usage.percent >= 80 || pastCompactThreshold ? "warn" : null;
  if (band === null) return NO_CONTEXT_ALERT;
  const thresholdPercent =
    usage.autoCompactThreshold !== undefined && usage.maxTokens !== null && usage.maxTokens > 0
      ? Math.min(100, (usage.autoCompactThreshold / usage.maxTokens) * 100)
      : null;
  return { band, percent: Math.round(usage.percent), thresholdPercent };
}

export type { ComposerSubmitPayload } from "../state/cockpitHelpers.ts";

export interface ComposerProps {
  readonly recipient?: string | undefined;
  readonly draftKey: string;
  readonly threadId: string | null;
  readonly providers: ReadonlyArray<WireProviderStatus>;
  readonly modelSelection: WireModelSelection | null;
  readonly runtimeMode?: WireRuntimeMode | undefined;
  readonly interactionMode: WireProviderInteractionMode;
  readonly cwd?: string | null | undefined;
  readonly projectId?: string | null | undefined;
  readonly hasActiveRun: boolean;
  readonly canSubmit?: boolean | undefined;
  readonly placeholder?: string | undefined;
  readonly textareaRef: RefObject<HTMLTextAreaElement | null>;
  readonly modelPickerOpenNonce?: number | undefined;
  readonly showPermissionsPill?: boolean | undefined;
  readonly compactBottomSpacing?: boolean | undefined;
  readonly onChangeModelSelection: (selection: WireModelSelection) => void;
  readonly onChangeRuntimeMode?: ((mode: WireRuntimeMode) => void) | undefined;
  readonly onChangeInteractionMode?: ((mode: WireProviderInteractionMode) => void) | undefined;
  readonly onSubmitMessage: (payload: ComposerSubmitPayload) => Promise<string | void>;
  readonly clearDraftOnSubmit?: boolean;
  readonly onStopActiveRun?: (() => void) | undefined;
  readonly onForkThread?: (() => void) | undefined;
  readonly onSettleThread?: (() => void) | undefined;
}

interface PermissionsPillProps {
  readonly runtimeMode: WireRuntimeMode;
  readonly defaultRuntimeMode: WireRuntimeMode;
  readonly align?: "left" | "right" | undefined;
  readonly compact?: boolean | undefined;
  readonly onChangeRuntimeMode?: ((mode: WireRuntimeMode) => void) | undefined;
}

interface ComposerHighlightSegment {
  readonly kind: "plain" | "slash" | "roster";
  readonly offset: number;
  readonly text: string;
}

function escapeHighlightRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function tokenizeComposerHighlight(
  text: string,
  matchedRosters: ReadonlyArray<WireTeamRoster>,
): ReadonlyArray<ComposerHighlightSegment> | null {
  if (text.length === 0) return null;

  const ranges: Array<{
    readonly start: number;
    readonly end: number;
    readonly kind: "slash" | "roster";
  }> = [];

  const leadingSlash = /^\/[^\s]+/u.exec(text);
  if (leadingSlash !== null) {
    ranges.push({ start: 0, end: leadingSlash[0].length, kind: "slash" });
  }

  for (const match of text.matchAll(/(?:^|\s)(@[^\s@]+)/gu)) {
    const token = match[1]!;
    const start = match.index + match[0].length - token.length;
    ranges.push({ start, end: start + token.length, kind: "roster" });
  }

  const keywords = [
    ...new Set(
      matchedRosters
        .flatMap((roster) => roster.keywords)
        .map((keyword) => keyword.trim())
        .filter((keyword) => keyword.length > 0),
    ),
  ].sort((a, b) => b.length - a.length);

  if (keywords.length > 0) {
    const pattern = new RegExp(
      `(?<![\\p{L}\\p{M}\\p{N}_])(?:${keywords.map(escapeHighlightRegex).join("|")})(?![\\p{L}\\p{M}\\p{N}_])`,
      "giu",
    );
    for (const match of text.matchAll(pattern)) {
      const start = match.index;
      const end = start + match[0].length;
      ranges.push({ start, end, kind: "roster" });
    }
  }

  if (ranges.length === 0) return null;

  ranges.sort((a, b) => a.start - b.start || b.end - a.end);
  const segments: ComposerHighlightSegment[] = [];
  let cursor = 0;
  for (const range of ranges) {
    if (range.start < cursor) continue;
    if (range.start > cursor) {
      segments.push({ kind: "plain", offset: cursor, text: text.slice(cursor, range.start) });
    }
    segments.push({
      kind: range.kind,
      offset: range.start,
      text: text.slice(range.start, range.end),
    });
    cursor = range.end;
  }
  if (cursor < text.length) {
    segments.push({ kind: "plain", offset: cursor, text: text.slice(cursor) });
  }
  return segments;
}

function syncHighlightMirror(
  textarea: HTMLTextAreaElement | null,
  mirror: HTMLDivElement | null,
): void {
  if (!textarea || !mirror) return;
  mirror.scrollTop = textarea.scrollTop;
  mirror.scrollLeft = textarea.scrollLeft;
  const scrollbarWidth = Math.max(0, textarea.offsetWidth - textarea.clientWidth);
  mirror.style.paddingRight = scrollbarWidth > 0 ? `calc(1rem + ${scrollbarWidth}px)` : "";
}

const EMPTY_DRAFT: ComposerDraft = { text: "", attachments: [] };
const EMPTY_PENDING_UPLOADS: ReadonlyArray<PendingDraftUpload> = [];
const EMPTY_ROSTERS: ReadonlyArray<WireTeamRoster> = [];
const EMPTY_IDS: ReadonlyArray<string> = [];

type ComposerErrorState =
  | { readonly kind: "skipped_entries" }
  | { readonly kind: "raw"; readonly message: string };

const KNOWN_STOP_STATUSES: ReadonlySet<string> = new Set([
  "Stopping...",
  "Stop unconfirmed. Provider has not responded.",
  "Stopping... Waiting for provider.",
]);

const KNOWN_DELIVERY_RECEIPTS: ReadonlySet<string> = new Set([
  "Queued to steer when ready",
  "Message queued",
  "Queued message cancelled",
  "Run cancelled",
  "Run interrupted",
  "Run rolled back",
  "Run failed before it started",
  "Run failed",
  "Message accepted. Waiting for delivery details.",
  "Message delivery failed",
  "Message cancelled. Delivery unconfirmed.",
  "Queued turn started",
  "Starting as a new turn",
  "Sent as a new turn",
  "Steer pending. Waiting for provider.",
  "Run failed after restart request",
  "Run restarted",
  "Interrupt & restart requested",
  "Steer requested",
]);

const KNOWN_COMPOSER_ERRORS: ReadonlySet<string> = new Set([
  "The run changed. Review your draft before sending.",
]);

function rosterSeatTitle(seat: WireTeamRoster["seats"][number], t: Translator): string {
  if (seat.target?.model !== undefined) return seat.target.model;
  if (seat.target?.providerInstanceId !== undefined) {
    return t("{provider} default", { provider: seat.target.providerInstanceId });
  }
  return t("Inherit model");
}

function rosterSeatSummary(seat: WireTeamRoster["seats"][number], t: Translator): string {
  const parts: string[] = [];
  if (seat.target?.model !== undefined && seat.target.providerInstanceId !== undefined) {
    parts.push(seat.target.providerInstanceId);
  }
  for (const option of seat.target?.options ?? []) {
    parts.push(`${option.id} ${String(option.value)}`);
  }
  if (seat.isolation === "worktree") parts.push(t("worktree"));
  return parts.join(" · ");
}
const MAX_LOCAL_PREVIEW_CACHE = 64;

const localAttachmentPreviewUrls = new Map<string, string>();

function filePreviewKey(name: string, sizeBytes: number, mimeType: string): string {
  return `${name}\u0000${sizeBytes}\u0000${mimeType}`;
}

function cacheLocalFilePreview(file: File): void {
  if (typeof URL === "undefined" || typeof URL.createObjectURL !== "function") return;
  if (!file.type.startsWith("image/")) return;
  const key = filePreviewKey(file.name, file.size, file.type);
  if (localAttachmentPreviewUrls.has(key)) return;
  if (localAttachmentPreviewUrls.size >= MAX_LOCAL_PREVIEW_CACHE) {
    const oldest = localAttachmentPreviewUrls.entries().next().value;
    if (oldest) {
      localAttachmentPreviewUrls.delete(oldest[0]);
      if (typeof URL.revokeObjectURL === "function") {
        URL.revokeObjectURL(oldest[1]);
      }
    }
  }
  try {
    localAttachmentPreviewUrls.set(key, URL.createObjectURL(file));
  } catch {
    // Ignore object URL failures in constrained runtimes.
  }
}

function isSendableChatAttachment(
  attachment: WireChatAttachment,
): attachment is WireSendableChatAttachment {
  return attachment.type === "image" || attachment.type === "file";
}

function getLocalAttachmentPreviewUrl(attachment: WireChatAttachment): string | null {
  if (attachment.type !== "image") return null;
  return (
    localAttachmentPreviewUrls.get(
      filePreviewKey(attachment.name, attachment.sizeBytes, attachment.mimeType),
    ) ?? null
  );
}

function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function resolveWaitingActivity(
  fleetSummary: FleetSummaryCounts,
  shellThread: WireOrchestrationV2ThreadShell | null,
  t: Translator,
): string {
  const activeAgents = fleetSummary.running + fleetSummary.needsYou;
  if (activeAgents === 0 && shellThread?.blockedOnThreadWait !== true) {
    return t("Waiting for input...");
  }
  const waitingCount = Math.max(activeAgents, shellThread?.activeSubagentCount ?? 0);
  if (waitingCount > 0) {
    return waitingCount === 1
      ? t("Waiting on {count} agent · {done} done", {
          count: waitingCount,
          done: fleetSummary.done,
        })
      : t("Waiting on {count} agents · {done} done", {
          count: waitingCount,
          done: fleetSummary.done,
        });
  }
  return fleetSummary.done > 0
    ? t("Waiting on agents · {done} done", { done: fleetSummary.done })
    : t("Waiting on agents...");
}

interface ResolvedRunActivityLabel {
  readonly label: string;
  readonly translatable: boolean;
}

function resolveActiveRunActivity(
  projection: WireOrchestrationV2ThreadProjection,
  activeRun: WireOrchestrationV2Run | null,
  timelineT: Translator,
): ResolvedRunActivityLabel {
  if (activeRun?.status === "preparing") {
    return { label: "Preparing workspace...", translatable: true };
  }
  if (activeRun?.status === "waiting") return { label: "", translatable: false };
  const rows = projection.visibleTurnItems;
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const item = rows[i]!.item;
    if (activeRun !== null && item.runId !== activeRun.id) continue;
    if (item.status === "running" || item.status === "pending" || item.status === "waiting") {
      if (item.type === "reasoning") return { label: "Thinking...", translatable: true };
      if (item.type === "assistant_message") return { label: "Responding...", translatable: true };
      if (item.title && item.title.trim().length > 0) {
        return {
          label: localizedActivityTitle(item, timelineT) ?? item.title.trim(),
          translatable: false,
        };
      }
      switch (item.type) {
        case "command_execution":
          return { label: "Running command...", translatable: true };
        case "file_change":
          return { label: "Editing files...", translatable: true };
        case "file_search":
          return { label: "Searching files...", translatable: true };
        case "web_search":
          return { label: "Searching web...", translatable: true };
        case "subagent":
          return { label: "Running subagent...", translatable: true };
        case "dynamic_tool":
          return { label: "Running tool...", translatable: true };
        default:
          break;
      }
    }
  }
  if (activeRun?.status === "starting") return { label: "Starting...", translatable: true };
  return { label: "Working...", translatable: true };
}

const EMPTY_RUN_ACTIVITY = { activeRun: null, label: "Working...", translatable: true };
const runActivityByProjection = new WeakMap<
  WireOrchestrationV2ThreadProjection,
  {
    readonly activeRun: WireOrchestrationV2Run | null;
    readonly timelineT: Translator;
    readonly label: string;
    readonly translatable: boolean;
  }
>();

function selectRunActivity(projection: WireOrchestrationV2ThreadProjection, timelineT: Translator) {
  let activity = runActivityByProjection.get(projection);
  if (activity?.timelineT !== timelineT) {
    const activeRun = selectActiveRun(projection);
    const resolved = resolveActiveRunActivity(projection, activeRun, timelineT);
    activity = { activeRun, timelineT, ...resolved };
    runActivityByProjection.set(projection, activity);
  }
  return activity;
}

type RuntimeSecurityPosture = "elevated" | "default-full" | "balanced" | "scoped" | "strict";

interface RuntimeModeVisualMeta {
  readonly security: Exclude<RuntimeSecurityPosture, "default-full">;
  readonly postureTag: string;
  readonly scopeCue: string;
  readonly cautionNote?: string;
}

function resolveRuntimeSecurity(
  mode: WireRuntimeMode,
  defaultMode: WireRuntimeMode,
): RuntimeSecurityPosture {
  if (mode === "full-access" && defaultMode === "full-access") {
    return "default-full";
  }
  return RUNTIME_MODE_VISUALS[mode].security;
}

const RUNTIME_MODE_VISUALS: Readonly<Record<WireRuntimeMode, RuntimeModeVisualMeta>> = {
  "full-access": {
    security: "elevated",
    postureTag: "Elevated",
    scopeCue: "No prompts",
    cautionNote: "Shell commands and file edits execute without approval prompts.",
  },
  auto: {
    security: "balanced",
    postureTag: "Balanced",
    scopeCue: "Safe auto",
  },
  "auto-accept-edits": {
    security: "scoped",
    postureTag: "Scoped",
    scopeCue: "Edits only",
  },
  "approval-required": {
    security: "strict",
    postureTag: "Strict",
    scopeCue: "Always ask",
  },
};

function AttachMediaGlyph({ className }: { readonly className?: string }) {
  return (
    <svg
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.35"
      strokeLinecap="square"
      strokeLinejoin="miter"
      data-attach-glyph="true"
      className={className}
      aria-hidden="true"
    >
      <path d="M9.25 2.25H4.25L2.25 4.25V13.75H11.75L13.75 11.75V6.75" />
      <path d="M2.5 11.25L5.75 8L8.25 10.5L10.25 8.5L13.25 11.5" strokeOpacity="0.85" />
      <circle cx="5.75" cy="5.5" r="1" fill="currentColor" stroke="none" />
      <path d="M12.25 1.75V5.25M10.5 3.5H14" />
    </svg>
  );
}

function PermissionsGlyph({
  mode,
  className,
}: {
  readonly mode: WireRuntimeMode;
  readonly className?: string;
}) {
  switch (mode) {
    case "full-access":
      return (
        <svg
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.4"
          strokeLinecap="square"
          strokeLinejoin="miter"
          data-perm-glyph="full-access"
          className={className}
          aria-hidden="true"
        >
          <path d="M8 1.75L2.75 3.75V7.75C2.75 10.9 5.05 13.15 8 14.25C10.95 13.15 13.25 10.9 13.25 7.75V5.75" />
          <path d="M8 5.25V8.75" strokeWidth="1.6" />
          <rect x="7.2" y="10.4" width="1.6" height="1.6" fill="currentColor" stroke="none" />
          <path d="M11.25 2L14 4.75M14 2L11.25 4.75" strokeWidth="1.25" />
        </svg>
      );
    case "auto-accept-edits":
      return (
        <svg
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.4"
          strokeLinecap="square"
          strokeLinejoin="miter"
          data-perm-glyph="auto-accept-edits"
          className={className}
          aria-hidden="true"
        >
          <path
            d="M8 1.75L2.75 3.75V7.75C2.75 10.9 5.05 13.15 8 14.25V1.75Z"
            fill="currentColor"
            fillOpacity="0.18"
            stroke="none"
          />
          <path d="M8 1.75L2.75 3.75V7.75C2.75 10.9 5.05 13.15 8 14.25C10.95 13.15 13.25 10.9 13.25 7.75V3.75L8 1.75Z" />
          <path d="M5.4 7.8L7.1 9.5L10.85 5.75" />
        </svg>
      );
    case "approval-required":
      return (
        <svg
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.4"
          strokeLinecap="square"
          strokeLinejoin="miter"
          data-perm-glyph="approval-required"
          className={className}
          aria-hidden="true"
        >
          <path d="M8 1.75L2.75 3.75V7.75C2.75 10.9 5.05 13.15 8 14.25C10.95 13.15 13.25 10.9 13.25 7.75V3.75L8 1.75Z" />
          <path d="M6.4 7.25V6.15C6.4 5.25 7.1 4.6 8 4.6C8.9 4.6 9.6 5.25 9.6 6.15V7.25" />
          <rect x="5.6" y="7.25" width="4.8" height="3.6" fill="currentColor" stroke="none" />
        </svg>
      );
    case "auto":
    default:
      return (
        <svg
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.4"
          strokeLinecap="square"
          strokeLinejoin="miter"
          data-perm-glyph="auto"
          className={className}
          aria-hidden="true"
        >
          <path d="M8 1.75L2.75 3.75V7.75C2.75 10.9 5.05 13.15 8 14.25C10.95 13.15 13.25 10.9 13.25 7.75V3.75L8 1.75Z" />
          <path d="M8 5.15L10.35 7.5L8 9.85L5.65 7.5L8 5.15Z" />
          <rect x="7.35" y="6.85" width="1.3" height="1.3" fill="currentColor" stroke="none" />
        </svg>
      );
  }
}

function PermChevronGlyph({ className }: { readonly className?: string }) {
  return (
    <svg
      viewBox="0 0 10 10"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="square"
      strokeLinejoin="miter"
      className={className}
      aria-hidden="true"
    >
      <path d="M2.25 6.25L5 3.5L7.75 6.25" />
    </svg>
  );
}

// Scrolling is allowed on very short panes. Keep popups in the same DOM subtree for
// keyboard routing, but outside those scroll clips in WebKit's top layer.
function useComposerPopup(
  menuRef: RefObject<HTMLDivElement | null>,
  anchorRef: RefObject<HTMLElement | null>,
  kind: "permissions" | "slash" | "roster" | "seats" | null,
) {
  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- syncs the native popover and its fixed bounds with the composer while it is open
  useLayoutEffect(() => {
    const menu = menuRef.current;
    const anchor = anchorRef.current;
    if (kind === null || !menu || !anchor || typeof menu.showPopover !== "function") return;
    const shell = anchor.closest<HTMLElement>("[data-composer-shell]");
    if (!shell) return;
    menu.setAttribute("popover", "manual");
    try {
      menu.showPopover();
    } catch {
      menu.removeAttribute("popover");
      return;
    }
    const place = () => {
      const box = anchor.getBoundingClientRect();
      const frame = shell.getBoundingClientRect();
      const edge = 8;
      const available = Math.max(0, window.innerWidth - edge * 2);
      const isPermission = kind === "permissions";
      const width = Math.min(available, isPermission ? Math.min(314, frame.width) : box.width);
      const x = menu.dataset.align === "right" ? box.right - width : box.left;
      const left = Math.max(
        edge,
        Math.min(x, frame.right - width - edge, window.innerWidth - width - edge),
      );
      const top = Math.max(frame.top, box.top);
      const above = top - edge * 2;
      const below = window.innerHeight - box.bottom - edge * 2;
      const opensBelow = above < 200 && below > above;
      menu.style.width = width + "px";
      menu.style.left = left + "px";
      menu.style.top = opensBelow ? box.bottom + edge + "px" : "auto";
      menu.style.bottom = opensBelow ? "auto" : window.innerHeight - top + edge + "px";
      menu.style.maxHeight =
        Math.max(0, Math.min(isPermission ? 460 : 224, opensBelow ? below : above)) + "px";
    };
    place();
    const onScroll = (event: Event) => {
      if (event.target instanceof Node && !menu.contains(event.target)) place();
    };
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(place);
    observer?.observe(shell);
    observer?.observe(anchor);
    window.addEventListener("resize", place);
    document.addEventListener("scroll", onScroll, true);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", place);
      document.removeEventListener("scroll", onScroll, true);
      if (menu.isConnected) menu.hidePopover();
      menu.removeAttribute("popover");
      menu.removeAttribute("style");
    };
  }, [anchorRef, kind, menuRef]);
}

function PermissionsPill({
  runtimeMode,
  defaultRuntimeMode,
  align = "left",
  compact = false,
  onChangeRuntimeMode,
}: PermissionsPillProps) {
  const t = useT("composer");
  const [menuOpen, setMenuOpen] = useState(false);
  const [focusedIndex, setFocusedIndex] = useState(0);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const permMenuId = useId();
  const permMenuRef = useRef<HTMLDivElement | null>(null);
  useComposerPopup(permMenuRef, triggerRef, menuOpen ? "permissions" : null);

  const activeIndex = Math.max(
    0,
    RUNTIME_MODE_OPTIONS.findIndex((option) => option.id === runtimeMode),
  );
  const activeOption = RUNTIME_MODE_OPTIONS[activeIndex] ?? null;
  const label = activeOption ? t(activeOption.label) : runtimeMode;
  const activeVisual = RUNTIME_MODE_VISUALS[runtimeMode];
  const activeSecurity = resolveRuntimeSecurity(runtimeMode, defaultRuntimeMode);
  const activePostureTag = activeSecurity === "default-full" ? "Default" : activeVisual.postureTag;

  const openMenuAt = (index: number) => {
    setFocusedIndex(index);
    setMenuOpen(true);
  };

  const closeMenu = (restoreFocus: boolean) => {
    setMenuOpen(false);
    if (restoreFocus) {
      triggerRef.current?.focus();
    }
  };

  const selectMode = (mode: WireRuntimeMode) => {
    onChangeRuntimeMode?.(mode);
    closeMenu(true);
  };

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- moves DOM focus to the roving permissions menu item when opened or navigated by keyboard
  useEffect(() => {
    if (!menuOpen) return;
    optionRefs.current[focusedIndex]?.focus();
  }, [focusedIndex, menuOpen]);

  useEffect(() => {
    if (!menuOpen) return;
    const handleMouseDown = (event: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setMenuOpen(false);
      }
    };
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (
        event.key === "Escape" &&
        !isImeKeyEvent(event) &&
        !containerRef.current?.closest("[inert]")
      ) {
        event.preventDefault();
        event.stopPropagation();
        setMenuOpen(false);
        triggerRef.current?.focus();
      }
    };
    globalThis.document?.addEventListener("mousedown", handleMouseDown);
    globalThis.window?.addEventListener("keydown", handleKeyDown, true);
    return () => {
      globalThis.document?.removeEventListener("mousedown", handleMouseDown);
      globalThis.window?.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [menuOpen]);

  if (!onChangeRuntimeMode) {
    return (
      <span
        data-runtime-mode={runtimeMode}
        data-security={activeSecurity}
        data-permissions-compact={compact ? "true" : undefined}
        title={t("Permissions: {mode} · {cue}", { mode: label, cue: t(activeVisual.scopeCue) })}
        className="hud-perm"
      >
        <span className="hud-perm-rail" aria-hidden="true" />
        <PermissionsGlyph mode={runtimeMode} className="hud-perm-glyph" />
        <span className="hud-perm-label">{label}</span>
      </span>
    );
  }

  const handleTriggerKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (isImeKeyEvent(event)) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      openMenuAt(activeIndex);
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      openMenuAt(RUNTIME_MODE_OPTIONS.length - 1);
    }
  };

  const handleMenuKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (isImeKeyEvent(event)) return;
    const count = RUNTIME_MODE_OPTIONS.length;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setFocusedIndex((prev) => (prev + 1) % count);
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      setFocusedIndex((prev) => (prev - 1 + count) % count);
      return;
    }
    if (event.key === "Home") {
      event.preventDefault();
      setFocusedIndex(0);
      return;
    }
    if (event.key === "End") {
      event.preventDefault();
      setFocusedIndex(count - 1);
      return;
    }
    if (event.key === "Tab") {
      setMenuOpen(false);
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closeMenu(true);
      return;
    }
    if (event.key === "Enter" || event.key === " ") {
      const option = RUNTIME_MODE_OPTIONS[focusedIndex];
      if (option) {
        event.preventDefault();
        selectMode(option.id);
      }
      return;
    }
    if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
      const query = event.key.toLowerCase();
      for (let offset = 1; offset <= count; offset += 1) {
        const idx = (focusedIndex + offset) % count;
        const candidate = RUNTIME_MODE_OPTIONS[idx];
        if (candidate && t(candidate.label).toLowerCase().startsWith(query)) {
          event.preventDefault();
          setFocusedIndex(idx);
          return;
        }
      }
    }
  };

  const showFullAccessWarning = runtimeMode === "full-access";
  const fullAccessCautionNote = RUNTIME_MODE_VISUALS["full-access"].cautionNote;

  return (
    <div ref={containerRef} className="hud-perm-wrap">
      <button
        ref={triggerRef}
        type="button"
        data-runtime-mode={runtimeMode}
        data-security={activeSecurity}
        data-permissions-compact={compact ? "true" : undefined}
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        aria-controls={menuOpen ? permMenuId : undefined}
        aria-label={t("Permissions: {mode}", { mode: label })}
        title={t("Permissions: {mode} · {cue}", { mode: label, cue: t(activeVisual.scopeCue) })}
        onClick={() => (menuOpen ? setMenuOpen(false) : openMenuAt(activeIndex))}
        onKeyDown={handleTriggerKeyDown}
        className="hud-perm"
      >
        <span className="hud-perm-rail" aria-hidden="true" />
        <PermissionsGlyph mode={runtimeMode} className="hud-perm-glyph" />
        <span className="hud-perm-label">{label}</span>
        <PermChevronGlyph className="hud-perm-chevron" />
      </button>

      {menuOpen ? (
        <div
          ref={permMenuRef}
          id={permMenuId}
          role="menu"
          aria-label={t("Permissions mode")}
          data-align={align}
          data-active-security={activeSecurity}
          onKeyDown={handleMenuKeyDown}
          className="hud-perm-menu"
        >
          <div className="hud-perm-menu-head" aria-hidden="true">
            <span className="hud-perm-menu-title">{t("Permissions")}</span>
            <span className="hud-perm-menu-posture">{t(activePostureTag)}</span>
          </div>

          <div className="hud-perm-menu-list">
            {RUNTIME_MODE_OPTIONS.map((option, idx) => {
              const selected = option.id === runtimeMode;
              const visual = RUNTIME_MODE_VISUALS[option.id];
              const optionSecurity = resolveRuntimeSecurity(option.id, defaultRuntimeMode);
              return (
                <button
                  key={option.id}
                  ref={(node) => {
                    optionRefs.current[idx] = node;
                  }}
                  type="button"
                  role="menuitemradio"
                  aria-checked={selected}
                  tabIndex={idx === focusedIndex ? 0 : -1}
                  data-option-mode={option.id}
                  data-security={optionSecurity}
                  onFocus={() => setFocusedIndex(idx)}
                  onClick={() => selectMode(option.id)}
                  className="hud-perm-option"
                >
                  <span className="hud-perm-option-icon" aria-hidden="true">
                    <PermissionsGlyph mode={option.id} className="h-4 w-4" />
                  </span>
                  <span className="hud-perm-option-body">
                    <span className="hud-perm-option-row">
                      <span className="hud-perm-option-label">{t(option.label)}</span>
                      <span className="hud-perm-option-cue">{t(visual.scopeCue)}</span>
                    </span>
                    <span className="hud-perm-option-desc">{t(option.description)}</span>
                  </span>
                  <span className="hud-perm-option-check" aria-hidden="true">
                    {selected ? <Check className="h-3 w-3" /> : null}
                  </span>
                </button>
              );
            })}
          </div>

          {showFullAccessWarning && fullAccessCautionNote ? (
            <div className="hud-perm-warning" data-perm-warning="full-access">
              <PermissionsGlyph mode="full-access" className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span>{t(fullAccessCautionNote)}</span>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

const VoiceControls = retryableLazy(() =>
  import("./VoiceControls.tsx").then((mod) => ({ default: mod.VoiceControls })),
);

export const Composer = memo(function Composer({
  recipient,
  draftKey,
  threadId,
  providers,
  modelSelection,
  runtimeMode,
  interactionMode,
  cwd,
  projectId,
  hasActiveRun,
  canSubmit = true,
  placeholder,
  textareaRef,
  modelPickerOpenNonce,
  showPermissionsPill,
  compactBottomSpacing = false,
  onChangeModelSelection,
  onChangeRuntimeMode,
  onChangeInteractionMode,
  onSubmitMessage,
  clearDraftOnSubmit = true,
  onStopActiveRun,
  onForkThread,
  onSettleThread,
}: ComposerProps) {
  const t = useT("composer");
  const settings = useCockpitStore((state) => state.settings);
  const voiceEnabled = settings?.voice?.enabled === true;
  const voiceBusy = useCockpitStore((state) => state.voiceBusyDraftKey === draftKey);
  const [voiceTriggerHost, setVoiceTriggerHost] = useState<HTMLDivElement | null>(null);
  const serverDraining = useCockpitStore(
    (state) => state.serverConfig.config?.drainState?.draining === true,
  );
  const threadsById = useCockpitStore((state) => state.shell.threadsById);
  const shellThread = useCockpitStore((state) =>
    threadId !== null ? (state.shell.threadsById[threadId] ?? null) : null,
  );
  const projectedThreadProjectId = useCockpitStore((state) => {
    const thread = rootSession(state, threadId).projection?.thread;
    return thread && thread.id === threadId ? thread.projectId : null;
  });
  const fleetAgents = useCockpitStore((state) => selectThreadFleet(state, threadId));
  const dictation = useCockpitStore((state) =>
    state.lastDictationUndo?.draftKey === draftKey ? state.lastDictationUndo : null,
  );
  const canUndoDictation = dictation !== null;
  const restoreRawTranscript = useCockpitStore((state) => state.useRawDictationTranscript);
  const submitAfterVoice = useRef<((key: string, intent: ComposerSendIntent) => void) | null>(null);
  const storedDraft = useCockpitStore((state) => state.draftsByThreadId[draftKey] ?? EMPTY_DRAFT);
  const pendingUploads = useCockpitStore(
    (state) => state.pendingUploadsByDraftKey[draftKey] ?? EMPTY_PENDING_UPLOADS,
  );
  const startDraftImageUploads = useCockpitStore((state) => state.startDraftImageUploads);
  const retryDraftImageUpload = useCockpitStore((state) => state.retryDraftImageUpload);
  const removeDraftImageUpload = useCockpitStore((state) => state.removeDraftImageUpload);

  const pendingFreshContext = useCockpitStore((state) =>
    state.freshContextByThreadId.get(draftKey),
  );
  const setFreshContext = useCockpitStore((state) => state.setFreshContext);
  const [submitting, setSubmitting] = useState(false);
  const [pendingSubmitIntent, setPendingSubmitIntent] = useState<ComposerSendIntent | null>(null);
  const [dismissedStop, setDismissedStop] = useState<string | null>(null);
  const stopReceipt = useCockpitStore((state) =>
    state.stopReceipt?.threadId === threadId ? state.stopReceipt : null,
  );
  const sentMessageId = useSyncExternalStore(subscribeComposerSteering, () =>
    getSentMessageId(draftKey),
  );
  const anchoredRun = useSyncExternalStore(subscribeComposerSteering, () =>
    getDraftRunAnchor(draftKey),
  );
  const receipt = useCockpitStore((state) =>
    sentMessageId !== null && rootSession(state, threadId).threadId === threadId
      ? deliveryReceipt(rootSession(state, threadId).projection, sentMessageId)
      : null,
  );
  const [composerError, setComposerError] = useState<ComposerErrorState | null>(null);
  const [slashIndex, setSlashIndex] = useState(0);
  const [dismissedSlash, setDismissedSlash] = useState(false);
  const [isDragOver, setIsDragOver] = useState(false);
  const [isComposing, setIsComposing] = useState(false);
  const [inspectedRosterId, setInspectedRosterId] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const highlightMirrorRef = useRef<HTMLDivElement | null>(null);
  const slashMenuRef = useRef<HTMLDivElement | null>(null);
  const rosterPopoverRef = useRef<HTMLDivElement | null>(null);
  const shellRef = useRef<HTMLDivElement | null>(null);
  const innerRef = useRef<HTMLDivElement | null>(null);
  const cardRef = useRef<HTMLDivElement | null>(null);
  const barRef = useRef<HTMLDivElement | null>(null);
  const reviewRef = useRef<HTMLDivElement | null>(null);
  const dragDepthRef = useRef(0);
  const composerId = useId();
  const menuId = `${composerId}-menu`;
  const recipientId = `${composerId}-recipient`;

  const uploadingItems = useMemo(
    () => pendingUploads.filter((entry) => entry.status === "uploading"),
    [pendingUploads],
  );
  const hasUploadingAttachments = uploadingItems.length > 0;
  const hasFailedAttachments = pendingUploads.some((entry) => entry.status === "failed");
  const unsupportedAttachmentCount = storedDraft.attachments.filter(
    (entry) => !isSendableChatAttachment(entry),
  ).length;
  const hasUnsupportedAttachments = unsupportedAttachmentCount > 0;
  const hasBlockingAttachments =
    hasUploadingAttachments || hasFailedAttachments || hasUnsupportedAttachments;

  const activeProvider = useMemo(
    () =>
      providers.find((entry) => entry.instanceId === modelSelection?.instanceId) ??
      providers.find((entry) => entry.enabled) ??
      null,
    [modelSelection?.instanceId, providers],
  );
  const providerMeta = resolveProviderIdentityMeta(
    activeProvider?.driver,
    activeProvider?.instanceId ?? modelSelection?.instanceId,
  );
  const optionDescriptors = useMemo(
    () => resolveModelOptionDescriptors(activeProvider, modelSelection?.model, cwd ?? undefined),
    [activeProvider, cwd, modelSelection?.model],
  );

  const contextAlert = useCockpitStore(
    useShallow((state) =>
      selectComposerContextAlert(rootSession(state, threadId).projection, threadId),
    ),
  );

  const fleetSummary = useMemo(
    () => summarizeFleet(fleetAgents, threadsById),
    [fleetAgents, threadsById],
  );

  const timelineT = useT("timeline");
  const { activeRun, label, translatable } = useCockpitStore(
    useShallow((state) => {
      const projection = rootSession(state, threadId).projection;
      return hasActiveRun && projection !== null && projection.thread.id === threadId
        ? selectRunActivity(projection, timelineT)
        : EMPTY_RUN_ACTIVITY;
    }),
  );
  const stopStatus = useCockpitStore((state) =>
    selectStopStatus(state, rootSession(state, threadId).projection, activeRun),
  );
  const displayStopStatus =
    stopStatus !== null ? (KNOWN_STOP_STATUSES.has(stopStatus) ? t(stopStatus) : stopStatus) : null;
  const displayReceipt =
    receipt !== null ? (KNOWN_DELIVERY_RECEIPTS.has(receipt) ? t(receipt) : receipt) : null;
  const forceNotice =
    stopReceipt &&
    stopReceipt.runId !== dismissedStop &&
    (!activeRun || activeRun.id === stopReceipt.runId)
      ? stopReceipt.outcome === "shared"
        ? t("The provider process is shared and was left running.")
        : stopReceipt.outcome === "releasing"
          ? t("Provider shutdown was still pending when Force stop returned.")
          : null
      : null;
  const activeAction = useCockpitStore((state) =>
    serverDraining || stopStatus
      ? "queue"
      : activeMessageAction(rootSession(state, threadId).projection, activeRun, {
          text: storedDraft.text,
          attachments: storedDraft.attachments,
          modelSelection,
          freshContext: pendingFreshContext !== undefined,
        }),
  );
  const activeActivityLabel =
    activeRun?.status === "waiting"
      ? resolveWaitingActivity(fleetSummary, shellThread, t)
      : translatable
        ? t(label)
        : label;
  const activeRunStartedAtMs = useMemo(() => {
    const raw = activeRun?.startedAt ?? activeRun?.requestedAt ?? null;
    if (raw === null) return null;
    const parsed = Date.parse(raw);
    return Number.isFinite(parsed) ? parsed : null;
  }, [activeRun?.requestedAt, activeRun?.startedAt]);

  const hasContent = storedDraft.text.trim().length > 0 || storedDraft.attachments.length > 0;
  const hasDraftContent = voiceBusy || hasContent || pendingUploads.length > 0;
  const { resume, resuming } = useStoppedRun(threadId, modelSelection);
  const approvalsT = useT("approvals");
  const currentRunIdentity = resolveRunIdentity(
    hasActiveRun,
    activeRun?.id ?? null,
    shellThread?.activeRunId ?? null,
    activeRun?.activeAttemptId ?? null,
  );
  const runChangeReview = hasDraftContent
    ? evaluateRunChange(anchoredRun, currentRunIdentity)
    : null;

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- binds or clears the hide/reveal-stable run anchor when a restored draft mounts, hydrates its run ID, or empties
  useLayoutEffect(() => {
    if (!hasDraftContent) {
      if (anchoredRun !== null) clearDraftRunAnchor(draftKey);
      return;
    }
    if (shouldBindOrUpgradeAnchor(anchoredRun, currentRunIdentity)) {
      setDraftRunAnchor(draftKey, currentRunIdentity);
    }
  }, [anchoredRun, currentRunIdentity, draftKey, hasDraftContent]);

  const handleConfirmRunChange = () => {
    setDraftRunAnchor(draftKey, currentRunIdentity);
    setComposerError(null);
    textareaRef.current?.focus();
  };

  const activeThreadProjectId = projectedThreadProjectId ?? shellThread?.projectId ?? null;
  const effectiveProjectId = projectId ?? activeThreadProjectId;
  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- Register the mounted textarea with the global voice shortcut listener.
  useLayoutEffect(() => {
    if (voiceEnabled)
      return registerVoicePaneTarget(draftKey, {
        projectId: effectiveProjectId,
        getTextarea: () => textareaRef.current,
      });
  }, [voiceEnabled, draftKey, effectiveProjectId, textareaRef]);
  const defaultRuntimeMode = useMemo(
    () =>
      resolveEffectiveDefaultRuntimeMode({
        projectDefaultRuntimeMode:
          effectiveProjectId !== null
            ? settings?.projectSettingsOverrides?.[effectiveProjectId]?.defaultRuntimeMode
            : undefined,
        settingsDefaultRuntimeMode: settings?.defaultRuntimeMode,
      }),
    [effectiveProjectId, settings?.defaultRuntimeMode, settings?.projectSettingsOverrides],
  );

  const providerSlashCommands = useMemo(() => {
    if (!activeProvider) return [];
    const ws = cwd
      ? activeProvider.workspaceSnapshots?.find((entry) => entry.cwd === cwd)
      : undefined;
    return ws?.slashCommands.length ? ws.slashCommands : activeProvider.slashCommands;
  }, [activeProvider, cwd]);

  const slashMatch = /^\/([^\s]*)$/u.exec(storedDraft.text);
  const slashQuery = slashMatch ? (slashMatch[1] ?? "") : null;
  const slashCommands = useMemo(() => {
    if (slashQuery === null || dismissedSlash) return [];
    return filterSlashCommands(slashQuery, providerSlashCommands).filter((cmd) => {
      if (cmd.source !== "builtin") return true;
      if (cmd.name === "stop") return onStopActiveRun !== undefined;
      if (cmd.name === "fork") return onForkThread !== undefined;
      if (cmd.name === "settle") return onSettleThread !== undefined;
      return true;
    });
  }, [
    dismissedSlash,
    onForkThread,
    onSettleThread,
    onStopActiveRun,
    providerSlashCommands,
    slashQuery,
  ]);
  const localTeamRosters = settings?.teamRosters ?? EMPTY_ROSTERS;
  const rosterProjectId = projectId ?? activeThreadProjectId;
  const repoTeamRosters = useCockpitStore((state) =>
    rosterProjectId === null
      ? EMPTY_ROSTERS
      : (state.shell.projectsById[rosterProjectId]?.repoTeamRosters ?? EMPTY_ROSTERS),
  );
  const teamRosters = useMemo(
    () => resolveRosters(localTeamRosters, repoTeamRosters),
    [localTeamRosters, repoTeamRosters],
  );
  const suppressedRosterIds = storedDraft.suppressedRosterIds ?? EMPTY_IDS;
  const deferredDraftText = useDeferredValue(storedDraft.text);
  const matchedRosters = useMemo(
    () =>
      teamRosters.length === 0
        ? EMPTY_ROSTERS
        : matchRosters(deferredDraftText, localTeamRosters, repoTeamRosters, suppressedRosterIds),
    [deferredDraftText, localTeamRosters, repoTeamRosters, suppressedRosterIds, teamRosters],
  );
  const inspectedRoster = matchedRosters.find((roster) => roster.id === inspectedRosterId) ?? null;
  const rosterPopoverOpen = inspectedRoster !== null;

  useEffect(() => {
    if (!rosterPopoverOpen) return;
    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      if (rosterPopoverRef.current?.contains(target) || target.closest("[data-matched-roster]")) {
        return;
      }
      setInspectedRosterId(null);
    };
    document.addEventListener("mousedown", handlePointerDown);
    return () => document.removeEventListener("mousedown", handlePointerDown);
  }, [rosterPopoverOpen]);

  const rosterMention = slashQuery === null ? /(?:^|\s)@([^\s@]*)$/u.exec(storedDraft.text) : null;
  const rosterQuery = rosterMention?.[1]?.toLowerCase() ?? null;
  const rosterOptions =
    rosterQuery === null || dismissedSlash
      ? EMPTY_ROSTERS
      : teamRosters.filter(
          (roster) =>
            roster.keywords.length > 0 &&
            [roster.id, roster.name, ...roster.keywords].some((value) =>
              value.toLowerCase().includes(rosterQuery),
            ),
        );
  const showSlashMenu = slashQuery !== null && !dismissedSlash && slashCommands.length > 0;
  const showRosterMenu = rosterOptions.length > 0;
  useComposerPopup(
    slashMenuRef,
    innerRef,
    showSlashMenu ? "slash" : showRosterMenu ? "roster" : null,
  );
  useComposerPopup(
    rosterPopoverRef,
    innerRef,
    rosterPopoverOpen && !showSlashMenu && !showRosterMenu ? "seats" : null,
  );
  const menuLength = showSlashMenu ? slashCommands.length : rosterOptions.length;
  const clampedSlashIndex = Math.min(slashIndex, Math.max(0, menuLength - 1));

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- scrolls keyboard-selected slash command option into view inside the bounded menu
  useEffect(() => {
    if (!showSlashMenu && !showRosterMenu) return;
    slashMenuRef.current
      ?.querySelector<HTMLElement>(`[data-slash-index="${clampedSlashIndex}"]`)
      ?.scrollIntoView?.({ block: "nearest" });
  }, [clampedSlashIndex, showRosterMenu, showSlashMenu]);

  const wasReviewOpenRef = useRef(false);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- caps textarea and fallback inline height against available pane height so deck and review stay reachable
  useLayoutEffect(() => {
    const needsScroll = syncComposerLayoutHeight(
      shellRef.current,
      innerRef.current,
      cardRef.current,
      textareaRef.current,
    );
    syncHighlightMirror(textareaRef.current, highlightMirrorRef.current);
    const hasReview = runChangeReview !== null;
    if (needsScroll && hasReview && !wasReviewOpenRef.current) {
      reviewRef.current?.scrollIntoView?.({ block: "nearest" });
    }
    wasReviewOpenRef.current = hasReview;
  });

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- re-measures composer height budget when pane height, bar height, textarea width, or sibling trays change
  useEffect(() => {
    const el = textareaRef.current;
    const shell = shellRef.current;
    const bar = barRef.current;
    if (!el) return;
    const pane =
      shell?.parentElement?.hasAttribute("data-chat-pane") === true ? shell.parentElement : null;
    let lastWidth = el.clientWidth;
    let lastPaneHeight = pane?.clientHeight ?? 0;
    let lastShellHeight = shell?.clientHeight ?? 0;
    let lastBarHeight = bar ? elementBoxHeight(bar) : 0;

    let resizeFrame: number | null = null;
    let resizeObserver: ResizeObserver | null = null;
    if (typeof globalThis.ResizeObserver === "function") {
      resizeObserver = new globalThis.ResizeObserver(() => {
        const nextWidth = el.clientWidth;
        const nextPaneHeight = pane?.clientHeight ?? 0;
        const nextShellHeight = shell?.clientHeight ?? 0;
        const nextBarHeight = bar ? elementBoxHeight(bar) : 0;
        if (
          nextWidth === lastWidth &&
          nextPaneHeight === lastPaneHeight &&
          nextShellHeight === lastShellHeight &&
          nextBarHeight === lastBarHeight
        ) {
          return;
        }
        // Lazy trays can take space after the warning is mounted. Follow its lower edge
        // only inside the composer, and only if the operator hasn't scrolled away.
        const keepReview =
          shell &&
          reviewRef.current &&
          nextShellHeight < lastShellHeight &&
          shell.scrollHeight - shell.scrollTop - lastShellHeight <= 16;
        lastWidth = nextWidth;
        lastPaneHeight = nextPaneHeight;
        lastShellHeight = nextShellHeight;
        lastBarHeight = nextBarHeight;
        if (!pane || typeof requestAnimationFrame === "undefined") {
          syncComposerLayoutHeight(shellRef.current, innerRef.current, cardRef.current, el);
          return;
        }
        // A resized textarea can resize the shell itself. Write only after this observer
        // delivery so WebKit never drops notifications from a recursing resize.
        if (resizeFrame !== null) cancelAnimationFrame(resizeFrame);
        resizeFrame = requestAnimationFrame(() => {
          resizeFrame = null;
          const scrolls = syncComposerLayoutHeight(
            shellRef.current,
            innerRef.current,
            cardRef.current,
            el,
          );
          if (shell && scrolls && keepReview) shell.scrollTop = shell.scrollHeight;
        });
      });
      resizeObserver.observe(el);
      if (pane) resizeObserver.observe(pane);
      if (shell && pane) resizeObserver.observe(shell);
      if (bar) resizeObserver.observe(bar);
    }

    let mutationObserver: MutationObserver | null = null;
    if (pane && typeof globalThis.MutationObserver === "function") {
      mutationObserver = new globalThis.MutationObserver(() => {
        syncComposerLayoutHeight(shellRef.current, innerRef.current, cardRef.current, el);
      });
      mutationObserver.observe(pane, { childList: true });
    }

    return () => {
      if (resizeFrame !== null) cancelAnimationFrame(resizeFrame);
      resizeObserver?.disconnect();
      mutationObserver?.disconnect();
    };
  }, [textareaRef]);

  const ultrathinkEnabled =
    Boolean(storedDraft.ultrathink) ||
    isUltrathinkActive(modelSelection?.options, optionDescriptors);
  const supportsUltrathink =
    providerMeta.key === "claude" ||
    optionDescriptors.some(
      (descriptor) =>
        descriptor.type === "select" &&
        (descriptor.promptInjectedValues?.includes("ultrathink") ||
          descriptor.options.some((opt) => opt.id === "ultrathink")),
    );

  const updateDraft = (patch: Partial<ComposerDraft>) => {
    useCockpitStore.getState().updateThreadDraft(draftKey, (current) => ({
      ...current,
      ...patch,
      updatedAtMs: Date.now(),
    }));
  };

  const handleToggleUltrathink = () => {
    const nextEnabled = !ultrathinkEnabled;
    updateDraft({ ultrathink: nextEnabled });
    if (modelSelection) {
      onChangeModelSelection({
        ...modelSelection,
        options: applyUltrathinkOption(modelSelection.options, nextEnabled, optionDescriptors),
      });
    }
  };

  const handleModelPickerSelectionChange = (next: WireModelSelection) => {
    if (storedDraft.ultrathink) {
      const nextProvider =
        providers.find((entry) => entry.instanceId === next.instanceId) ?? activeProvider;
      const nextDescriptors = resolveModelOptionDescriptors(
        nextProvider,
        next.model,
        cwd ?? undefined,
      );
      if (!isUltrathinkActive(next.options, nextDescriptors)) {
        updateDraft({ ultrathink: false });
      }
    }
    onChangeModelSelection(next);
  };

  const executeBuiltinSlash = (command: string, remainder: string): boolean => {
    switch (command) {
      case "clear":
        setFreshContext(draftKey, Symbol());
        updateDraft({ text: remainder });
        return true;
      case "plan":
        onChangeInteractionMode?.("plan");
        updateDraft({ text: remainder });
        return true;
      case "default":
        onChangeInteractionMode?.("default");
        updateDraft({ text: remainder });
        return true;
      case "stop":
        if (!stopStatus) onStopActiveRun?.();
        updateDraft({ text: "" });
        return true;
      case "fork":
        onForkThread?.();
        updateDraft({ text: "" });
        return true;
      case "settle":
        onSettleThread?.();
        updateDraft({ text: "" });
        return true;
      case "ultrathink":
        if (!ultrathinkEnabled) handleToggleUltrathink();
        updateDraft({ text: remainder });
        return true;
      default:
        return false;
    }
  };

  const applySlashCommandSelection = (cmd: CockpitSlashCommandDefinition) => {
    setDismissedSlash(false);
    if (cmd.source === "builtin") {
      executeBuiltinSlash(cmd.name, "");
      return;
    }
    updateDraft({ text: `/${cmd.name} ` });
    textareaRef.current?.focus();
  };

  const applyRosterSelection = (roster: WireTeamRoster) => {
    const keyword = roster.keywords[0];
    if (keyword === undefined || rosterMention === null) return;
    const atIndex = storedDraft.text.length - (rosterMention[1]?.length ?? 0) - 1;
    setDismissedSlash(false);
    updateDraft({
      text: `${storedDraft.text.slice(0, atIndex)}${keyword} `,
      suppressedRosterIds: suppressedRosterIds.filter((id) => id !== roster.id),
    });
    textareaRef.current?.focus();
  };

  const muteRoster = (rosterId: string) => {
    if (inspectedRosterId === rosterId) setInspectedRosterId(null);
    updateDraft({ suppressedRosterIds: [...suppressedRosterIds, rosterId] });
  };

  const uploadFiles = (
    files: ReadonlyArray<File>,
    options?: { readonly source?: WirePastedTextAttachmentSource },
  ) => {
    if (files.length === 0) return;
    for (const file of files) {
      cacheLocalFilePreview(file);
    }
    setComposerError(null);
    setSentMessageId(draftKey, null);
    if (options === undefined) startDraftImageUploads(draftKey, threadId ?? draftKey, files);
    else startDraftImageUploads(draftKey, threadId ?? draftKey, files, options);
    ensureDraftRunAnchor(draftKey, currentRunIdentity);
  };

  const handleRetryUpload = (uploadId: string) => {
    setComposerError(null);
    retryDraftImageUpload(draftKey, threadId ?? draftKey, uploadId);
  };

  const handleRemovePendingUpload = (uploadId: string) => {
    removeDraftImageUpload(draftKey, uploadId);
  };

  const handleDragEnter = (event: DragEvent<HTMLDivElement>) => {
    const hasFiles = Array.from(event.dataTransfer?.types ?? []).includes("Files");
    if (!hasFiles) return;
    event.preventDefault();
    dragDepthRef.current += 1;
    setIsDragOver(true);
  };

  const handleDragOver = (event: DragEvent<HTMLDivElement>) => {
    const hasFiles = Array.from(event.dataTransfer?.types ?? []).includes("Files");
    if (!hasFiles) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
    if (!isDragOver) setIsDragOver(true);
  };

  const handleDragLeave = (event: DragEvent<HTMLDivElement>) => {
    if (!isDragOver && dragDepthRef.current === 0) return;
    event.preventDefault();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) {
      setIsDragOver(false);
    }
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    dragDepthRef.current = 0;
    setIsDragOver(false);
    const dataTransfer = event.dataTransfer;
    const allFiles = Array.from(dataTransfer?.files ?? []);
    const fileItems = Array.from(dataTransfer?.items ?? []).filter((item) => item.kind === "file");
    if (allFiles.length === 0 && fileItems.length === 0) return;
    event.preventDefault();
    const files: File[] = [];
    let skipped = false;
    if (fileItems.length > 0) {
      for (const item of fileItems) {
        // Linux Chromium/WebKit report dropped folders with non-zero size, so prefer FileSystemEntry.
        const entry = typeof item.webkitGetAsEntry === "function" ? item.webkitGetAsEntry() : null;
        if (entry?.isDirectory) {
          skipped = true;
          continue;
        }
        const file = item.getAsFile();
        if (file === null || (entry === null && file.size === 0 && file.type === "")) {
          skipped = true;
          continue;
        }
        files.push(file);
      }
    } else {
      for (const file of allFiles) {
        if (file.size === 0 && file.type === "") {
          skipped = true;
          continue;
        }
        files.push(file);
      }
    }
    uploadFiles(files);
    if (skipped) setComposerError({ kind: "skipped_entries" });
  };

  const handlePaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const files = clipboardFiles(event.clipboardData);
    if (files.length > 0) {
      event.preventDefault();
      uploadFiles(files);
      return;
    }
    const text = event.clipboardData.getData("text/plain");
    if (text.length < 16_000 && text.split(/\r\n?|\n/u, 250).length < 250) return;
    event.preventDefault();
    uploadFiles([new File([text], `pasted-text-${Date.now()}.txt`, { type: "text/plain" })], {
      source: { _tag: "pasted-text" },
    });
  };

  const triggerSubmit = async (intent: ComposerSendIntent) => {
    if (
      resuming ||
      submitting ||
      !canSubmit ||
      hasBlockingAttachments ||
      hasBlockingDraftUploads(draftKey) ||
      runChangeReview !== null
    ) {
      return;
    }
    if (voiceBusy) {
      queueSubmitAfterVoice(draftKey, intent, (next) => submitAfterVoice.current?.(draftKey, next));
      return;
    }
    const submittedText = storedDraft.text;
    const submittedAttachments = storedDraft.attachments.filter(isSendableChatAttachment);
    const submittedAttachmentIds = submittedAttachments.map((entry) => entry.id);
    const trimmed = submittedText.trim();
    if (trimmed.length === 0 && submittedAttachments.length === 0) return;

    const builtin = parseBuiltinSlashCommand(trimmed);
    if (builtin !== null && builtin.remainder.length === 0 && submittedAttachments.length === 0) {
      if (executeBuiltinSlash(builtin.command, "")) return;
    }

    const liveState = useCockpitStore.getState();
    const liveProjection = threadId !== null ? rootSession(liveState, threadId).projection : null;
    const liveRun =
      liveProjection !== null && liveProjection.thread.id === threadId
        ? selectActiveRun(liveProjection)
        : null;
    const liveRunIdentity =
      threadId !== null && liveProjection !== null && liveProjection.thread.id === threadId
        ? resolveRunIdentity(
            liveRun !== null,
            liveRun?.id ?? null,
            liveState.shell.threadsById[threadId]?.activeRunId ?? null,
            liveRun?.activeAttemptId ?? null,
          )
        : null;
    if (
      !isSubmissionConsistentWithLiveRun({
        intent,
        anchor: anchoredRun,
        renderedRun: currentRunIdentity,
        liveRun: liveRunIdentity,
      })
    ) {
      if (anchoredRun === null && hasDraftContent) {
        setDraftRunAnchor(draftKey, currentRunIdentity);
      }
      return;
    }

    if (!beginDraftSubmission(draftKey)) return;
    setSubmitting(true);
    setPendingSubmitIntent(intent);
    setSentMessageId(draftKey, null);
    setComposerError(null);
    try {
      const effectiveSelection =
        modelSelection && ultrathinkEnabled
          ? {
              ...modelSelection,
              options: applyUltrathinkOption(modelSelection.options, true, optionDescriptors),
            }
          : modelSelection;

      const messageId = await onSubmitMessage({
        text: trimmed,
        attachments: submittedAttachments,
        intent,
        modelSelection: effectiveSelection,
        freshContext: pendingFreshContext !== undefined,
        ...(suppressedRosterIds.length > 0 ? { suppressedRosterIds } : {}),
      });

      if (messageId && hasActiveRun) setSentMessageId(draftKey, messageId);

      const cleanedOptions = effectiveSelection?.options
        ? clearNonStickyOptionsAfterSend(effectiveSelection.options, optionDescriptors)
        : undefined;
      const cleanedNextSelection: WireModelSelection | null =
        ultrathinkEnabled && effectiveSelection && cleanedOptions !== undefined
          ? {
              ...effectiveSelection,
              options: cleanedOptions,
            }
          : null;
      if (cleanedNextSelection !== null) {
        onChangeModelSelection(cleanedNextSelection);
      }
      if (pendingFreshContext !== undefined) {
        setFreshContext(draftKey, null, pendingFreshContext);
      }
      if (clearDraftOnSubmit) {
        useCockpitStore.getState().clearSubmittedDraft(draftKey, {
          text: submittedText,
          attachmentIds: submittedAttachmentIds,
          nextModelSelection: cleanedNextSelection,
        });
      }
    } catch (error) {
      setComposerError({
        kind: "raw",
        message: error instanceof Error ? error.message : String(error),
      });
    } finally {
      endDraftSubmission(draftKey);
      setSubmitting(false);
      setPendingSubmitIntent(null);
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (isImeKeyEvent(event)) return;

    if (event.key === "Escape" && inspectedRoster !== null && !showSlashMenu && !showRosterMenu) {
      event.preventDefault();
      setInspectedRosterId(null);
      return;
    }

    if (showSlashMenu || showRosterMenu) {
      if (event.key === "ArrowDown") {
        event.preventDefault();
        setSlashIndex((prev) => (prev + 1) % menuLength);
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        setSlashIndex((prev) => (prev - 1 + menuLength) % menuLength);
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        setDismissedSlash(true);
        return;
      }
      if (event.key === "Enter" || event.key === "Tab") {
        const pickedCommand = showSlashMenu ? slashCommands[clampedSlashIndex] : undefined;
        const pickedRoster = showSlashMenu ? undefined : rosterOptions[clampedSlashIndex];
        if (pickedCommand) {
          event.preventDefault();
          applySlashCommandSelection(pickedCommand);
          return;
        }
        if (pickedRoster) {
          event.preventDefault();
          applyRosterSelection(pickedRoster);
          return;
        }
      }
    }

    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      if (runChangeReview !== null) {
        reviewRef.current?.scrollIntoView?.({ block: "nearest" });
        return;
      }
      if (hasBlockingAttachments || hasBlockingDraftUploads(draftKey)) return;
      const intent = resolveComposerSendIntent({
        activeAction: hasActiveRun ? activeAction : null,
        ctrlOrMeta: event.ctrlKey || event.metaKey,
      });
      void triggerSubmit(intent);
    }
  };

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- Voice completion must use the mounted pane's latest run, draft and attachment guards.
  useLayoutEffect(() => {
    submitAfterVoice.current = (key, intent) => {
      if (
        key === draftKey &&
        !voiceBusy &&
        storedDraft.text.trim() &&
        useCockpitStore.getState().draftsByThreadId[key] === storedDraft
      )
        void triggerSubmit(intent);
    };
    return () => {
      submitAfterVoice.current = null;
    };
  });

  const submitDisabled =
    (!hasContent && !voiceBusy) ||
    resuming ||
    submitting ||
    !canSubmit ||
    hasBlockingAttachments ||
    runChangeReview !== null;
  const textareaStyle = { fieldSizing: "content" } as CSSProperties;
  const showAttachmentStrip =
    canUndoDictation ||
    pendingFreshContext !== undefined ||
    storedDraft.attachments.length > 0 ||
    pendingUploads.length > 0 ||
    matchedRosters.length > 0;

  const shouldRenderFullPermissionsPill =
    runtimeMode !== undefined &&
    (showPermissionsPill === true ||
      (showPermissionsPill === undefined &&
        (runtimeMode === "full-access" || runtimeMode !== defaultRuntimeMode)));
  const shouldRenderCompactPermissionsIcon =
    runtimeMode !== undefined &&
    showPermissionsPill === undefined &&
    !shouldRenderFullPermissionsPill;

  const showCircularStopCta =
    hasActiveRun &&
    !hasContent &&
    !voiceBusy &&
    !hasBlockingAttachments &&
    onStopActiveRun !== undefined;
  const showPermissions = shouldRenderFullPermissionsPill || shouldRenderCompactPermissionsIcon;
  const deckSecurity =
    showPermissions && runtimeMode !== undefined
      ? resolveRuntimeSecurity(runtimeMode, defaultRuntimeMode)
      : undefined;
  const highlightSegments = useMemo(
    () => tokenizeComposerHighlight(storedDraft.text, matchedRosters),
    [matchedRosters, storedDraft.text],
  );
  const syntaxHighlightActive = highlightSegments !== null && !isComposing;
  const cardStyle = ultrathinkEnabled
    ? ({ "--hud-ultrathink-c": providerMeta.colorVar } as CSSProperties)
    : undefined;
  const hasSplitCta = hasActiveRun && !showCircularStopCta && activeAction !== "queue";
  const hasTelemetry =
    hasUploadingAttachments ||
    contextAlert.band !== null ||
    Boolean(shellThread?.worktreePath) ||
    matchedRosters.length > 0 ||
    ultrathinkEnabled;
  const matchedSeatTotal = matchedRosters.reduce(
    (total, roster) => total + rosterSeatCount(roster),
    0,
  );

  const actionLabel = t(ACTION_LABEL[activeAction]);
  const steerShortcutHint = IS_MAC ? "⌘↵" : "Ctrl+↵";
  const steerShortcutAria = IS_MAC ? "⌘↵" : "Ctrl+Enter";
  const attachedCount = storedDraft.attachments.length;
  const attachState = isDragOver
    ? "drag"
    : hasFailedAttachments || hasUnsupportedAttachments
      ? "error"
      : hasUploadingAttachments
        ? "uploading"
        : attachedCount > 0
          ? "ready"
          : "idle";
  const attachTitle = isDragOver
    ? t("Drop files to attach")
    : hasFailedAttachments
      ? t("Attach files · upload failed")
      : hasUnsupportedAttachments
        ? t("Attach files · unsupported attachment")
        : hasUploadingAttachments
          ? uploadingItems.length === 1
            ? t("Uploading file...")
            : t("Uploading {count} files...", { count: uploadingItems.length })
          : attachedCount > 0
            ? t("Attach files · {count} attached", { count: attachedCount })
            : t("Attach files");
  const attachBadgeText = hasUploadingAttachments
    ? `+${uploadingItems.length}`
    : attachedCount > 0
      ? String(attachedCount)
      : null;
  const displayComposerError =
    composerError === null
      ? null
      : composerError.kind === "skipped_entries"
        ? t("Skipped folders or empty files with no file type.")
        : KNOWN_COMPOSER_ERRORS.has(composerError.message)
          ? t(composerError.message)
          : composerError.message;

  const receiptPresentation = classifyDeliveryReceipt(receipt);
  const stopPresentation = classifyStopStatus(stopStatus);
  const reviewCopy =
    runChangeReview !== null ? runChangeCopy(runChangeReview.kind, activeAction) : null;
  const reviewMessage =
    reviewCopy === null
      ? null
      : reviewCopy.usesShortcut
        ? t(reviewCopy.message, { shortcut: steerShortcutHint })
        : t(reviewCopy.message);
  const activeGuideText =
    stopStatus !== null
      ? t("Stopping run · Enter or {shortcut} queues next", { shortcut: steerShortcutHint })
      : activeAction === "restart"
        ? t("Enter queues · {shortcut} interrupts & restarts this run", {
            shortcut: steerShortcutHint,
          })
        : activeAction === "steer"
          ? t("Enter queues · {shortcut} steers active run", { shortcut: steerShortcutHint })
          : t("Enter or {shortcut} queues follow-up after this run", {
              shortcut: steerShortcutHint,
            });
  const idleGuideText = serverDraining
    ? t("Enter or {shortcut} queues for after restart", { shortcut: steerShortcutHint })
    : t("Enter or {shortcut} sends", { shortcut: steerShortcutHint });

  return (
    <div
      ref={shellRef}
      data-composer-shell="true"
      className={`hud-composer-shell bg-[var(--surface-canvas)] px-4 pt-1 ${
        compactBottomSpacing ? "pb-1" : "pb-3.5"
      }`}
    >
      <div
        ref={innerRef}
        className="hud-composer-inner relative mx-auto w-full max-w-[var(--stream-measure)]"
      >
        {showSlashMenu ? (
          <div
            ref={slashMenuRef}
            id={menuId}
            role="listbox"
            aria-label={t("Slash commands")}
            className="absolute right-0 bottom-full left-0 z-[var(--z-popover)] mb-2 max-h-56 overflow-x-hidden overflow-y-auto rounded-[var(--radius-shell)] border border-[var(--hairline-strong)] bg-[var(--surface-popover)] p-1 shadow-[var(--shadow-popover)]"
          >
            {slashCommands.map((cmd, idx) => (
              <button
                key={`${cmd.source}:${cmd.name}`}
                id={`${menuId}-${idx}`}
                data-slash-index={idx}
                type="button"
                role="option"
                aria-selected={idx === clampedSlashIndex}
                onMouseDown={(event) => {
                  event.preventDefault();
                  applySlashCommandSelection(cmd);
                }}
                className={`flex w-full cursor-pointer items-center justify-between gap-2 rounded-[var(--radius-card)] px-2.5 py-1.5 text-left text-xs transition-colors ${
                  idx === clampedSlashIndex
                    ? "bg-[var(--surface-active)] text-[var(--ink-primary)]"
                    : "text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)]"
                }`}
              >
                <span className="flex min-w-0 items-center gap-2">
                  <span className="shrink-0 font-mono font-semibold text-[var(--ink-primary)]">
                    /{cmd.name}
                  </span>
                  {cmd.inputHint ? (
                    <span className="shrink-0 font-mono text-2xs text-[var(--ink-muted)]">
                      {cmd.inputHint}
                    </span>
                  ) : null}
                  <span className="truncate text-2xs text-[var(--ink-muted)]">
                    {cmd.source === "builtin"
                      ? t(cmd.description)
                      : cmd.description === "Provider slash command."
                        ? t("Provider slash command.")
                        : cmd.description}
                  </span>
                </span>
                <span className="shrink-0 rounded-[var(--radius-chip)] bg-[var(--surface-chip)] px-1.5 py-0.5 font-mono text-2xs text-[var(--ink-muted)] uppercase">
                  {t(cmd.source)}
                </span>
              </button>
            ))}
          </div>
        ) : showRosterMenu ? (
          <div
            ref={slashMenuRef}
            id={menuId}
            role="listbox"
            aria-label={t("Team rosters")}
            className="absolute right-0 bottom-full left-0 z-[var(--z-popover)] mb-2 max-h-56 overflow-x-hidden overflow-y-auto rounded-[var(--radius-shell)] border border-[var(--hairline-strong)] bg-[var(--surface-popover)] p-1 shadow-[var(--shadow-popover)]"
          >
            {rosterOptions.map((roster, idx) => (
              <button
                key={roster.id}
                id={`${menuId}-${idx}`}
                data-slash-index={idx}
                type="button"
                role="option"
                aria-selected={idx === clampedSlashIndex}
                onMouseDown={(event) => {
                  event.preventDefault();
                  applyRosterSelection(roster);
                }}
                className={`flex w-full cursor-pointer items-center justify-between gap-2 rounded-[var(--radius-card)] px-2.5 py-1.5 text-left text-xs transition-colors ${
                  idx === clampedSlashIndex
                    ? "bg-[var(--surface-active)] text-[var(--ink-primary)]"
                    : "text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)]"
                }`}
              >
                <span className="flex min-w-0 items-center gap-2">
                  <span className="shrink-0 font-semibold text-[var(--ink-primary)]">
                    {roster.name}
                  </span>
                  <span className="truncate font-mono text-2xs text-[var(--ink-muted)]">
                    {roster.keywords.join(", ")}
                  </span>
                </span>
                <span className="shrink-0 rounded-[var(--radius-chip)] bg-[var(--surface-chip)] px-1.5 py-0.5 font-mono text-2xs text-[var(--ink-muted)] uppercase">
                  {t("{count} seats", { count: rosterSeatCount(roster) })}
                </span>
              </button>
            ))}
          </div>
        ) : inspectedRoster !== null ? (
          <div
            ref={rosterPopoverRef}
            role="dialog"
            aria-label={t("{name} seats", { name: inspectedRoster.name })}
            onKeyDown={(event) => {
              if (event.key !== "Escape" || isImeKeyEvent(event)) return;
              event.preventDefault();
              setInspectedRosterId(null);
            }}
            className="absolute right-0 bottom-full left-0 z-[var(--z-popover)] mb-2 max-h-56 overflow-x-hidden overflow-y-auto rounded-[var(--radius-shell)] border border-[var(--hairline-strong)] bg-[var(--surface-popover)] p-1 shadow-[var(--shadow-popover)]"
          >
            {inspectedRoster.seats.map((seat) => {
              const summary = rosterSeatSummary(seat, t);
              return (
                <div
                  key={seat.id}
                  className="flex w-full items-center justify-between gap-2 rounded-[var(--radius-card)] px-2.5 py-1.5 text-left text-xs text-[var(--ink-secondary)]"
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <span className="shrink-0 font-semibold text-[var(--ink-primary)]">
                      {rosterSeatTitle(seat, t)}
                    </span>
                    {summary.length > 0 ? (
                      <span className="truncate font-mono text-2xs text-[var(--ink-muted)]">
                        {summary}
                      </span>
                    ) : null}
                  </span>
                  <span className="shrink-0 rounded-[var(--radius-chip)] bg-[var(--surface-chip)] px-1.5 py-0.5 font-mono text-2xs text-[var(--ink-muted)] uppercase">
                    ×{seat.count ?? 1}
                  </span>
                </div>
              );
            })}
          </div>
        ) : null}

        {serverDraining ? (
          <p data-drain-hint="true" className="px-1 pb-1.5 text-2xs text-[var(--status-working)]">
            {t(
              "Server is draining for restart. Messages you send now are queued for after restart.",
            )}
          </p>
        ) : null}

        {hasActiveRun && threadId !== null ? (
          <div className="flex items-center justify-between gap-2 px-1 pb-1.5 text-xs text-[var(--ink-muted)]">
            <div className="flex min-w-0 items-center gap-1.5">
              <CircleDashed
                className="h-3.5 w-3.5 shrink-0 text-[var(--status-working)]"
                aria-hidden="true"
              />
              <span className="truncate" role={stopStatus ? "status" : undefined}>
                {displayStopStatus ?? activeActivityLabel}
              </span>
              {activeRunStartedAtMs !== null ? (
                <ElapsedTimer
                  startedAtMs={activeRunStartedAtMs}
                  completedAtMs={null}
                  format="compact"
                  className="shrink-0 font-mono text-2xs text-[var(--ink-muted)]"
                />
              ) : null}
            </div>
            {onStopActiveRun && !showCircularStopCta ? (
              <button
                type="button"
                disabled={stopStatus !== null}
                onClick={onStopActiveRun}
                aria-label={stopStatus ? t("Stopping active run") : t("Stop active run")}
                className="shrink-0 cursor-pointer rounded-[var(--radius-control)] px-1.5 py-0.5 text-2xs font-medium text-[var(--ink-muted)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--status-failed)]"
              >
                {stopStatus ? t("Stopping...") : t("Stop")}
              </button>
            ) : null}
          </div>
        ) : null}

        {threadId !== null ? (
          <GitHobotnicaDraftStrip
            threadId={threadId}
            onInserted={() => textareaRef.current?.focus()}
          />
        ) : null}

        {displayComposerError ? (
          <div
            role="alert"
            className="mx-5 flex items-center justify-between gap-2 rounded-t-[var(--radius-shell)] border border-b-0 border-[var(--status-failed)]/35 bg-[var(--surface-panel)] px-3 py-1.5 text-xs text-[var(--status-failed)]"
          >
            <span className="min-w-0 truncate">{displayComposerError}</span>
            <button
              type="button"
              onClick={() => setComposerError(null)}
              aria-label={t("Dismiss error")}
              className="shrink-0 cursor-pointer rounded-[var(--radius-control)] p-0.5 text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
            >
              <X className="h-3 w-3" />
            </button>
          </div>
        ) : null}

        <div
          ref={cardRef}
          data-composer-card="true"
          data-drag-over={isDragOver ? "true" : undefined}
          data-ultrathink={ultrathinkEnabled ? "true" : undefined}
          data-interaction-mode={interactionMode === "plan" ? "plan" : undefined}
          data-run-change={runChangeReview?.kind}
          style={cardStyle}
          onDragEnter={handleDragEnter}
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          onDrop={handleDrop}
          className="hud-composer hud-rim-dual @container/composer rounded-[var(--radius-shell)] shadow-[var(--shadow-composer)]"
        >
          {recipient ? (
            <div className="night-recipient" id={recipientId}>
              <span className="truncate" title={recipient}>
                {recipient}
              </span>
            </div>
          ) : null}
          {isDragOver ? (
            <div className="flex items-center gap-1.5 border-b border-[var(--accent-brand)]/30 px-3.5 py-1.5 text-xs font-medium text-[var(--ink-primary)]">
              <AttachMediaGlyph className="h-3.5 w-3.5 shrink-0 text-[var(--accent-brand)]" />
              <span>{t("Drop files to attach")}</span>
            </div>
          ) : null}

          {showAttachmentStrip ? (
            <div
              data-composer-attachments="true"
              className="hud-composer-attachments flex flex-wrap items-center gap-1.5 px-3.5 pt-2.5 pb-0.5"
            >
              {canUndoDictation ? (
                <span className="inline-flex items-center gap-1.5 rounded-[var(--radius-card)] bg-[var(--surface-chip)] px-2 py-0.5 text-xs text-[var(--ink-muted)]">
                  <span role="status">{t("Dictated text inserted")}</span>
                  {dictation.cleaned && dictation.rawDraftText !== undefined ? (
                    <button
                      type="button"
                      className="cursor-pointer font-medium text-[var(--ink-primary)] hover:underline"
                      onClick={() => {
                        restoreRawTranscript(draftKey);
                        textareaRef.current?.focus();
                      }}
                    >
                      {t("Use raw transcript")}
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="cursor-pointer font-medium text-[var(--ink-primary)] hover:underline"
                    onClick={() => {
                      useCockpitStore.getState().undoLastDictation(draftKey);
                      textareaRef.current?.focus();
                    }}
                  >
                    {t("Undo")}
                  </button>
                </span>
              ) : null}
              {pendingFreshContext !== undefined ? (
                <span className="inline-flex items-center gap-1 rounded-[var(--radius-card)] bg-[var(--surface-chip)] px-2 py-0.5 font-mono text-2xs text-[var(--ink-primary)]">
                  <span>{t("/clear · fresh context")}</span>
                  <button
                    type="button"
                    onClick={() => setFreshContext(draftKey, null)}
                    aria-label={t("Cancel fresh context")}
                    className="cursor-pointer text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </span>
              ) : null}

              {matchedRosters.map((roster) => (
                <span
                  key={roster.id}
                  data-matched-roster={roster.id}
                  className="inline-flex items-center gap-1 rounded-[var(--radius-card)] bg-[var(--surface-chip)] px-2 py-0.5 font-mono text-2xs text-[var(--ink-primary)]"
                >
                  <button
                    type="button"
                    aria-expanded={inspectedRosterId === roster.id}
                    onClick={() =>
                      setInspectedRosterId((current) => (current === roster.id ? null : roster.id))
                    }
                    className="cursor-pointer"
                  >
                    {t("Matched: {name} · {count} seats", {
                      name: roster.name,
                      count: rosterSeatCount(roster),
                    })}
                  </button>
                  <button
                    type="button"
                    onClick={() => muteRoster(roster.id)}
                    aria-label={t("Mute {name} for this message", { name: roster.name })}
                    className="cursor-pointer text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </span>
              ))}

              {storedDraft.attachments.map((attachment) => {
                const removeButton = (
                  <button
                    type="button"
                    onClick={() =>
                      useCockpitStore.getState().updateThreadDraft(draftKey, (current) => ({
                        ...current,
                        attachments: current.attachments.filter(
                          (entry) => entry.id !== attachment.id,
                        ),
                        updatedAtMs: Date.now(),
                      }))
                    }
                    aria-label={t("Remove attachment {name}", { name: attachment.name })}
                    className="cursor-pointer text-[var(--ink-muted)] hover:text-[var(--status-failed)]"
                  >
                    <X className="h-3 w-3" />
                  </button>
                );
                if (!isSendableChatAttachment(attachment)) {
                  return (
                    <span
                      key={attachment.id}
                      data-attachment-status="unsupported"
                      className="inline-flex items-center gap-1.5 rounded-[var(--radius-card)] border border-[var(--status-needs-you)]/40 bg-[var(--status-needs-you-surface)] px-2 py-1 text-2xs text-[var(--ink-secondary)]"
                    >
                      <span className="max-w-[140px] truncate font-mono">{attachment.name}</span>
                      <span className="font-medium text-[var(--status-needs-you)]">
                        {t("Unsupported")}
                      </span>
                      {removeButton}
                    </span>
                  );
                }
                const previewUrl = getLocalAttachmentPreviewUrl(attachment);
                const sizeLabel = formatFileSize(attachment.sizeBytes);
                return (
                  <span
                    key={attachment.id}
                    data-attachment-status="ready"
                    className="inline-flex items-center gap-1.5 rounded-[var(--radius-card)] border border-[var(--hairline-subtle)] bg-[var(--surface-canvas)] py-0.5 pr-2 pl-1 text-2xs text-[var(--ink-secondary)]"
                  >
                    {previewUrl ? (
                      <img
                        src={previewUrl}
                        alt=""
                        data-attachment-thumb="image"
                        className="h-6 w-6 shrink-0 rounded-[var(--radius-chip)] object-cover"
                      />
                    ) : (
                      <span
                        data-attachment-thumb="fallback"
                        aria-hidden="true"
                        className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-[var(--radius-chip)] bg-[var(--surface-chip)] text-[var(--ink-muted)]"
                      >
                        <AttachMediaGlyph className="h-3.5 w-3.5" />
                      </span>
                    )}
                    <span className="max-w-[140px] truncate font-mono">{attachment.name}</span>
                    {sizeLabel ? (
                      <span className="tabular-nums shrink-0 font-mono text-[var(--ink-muted)]">
                        {sizeLabel}
                      </span>
                    ) : null}
                    {removeButton}
                  </span>
                );
              })}

              {pendingUploads.map((entry) =>
                entry.status === "uploading" ? (
                  <span
                    key={entry.id}
                    data-attachment-status="uploading"
                    className="inline-flex items-center gap-1.5 rounded-[var(--radius-card)] border border-[var(--hairline-subtle)] bg-[var(--surface-canvas)] px-2 py-1 text-2xs text-[var(--ink-muted)]"
                  >
                    <span className="max-w-[140px] truncate font-mono">{entry.name}</span>
                    <span>{t("Uploading...")}</span>
                    <button
                      type="button"
                      onClick={() => handleRemovePendingUpload(entry.id)}
                      aria-label={t("Cancel upload {name}", { name: entry.name })}
                      className="cursor-pointer text-[var(--ink-muted)] hover:text-[var(--status-failed)]"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </span>
                ) : (
                  <span
                    key={entry.id}
                    data-attachment-status="failed"
                    aria-label={
                      entry.error
                        ? `${entry.name}: ${entry.error}`
                        : t("{name}: Upload failed", { name: entry.name })
                    }
                    className="inline-flex items-center gap-1.5 rounded-[var(--radius-card)] border border-[var(--status-failed)]/40 bg-[var(--status-failed-surface)] px-2 py-1 text-2xs text-[var(--status-failed)]"
                  >
                    <span className="max-w-[140px] truncate font-mono">{entry.name}</span>
                    <span>{t("Failed")}</span>
                    <button
                      type="button"
                      onClick={() => handleRetryUpload(entry.id)}
                      aria-label={t("Retry upload {name}", { name: entry.name })}
                      className="inline-flex cursor-pointer items-center gap-0.5 rounded-[var(--radius-control)] bg-[var(--surface-active)] px-1.5 py-0.5 text-2xs font-medium text-[var(--ink-primary)] hover:bg-[var(--surface-elevated)]"
                    >
                      <RotateCw className="h-2.5 w-2.5" aria-hidden="true" />
                      {t("Retry")}
                    </button>
                    <button
                      type="button"
                      onClick={() => handleRemovePendingUpload(entry.id)}
                      aria-label={t("Remove failed upload {name}", { name: entry.name })}
                      className="inline-flex cursor-pointer items-center gap-0.5 rounded-[var(--radius-control)] px-1 py-0.5 text-2xs text-[var(--ink-muted)] hover:text-[var(--status-failed)]"
                    >
                      {t("Remove")}
                    </button>
                  </span>
                ),
              )}

              {hasUnsupportedAttachments ? (
                <span role="status" className="basis-full text-2xs text-[var(--ink-muted)]">
                  {unsupportedAttachmentCount === 1
                    ? t("Remove the unsupported attachment to send.")
                    : t("Remove unsupported attachments to send.")}
                </span>
              ) : null}
            </div>
          ) : null}

          <div className="hud-composer-input-wrap">
            {syntaxHighlightActive ? (
              <div
                ref={highlightMirrorRef}
                aria-hidden="true"
                data-composer-highlight="true"
                className="hud-composer-highlight"
              >
                {highlightSegments.map((segment) =>
                  segment.kind === "plain" ? (
                    <span key={`p:${segment.offset}`}>{segment.text}</span>
                  ) : (
                    <span
                      key={`${segment.kind}:${segment.offset}`}
                      data-highlight-token={segment.kind}
                      className={
                        segment.kind === "slash"
                          ? "hud-composer-tok-slash"
                          : "hud-composer-tok-roster"
                      }
                    >
                      {segment.text}
                    </span>
                  ),
                )}
                {storedDraft.text.endsWith("\n") ? "\u200b" : null}
              </div>
            ) : null}
            <textarea
              ref={textareaRef}
              data-draft-key={voiceEnabled ? draftKey : undefined}
              value={storedDraft.text}
              data-syntax-active={syntaxHighlightActive ? "true" : undefined}
              onChange={(event) => {
                const nextValue = event.target.value;
                setDismissedSlash(false);
                setSentMessageId(draftKey, null);
                setSlashIndex(0);
                updateDraft(
                  nextValue === "" ? { text: "", suppressedRosterIds: [] } : { text: nextValue },
                );
                if (
                  nextValue.trim().length > 0 ||
                  storedDraft.attachments.length > 0 ||
                  pendingUploads.length > 0
                ) {
                  ensureDraftRunAnchor(draftKey, currentRunIdentity);
                } else {
                  clearDraftRunAnchor(draftKey);
                }
              }}
              onScroll={(event) =>
                syncHighlightMirror(event.currentTarget, highlightMirrorRef.current)
              }
              onCompositionStart={() => setIsComposing(true)}
              onCompositionEnd={() => setIsComposing(false)}
              onKeyDown={handleKeyDown}
              onPaste={handlePaste}
              style={textareaStyle}
              placeholder={
                placeholder ??
                (hasActiveRun
                  ? activeAction === "restart"
                    ? t("Queue follow-up (↵) · {action} ({shortcut})", {
                        action: actionLabel,
                        shortcut: steerShortcutHint,
                      })
                    : t("Write a follow-up…")
                  : t("Ask anything · / commands · paste or drop files"))
              }
              aria-label={t("Prompt composer")}
              aria-describedby={recipient ? recipientId : undefined}
              aria-autocomplete="list"
              aria-controls={showSlashMenu || showRosterMenu ? menuId : undefined}
              aria-activedescendant={
                showSlashMenu || showRosterMenu ? `${menuId}-${clampedSlashIndex}` : undefined
              }
              className="hud-composer-input block min-h-[48px] min-w-0 w-full resize-none overflow-x-hidden overflow-y-auto break-words bg-transparent px-4 pt-3.5 pb-2 text-sm leading-relaxed text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:outline-none"
            />
          </div>

          <div ref={barRef} className="hud-composer-bar">
            {voiceEnabled ? (
              <PanelErrorBoundary inline panelName={t("Voice recording")}>
                <Suspense fallback={null}>
                  <VoiceControls
                    draftKey={draftKey}
                    projectId={effectiveProjectId}
                    triggerHost={voiceTriggerHost}
                    getTextarea={() => textareaRef.current}
                  />
                </Suspense>
              </PanelErrorBoundary>
            ) : null}
            {hasTelemetry ? (
              <div className="hud-composer-telemetry" data-composer-telemetry="true">
                {shellThread?.worktreePath ? (
                  <span className="hud-chip" data-chip="wt" title={shellThread.worktreePath}>
                    <span className="hud-chip-key" aria-hidden="true">
                      WT
                    </span>
                    <span className="hud-chip-val">{shellThread.branch ?? t("isolated")}</span>
                  </span>
                ) : null}

                {matchedRosters.length > 0 ? (
                  <span
                    className="hud-chip"
                    data-chip="roster"
                    title={t("{count} roster seats dispatch with this message", {
                      count: matchedSeatTotal,
                    })}
                  >
                    <span className="hud-chip-key" aria-hidden="true">
                      {t("ROSTER")}
                    </span>
                    <span className="hud-chip-val">×{matchedSeatTotal}</span>
                  </span>
                ) : null}

                {ultrathinkEnabled ? (
                  <button
                    type="button"
                    aria-pressed={true}
                    onClick={handleToggleUltrathink}
                    className="hud-ultrathink-chip"
                  >
                    <Sparkles className="h-3 w-3 shrink-0" aria-hidden="true" />
                    <span>Ultrathink</span>
                  </button>
                ) : null}

                {hasUploadingAttachments ? (
                  <span
                    role="status"
                    aria-live="polite"
                    className="shrink-0 font-mono text-2xs text-[var(--ink-muted)]"
                  >
                    {uploadingItems.length === 1
                      ? t("Uploading file...")
                      : t("Uploading {count} files...", { count: uploadingItems.length })}
                  </span>
                ) : null}

                {contextAlert.band !== null ? (
                  <span className="hud-instruments ml-auto" data-composer-instruments="true">
                    <span
                      role="status"
                      data-context-alert={contextAlert.band}
                      data-tone={contextAlert.band}
                      title={t("Context is close to the auto-compact threshold")}
                      className="hud-context-alert"
                    >
                      <HudLedMeter
                        percent={contextAlert.percent}
                        thresholdPercent={contextAlert.thresholdPercent}
                        segments={10}
                        tone={contextAlert.band === "critical" ? "critical" : "warn"}
                        width={34}
                        height={6}
                        ariaLabel={t("Context window used")}
                      />
                      <span>
                        {t("{percent}% · compact soon", { percent: contextAlert.percent })}
                      </span>
                    </span>
                  </span>
                ) : null}
              </div>
            ) : null}

            <div
              className="hud-cmd-deck"
              data-cmd-deck="true"
              data-security={deckSecurity}
              data-interaction-mode={interactionMode}
              data-has-split-cta={hasSplitCta ? "true" : undefined}
            >
              <div
                ref={voiceEnabled ? setVoiceTriggerHost : null}
                className="hud-deck-seg hud-deck-attach"
                data-deck-seg="attach"
              >
                <input
                  ref={fileInputRef}
                  type="file"
                  multiple
                  className="hidden"
                  onChange={(event) => {
                    const files = event.target.files ? Array.from(event.target.files) : [];
                    event.target.value = "";
                    uploadFiles(files);
                  }}
                />
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  aria-label={t("Attach files")}
                  title={attachTitle}
                  data-attach-state={attachState}
                  data-attach-count={attachedCount > 0 ? String(attachedCount) : undefined}
                  className="hud-attach"
                >
                  <AttachMediaGlyph className="hud-attach-glyph" />
                  {attachBadgeText !== null ? (
                    <span className="hud-attach-badge" aria-hidden="true">
                      {attachBadgeText}
                    </span>
                  ) : null}
                </button>
              </div>

              {showPermissions ? (
                <div className="hud-deck-seg hud-deck-perm" data-deck-seg="perm">
                  <PermissionsPill
                    runtimeMode={runtimeMode}
                    defaultRuntimeMode={defaultRuntimeMode}
                    align="left"
                    compact={shouldRenderCompactPermissionsIcon}
                    onChangeRuntimeMode={onChangeRuntimeMode}
                  />
                </div>
              ) : null}

              <div
                className="hud-deck-seg hud-deck-model hud-chip"
                data-deck-seg="model"
                data-chip="mdl"
                data-interaction-mode={interactionMode}
              >
                <ModelPicker
                  providers={providers}
                  modelSelection={modelSelection}
                  interactionMode={interactionMode}
                  cwd={cwd}
                  align="right"
                  placement="top"
                  openTriggerNonce={modelPickerOpenNonce}
                  ultrathinkEnabled={ultrathinkEnabled}
                  onToggleUltrathink={supportsUltrathink ? handleToggleUltrathink : undefined}
                  onChangeModelSelection={handleModelPickerSelectionChange}
                  onChangeInteractionMode={onChangeInteractionMode}
                />
                {interactionMode === "plan" ? (
                  <button
                    type="button"
                    data-plan-indicator="true"
                    aria-pressed={true}
                    aria-label={t("Plan mode · click to switch to Default")}
                    title={t("Plan mode · click to switch to Default")}
                    disabled={onChangeInteractionMode === undefined}
                    onClick={() =>
                      onChangeInteractionMode?.(interactionMode === "plan" ? "default" : "plan")
                    }
                    className="hud-plan-beacon"
                  >
                    <span className="hud-plan-beacon-dot" aria-hidden="true" />
                    <span>{t("Plan")}</span>
                  </button>
                ) : null}
              </div>

              <div className="hud-deck-seg hud-deck-action" data-deck-seg="action">
                {hasActiveRun ? (
                  showCircularStopCta ? (
                    <button
                      type="button"
                      disabled={stopStatus !== null}
                      onClick={onStopActiveRun}
                      aria-label={stopStatus ? t("Stopping active run") : t("Stop active run")}
                      data-hud-cta="stop"
                      className="hud-stop"
                    >
                      <Square className="h-3 w-3 fill-current" aria-hidden="true" />
                      <span className="hud-stop-label">{t("Stop")}</span>
                    </button>
                  ) : (
                    <>
                      {activeAction !== "queue" ? (
                        <button
                          type="button"
                          disabled={submitDisabled}
                          onClick={() => void triggerSubmit(activeAction)}
                          aria-label={t("{action} active run ({shortcut})", {
                            action: actionLabel,
                            shortcut: steerShortcutAria,
                          })}
                          title={
                            activeAction === "restart"
                              ? t(
                                  "Interrupt current run and restart with this message ({shortcut})",
                                  {
                                    shortcut: steerShortcutAria,
                                  },
                                )
                              : `${actionLabel} (${steerShortcutAria})`
                          }
                          data-hud-cta="steer"
                          data-action-kind={activeAction}
                          className="hud-cta-ghost"
                        >
                          {activeAction === "restart" ? (
                            <>
                              <RotateCw className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                              <span className="hud-restart-full">{actionLabel}</span>
                              <span className="hud-restart-compact">{t("Restart")}</span>
                            </>
                          ) : (
                            <>
                              <CornerDownRight
                                className="h-3.5 w-3.5 shrink-0"
                                aria-hidden="true"
                              />
                              <span>{actionLabel}</span>
                            </>
                          )}
                        </button>
                      ) : null}
                      <button
                        type="button"
                        disabled={submitDisabled}
                        onClick={() => void triggerSubmit("queue")}
                        aria-label={
                          activeAction === "queue"
                            ? t("Queue message (Enter or {shortcut})", {
                                shortcut: steerShortcutAria,
                              })
                            : t("Queue message (Enter)")
                        }
                        data-hud-cta="queue"
                        className="hud-cta"
                      >
                        <ListPlus className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                        <span>{t("Queue")}</span>
                      </button>
                    </>
                  )
                ) : resume && !hasDraftContent && !storedDraft.text && !pendingFreshContext ? (
                  <button
                    type="button"
                    disabled={!canSubmit || submitting || resuming}
                    onClick={resume}
                    title={approvalsT("Continue the stopped run without adding a message")}
                    data-hud-cta="resume"
                    className="hud-cta"
                  >
                    {approvalsT("Resume")}
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={submitDisabled}
                    onClick={() => void triggerSubmit("send")}
                    aria-label={t("Send message (Enter)")}
                    data-hud-cta="transmit"
                    className="hud-cta"
                  >
                    <ArrowUp className="hud-cta-icon h-4 w-4 shrink-0" aria-hidden="true" />
                    <span className="hud-cta-label">{t("Transmit")}</span>
                  </button>
                )}
              </div>
            </div>

            {runChangeReview !== null && reviewCopy !== null && reviewMessage !== null ? (
              <div
                ref={reviewRef}
                role="status"
                aria-live="polite"
                aria-atomic="true"
                data-composer-feedback="run-change"
                data-feedback-phase="warn"
                data-run-change-kind={runChangeReview.kind}
                className="hud-composer-feedback"
              >
                <span className="hud-feedback-dot" aria-hidden="true" />
                <span className="hud-feedback-stage">{t(reviewCopy.badge)}</span>
                <span className="hud-feedback-text" title={reviewMessage}>
                  {reviewMessage}
                </span>
                <button
                  type="button"
                  data-run-change-confirm="true"
                  aria-label={t("Confirm updated action and keep editing")}
                  onClick={handleConfirmRunChange}
                  className="hud-feedback-confirm"
                >
                  {t("Continue")}
                </button>
              </div>
            ) : submitting && pendingSubmitIntent !== null ? (
              <div
                role="status"
                aria-live="polite"
                data-composer-feedback="submitting"
                data-feedback-phase="pending"
                className="hud-composer-feedback"
              >
                <span className="hud-feedback-dot" aria-hidden="true" />
                <span className="hud-feedback-stage">{t("Sending")}</span>
                <span className="hud-feedback-text">
                  {t(submittingFeedbackMessage(pendingSubmitIntent))}
                </span>
              </div>
            ) : forceNotice || (displayReceipt && !hasContent) ? (
              <div
                role="status"
                aria-live="polite"
                data-composer-feedback="receipt"
                data-feedback-phase={
                  forceNotice ? "warn" : (receiptPresentation?.phase ?? "requested")
                }
                className="hud-composer-feedback"
              >
                <span className="hud-feedback-dot" aria-hidden="true" />
                <span className="hud-feedback-stage">
                  {forceNotice ? t("Notice") : t(receiptPresentation?.stageLabel ?? "Notice")}
                </span>
                <span
                  className="hud-feedback-text"
                  title={forceNotice ?? displayReceipt ?? undefined}
                >
                  {forceNotice ?? displayReceipt}
                </span>
                <button
                  type="button"
                  aria-label={t("Dismiss delivery details")}
                  onClick={() =>
                    forceNotice && stopReceipt
                      ? setDismissedStop(stopReceipt.runId)
                      : setSentMessageId(draftKey, null)
                  }
                  className="hud-feedback-dismiss"
                >
                  <X className="size-3" aria-hidden="true" />
                </button>
              </div>
            ) : hasActiveRun ? (
              <div
                data-composer-feedback="action"
                data-active-action={activeAction}
                data-feedback-phase={stopPresentation?.phase ?? "guide"}
                data-action-tone={
                  stopStatus !== null
                    ? "warn"
                    : activeAction === "restart"
                      ? "restart"
                      : activeAction === "steer"
                        ? "steer"
                        : "queue"
                }
                className="hud-composer-feedback"
              >
                <span className="hud-feedback-dot" aria-hidden="true" />
                {activeAction === "restart" && stopStatus === null ? (
                  <span className="hud-feedback-stage">{t("Restart")}</span>
                ) : null}
                <span className="hud-feedback-text" title={activeGuideText}>
                  {activeGuideText}
                </span>
              </div>
            ) : (
              <div
                data-composer-feedback="idle"
                data-feedback-phase="guide"
                data-action-tone="idle"
                className="hud-composer-feedback"
              >
                <span className="hud-feedback-text" title={idleGuideText}>
                  {idleGuideText}
                </span>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
});
