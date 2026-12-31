import { workspaceCommand, shortcutLens, SHORTCUT } from "../state/workspaceShortcuts.ts";
import type {
  WireOrchestrationV2ChiefOfStaffScope,
  WireOrchestrationV2SubagentSummary,
  WireOrchestrationV2ThreadLaunchWorkspaceStrategy,
  WireOrchestrationV2ThreadShell,
  WireTeamRoster,
} from "@hobotnica/contracts/cockpitWireTypes";
import {
  AlertTriangle,
  Activity,
  Bell,
  Undo2,
  Archive,
  ArchiveRestore,
  ArrowLeft,
  ArrowRight,
  Columns2,
  Columns3,
  Command,
  Cpu,
  Crown,
  ExternalLink,
  FileCode2,
  FolderPlus,
  GitFork,
  Keyboard,
  LayoutPanelLeft,
  ListTodo,
  Maximize2,
  Minimize2,
  Network,
  OctagonX,
  PanelRight,
  PanelRightOpen,
  Plus,
  Radio,
  RefreshCw,
  Search,
  Server,
  Settings,
  SplitSquareHorizontal,
  Users,
  Waves,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentType,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { useShallow } from "zustand/react/shallow";

import { useT, type Translator } from "../i18n/index.ts";
import "../styles/cyber-hud.css";
import "../styles/hud-palette.css";
import "../styles/kbd.css";
import {
  isAwaitingRequestSync,
  resolveInlineApproval,
  trayCardKey,
  type InlineApproval,
} from "../state/approvalResolution.ts";
import { approvalSubmissions, submitApprovalOnce } from "../state/approvalSubmissions.ts";
import { deriveAttentionInbox, jumpToOldestAttention } from "../state/attentionInbox.ts";
import {
  formatCompactTokens,
  isImeKeyEvent,
  newClientId,
  resolvePreferredEditor,
} from "../state/cockpitHelpers.ts";
import { useThreadSearch } from "./useThreadSearch.ts";
import { useCockpitStore, type CockpitStoreState } from "../state/cockpitStore.ts";
import { useSharedClock } from "../state/elapsedTimer.ts";
import { resolveCouncilSeatKeys } from "../state/store/uiSlice.ts";
import { groupFleetAgentsByWave, selectFleetAgentsForThread } from "../state/fleetReducer.ts";
import { useFleetChildShells } from "../state/useFleetChildShells.ts";
import {
  findOtherChiefOfStaff,
  isListedOrchestratorThread,
  type ShellState,
} from "../state/shellReducer.ts";
import { reportCommandFailure } from "../state/useThreadDispatch.ts";
import { handleModalFocusTrap, useRestoreFocus } from "../state/modalFocusTrap.ts";
import { pickDefaultModelSelection } from "../state/modelSelection.ts";
import type { NeuralTape } from "../state/neuralTape.ts";
import { resolveEffectiveDefaultRuntimeMode } from "../state/providerOptions.ts";
import { NEW_THREAD_DRAFT_KEY } from "../state/store/pendingLaunch.ts";
import { rosterSeatCount } from "../state/teamRosters.ts";
import { selectVisibleStickyTodoPlan } from "../state/threadSync.ts";
import { toggleFleetPanel, toggleThreadLibrary } from "../state/workspaceCommands.ts";
import { splitPathParts as splitPath } from "../state/formatHelpers.ts";
import { ElapsedTimer } from "./ElapsedTimer.tsx";
import { ProjectFavicon } from "./ProjectFavicon.tsx";
import { ProviderIcon } from "./ProviderIcons.tsx";
import {
  appendDraftText,
  type ApprovalAnchor,
  type ApprovalResultEntry,
  buildActiveWaves,
  buildApprovalEntries,
  buildContextEntries,
  buildFileEntries,
  buildIndexedSeats,
  buildPaletteSections,
  buildRosterEntries,
  buildSeatEntries,
  buildThreadResults,
  buildWaveEntries,
  buildWaveVerbEntries,
  type ContextResultEntry,
  createStopWaveBinding,
  emptyModeCopy,
  type FileResultEntry,
  findFirstEnabledIndex,
  hasAltRun,
  type InspectableSeat,
  isEntryDisabled,
  matchesThreadSearch,
  MODE_STAMPS,
  type OperatorEntry,
  type PaletteActionIcon,
  type PaletteApprovalSnapshot,
  type PaletteConfirmBinding,
  type PaletteEntry,
  parsePaletteQuery,
  type QuickActionEntry,
  resolveApprovalAnchor,
  type RosterResultEntry,
  sameConfirmBinding,
  type SeatResultEntry,
  type SeatStamp,
  type StopWaveBinding,
  type ThreadResultEntry,
  VERB_HINTS,
  type WaveResultEntry,
  workingSetOpLabel,
} from "./paletteModes.ts";
import {
  buildQuickActions,
  buildThreadActions,
  buildWorkspaceActionEntries,
  filterQuickActions,
  orderSearchedActions,
  type PaletteChief,
  type PaletteWorkspaceActions,
} from "./paletteQuickActions.ts";
import { HudLedMeter, NeuralTapeSpark, resolveQuotaTone } from "./synaptic/SynapticMeters.tsx";

const SEARCH_DEBOUNCE_MS = 150;
const SEAT_CLOCK_TICK_MS = 15_000;
const EMPTY_SUBAGENTS: ReadonlyArray<WireOrchestrationV2SubagentSummary> = [];
const EMPTY_ROSTERS: ReadonlyArray<WireTeamRoster> = [];
const EMPTY_TAPE: NeuralTape = [];
const EMPTY_THREAD_SHELLS: ReadonlyArray<WireOrchestrationV2ThreadShell> = [];
const EMPTY_STRING_ARRAY: ReadonlyArray<string> = [];
const EMPTY_APPROVAL_SNAPSHOT: PaletteApprovalSnapshot = {
  rows: [],
  destinationTitlesById: {},
  projectsById: {},
};

// Tracks mounted palette instances and query revisions so stale roster launches never close a new palette.
let nextPaletteInstanceId = 0;
const activePaletteRosterSessions = new Map<number, number>();

function createApprovalSnapshotSelector(
  active: boolean,
): (state: CockpitStoreState) => PaletteApprovalSnapshot {
  let lastShell: ShellState | null = null;
  let lastSnapshot: PaletteApprovalSnapshot = EMPTY_APPROVAL_SNAPSHOT;
  return (state) => {
    if (!active) return EMPTY_APPROVAL_SNAPSHOT;
    if (state.shell === lastShell) return lastSnapshot;
    lastShell = state.shell;
    const rows = deriveAttentionInbox(state.shell);
    const destinationTitlesById: Record<string, string> = Object.create(null);
    for (const row of rows) {
      const title = state.shell.threadsById[row.destination]?.title ?? row.thread.title;
      if (title) destinationTitlesById[row.destination] = title;
    }
    lastSnapshot = {
      rows,
      destinationTitlesById,
      projectsById: state.shell.projectsById,
    };
    return lastSnapshot;
  };
}
const ICON_CLASS = "h-3.5 w-3.5 text-[var(--ink-secondary)]";
const ROW_BASE_CLASS =
  "flex w-full cursor-pointer flex-col gap-0.5 rounded-[var(--radius-control)] px-2.5 py-1.5 text-left transition-colors";
const ROW_ACTIVE_CLASS = "bg-[var(--surface-active)] text-[var(--ink-primary)]";
const ROW_IDLE_CLASS =
  "text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]";

export interface CommandPaletteProps {
  readonly onStartDraft: (projectId?: string | null) => void;
  readonly onOpenModelPicker?: (() => void) | undefined;
  readonly workspaceActions?: PaletteWorkspaceActions | undefined;
  /** Registered with App's Escape arbiter to cancel an armed confirmation before the palette closes. */
  readonly disarmRef?: RefObject<(() => void) | null> | undefined;
}

type RosterLaunchState =
  | { readonly status: "launching"; readonly rosterName: string }
  | { readonly status: "failed"; readonly message: string };

interface PressedApprovalTarget {
  readonly entryId: string;
  readonly payloadKey: string;
  readonly approve: boolean;
}

const ACTION_ICONS: Readonly<Record<PaletteActionIcon, ComponentType<{ className?: string }>>> = {
  activity: Activity,
  alert: AlertTriangle,
  "alert-needs-you": AlertTriangle,
  archive: Archive,
  "archive-restore": ArchiveRestore,
  "arrow-left": ArrowLeft,
  "arrow-right": ArrowRight,
  bell: Bell,
  chief: Crown,
  "cols-two": Columns2,
  "cols-three": Columns3,
  cpu: Cpu,
  "external-link": ExternalLink,
  "folder-plus": FolderPlus,
  "git-fork": GitFork,
  keyboard: Keyboard,
  "layout-panel-left": LayoutPanelLeft,
  "list-todo": ListTodo,
  maximize: Maximize2,
  minimize: Minimize2,
  network: Network,
  "panel-right": PanelRight,
  plus: Plus,
  radio: Radio,
  refresh: RefreshCw,
  server: Server,
  settings: Settings,
  split: SplitSquareHorizontal,
  "stop-wave": OctagonX,
  undo: Undo2,
  waves: Waves,
};

function renderActionIcon(icon: PaletteActionIcon): ReactNode {
  const Icon = ACTION_ICONS[icon];
  const className =
    icon === "alert-needs-you"
      ? "h-3.5 w-3.5 text-[var(--status-needs-you)]"
      : icon === "stop-wave"
        ? "h-3.5 w-3.5 text-[var(--status-failed)]"
        : icon === "chief"
          ? "h-3.5 w-3.5 text-[var(--accent-brand)]"
          : ICON_CLASS;
  return <Icon className={className} />;
}

function isThreadSelectable(threadId: string): boolean {
  const currentShell = useCockpitStore.getState().shell;
  if (Object.hasOwn(currentShell.archivedThreadsById, threadId)) return false;
  const live = currentShell.threadsById[threadId];
  return live === undefined || isListedOrchestratorThread(live);
}

function inspectSeatAndClose(seat: InspectableSeat, close: () => void): void {
  const store = useCockpitStore.getState();
  store.selectThread(seat.owningThreadId);
  store.setFleetRailOpen(seat.owningThreadId, true);
  store.inspectSubagent({
    key: seat.key,
    owningThreadId: seat.owningThreadId,
    subagentId: seat.subagentId,
    childThreadId: seat.childThreadId,
    origin: seat.origin,
  });
  close();
}

async function resolveLaunchWorkspaceStrategy(
  root: string,
  useWorktree: boolean,
  startFromOrigin: boolean,
): Promise<WireOrchestrationV2ThreadLaunchWorkspaceStrategy> {
  if (!useWorktree) return { type: "root" };
  let baseRef = "";
  try {
    const { refs } = await useCockpitStore
      .getState()
      .listVcsRefs(root, { includeMatchingRemoteRefs: true, limit: 60 });
    baseRef =
      refs.find((ref) => ref.isDefault && ref.isRemote === startFromOrigin)?.name ??
      refs.find((ref) => ref.isDefault)?.name ??
      refs[0]?.name ??
      "";
  } catch {
    baseRef = "";
  }
  return { type: "worktree", baseRef: baseRef || "main", startFromOrigin };
}

/**
 * Launches a roster mission like the Constellation launcher; falls back to a prefilled draft.
 * The palette closes only once the launch is accepted, so a rejected launch keeps the prompt.
 */
async function dispatchRosterMission(
  projectId: string | null,
  message: string,
  onStartDraft: (projectId?: string | null) => void,
  close: () => void,
): Promise<void> {
  const store = useCockpitStore.getState();
  const continueInDraft = () => {
    close();
    store.updateThreadDraft(NEW_THREAD_DRAFT_KEY, (current) => ({
      ...current,
      text: appendDraftText(current.text, message),
    }));
    onStartDraft(projectId);
  };
  const project = projectId === null ? null : (store.shell.projectsById[projectId] ?? null);
  const settings = store.settings;
  if (project === null || settings === null) return continueInDraft();
  const overrides = settings.projectSettingsOverrides?.[project.id];
  const modelSelection = pickDefaultModelSelection(
    store.providers,
    settings,
    overrides?.defaultModelSelection ?? project.defaultModelSelection,
  );
  if (modelSelection === null) return continueInDraft();
  const useWorktree =
    (overrides?.defaultThreadEnvMode ??
      project.defaultThreadEnvMode ??
      settings.defaultThreadEnvMode ??
      project.fileDefaultThreadEnvMode) === "worktree";
  const startFromOrigin =
    overrides?.newWorktreesStartFromOrigin ?? settings.newWorktreesStartFromOrigin ?? true;
  const workspaceStrategy = await resolveLaunchWorkspaceStrategy(
    project.workspaceRoot,
    useWorktree,
    startFromOrigin,
  );
  const firstLine = message.split("\n")[0]?.trim() ?? "";
  await store.launchThread(
    {
      creationSource: "web",
      projectId: project.id,
      title: firstLine.slice(0, 72) || "New mission",
      generateTitle: true,
      modelSelection,
      selectionSource: "default",
      runtimeMode: resolveEffectiveDefaultRuntimeMode({
        projectDefaultRuntimeMode: overrides?.defaultRuntimeMode,
        settingsDefaultRuntimeMode: settings.defaultRuntimeMode,
      }),
      ...(overrides?.defaultInteractionMode === undefined
        ? {}
        : { interactionMode: overrides.defaultInteractionMode }),
      workspaceStrategy,
      initialMessage: { text: message, attachments: [] },
    },
    { activeThreadId: store.activeThreadId, activeLens: store.activeLens },
  );
  close();
}

/** The active root while its details are current enough to answer inline. */
const selectApprovableRoot = ({ activeThread }: CockpitStoreState) =>
  activeThread.warming === true || !activeThread.synchronized ? null : activeThread.projection;

/** The inspected child, unless the root that owns it is still catching up. */
const selectApprovableChild = (state: CockpitStoreState) => {
  const { projection } = state.inspectedChild.activeThread;
  return projection !== null && isAwaitingRequestSync(state, projection.thread.id)
    ? null
    : projection;
};

function inlineSubmissionKey({ threadId, requestId }: InlineApproval): string {
  return trayCardKey({ kind: "approval", threadId, requestId });
}

function approvalRowIdFrom(node: EventTarget | null): string | null {
  return node instanceof Element
    ? (node.closest<HTMLElement>("[data-approval-entry-id]")?.dataset.approvalEntryId ?? null)
    : null;
}

/** Inline decisions act only when focus is in the search input or agrees with the highlighted row. */
function approvalShortcutTargetMatches(
  event: KeyboardEvent<HTMLDivElement>,
  highlightedId: string,
  inputEl: HTMLInputElement | null,
  dialogEl: HTMLDivElement | null,
): boolean {
  const targetRowId = approvalRowIdFrom(event.target);
  const active = globalThis.document?.activeElement ?? null;
  const activeInsideDialog =
    active instanceof Element && dialogEl !== null && dialogEl.contains(active);
  const activeRowId = activeInsideDialog ? approvalRowIdFrom(active) : null;
  if (targetRowId !== null || activeRowId !== null) {
    if (targetRowId !== null && targetRowId !== highlightedId) return false;
    if (activeRowId !== null && activeRowId !== highlightedId) return false;
    return true;
  }
  if (activeInsideDialog && active !== inputEl) return false;
  return (
    event.target === inputEl || event.target === event.currentTarget || event.target === dialogEl
  );
}

function resolveEntryScope(
  entry: PaletteEntry | undefined,
):
  | "threads"
  | "projects"
  | "lenses"
  | "actions"
  | "seats"
  | "approvals"
  | "waves"
  | "files"
  | "context"
  | null {
  if (!entry) return null;
  switch (entry.kind) {
    case "thread":
      return "threads";
    case "seat":
      return "seats";
    case "approval":
      return "approvals";
    case "wave":
      return "waves";
    case "file":
      return "files";
    case "context":
      return "context";
    case "roster":
      return "actions";
    case "action":
      if (entry.id.startsWith("action:lens-") || entry.id === "action:attention-inbox") {
        return "lenses";
      }
      if (entry.id === "action:add-project") {
        return "projects";
      }
      return "actions";
  }
}

function scopeBreadcrumbLabel(
  scope:
    | "all"
    | "threads"
    | "projects"
    | "lenses"
    | "actions"
    | "seats"
    | "approvals"
    | "waves"
    | "files"
    | "context",
  t: Translator,
): string {
  switch (scope) {
    case "all":
      return t("ALL");
    case "threads":
      return t("THREADS");
    case "projects":
      return t("PROJECTS");
    case "lenses":
      return t("LENSES");
    case "actions":
      return t("ACTIONS");
    case "seats":
      return t("SEATS");
    case "approvals":
      return t("APPROVALS");
    case "waves":
      return t("WAVES");
    case "files":
      return t("FILES");
    case "context":
      return t("CONTEXT");
  }
}

/** The two Chief of Staff roles as one compact stamp. */
function chiefStamp(scope: WireOrchestrationV2ChiefOfStaffScope, t: Translator): SeatStamp {
  return scope === "global"
    ? { label: t("Global CoS"), tone: "cyan" }
    : { label: t("CoS"), tone: "brand" };
}

interface HighlightedPreviewMeta {
  readonly stamp: SeatStamp;
  readonly detail: string;
  readonly shortcut: string | null;
}

function buildHighlightedPreview(input: {
  readonly entry: PaletteEntry | undefined;
  readonly activeThreadTitle: string | null;
  readonly activeThreadBranch: string | null;
  readonly activeThreadCwd: string | null;
  readonly canBeside: boolean;
  readonly t: Translator;
}): HighlightedPreviewMeta | null {
  const { entry, activeThreadTitle, activeThreadBranch, activeThreadCwd, canBeside, t } = input;
  if (!entry) return null;
  switch (entry.kind) {
    case "thread": {
      const parts = [
        entry.projectTitle ?? t("Scratch"),
        entry.chiefOfStaffScope === null
          ? null
          : entry.chiefOfStaffScope === "global"
            ? t("Global Chief of Staff")
            : t("Project Chief of Staff"),
        entry.branch,
        entry.settled ? t("settled") : t("active"),
        entry.snippet ?? entry.project?.workspaceRoot ?? null,
      ].filter((part): part is string => typeof part === "string" && part.trim().length > 0);
      return {
        stamp: { label: t("THREAD"), tone: "cyan" },
        detail: parts.join(" · "),
        shortcut: canBeside ? "Shift+Enter" : "Enter",
      };
    }
    case "action": {
      if (entry.id.startsWith("action:lens-") || entry.id === "action:attention-inbox") {
        return {
          stamp: { label: t("LENS"), tone: "brand" },
          detail: `${t("Switch active lens")} · ${entry.label}`,
          shortcut: entry.shortcut ?? "Enter",
        };
      }
      if (entry.id === "action:add-project") {
        return {
          stamp: { label: t("PROJECT"), tone: "cyan" },
          detail: t("Register a local folder or clone a Git repository"),
          shortcut: entry.shortcut ?? "Enter",
        };
      }
      const contextParts =
        entry.disabled && entry.disabledReason
          ? [entry.label, entry.disabledReason]
          : entry.id === "action:open-in-editor" && activeThreadCwd
            ? [entry.label, activeThreadCwd]
            : entry.id.startsWith("action:thread-") && activeThreadTitle
              ? [entry.label, activeThreadTitle, activeThreadBranch]
              : [entry.label, entry.detail];
      return {
        stamp: {
          label: t("ACTION"),
          tone:
            entry.confirm === undefined
              ? "muted"
              : entry.confirm.kind === "stop-wave"
                ? "critical"
                : "warn",
        },
        detail: contextParts
          .filter((part): part is string => typeof part === "string" && part.trim().length > 0)
          .join(" · "),
        shortcut: entry.disabled ? null : canBeside ? "Shift+Enter" : (entry.shortcut ?? "Enter"),
      };
    }
    case "seat": {
      const parts = [entry.threadTitle, entry.seat.model, entry.seat.role, entry.seat.cwd].filter(
        (part): part is string => typeof part === "string" && part.trim().length > 0,
      );
      return {
        stamp: { label: t("SEAT"), tone: entry.stamp.tone },
        detail: parts.join(" · ") || entry.title,
        shortcut: entry.altRun ? "Ctrl+Enter" : "Enter",
      };
    }
    case "approval": {
      const parts = [entry.projectTitle, entry.threadTitle, entry.kindLabel].filter(
        (part): part is string => typeof part === "string" && part.trim().length > 0,
      );
      return {
        stamp: { label: t("APPROVAL"), tone: entry.critical ? "critical" : "warn" },
        detail: parts.join(" · "),
        shortcut: entry.inline !== null ? `${SHORTCUT.approve} / ${SHORTCUT.deny}` : "Enter",
      };
    }
    case "wave": {
      const parts = [
        entry.threadTitle,
        `${entry.activeCount}/${entry.totalCount} ${t("live")}`,
        entry.needsYouCount > 0 ? t("GATE {count}", { count: entry.needsYouCount }) : null,
      ].filter((part): part is string => typeof part === "string" && part.trim().length > 0);
      return {
        stamp: { label: t("WAVE"), tone: entry.needsYouCount > 0 ? "warn" : "cyan" },
        detail: parts.join(" · "),
        shortcut: "Enter",
      };
    }
    case "file": {
      const parts = [entry.path, entry.seatTitles.join(", ")].filter(
        (part) => part.trim().length > 0,
      );
      return {
        stamp: { label: t("FILE"), tone: entry.collision ? "critical" : "cyan" },
        detail: parts.join(" · "),
        shortcut: "Enter",
      };
    }
    case "roster": {
      const seats = rosterSeatCount(entry.roster);
      const parts = [
        entry.roster.name,
        seats === 1 ? t("{count} seat", { count: seats }) : t("{count} seats", { count: seats }),
        entry.roster.keywords.join(", "),
      ].filter((part) => part.trim().length > 0);
      return {
        stamp: { label: t("ROSTER"), tone: "brand" },
        detail: parts.join(" · "),
        shortcut: "Enter",
      };
    }
    case "context": {
      return {
        stamp: { label: t("CONTEXT"), tone: "brand" },
        detail: `${entry.title} · ${formatCompactTokens(entry.usedTokens)}/${formatCompactTokens(entry.maxTokens)} (${Math.round(entry.percent)}%)`,
        shortcut: "Enter",
      };
    }
  }
}

function confirmQuestion(confirm: PaletteConfirmBinding, t: Translator): string {
  if (confirm.kind === "replace-chief") {
    const title = confirm.holderTitle;
    return confirm.scope === "global"
      ? t("Replace {title} as Global Chief of Staff? Enter confirms, Esc cancels.", { title })
      : t("Replace {title} as Project Chief of Staff? Enter confirms, Esc cancels.", { title });
  }
  const values = { wave: confirm.label, count: confirm.seatCount };
  return confirm.seatCount === 1
    ? t("Stop {wave}? {count} live seat will be interrupted. Enter confirms, Esc cancels.", values)
    : t(
        "Stop {wave}? {count} live seats will be interrupted. Enter confirms, Esc cancels.",
        values,
      );
}

/** What stopping the wave would hit right now, or null once nothing in it can be stopped. */
function readLiveStopBinding(confirm: StopWaveBinding): StopWaveBinding | null {
  const store = useCockpitStore.getState();
  const liveAgents = selectFleetAgentsForThread({
    threadId: confirm.threadId,
    telemetryByKey: store.subagentTelemetryByKey,
    summaries: store.threadSubagentsByThreadId[confirm.threadId]?.entries ?? EMPTY_SUBAGENTS,
    projection:
      store.activeThread.threadId === confirm.threadId ? store.activeThread.projection : null,
  });
  const liveWave = groupFleetAgentsByWave(liveAgents, "all", store.shell.threadsById).find(
    (wave) => wave.waveId === confirm.waveId,
  );
  const liveStoppable = liveWave?.agents.filter((agent) => agent.isActive || agent.isPaused) ?? [];
  if (liveWave === undefined || liveStoppable.length === 0) return null;
  return createStopWaveBinding({
    threadId: confirm.threadId,
    waveId: liveWave.waveId,
    durable: liveWave.agents.some((agent) => agent.seatIndex !== undefined),
    subagentIds: liveStoppable.map((agent) => agent.subagentId),
    label: confirm.label,
  });
}

export function CommandPalette({
  onStartDraft,
  onOpenModelPicker,
  workspaceActions,
  disarmRef,
}: CommandPaletteProps) {
  const t = useT("palette");
  const projectsById = useCockpitStore((state) => state.shell.projectsById);
  const activeThreadId = useCockpitStore((state) => state.activeThreadId);
  const activeProjection = useCockpitStore((state) => state.activeThread.projection);
  const activeShellThread = useCockpitStore((state) =>
    state.activeThreadId ? (state.shell.threadsById[state.activeThreadId] ?? null) : null,
  );
  const availableEditors = useCockpitStore((state) => state.serverConfig.config?.availableEditors);
  const compareOpen = useCockpitStore((state) => state.compareOpen);
  const subagentTelemetryByKey = useCockpitStore((state) => state.subagentTelemetryByKey);
  const threadSubagents = useCockpitStore((state) =>
    state.activeThreadId
      ? (state.threadSubagentsByThreadId[state.activeThreadId]?.entries ?? EMPTY_SUBAGENTS)
      : EMPTY_SUBAGENTS,
  );
  // Same resolver as Ctrl+3 and the stream header: selected multi-seat wave, then pins or latest wave.
  const compareCandidateCount = useCockpitStore((state) =>
    state.activeThreadId ? resolveCouncilSeatKeys(state, state.activeThreadId).length : 0,
  );
  const dismissedPlanKey = useCockpitStore((state) =>
    state.activeThreadId
      ? (state.dismissedCompletedPlanKeyByThreadId[state.activeThreadId] ?? null)
      : null,
  );
  const selectThread = useCockpitStore((state) => state.selectThread);
  const setCommandPaletteOpen = useCockpitStore((state) => state.setCommandPaletteOpen);
  const setCompareOpen = useCockpitStore((state) => state.setCompareOpen);
  const setHalfTileMode = useCockpitStore((state) => state.setHalfTileMode);
  const inspectSubagent = useCockpitStore((state) => state.inspectSubagent);
  const openAddProjectModal = useCockpitStore((state) => state.openAddProjectModal);
  const openSettingsModal = useCockpitStore((state) => state.openSettingsModal);
  const hasReturnPoint = useCockpitStore((state) => state.attentionReturnPoint !== null);
  const refreshProviders = useCockpitStore((state) => state.refreshProviders);
  const dispatchCommand = useCockpitStore((state) => state.dispatchCommand);
  const openInEditor = useCockpitStore((state) => state.openInEditor);
  const neuralTapeBySeatKey = useCockpitStore((state) => state.neuralTapeBySeatKey);
  const inspectedTarget = useCockpitStore((state) => state.inspectedChild.target);
  const inspectedProjection = useCockpitStore(
    (state) => state.inspectedChild.activeThread.projection,
  );
  const approvableRoot = useCockpitStore(selectApprovableRoot);
  const approvableChild = useCockpitStore(selectApprovableChild);
  const localRosters = useCockpitStore((state) => state.settings?.teamRosters ?? EMPTY_ROSTERS);
  const rosterProjectId = useCockpitStore(
    (state) =>
      state.selectedProjectFilterId ??
      (state.activeThreadId
        ? (state.shell.threadsById[state.activeThreadId]?.projectId ?? null)
        : null),
  );
  const repoRosters = useCockpitStore((state) =>
    rosterProjectId === null
      ? EMPTY_ROSTERS
      : (state.shell.projectsById[rosterProjectId]?.repoTeamRosters ?? EMPTY_ROSTERS),
  );

  const globalChiefThread = useCockpitStore((state) =>
    findOtherChiefOfStaff(state.shell.threadsById, { id: "", projectId: "" }, "global"),
  );
  // The active thread's project leads; the rail's project filter answers when it has no chief.
  const activeProjectId = activeShellThread?.projectId ?? activeProjection?.thread.projectId;
  const selectedProjectFilterId = useCockpitStore((state) => state.selectedProjectFilterId);
  const projectChiefThread = useCockpitStore((state) => {
    for (const projectId of [activeProjectId, selectedProjectFilterId]) {
      if (projectId == null) continue;
      const chief = findOtherChiefOfStaff(
        state.shell.threadsById,
        { id: "", projectId },
        "project",
      );
      if (chief !== null) return chief;
    }
    return null;
  });
  const hasProjectInView = activeProjectId !== undefined || selectedProjectFilterId !== null;

  const paletteOpen = useCockpitStore((state) => state.commandPaletteOpen);
  const [query, setQuery] = useState("");
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [filterIntentId, setFilterIntentId] = useState(0);
  const [approvalAnchor, setApprovalAnchor] = useState<ApprovalAnchor | null>(null);
  const nowMs = useSharedClock(paletteOpen, SEAT_CLOCK_TICK_MS);
  const submissions = approvalSubmissions();
  const [armedConfirm, setArmedConfirm] = useState<PaletteConfirmBinding | null>(null);
  const [rosterLaunch, setRosterLaunch] = useState<RosterLaunchState | null>(null);
  const parsed = useMemo(() => parsePaletteQuery(query), [query]);
  const mode = parsed.mode;
  const {
    data: activeRemoteData,
    loading: searching,
    error: activeRemoteError,
    continueSearch,
  } = useThreadSearch(mode === "default" ? query.trim() : "", SEARCH_DEBOUNCE_MS);

  const listboxId = useId();
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const pressedApprovalRef = useRef<PressedApprovalTarget | null>(null);
  const [paletteInstanceId] = useState(() => ++nextPaletteInstanceId);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- tracks mount lifetime so in-flight roster launches from a closed palette never close a reopened instance
  useEffect(() => {
    activePaletteRosterSessions.set(paletteInstanceId, 0);
    return () => {
      activePaletteRosterSessions.delete(paletteInstanceId);
    };
  }, [paletteInstanceId]);

  useRestoreFocus(true, inputRef);

  const hasActiveThread = activeThreadId !== null;
  const hasVisiblePlan = useMemo(
    () =>
      hasActiveThread && selectVisibleStickyTodoPlan(activeProjection, dismissedPlanKey) !== null,
    [activeProjection, dismissedPlanKey, hasActiveThread],
  );
  const quickActions = useMemo(() => {
    const close = () => setCommandPaletteOpen(false);
    const describeChief = (thread: WireOrchestrationV2ThreadShell | null): PaletteChief | null =>
      thread === null
        ? null
        : {
            threadId: thread.id,
            title: thread.title || t("Untitled thread"),
            projectTitle: projectsById[thread.projectId]?.title ?? null,
          };
    return buildQuickActions({
      hasActiveThread,
      hasVisiblePlan,
      hasReturnPoint,
      compareOpen,
      compareCandidateCount,
      globalChief: describeChief(globalChiefThread),
      projectChief: describeChief(projectChiefThread),
      hasProjectInView,
      t,
      handlers: {
        onNewThread: () => {
          const scopeProjectId = useCockpitStore.getState().selectedProjectFilterId;
          close();
          onStartDraft(scopeProjectId);
        },
        onAddProject: () => {
          close();
          openAddProjectModal();
        },
        onOpenSettings: (tab) => {
          close();
          openSettingsModal(tab);
        },
        onToggleNav: () => {
          toggleThreadLibrary(useCockpitStore.getState());
          close();
        },
        onToggleFleet: () => {
          toggleFleetPanel(useCockpitStore.getState());
          close();
        },
        onJumpNeedsYou: () => {
          close();
          jumpToOldestAttention(useCockpitStore.getState());
        },
        onJumpToThread: (threadId) => {
          if (!isThreadSelectable(threadId)) return;
          close();
          selectThread(threadId);
        },
        onOpenLens: (lens) => {
          close();
          useCockpitStore.getState().setActiveLens(lens);
        },
        onReturnToInterruptedWork: () => {
          close();
          useCockpitStore.getState().returnToInterruptedWork();
        },
        onDismissReturnPoint: () => {
          close();
          useCockpitStore.getState().dismissAttentionReturnPoint();
        },
        onToggleTasklist: () => {
          const threadId = useCockpitStore.getState().activeThreadId;
          close();
          if (threadId) useCockpitStore.getState().toggleRunControlBar(threadId);
        },
        onToggleCompare: () => {
          const state = useCockpitStore.getState();
          if (state.activeThreadId) {
            if (state.compareOpen) {
              setCompareOpen(false);
            } else if (resolveCouncilSeatKeys(state, state.activeThreadId).length >= 2) {
              setCompareOpen(true);
            }
          }
          close();
        },
        onToggleHalfTile: () => {
          const state = useCockpitStore.getState();
          const nextMode = state.halfTileMode === "inspect" ? "orchestrate" : "inspect";
          if (
            nextMode === "inspect" &&
            state.inspectedChild.target === null &&
            state.activeThreadId
          ) {
            const agents = selectFleetAgentsForThread({
              threadId: state.activeThreadId,
              telemetryByKey: subagentTelemetryByKey,
              summaries: threadSubagents,
              projection: activeProjection,
            });
            const chosen = agents.find((a) => a.isActive) ?? agents[0];
            if (chosen) {
              inspectSubagent({
                key: chosen.key,
                owningThreadId: state.activeThreadId,
                subagentId: chosen.subagentId,
                childThreadId: chosen.childThreadId,
                origin: chosen.origin,
              });
            }
          }
          setHalfTileMode(nextMode);
          close();
        },
        onRefreshProviders: () => {
          close();
          void refreshProviders({ fresh: true, refreshModels: true }).catch(() => undefined);
        },
      },
    });
  }, [
    activeProjection,
    compareCandidateCount,
    compareOpen,
    globalChiefThread,
    hasActiveThread,
    hasProjectInView,
    hasVisiblePlan,
    inspectSubagent,
    onStartDraft,
    openAddProjectModal,
    openSettingsModal,
    projectChiefThread,
    projectsById,
    refreshProviders,
    hasReturnPoint,
    selectThread,
    setCommandPaletteOpen,
    setCompareOpen,
    setHalfTileMode,
    subagentTelemetryByKey,
    t,
    threadSubagents,
  ]);

  const activeThread = activeProjection?.thread ?? activeShellThread;
  const activeThreadCwd = activeThread
    ? (activeThread.worktreePath ?? projectsById[activeThread.projectId]?.workspaceRoot ?? null)
    : null;

  const projectRoleHolder = useCockpitStore((state) =>
    activeShellThread === null
      ? null
      : findOtherChiefOfStaff(state.shell.threadsById, activeShellThread, "project"),
  );
  const globalRoleHolder =
    globalChiefThread === null || globalChiefThread.id === activeShellThread?.id
      ? null
      : globalChiefThread;

  const threadActions = useMemo(() => {
    const close = () => setCommandPaletteOpen(false);
    const describeHolder = (holder: WireOrchestrationV2ThreadShell | null) =>
      holder === null ? null : { id: holder.id, title: holder.title || t("Untitled thread") };
    return buildThreadActions({
      activeThread,
      activeThreadCwd,
      t,
      chiefRoles:
        activeShellThread === null || !isListedOrchestratorThread(activeShellThread)
          ? null
          : {
              current: activeShellThread.chiefOfStaffScope ?? null,
              holders: {
                project: describeHolder(projectRoleHolder),
                global: describeHolder(globalRoleHolder),
              },
              onSet: (threadId, scope, confirmedHolderId) => {
                const store = useCockpitStore.getState();
                const thread = store.shell.threadsById[threadId];
                if (thread === undefined || !isListedOrchestratorThread(thread)) return;
                const holder =
                  scope === null
                    ? null
                    : findOtherChiefOfStaff(store.shell.threadsById, thread, scope);
                // Only the holder the banner named may lose the role; anyone else asks again.
                if (scope !== null && holder !== null && holder.id !== confirmedHolderId) {
                  setArmedConfirm({
                    kind: "replace-chief",
                    threadId,
                    scope,
                    holderId: holder.id,
                    holderTitle: holder.title || t("Untitled thread"),
                  });
                  return;
                }
                close();
                void store.setThreadChiefOfStaff(threadId, scope);
              },
            },
      onOpenModelPicker: onOpenModelPicker
        ? () => {
            close();
            onOpenModelPicker();
          }
        : undefined,
      onToggleSettle: (threadId, settled) => {
        close();
        void dispatchCommand(
          settled
            ? { type: "thread.unsettle", commandId: newClientId("cmd"), threadId, reason: "user" }
            : { type: "thread.settle", commandId: newClientId("cmd"), threadId },
        ).catch((error: unknown) =>
          reportCommandFailure(settled ? "move thread to active" : "settle thread", error),
        );
      },
      onForkThread: (threadId) => {
        close();
        const targetThreadId = newClientId("thread");
        void dispatchCommand({
          type: "thread.fork",
          createdBy: "user",
          creationSource: "web",
          commandId: newClientId("cmd"),
          sourceThreadId: threadId,
          targetThreadId,
          sourcePoint: { type: "latest_stable" },
        })
          .then(() => {
            // Only follow the fork while its source is still current; otherwise it waits in Threads.
            if (useCockpitStore.getState().activeThreadId === threadId) {
              selectThread(targetThreadId);
            }
          })
          .catch((error: unknown) => reportCommandFailure("fork thread", error));
      },
      onOpenInEditor: (cwd) => {
        close();
        const editor = resolvePreferredEditor(availableEditors);
        void openInEditor({ editor, cwd }).catch(() => undefined);
      },
    });
  }, [
    activeShellThread,
    activeThread,
    activeThreadCwd,
    availableEditors,
    dispatchCommand,
    globalRoleHolder,
    onOpenModelPicker,
    openInEditor,
    projectRoleHolder,
    selectThread,
    setCommandPaletteOpen,
    t,
  ]);

  const workspaceEntries = useMemo(
    () =>
      buildWorkspaceActionEntries({
        workspaceActions,
        hasActiveThread,
        close: () => setCommandPaletteOpen(false),
        t,
      }),
    [hasActiveThread, setCommandPaletteOpen, t, workspaceActions],
  );

  /** The thread an entry can open beside the current one, if any. */
  const besideTargetOf = (entry: PaletteEntry | undefined): string | null => {
    if (workspaceActions === undefined) return null;
    const threadId =
      entry?.kind === "thread"
        ? entry.threadId
        : entry?.kind === "action"
          ? entry.besideThreadId
          : undefined;
    return threadId === undefined || threadId === activeThreadId ? null : threadId;
  };

  const openBeside = (threadId: string) => {
    if (workspaceActions === undefined || !isThreadSelectable(threadId)) return;
    setCommandPaletteOpen(false);
    workspaceActions.openBeside(threadId);
  };

  const trimmedQuery = query.trim();
  const isEmptyQuery = trimmedQuery.length === 0;

  const filteredActions = useMemo(
    () =>
      filterQuickActions(
        orderSearchedActions([...threadActions, ...workspaceEntries, ...quickActions]),
        trimmedQuery,
      ),
    [quickActions, threadActions, trimmedQuery, workspaceEntries],
  );

  const matchedThreadShells = useCockpitStore(
    useShallow((state) => {
      if (mode !== "default") return EMPTY_THREAD_SHELLS;
      const trimmed = trimmedQuery.toLowerCase();
      const { threadsById, archivedThreadsById, projectsById: shellProjects } = state.shell;
      const matched: Array<WireOrchestrationV2ThreadShell> = [];
      for (const thread of Object.values(threadsById)) {
        if (Object.hasOwn(archivedThreadsById, thread.id) || !isListedOrchestratorThread(thread)) {
          continue;
        }
        if (!matchesThreadSearch(thread, shellProjects[thread.projectId]?.title, trimmed, t)) {
          continue;
        }
        matched.push(thread);
      }
      matched.sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
      const limited = trimmed.length === 0 ? matched.slice(0, 8) : matched;
      if (activeRemoteData === null) return limited;
      const seen = new Set(limited.map((thread) => thread.id));
      const combined = [...limited];
      for (const match of activeRemoteData.matches) {
        if (seen.has(match.threadId) || Object.hasOwn(archivedThreadsById, match.threadId)) {
          continue;
        }
        const live = threadsById[match.threadId];
        if (live) {
          seen.add(match.threadId);
          combined.push(live);
        }
      }
      for (const remoteThread of activeRemoteData.threads ?? []) {
        if (seen.has(remoteThread.id) || Object.hasOwn(archivedThreadsById, remoteThread.id)) {
          continue;
        }
        const live = threadsById[remoteThread.id];
        if (live) {
          seen.add(remoteThread.id);
          combined.push(live);
        }
      }
      return combined;
    }),
  );

  const archivedRemoteThreadIds = useCockpitStore(
    useShallow((state) => {
      if (mode !== "default" || activeRemoteData === null) return EMPTY_STRING_ARRAY;
      const { archivedThreadsById } = state.shell;
      const ids: Array<string> = [];
      const seen = new Set<string>();
      for (const match of activeRemoteData.matches) {
        if (Object.hasOwn(archivedThreadsById, match.threadId) && !seen.has(match.threadId)) {
          seen.add(match.threadId);
          ids.push(match.threadId);
        }
      }
      for (const remoteThread of activeRemoteData.threads ?? []) {
        if (Object.hasOwn(archivedThreadsById, remoteThread.id) && !seen.has(remoteThread.id)) {
          seen.add(remoteThread.id);
          ids.push(remoteThread.id);
        }
      }
      return ids.length > 0 ? ids : EMPTY_STRING_ARRAY;
    }),
  );

  const threadResults = useMemo(() => {
    if (mode !== "default") return [];
    const threadsById: Record<string, WireOrchestrationV2ThreadShell> = Object.create(null);
    for (const thread of matchedThreadShells) {
      threadsById[thread.id] = thread;
    }
    const archivedThreadsById: Record<string, true> = Object.create(null);
    for (const id of archivedRemoteThreadIds) {
      archivedThreadsById[id] = true;
    }
    return buildThreadResults({
      mode,
      trimmedQuery,
      threadsById,
      archivedThreadsById,
      projectsById,
      activeRemoteData,
      t,
    });
  }, [
    activeRemoteData,
    archivedRemoteThreadIds,
    matchedThreadShells,
    mode,
    projectsById,
    t,
    trimmedQuery,
  ]);

  const indexedSeats = useMemo(
    () => buildIndexedSeats({ mode, nowMs, subagentTelemetryByKey }),
    [mode, nowMs, subagentTelemetryByKey],
  );

  const seatShellIds = useMemo(() => {
    if (mode !== "default" && mode !== "seats") return EMPTY_STRING_ARRAY;
    const ids: Array<string> = [];
    for (const seat of indexedSeats) {
      ids.push(seat.owningThreadId);
      if (seat.childThreadId !== null) ids.push(seat.childThreadId);
    }
    return ids;
  }, [indexedSeats, mode]);
  const seatThreadsById = useFleetChildShells(seatShellIds);

  const seatEntries = useMemo(() => {
    const close = () => setCommandPaletteOpen(false);
    return buildSeatEntries({
      mode,
      parsedTerm: parsed.term,
      trimmedQuery,
      indexedSeats,
      threadsById: seatThreadsById,
      nowMs,
      onInspectSeat: (seat) => inspectSeatAndClose(seat, close),
      onOpenSeatWorkspace: (workspacePath) => {
        close();
        const editor = resolvePreferredEditor(availableEditors);
        void openInEditor({ editor, cwd: workspacePath }).catch(() => undefined);
      },
      t,
    });
  }, [
    availableEditors,
    indexedSeats,
    mode,
    nowMs,
    openInEditor,
    parsed.term,
    seatThreadsById,
    setCommandPaletteOpen,
    t,
    trimmedQuery,
  ]);

  const selectApprovalSnapshot = useMemo(
    () => createApprovalSnapshotSelector(mode === "approvals"),
    [mode],
  );
  const approvalSnapshot = useCockpitStore(selectApprovalSnapshot);

  const approvalEntries = useMemo(
    () =>
      buildApprovalEntries({
        mode,
        parsedTerm: parsed.term,
        snapshot: approvalSnapshot,
        activeProjection: approvableRoot,
        inspectedProjection: approvableChild,
        onRunApproval: (row, toTriage) => {
          setCommandPaletteOpen(false);
          const store = useCockpitStore.getState();
          if (!toTriage) {
            store.jumpToAttention(row.destination, row.focus);
            return;
          }
          // Lens first so selectThread keeps Triage; focus last because switching threads clears it.
          store.setActiveLens("triage");
          if (row.destination !== store.activeThreadId) {
            store.selectThread(row.destination, { keepLens: true });
          }
          store.requestFocusNeedsYou(row.focus);
        },
        t,
      }),
    [
      approvableChild,
      approvableRoot,
      approvalSnapshot,
      mode,
      parsed.term,
      setCommandPaletteOpen,
      t,
    ],
  );

  const contextEntries = useMemo(
    () =>
      buildContextEntries({
        mode,
        parsedTerm: parsed.term,
        activeProjection,
        inspectedProjection,
        inspectedTarget,
        onSelectContext: (threadId, target) => {
          setCommandPaletteOpen(false);
          const store = useCockpitStore.getState();
          if (target === null) {
            store.selectThread(threadId);
            return;
          }
          if (store.activeThreadId !== target.owningThreadId) {
            store.selectThread(target.owningThreadId);
          }
          store.inspectSubagent(target);
        },
        t,
      }),
    [
      activeProjection,
      inspectedProjection,
      inspectedTarget,
      mode,
      parsed.term,
      setCommandPaletteOpen,
      t,
    ],
  );

  const rosterLaunching = rosterLaunch?.status === "launching";
  const handleDispatchRoster = useCallback(
    (roster: WireTeamRoster, keyword: string, prompt: string) => {
      if (rosterLaunching) return;
      const launchToken = (activePaletteRosterSessions.get(paletteInstanceId) ?? 0) + 1;
      activePaletteRosterSessions.set(paletteInstanceId, launchToken);
      const isCurrentSession = () =>
        activePaletteRosterSessions.get(paletteInstanceId) === launchToken;
      setRosterLaunch({ status: "launching", rosterName: roster.name });
      void dispatchRosterMission(rosterProjectId, `${keyword}: ${prompt}`, onStartDraft, () => {
        if (isCurrentSession()) setCommandPaletteOpen(false);
      })
        .then(() => {
          if (isCurrentSession()) setRosterLaunch(null);
        })
        .catch((error: unknown) => {
          const message = t("Could not dispatch {roster}: {error}", {
            roster: roster.name,
            error: error instanceof Error ? error.message : String(error),
          });
          if (isCurrentSession()) {
            setRosterLaunch({ status: "failed", message });
          } else {
            useCockpitStore.getState().setLastError(message);
          }
        });
    },
    [onStartDraft, paletteInstanceId, rosterLaunching, rosterProjectId, setCommandPaletteOpen, t],
  );
  const handlePrefillRosterDraft = useCallback(
    (keyword: string) => {
      setCommandPaletteOpen(false);
      useCockpitStore.getState().updateThreadDraft(NEW_THREAD_DRAFT_KEY, (current) => ({
        ...current,
        text: appendDraftText(current.text, `${keyword}: `),
      }));
      onStartDraft(rosterProjectId);
    },
    [onStartDraft, rosterProjectId, setCommandPaletteOpen],
  );
  const rosterEntries = useMemo(
    () =>
      buildRosterEntries({
        mode,
        parsedTerm: parsed.term,
        subagentTelemetryByKey,
        localRosters,
        repoRosters,
      }),
    [localRosters, mode, parsed.term, repoRosters, subagentTelemetryByKey],
  );

  const activeWaveChildIds = useMemo(() => {
    if (mode !== "verbs" || parsed.rosterOnly || activeThreadId === null) return EMPTY_STRING_ARRAY;
    const agents = selectFleetAgentsForThread({
      threadId: activeThreadId,
      telemetryByKey: subagentTelemetryByKey,
      summaries: threadSubagents,
      projection: activeProjection,
    });
    const ids: Array<string> = [];
    for (const agent of agents) {
      if (agent.childThreadId !== null) ids.push(agent.childThreadId);
    }
    return ids;
  }, [
    activeProjection,
    activeThreadId,
    mode,
    parsed.rosterOnly,
    subagentTelemetryByKey,
    threadSubagents,
  ]);
  const activeWaveThreadsById = useFleetChildShells(activeWaveChildIds);

  const activeWaves = useMemo(
    () =>
      buildActiveWaves({
        mode,
        rosterOnly: parsed.rosterOnly,
        activeThreadId,
        subagentTelemetryByKey,
        threadSubagents,
        activeProjection,
        threadsById: activeWaveThreadsById,
      }),
    [
      activeProjection,
      activeThreadId,
      activeWaveThreadsById,
      mode,
      parsed.rosterOnly,
      subagentTelemetryByKey,
      threadSubagents,
    ],
  );

  const waveVerbEntries = useMemo(
    () =>
      buildWaveVerbEntries({
        activeThreadId,
        activeWaves,
        parsedTerm: parsed.term,
        onStopWave: ({ threadId, waveId, subagentIds, durable, label }) => {
          setCommandPaletteOpen(false);
          const store = useCockpitStore.getState();
          void (
            durable
              ? store.stopSubagentWave(threadId, subagentIds, waveId)
              : store.stopSubagentWave(threadId, subagentIds)
          )
            .then((result) => {
              if (result.failed.length > 0) {
                store.setLastError(
                  t("Stopped {stopped} of {count} seats in {wave}.", {
                    stopped: result.stopped.length,
                    count: subagentIds.length,
                    wave: label,
                  }),
                );
              }
            })
            .catch((error: unknown) =>
              store.setLastError(
                t("Could not stop {wave}: {error}", {
                  wave: label,
                  error: error instanceof Error ? error.message : String(error),
                }),
              ),
            );
        },
        onDraftReview: ({ threadId, originalLabel, totalCount }) => {
          setCommandPaletteOpen(false);
          useCockpitStore.getState().updateThreadDraft(threadId, (current) => ({
            ...current,
            text: appendDraftText(
              current.text,
              `Review wave "${originalLabel}": compare the ${totalCount} seat results, flag disagreements and risks, and propose one synthesis.`,
            ),
            updatedAtMs: Date.now(),
          }));
        },
        t,
      }),
    [activeThreadId, activeWaves, parsed.term, setCommandPaletteOpen, t],
  );

  const waveShellThreadIds = useMemo(() => {
    if (mode !== "waves") return EMPTY_STRING_ARRAY;
    const ids: Array<string> = [];
    for (const seat of Object.values(subagentTelemetryByKey)) {
      if (seat.origin !== "root" && seat.waveId !== null) {
        ids.push(seat.owningThreadId);
        if (seat.childThreadId !== null) ids.push(seat.childThreadId);
      }
    }
    return ids;
  }, [mode, subagentTelemetryByKey]);
  const waveShellThreadsById = useFleetChildShells(waveShellThreadIds);

  const waveEntries = useMemo(
    () =>
      buildWaveEntries({
        mode,
        parsedTerm: parsed.term,
        subagentTelemetryByKey,
        threadsById: waveShellThreadsById,
        onSelectWave: (threadId, waveId) => {
          setCommandPaletteOpen(false);
          const store = useCockpitStore.getState();
          store.selectThread(threadId);
          store.setFleetRailOpen(threadId, true);
          store.setSelectedWaveIdForThread(threadId, waveId);
        },
        t,
      }),
    [mode, parsed.term, setCommandPaletteOpen, subagentTelemetryByKey, t, waveShellThreadsById],
  );

  const fileEntries = useMemo(
    () =>
      buildFileEntries({
        mode,
        parsedTerm: parsed.term,
        indexedSeats,
        onInspectSeat: (seat) => inspectSeatAndClose(seat, () => setCommandPaletteOpen(false)),
      }),
    [indexedSeats, mode, parsed.term, setCommandPaletteOpen],
  );

  const sections = useMemo(
    () =>
      buildPaletteSections({
        mode,
        isEmptyQuery,
        hasActiveThread: activeThread !== null,
        quickActions,
        threadActions,
        workspaceEntries,
        filteredActions,
        threadResults,
        seatEntries,
        approvalEntries,
        contextEntries,
        rosterEntries,
        waveVerbEntries,
        waveEntries,
        fileEntries,
        t,
      }),
    [
      activeThread,
      approvalEntries,
      contextEntries,
      fileEntries,
      filteredActions,
      isEmptyQuery,
      mode,
      quickActions,
      rosterEntries,
      seatEntries,
      t,
      threadActions,
      threadResults,
      waveEntries,
      waveVerbEntries,
      workspaceEntries,
    ],
  );

  const allEntries = useMemo(() => sections.flatMap((section) => section.entries), [sections]);

  const effectiveApprovalAnchor =
    mode === "approvals"
      ? resolveApprovalAnchor(approvalAnchor, filterIntentId, approvalEntries)
      : null;
  if (effectiveApprovalAnchor !== approvalAnchor) {
    setApprovalAnchor(effectiveApprovalAnchor);
  }

  const firstEnabledIndex = useMemo(() => findFirstEnabledIndex(allEntries), [allEntries]);

  const activeIndex = useMemo<number | null>(() => {
    if (allEntries.length === 0) return null;
    if (mode === "approvals") {
      const entryId = effectiveApprovalAnchor?.entryId ?? null;
      if (entryId === null) return null;
      const index = approvalEntries.findIndex((entry) => entry.id === entryId);
      return index === -1 ? null : index;
    }
    const bounded = Math.min(selectedIndex, allEntries.length - 1);
    if (!isEntryDisabled(allEntries[bounded]!)) {
      return bounded;
    }
    return firstEnabledIndex;
  }, [
    allEntries,
    approvalEntries,
    effectiveApprovalAnchor,
    firstEnabledIndex,
    mode,
    selectedIndex,
  ]);

  const highlighted = activeIndex === null ? undefined : allEntries[activeIndex];
  const canDecideHighlightedApproval =
    mode === "approvals" &&
    highlighted?.kind === "approval" &&
    highlighted.inline !== null &&
    effectiveApprovalAnchor !== null &&
    !effectiveApprovalAnchor.stale &&
    effectiveApprovalAnchor.entryId === highlighted.id &&
    effectiveApprovalAnchor.payloadKey === highlighted.inline.payloadKey;
  const approvalQueueChanged =
    mode === "approvals" &&
    approvalEntries.length > 0 &&
    activeIndex === null &&
    effectiveApprovalAnchor?.stale === true;

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- keeps keyboard-highlighted palette option scrolled into view inside overflow listbox
  useEffect(() => {
    if (activeIndex === null) return;
    const activeEl = globalThis.document?.getElementById(`${listboxId}-${activeIndex}`);
    activeEl?.scrollIntoView?.({ block: "nearest" });
  }, [activeIndex, listboxId]);

  const armedEntry =
    armedConfirm === null
      ? undefined
      : allEntries.find(
          (entry): entry is QuickActionEntry & { readonly confirm: PaletteConfirmBinding } =>
            entry.kind === "action" && sameConfirmBinding(entry.confirm, armedConfirm),
        );
  // Disarm as soon as the seats or the role holder drift, so a later return must re-arm.
  if (armedConfirm !== null && armedEntry === undefined) {
    setArmedConfirm(null);
  }

  const executeEntry = (entry: PaletteEntry | undefined) => {
    if (!entry || isEntryDisabled(entry)) return;
    if (entry.kind === "action" && entry.confirm !== undefined) {
      if (!sameConfirmBinding(armedConfirm, entry.confirm)) {
        setArmedConfirm(entry.confirm);
        return;
      }
      // A role change checks its live holder in `run`, which arms again when it changed.
      const liveBinding =
        entry.confirm.kind === "stop-wave" ? readLiveStopBinding(entry.confirm) : entry.confirm;
      if (!sameConfirmBinding(liveBinding, entry.confirm)) {
        setArmedConfirm(liveBinding);
        return;
      }
      setArmedConfirm(null);
    }
    if (entry.kind === "thread") {
      if (!isThreadSelectable(entry.threadId)) return;
      selectThread(entry.threadId);
      setCommandPaletteOpen(false);
      return;
    }
    if (entry.kind === "roster") {
      if (entry.prompt !== null) {
        handleDispatchRoster(entry.roster, entry.keyword, entry.prompt);
      } else {
        handlePrefillRosterDraft(entry.keyword);
      }
      return;
    }
    entry.run();
  };

  const respondInline = (entry: ApprovalResultEntry, approve: boolean) => {
    if (entry.inline === null) return;
    const store = useCockpitStore.getState();
    const liveRow = deriveAttentionInbox(store.shell).find((row) => row.key === entry.row.key);
    if (liveRow === undefined) return;
    const verified = resolveInlineApproval(liveRow, [
      selectApprovableRoot(store),
      selectApprovableChild(store),
    ]);
    if (
      verified === null ||
      verified.threadId !== entry.inline.threadId ||
      verified.requestId !== entry.inline.requestId ||
      verified.payloadKey !== entry.inline.payloadKey
    ) {
      return;
    }
    void submitApprovalOnce(inlineSubmissionKey(verified), () =>
      dispatchCommand({
        type: "runtime-request.respond",
        commandId: newClientId("cmd"),
        threadId: verified.threadId,
        requestId: verified.requestId,
        decision: approve ? "accept" : "decline",
      }).catch((error: unknown) =>
        useCockpitStore.getState().setLastError(
          approve
            ? t("Could not approve request: {error}", {
                error: error instanceof Error ? error.message : String(error),
              })
            : t("Could not deny request: {error}", {
                error: error instanceof Error ? error.message : String(error),
              }),
        ),
      ),
    );
  };

  const anchorApprovalEntry = (entry: ApprovalResultEntry) => {
    setApprovalAnchor({
      intentId: filterIntentId,
      entryId: entry.id,
      payloadKey: entry.inline?.payloadKey ?? null,
      stale: false,
    });
  };

  const selectEntryAt = (flatIndex: number, entry: PaletteEntry) => {
    setSelectedIndex(flatIndex);
    if (mode === "approvals" && entry.kind === "approval") {
      anchorApprovalEntry(entry);
    }
  };

  const markApprovalPress = (entry: ApprovalResultEntry, approve: boolean) => {
    if (entry.inline === null) return;
    pressedApprovalRef.current = {
      entryId: entry.id,
      payloadKey: entry.inline.payloadKey,
      approve,
    };
  };

  const handleApprovalControlFocus = (
    flatIndex: number,
    entry: ApprovalResultEntry,
    approve?: boolean,
  ) => {
    if (
      pressedApprovalRef.current !== null &&
      (pressedApprovalRef.current.entryId !== entry.id ||
        pressedApprovalRef.current.approve !== approve)
    ) {
      pressedApprovalRef.current = null;
    }
    selectEntryAt(flatIndex, entry);
  };

  const handleApprovalButtonClick = (entry: ApprovalResultEntry, approve: boolean) => {
    const pressed = pressedApprovalRef.current;
    pressedApprovalRef.current = null;
    if (
      pressed !== null &&
      (pressed.entryId !== entry.id ||
        pressed.payloadKey !== entry.inline?.payloadKey ||
        pressed.approve !== approve)
    ) {
      return;
    }
    respondInline(entry, approve);
  };

  const changeQuery = (nextValue: string) => {
    const current = activePaletteRosterSessions.get(paletteInstanceId);
    if (current !== undefined) activePaletteRosterSessions.set(paletteInstanceId, current + 1);
    pressedApprovalRef.current = null;
    setQuery(nextValue);
    setSelectedIndex(0);
    setFilterIntentId((n) => n + 1);
    setArmedConfirm(null);
    setRosterLaunch(null);
  };

  const applyVerbHint = (insert: string) => {
    changeQuery(insert);
    inputRef.current?.focus();
  };

  const cancelArmedConfirm = useCallback(() => {
    setArmedConfirm(null);
    inputRef.current?.focus();
  }, []);
  const confirmationArmed = armedEntry !== undefined;
  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- exposes confirmation dismissal to App's capture-phase Escape arbiter
  useLayoutEffect(() => {
    if (disarmRef === undefined || !confirmationArmed) return;
    disarmRef.current = cancelArmedConfirm;
    return () => {
      disarmRef.current = null;
    };
  }, [cancelArmedConfirm, confirmationArmed, disarmRef]);

  const moveSelection = (delta: 1 | -1) => {
    if (allEntries.length === 0) return;
    pressedApprovalRef.current = null;
    setArmedConfirm(null);
    if (mode === "approvals") {
      setApprovalAnchor((current) => {
        const resolved = resolveApprovalAnchor(current, filterIntentId, approvalEntries);
        const currentIdx =
          resolved.entryId === null
            ? -1
            : approvalEntries.findIndex((entry) => entry.id === resolved.entryId);
        const nextIndex =
          currentIdx === -1
            ? delta === 1
              ? 0
              : approvalEntries.length - 1
            : (currentIdx + delta + approvalEntries.length) % approvalEntries.length;
        const nextEntry = approvalEntries[nextIndex];
        if (!nextEntry) return resolved;
        return {
          intentId: filterIntentId,
          entryId: nextEntry.id,
          payloadKey: nextEntry.inline?.payloadKey ?? null,
          stale: false,
        };
      });
      return;
    }
    setSelectedIndex((prev) => {
      const bounded = Math.min(prev, allEntries.length - 1);
      const start = isEntryDisabled(allEntries[bounded]!) ? firstEnabledIndex : bounded;
      for (let step = 1; step <= allEntries.length; step += 1) {
        const candidate = (start + delta * step + allEntries.length) % allEntries.length;
        if (!isEntryDisabled(allEntries[candidate]!)) {
          return candidate;
        }
      }
      return start;
    });
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (isImeKeyEvent(event)) return;
    if (event.key === "Tab") {
      handleModalFocusTrap(event, dialogRef.current);
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      if (armedEntry !== undefined) {
        cancelArmedConfirm();
        return;
      }
      setCommandPaletteOpen(false);
      return;
    }
    const command = workspaceCommand(event);
    const store = useCockpitStore.getState();
    const lens = shortcutLens(command, event, store.activeLens);
    if (lens) {
      event.preventDefault();
      event.stopPropagation();
      if (event.repeat) return;
      setCommandPaletteOpen(false);
      store.setActiveLens(lens);
      return;
    }
    if (command === "focus" && workspaceActions && hasActiveThread) {
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) {
        setCommandPaletteOpen(false);
        workspaceActions.toggleFocus();
      }
      return;
    }
    const approve = command === "approve";
    if (approve || command === "deny") {
      const entry = highlighted;
      const active = globalThis.document?.activeElement ?? null;
      const hasFocusedApprovalControl =
        approvalRowIdFrom(event.target) !== null ||
        (active instanceof Element &&
          dialogRef.current?.contains(active) === true &&
          approvalRowIdFrom(active) !== null);
      const hasInlineApproval =
        mode === "approvals" &&
        (effectiveApprovalAnchor?.stale === true ||
          approvalEntries.some((candidate) => candidate.inline !== null));
      if (
        (entry?.kind === "approval" && entry.inline !== null) ||
        hasFocusedApprovalControl ||
        hasInlineApproval
      ) {
        event.preventDefault();
        event.stopPropagation();
        if (
          !event.repeat &&
          canDecideHighlightedApproval &&
          entry?.kind === "approval" &&
          entry.inline !== null &&
          approvalShortcutTargetMatches(event, entry.id, inputRef.current, dialogRef.current)
        ) {
          respondInline(entry, approve);
        }
        return;
      }
    }
    // Bare j/k are query text in the search input; they navigate only from other palette controls.
    if (
      (event.key === "j" || event.key === "k") &&
      event.target !== inputRef.current &&
      !event.altKey &&
      !event.ctrlKey &&
      !event.metaKey
    ) {
      event.preventDefault();
      moveSelection(event.key === "j" ? 1 : -1);
      return;
    }
    if (event.key === "ArrowDown") {
      event.preventDefault();
      moveSelection(1);
      if (globalThis.document?.activeElement !== inputRef.current) inputRef.current?.focus();
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      moveSelection(-1);
      if (globalThis.document?.activeElement !== inputRef.current) inputRef.current?.focus();
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      const entry = highlighted;
      if (event.repeat) return;
      if (event.altKey !== event.ctrlKey && !event.metaKey && !event.shiftKey && hasAltRun(entry)) {
        entry.altRun();
        return;
      }
      const besideTarget = event.shiftKey && !event.altKey ? besideTargetOf(entry) : null;
      if (besideTarget !== null) {
        openBeside(besideTarget);
        return;
      }
      executeEntry(entry);
    }
  };

  const renderStamp = (stamp: SeatStamp) => (
    <span className="hud-stamp ghost-cmd-stamp" data-tone={stamp.tone}>
      {stamp.label}
    </span>
  );

  const renderActionRow = (action: QuickActionEntry, flatIndex: number) => {
    const isActive = flatIndex === activeIndex && !action.disabled;
    return (
      <button
        key={action.id}
        id={`${listboxId}-${flatIndex}`}
        type="button"
        tabIndex={-1}
        role="option"
        aria-selected={isActive}
        aria-disabled={action.disabled || undefined}
        aria-keyshortcuts={besideTargetOf(action) === null ? undefined : "Shift+Enter"}
        disabled={action.disabled}
        onMouseEnter={() => {
          if (!action.disabled) setSelectedIndex(flatIndex);
        }}
        onClick={() => executeEntry(action)}
        className={`flex w-full items-center justify-between gap-2 rounded-[var(--radius-control)] px-2.5 py-1.5 text-left text-xs transition-colors ${
          action.disabled
            ? "cursor-not-allowed text-[var(--ink-muted)] opacity-55"
            : isActive
              ? "cursor-pointer bg-[var(--surface-active)] text-[var(--ink-primary)]"
              : "cursor-pointer text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
        }`}
      >
        <span className="flex min-w-0 items-center gap-2">
          {renderActionIcon(action.icon)}
          <span className="truncate font-medium">{action.label}</span>
        </span>
        <span className="flex shrink-0 items-center gap-1.5">
          {sameConfirmBinding(armedConfirm, action.confirm)
            ? renderStamp({
                label: t("CONFIRM"),
                tone: action.confirm?.kind === "stop-wave" ? "critical" : "warn",
              })
            : null}
          {action.detail ? (
            <span
              title={action.detail}
              className="max-w-[120px] truncate text-2xs text-[var(--ink-muted)]"
            >
              {action.detail}
            </span>
          ) : null}
          {action.disabled && action.disabledReason ? (
            <span className="rounded-[var(--radius-chip)] bg-[var(--surface-subtle)] px-1.5 py-0.5 text-2xs text-[var(--ink-muted)]">
              {action.disabledReason}
            </span>
          ) : null}
          {action.shortcut ? <kbd className="cockpit-kbd shrink-0">{action.shortcut}</kbd> : null}
        </span>
      </button>
    );
  };

  const renderThreadRow = (entry: ThreadResultEntry, flatIndex: number) => {
    const isActive = flatIndex === activeIndex;
    const isCurrent = entry.threadId === activeThreadId;
    const badgeClass = isActive
      ? "bg-[var(--surface-kbd)] text-[var(--ink-secondary)]"
      : "bg-[var(--surface-chip)] text-[var(--ink-secondary)]";
    const beside = besideTargetOf(entry) !== null;
    const option = (
      <button
        key={entry.id}
        id={`${listboxId}-${flatIndex}`}
        type="button"
        tabIndex={-1}
        role="option"
        aria-selected={isActive}
        aria-keyshortcuts={beside ? "Shift+Enter" : undefined}
        onMouseEnter={() => setSelectedIndex(flatIndex)}
        onClick={() => executeEntry(entry)}
        className={`flex w-full cursor-pointer flex-col gap-0.5 rounded-[var(--radius-control)] px-2.5 py-1.5 text-left transition-colors ${
          isActive
            ? "bg-[var(--surface-active)] text-[var(--ink-primary)]"
            : "text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
        }`}
      >
        <div className="flex items-center justify-between gap-2 text-xs">
          <span className="flex min-w-0 items-center gap-2">
            <ProjectFavicon
              project={entry.project}
              title={entry.projectTitle ?? t("Scratch")}
              size="xs"
            />
            <span className="truncate font-medium text-[var(--ink-primary)]">{entry.title}</span>
            {entry.chiefOfStaffScope === null
              ? null
              : renderStamp(chiefStamp(entry.chiefOfStaffScope, t))}
            {isCurrent ? (
              <span
                className={`shrink-0 rounded-[var(--radius-chip)] px-1.5 py-0.5 text-2xs font-medium ${badgeClass}`}
              >
                {t("current")}
              </span>
            ) : null}
          </span>
          <span className="flex shrink-0 items-center gap-1.5 text-2xs">
            {entry.projectTitle ? (
              <span
                className={`max-w-[120px] truncate rounded-[var(--radius-chip)] px-1.5 py-0.5 ${badgeClass}`}
              >
                {entry.projectTitle}
              </span>
            ) : null}
            <span className={`rounded-[var(--radius-chip)] px-1.5 py-0.5 ${badgeClass}`}>
              {entry.settled ? t("settled") : t("active")}
            </span>
          </span>
        </div>
        {entry.snippet ? (
          <p className="truncate pl-5.5 text-2xs text-[var(--ink-muted)]">{entry.snippet}</p>
        ) : entry.branch ? (
          <p className="truncate pl-5.5 font-mono text-2xs text-[var(--ink-muted)]">
            {entry.branch}
          </p>
        ) : null}
      </button>
    );
    if (!beside) return option;
    // The secondary action sits beside the option, never inside it: an option may not own controls.
    return (
      <div key={entry.id} role="none" className="ghost-cmd-approval">
        {option}
        <span className="ghost-cmd-approval-acts">
          <button
            type="button"
            className="ghost-cmd-act"
            aria-label={t("Open {title} beside", { title: entry.title })}
            aria-keyshortcuts="Shift+Enter"
            onMouseEnter={() => setSelectedIndex(flatIndex)}
            onKeyDown={(event) => {
              if (event.key === "Enter" || event.key === " ") event.stopPropagation();
            }}
            onClick={() => openBeside(entry.threadId)}
          >
            <PanelRightOpen className="h-3 w-3" aria-hidden="true" />
            <kbd className="ghost-cmd-act-key">[ Shift+Enter ]</kbd> {t("Open beside")}
          </button>
        </span>
      </div>
    );
  };

  const operatorOptionProps = (entry: OperatorEntry, flatIndex: number) => {
    const isActive = flatIndex === activeIndex;
    return {
      id: `${listboxId}-${flatIndex}`,
      role: "option",
      "aria-selected": isActive,
      "data-palette-kind": entry.kind,
      onMouseEnter: () => selectEntryAt(flatIndex, entry),
      onClick: () => executeEntry(entry),
      className: `${ROW_BASE_CLASS} ${isActive ? ROW_ACTIVE_CLASS : ROW_IDLE_CLASS}`,
    } as const;
  };

  const renderSeatRow = (entry: SeatResultEntry, flatIndex: number) => {
    const { seat } = entry;
    const subline = [
      entry.threadTitle,
      seat.rosterName ?? seat.role,
      seat.currentActivityLabel ?? seat.latestSnippet,
    ]
      .filter((part): part is string => typeof part === "string" && part.trim().length > 0)
      .join(" · ");
    return (
      <button key={entry.id} type="button" tabIndex={-1} {...operatorOptionProps(entry, flatIndex)}>
        <span className="ghost-cmd-line">
          <span className="ghost-cmd-cluster">
            <ProviderIcon provider={seat.providerDriver ?? seat.providerInstanceId} size={14} />
            <span className="truncate font-medium text-[var(--ink-primary)]">{entry.title}</span>
            {renderStamp(entry.stamp)}
          </span>
          <span className="ghost-cmd-meta">
            <NeuralTapeSpark
              samples={neuralTapeBySeatKey[seat.key] ?? EMPTY_TAPE}
              stalled={entry.flatline}
              width={56}
              height={12}
              ariaLabel={t("{title} activity tape", { title: entry.title })}
            />
            {entry.tokens === null ? null : <span>{formatCompactTokens(entry.tokens)} tok</span>}
            <ElapsedTimer
              startedAtMs={seat.startedAtMs}
              completedAtMs={seat.completedAtMs}
              format="compact"
            />
          </span>
        </span>
        {subline.length > 0 ? <span className="ghost-cmd-sub">{subline}</span> : null}
      </button>
    );
  };

  const renderApprovalRow = (entry: ApprovalResultEntry, flatIndex: number) => {
    const { inline } = entry;
    const busy = inline !== null && submissions[inlineSubmissionKey(inline)]?.busy === true;
    const stopKeys = (event: KeyboardEvent<HTMLButtonElement>) => {
      if (event.key === "Enter" || event.key === " ") event.stopPropagation();
    };
    const props = operatorOptionProps(entry, flatIndex);
    // Inline actions sit beside the option, never inside it: an option may not own controls.
    return (
      <div
        key={entry.id}
        role="none"
        className="ghost-cmd-approval"
        data-approval-entry-id={entry.id}
      >
        <button
          type="button"
          tabIndex={-1}
          {...props}
          onFocus={() => handleApprovalControlFocus(flatIndex, entry)}
          className={`${props.className} ghost-cmd-hazard`}
          data-tone={entry.critical ? "critical" : undefined}
          aria-keyshortcuts={
            inline === null ? undefined : "Control+Shift+A Control+Shift+D Alt+Y Alt+D"
          }
        >
          <span className="ghost-cmd-line">
            <span className="ghost-cmd-cluster">
              {renderStamp({ label: entry.kindLabel, tone: entry.critical ? "critical" : "warn" })}
              <span className="truncate font-medium text-[var(--ink-primary)]">{entry.label}</span>
            </span>
            {inline === null ? (
              <span className="ghost-cmd-meta">
                {renderStamp({ label: t("TRIAGE"), tone: "muted" })}
              </span>
            ) : null}
          </span>
          <span className="ghost-cmd-sub">
            {entry.projectTitle
              ? `${entry.projectTitle} · ${entry.threadTitle}`
              : entry.threadTitle}
          </span>
        </button>
        {inline === null ? null : (
          <span key={inline.payloadKey} className="ghost-cmd-approval-acts">
            <button
              type="button"
              className="ghost-cmd-act"
              data-tone="approve"
              disabled={busy}
              aria-label={t("Approve {label}", { label: entry.label })}
              aria-keyshortcuts="Control+Shift+A Alt+Y"
              onMouseEnter={() => selectEntryAt(flatIndex, entry)}
              onMouseDown={() => markApprovalPress(entry, true)}
              onFocus={() => handleApprovalControlFocus(flatIndex, entry, true)}
              onKeyDown={stopKeys}
              onClick={() => handleApprovalButtonClick(entry, true)}
            >
              <kbd className="ghost-cmd-act-key">[ {SHORTCUT.approve} ]</kbd> {t("Approve")}
            </button>
            <button
              type="button"
              className="ghost-cmd-act"
              data-tone="deny"
              disabled={busy}
              aria-label={t("Deny {label}", { label: entry.label })}
              aria-keyshortcuts="Control+Shift+D Alt+D"
              onMouseEnter={() => selectEntryAt(flatIndex, entry)}
              onMouseDown={() => markApprovalPress(entry, false)}
              onFocus={() => handleApprovalControlFocus(flatIndex, entry, false)}
              onKeyDown={stopKeys}
              onClick={() => handleApprovalButtonClick(entry, false)}
            >
              <kbd className="ghost-cmd-act-key">[ {SHORTCUT.deny} ]</kbd> {t("Deny")}
            </button>
          </span>
        )}
      </div>
    );
  };

  const renderContextRow = (entry: ContextResultEntry, flatIndex: number) => (
    <button key={entry.id} type="button" tabIndex={-1} {...operatorOptionProps(entry, flatIndex)}>
      <span className="ghost-cmd-line">
        <span className="ghost-cmd-cluster">
          <span className="hud-index">{String(entry.rank).padStart(2, "0")}</span>
          <span className="truncate font-medium text-[var(--ink-primary)]">{entry.title}</span>
          {entry.isSeat ? renderStamp({ label: t("SEAT"), tone: "working" }) : null}
        </span>
        <span className="ghost-cmd-meta">
          <HudLedMeter
            percent={entry.percent}
            cachedPercent={entry.cachedPercent}
            thresholdPercent={entry.thresholdPercent}
            segments={10}
            tone={resolveQuotaTone(entry.percent)}
            width={72}
            height={8}
            ariaLabel={t("{title} context {percent}%", {
              title: entry.title,
              percent: Math.round(entry.percent),
            })}
          />
          <span className="ghost-cmd-readout">
            {formatCompactTokens(entry.usedTokens)}/{formatCompactTokens(entry.maxTokens)}
          </span>
          <span>{Math.round(entry.percent)}%</span>
        </span>
      </span>
    </button>
  );

  const renderRosterRow = (entry: RosterResultEntry, flatIndex: number) => {
    const seats = rosterSeatCount(entry.roster);
    return (
      <button key={entry.id} type="button" tabIndex={-1} {...operatorOptionProps(entry, flatIndex)}>
        <span className="ghost-cmd-line">
          <span className="ghost-cmd-cluster">
            <Users className={ICON_CLASS} />
            <span className="truncate font-medium text-[var(--ink-primary)]">
              {entry.prompt === null
                ? entry.roster.name
                : t("Dispatch {roster}", { roster: entry.roster.name })}
            </span>
            {entry.recent ? renderStamp({ label: t("RECENT"), tone: "cyan" }) : null}
            {renderStamp({
              label: entry.source === "repo" ? t("REPO") : t("SAVED"),
              tone: entry.source === "repo" ? "brand" : "muted",
            })}
          </span>
          <span className="ghost-cmd-meta">
            <span>
              {seats === 1
                ? t("{count} seat", { count: seats })
                : t("{count} seats", { count: seats })}
            </span>
            {entry.roster.keywords.slice(0, 3).map((keyword) => (
              <span key={keyword} className="hud-stamp ghost-cmd-stamp" data-tone="working">
                {keyword}
              </span>
            ))}
          </span>
        </span>
        <span className="ghost-cmd-sub">
          {entry.prompt === null
            ? t("Start a mission draft with {keyword}:", {
                keyword: entry.roster.keywords[0] ?? "",
              })
            : `${entry.roster.keywords[0]}: ${entry.prompt}`}
        </span>
      </button>
    );
  };

  const renderFileRow = (entry: FileResultEntry, flatIndex: number) => {
    const { dir, base } = splitPath(entry.path);
    return (
      <button key={entry.id} type="button" tabIndex={-1} {...operatorOptionProps(entry, flatIndex)}>
        <span className="ghost-cmd-line">
          <span className="ghost-cmd-cluster">
            <FileCode2 className={ICON_CLASS} />
            <span className="ghost-cmd-path" title={entry.path}>
              <span className="ghost-cmd-path-dir">{dir}</span>
              {base}
            </span>
          </span>
          <span className="ghost-cmd-meta">
            {entry.collision ? renderStamp({ label: t("COLLISION"), tone: "critical" }) : null}
            {renderStamp({ label: workingSetOpLabel(entry.op, t), tone: "muted" })}
          </span>
        </span>
        <span className="ghost-cmd-sub">{entry.seatTitles.join(" · ")}</span>
      </button>
    );
  };

  const renderWaveRow = (entry: WaveResultEntry, flatIndex: number) => (
    <button key={entry.id} type="button" tabIndex={-1} {...operatorOptionProps(entry, flatIndex)}>
      <span className="ghost-cmd-line">
        <span className="ghost-cmd-cluster">
          <Waves className={ICON_CLASS} />
          <span className="truncate font-medium text-[var(--ink-primary)]">{entry.label}</span>
          {entry.needsYouCount > 0
            ? renderStamp({
                label: t("GATE {count}", { count: entry.needsYouCount }),
                tone: "warn",
              })
            : null}
        </span>
        <span className="ghost-cmd-meta">
          <span className="ghost-cmd-readout">
            {entry.activeCount}/{entry.totalCount}
          </span>
          <span>{t("live")}</span>
        </span>
      </span>
      <span className="ghost-cmd-sub">{entry.threadTitle}</span>
    </button>
  );

  const renderEntry = (entry: PaletteEntry, flatIndex: number) => {
    switch (entry.kind) {
      case "action":
        return renderActionRow(entry, flatIndex);
      case "thread":
        return renderThreadRow(entry, flatIndex);
      case "seat":
        return renderSeatRow(entry, flatIndex);
      case "approval":
        return renderApprovalRow(entry, flatIndex);
      case "context":
        return renderContextRow(entry, flatIndex);
      case "roster":
        return renderRosterRow(entry, flatIndex);
      case "file":
        return renderFileRow(entry, flatIndex);
      case "wave":
        return renderWaveRow(entry, flatIndex);
    }
  };

  const modeStamp =
    mode === "default" ? { ...MODE_STAMPS.default, label: t("READY") } : MODE_STAMPS[mode];
  const activeModeScope = mode === "default" ? "all" : mode === "verbs" ? "actions" : mode;
  const activeModeLabel = scopeBreadcrumbLabel(activeModeScope, t);
  const highlightedScope = mode === "default" ? resolveEntryScope(highlighted) : null;
  const highlightedScopeLabel =
    highlightedScope === null ? null : scopeBreadcrumbLabel(highlightedScope, t);
  const highlightedPreview = buildHighlightedPreview({
    entry: highlighted,
    activeThreadTitle: activeThread?.title ?? null,
    activeThreadBranch: activeThread?.branch ?? null,
    activeThreadCwd,
    canBeside: besideTargetOf(highlighted) !== null,
    t,
  });

  return (
    <div
      className="fixed inset-0 z-[var(--z-modal)] flex items-start justify-center bg-[var(--surface-scrim)] px-4 pt-[12vh]"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) {
          setCommandPaletteOpen(false);
        }
      }}
      onKeyDown={handleKeyDown}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label={t("Command palette")}
        data-palette-mode={mode}
        className="ghost-cmd hud-chamfer hud-rim-dual w-full max-w-xl overflow-hidden rounded-[var(--radius-shell)] border border-[var(--hairline-strong)] bg-[var(--surface-popover)] shadow-[var(--shadow-dialog)]"
      >
        <div className="ghost-cmd-eyebrow">
          <div
            className="ghost-cmd-breadcrumb"
            data-palette-breadcrumb="true"
            data-active-scope={highlightedScope ?? activeModeScope}
          >
            <span className="ghost-cmd-brand">
              GHOST<span className="ghost-cmd-brand-sep">{"//"}</span>CMD
            </span>
            <span className="ghost-cmd-crumb-sep" aria-hidden="true">
              ·
            </span>
            {mode === "default" ? (
              <span className="ghost-cmd-crumb-root">{t("COMMAND")}</span>
            ) : (
              <button
                type="button"
                tabIndex={-1}
                onClick={() => applyVerbHint("")}
                aria-label={t("Reset filter to all")}
                className="ghost-cmd-crumb-reset"
              >
                {t("COMMAND")}
              </button>
            )}
            <span className="ghost-cmd-crumb-sep" aria-hidden="true">
              {"//"}
            </span>
            <span className="ghost-cmd-crumb-mode">{activeModeLabel}</span>
            {highlightedScopeLabel !== null ? (
              <>
                <span className="ghost-cmd-crumb-sep" aria-hidden="true">
                  &rsaquo;
                </span>
                <span className="ghost-cmd-crumb-scope">{highlightedScopeLabel}</span>
              </>
            ) : null}
          </div>
          {renderStamp(modeStamp)}
        </div>
        <div className="flex items-center gap-2 border-b border-[var(--hairline-subtle)] px-3.5 py-2.5 transition-colors focus-within:border-[var(--ring-focus)]">
          <Search className="h-4 w-4 shrink-0 text-[var(--ink-muted)]" />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(event) => changeQuery(event.target.value)}
            placeholder={t("Search fleet, threads, or spawn wave...")}
            aria-label={t("Search commands and threads")}
            role="combobox"
            aria-expanded={allEntries.length > 0}
            aria-controls={listboxId}
            aria-autocomplete="list"
            aria-activedescendant={
              activeIndex !== null && allEntries.length > 0
                ? `${listboxId}-${activeIndex}`
                : undefined
            }
            className="min-w-0 flex-1 bg-transparent text-sm text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:outline-none"
          />
          {searching ? (
            <span className="shrink-0 font-mono text-2xs text-[var(--ink-muted)]">
              {t("searching...")}
            </span>
          ) : null}
          <kbd className="cockpit-kbd shrink-0">Esc</kbd>
        </div>

        <div className="ghost-cmd-hints" aria-label={t("Verb prefixes")}>
          {VERB_HINTS.map((hint) => (
            <button
              key={hint.insert}
              type="button"
              tabIndex={-1}
              className="ghost-cmd-hint"
              data-active={mode === hint.mode ? "true" : undefined}
              aria-label={t("Filter by {prefix}", { prefix: `${hint.sigil}${hint.verb}` })}
              onKeyDown={(event) => {
                if (event.key === "Enter" || event.key === " ") event.stopPropagation();
              }}
              onClick={() => applyVerbHint(hint.insert)}
            >
              {hint.sigil ? <span>{hint.sigil}</span> : null}
              <span className="ghost-cmd-hint-verb">{hint.verb}</span>
            </button>
          ))}
        </div>

        {approvalQueueChanged ? (
          <div role="status" className="ghost-cmd-notice">
            <AlertTriangle
              className="h-3.5 w-3.5 shrink-0 text-[var(--status-needs-you)]"
              aria-hidden="true"
            />
            <span className="ghost-cmd-notice-copy">
              {t("Approval list changed. Navigate to select a request before deciding.")}
            </span>
          </div>
        ) : null}

        {armedEntry ? (
          <div
            role="alert"
            className="ghost-cmd-notice"
            data-tone={armedEntry.confirm.kind === "stop-wave" ? "critical" : undefined}
          >
            {armedEntry.confirm.kind === "stop-wave" ? (
              <OctagonX className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            ) : (
              <Crown
                className="h-3.5 w-3.5 shrink-0 text-[var(--status-needs-you)]"
                aria-hidden="true"
              />
            )}
            <span className="ghost-cmd-notice-copy">{confirmQuestion(armedEntry.confirm, t)}</span>
            <button
              type="button"
              className="ghost-cmd-act"
              onKeyDown={(event) => {
                if (event.key === "Enter" || event.key === " ") event.stopPropagation();
              }}
              onClick={cancelArmedConfirm}
            >
              {t("Cancel")}
            </button>
            <button
              type="button"
              className="ghost-cmd-act"
              data-tone={armedEntry.confirm.kind === "stop-wave" ? "deny" : "approve"}
              onKeyDown={(event) => {
                if (event.key === "Enter" || event.key === " ") event.stopPropagation();
              }}
              onClick={() => executeEntry(armedEntry)}
            >
              {armedEntry.confirm.kind === "replace-chief"
                ? t("Replace holder")
                : armedEntry.confirm.seatCount === 1
                  ? t("Stop {count} seat", { count: armedEntry.confirm.seatCount })
                  : t("Stop {count} seats", { count: armedEntry.confirm.seatCount })}
            </button>
          </div>
        ) : null}

        {rosterLaunch?.status === "launching" ? (
          <div role="status" className="ghost-cmd-notice" data-tone="working">
            <span className="ghost-cmd-notice-copy">
              {t("Launching {roster} mission...", { roster: rosterLaunch.rosterName })}
            </span>
          </div>
        ) : rosterLaunch?.status === "failed" ? (
          <div role="alert" className="ghost-cmd-notice" data-tone="critical">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span className="ghost-cmd-notice-copy">{rosterLaunch.message}</span>
          </div>
        ) : null}

        {activeRemoteError ? (
          <div
            role="alert"
            className="flex items-center gap-2 border-b border-[var(--status-failed)]/35 bg-[var(--status-failed-surface)] px-3.5 py-1.5 text-2xs text-[var(--status-failed)]"
          >
            <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
            <span className="min-w-0 truncate">
              {t("Remote thread search failed: {error}", { error: activeRemoteError })}
            </span>
          </div>
        ) : null}

        {continueSearch ? (
          <button
            type="button"
            disabled={searching}
            onKeyDown={(event) => {
              if (event.key === "Enter") event.stopPropagation();
            }}
            onClick={() => {
              continueSearch();
              inputRef.current?.focus();
            }}
            className="w-full cursor-pointer px-3 py-2 text-xs text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)]"
          >
            {activeRemoteError ? t("Retry search") : t("Continue search")}
          </button>
        ) : null}

        <div
          id={listboxId}
          role="listbox"
          aria-label={t("Command palette results")}
          className="max-h-[55vh] overflow-x-hidden overflow-y-auto p-1.5"
        >
          {allEntries.length === 0 ? (
            <div className="px-3 py-6 text-center text-xs text-[var(--ink-muted)]">
              {searching
                ? t("Searching threads...")
                : continueSearch
                  ? t("Search incomplete.")
                  : emptyModeCopy(mode, t)}
            </div>
          ) : (
            <div className="space-y-2.5">
              {sections.map((section) => (
                <div key={section.label} role="group" aria-label={section.label}>
                  <div className="px-2 py-1 text-2xs font-medium tracking-wider text-[var(--ink-muted)] uppercase">
                    {section.label}
                  </div>
                  <div className="space-y-0.5">
                    {section.entries.map((entry, index) =>
                      renderEntry(entry, section.offset + index),
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        <div
          className="ghost-cmd-preview"
          data-palette-preview="true"
          data-preview-kind={highlighted?.kind ?? "empty"}
        >
          {highlightedPreview !== null ? (
            <>
              <span className="ghost-cmd-preview-main">
                {renderStamp(highlightedPreview.stamp)}
                <span className="ghost-cmd-preview-copy" title={highlightedPreview.detail}>
                  {highlightedPreview.detail}
                </span>
              </span>
              {highlightedPreview.shortcut !== null ? (
                <kbd className="cockpit-kbd shrink-0">{highlightedPreview.shortcut}</kbd>
              ) : null}
            </>
          ) : (
            <span className="ghost-cmd-preview-empty">
              {t("Type to filter commands, threads, or use a prefix")}
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--hairline-subtle)] bg-[var(--surface-panel)] px-3.5 py-2 text-2xs text-[var(--ink-muted)]">
          <span className="inline-flex flex-wrap items-center gap-2">
            <Command className="h-3 w-3 shrink-0" />
            <span className="inline-flex items-center gap-1">
              <kbd className="cockpit-kbd">↑↓</kbd>
              <span>{t("Navigate")}</span>
            </span>
            <span className="inline-flex items-center gap-1">
              <kbd className="cockpit-kbd">Enter</kbd>
              <span>{t("Run")}</span>
            </span>
            {canDecideHighlightedApproval ? (
              <span className="inline-flex items-center gap-1">
                <kbd className="cockpit-kbd">{SHORTCUT.approve}</kbd>
                <kbd className="cockpit-kbd">{SHORTCUT.deny}</kbd>
                <span>{t("Approve / Deny")}</span>
              </span>
            ) : null}
            {hasAltRun(highlighted) ? (
              <span className="inline-flex items-center gap-1">
                <kbd className="cockpit-kbd">Ctrl+Enter</kbd>
                <span>{t("Worktree")}</span>
              </span>
            ) : null}
            {besideTargetOf(highlighted) !== null ? (
              <span className="inline-flex items-center gap-1">
                <kbd className="cockpit-kbd">Shift+Enter</kbd>
                <span>{t("Open beside")}</span>
              </span>
            ) : null}
            <span className="inline-flex items-center gap-1">
              <kbd className="cockpit-kbd">Esc</kbd>
              <span>{t("Close")}</span>
            </span>
          </span>
          <span className="tabular-nums font-mono">
            {t("{count} items", { count: allEntries.length })}
          </span>
        </div>
      </div>
    </div>
  );
}
