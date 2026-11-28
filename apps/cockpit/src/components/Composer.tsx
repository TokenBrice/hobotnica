import type {
  WireChatAttachment,
  WireModelSelection,
  WireOrchestrationV2Run,
  WireOrchestrationV2SubagentSummary,
  WireOrchestrationV2ThreadProjection,
  WireOrchestrationV2ThreadShell,
  WireProviderInteractionMode,
  WireProviderStatus,
  WireRuntimeMode,
} from "@hobotnica/contracts/cockpitWireTypes";
import {
  ArrowUp,
  Check,
  CircleDashed,
  CornerDownRight,
  ImagePlus,
  ListPlus,
  RotateCw,
  Shield,
  Sparkles,
  Square,
  X,
} from "lucide-react";
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type CSSProperties,
  type DragEvent,
  type KeyboardEvent,
  type RefObject,
} from "react";

import {
  parseBuiltinSlashCommand,
  resolveComposerSendIntent,
  type ComposerSendIntent,
} from "../state/cockpitHelpers.ts";
import { useCockpitStore, type PendingDraftUpload } from "../state/cockpitStore.ts";
import { selectFleetAgentsForThread } from "../state/fleetReducer.ts";
import type { ComposerDraft } from "../state/localPersistence.ts";
import {
  applyUltrathinkOption,
  clearNonStickyOptionsAfterSend,
  filterSlashCommands,
  getOptionValue,
  isUltrathinkActive,
  resolveEffectiveDefaultRuntimeMode,
  resolveModelOptionDescriptors,
  resolveProviderVisualMeta,
  RUNTIME_MODE_OPTIONS,
  selectPrimaryWarningQuotaWindow,
  setOptionValue,
  type CockpitSlashCommandDefinition,
} from "../state/providerOptions.ts";
import { summarizeFleet, type FleetSummaryCounts } from "../state/subagentFormat.ts";
import { selectActiveRun } from "../state/threadSync.ts";
import { ElapsedTimer } from "./ElapsedTimer.tsx";
import { ModelPicker } from "./ModelPicker.tsx";

const SUPPORTS_FIELD_SIZING_CONTENT =
  typeof globalThis.CSS !== "undefined" &&
  typeof globalThis.CSS.supports === "function" &&
  globalThis.CSS.supports("field-sizing", "content");

function measureFallbackTextareaHeight(el: HTMLTextAreaElement): void {
  el.style.height = "auto";
  const nextHeight = Math.min(220, Math.max(48, el.scrollHeight));
  el.style.height = `${nextHeight}px`;
}

export interface ComposerSubmitPayload {
  readonly text: string;
  readonly attachments: ReadonlyArray<WireChatAttachment>;
  readonly intent: ComposerSendIntent;
  readonly modelSelection: WireModelSelection | null;
  readonly freshContext: boolean;
}

export interface ComposerProps {
  readonly draftKey: string;
  readonly threadId: string | null;
  readonly providers?: ReadonlyArray<WireProviderStatus> | undefined;
  readonly modelSelection: WireModelSelection | null;
  readonly runtimeMode?: WireRuntimeMode | undefined;
  readonly interactionMode: WireProviderInteractionMode;
  readonly cwd?: string | null | undefined;
  readonly hasActiveRun: boolean;
  readonly canSubmit?: boolean | undefined;
  readonly placeholder?: string | undefined;
  readonly textareaRef: RefObject<HTMLTextAreaElement | null>;
  readonly modelPickerOpenNonce?: number | undefined;
  readonly showPermissionsPill?: boolean | undefined;
  readonly compactBottomSpacing?: boolean | undefined;
  readonly onChangeModelSelection?: ((selection: WireModelSelection) => void) | undefined;
  readonly onChangeRuntimeMode?: ((mode: WireRuntimeMode) => void) | undefined;
  readonly onChangeInteractionMode?: ((mode: WireProviderInteractionMode) => void) | undefined;
  readonly onSubmitMessage: (payload: ComposerSubmitPayload) => Promise<void>;
  readonly onStopActiveRun?: (() => void) | undefined;
  readonly onForkThread?: (() => void) | undefined;
  readonly onSettleThread?: (() => void) | undefined;
}

interface PermissionsPillProps {
  readonly runtimeMode: WireRuntimeMode;
  readonly align?: "left" | "right" | undefined;
  readonly compact?: boolean | undefined;
  readonly onChangeRuntimeMode?: ((mode: WireRuntimeMode) => void) | undefined;
}

const EMPTY_DRAFT: ComposerDraft = { text: "", attachments: [] };
const EMPTY_PENDING_UPLOADS: ReadonlyArray<PendingDraftUpload> = [];
const EMPTY_SUBAGENT_SUMMARIES: ReadonlyArray<WireOrchestrationV2SubagentSummary> = [];
const MAX_LOCAL_PREVIEW_CACHE = 64;

const IS_MAC =
  typeof globalThis.navigator !== "undefined" &&
  /mac|iphone|ipad|ipod/i.test(
    (globalThis.navigator as { readonly userAgentData?: { readonly platform?: string } })
      .userAgentData?.platform ??
      globalThis.navigator.platform ??
      globalThis.navigator.userAgent ??
      "",
  );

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

