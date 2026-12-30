import { useStoppedRun } from "../state/useStoppedRun.ts";
import { registerVoicePaneTarget, queueSubmitAfterVoice } from "../state/voiceBridge.ts";
import { rootSession } from "../state/chatWorkspace.ts";
import type {
  WireModelSelection,
  WireOrchestrationV2PendingBackgroundTask,
  WireOrchestrationV2Run,
  WireOrchestrationV2ThreadProjection,
  WireOrchestrationV2ThreadShell,
  WireProviderInteractionMode,
  WireProviderStatus,
  WireRuntimeMode,
  WireTeamRoster,
} from "@hobotnica/contracts/cockpitWireTypes";
import { matchRosters, resolveRosters } from "@hobotnica/shared/rosterMatch";
import {
  ArrowUp,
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
  type CSSProperties,
  type KeyboardEvent,
  type RefObject,
} from "react";
import { useShallow } from "zustand/react/shallow";

import { PanelErrorBoundary, retryableLazy } from "./PanelErrorBoundary.tsx";
import { localizedActivityTitle } from "./activityTitle.ts";
import { useT, type Translator } from "../i18n/index.ts";
import { usePopoverDismiss } from "./useTopLayerPopover.ts";
import {
  beginDraftSubmission,
  endDraftSubmission,
  hasBlockingDraftUploads,
} from "../state/boardFeedbackRouting.ts";
import {
  hasBlockingModal,
  newClientId,
  IS_MAC,
  isImeKeyEvent,
  parseBuiltinSlashCommand,
  resolveComposerSendIntent,
  type ComposerSendIntent,
  type ComposerSubmitPayload,
} from "../state/cockpitHelpers.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import {
  ACTION_LABEL,
  activeMessageAction,
  selectQueueHeadAction,
  stopStatus as selectStopStatus,
} from "../state/composerDispatch.ts";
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
  type CockpitSlashCommandDefinition,
} from "../state/providerOptions.ts";
import { triggerHudImpulse } from "../state/hudImpulse.ts";
import { isListedOrchestratorThread } from "../state/shellReducer.ts";
import { summarizeFleet } from "../state/subagentFormat.ts";
import { rosterSeatCount } from "../state/teamRosters.ts";
import { selectActiveRun, selectContextWindowUsage } from "../state/threadSync.ts";
import { useFleetChildShells } from "../state/useFleetChildShells.ts";
import "../styles/cyber-hud.css";
import "../styles/hud-workspace.css";
import "../styles/hud-composer.css";
import {
  elementBoxHeight,
  syncComposerLayoutHeight,
  syncHighlightMirror,
  tokenizeComposerHighlight,
  useComposerPopup,
} from "./composer/composerLayout.ts";
import { PermissionsPill, resolveRuntimeSecurity } from "./composer/PermissionsPill.tsx";
import {
  isSendableChatAttachment,
  uploadPreviewFile,
  useComposerAttachments,
} from "./composer/useComposerAttachments.ts";
import { ElapsedTimer } from "./ElapsedTimer.tsx";
import { GitHobotnicaDraftStrip } from "./GitHobotnicaDraftUI.tsx";
import { ModelPicker } from "./ModelPicker.tsx";
import { HudLedMeter } from "./synaptic/SynapticMeters.tsx";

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

const EMPTY_DRAFT: ComposerDraft = { text: "", attachments: [] };
const EMPTY_ROSTERS: ReadonlyArray<WireTeamRoster> = [];
const EMPTY_IDS: ReadonlyArray<string> = [];

function sameModelSelection(
  a: WireModelSelection | null | undefined,
  b: WireModelSelection | null | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (a.instanceId !== b.instanceId || a.model !== b.model) return false;
  const aOpts = a.options ?? [];
  const bOpts = b.options ?? [];
  if (aOpts.length !== bOpts.length) return false;
  return aOpts.every(
    (entry, index) => entry.id === bOpts[index]?.id && entry.value === bOpts[index]?.value,
  );
}

