import { workspaceCommand, shortcutLens, SHORTCUT } from "../state/workspaceShortcuts.ts";
import type {
  WireOrchestrationProjectShell,
  WireOrchestrationV2ApprovalRequestTurnItem,
  WireOrchestrationV2SubagentSummary,
  WireOrchestrationV2ThreadLaunchWorkspaceStrategy,
  WireOrchestrationV2ThreadProjection,
  WireOrchestrationV2ThreadShell,
  WireProviderApprovalDecision,
  WireSubagentTelemetryEntry,
  WireSubagentWorkingSetEntry,
  WireTeamRoster,
} from "@hobotnica/contracts/cockpitWireTypes";
import { resolveRosters } from "@hobotnica/shared/rosterMatch";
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
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";

import { sourceText, useT, type Translator } from "../i18n/index.ts";
import "../styles/cyber-hud.css";
import "../styles/hud-palette.css";
import "../styles/kbd.css";
import { deriveAttentionInbox, type AttentionInboxRow } from "../state/attentionInbox.ts";
import {
  formatCompactTokens,
  newClientId,
  resolvePreferredEditor,
} from "../state/cockpitHelpers.ts";
import { useThreadSearch } from "./useThreadSearch.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import { resolveCouncilSeatKeys } from "../state/store/uiSlice.ts";
import {
  groupFleetAgentsByWave,
  selectFleetAgentsForThread,
  type FleetWaveGroup,
} from "../state/fleetReducer.ts";
import { deriveWaveDisplayLabel } from "../state/fleetWaveLabel.ts";
import { handleModalFocusTrap, useRestoreFocus } from "../state/modalFocusTrap.ts";
import { pickDefaultModelSelection } from "../state/modelSelection.ts";
import type { NeuralTape } from "../state/neuralTape.ts";
import { resolveEffectiveDefaultRuntimeMode } from "../state/providerOptions.ts";
import { isListedOrchestratorThread, isThreadSettled } from "../state/shellReducer.ts";
import { NEW_THREAD_DRAFT_KEY } from "../state/store/pendingLaunch.ts";
import type { InspectedChildTarget } from "../state/store/types.ts";
import { rosterSeatCount } from "../state/teamRosters.ts";
import {
  formatSeatWaitState,
  resolveSeatWaitState,
  type SeatWaitState,
} from "../state/triageBlastRadius.ts";
import {
  selectContextWindowUsage,
  selectVisibleStickyTodoPlan,
  type ThreadContextWindowUsage,
} from "../state/threadSync.ts";
import { toggleFleetPanel, toggleThreadLibrary } from "../state/workspaceCommands.ts";
import { ElapsedTimer } from "./ElapsedTimer.tsx";
import { ProjectFavicon } from "./ProjectFavicon.tsx";
import { ProviderIcon } from "./ProviderIcons.tsx";
import { HudLedMeter, NeuralTapeSpark, resolveQuotaTone } from "./synaptic/SynapticMeters.tsx";

const SEARCH_DEBOUNCE_MS = 150;
const EMPTY_QUERY_PRIMARY_ACTION_COUNT = 6;
const EMPTY_QUERY_SEAT_LIMIT = 4;
const FUZZY_SEAT_LIMIT = 6;
const SEAT_RESULT_LIMIT = 40;
const FILE_RESULT_LIMIT = 60;
const RECENT_SEAT_WINDOW_MS = 30 * 60_000;
const SEAT_CLOCK_TICK_MS = 15_000;
const EMPTY_SUBAGENTS: ReadonlyArray<WireOrchestrationV2SubagentSummary> = [];
const EMPTY_ROSTERS: ReadonlyArray<WireTeamRoster> = [];
const EMPTY_TAPE: NeuralTape = [];
const ICON_CLASS = "h-3.5 w-3.5 text-[var(--ink-secondary)]";
const ROW_BASE_CLASS =
  "flex w-full cursor-pointer flex-col gap-0.5 rounded-[var(--radius-control)] px-2.5 py-1.5 text-left transition-colors";
const ROW_ACTIVE_CLASS = "bg-[var(--surface-active)] text-[var(--ink-primary)]";
const ROW_IDLE_CLASS =
  "text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]";
const TERMINAL_SEAT_PHASES = new Set<WireSubagentTelemetryEntry["phase"]>([
  "completed",
  "failed",
  "interrupted",
]);
// Only plain command and file requests may be answered from the palette; everything else goes to Triage.
const INLINE_APPROVAL_KINDS: ReadonlySet<string> = new Set(["command", "file-change", "file-read"]);
const DEFAULT_APPROVAL_DECISIONS: ReadonlyArray<WireProviderApprovalDecision> = [
  "accept",
  "acceptForSession",
  "decline",
];

/** Pane-layout commands owned by the workspace; the palette closes before invoking each one. */
export interface PaletteWorkspaceActions {
  readonly focusMode: boolean;
  readonly toggleFocus: () => void;
  readonly setPaneCount: (count: 2 | 3) => void;
  readonly cyclePane: (direction: 1 | -1) => void;
  readonly openBeside: (threadId: string) => void;
}

export interface CommandPaletteProps {
  readonly onStartDraft: (projectId?: string | null) => void;
  readonly onOpenModelPicker?: (() => void) | undefined;
  readonly workspaceActions?: PaletteWorkspaceActions | undefined;
}

type PaletteMode = "default" | "seats" | "approvals" | "context" | "verbs" | "waves" | "files";
type StampTone = "working" | "warn" | "critical" | "success" | "muted" | "brand" | "cyan";

interface ParsedPaletteQuery {
  readonly mode: PaletteMode;
  readonly term: string;
  readonly rosterOnly: boolean;
}

/** What a destructive wave stop was armed against; any drift re-arms instead of stopping. */
interface StopWaveBinding {
  readonly threadId: string;
  readonly waveId: string;
  readonly seatCount: number;
  readonly label: string;
}

interface QuickActionEntry {
  readonly kind: "action";
  readonly id: string;
  readonly label: string;
  /** English label, so a translated palette still matches the original command name. */
  readonly sourceLabel: string;
  readonly keywords: string;
  readonly shortcut?: string;
  readonly disabled?: boolean;
  readonly disabledReason?: string;
  readonly icon: ReactNode;
  readonly confirm?: StopWaveBinding;
  readonly run: () => void;
}

type RosterLaunchState =
  | { readonly status: "launching"; readonly rosterName: string }
  | { readonly status: "failed"; readonly message: string };

interface ThreadResultEntry {
  readonly kind: "thread";
  readonly id: string;
  readonly threadId: string;
  readonly title: string;
  readonly project: WireOrchestrationProjectShell | null;
  readonly projectTitle: string | null;
  readonly settled: boolean;
  readonly branch: string | null;
  readonly snippet: string | null;
}

interface SeatStamp {
  readonly label: string;
  readonly tone: StampTone;
}

type InspectableSeat = WireSubagentTelemetryEntry & {
  readonly origin: InspectedChildTarget["origin"];
};

interface SeatResultEntry {
  readonly kind: "seat";
  readonly id: string;
  readonly seat: InspectableSeat;
  readonly title: string;
  readonly threadTitle: string;
  readonly stamp: SeatStamp;
  readonly tokens: number | null;
  readonly flatline: boolean;
  readonly run: () => void;
  readonly altRun?: () => void;
}

interface InlineApproval {
  readonly threadId: string;
  readonly requestId: string;
  readonly payloadKey: string;
}

interface ApprovalAnchor {
  readonly intentId: number;
  readonly entryId: string | null;
  readonly payloadKey: string | null;
  readonly stale: boolean;
}

interface PressedApprovalTarget {
  readonly entryId: string;
  readonly payloadKey: string;
  readonly approve: boolean;
}

interface ApprovalResultEntry {
  readonly kind: "approval";
  readonly id: string;
  readonly row: AttentionInboxRow;
  readonly label: string;
  readonly kindLabel: string;
  readonly threadTitle: string;
  readonly projectTitle: string | null;
  readonly inline: InlineApproval | null;
  readonly critical: boolean;
  readonly run: () => void;
}

interface ContextResultEntry {
  readonly kind: "context";
  readonly id: string;
  readonly rank: number;
  readonly title: string;
  readonly isSeat: boolean;
  readonly usedTokens: number;
  readonly maxTokens: number;
  readonly percent: number;
  readonly cachedPercent: number | null;
  readonly thresholdPercent: number | null;
  readonly run: () => void;
}