function hasStoreBlockingAttachments(draftKey: string): boolean {
  return (
    useCockpitStore
      .getState()
      .pendingUploadsByDraftKey[draftKey]?.some(
        (entry) => entry.status === "uploading" || entry.status === "failed",
      ) ?? false
  );
}

function resolveActiveRunActivity(
  projection: WireOrchestrationV2ThreadProjection | null,
  activeRun: WireOrchestrationV2Run | null,
  fleetSummary: FleetSummaryCounts,
  shellThread: WireOrchestrationV2ThreadShell | null,
): string {
  if (activeRun?.status === "preparing") return "Preparing workspace...";
  if (activeRun?.status === "waiting") {
    const activeAgents = fleetSummary.running + fleetSummary.needsYou;
    if (activeAgents > 0 || shellThread?.blockedOnThreadWait === true) {
      const waitingCount = Math.max(activeAgents, shellThread?.activeSubagentCount ?? 0);
      if (waitingCount > 0) {
        const agentWord = waitingCount === 1 ? "agent" : "agents";
        return `Waiting on ${waitingCount} ${agentWord} · ${fleetSummary.done} done`;
      }
      return fleetSummary.done > 0
        ? `Waiting on agents · ${fleetSummary.done} done`
        : "Waiting on agents...";
    }
    return "Waiting for input...";
  }
  if (projection !== null) {
    const rows = projection.visibleTurnItems;
    for (let i = rows.length - 1; i >= 0; i -= 1) {
      const item = rows[i]!.item;
      if (activeRun !== null && item.runId !== activeRun.id) continue;
      if (item.status === "running" || item.status === "pending" || item.status === "waiting") {
        if (item.type === "reasoning") return "Thinking...";
        if (item.type === "assistant_message") return "Responding...";
        if (item.title && item.title.trim().length > 0) return item.title.trim();
        switch (item.type) {
          case "command_execution":
            return "Running command...";
          case "file_change":
            return "Editing files...";
          case "file_search":
            return "Searching files...";
          case "web_search":
            return "Searching web...";
          case "subagent":
            return "Running subagent...";
          case "dynamic_tool":
            return "Running tool...";
          default:
            break;
        }
      }
    }
  }
  if (activeRun?.status === "starting") return "Starting...";
  return "Working...";
}