const MESSAGELESS_SLASH_COMMANDS: ReadonlySet<string> = new Set(["stop", "fork", "settle"]);

type ComposerErrorState =
  | { readonly kind: "slash_message"; readonly command: string }
  | { readonly kind: "skipped_entries" }
  | { readonly kind: "raw"; readonly message: string };

const KNOWN_STOP_STATUSES: ReadonlySet<string> = new Set([
  "Stopping...",
  "Stop unconfirmed. Provider has not responded.",
  "Stopping... Waiting for provider.",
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

const LocalAttachmentPreview = memo(function LocalAttachmentPreview({
  file,
}: {
  readonly file: File;
}) {
  return (
    <img
      ref={(image) => {
        if (!image) return;
        try {
          const url = URL.createObjectURL(file);
          image.src = url;
          return () => URL.revokeObjectURL(url);
        } catch {
          // Constrained runtimes can reject an object URL even when the API exists.
          image.hidden = true;
        }
      }}
      alt=""
      data-attachment-thumb="image"
      className="h-6 w-6 shrink-0 rounded-[var(--radius-chip)] object-cover"
    />
  );
});

function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function rootBackgroundTasks(shell: WireOrchestrationV2ThreadShell | undefined) {
  return shell && isListedOrchestratorThread(shell) ? shell.pendingBackgroundTasks : undefined;
}

const BACKGROUND_TASK_LIMIT = 5;
/** A second Ctrl+Enter this soon after a submission is a double tap, not a request for the next message. */
const QUEUE_SHORTCUT_COOLDOWN_MS = 500;

function taskPriority(task: WireOrchestrationV2PendingBackgroundTask) {
  return task.needsUserAction ? 0 : task.awaited ? 1 : 2;
}

const BackgroundTaskDetails = memo(function BackgroundTaskDetails({
  threadId,
}: {
  readonly threadId: string;
}) {
  const t = useT("composer");
  const tasks = useCockpitStore(
    useShallow((state) => rootBackgroundTasks(state.shell.threadsById[threadId])),
  );
  if (!tasks?.length) return null;
  const visible = tasks
    .toSorted((a, b) => taskPriority(a) - taskPriority(b))
    .slice(0, BACKGROUND_TASK_LIMIT);
  return (
    <details className="border-b border-[var(--hairline-subtle)] px-3.5 py-1 text-2xs text-[var(--ink-secondary)]">
      <summary className="cursor-pointer hover:text-[var(--ink-primary)]">
        {t("Background tasks · {count}", { count: tasks.length })}
        {tasks.some((task) => task.needsUserAction) ? (
          <>
            {" "}
            <span className="ml-1 font-medium text-[var(--status-needs-you)]">
              {t("Needs your input")}
            </span>
          </>
        ) : null}
      </summary>
      <ul className="max-h-32 overflow-y-auto py-1">
        {visible.map((task) => {
          const label = task.description?.trim() || task.command?.trim() || task.taskId;
          return (
            <li
              key={JSON.stringify([task.sourceThreadId, task.kind, task.taskId])}
              className="flex items-center gap-2 py-0.5"
            >
              <span
                className={
                  task.needsUserAction
                    ? "shrink-0 text-[var(--status-needs-you)]"
                    : "shrink-0 text-[var(--ink-muted)]"
                }
              >
                {task.needsUserAction
                  ? t("Needs your input")
                  : task.awaited
                    ? t("Awaited")
                    : t("In progress")}
              </span>
              <span className="truncate" title={label}>
                {label}
              </span>
            </li>
          );
        })}
      </ul>
      {tasks.length > visible.length ? (
        <span>{t("{count} more", { count: tasks.length - visible.length })}</span>
      ) : null}
    </details>
  );
});

const WaitingActivity = memo(function WaitingActivity({ threadId }: { readonly threadId: string }) {
  const t = useT("composer");
  const fleetAgents = useCockpitStore((state) => selectThreadFleet(state, threadId));
  const childThreads = useFleetChildShells(fleetAgents);
  const shellThread = useCockpitStore(
    useShallow((state) => {
      const shell = state.shell.threadsById[threadId];
      const backgroundTasks = rootBackgroundTasks(shell);
      return {
        hasBackgroundTasks: Boolean(backgroundTasks?.length),
        needsUserAction: backgroundTasks?.some((task) => task.needsUserAction) === true,
        blockedOnThreadWait: shell?.blockedOnThreadWait,
        activeSubagentCount: shell?.activeSubagentCount,
      };
    }),
  );
  const fleetSummary = summarizeFleet(fleetAgents, childThreads);
  const activeAgents = fleetSummary.running + fleetSummary.queued + fleetSummary.needsYou;
  if (shellThread.needsUserAction) return t("Waiting for input...");
  if (activeAgents === 0 && shellThread.hasBackgroundTasks)
    return t("Waiting on background tasks...");
  if (activeAgents === 0 && shellThread.blockedOnThreadWait !== true) {
    return t("Waiting for input...");
  }
  const waitingCount = Math.max(activeAgents, shellThread.activeSubagentCount ?? 0);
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
});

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

const runActivityByProjection = new WeakMap<
  WireOrchestrationV2ThreadProjection,
  ResolvedRunActivityLabel & { readonly timelineT: Translator }
>();

const RunActivity = memo(function RunActivity({ threadId }: { readonly threadId: string }) {
  const t = useT("composer");
  const timelineT = useT("timeline");
  const { label, translatable } = useCockpitStore(
    useShallow((state) => {
      const projection = rootSession(state, threadId).projection;
      if (!projection || projection.thread.id !== threadId) {
        return { label: "Working...", translatable: true };
      }
      let activity = runActivityByProjection.get(projection);
      if (activity?.timelineT !== timelineT) {
        const resolved = resolveActiveRunActivity(
          projection,
          selectActiveRun(projection),
          timelineT,
        );
        activity = { timelineT, ...resolved };
        runActivityByProjection.set(projection, activity);
      }
      return activity;
    }),
  );
  return translatable ? t(label) : label;
});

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
  const shellThread = useCockpitStore(
    useShallow((state) => {
      const shell = threadId !== null ? state.shell.threadsById[threadId] : undefined;
      const thread = rootSession(state, threadId).projection?.thread;
      return {
        projectId: thread && thread.id === threadId ? thread.projectId : (shell?.projectId ?? null),
        worktreePath: shell?.worktreePath,
        branch: shell?.branch,
      };
    }),
  );
  const dictation = useCockpitStore((state) =>
    state.lastDictationUndo?.draftKey === draftKey ? state.lastDictationUndo : null,
  );
  const canUndoDictation = dictation !== null;
  const restoreRawTranscript = useCockpitStore((state) => state.useRawDictationTranscript);
  const submitAfterVoice = useRef<((key: string, intent: ComposerSendIntent) => void) | null>(null);
  const storedDraft = useCockpitStore((state) => state.draftsByThreadId[draftKey] ?? EMPTY_DRAFT);

  const pendingFreshContext = useCockpitStore((state) =>
    state.freshContextByThreadId.get(draftKey),
  );
  const setFreshContext = useCockpitStore((state) => state.setFreshContext);
  const [submitting, setSubmitting] = useState(false);
  const [composerError, setComposerError] = useState<ComposerErrorState | null>(null);
  const [slashIndex, setSlashIndex] = useState(0);
  const [dismissedSlash, setDismissedSlash] = useState(false);
  const [isComposing, setIsComposing] = useState(false);
  const [inspectedRosterId, setInspectedRosterId] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const highlightMirrorRef = useRef<HTMLDivElement | null>(null);
  const slashMenuRef = useRef<HTMLDivElement | null>(null);
  const rosterPopoverRef = useRef<HTMLDivElement | null>(null);
  const shellRef = useRef<HTMLDivElement | null>(null);
  const innerRef = useRef<HTMLDivElement | null>(null);
  const cardRef = useRef<HTMLDivElement | null>(null);
  const overdriveRailRef = useRef<HTMLSpanElement | null>(null);
  const barRef = useRef<HTMLDivElement | null>(null);
  const lastSubmitAtRef = useRef(Number.NEGATIVE_INFINITY);
  const latestModelSelectionRef = useRef(modelSelection);
  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- tracks latest modelSelection across async sends so post-send ultrathink cleanup never reverts a concurrent switch
  useLayoutEffect(() => {
    latestModelSelectionRef.current = modelSelection;
  }, [modelSelection]);
  const composerId = useId();
  const menuId = `${composerId}-menu`;
  const recipientId = `${composerId}-recipient`;

  const {
    handleDragEnter,
    handleDragLeave,
    handleDragOver,
    handleDrop,
    handlePaste,
    handleRemovePendingUpload,
    handleRetryUpload,
    hasBlockingAttachments,
    hasFailedAttachments,
    hasUnsupportedAttachments,
    hasUploadingAttachments,
    isDragOver,
    pendingUploads,
    unsupportedAttachmentCount,
    uploadFiles,
    uploadingItems,
  } = useComposerAttachments({
    draftKey,
    threadId,
    attachments: storedDraft.attachments,
    setComposerError,
  });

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

  const { activeRunId, waiting, startedAt, stopStatus, activeAction } = useCockpitStore(
    useShallow((state) => {
      const projection = rootSession(state, threadId).projection;
      const run =
        hasActiveRun && projection?.thread.id === threadId ? selectActiveRun(projection) : null;
      const stopStatus = selectStopStatus(state, projection, run);
      return {
        activeRunId: run?.id ?? null,
        waiting: run?.status === "waiting",
        startedAt: run?.startedAt ?? run?.requestedAt ?? null,
        stopStatus,
        activeAction:
          serverDraining || stopStatus
            ? ("queue" as const)
            : activeMessageAction(projection, run, {
                text: storedDraft.text,
                attachments: storedDraft.attachments,
                modelSelection,
                freshContext: pendingFreshContext !== undefined,
              }),
      };
    }),
  );
  const displayStopStatus =
    stopStatus !== null ? (KNOWN_STOP_STATUSES.has(stopStatus) ? t(stopStatus) : stopStatus) : null;
  const activeRunStartedAtMs = useMemo(() => {
    if (startedAt === null) return null;
    const parsed = Date.parse(startedAt);
    return Number.isFinite(parsed) ? parsed : null;
  }, [startedAt]);

  const hasContent = storedDraft.text.trim().length > 0 || storedDraft.attachments.length > 0;
  const hasDraftContent = voiceBusy || hasContent || pendingUploads.length > 0;
  const { resume, resuming } = useStoppedRun(threadId, modelSelection);
  const approvalsT = useT("approvals");

  const activeThreadProjectId = shellThread.projectId;
  const effectiveProjectId = projectId ?? activeThreadProjectId;
  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- Register the mounted textarea with the global voice shortcut listener.
  useLayoutEffect(() => {
    if (voiceEnabled)
      return registerVoicePaneTarget(draftKey, {
        projectId: effectiveProjectId,
        threadId,
        getTextarea: () => textareaRef.current,
      });
  }, [voiceEnabled, draftKey, effectiveProjectId, threadId, textareaRef]);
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

  const refreshProviders = useCockpitStore((state) => state.refreshProviders);
  const workspaceInstanceId = activeProvider?.enabled ? activeProvider.instanceId : null;
  const hasWorkspaceSnapshot =
    activeProvider?.workspaceSnapshots?.some((entry) => entry.cwd === cwd) === true;
  const connected = useCockpitStore((state) => state.connectionState === "connected");
  const slashMatch = /^\/([^\s]*)$/u.exec(storedDraft.text);
  const slashQuery = slashMatch ? (slashMatch[1] ?? "") : null;
  const slashTyped = slashQuery !== null;
  const workspaceScanRef = useRef<{ readonly key: string; failed: boolean } | null>(null);
  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- loads the project's slash commands and skills, which the server only scans per workspace on request
  useEffect(() => {
    if (workspaceInstanceId === null || !cwd || hasWorkspaceSnapshot) return;
    const key = JSON.stringify([workspaceInstanceId, cwd]);
    const last = workspaceScanRef.current;
    // A failed scan runs again on a reconnect or slash menu toggle, never in a loop of its own.
    if (last?.key === key && !(last.failed && connected)) return;
    const scan = { key, failed: false };
    workspaceScanRef.current = scan;
    void refreshProviders({
      instanceId: workspaceInstanceId,
      cwd,
      workspaceSnapshotsOnDemand: true,
    }).catch(() => {
      scan.failed = true;
    });
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- toggling the slash menu gives a failed scan another try
  }, [connected, cwd, hasWorkspaceSnapshot, refreshProviders, slashTyped, workspaceInstanceId]);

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

  usePopoverDismiss({
    open: rosterPopoverOpen,
    isInside: (target) =>
      !(target instanceof Element) ||
      Boolean(rosterPopoverRef.current?.contains(target)) ||
      Boolean(target.closest("[data-matched-roster]")),
    onOutsideDismiss: () => setInspectedRosterId(null),
    onEscape: () => {
      if (shellRef.current?.closest("[inert]")) return false;
      setInspectedRosterId(null);
      return true;
    },
  });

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
  const menuOpen = showSlashMenu || showRosterMenu;
  // A manual popover has no light dismiss.
  usePopoverDismiss({
    open: menuOpen,
    isInside: (target) =>
      !(target instanceof Node) ||
      Boolean(slashMenuRef.current?.contains(target)) ||
      Boolean(textareaRef.current?.contains(target)),
    onOutsideDismiss: () => setDismissedSlash(true),
    onEscape: () => {
      if (shellRef.current?.closest("[inert]")) return false;
      setDismissedSlash(true);
      return true;
    },
  });

  const menuLength = showSlashMenu ? slashCommands.length : rosterOptions.length;
  const clampedSlashIndex = Math.min(slashIndex, Math.max(0, menuLength - 1));

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- scrolls keyboard-selected slash command option into view inside the bounded menu
  useEffect(() => {
    if (!showSlashMenu && !showRosterMenu) return;
    slashMenuRef.current
      ?.querySelector<HTMLElement>(`[data-slash-index="${clampedSlashIndex}"]`)
      ?.scrollIntoView?.({ block: "nearest" });
  }, [clampedSlashIndex, showRosterMenu, showSlashMenu]);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- caps textarea and fallback inline height against available pane height so the command deck stays reachable
  useLayoutEffect(() => {
    syncComposerLayoutHeight(
      shellRef.current,
      innerRef.current,
      cardRef.current,
      textareaRef.current,
    );
    syncHighlightMirror(textareaRef.current, highlightMirrorRef.current);
  }, [
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- everything that adds or removes a row beside the textarea changes its height budget
    canUndoDictation,
    composerError,
    draftKey,
    hasActiveRun,
    isComposing,
    isDragOver,
    matchedRosters,
    pendingFreshContext,
    pendingUploads,
    recipient,
    serverDraining,
    storedDraft.attachments,
    storedDraft.text,
    textareaRef,
  ]);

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
          syncComposerLayoutHeight(shellRef.current, innerRef.current, cardRef.current, el);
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

  const completeSlashCommandSelection = (cmd: CockpitSlashCommandDefinition) => {
    if (cmd.source === "builtin" && MESSAGELESS_SLASH_COMMANDS.has(cmd.name)) {
      setDismissedSlash(true);
      updateDraft({ text: `/${cmd.name}` });
      textareaRef.current?.focus();
      return;
    }
    setDismissedSlash(false);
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

  /** `at` is on the `event.timeStamp` clock. */
  const triggerSubmit = async (intent: ComposerSendIntent, at: number) => {
    if (
      resuming ||
      submitting ||
      !canSubmit ||
      hasBlockingAttachments ||
      hasBlockingDraftUploads(draftKey)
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
    if (builtin !== null) {
      if (builtin.remainder.length > 0 && MESSAGELESS_SLASH_COMMANDS.has(builtin.command)) {
        setComposerError({ kind: "slash_message", command: builtin.command });
        return;
      }
      setComposerError(null);
      // Any text after the command stays in the draft, to send under the new setting.
      if (executeBuiltinSlash(builtin.command, builtin.remainder)) {
        lastSubmitAtRef.current = at;
        return;
      }
    }

    const liveState = useCockpitStore.getState();
    const liveProjection = threadId !== null ? rootSession(liveState, threadId).projection : null;
    if (liveProjection !== null && liveProjection.thread.id === threadId) {
      const liveHasActiveRun = selectActiveRun(liveProjection) !== null;
      if ((intent === "steer" || intent === "restart") && !liveHasActiveRun) return;
      if (intent === "send" && liveHasActiveRun) return;
    }

    if (!beginDraftSubmission(draftKey)) return;
    lastSubmitAtRef.current = at;
    setSubmitting(true);
    setComposerError(null);
    triggerHudImpulse(overdriveRailRef.current, "cyan", "rail");
    triggerHudImpulse(cardRef.current, "cyan", "lock");
    try {
      const submittedModelSelection = modelSelection;
      const submittedDraftModelSelection = storedDraft.modelSelection;
      const effectiveSelection =
        modelSelection && ultrathinkEnabled
          ? {
              ...modelSelection,
              options: applyUltrathinkOption(modelSelection.options, true, optionDescriptors),
            }
          : modelSelection;

      await onSubmitMessage({
        text: trimmed,
        attachments: submittedAttachments,
        intent,
        modelSelection: effectiveSelection,
        freshContext: pendingFreshContext !== undefined,
        ...(suppressedRosterIds.length > 0 ? { suppressedRosterIds } : {}),
      });

      const liveDraftBeforeClear = useCockpitStore.getState().draftsByThreadId[draftKey];
      const selectionUnchanged =
        sameModelSelection(latestModelSelectionRef.current, submittedModelSelection) &&
        sameModelSelection(liveDraftBeforeClear?.modelSelection, submittedDraftModelSelection);
      const cleanedOptions = effectiveSelection?.options
        ? clearNonStickyOptionsAfterSend(effectiveSelection.options, optionDescriptors)
        : undefined;
      const cleanedNextSelection: WireModelSelection | null =
        selectionUnchanged &&
        ultrathinkEnabled &&
        effectiveSelection &&
        cleanedOptions !== undefined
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
          ...(selectionUnchanged ? { nextModelSelection: cleanedNextSelection } : {}),
        });
        if (!selectionUnchanged && liveDraftBeforeClear?.modelSelection !== undefined) {
          const restoredSelection = liveDraftBeforeClear.modelSelection;
          const afterClear = useCockpitStore.getState().draftsByThreadId[draftKey];
          if (afterClear === undefined) {
            useCockpitStore.getState().updateThreadDraft(draftKey, (current) => ({
              ...current,
              modelSelection: restoredSelection,
              ...(liveDraftBeforeClear.ultrathink ? { ultrathink: true } : {}),
              updatedAtMs: Date.now(),
            }));
          } else if (
            liveDraftBeforeClear.ultrathink &&
            !afterClear.ultrathink &&
            sameModelSelection(afterClear.modelSelection, restoredSelection)
          ) {
            useCockpitStore.getState().updateThreadDraft(draftKey, (current) => ({
              ...current,
              ultrathink: true,
              updatedAtMs: Date.now(),
            }));
          }
        }
      }
    } catch (error) {
      setComposerError({
        kind: "raw",
        message: error instanceof Error ? error.message : String(error),
      });
    } finally {
      endDraftSubmission(draftKey);
      setSubmitting(false);
    }
  };

  const sendQueueHead = async (textarea: HTMLTextAreaElement, at: number) => {
    const state = useCockpitStore.getState();
    if (
      threadId === null ||
      threadId !== draftKey ||
      state.activeThreadId !== threadId ||
      !canSubmit ||
      submitting ||
      resuming ||
      isDragOver ||
      inspectedRoster ||
      textarea.value.trim() ||
      hasBlockingModal(state) ||
      state.navOverlayOpen ||
      textarea.ownerDocument.querySelector(
        '[aria-modal="true"], [data-model-picker-popover], [data-model-trigger][aria-expanded="true"]',
      ) ||
      shellRef.current?.querySelector('[role="menu"], [role="dialog"]') ||
      shellRef.current?.parentElement?.querySelector("[data-queue-shortcut-blocked]")
    )
      return;
    const projection = rootSession(state, threadId).projection;
    if (
      !projection ||
      projection.thread.id !== threadId ||
      (activeRunId !== null) !== hasActiveRun ||
      (selectActiveRun(projection)?.id ?? null) !== activeRunId
    )
      return;
    const command = selectQueueHeadAction(state, projection);
    if (!command || !beginDraftSubmission(draftKey)) return;
    lastSubmitAtRef.current = at;
    setSubmitting(true);
    setComposerError(null);
    try {
      await state.dispatchCommand({ ...command, commandId: newClientId("cmd") });
    } catch (error) {
      setComposerError({
        kind: "raw",
        message: error instanceof Error ? error.message : String(error),
      });
    } finally {
      endDraftSubmission(draftKey);
      setSubmitting(false);
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.defaultPrevented || isComposing || isImeKeyEvent(event)) return;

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
      const isUnmodifiedTab =
        event.key === "Tab" && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey;
      const isMenuEnter = event.key === "Enter" && !event.shiftKey;
      if (isMenuEnter || isUnmodifiedTab) {
        const pickedCommand = showSlashMenu ? slashCommands[clampedSlashIndex] : undefined;
        const pickedRoster = showSlashMenu ? undefined : rosterOptions[clampedSlashIndex];
        if (pickedCommand || pickedRoster) {
          event.preventDefault();
          if (event.repeat) return;
          if (pickedCommand) {
            if (isUnmodifiedTab) completeSlashCommandSelection(pickedCommand);
            else applySlashCommandSelection(pickedCommand);
            return;
          }
          if (pickedRoster) {
            applyRosterSelection(pickedRoster);
            return;
          }
        }
      }
    }

    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      // An Enter still held from another control, such as Quote in reply, must not send.
      if (event.repeat) return;
      if (hasBlockingAttachments || hasBlockingDraftUploads(draftKey)) return;
      if (
        !hasDraftContent &&
        !event.altKey &&
        (event.ctrlKey ? !event.metaKey : IS_MAC && event.metaKey)
      ) {
        if (event.timeStamp - lastSubmitAtRef.current >= QUEUE_SHORTCUT_COOLDOWN_MS)
          void sendQueueHead(event.currentTarget, event.timeStamp);
        return;
      }
      const intent = resolveComposerSendIntent({
        activeAction: hasActiveRun ? activeAction : null,
        ctrlOrMeta: event.ctrlKey || event.metaKey,
      });
      void triggerSubmit(intent, event.timeStamp);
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
        void triggerSubmit(intent, performance.now());
    };
    return () => {
      submitAfterVoice.current = null;
    };
  });

  const submitDisabled =
    (!hasContent && !voiceBusy) || resuming || submitting || !canSubmit || hasBlockingAttachments;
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
  const wtShownInDatum = Boolean(shellThread.worktreePath && recipient);
  const hasTelemetry =
    hasUploadingAttachments ||
    contextAlert.band !== null ||
    (Boolean(shellThread.worktreePath) && !wtShownInDatum) ||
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
        : composerError.kind === "slash_message"
          ? t("/{command} does not take a message. Remove the text after it to run it.", {
              command: composerError.command,
            })
          : KNOWN_COMPOSER_ERRORS.has(composerError.message)
            ? t(composerError.message)
            : composerError.message;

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
          data-streaming={activeRunId !== null ? "true" : undefined}
          data-drag-over={isDragOver ? "true" : undefined}
          data-ultrathink={ultrathinkEnabled ? "true" : undefined}
          data-interaction-mode={interactionMode === "plan" ? "plan" : undefined}
          style={cardStyle}
          onDragEnter={handleDragEnter}
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          onDrop={handleDrop}
          className="hud-composer hud-rim-dual @container/composer rounded-[var(--radius-shell)] shadow-[var(--shadow-composer)]"
        >
          <span ref={overdriveRailRef} aria-hidden="true" className="hud-composer-overdrive-rail" />
          {recipient || (hasActiveRun && threadId !== null) ? (
            <div className="night-datum-bar" data-composer-datum="true">
              {recipient ? (
                <div className="night-recipient" id={recipientId}>
                  <span className="truncate" title={recipient}>
                    {recipient}
                  </span>
                </div>
              ) : null}
              {wtShownInDatum ? (
                <span
                  className="hud-chip-key shrink-0"
                  data-chip="wt"
                  title={shellThread.worktreePath ?? undefined}
                >
                  WT
                </span>
              ) : null}
              {hasActiveRun && threadId !== null ? (
                <div className="night-datum-run">
                  <CircleDashed
                    className="h-3 w-3 shrink-0 text-[var(--status-working)]"
                    aria-hidden="true"
                  />
                  <span className="truncate" role={stopStatus ? "status" : undefined}>
                    {displayStopStatus ??
                      (waiting ? (
                        <WaitingActivity threadId={threadId} />
                      ) : (
                        <RunActivity threadId={threadId} />
                      ))}
                  </span>
                  {activeRunStartedAtMs !== null ? (
                    <ElapsedTimer
                      startedAtMs={activeRunStartedAtMs}
                      completedAtMs={null}
                      format="compact"
                      className="shrink-0 font-mono text-2xs text-[var(--ink-muted)]"
                    />
                  ) : null}
                  {onStopActiveRun && !showCircularStopCta ? (
                    <button
                      type="button"
                      disabled={stopStatus !== null}
                      onClick={onStopActiveRun}
                      aria-label={stopStatus ? t("Stopping active run") : t("Stop active run")}
                      className="shrink-0 cursor-pointer rounded-[var(--radius-chip)] px-1.5 py-0.5 text-2xs font-medium text-[var(--ink-muted)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--status-failed)]"
                    >
                      {stopStatus ? t("Stopping...") : t("Stop")}
                    </button>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : null}
          {waiting && !stopStatus && threadId !== null ? (
            <BackgroundTaskDetails key={threadId} threadId={threadId} />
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
                const previewFile = uploadPreviewFile(draftKey, attachment.id);
                const sizeLabel = formatFileSize(attachment.sizeBytes);
                return (
                  <span
                    key={attachment.id}
                    data-attachment-status="ready"
                    className="inline-flex items-center gap-1.5 rounded-[var(--radius-card)] border border-[var(--hairline-subtle)] bg-[var(--surface-canvas)] py-0.5 pr-2 pl-1 text-2xs text-[var(--ink-secondary)]"
                  >
                    {previewFile ? (
                      <LocalAttachmentPreview file={previewFile} />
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
                setSlashIndex(0);
                updateDraft(
                  nextValue === "" ? { text: "", suppressedRosterIds: [] } : { text: nextValue },
                );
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
                    threadId={threadId}
                    triggerHost={voiceTriggerHost}
                    getTextarea={() => textareaRef.current}
                  />
                </Suspense>
              </PanelErrorBoundary>
            ) : null}
            {hasTelemetry ? (
              <div className="hud-composer-telemetry" data-composer-telemetry="true">
                {shellThread.worktreePath && !wtShownInDatum ? (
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
                          onClick={(event) => void triggerSubmit(activeAction, event.timeStamp)}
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
                        onClick={(event) => void triggerSubmit("queue", event.timeStamp)}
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
                    onClick={(event) => void triggerSubmit("send", event.timeStamp)}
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
          </div>
        </div>
      </div>
    </div>
  );
});