interface RosterResultEntry {
  readonly kind: "roster";
  readonly id: string;
  readonly roster: WireTeamRoster;
  readonly source: "saved" | "repo";
  readonly recent: boolean;
  readonly prompt: string | null;
  readonly run: () => void;
}

interface FileResultEntry {
  readonly kind: "file";
  readonly id: string;
  readonly path: string;
  readonly op: WireSubagentWorkingSetEntry["op"];
  readonly seatTitles: ReadonlyArray<string>;
  readonly collision: boolean;
  readonly run: () => void;
}

interface WaveResultEntry {
  readonly kind: "wave";
  readonly id: string;
  readonly label: string;
  readonly threadTitle: string;
  readonly activeCount: number;
  readonly totalCount: number;
  readonly needsYouCount: number;
  readonly run: () => void;
}

type OperatorEntry =
  | SeatResultEntry
  | ApprovalResultEntry
  | ContextResultEntry
  | RosterResultEntry
  | FileResultEntry
  | WaveResultEntry;

type PaletteEntry = QuickActionEntry | ThreadResultEntry | OperatorEntry;

interface PaletteSection {
  readonly label: string;
  readonly entries: ReadonlyArray<PaletteEntry>;
  readonly offset: number;
}

const MODE_STAMPS: Readonly<Record<PaletteMode, SeatStamp>> = {
  default: { label: "READY", tone: "cyan" },
  seats: { label: "@SEAT", tone: "working" },
  approvals: { label: "!AP", tone: "warn" },
  context: { label: "CTX", tone: "brand" },
  verbs: { label: ">VERB", tone: "brand" },
  waves: { label: "#WAVE", tone: "cyan" },
  files: { label: "/FILE", tone: "cyan" },
};

const VERB_HINTS: ReadonlyArray<{
  readonly mode: PaletteMode;
  readonly sigil: string;
  readonly verb: string;
  readonly insert: string;
}> = [
  { mode: "seats", sigil: "@", verb: "seat", insert: "@" },
  { mode: "approvals", sigil: "!", verb: "ap", insert: "!ap " },
  { mode: "waves", sigil: "#", verb: "wave", insert: "#" },
  { mode: "files", sigil: "/", verb: "file", insert: "/" },
  { mode: "verbs", sigil: ">", verb: "roster", insert: ">roster " },
  { mode: "context", sigil: "", verb: "ctx", insert: "ctx " },
];

function emptyModeCopy(mode: PaletteMode, t: Translator): string {
  switch (mode) {
    case "default":
      return t("No matching commands or threads.");
    case "seats":
      return t("No live seats match.");
    case "approvals":
      return t("No pending approvals.");
    case "context":
      return t("No live thread reports context usage yet.");
    case "verbs":
      return t("No rosters or wave actions match.");
    case "waves":
      return t("No waves match.");
    case "files":
      return t("No working-set files match.");
  }
}

/** Approval kinds are wire codes, so each known one maps to its own catalog entry. */
function approvalKindLabel(
  kind: NonNullable<AttentionInboxRow["action"]>["kind"] | null,
  t: Translator,
): string {
  switch (kind) {
    case null:
      return t("MORE");
    case "approval":
      return t("APPROVAL");
    case "question":
      return t("QUESTION");
    case "secret":
      return t("SECRET");
    case "paused_task":
      return t("PAUSED_TASK");
  }
}

function workingSetOpLabel(op: WireSubagentWorkingSetEntry["op"], t: Translator): string {
  switch (op) {
    case "edit":
      return t("EDIT");
    case "exec":
      return t("EXEC");
    case "read":
      return t("READ");
    case "search":
      return t("SEARCH");
    case "write":
      return t("WRITE");
  }
}

/** Splits a leading verb sigil (`@`, `!ap`, `#wave`, `/`, `>roster`, `ctx`) from its search term. */
function parsePaletteQuery(raw: string): ParsedPaletteQuery {
  const trimmed = raw.trim();
  const stripWord = (rest: string, word: string) =>
    new RegExp(`^${word}(?![\\p{L}\\p{N}_])`, "iu").test(rest) ? rest.slice(word.length) : rest;
  const head = trimmed.charAt(0);
  const rest = trimmed.slice(1);
  if (head === "@") return { mode: "seats", term: rest.trim(), rosterOnly: false };
  if (head === "!")
    return { mode: "approvals", term: stripWord(rest, "ap").trim(), rosterOnly: false };
  if (head === "#")
    return { mode: "waves", term: stripWord(rest, "wave").trim(), rosterOnly: false };
  if (head === "/") return { mode: "files", term: rest.trim(), rosterOnly: false };
  if (head === ">") {
    const verbs = rest.trimStart();
    const rosterTerm = stripWord(verbs, "roster");
    return { mode: "verbs", term: rosterTerm.trim(), rosterOnly: rosterTerm !== verbs };
  }
  if (/^ctx(?:\s|$)/iu.test(trimmed)) {
    return { mode: "context", term: trimmed.slice(3).trim(), rosterOnly: false };
  }
  return { mode: "default", term: trimmed, rosterOnly: false };
}

function matchesTerm(term: string, fields: ReadonlyArray<string | null | undefined>): boolean {
  const tokens = term
    .toLowerCase()
    .split(/\s+/u)
    .filter((token) => token.length > 0);
  if (tokens.length === 0) return true;
  const haystack = fields
    .filter((field): field is string => typeof field === "string" && field.length > 0)
    .join(" ")
    .toLowerCase();
  return tokens.every((token) => haystack.includes(token));
}

function isInspectableSeat(entry: WireSubagentTelemetryEntry): entry is InspectableSeat {
  return entry.origin !== "root";
}

function isSeatLive(seat: WireSubagentTelemetryEntry): boolean {
  return seat.completedAtMs === null && !TERMINAL_SEAT_PHASES.has(seat.phase);
}

/** Same wait/flatline verdict as Fleet and Triage: the child shell explains a quiet seat. */
function resolvePaletteSeatWait(
  seat: WireSubagentTelemetryEntry,
  threadsById: Readonly<Record<string, WireOrchestrationV2ThreadShell>>,
  nowMs: number,
): SeatWaitState | null {
  const child = seat.childThreadId === null ? undefined : threadsById[seat.childThreadId];
  const running =
    isSeatLive(seat) &&
    seat.workState !== "paused" &&
    seat.phase !== "awaiting_approval" &&
    seat.pendingActions.length === 0;
  return resolveSeatWaitState(
    {
      lastTurnActivityAtMs: seat.lastTurnActivityAtMs,
      pendingBackgroundTasks: child?.pendingBackgroundTasks?.length ?? 0,
      blockedOnThreadWait: child?.blockedOnThreadWait === true,
    },
    running,
    nowMs,
  );
}

function sameStopBinding(
  left: StopWaveBinding | null | undefined,
  right: StopWaveBinding | null | undefined,
): boolean {
  return (
    left != null &&
    right != null &&
    left.threadId === right.threadId &&
    left.waveId === right.waveId &&
    left.seatCount === right.seatCount
  );
}

function describeSeatStamp(
  seat: WireSubagentTelemetryEntry,
  wait: SeatWaitState | null,
  t: Translator,
): SeatStamp {
  if (seat.workState === "paused") return { label: t("PAUSED"), tone: "warn" };
  if (seat.phase === "failed") return { label: t("FAILED"), tone: "critical" };
  if (seat.phase === "interrupted") return { label: t("STOPPED"), tone: "muted" };
  if (seat.phase === "completed" || seat.completedAtMs !== null) {
    return { label: t("DONE"), tone: "success" };
  }
  if (seat.phase === "awaiting_approval" || seat.pendingActions.length > 0) {
    return { label: t("GATE"), tone: "warn" };
  }
  if (wait !== null) {
    return {
      label: formatSeatWaitState(wait),
      tone: wait.kind === "flatline" ? "critical" : "cyan",
    };
  }
  if (seat.phase === "tool_running") {
    return {
      label: seat.activeToolName
        ? t("TOOL_RUN · {tool}", { tool: seat.activeToolName })
        : t("TOOL_RUN"),
      tone: "working",
    };
  }
  if (seat.phase === "thinking") return { label: t("THINKING"), tone: "working" };
  return { label: t("STARTING"), tone: "cyan" };
}

function seatTitle(seat: WireSubagentTelemetryEntry): string {
  return seat.title?.trim() || seat.role?.trim() || seat.rosterName?.trim() || seat.subagentId;
}