function PermissionsPill({
  runtimeMode,
  align = "left",
  compact = false,
  onChangeRuntimeMode,
}: PermissionsPillProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);

  const activeOption = RUNTIME_MODE_OPTIONS.find((option) => option.id === runtimeMode) ?? null;
  const label = activeOption?.label ?? runtimeMode;
  const isElevated = runtimeMode === "full-access";

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- closes permissions popover on outside click or Escape
  useEffect(() => {
    if (!menuOpen) return;
    const handleMouseDown = (event: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setMenuOpen(false);
      }
    };
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") {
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
        data-permissions-compact={compact ? "true" : undefined}
        // oxlint-disable-next-line t3code/no-native-title-tooltip -- cockpit has no Tooltip primitive; title surfaces active permission mode on compact shield indicator
        title={compact ? `Permissions: ${label}` : undefined}
        className={`inline-flex items-center justify-center gap-1 rounded-[var(--radius-control)] text-xs ${
          compact ? "size-7" : "h-7 px-2"
        } ${
          isElevated
            ? "bg-[var(--status-needs-you-surface)] text-[var(--status-needs-you)]"
            : "text-[var(--ink-muted)]"
        }`}
      >
        <Shield className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        {compact ? null : <span>{label}</span>}
      </span>
    );
  }

  return (
    <div ref={containerRef} className="relative inline-flex items-center">
      <button
        ref={triggerRef}
        type="button"
        data-runtime-mode={runtimeMode}
        data-permissions-compact={compact ? "true" : undefined}
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        aria-label={`Permissions: ${label}`}
        // oxlint-disable-next-line t3code/no-native-title-tooltip -- cockpit has no Tooltip primitive; title exposes current permission posture on hover
        title={`Permissions: ${label}`}
        onClick={() => setMenuOpen((prev) => !prev)}
        className={`inline-flex shrink-0 cursor-pointer items-center justify-center gap-1 rounded-[var(--radius-control)] border border-transparent text-xs font-medium transition-colors ${
          compact ? "size-7" : "h-7 px-2"
        } ${
          menuOpen
            ? "bg-[var(--surface-active)] text-[var(--ink-primary)]"
            : isElevated
              ? "bg-[var(--status-needs-you-surface)] text-[var(--status-needs-you)] hover:bg-[var(--status-needs-you)]/20"
              : "text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
        }`}
      >
        <Shield
          className={compact ? "h-3.5 w-3.5 shrink-0" : "h-3 w-3 shrink-0"}
          aria-hidden="true"
        />
        {compact ? null : <span>{label}</span>}
      </button>

      {menuOpen ? (
        <div
          role="menu"
          aria-label="Permissions mode"
          className={`absolute bottom-full z-[var(--z-popover)] mb-1.5 w-[264px] max-w-[calc(100vw-32px)] rounded-[var(--radius-shell)] border border-[var(--hairline-strong)] bg-[var(--surface-popover)] p-1 shadow-[var(--shadow-popover)] ${
            align === "right" ? "right-0" : "left-0"
          }`}
        >
          {RUNTIME_MODE_OPTIONS.map((option) => {
            const selected = option.id === runtimeMode;
            return (
              <button
                key={option.id}
                type="button"
                role="menuitemradio"
                aria-checked={selected}
                onClick={() => {
                  onChangeRuntimeMode(option.id);
                  setMenuOpen(false);
                  triggerRef.current?.focus();
                }}
                className={`flex w-full cursor-pointer items-start justify-between gap-2 rounded-[var(--radius-card)] px-2.5 py-1.5 text-left transition-colors ${
                  selected
                    ? "bg-[var(--surface-hover)] text-[var(--ink-primary)]"
                    : "text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
                }`}
              >
                <span className="min-w-0">
                  <span className="block text-xs font-medium text-[var(--ink-primary)]">
                    {option.label}
                  </span>
                  <span className="block text-2xs leading-snug text-[var(--ink-muted)]">
                    {option.description}
                  </span>
                </span>
                {selected ? (
                  <Check
                    className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--ink-primary)]"
                    aria-hidden="true"
                  />
                ) : null}
              </button>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}

export function Composer({
  draftKey,
  threadId,
  providers: providersProp,
  modelSelection,
  runtimeMode,
  interactionMode,
  cwd,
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
  onStopActiveRun,
  onForkThread,
  onSettleThread,
}: ComposerProps) {
  const storeProviders = useCockpitStore((state) => state.providers);
  const settings = useCockpitStore((state) => state.settings);
  const threadsById = useCockpitStore((state) => state.shell.threadsById);
  const activeThreadProjection = useCockpitStore((state) =>
    threadId !== null ? state.activeThread.projection : null,
  );
  const shellThread = useCockpitStore((state) =>
    threadId !== null ? (state.shell.threadsById[threadId] ?? null) : null,
  );
  const subagentTelemetryByKey = useCockpitStore((state) => state.subagentTelemetryByKey);
  const threadSubagentsEntries = useCockpitStore((state) =>
    threadId !== null
      ? (state.threadSubagentsByThreadId[threadId]?.entries ?? EMPTY_SUBAGENT_SUMMARIES)
      : EMPTY_SUBAGENT_SUMMARIES,
  );
  const storedDraft = useCockpitStore((state) => state.draftsByThreadId[draftKey] ?? EMPTY_DRAFT);
  const pendingUploads = useCockpitStore(
    (state) => state.pendingUploadsByDraftKey[draftKey] ?? EMPTY_PENDING_UPLOADS,
  );
  const startDraftImageUploads = useCockpitStore((state) => state.startDraftImageUploads);
  const retryDraftImageUpload = useCockpitStore((state) => state.retryDraftImageUpload);
  const removeDraftImageUpload = useCockpitStore((state) => state.removeDraftImageUpload);
  const setFleetRailOpen = useCockpitStore((state) => state.setFleetRailOpen);
  const inspectSubagent = useCockpitStore((state) => state.inspectSubagent);

  const providers = providersProp ?? storeProviders;
  const hasDockedModelPicker = Boolean(
    providersProp !== undefined && onChangeModelSelection !== undefined,
  );

  const [freshContext, setFreshContext] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [composerError, setComposerError] = useState<string | null>(null);
  const [slashIndex, setSlashIndex] = useState(0);
  const [dismissedSlash, setDismissedSlash] = useState(false);
  const [isDragOver, setIsDragOver] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const slashMenuRef = useRef<HTMLDivElement | null>(null);
  const dragDepthRef = useRef(0);

  const uploadingItems = useMemo(
    () => pendingUploads.filter((entry) => entry.status === "uploading"),
    [pendingUploads],
  );
  const hasUploadingAttachments = uploadingItems.length > 0;
  const hasFailedAttachments = pendingUploads.some((entry) => entry.status === "failed");
  const hasBlockingAttachments = hasUploadingAttachments || hasFailedAttachments;

  const activeProvider = useMemo(
    () =>
      providers.find((entry) => entry.instanceId === modelSelection?.instanceId) ??
      providers.find((entry) => entry.enabled) ??
      null,
    [modelSelection?.instanceId, providers],
  );
  const providerMeta = resolveProviderVisualMeta(
    activeProvider?.driver || modelSelection?.instanceId,
  );
  const optionDescriptors = useMemo(
    () => resolveModelOptionDescriptors(activeProvider, modelSelection?.model, cwd ?? undefined),
    [activeProvider, cwd, modelSelection?.model],
  );

  const warningQuotaWindow = useMemo(
    () => selectPrimaryWarningQuotaWindow(activeProvider),
    [activeProvider],
  );

  const threadProjection =
    threadId !== null && activeThreadProjection?.thread.id === threadId
      ? activeThreadProjection
      : null;
  const fleetAgents = useMemo(() => {
    if (threadId === null) return [];
    return selectFleetAgentsForThread({
      threadId,
      telemetryByKey: subagentTelemetryByKey,
      summaries: threadSubagentsEntries,
      projection: threadProjection,
    });
  }, [subagentTelemetryByKey, threadId, threadProjection, threadSubagentsEntries]);
  const fleetSummary = useMemo(
    () => summarizeFleet(fleetAgents, threadsById),
    [fleetAgents, threadsById],
  );
  const liveSubagentCount = fleetSummary.running + fleetSummary.needsYou;

  const activeRun = useMemo(() => selectActiveRun(threadProjection), [threadProjection]);
  const activeActivityLabel = useMemo(
    () =>
      hasActiveRun
        ? resolveActiveRunActivity(threadProjection, activeRun, fleetSummary, shellThread)
        : "",
    [activeRun, fleetSummary, hasActiveRun, shellThread, threadProjection],
  );
  const activeRunStartedAtMs = useMemo(() => {
    const raw = activeRun?.startedAt ?? activeRun?.requestedAt ?? null;
    if (raw === null) return null;
    const parsed = Date.parse(raw);
    return Number.isFinite(parsed) ? parsed : null;
  }, [activeRun?.requestedAt, activeRun?.startedAt]);

  const activeThreadProjectId =
    threadProjection?.thread.projectId ?? shellThread?.projectId ?? null;
  const defaultRuntimeMode = useMemo(
    () =>
      resolveEffectiveDefaultRuntimeMode({
        projectDefaultRuntimeMode:
          activeThreadProjectId !== null
            ? settings?.projectSettingsOverrides?.[activeThreadProjectId]?.defaultRuntimeMode
            : undefined,
        settingsDefaultRuntimeMode: settings?.defaultRuntimeMode,
      }),
    [activeThreadProjectId, settings?.defaultRuntimeMode, settings?.projectSettingsOverrides],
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
  const showSlashMenu = slashQuery !== null && !dismissedSlash && slashCommands.length > 0;
  const clampedSlashIndex = Math.min(slashIndex, Math.max(0, slashCommands.length - 1));

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls keyboard-selected slash command option into view inside the bounded menu
  useEffect(() => {
    if (!showSlashMenu) return;
    slashMenuRef.current
      ?.querySelector<HTMLElement>(`[data-slash-index="${clampedSlashIndex}"]`)
      ?.scrollIntoView?.({ block: "nearest" });
  }, [clampedSlashIndex, showSlashMenu]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- resets inline textarea height on empty draft and resizes smoothly when CSS field-sizing: content is unsupported
  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    if (storedDraft.text.length === 0) {
      el.style.height = "";
      return;
    }
    if (SUPPORTS_FIELD_SIZING_CONTENT) return;
    measureFallbackTextareaHeight(el);
  }, [storedDraft.text, textareaRef]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- re-measures fallback textarea height when container width changes due to resize, zoom, or panel toggle
  useEffect(() => {
    if (SUPPORTS_FIELD_SIZING_CONTENT || typeof globalThis.ResizeObserver !== "function") {
      return;
    }
    const el = textareaRef.current;
    if (!el) return;
    let lastWidth = el.clientWidth;
    const observer = new globalThis.ResizeObserver(() => {
      const nextWidth = el.clientWidth;
      if (nextWidth === lastWidth) return;
      lastWidth = nextWidth;
      if (el.value.length === 0) {
        el.style.height = "";
        return;
      }
      measureFallbackTextareaHeight(el);
    });
    observer.observe(el);
    return () => observer.disconnect();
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
    if (modelSelection && onChangeModelSelection) {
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
    onChangeModelSelection?.(next);
  };

  const executeBuiltinSlash = (command: string, remainder: string): boolean => {
    switch (command) {
      case "clear":
        setFreshContext(true);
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
        onStopActiveRun?.();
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

  const uploadFiles = (files: ReadonlyArray<File>) => {
    if (files.length === 0) return;
    for (const file of files) {
      cacheLocalFilePreview(file);
    }
    setComposerError(null);
    startDraftImageUploads(draftKey, threadId ?? draftKey, files);
  };

  const handleRetryUpload = (uploadId: string) => {
    setComposerError(null);
    retryDraftImageUpload(draftKey, threadId ?? draftKey, uploadId);
  };

  const handleRemovePendingUpload = (uploadId: string) => {
    removeDraftImageUpload(draftKey, uploadId);
  };

  const handleOpenFleet = () => {
    if (threadId === null) return;
    inspectSubagent(null);
    setFleetRailOpen(threadId, true);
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
    const allFiles = Array.from(event.dataTransfer?.files ?? []);
    if (allFiles.length === 0) return;
    event.preventDefault();
    const imageFiles = allFiles.filter((file) => file.type.startsWith("image/"));
    if (imageFiles.length === 0) {
      setComposerError("Only image files can be attached.");
      return;
    }
    setComposerError(null);
    uploadFiles(imageFiles);
  };

  const handlePaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const items = event.clipboardData?.items;
    if (!items) return;
    const files: File[] = [];
    for (const item of Array.from(items)) {
      if (item.kind === "file" && item.type.startsWith("image/")) {
        const file = item.getAsFile();
        if (file) files.push(file);
      }
    }
    if (files.length > 0) {
      event.preventDefault();
      uploadFiles(files);
    }
  };

  const triggerSubmit = async (intent: ComposerSendIntent) => {
    if (
      submitting ||
      !canSubmit ||
      hasBlockingAttachments ||
      hasStoreBlockingAttachments(draftKey)
    ) {
      return;
    }
    const submittedText = storedDraft.text;
    const submittedAttachments = storedDraft.attachments;
    const submittedAttachmentIds = submittedAttachments.map((entry) => entry.id);
    const trimmed = submittedText.trim();
    if (trimmed.length === 0 && submittedAttachments.length === 0) return;

    const builtin = parseBuiltinSlashCommand(trimmed);
    if (builtin !== null && builtin.remainder.length === 0 && submittedAttachments.length === 0) {
      if (executeBuiltinSlash(builtin.command, "")) return;
    }

    setSubmitting(true);
    setComposerError(null);
    try {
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
        freshContext,
      });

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
        onChangeModelSelection?.(cleanedNextSelection);
      }
      setFreshContext(false);
      useCockpitStore.getState().clearSubmittedDraft(draftKey, {
        text: submittedText,
        attachmentIds: submittedAttachmentIds,
        nextModelSelection: cleanedNextSelection,
      });
    } catch (error) {
      setComposerError(error instanceof Error ? error.message : String(error));
    } finally {
      setSubmitting(false);
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (showSlashMenu) {
      if (event.key === "ArrowDown") {
        event.preventDefault();
        setSlashIndex((prev) => (prev + 1) % slashCommands.length);
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        setSlashIndex((prev) => (prev - 1 + slashCommands.length) % slashCommands.length);
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        setDismissedSlash(true);
        return;
      }
      if (event.key === "Enter" || event.key === "Tab") {
        const picked = slashCommands[clampedSlashIndex];
        if (picked) {
          event.preventDefault();
          applySlashCommandSelection(picked);
          return;
        }
      }
    }

    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      if (hasBlockingAttachments || hasStoreBlockingAttachments(draftKey)) return;
      const intent = resolveComposerSendIntent({
        hasActiveRun,
        ctrlOrMeta: event.ctrlKey || event.metaKey,
      });
      void triggerSubmit(intent);
    }
  };

  const hasContent = storedDraft.text.trim().length > 0 || storedDraft.attachments.length > 0;
  const submitDisabled = !hasContent || submitting || !canSubmit || hasBlockingAttachments;
  const textareaStyle = { fieldSizing: "content" } as CSSProperties;
  const showAttachmentStrip =
    freshContext || storedDraft.attachments.length > 0 || pendingUploads.length > 0;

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
    hasActiveRun && !hasContent && !hasBlockingAttachments && onStopActiveRun !== undefined;

  const steerShortcutHint = IS_MAC ? "⌘↵" : "Ctrl+↵";
  const steerShortcutAria = IS_MAC ? "⌘↵" : "Ctrl+Enter";

  return (
    <div
      className={`shrink-0 bg-[var(--surface-canvas)] px-4 pt-1 ${
        compactBottomSpacing ? "pb-1" : "pb-3.5"
      }`}
    >
      <div className="relative mx-auto w-full max-w-[var(--stream-measure)]">
        {showSlashMenu ? (
          <div
            ref={slashMenuRef}
            role="listbox"
            aria-label="Slash commands"
            className="absolute right-0 bottom-full left-0 z-[var(--z-popover)] mb-2 max-h-56 overflow-x-hidden overflow-y-auto rounded-[var(--radius-shell)] border border-[var(--hairline-strong)] bg-[var(--surface-popover)] p-1 shadow-[var(--shadow-popover)]"
          >
            {slashCommands.map((cmd, idx) => (
              <button
                key={`${cmd.source}:${cmd.name}`}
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
                    {cmd.description}
                  </span>
                </span>
                <span className="shrink-0 rounded-[var(--radius-chip)] bg-[var(--surface-chip)] px-1.5 py-0.5 font-mono text-2xs text-[var(--ink-muted)] uppercase">
                  {cmd.source}
                </span>
              </button>
            ))}
          </div>
        ) : null}

        {hasActiveRun && threadId !== null ? (
          <div className="flex items-center justify-between gap-2 px-1 pb-1.5 text-xs text-[var(--ink-muted)]">
            <div className="flex min-w-0 items-center gap-1.5">
              <CircleDashed
                className="h-3.5 w-3.5 shrink-0 text-[var(--status-working)]"
                aria-hidden="true"
              />
              <span className="truncate">{activeActivityLabel}</span>
              {activeRunStartedAtMs !== null ? (
                <ElapsedTimer
                  startedAtMs={activeRunStartedAtMs}
                  completedAtMs={null}
                  format="compact"
                  className="shrink-0 font-mono text-2xs text-[var(--ink-muted)]"
                />
              ) : null}
              {liveSubagentCount > 0 ? (
                <button
                  type="button"
                  data-composer-fleet-chip="true"
                  onClick={handleOpenFleet}
                  className="shrink-0 cursor-pointer rounded-[var(--radius-chip)] px-1.5 py-0.5 font-mono text-2xs text-[var(--ink-secondary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
                >
                  · {liveSubagentCount} {liveSubagentCount === 1 ? "subagent" : "subagents"}
                </button>
              ) : null}
            </div>
            {onStopActiveRun && !showCircularStopCta ? (
              <button
                type="button"
                onClick={onStopActiveRun}
                aria-label="Stop active run"
                className="shrink-0 cursor-pointer rounded-[var(--radius-control)] px-1.5 py-0.5 text-2xs font-medium text-[var(--ink-muted)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--status-failed)]"
              >
                Stop
              </button>
            ) : null}
          </div>
        ) : null}

        {composerError ? (
          <div
            role="alert"
            className="mx-5 flex items-center justify-between gap-2 rounded-t-[var(--radius-shell)] border border-b-0 border-[var(--status-failed)]/35 bg-[var(--surface-panel)] px-3 py-1.5 text-xs text-[var(--status-failed)]"
          >
            <span className="min-w-0 truncate">{composerError}</span>
            <button
              type="button"
              onClick={() => setComposerError(null)}
              aria-label="Dismiss error"
              className="shrink-0 cursor-pointer rounded-[var(--radius-control)] p-0.5 text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
            >
              <X className="h-3 w-3" />
            </button>
          </div>
        ) : null}

        <div
          data-composer-card="true"
          data-drag-over={isDragOver ? "true" : undefined}
          onDragEnter={handleDragEnter}
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          onDrop={handleDrop}
          className={`@container/composer rounded-[var(--radius-shell)] border shadow-[var(--shadow-composer)] transition-colors ${
            isDragOver
              ? "border-[var(--accent-brand)] bg-[var(--status-working-surface)]/25"
              : ultrathinkEnabled
                ? "border-[var(--provider-claude)]/40 bg-[var(--surface-panel)] focus-within:border-[var(--provider-claude)]/65"
                : "border-[var(--hairline-composer)] bg-[var(--surface-panel)] focus-within:border-[var(--hairline-focus)]"
          }`}
        >
          {isDragOver ? (
            <div className="flex items-center gap-1.5 border-b border-[var(--accent-brand)]/30 px-3.5 py-1.5 text-xs font-medium text-[var(--ink-primary)]">
              <ImagePlus
                className="h-3.5 w-3.5 shrink-0 text-[var(--accent-brand)]"
                aria-hidden="true"
              />
              <span>Drop images to attach</span>
            </div>
          ) : null}

          {showAttachmentStrip ? (
            <div className="flex flex-wrap items-center gap-1.5 px-3.5 pt-2.5 pb-0.5">
              {freshContext ? (
                <span className="inline-flex items-center gap-1 rounded-[var(--radius-card)] bg-[var(--surface-chip)] px-2 py-0.5 font-mono text-2xs text-[var(--ink-primary)]">
                  <span>/clear · fresh context</span>
                  <button
                    type="button"
                    onClick={() => setFreshContext(false)}
                    aria-label="Cancel fresh context"
                    className="cursor-pointer text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </span>
              ) : null}

              {storedDraft.attachments.map((attachment) => {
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
                        <ImagePlus className="h-3.5 w-3.5" />
                      </span>
                    )}
                    <span className="max-w-[140px] truncate font-mono">{attachment.name}</span>
                    {sizeLabel ? (
                      <span className="tabular-nums shrink-0 font-mono text-[var(--ink-muted)]">
                        {sizeLabel}
                      </span>
                    ) : null}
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
                      aria-label={`Remove attachment ${attachment.name}`}
                      className="cursor-pointer text-[var(--ink-muted)] hover:text-[var(--status-failed)]"
                    >
                      <X className="h-3 w-3" />
                    </button>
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
                    <span>Uploading...</span>
                    <button
                      type="button"
                      onClick={() => handleRemovePendingUpload(entry.id)}
                      aria-label={`Cancel upload ${entry.name}`}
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
                      entry.error ? `${entry.name}: ${entry.error}` : `${entry.name}: Upload failed`
                    }
                    className="inline-flex items-center gap-1.5 rounded-[var(--radius-card)] border border-[var(--status-failed)]/40 bg-[var(--status-failed-surface)] px-2 py-1 text-2xs text-[var(--status-failed)]"
                  >
                    <span className="max-w-[140px] truncate font-mono">{entry.name}</span>
                    <span>Failed</span>
                    <button
                      type="button"
                      onClick={() => handleRetryUpload(entry.id)}
                      aria-label={`Retry upload ${entry.name}`}
                      className="inline-flex cursor-pointer items-center gap-0.5 rounded-[var(--radius-control)] bg-[var(--surface-active)] px-1.5 py-0.5 text-2xs font-medium text-[var(--ink-primary)] hover:bg-[var(--surface-elevated)]"
                    >
                      <RotateCw className="h-2.5 w-2.5" aria-hidden="true" />
                      Retry
                    </button>
                    <button
                      type="button"
                      onClick={() => handleRemovePendingUpload(entry.id)}
                      aria-label={`Remove failed upload ${entry.name}`}
                      className="inline-flex cursor-pointer items-center gap-0.5 rounded-[var(--radius-control)] px-1 py-0.5 text-2xs text-[var(--ink-muted)] hover:text-[var(--status-failed)]"
                    >
                      Remove
                    </button>
                  </span>
                ),
              )}
            </div>
          ) : null}

          <textarea
            ref={textareaRef}
            value={storedDraft.text}
            onChange={(event) => {
              setDismissedSlash(false);
              setSlashIndex(0);
              updateDraft({ text: event.target.value });
            }}
            onKeyDown={handleKeyDown}
            onPaste={handlePaste}
            style={textareaStyle}
            placeholder={
              placeholder ??
              (hasActiveRun
                ? `Queue follow-up (↵) · Steer (${steerShortcutHint})`
                : "Ask anything · / commands · paste or drop image")
            }
            aria-label="Prompt composer"
            className="block max-h-[220px] min-h-[48px] min-w-0 w-full resize-none overflow-x-hidden overflow-y-auto break-words bg-transparent px-4 pt-3.5 pb-2 text-sm leading-relaxed text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:outline-none"
          />

          <div className="flex flex-wrap items-center justify-between gap-1.5 px-2.5 pt-0.5 pb-2">
            <div className="flex min-w-0 items-center gap-1">
              <input
                ref={fileInputRef}
                type="file"
                accept="image/*"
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
                aria-label="Attach image"
                className="inline-flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-[var(--radius-card)] border border-transparent text-[var(--ink-muted)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
              >
                <ImagePlus className="h-4 w-4" aria-hidden="true" />
              </button>

              {!hasDockedModelPicker ? (
                <div className="flex flex-wrap items-center gap-1">
                  <button
                    type="button"
                    onClick={() =>
                      onChangeInteractionMode?.(interactionMode === "plan" ? "default" : "plan")
                    }
                    aria-pressed={interactionMode === "plan"}
                    className={`h-7 cursor-pointer rounded-[var(--radius-control)] px-2 text-xs font-medium transition-colors ${
                      interactionMode === "plan"
                        ? "bg-[var(--status-working-surface)] text-[var(--status-working)]"
                        : "text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
                    }`}
                  >
                    {interactionMode === "plan" ? "Plan" : "Default"}
                  </button>

                  {optionDescriptors.map((descriptor) => {
                    if (!modelSelection || !onChangeModelSelection) return null;
                    if (descriptor.type === "boolean") {
                      const rawVal = getOptionValue(modelSelection.options, descriptor.id);
                      const active =
                        typeof rawVal === "boolean" ? rawVal : Boolean(descriptor.currentValue);
                      return (
                        <button
                          key={descriptor.id}
                          type="button"
                          aria-pressed={active}
                          onClick={() =>
                            onChangeModelSelection({
                              ...modelSelection,
                              options: setOptionValue(
                                modelSelection.options,
                                descriptor.id,
                                !active,
                              ),
                            })
                          }
                          className={`h-7 cursor-pointer rounded-[var(--radius-control)] px-2 text-xs transition-colors ${
                            active
                              ? "bg-[var(--surface-active)] font-medium text-[var(--ink-primary)]"
                              : "text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
                          }`}
                        >
                          {descriptor.label}
                        </button>
                      );
                    }

                    const visibleChoices = descriptor.options.filter(
                      (opt) => opt.id !== "ultrathink",
                    );
                    if (visibleChoices.length === 0) return null;
                    const rawVal = getOptionValue(modelSelection.options, descriptor.id);
                    const currentId =
                      typeof rawVal === "string" && rawVal !== "ultrathink"
                        ? rawVal
                        : (descriptor.currentValue ?? visibleChoices[0]?.id ?? "");

                    return (
                      <select
                        key={descriptor.id}
                        aria-label={descriptor.label}
                        value={currentId}
                        onChange={(event) =>
                          onChangeModelSelection({
                            ...modelSelection,
                            options: setOptionValue(
                              modelSelection.options,
                              descriptor.id,
                              event.target.value,
                            ),
                          })
                        }
                        className="h-7 cursor-pointer rounded-[var(--radius-control)] border border-transparent bg-transparent px-1.5 text-xs text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)] focus:outline-none"
                      >
                        {visibleChoices.map((choice) => (
                          <option key={choice.id} value={choice.id}>
                            {descriptor.label}: {choice.label}
                          </option>
                        ))}
                      </select>
                    );
                  })}

                  {supportsUltrathink ? (
                    <button
                      type="button"
                      aria-pressed={ultrathinkEnabled}
                      onClick={handleToggleUltrathink}
                      className={`inline-flex h-7 cursor-pointer items-center gap-1 rounded-[var(--radius-control)] px-2 text-xs font-medium transition-colors ${
                        ultrathinkEnabled
                          ? "bg-[var(--provider-claude)]/15 text-[var(--provider-claude)]"
                          : "text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
                      }`}
                    >
                      <Sparkles className="h-3 w-3" aria-hidden="true" />
                      Ultrathink
                    </button>
                  ) : null}
                </div>
              ) : null}
            </div>

            <div className="ml-auto flex min-w-0 flex-wrap items-center justify-end gap-1.5">
              {hasUploadingAttachments ? (
                <span
                  role="status"
                  aria-live="polite"
                  className="shrink-0 text-2xs text-[var(--ink-muted)]"
                >
                  {uploadingItems.length === 1
                    ? "Uploading image..."
                    : `Uploading ${uploadingItems.length} images...`}
                </span>
              ) : null}

              {warningQuotaWindow !== null ? (
                <span
                  aria-label={`${warningQuotaWindow.label}: ${Math.round(warningQuotaWindow.remainingPercent)}% remaining`}
                  className="tabular-nums shrink-0 font-mono text-2xs text-[var(--status-needs-you)]/85"
                >
                  {warningQuotaWindow.shortLabel} {Math.round(warningQuotaWindow.remainingPercent)}%
                </span>
              ) : null}

              {hasDockedModelPicker ? (
                <>
                  {interactionMode === "plan" ? (
                    <button
                      type="button"
                      disabled={!onChangeInteractionMode}
                      onClick={() => onChangeInteractionMode?.("default")}
                      aria-pressed={true}
                      aria-label="Plan mode active, click to switch to Default"
                      className="h-7 shrink-0 cursor-pointer rounded-[var(--radius-control)] bg-[var(--status-working-surface)] px-2 text-xs font-medium text-[var(--status-working)] transition-colors hover:bg-[var(--status-working)]/20 disabled:cursor-default"
                    >
                      Plan
                    </button>
                  ) : null}

                  {ultrathinkEnabled ? (
                    <button
                      type="button"
                      aria-pressed={true}
                      onClick={handleToggleUltrathink}
                      className="inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-[var(--radius-control)] bg-[var(--provider-claude)]/15 px-2 text-xs font-medium text-[var(--provider-claude)] transition-colors hover:bg-[var(--provider-claude)]/25"
                    >
                      <Sparkles className="h-3 w-3" aria-hidden="true" />
                      Ultrathink
                    </button>
                  ) : null}

                  {shouldRenderFullPermissionsPill || shouldRenderCompactPermissionsIcon ? (
                    <PermissionsPill
                      runtimeMode={runtimeMode}
                      align="right"
                      compact={shouldRenderCompactPermissionsIcon}
                      onChangeRuntimeMode={onChangeRuntimeMode}
                    />
                  ) : null}

                  <ModelPicker
                    providers={providers}
                    modelSelection={modelSelection}
                    interactionMode={interactionMode}
                    runtimeMode={runtimeMode}
                    cwd={cwd}
                    align="right"
                    compact
                    placement="top"
                    openTriggerNonce={modelPickerOpenNonce}
                    ultrathinkEnabled={ultrathinkEnabled}
                    onToggleUltrathink={supportsUltrathink ? handleToggleUltrathink : undefined}
                    onChangeModelSelection={handleModelPickerSelectionChange}
                    onChangeInteractionMode={onChangeInteractionMode}
                    onChangeRuntimeMode={onChangeRuntimeMode}
                  />
                </>
              ) : null}

              {hasActiveRun ? (
                showCircularStopCta ? (
                  <button
                    type="button"
                    onClick={onStopActiveRun}
                    aria-label="Stop active run"
                    className="inline-flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-full bg-[var(--status-failed-solid)] text-white shadow-[var(--shadow-cta)] transition-opacity hover:opacity-90"
                  >
                    <Square className="h-3 w-3 fill-current" aria-hidden="true" />
                  </button>
                ) : (
                  <div className="flex shrink-0 items-center gap-1.5">
                    <button
                      type="button"
                      disabled={submitDisabled}
                      onClick={() => void triggerSubmit("steer")}
                      aria-label={`Steer active run (${steerShortcutAria})`}
                      className="inline-flex h-8 cursor-pointer items-center gap-1 rounded-full border border-[var(--hairline-strong)] bg-[var(--surface-subtle)] px-2.5 text-xs font-medium text-[var(--ink-secondary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)] disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      <CornerDownRight className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>Steer</span>
                    </button>
                    <button
                      type="button"
                      disabled={submitDisabled}
                      onClick={() => void triggerSubmit("queue")}
                      aria-label="Queue message (Enter)"
                      className="inline-flex h-8 shrink-0 cursor-pointer items-center justify-center gap-1 rounded-full bg-[var(--accent-primary)] px-3 text-xs font-medium text-[var(--accent-primary-foreground)] shadow-[var(--shadow-cta)] transition-colors hover:bg-[var(--accent-primary-hover)] disabled:cursor-not-allowed disabled:bg-[var(--surface-active)] disabled:text-[var(--ink-muted)] disabled:shadow-none"
                    >
                      <ListPlus className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>Queue</span>
                    </button>
                  </div>
                )
              ) : (
                <button
                  type="button"
                  disabled={submitDisabled}
                  onClick={() => void triggerSubmit("send")}
                  aria-label="Send message (Enter)"
                  className="inline-flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-full bg-[var(--accent-primary)] text-[var(--accent-primary-foreground)] shadow-[var(--shadow-cta)] transition-colors hover:bg-[var(--accent-primary-hover)] disabled:cursor-not-allowed disabled:bg-[var(--surface-active)] disabled:text-[var(--ink-muted)] disabled:shadow-none"
                >
                  <ArrowUp className="h-4 w-4" aria-hidden="true" />
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