function seatTokenCount(seat: WireSubagentTelemetryEntry): number | null {
  const usage = seat.tokenUsage;
  if (usage === null) return null;
  if (usage.totalTokens !== undefined) return usage.totalTokens;
  const summed = (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0);
  return summed > 0 ? summed : null;
}

function normalizeWorkingPath(path: string): string {
  return path
    .trim()
    .replace(/\\/gu, "/")
    .replace(/\/+/gu, "/")
    .replace(/^(?:\.\/)+/u, "")
    .replace(/\/+$/u, "");
}

function splitPath(path: string): { readonly dir: string; readonly base: string } {
  const index = path.lastIndexOf("/");
  return index === -1
    ? { dir: "", base: path }
    : { dir: path.slice(0, index + 1), base: path.slice(index + 1) };
}

function findApprovalItem(
  projection: WireOrchestrationV2ThreadProjection,
  requestId: string,
): WireOrchestrationV2ApprovalRequestTurnItem | null {
  for (const item of projection.turnItems) {
    if (item.type === "approval_request" && item.requestId === requestId) return item;
  }
  for (const projected of projection.visibleTurnItems) {
    const item = projected.item;
    if (item.type === "approval_request" && item.requestId === requestId) return item;
  }
  return null;
}

/**
 * Inline approval is offered only when the loaded projection proves a live, pending command or
 * file request whose options carry no warning, no full-access override, and no push hooks.
 */
function resolveInlineApproval(
  row: AttentionInboxRow,
  projections: ReadonlyArray<WireOrchestrationV2ThreadProjection | null>,
): InlineApproval | null {
  const action = row.action;
  if (action === null || action.kind !== "approval") return null;
  const projection = projections.find((candidate) => candidate?.thread.id === row.thread.id);
  if (!projection) return null;
  const request = projection.runtimeRequests.find((candidate) => candidate.id === action.id);
  if (
    request === undefined ||
    request.status !== "pending" ||
    !INLINE_APPROVAL_KINDS.has(request.kind) ||
    request.responseCapability.type !== "live"
  ) {
    return null;
  }
  const item = findApprovalItem(projection, action.id);
  if (
    item === null ||
    !INLINE_APPROVAL_KINDS.has(item.requestKind) ||
    item.fullAccessOverride ||
    item.pushHooks
  ) {
    return null;
  }
  const options = item.options ?? DEFAULT_APPROVAL_DECISIONS.map((decision) => ({ decision }));
  const warned = options.some(
    (option) =>
      "warning" in option && typeof option.warning === "string" && option.warning.trim() !== "",
  );
  if (warned) return null;
  const decisions = new Set(options.map((option) => option.decision));
  if (!decisions.has("accept") || !decisions.has("decline")) return null;
  const payloadKey = JSON.stringify([
    row.key,
    row.destination,
    row.label,
    action.summary,
    action.createdAt,
    request.id,
    request.kind,
    request.createdAt,
    request.nodeId,
    request.providerTurnId,
    request.nativeRequestRef,
    request.responseCapability.providerSessionId,
    item.id,
    item.runId,
    item.requestKind,
    item.title,
    item.reason ?? null,
    item.prompt ?? null,
    item.appName ?? null,
    item.deferredWork ?? null,
    options.map((option) => [option.decision, "label" in option ? option.label : ""]),
  ]);
  return { threadId: row.thread.id, requestId: action.id, payloadKey };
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

function appendDraftText(current: string, text: string): string {
  return current.trim().length === 0 ? text : `${current.trimEnd()}\n\n${text}`;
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
      settings.defaultThreadEnvMode) === "worktree";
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

function isEntryDisabled(entry: PaletteEntry): boolean {
  return entry.kind === "action" && entry.disabled === true;
}

function findFirstEnabledIndex(entries: ReadonlyArray<PaletteEntry>): number {
  const index = entries.findIndex((entry) => !isEntryDisabled(entry));
  return index === -1 ? 0 : index;
}

function hasAltRun(entry: PaletteEntry | undefined): entry is SeatResultEntry & {
  readonly altRun: () => void;
} {
  return entry?.kind === "seat" && entry.altRun !== undefined;
}

function approvalRowIdFrom(node: EventTarget | null): string | null {
  return node instanceof Element
    ? (node.closest<HTMLElement>("[data-approval-entry-id]")?.dataset.approvalEntryId ?? null)
    : null;
}

/**
 * Anchors !ap highlighting to the reviewed request and inline payload so external insertions
 * keep focus on the same request and external removals or payload drift suppress chords until
 * deliberate navigation or a fresh filter entry.
 */
function resolveApprovalAnchor(
  anchor: ApprovalAnchor | null,
  intentId: number,
  entries: ReadonlyArray<ApprovalResultEntry>,
): ApprovalAnchor {
  if (anchor === null || anchor.intentId !== intentId) {
    const first = entries[0];
    return {
      intentId,
      entryId: first?.id ?? null,
      payloadKey: first?.inline?.payloadKey ?? null,
      stale: first === undefined,
    };
  }
  if (anchor.entryId === null) {
    return anchor;
  }
  const matched = entries.find((entry) => entry.id === anchor.entryId);
  if (matched === undefined) {
    return { intentId, entryId: null, payloadKey: null, stale: true };
  }
  if (matched.inline !== null) {
    if (anchor.stale || matched.inline.payloadKey !== anchor.payloadKey) {
      return { intentId, entryId: null, payloadKey: null, stale: true };
    }
    return anchor;
  }
  if (anchor.payloadKey !== null) {
    return { intentId, entryId: matched.id, payloadKey: null, stale: true };
  }
  return anchor;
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

export function CommandPalette({
  onStartDraft,
  onOpenModelPicker,
  workspaceActions,
}: CommandPaletteProps) {
  const t = useT("palette");
  const shell = useCockpitStore((state) => state.shell);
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

  const paletteOpen = useCockpitStore((state) => state.commandPaletteOpen);
  const [query, setQuery] = useState("");
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [filterIntentId, setFilterIntentId] = useState(0);
  const [approvalAnchor, setApprovalAnchor] = useState<ApprovalAnchor | null>(null);
  const [nowMs, setNowMs] = useState(Date.now);
  const [respondingKeys, setRespondingKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [armedStop, setArmedStop] = useState<StopWaveBinding | null>(null);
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

  useRestoreFocus(true, inputRef);

  // One coarse clock while open, so flatline stamps age without per-frame renders.
  useEffect(() => {
    if (!paletteOpen) return;
    const timer = setInterval(() => setNowMs(Date.now()), SEAT_CLOCK_TICK_MS);
    return () => clearInterval(timer);
  }, [paletteOpen]);

  const hasActiveThread = activeThreadId !== null;
  const hasVisiblePlan = useMemo(
    () =>
      hasActiveThread && selectVisibleStickyTodoPlan(activeProjection, dismissedPlanKey) !== null,
    [activeProjection, dismissedPlanKey, hasActiveThread],
  );
  const quickActions = useMemo<ReadonlyArray<QuickActionEntry>>(() => {
    const close = () => setCommandPaletteOpen(false);
    const canCompare = compareOpen || (hasActiveThread && compareCandidateCount >= 2);
    return [
      {
        kind: "action",
        id: "action:new-thread",
        label: t("New thread"),
        sourceLabel: "New thread",
        keywords: "draft create compose start",
        icon: <Plus className={ICON_CLASS} />,
        run: () => {
          const scopeProjectId = useCockpitStore.getState().selectedProjectFilterId;
          close();
          onStartDraft(scopeProjectId);
        },
      },
      {
        kind: "action",
        id: "action:add-project",
        label: t("Add project"),
        sourceLabel: "Add project",
        keywords: "project folder repo clone github workspace",
        icon: <FolderPlus className={ICON_CLASS} />,
        run: () => {
          close();
          openAddProjectModal();
        },
      },
      {
        kind: "action",
        id: "action:open-settings",
        label: t("Open Settings"),
        sourceLabel: "Open Settings",
        keywords: "settings preferences general configuration",
        shortcut: SHORTCUT.settings,
        icon: <Settings className={ICON_CLASS} />,
        run: () => {
          close();
          openSettingsModal("general");
        },
      },
      {
        kind: "action",
        id: "action:toggle-nav",
        label: t("Toggle Navigation Rail"),
        sourceLabel: "Toggle Navigation Rail",
        keywords: "sidebar drawer threads projects zone 1 collapse",
        shortcut: SHORTCUT.threads,
        icon: <LayoutPanelLeft className={ICON_CLASS} />,
        run: () => {
          toggleThreadLibrary(useCockpitStore.getState());
          close();
        },
      },
      {
        kind: "action",
        id: "action:toggle-fleet",
        label: t("Toggle Fleet Rail"),
        sourceLabel: "Toggle Fleet Rail",
        keywords: "subagents workers zone 3",
        shortcut: SHORTCUT.fleet,
        disabled: !hasActiveThread,
        disabledReason: t("No active thread"),
        icon: <PanelRight className={ICON_CLASS} />,
        run: () => {
          toggleFleetPanel(useCockpitStore.getState());
          close();
        },
      },
      {
        kind: "action",
        id: "action:jump-needs-you",
        label: t("Jump to Oldest Needs You"),
        sourceLabel: "Jump to Oldest Needs You",
        keywords: "approval question secret blocked pending",
        shortcut: SHORTCUT.oldest,
        icon: <AlertTriangle className="h-3.5 w-3.5 text-[var(--status-needs-you)]" />,
        run: () => {
          close();
          void import("./AttentionInboxModal.tsx")
            .then(({ jumpToOldestAttention }) => jumpToOldestAttention())
            .catch(() => useCockpitStore.getState().setLastError(t("Could not open Needs You.")));
        },
      },
      {
        kind: "action",
        id: "action:attention-inbox",
        label: t("Open Attention Inbox"),
        sourceLabel: "Open Attention Inbox",
        keywords: "approval question secret blocked pending",
        shortcut: SHORTCUT.inbox,
        icon: <AlertTriangle className={ICON_CLASS} />,
        run: () => {
          close();
          useCockpitStore.getState().setAttentionInboxOpen(true);
        },
      },
      {
        kind: "action",
        id: "action:attention-return",
        label: t("Return to Interrupted Work"),
        sourceLabel: "Return to Interrupted Work",
        keywords: "attention resume",
        shortcut: SHORTCUT.back,
        icon: <Undo2 className={ICON_CLASS} />,
        disabled: !hasReturnPoint,
        disabledReason: t("No interrupted work"),
        run: () => {
          close();
          useCockpitStore.getState().returnToInterruptedWork();
        },
      },
      ...(hasReturnPoint
        ? [
            {
              kind: "action" as const,
              id: "action:dismiss-attention-return",
              label: t("Dismiss Return Point"),
              sourceLabel: "Dismiss Return Point",
              keywords: "attention interrupted work",
              icon: <Undo2 className={ICON_CLASS} />,
              run: () => {
                close();
                useCockpitStore.getState().dismissAttentionReturnPoint();
              },
            },
          ]
        : []),
      {
        kind: "action",
        id: "action:toggle-tasklist",
        label: t("Toggle Run Control Bar / Tasklist"),
        sourceLabel: "Toggle Run Control Bar / Tasklist",
        keywords: "tasklist task list run bar plan checklist steps",
        shortcut: SHORTCUT.plan,
        disabled: !hasVisiblePlan,
        disabledReason: hasActiveThread ? t("No task list") : t("No active thread"),
        icon: <ListTodo className={ICON_CLASS} />,
        run: () => {
          const threadId = useCockpitStore.getState().activeThreadId;
          close();
          if (threadId) useCockpitStore.getState().toggleRunControlBar(threadId);
        },
      },
      {
        kind: "action",
        id: "action:toggle-compare",
        label: t("Toggle Council Compare"),
        sourceLabel: "Toggle Council Compare",
        keywords: "compare subagents diff",
        shortcut: SHORTCUT.council,
        disabled: !canCompare,
        disabledReason: hasActiveThread ? t("Needs 2+ agents") : t("No active thread"),
        icon: <Columns2 className={ICON_CLASS} />,
        run: () => {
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
      },
      {
        kind: "action",
        id: "action:toggle-half-tile",
        label: t("Toggle Half-Tile Split"),
        sourceLabel: "Toggle Half-Tile Split",
        keywords: "split orchestrate inspect hyprland layout",
        shortcut: SHORTCUT.halfTile,
        disabled: !hasActiveThread,
        disabledReason: t("No active thread"),
        icon: <SplitSquareHorizontal className={ICON_CLASS} />,
        run: () => {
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
      },
      {
        kind: "action",
        id: "action:lens-constellation",
        label: t("Open Constellation (Spatial Mission Control)"),
        sourceLabel: "Open Constellation (Spatial Mission Control)",
        keywords: "constellation overview home spatial missions graph map clusters",
        shortcut: SHORTCUT.constellation,
        icon: <Network className={ICON_CLASS} />,
        run: () => {
          close();
          useCockpitStore.getState().setActiveLens("constellation");
        },
      },
      {
        kind: "action",
        id: "action:lens-synapse",
        label: t("Open Synapse Workspace"),
        sourceLabel: "Open Synapse Workspace",
        keywords: "synapse thread workspace stream narrative execution",
        shortcut: SHORTCUT.synapse,
        icon: <Activity className={ICON_CLASS} />,
        run: () => {
          close();
          useCockpitStore.getState().setActiveLens("synapse");
        },
      },
      {
        kind: "action",
        id: "action:lens-council",
        label: t("Open Council Verdict Matrix"),
        sourceLabel: "Open Council Verdict Matrix",
        keywords: "council matrix verdict synthesis compare arena",
        shortcut: SHORTCUT.council,
        icon: <Columns2 className={ICON_CLASS} />,
        run: () => {
          close();
          useCockpitStore.getState().setActiveLens("council");
        },
      },
      {
        kind: "action",
        id: "action:lens-triage",
        label: t("Open Attention Triage & Secret Vault"),
        sourceLabel: "Open Attention Triage & Secret Vault",
        keywords: "triage inbox approvals secrets questions blast radius",
        shortcut: SHORTCUT.triage,
        icon: <Bell className={ICON_CLASS} />,
        run: () => {
          close();
          useCockpitStore.getState().setActiveLens("triage");
        },
      },
      {
        kind: "action",
        id: "action:lens-grid",
        label: t("Open Neural Grid (Providers, Failover & Rosters)"),
        sourceLabel: "Open Neural Grid (Providers, Failover & Rosters)",
        keywords: "neural grid providers quota failover rosters hobotnica.json runtime",
        shortcut: SHORTCUT.grid,
        icon: <Cpu className={ICON_CLASS} />,
        run: () => {
          close();
          useCockpitStore.getState().setActiveLens("grid");
        },
      },
      {
        kind: "action",
        id: "action:configure-providers",
        label: t("Configure Providers"),
        sourceLabel: "Configure Providers",
        keywords: "providers auth codex claude antigravity gemini glm login models",
        icon: <Server className={ICON_CLASS} />,
        run: () => {
          close();
          openSettingsModal("providers");
        },
      },
      {
        kind: "action",
        id: "action:keyboard-shortcuts",
        label: t("Keyboard Shortcuts"),
        sourceLabel: "Keyboard Shortcuts",
        keywords: "keybindings hotkeys shortcuts azerty keys",
        icon: <Keyboard className={ICON_CLASS} />,
        run: () => {
          close();
          openSettingsModal("keybindings");
        },
      },
      {
        kind: "action",
        id: "action:claudeville-bridge",
        label: t("ClaudeVille Bridge"),
        sourceLabel: "ClaudeVille Bridge",
        keywords: "claudeville hyprland bridge telemetry focus",
        icon: <Radio className={ICON_CLASS} />,
        run: () => {
          close();
          openSettingsModal("bridge");
        },
      },
      {
        kind: "action",
        id: "action:refresh-providers",
        label: t("Refresh Providers"),
        sourceLabel: "Refresh Providers",
        keywords: "models health quota reload status",
        icon: <RefreshCw className={ICON_CLASS} />,
        run: () => {
          close();
          void refreshProviders({ fresh: true, refreshModels: true }).catch(() => undefined);
        },
      },
    ];
  }, [
    activeProjection,
    compareCandidateCount,
    compareOpen,
    hasActiveThread,
    hasVisiblePlan,
    inspectSubagent,
    onStartDraft,
    openAddProjectModal,
    openSettingsModal,
    refreshProviders,
    hasReturnPoint,
    setCommandPaletteOpen,
    setCompareOpen,
    setHalfTileMode,
    subagentTelemetryByKey,
    t,
    threadSubagents,
  ]);

  const activeThread = activeProjection?.thread ?? activeShellThread;
  const activeThreadCwd = activeThread
    ? (activeThread.worktreePath ??
      shell.projectsById[activeThread.projectId]?.workspaceRoot ??
      null)
    : null;

  const threadActions = useMemo<ReadonlyArray<QuickActionEntry>>(() => {
    const close = () => setCommandPaletteOpen(false);
    const composerActions: Array<QuickActionEntry> = onOpenModelPicker
      ? [
          {
            kind: "action",
            id: "action:switch-model",
            label: t("Switch model"),
            sourceLabel: "Switch model",
            keywords: "model provider picker effort runtime",
            shortcut: SHORTCUT.model,
            icon: <Cpu className={ICON_CLASS} />,
            run: () => {
              close();
              onOpenModelPicker();
            },
          },
        ]
      : [];
    if (!activeThread) return composerActions;
    const threadId = activeThread.id;
    const settled = isThreadSettled(activeThread);
    const actions: Array<QuickActionEntry> = [
      ...composerActions,
      {
        kind: "action",
        id: "action:toggle-settle",
        label: settled ? t("Move thread to active") : t("Settle thread"),
        sourceLabel: settled ? "Move thread to active" : "Settle thread",
        keywords: "settle archive done unsettle restore active",
        icon: settled ? (
          <ArchiveRestore className={ICON_CLASS} />
        ) : (
          <Archive className={ICON_CLASS} />
        ),
        run: () => {
          close();
          void dispatchCommand(
            settled
              ? { type: "thread.unsettle", commandId: newClientId("cmd"), threadId, reason: "user" }
              : { type: "thread.settle", commandId: newClientId("cmd"), threadId },
          ).catch(() => undefined);
        },
      },
    ];
    actions.push(
      {
        kind: "action",
        id: "action:fork-thread",
        label: t("Fork thread"),
        sourceLabel: "Fork thread",
        keywords: "fork branch copy duplicate",
        icon: <GitFork className={ICON_CLASS} />,
        run: () => {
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
            .catch(() => undefined);
        },
      },
      {
        kind: "action",
        id: "action:open-in-editor",
        label: t("Open in editor"),
        sourceLabel: "Open in editor",
        keywords: "editor vscode cursor zed workspace worktree code",
        disabled: activeThreadCwd === null,
        disabledReason: t("No workspace"),
        icon: <ExternalLink className={ICON_CLASS} />,
        run: () => {
          close();
          if (!activeThreadCwd) return;
          const editor = resolvePreferredEditor(availableEditors);
          void openInEditor({ editor, cwd: activeThreadCwd }).catch(() => undefined);
        },
      },
    );
    return actions;
  }, [
    activeThread,
    activeThreadCwd,
    availableEditors,
    dispatchCommand,
    onOpenModelPicker,
    openInEditor,
    selectThread,
    setCommandPaletteOpen,
    t,
  ]);

  const workspaceEntries = useMemo<ReadonlyArray<QuickActionEntry>>(() => {
    if (workspaceActions === undefined) return [];
    const thenClose = (run: () => void) => () => {
      setCommandPaletteOpen(false);
      run();
    };
    const { focusMode, toggleFocus, setPaneCount, cyclePane } = workspaceActions;
    return [
      focusMode
        ? {
            kind: "action",
            id: "action:exit-focus",
            shortcut: SHORTCUT.focus,
            label: t("Exit Focus"),
            sourceLabel: "Exit Focus",
            keywords: "focus restore panes layout unfocus leave zen",
            icon: <Minimize2 className={ICON_CLASS} />,
            run: thenClose(toggleFocus),
          }
        : {
            kind: "action",
            id: "action:focus-chat",
            shortcut: SHORTCUT.focus,
            label: t("Focus current chat"),
            sourceLabel: "Focus current chat",
            keywords: "focus isolate single pane zen reading",
            disabled: !hasActiveThread,
            disabledReason: t("No thread"),
            icon: <Maximize2 className={ICON_CLASS} />,
            run: thenClose(toggleFocus),
          },
      {
        kind: "action",
        id: "action:panes-two",
        label: t("Show two panes"),
        sourceLabel: "Show two panes",
        keywords: "split side by side layout columns 2 panes workspace",
        icon: <Columns2 className={ICON_CLASS} />,
        run: thenClose(() => setPaneCount(2)),
      },
      {
        kind: "action",
        id: "action:panes-three",
        label: t("Show three panes"),
        sourceLabel: "Show three panes",
        keywords: "split side by side layout columns 3 panes workspace",
        icon: <Columns3 className={ICON_CLASS} />,
        run: thenClose(() => setPaneCount(3)),
      },
      {
        kind: "action",
        id: "action:pane-next",
        label: t("Next pane"),
        sourceLabel: "Next pane",
        keywords: "cycle pane switch right activate workspace",
        icon: <ArrowRight className={ICON_CLASS} />,
        run: thenClose(() => cyclePane(1)),
      },
      {
        kind: "action",
        id: "action:pane-previous",
        label: t("Previous pane"),
        sourceLabel: "Previous pane",
        keywords: "cycle pane switch left activate workspace",
        icon: <ArrowLeft className={ICON_CLASS} />,
        run: thenClose(() => cyclePane(-1)),
      },
    ];
  }, [hasActiveThread, setCommandPaletteOpen, t, workspaceActions]);

  const canOpenBeside = (entry: PaletteEntry | undefined): entry is ThreadResultEntry =>
    workspaceActions !== undefined && entry?.kind === "thread" && entry.threadId !== activeThreadId;

  const openEntryBeside = (entry: ThreadResultEntry) => {
    if (workspaceActions === undefined) return;
    setCommandPaletteOpen(false);
    workspaceActions.openBeside(entry.threadId);
  };

  const trimmedQuery = query.trim();
  const isEmptyQuery = trimmedQuery.length === 0;

  const filteredActions = useMemo(() => {
    const lower = trimmedQuery.toLowerCase();
    const matches = (action: QuickActionEntry) =>
      action.label.toLowerCase().includes(lower) ||
      action.sourceLabel.toLowerCase().includes(lower) ||
      action.keywords.toLowerCase().includes(lower) ||
      (action.shortcut?.toLowerCase().includes(lower) ?? false);
    return [...threadActions, ...workspaceEntries, ...quickActions].filter(matches);
  }, [quickActions, threadActions, trimmedQuery, workspaceEntries]);

  const threadResults = useMemo<ReadonlyArray<ThreadResultEntry>>(() => {
    const trimmed = trimmedQuery.toLowerCase();
    const byThreadId = new Map<string, ThreadResultEntry>();

    const addLocalThread = (thread: WireOrchestrationV2ThreadShell, snippet: string | null) => {
      if (!isListedOrchestratorThread(thread)) return;
      const project = shell.projectsById[thread.projectId] ?? null;
      byThreadId.set(thread.id, {
        kind: "thread",
        id: `thread:${thread.id}`,
        threadId: thread.id,
        title: thread.title || t("Untitled thread"),
        project,
        projectTitle: project?.title ?? null,
        settled: isThreadSettled(thread),
        branch: thread.branch,
        snippet,
      });
    };

    const localThreads = Object.values(shell.threadsById)
      .filter(isListedOrchestratorThread)
      .toSorted((left, right) => right.updatedAt.localeCompare(left.updatedAt));

    for (const thread of localThreads) {
      const projectTitle = shell.projectsById[thread.projectId]?.title ?? "";
      const matches =
        trimmed.length === 0 ||
        thread.title.toLowerCase().includes(trimmed) ||
        (thread.branch ?? "").toLowerCase().includes(trimmed) ||
        projectTitle.toLowerCase().includes(trimmed);
      if (matches) {
        addLocalThread(thread, null);
      }
      if (trimmed.length === 0 && byThreadId.size >= 8) break;
    }

    if (activeRemoteData !== null) {
      const remoteThreadsById = new Map<string, WireOrchestrationV2ThreadShell>();
      for (const remoteThread of activeRemoteData.threads ?? []) {
        remoteThreadsById.set(remoteThread.id, remoteThread);
      }

      for (const match of activeRemoteData.matches) {
        const knownThread =
          remoteThreadsById.get(match.threadId) ?? shell.threadsById[match.threadId] ?? null;
        if (knownThread && !isListedOrchestratorThread(knownThread)) continue;
        const existing = byThreadId.get(match.threadId);
        const project = shell.projectsById[knownThread?.projectId ?? match.projectId] ?? null;
        byThreadId.set(match.threadId, {
          kind: "thread",
          id: `thread:${match.threadId}`,
          threadId: match.threadId,
          title: existing?.title ?? knownThread?.title ?? match.threadId,
          project: existing?.project ?? project,
          projectTitle: existing?.projectTitle ?? project?.title ?? null,
          settled: existing?.settled ?? (knownThread ? isThreadSettled(knownThread) : true),
          branch: existing?.branch ?? knownThread?.branch ?? null,
          snippet: match.snippet || existing?.snippet || null,
        });
      }

      for (const remoteThread of activeRemoteData.threads ?? []) {
        if (!byThreadId.has(remoteThread.id)) {
          addLocalThread(remoteThread, null);
        }
      }
    }

    return [...byThreadId.values()];
  }, [activeRemoteData, shell.projectsById, shell.threadsById, t, trimmedQuery]);

  const indexedSeats = useMemo<ReadonlyArray<InspectableSeat>>(() => {
    if (mode !== "default" && mode !== "seats" && mode !== "files") return [];
    return Object.values(subagentTelemetryByKey)
      .filter(isInspectableSeat)
      .filter((seat) => isSeatLive(seat) || nowMs - seat.updatedAtMs <= RECENT_SEAT_WINDOW_MS)
      .toSorted(
        (left, right) =>
          Number(isSeatLive(right)) - Number(isSeatLive(left)) ||
          right.updatedAtMs - left.updatedAtMs,
      );
  }, [mode, nowMs, subagentTelemetryByKey]);

  const seatEntries = useMemo<ReadonlyArray<SeatResultEntry>>(() => {
    if (mode !== "default" && mode !== "seats") return [];
    const close = () => setCommandPaletteOpen(false);
    const term = mode === "seats" ? parsed.term : trimmedQuery;
    // The empty palette only surfaces seats that are still working.
    const candidates =
      mode === "default" && term.length === 0 ? indexedSeats.filter(isSeatLive) : indexedSeats;
    const limit =
      mode === "seats"
        ? SEAT_RESULT_LIMIT
        : term.length === 0
          ? EMPTY_QUERY_SEAT_LIMIT
          : FUZZY_SEAT_LIMIT;
    const entries: Array<SeatResultEntry> = [];
    for (const seat of candidates) {
      if (entries.length >= limit) break;
      const threadTitle = shell.threadsById[seat.owningThreadId]?.title || t("Untitled thread");
      const title = seatTitle(seat);
      const fields = [
        title,
        seat.role,
        seat.rosterName,
        seat.model,
        seat.providerDriver,
        seat.providerInstanceId,
        seat.currentActivityLabel,
        seat.activeToolName,
        threadTitle,
      ];
      if (!matchesTerm(term, fields)) continue;
      const wait = resolvePaletteSeatWait(seat, shell.threadsById, nowMs);
      const flatline = wait?.kind === "flatline";
      const workspacePath =
        seat.cwd ??
        (seat.childThreadId === null
          ? null
          : (shell.threadsById[seat.childThreadId]?.worktreePath ?? null));
      entries.push({
        kind: "seat",
        id: `seat:${seat.key}`,
        seat,
        title,
        threadTitle,
        stamp: describeSeatStamp(seat, wait, t),
        tokens: seatTokenCount(seat),
        flatline,
        run: () => inspectSeatAndClose(seat, close),
        ...(workspacePath === null
          ? {}
          : {
              altRun: () => {
                close();
                const editor = resolvePreferredEditor(availableEditors);
                void openInEditor({ editor, cwd: workspacePath }).catch(() => undefined);
              },
            }),
      });
    }
    return entries;
  }, [
    availableEditors,
    indexedSeats,
    mode,
    nowMs,
    openInEditor,
    parsed.term,
    setCommandPaletteOpen,
    shell.threadsById,
    t,
    trimmedQuery,
  ]);

  const approvalEntries = useMemo<ReadonlyArray<ApprovalResultEntry>>(() => {
    if (mode !== "approvals") return [];
    const projections = [activeProjection, inspectedProjection];
    const entries: Array<ApprovalResultEntry> = [];
    for (const row of deriveAttentionInbox(shell)) {
      const destination = shell.threadsById[row.destination] ?? row.thread;
      const project = shell.projectsById[row.thread.projectId] ?? null;
      const sourceKindLabel = row.action === null ? "MORE" : row.action.kind.toUpperCase();
      const kindLabel = approvalKindLabel(row.action?.kind ?? null, t);
      const threadTitle = destination.title || t("Untitled thread");
      const fields = [row.label, kindLabel, sourceKindLabel, threadTitle, project?.title];
      if (!matchesTerm(parsed.term, fields)) continue;
      const inline = resolveInlineApproval(row, projections);
      const action = row.action;
      const toTriage =
        action !== null &&
        (action.kind === "secret" ||
          action.kind === "question" ||
          (action.kind === "approval" && inline === null));
      entries.push({
        kind: "approval",
        id: `approval:${row.key}`,
        row,
        label: row.label,
        kindLabel,
        threadTitle,
        projectTitle: project?.title ?? null,
        inline,
        critical: action?.kind === "secret",
        run: () => {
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
      });
    }
    return entries;
  }, [activeProjection, inspectedProjection, mode, parsed.term, setCommandPaletteOpen, shell, t]);

  const contextEntries = useMemo<ReadonlyArray<ContextResultEntry>>(() => {
    if (mode !== "context") return [];
    const candidates: Array<{
      readonly projection: WireOrchestrationV2ThreadProjection;
      readonly target: InspectedChildTarget | null;
    }> = [];
    if (activeProjection !== null) candidates.push({ projection: activeProjection, target: null });
    if (inspectedProjection !== null && inspectedTarget !== null) {
      candidates.push({ projection: inspectedProjection, target: inspectedTarget });
    }
    const seen = new Set<string>();
    const rows: Array<Omit<ContextResultEntry, "rank">> = [];
    for (const { projection, target } of candidates) {
      const threadId = projection.thread.id;
      if (seen.has(threadId)) continue;
      seen.add(threadId);
      const usage: ThreadContextWindowUsage | null = selectContextWindowUsage(projection);
      if (usage === null || usage.percent === null || usage.maxTokens === null) continue;
      if (usage.maxTokens <= 0) continue;
      const title = projection.thread.title || t("Untitled thread");
      if (!matchesTerm(parsed.term, [title])) continue;
      const maxTokens = usage.maxTokens;
      rows.push({
        kind: "context",
        id: `context:${threadId}`,
        title,
        isSeat: target !== null,
        usedTokens: usage.usedTokens,
        maxTokens,
        percent: usage.percent,
        cachedPercent:
          usage.cachedInputTokens === undefined
            ? null
            : (usage.cachedInputTokens / maxTokens) * 100,
        thresholdPercent:
          usage.autoCompactThreshold === undefined
            ? null
            : (usage.autoCompactThreshold / maxTokens) * 100,
        run: () => {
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
      });
    }
    return rows
      .toSorted((left, right) => right.percent - left.percent)
      .map((row, index) => ({ ...row, rank: index + 1 }));
  }, [
    activeProjection,
    inspectedProjection,
    inspectedTarget,
    mode,
    parsed.term,
    setCommandPaletteOpen,
    t,
  ]);

  const rosterLaunching = rosterLaunch?.status === "launching";
  const rosterEntries = useMemo<ReadonlyArray<RosterResultEntry>>(() => {
    if (mode !== "verbs") return [];
    const colon = parsed.term.indexOf(":");
    const nameTerm = colon === -1 ? parsed.term : parsed.term.slice(0, colon);
    const prompt = colon === -1 ? "" : parsed.term.slice(colon + 1).trim();
    const lastUsedByName = new Map<string, number>();
    for (const seat of Object.values(subagentTelemetryByKey)) {
      const name = seat.rosterName?.trim().toLowerCase();
      if (!name) continue;
      lastUsedByName.set(name, Math.max(lastUsedByName.get(name) ?? 0, seat.startedAtMs));
    }
    const localIds = new Set(localRosters.map((roster) => roster.id));
    const lastUsed = (roster: WireTeamRoster) =>
      lastUsedByName.get(roster.name.trim().toLowerCase()) ?? 0;
    return resolveRosters(localRosters, repoRosters)
      .filter((roster) => roster.keywords.length > 0)
      .filter((roster) => matchesTerm(nameTerm, [roster.id, roster.name, ...roster.keywords]))
      .toSorted((left, right) => lastUsed(right) - lastUsed(left))
      .map((roster) => {
        const keyword = roster.keywords[0]!;
        return {
          kind: "roster" as const,
          id: `roster:${roster.id}`,
          roster,
          source: localIds.has(roster.id) ? ("saved" as const) : ("repo" as const),
          recent: lastUsed(roster) > 0,
          prompt: prompt.length > 0 ? prompt : null,
          run: () => {
            if (prompt.length > 0) {
              if (rosterLaunching) return;
              setRosterLaunch({ status: "launching", rosterName: roster.name });
              void dispatchRosterMission(
                rosterProjectId,
                `${keyword}: ${prompt}`,
                onStartDraft,
                () => setCommandPaletteOpen(false),
              )
                .then(() => setRosterLaunch(null))
                .catch((error: unknown) => {
                  const message = t("Could not dispatch {roster}: {error}", {
                    roster: roster.name,
                    error: error instanceof Error ? error.message : String(error),
                  });
                  setRosterLaunch({ status: "failed", message });
                  const store = useCockpitStore.getState();
                  if (!store.commandPaletteOpen) store.setLastError(message);
                });
              return;
            }
            setCommandPaletteOpen(false);
            useCockpitStore.getState().updateThreadDraft(NEW_THREAD_DRAFT_KEY, (current) => ({
              ...current,
              text: appendDraftText(current.text, `${keyword}: `),
            }));
            onStartDraft(rosterProjectId);
          },
        };
      });
  }, [
    localRosters,
    mode,
    onStartDraft,
    parsed.term,
    repoRosters,
    rosterLaunching,
    rosterProjectId,
    setCommandPaletteOpen,
    subagentTelemetryByKey,
    t,
  ]);

  const activeWaves = useMemo<ReadonlyArray<FleetWaveGroup>>(() => {
    if (mode !== "verbs" || parsed.rosterOnly || activeThreadId === null) return [];
    const agents = selectFleetAgentsForThread({
      threadId: activeThreadId,
      telemetryByKey: subagentTelemetryByKey,
      summaries: threadSubagents,
      projection: activeProjection,
    });
    return groupFleetAgentsByWave(agents, "all", shell.threadsById).toSorted(
      (left, right) => right.startedAtMs - left.startedAtMs,
    );
  }, [
    activeProjection,
    activeThreadId,
    mode,
    parsed.rosterOnly,
    shell.threadsById,
    subagentTelemetryByKey,
    threadSubagents,
  ]);

  const waveVerbEntries = useMemo<{
    readonly reviews: ReadonlyArray<QuickActionEntry>;
    readonly stops: ReadonlyArray<QuickActionEntry>;
  }>(() => {
    if (activeThreadId === null || activeWaves.length === 0) return { reviews: [], stops: [] };
    const threadId = activeThreadId;
    const stops: Array<QuickActionEntry> = [];
    for (const wave of activeWaves) {
      const label = deriveWaveDisplayLabel(wave);
      const original = deriveWaveDisplayLabel(wave, undefined, sourceText);
      const stoppable = wave.agents.filter((agent) => agent.isActive || agent.isPaused);
      if (stoppable.length === 0) continue;
      stops.push({
        kind: "action",
        id: `wave-stop:${wave.waveId}`,
        label: t("Stop wave · {wave}", { wave: label }),
        sourceLabel: `Stop wave · ${original}`,
        keywords: `stop wave halt cancel kill ${stoppable.length} active`,
        icon: <OctagonX className="h-3.5 w-3.5 text-[var(--status-failed)]" />,
        confirm: { threadId, waveId: wave.waveId, seatCount: stoppable.length, label },
        run: () => {
          setCommandPaletteOpen(false);
          const store = useCockpitStore.getState();
          const ids = stoppable.map((agent) => agent.subagentId);
          const durable = wave.agents.some((agent) => agent.seatIndex !== undefined);
          void (
            durable
              ? store.stopSubagentWave(threadId, ids, wave.waveId)
              : store.stopSubagentWave(threadId, ids)
          )
            .then((result) => {
              if (result.failed.length > 0) {
                store.setLastError(
                  t("Stopped {stopped} of {count} seats in {wave}.", {
                    stopped: result.stopped.length,
                    count: ids.length,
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
      });
    }
    const reviews: Array<QuickActionEntry> = [];
    for (const wave of activeWaves.slice(0, 3)) {
      const label = deriveWaveDisplayLabel(wave);
      const original = deriveWaveDisplayLabel(wave, undefined, sourceText);
      reviews.push({
        kind: "action",
        id: `wave-review:${wave.waveId}`,
        label: t("Draft review · {wave}", { wave: label }),
        sourceLabel: `Draft review · ${original}`,
        keywords: "draft review synthesize digest compare wave",
        icon: <Waves className={ICON_CLASS} />,
        run: () => {
          setCommandPaletteOpen(false);
          useCockpitStore.getState().updateThreadDraft(threadId, (current) => ({
            ...current,
            text: appendDraftText(
              current.text,
              `Review wave "${original}": compare the ${wave.totalCount} seat results, flag disagreements and risks, and propose one synthesis.`,
            ),
            updatedAtMs: Date.now(),
          }));
        },
      });
    }
    const matches = (verb: QuickActionEntry) =>
      matchesTerm(parsed.term, [verb.label, verb.sourceLabel, verb.keywords]);
    return { reviews: reviews.filter(matches), stops: stops.filter(matches) };
  }, [activeThreadId, activeWaves, parsed.term, setCommandPaletteOpen, t]);

  const waveEntries = useMemo<ReadonlyArray<WaveResultEntry>>(() => {
    if (mode !== "waves") return [];
    const groups = new Map<
      string,
      { threadId: string; waveId: string; seats: Array<WireSubagentTelemetryEntry> }
    >();
    for (const seat of Object.values(subagentTelemetryByKey)) {
      if (!isInspectableSeat(seat) || seat.waveId === null) continue;
      const key = JSON.stringify([seat.owningThreadId, seat.waveId]);
      const group = groups.get(key);
      if (group === undefined) {
        groups.set(key, { threadId: seat.owningThreadId, waveId: seat.waveId, seats: [seat] });
      } else {
        group.seats.push(seat);
      }
    }
    const rows = [...groups.values()].map(({ threadId, waveId, seats }) => {
      const threadTitle = shell.threadsById[threadId]?.title || t("Untitled thread");
      const rosterName = seats.find((seat) => seat.rosterName)?.rosterName ?? null;
      return {
        kind: "wave" as const,
        id: `wave:${threadId}:${waveId}`,
        label: rosterName ?? t("Wave · {count} seats", { count: seats.length }),
        threadTitle,
        activeCount: seats.filter(isSeatLive).length,
        totalCount: seats.length,
        needsYouCount: seats.filter(
          (seat) => seat.phase === "awaiting_approval" || seat.pendingActions.length > 0,
        ).length,
        latestMs: Math.max(...seats.map((seat) => seat.updatedAtMs)),
        searchable: [rosterName, threadTitle, waveId, ...seats.map(seatTitle)],
        run: () => {
          setCommandPaletteOpen(false);
          const store = useCockpitStore.getState();
          store.selectThread(threadId);
          store.setFleetRailOpen(threadId, true);
          store.setSelectedWaveIdForThread(threadId, waveId);
        },
      };
    });
    return rows
      .filter((row) => matchesTerm(parsed.term, row.searchable))
      .toSorted(
        (left, right) =>
          Number(right.activeCount > 0) - Number(left.activeCount > 0) ||
          right.latestMs - left.latestMs,
      )
      .map(({ latestMs: _latestMs, searchable: _searchable, ...row }) => row);
  }, [mode, parsed.term, setCommandPaletteOpen, shell.threadsById, subagentTelemetryByKey, t]);

  const fileEntries = useMemo<ReadonlyArray<FileResultEntry>>(() => {
    if (mode !== "files") return [];
    // The latest op drives the display; writer presence survives later reads of the same path.
    interface Touch {
      readonly seat: InspectableSeat;
      readonly op: WireSubagentWorkingSetEntry["op"];
      readonly at: number;
      readonly hasWrite: boolean;
    }
    const touchesByPath = new Map<string, Map<string, Touch>>();
    for (const seat of indexedSeats) {
      for (const item of seat.workingSet) {
        const path = normalizeWorkingPath(item.path);
        if (path.length === 0) continue;
        const bySeat = touchesByPath.get(path) ?? new Map<string, Touch>();
        const previous = bySeat.get(seat.key);
        const wrote = item.op === "edit" || item.op === "write";
        const latest = previous === undefined || item.at >= previous.at;
        bySeat.set(seat.key, {
          seat,
          op: latest ? item.op : previous.op,
          at: latest ? item.at : previous.at,
          hasWrite: wrote || previous?.hasWrite === true,
        });
        touchesByPath.set(path, bySeat);
      }
    }
    const rows: Array<FileResultEntry & { readonly at: number }> = [];
    for (const [path, bySeat] of touchesByPath) {
      if (!matchesTerm(parsed.term, [path])) continue;
      const touches = [...bySeat.values()].toSorted((left, right) => right.at - left.at);
      const latest = touches[0]!;
      // Two live seats writing the same path in one checkout (cwd, else mission) collide.
      const writersByScope = new Map<string, number>();
      for (const touch of touches) {
        if (!isSeatLive(touch.seat) || !touch.hasWrite) continue;
        const scope = touch.seat.cwd ?? touch.seat.owningThreadId;
        writersByScope.set(scope, (writersByScope.get(scope) ?? 0) + 1);
      }
      const collision = [...writersByScope.values()].some((count) => count > 1);
      const target =
        touches.find((touch) => isSeatLive(touch.seat) && touch.hasWrite) ??
        touches.find((touch) => isSeatLive(touch.seat)) ??
        latest;
      rows.push({
        kind: "file",
        id: `file:${path}`,
        path,
        op: latest.op,
        seatTitles: touches.map((touch) => seatTitle(touch.seat)),
        collision,
        at: latest.at,
        run: () => inspectSeatAndClose(target.seat, () => setCommandPaletteOpen(false)),
      });
    }
    return rows
      .toSorted(
        (left, right) => Number(right.collision) - Number(left.collision) || right.at - left.at,
      )
      .slice(0, FILE_RESULT_LIMIT)
      .map(({ at: _at, ...row }) => row);
  }, [indexedSeats, mode, parsed.term, setCommandPaletteOpen]);

  const sections = useMemo<ReadonlyArray<PaletteSection>>(() => {
    const groupsByMode = (): ReadonlyArray<Omit<PaletteSection, "offset">> => {
      switch (mode) {
        case "seats":
          return [{ label: t("Live Seats"), entries: seatEntries }];
        case "approvals":
          return [{ label: t("Pending Approvals"), entries: approvalEntries }];
        case "context":
          return [{ label: t("Context Pressure"), entries: contextEntries }];
        case "verbs":
          // Destructive stops come last so a bare `>` never highlights one by default.
          return [
            { label: t("Wave Actions"), entries: waveVerbEntries.reviews },
            { label: t("Rosters"), entries: rosterEntries },
            { label: t("Stop Waves"), entries: waveVerbEntries.stops },
          ];
        case "waves":
          return [{ label: t("Waves"), entries: waveEntries }];
        case "files":
          return [{ label: t("Working Set"), entries: fileEntries }];
        case "default":
          return isEmptyQuery
            ? [
                {
                  label: t("Quick Actions"),
                  entries: quickActions.slice(0, EMPTY_QUERY_PRIMARY_ACTION_COUNT),
                },
                { label: activeThread ? t("This Thread") : t("Draft"), entries: threadActions },
                { label: t("Workspace"), entries: workspaceEntries },
                { label: t("Live Seats"), entries: seatEntries },
                { label: t("Recent Threads"), entries: threadResults },
                {
                  label: t("More Actions"),
                  entries: quickActions.slice(EMPTY_QUERY_PRIMARY_ACTION_COUNT),
                },
              ]
            : [
                { label: t("Actions"), entries: filteredActions },
                { label: t("Live Seats"), entries: seatEntries },
                { label: t("Threads"), entries: threadResults },
              ];
      }
    };
    const groups = groupsByMode().filter((group) => group.entries.length > 0);
    return groups.map((group, index) => ({
      ...group,
      offset: groups.slice(0, index).reduce((sum, prior) => sum + prior.entries.length, 0),
    }));
  }, [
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
  ]);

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
    armedStop === null
      ? undefined
      : allEntries.find(
          (entry): entry is QuickActionEntry & { readonly confirm: StopWaveBinding } =>
            entry.kind === "action" && sameStopBinding(entry.confirm, armedStop),
        );

  const executeEntry = (entry: PaletteEntry | undefined) => {
    if (!entry || isEntryDisabled(entry)) return;
    if (entry.kind === "action" && entry.confirm !== undefined) {
      if (!sameStopBinding(armedStop, entry.confirm)) {
        setArmedStop(entry.confirm);
        return;
      }
      setArmedStop(null);
    }
    if (entry.kind === "thread") {
      selectThread(entry.threadId);
      setCommandPaletteOpen(false);
      return;
    }
    entry.run();
  };

  const respondInline = (entry: ApprovalResultEntry, approve: boolean) => {
    if (entry.inline === null || respondingKeys.has(entry.id)) return;
    const store = useCockpitStore.getState();
    const liveRow = deriveAttentionInbox(store.shell).find((row) => row.key === entry.row.key);
    if (liveRow === undefined) return;
    const verified = resolveInlineApproval(liveRow, [
      store.activeThread.projection,
      store.inspectedChild.activeThread.projection,
    ]);
    if (
      verified === null ||
      verified.threadId !== entry.inline.threadId ||
      verified.requestId !== entry.inline.requestId ||
      verified.payloadKey !== entry.inline.payloadKey
    ) {
      return;
    }
    setRespondingKeys((current) => new Set(current).add(entry.id));
    void dispatchCommand({
      type: "runtime-request.respond",
      commandId: newClientId("cmd"),
      threadId: verified.threadId,
      requestId: verified.requestId,
      decision: approve ? "accept" : "decline",
    })
      .catch((error: unknown) =>
        useCockpitStore.getState().setLastError(
          approve
            ? t("Could not approve request: {error}", {
                error: error instanceof Error ? error.message : String(error),
              })
            : t("Could not deny request: {error}", {
                error: error instanceof Error ? error.message : String(error),
              }),
        ),
      )
      .finally(() =>
        setRespondingKeys((current) => {
          const next = new Set(current);
          next.delete(entry.id);
          return next;
        }),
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
    pressedApprovalRef.current = null;
    setQuery(nextValue);
    setSelectedIndex(0);
    setFilterIntentId((n) => n + 1);
    setArmedStop(null);
    setRosterLaunch((current) => (current?.status === "failed" ? null : current));
  };

  const applyVerbHint = (insert: string) => {
    changeQuery(insert);
    inputRef.current?.focus();
  };

  const cancelArmedStop = () => {
    setArmedStop(null);
    inputRef.current?.focus();
  };

  const moveSelection = (delta: 1 | -1) => {
    if (allEntries.length === 0) return;
    pressedApprovalRef.current = null;
    setArmedStop(null);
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
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Tab") {
      handleModalFocusTrap(event, dialogRef.current);
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      if (armedEntry !== undefined) {
        cancelArmedStop();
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
      if (event.shiftKey && !event.altKey && canOpenBeside(entry)) {
        openEntryBeside(entry);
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
          {action.icon}
          <span className="truncate font-medium">{action.label}</span>
        </span>
        <span className="flex shrink-0 items-center gap-1.5">
          {sameStopBinding(armedStop, action.confirm)
            ? renderStamp({ label: t("CONFIRM"), tone: "critical" })
            : null}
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
    const beside = canOpenBeside(entry);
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
            onClick={() => openEntryBeside(entry)}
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
    const busy = respondingKeys.has(entry.id);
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
          <span className="ghost-cmd-brand">
            GHOST<span className="ghost-cmd-brand-sep">{"//"}</span>CMD
          </span>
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
          <div role="alert" className="ghost-cmd-notice" data-tone="critical">
            <OctagonX className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span className="ghost-cmd-notice-copy">
              {armedEntry.confirm.seatCount === 1
                ? t(
                    "Stop {wave}? {count} live seat will be interrupted. Enter confirms, Esc cancels.",
                    { wave: armedEntry.confirm.label, count: armedEntry.confirm.seatCount },
                  )
                : t(
                    "Stop {wave}? {count} live seats will be interrupted. Enter confirms, Esc cancels.",
                    { wave: armedEntry.confirm.label, count: armedEntry.confirm.seatCount },
                  )}
            </span>
            <button
              type="button"
              className="ghost-cmd-act"
              onKeyDown={(event) => {
                if (event.key === "Enter" || event.key === " ") event.stopPropagation();
              }}
              onClick={cancelArmedStop}
            >
              {t("Cancel")}
            </button>
            <button
              type="button"
              className="ghost-cmd-act"
              data-tone="deny"
              onKeyDown={(event) => {
                if (event.key === "Enter" || event.key === " ") event.stopPropagation();
              }}
              onClick={() => executeEntry(armedEntry)}
            >
              {armedEntry.confirm.seatCount === 1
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
            {canOpenBeside(highlighted) ? (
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
