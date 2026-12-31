import type {
  WireOrchestrationProjectShell,
  WireOrchestrationV2ChiefOfStaffScope,
  WireOrchestrationV2SearchThreadsResult,
  WireOrchestrationV2SubagentSummary,
  WireOrchestrationV2ThreadProjection,
  WireOrchestrationV2ThreadShell,
  WireSubagentTelemetryEntry,
  WireSubagentWorkingSetEntry,
  WireTeamRoster,
} from "@hobotnica/contracts/cockpitWireTypes";
import { resolveRosters } from "@hobotnica/shared/rosterMatch";

import { sourceText, type Translator } from "../i18n/index.ts";
import {
  formatAttentionActionKindLabel,
  resolveInlineApproval,
  type InlineApproval,
} from "../state/approvalResolution.ts";
import { deriveAttentionInbox, type AttentionInboxRow } from "../state/attentionInbox.ts";
import {
  groupFleetAgentsByWave,
  isShellRuntimeRequestOperatorTargeted,
  selectFleetAgentsForThread,
  type FleetWaveGroup,
} from "../state/fleetReducer.ts";
import { deriveWaveDisplayLabel } from "../state/fleetWaveLabel.ts";
import { isListedOrchestratorThread, isThreadSettled } from "../state/shellReducer.ts";
import type { InspectedChildTarget } from "../state/store/types.ts";
import {
  formatSeatWaitState,
  resolveSeatWaitState,
  type SeatWaitState,
} from "../state/seatWaitState.ts";
import { selectContextWindowUsage, type ThreadContextWindowUsage } from "../state/threadSync.ts";
import { normalizeWorkingPath } from "../state/valueHelpers.ts";

const EMPTY_QUERY_PRIMARY_ACTION_COUNT = 6;
const EMPTY_QUERY_SEAT_LIMIT = 4;
const FUZZY_SEAT_LIMIT = 6;
const SEAT_RESULT_LIMIT = 40;
const FILE_RESULT_LIMIT = 60;
const RECENT_SEAT_WINDOW_MS = 30 * 60_000;
const TERMINAL_SEAT_PHASES = new Set<WireSubagentTelemetryEntry["phase"]>([
  "completed",
  "failed",
  "interrupted",
]);

type PaletteMode = "default" | "seats" | "approvals" | "context" | "verbs" | "waves" | "files";
type StampTone = "working" | "warn" | "critical" | "success" | "muted" | "brand" | "cyan";

interface ParsedPaletteQuery {
  readonly mode: PaletteMode;
  readonly term: string;
  readonly rosterOnly: boolean;
}

/** What a destructive wave stop was armed against; any drift re-arms instead of stopping. */
export interface StopWaveBinding {
  readonly kind: "stop-wave";
  readonly threadId: string;
  readonly waveId: string;
  readonly durable: boolean;
  readonly targetSubagentIds: ReadonlyArray<string>;
  readonly seatCount: number;
  readonly label: string;
}

export function createStopWaveBinding(input: {
  readonly threadId: string;
  readonly waveId: string;
  readonly durable: boolean;
  readonly subagentIds: ReadonlyArray<string>;
  readonly label: string;
}): StopWaveBinding {
  const targetSubagentIds = [...new Set(input.subagentIds)].toSorted();
  return {
    kind: "stop-wave",
    threadId: input.threadId,
    waveId: input.waveId,
    durable: input.durable,
    targetSubagentIds,
    seatCount: targetSubagentIds.length,
    label: input.label,
  };
}

/** The Chief of Staff a role change was armed against; another holder re-arms instead. */
export interface ReplaceChiefBinding {
  readonly kind: "replace-chief";
  readonly threadId: string;
  readonly scope: WireOrchestrationV2ChiefOfStaffScope;
  readonly holderId: string;
  readonly holderTitle: string;
}

export type PaletteConfirmBinding = StopWaveBinding | ReplaceChiefBinding;

export type PaletteActionIcon =
  | "activity"
  | "alert"
  | "alert-needs-you"
  | "archive"
  | "archive-restore"
  | "arrow-left"
  | "arrow-right"
  | "bell"
  | "chief"
  | "cols-two"
  | "cols-three"
  | "cpu"
  | "external-link"
  | "folder-plus"
  | "git-fork"
  | "keyboard"
  | "layout-panel-left"
  | "list-todo"
  | "maximize"
  | "minimize"
  | "network"
  | "panel-right"
  | "plus"
  | "radio"
  | "refresh"
  | "server"
  | "settings"
  | "split"
  | "stop-wave"
  | "undo"
  | "waves";

export interface QuickActionEntry {
  readonly kind: "action";
  readonly id: string;
  readonly label: string;
  /** English label, so a translated palette still matches the original command name. */
  readonly sourceLabel: string;
  readonly keywords: string;
  readonly shortcut?: string;
  readonly disabled?: boolean;
  readonly disabledReason?: string;
  readonly icon: PaletteActionIcon;
  /** What the action touches, such as the thread a jump opens. */
  readonly detail?: string;
  /** Thread the action opens, which can also open beside the current one. */
  readonly besideThreadId?: string;
  readonly confirm?: PaletteConfirmBinding;
  readonly run: () => void;
}

export interface ThreadResultEntry {
  readonly kind: "thread";
  readonly id: string;
  readonly threadId: string;
  readonly title: string;
  readonly project: WireOrchestrationProjectShell | null;
  readonly projectTitle: string | null;
  readonly settled: boolean;
  readonly branch: string | null;
  readonly snippet: string | null;
  readonly chiefOfStaffScope: WireOrchestrationV2ChiefOfStaffScope | null;
}

export interface SeatStamp {
  readonly label: string;
  readonly tone: StampTone;
}

export type InspectableSeat = WireSubagentTelemetryEntry & {
  readonly origin: InspectedChildTarget["origin"];
};

export interface SeatResultEntry {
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

export interface ApprovalAnchor {
  readonly intentId: number;
  readonly entryId: string | null;
  readonly payloadKey: string | null;
  readonly stale: boolean;
}

export interface ApprovalResultEntry {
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

export interface ContextResultEntry {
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

export interface RosterResultEntry {
  readonly kind: "roster";
  readonly id: string;
  readonly roster: WireTeamRoster;
  readonly keyword: string;
  readonly source: "saved" | "repo";
  readonly recent: boolean;
  readonly prompt: string | null;
  readonly run: () => void;
}

export interface FileResultEntry {
  readonly kind: "file";
  readonly id: string;
  readonly path: string;
  readonly op: WireSubagentWorkingSetEntry["op"];
  readonly seatTitles: ReadonlyArray<string>;
  readonly collision: boolean;
  readonly run: () => void;
}

export interface WaveResultEntry {
  readonly kind: "wave";
  readonly id: string;
  readonly label: string;
  readonly threadTitle: string;
  readonly activeCount: number;
  readonly totalCount: number;
  readonly needsYouCount: number;
  readonly run: () => void;
}

export type OperatorEntry =
  | SeatResultEntry
  | ApprovalResultEntry
  | ContextResultEntry
  | RosterResultEntry
  | FileResultEntry
  | WaveResultEntry;

export type PaletteEntry = QuickActionEntry | ThreadResultEntry | OperatorEntry;

export interface PaletteSection {
  readonly label: string;
  readonly entries: ReadonlyArray<PaletteEntry>;
  readonly offset: number;
}

export const MODE_STAMPS: Readonly<Record<PaletteMode, SeatStamp>> = {
  default: { label: "READY", tone: "cyan" },
  seats: { label: "@SEAT", tone: "working" },
  approvals: { label: "!AP", tone: "warn" },
  context: { label: "CTX", tone: "brand" },
  verbs: { label: ">VERB", tone: "brand" },
  waves: { label: "#WAVE", tone: "cyan" },
  files: { label: "/FILE", tone: "cyan" },
};

export const VERB_HINTS: ReadonlyArray<{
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

export function emptyModeCopy(mode: PaletteMode, t: Translator): string {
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

export function workingSetOpLabel(op: WireSubagentWorkingSetEntry["op"], t: Translator): string {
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
export function parsePaletteQuery(raw: string): ParsedPaletteQuery {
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
      awaitingAdmission: seat.awaitingAdmission,
      lastTurnActivityAtMs: seat.lastTurnActivityAtMs,
      phase: seat.phase,
      activeToolName: seat.activeToolName,
      pendingBackgroundTasks: child?.pendingBackgroundTasks?.length ?? 0,
      blockedOnThreadWait: child?.blockedOnThreadWait === true,
      activeSubagentCount: child?.activeSubagentCount ?? 0,
    },
    running,
    nowMs,
  );
}

export function sameStopBinding(
  left: StopWaveBinding | null | undefined,
  right: StopWaveBinding | null | undefined,
): boolean {
  if (
    left == null ||
    right == null ||
    left.threadId !== right.threadId ||
    left.waveId !== right.waveId ||
    left.durable !== right.durable ||
    left.targetSubagentIds.length !== right.targetSubagentIds.length
  ) {
    return false;
  }
  return left.targetSubagentIds.every((id, index) => id === right.targetSubagentIds[index]);
}

export function sameConfirmBinding(
  left: PaletteConfirmBinding | null | undefined,
  right: PaletteConfirmBinding | null | undefined,
): boolean {
  if (left?.kind === "replace-chief" && right?.kind === "replace-chief") {
    return (
      left.threadId === right.threadId &&
      left.scope === right.scope &&
      left.holderId === right.holderId
    );
  }
  return left?.kind === "stop-wave" && right?.kind === "stop-wave" && sameStopBinding(left, right);
}

function seatHasOperatorGate(
  seat: WireSubagentTelemetryEntry,
  threadsById: Readonly<Record<string, WireOrchestrationV2ThreadShell>>,
): boolean {
  if (seat.workState === "paused" || seat.lifecycle?.phase === "paused") return false;
  if (!isSeatLive(seat)) return false;
  let hasOperatorPending = false;
  let parentPendingCount = 0;
  for (const action of seat.pendingActions) {
    if (action.audience === "parent") parentPendingCount += 1;
    else hasOperatorPending = true;
  }
  if (hasOperatorPending) return true;
  const childShell = seat.childThreadId === null ? null : (threadsById[seat.childThreadId] ?? null);
  if (childShell !== null) {
    if (
      (childShell.pendingOperatorActions?.length ?? 0) > 0 ||
      (typeof childShell.pendingOperatorActionCount === "number" &&
        childShell.pendingOperatorActionCount > 0) ||
      isShellRuntimeRequestOperatorTargeted(childShell, parentPendingCount)
    ) {
      return true;
    }
  }
  if (parentPendingCount > 0) return false;
  if (seat.phase !== "awaiting_approval") return false;
  if (
    childShell !== null &&
    (Array.isArray(childShell.pendingOperatorActions) ||
      typeof childShell.pendingOperatorActionCount === "number" ||
      childShell.pendingRuntimeRequest !== null)
  ) {
    return false;
  }
  return true;
}

function describeSeatStamp(
  seat: WireSubagentTelemetryEntry,
  threadsById: Readonly<Record<string, WireOrchestrationV2ThreadShell>>,
  wait: SeatWaitState | null,
  t: Translator,
): SeatStamp {
  if (seat.workState === "paused") return { label: t("PAUSED"), tone: "warn" };
  if (seat.phase === "failed") return { label: t("FAILED"), tone: "critical" };
  if (seat.phase === "interrupted") return { label: t("STOPPED"), tone: "muted" };
  if (seat.phase === "completed" || seat.completedAtMs !== null) {
    return { label: t("DONE"), tone: "success" };
  }
  if (seatHasOperatorGate(seat, threadsById)) {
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
  if (seat.awaitingAdmission === true) return { label: t("QUEUED"), tone: "muted" };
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

export function appendDraftText(current: string, text: string): string {
  return current.trim().length === 0 ? text : `${current.trimEnd()}\n\n${text}`;
}

export function isEntryDisabled(entry: PaletteEntry): boolean {
  return entry.kind === "action" && entry.disabled === true;
}

export function findFirstEnabledIndex(entries: ReadonlyArray<PaletteEntry>): number {
  const index = entries.findIndex((entry) => !isEntryDisabled(entry));
  return index === -1 ? 0 : index;
}

export function hasAltRun(entry: PaletteEntry | undefined): entry is SeatResultEntry & {
  readonly altRun: () => void;
} {
  return entry?.kind === "seat" && entry.altRun !== undefined;
}

/**
 * Anchors !ap highlighting to the reviewed request and inline payload so external insertions
 * keep focus on the same request and external removals or payload drift suppress chords until
 * deliberate navigation or a fresh filter entry.
 */
export function resolveApprovalAnchor(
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

/** Matches title, branch, project and, from the start of a word, the Chief of Staff role. */
export function matchesThreadSearch(
  thread: WireOrchestrationV2ThreadShell,
  projectTitle: string | undefined,
  lowerQuery: string,
  t: Translator,
): boolean {
  if (
    lowerQuery.length === 0 ||
    thread.title.toLowerCase().includes(lowerQuery) ||
    (thread.branch ?? "").toLowerCase().includes(lowerQuery) ||
    (projectTitle ?? "").toLowerCase().includes(lowerQuery)
  ) {
    return true;
  }
  const scope = thread.chiefOfStaffScope;
  if (scope === undefined) return false;
  const role = scope === "global" ? t("Global Chief of Staff") : t("Project Chief of Staff");
  const terms = [scope, "cos", scope, "chief of staff", t("CoS"), role].join(" ").toLowerCase();
  return ` ${terms}`.includes(` ${lowerQuery}`);
}

export function buildThreadResults({
  mode = "default",
  trimmedQuery,
  threadsById,
  archivedThreadsById,
  projectsById,
  activeRemoteData,
  t,
}: {
  readonly mode?: PaletteMode | undefined;
  readonly trimmedQuery: string;
  readonly threadsById: Readonly<Record<string, WireOrchestrationV2ThreadShell>>;
  readonly archivedThreadsById?: Readonly<Record<string, unknown>> | undefined;
  readonly projectsById: Readonly<Record<string, WireOrchestrationProjectShell>>;
  readonly activeRemoteData: WireOrchestrationV2SearchThreadsResult | null;
  readonly t: Translator;
}): ReadonlyArray<ThreadResultEntry> {
  if (mode !== "default") return [];
  const trimmed = trimmedQuery.toLowerCase();
  const isArchived = (threadId: string) =>
    archivedThreadsById !== undefined && Object.hasOwn(archivedThreadsById, threadId);
  const byThreadId = new Map<string, ThreadResultEntry>();

  const addLocalThread = (thread: WireOrchestrationV2ThreadShell, snippet: string | null) => {
    if (isArchived(thread.id) || !isListedOrchestratorThread(thread)) return;
    const project = projectsById[thread.projectId] ?? null;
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
      chiefOfStaffScope: thread.chiefOfStaffScope ?? null,
    });
  };

  // Filter before sorting so non-matching threads do not enter the comparator.
  const matchingLocalThreads: Array<WireOrchestrationV2ThreadShell> = [];
  for (const thread of Object.values(threadsById)) {
    if (isArchived(thread.id) || !isListedOrchestratorThread(thread)) continue;
    if (!matchesThreadSearch(thread, projectsById[thread.projectId]?.title, trimmed, t)) continue;
    matchingLocalThreads.push(thread);
  }
  matchingLocalThreads.sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  const cappedLocalThreads =
    trimmed.length === 0 ? matchingLocalThreads.slice(0, 8) : matchingLocalThreads;
  for (const thread of cappedLocalThreads) {
    addLocalThread(thread, null);
  }

  if (activeRemoteData !== null) {
    const remoteThreadsById = new Map<string, WireOrchestrationV2ThreadShell>();
    for (const remoteThread of activeRemoteData.threads ?? []) {
      remoteThreadsById.set(remoteThread.id, remoteThread);
    }

    for (const match of activeRemoteData.matches) {
      if (isArchived(match.threadId)) continue;
      // Match NavRail precedence: explicit archive > live shell row > remote-only row.
      const knownThread =
        threadsById[match.threadId] ?? remoteThreadsById.get(match.threadId) ?? null;
      if (knownThread && !isListedOrchestratorThread(knownThread)) continue;
      const existing = byThreadId.get(match.threadId);
      const project = projectsById[knownThread?.projectId ?? match.projectId] ?? null;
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
        chiefOfStaffScope: knownThread?.chiefOfStaffScope ?? null,
      });
    }

    for (const remoteThread of activeRemoteData.threads ?? []) {
      if (isArchived(remoteThread.id) || byThreadId.has(remoteThread.id)) continue;
      const liveThread = threadsById[remoteThread.id] ?? remoteThread;
      addLocalThread(liveThread, null);
    }
  }

  return [...byThreadId.values()];
}

export function buildIndexedSeats({
  mode,
  nowMs,
  subagentTelemetryByKey,
}: {
  readonly mode: PaletteMode;
  readonly nowMs: number;
  readonly subagentTelemetryByKey: Readonly<Record<string, WireSubagentTelemetryEntry>>;
}): ReadonlyArray<InspectableSeat> {
  if (mode !== "default" && mode !== "seats" && mode !== "files") return [];
  return Object.values(subagentTelemetryByKey)
    .filter(isInspectableSeat)
    .filter((seat) => isSeatLive(seat) || nowMs - seat.updatedAtMs <= RECENT_SEAT_WINDOW_MS)
    .toSorted(
      (left, right) =>
        Number(isSeatLive(right)) - Number(isSeatLive(left)) ||
        right.updatedAtMs - left.updatedAtMs,
    );
}

export function buildSeatEntries({
  mode,
  parsedTerm,
  trimmedQuery,
  indexedSeats,
  threadsById,
  nowMs,
  onInspectSeat,
  onOpenSeatWorkspace,
  t,
}: {
  readonly mode: PaletteMode;
  readonly parsedTerm: string;
  readonly trimmedQuery: string;
  readonly indexedSeats: ReadonlyArray<InspectableSeat>;
  readonly threadsById: Readonly<Record<string, WireOrchestrationV2ThreadShell>>;
  readonly nowMs: number;
  readonly onInspectSeat: (seat: InspectableSeat) => void;
  readonly onOpenSeatWorkspace: (workspacePath: string) => void;
  readonly t: Translator;
}): ReadonlyArray<SeatResultEntry> {
  if (mode !== "default" && mode !== "seats") return [];
  const term = mode === "seats" ? parsedTerm : trimmedQuery;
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
    const threadTitle = threadsById[seat.owningThreadId]?.title || t("Untitled thread");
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
    const wait = resolvePaletteSeatWait(seat, threadsById, nowMs);
    const flatline = wait?.kind === "flatline";
    const workspacePath =
      seat.cwd ??
      (seat.childThreadId === null
        ? null
        : (threadsById[seat.childThreadId]?.worktreePath ?? null));
    entries.push({
      kind: "seat",
      id: `seat:${seat.key}`,
      seat,
      title,
      threadTitle,
      stamp: describeSeatStamp(seat, threadsById, wait, t),
      tokens: seatTokenCount(seat),
      flatline,
      run: () => onInspectSeat(seat),
      ...(workspacePath === null ? {} : { altRun: () => onOpenSeatWorkspace(workspacePath) }),
    });
  }
  return entries;
}

export interface PaletteApprovalSnapshot {
  readonly rows: ReadonlyArray<AttentionInboxRow>;
  readonly destinationTitlesById: Readonly<Record<string, string>>;
  readonly projectsById: Readonly<Record<string, WireOrchestrationProjectShell>>;
}

export function buildApprovalEntries({
  mode,
  parsedTerm,
  shell,
  snapshot,
  activeProjection,
  inspectedProjection,
  onRunApproval,
  t,
}: {
  readonly mode: PaletteMode;
  readonly parsedTerm: string;
  readonly shell?: Parameters<typeof deriveAttentionInbox>[0] | undefined;
  readonly snapshot?: PaletteApprovalSnapshot | undefined;
  readonly activeProjection: WireOrchestrationV2ThreadProjection | null;
  readonly inspectedProjection: WireOrchestrationV2ThreadProjection | null;
  readonly onRunApproval: (row: AttentionInboxRow, toTriage: boolean) => void;
  readonly t: Translator;
}): ReadonlyArray<ApprovalResultEntry> {
  if (mode !== "approvals") return [];
  const rows = snapshot ? snapshot.rows : shell ? deriveAttentionInbox(shell) : [];
  const projectsById = snapshot?.projectsById ?? shell?.projectsById ?? {};
  const projections = [activeProjection, inspectedProjection];
  const entries: Array<ApprovalResultEntry> = [];
  for (const row of rows) {
    const destinationTitle =
      snapshot?.destinationTitlesById[row.destination] ??
      shell?.threadsById[row.destination]?.title ??
      row.thread.title;
    const project = projectsById[row.thread.projectId] ?? null;
    const isBackgroundTask = row.backgroundTask !== undefined;
    const sourceKindLabel = isBackgroundTask
      ? "ACTION NEEDED"
      : row.action === null
        ? "MORE"
        : row.action.kind.toUpperCase();
    const kindLabel = isBackgroundTask
      ? t("ACTION NEEDED")
      : formatAttentionActionKindLabel(row.action?.kind ?? null, t);
    const threadTitle = destinationTitle || t("Untitled thread");
    const fields = [
      row.label,
      kindLabel,
      sourceKindLabel,
      ...(isBackgroundTask ? ["question", t("QUESTION")] : []),
      threadTitle,
      project?.title,
    ];
    if (!matchesTerm(parsedTerm, fields)) continue;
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
      run: () => onRunApproval(row, toTriage),
    });
  }
  return entries;
}

export function buildContextEntries({
  mode,
  parsedTerm,
  activeProjection,
  inspectedProjection,
  inspectedTarget,
  onSelectContext,
  t,
}: {
  readonly mode: PaletteMode;
  readonly parsedTerm: string;
  readonly activeProjection: WireOrchestrationV2ThreadProjection | null;
  readonly inspectedProjection: WireOrchestrationV2ThreadProjection | null;
  readonly inspectedTarget: InspectedChildTarget | null;
  readonly onSelectContext: (threadId: string, target: InspectedChildTarget | null) => void;
  readonly t: Translator;
}): ReadonlyArray<ContextResultEntry> {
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
    if (!matchesTerm(parsedTerm, [title])) continue;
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
        usage.cachedInputTokens === undefined ? null : (usage.cachedInputTokens / maxTokens) * 100,
      thresholdPercent:
        usage.autoCompactThreshold === undefined
          ? null
          : (usage.autoCompactThreshold / maxTokens) * 100,
      run: () => onSelectContext(threadId, target),
    });
  }
  return rows
    .toSorted((left, right) => right.percent - left.percent)
    .map((row, index) => ({ ...row, rank: index + 1 }));
}

export function buildRosterEntries({
  mode,
  parsedTerm,
  subagentTelemetryByKey,
  localRosters,
  repoRosters,
  onDispatchRoster,
  onPrefillRosterDraft,
}: {
  readonly mode: PaletteMode;
  readonly parsedTerm: string;
  readonly subagentTelemetryByKey: Readonly<Record<string, WireSubagentTelemetryEntry>>;
  readonly localRosters: ReadonlyArray<WireTeamRoster>;
  readonly repoRosters: ReadonlyArray<WireTeamRoster>;
  readonly onDispatchRoster?: (roster: WireTeamRoster, keyword: string, prompt: string) => void;
  readonly onPrefillRosterDraft?: (keyword: string) => void;
}): ReadonlyArray<RosterResultEntry> {
  if (mode !== "verbs") return [];
  const colon = parsedTerm.indexOf(":");
  const nameTerm = colon === -1 ? parsedTerm : parsedTerm.slice(0, colon);
  const prompt = colon === -1 ? "" : parsedTerm.slice(colon + 1).trim();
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
        keyword,
        source: localIds.has(roster.id) ? ("saved" as const) : ("repo" as const),
        recent: lastUsed(roster) > 0,
        prompt: prompt.length > 0 ? prompt : null,
        run: () => {
          if (prompt.length > 0) {
            onDispatchRoster?.(roster, keyword, prompt);
            return;
          }
          onPrefillRosterDraft?.(keyword);
        },
      };
    });
}

export function buildActiveWaves({
  mode,
  rosterOnly,
  activeThreadId,
  subagentTelemetryByKey,
  threadSubagents,
  activeProjection,
  threadsById,
}: {
  readonly mode: PaletteMode;
  readonly rosterOnly: boolean;
  readonly activeThreadId: string | null;
  readonly subagentTelemetryByKey: Readonly<Record<string, WireSubagentTelemetryEntry>>;
  readonly threadSubagents: ReadonlyArray<WireOrchestrationV2SubagentSummary>;
  readonly activeProjection: WireOrchestrationV2ThreadProjection | null;
  readonly threadsById: Readonly<Record<string, WireOrchestrationV2ThreadShell>>;
}): ReadonlyArray<FleetWaveGroup> {
  if (mode !== "verbs" || rosterOnly || activeThreadId === null) return [];
  const agents = selectFleetAgentsForThread({
    threadId: activeThreadId,
    telemetryByKey: subagentTelemetryByKey,
    summaries: threadSubagents,
    projection: activeProjection,
  });
  return groupFleetAgentsByWave(agents, "all", threadsById).toSorted(
    (left, right) => right.startedAtMs - left.startedAtMs,
  );
}

export function buildWaveVerbEntries({
  activeThreadId,
  activeWaves,
  parsedTerm,
  onStopWave,
  onDraftReview,
  t,
}: {
  readonly activeThreadId: string | null;
  readonly activeWaves: ReadonlyArray<FleetWaveGroup>;
  readonly parsedTerm: string;
  readonly onStopWave: (params: {
    readonly threadId: string;
    readonly waveId: string;
    readonly subagentIds: ReadonlyArray<string>;
    readonly durable: boolean;
    readonly label: string;
  }) => void;
  readonly onDraftReview: (params: {
    readonly threadId: string;
    readonly originalLabel: string;
    readonly totalCount: number;
  }) => void;
  readonly t: Translator;
}): {
  readonly reviews: ReadonlyArray<QuickActionEntry>;
  readonly stops: ReadonlyArray<QuickActionEntry>;
} {
  if (activeThreadId === null || activeWaves.length === 0) return { reviews: [], stops: [] };
  const threadId = activeThreadId;
  const stops: Array<QuickActionEntry> = [];
  for (const wave of activeWaves) {
    const label = deriveWaveDisplayLabel(wave);
    const original = deriveWaveDisplayLabel(wave, undefined, sourceText);
    const stoppable = wave.agents.filter((agent) => agent.isActive || agent.isPaused);
    if (stoppable.length === 0) continue;
    const durable = wave.agents.some((agent) => agent.seatIndex !== undefined);
    const confirm = createStopWaveBinding({
      threadId,
      waveId: wave.waveId,
      durable,
      subagentIds: stoppable.map((agent) => agent.subagentId),
      label,
    });
    stops.push({
      kind: "action",
      id: `wave-stop:${wave.waveId}`,
      label: t("Stop wave · {wave}", { wave: label }),
      sourceLabel: `Stop wave · ${original}`,
      keywords: `stop wave halt cancel kill ${confirm.seatCount} active`,
      icon: "stop-wave",
      confirm,
      run: () =>
        onStopWave({
          threadId,
          waveId: wave.waveId,
          subagentIds: confirm.targetSubagentIds,
          durable,
          label,
        }),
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
      icon: "waves",
      run: () =>
        onDraftReview({
          threadId,
          originalLabel: original,
          totalCount: wave.totalCount,
        }),
    });
  }
  const matches = (verb: QuickActionEntry) =>
    matchesTerm(parsedTerm, [verb.label, verb.sourceLabel, verb.keywords]);
  return { reviews: reviews.filter(matches), stops: stops.filter(matches) };
}

export function buildWaveEntries({
  mode,
  parsedTerm,
  subagentTelemetryByKey,
  threadsById,
  onSelectWave,
  t,
}: {
  readonly mode: PaletteMode;
  readonly parsedTerm: string;
  readonly subagentTelemetryByKey: Readonly<Record<string, WireSubagentTelemetryEntry>>;
  readonly threadsById: Readonly<Record<string, WireOrchestrationV2ThreadShell>>;
  readonly onSelectWave: (threadId: string, waveId: string) => void;
  readonly t: Translator;
}): ReadonlyArray<WaveResultEntry> {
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
    const threadTitle = threadsById[threadId]?.title || t("Untitled thread");
    const rosterName = seats.find((seat) => seat.rosterName)?.rosterName ?? null;
    return {
      kind: "wave" as const,
      id: `wave:${threadId}:${waveId}`,
      label: rosterName ?? t("Wave · {count} seats", { count: seats.length }),
      threadTitle,
      activeCount: seats.filter(isSeatLive).length,
      totalCount: seats.length,
      needsYouCount: seats.filter((seat) => seatHasOperatorGate(seat, threadsById)).length,
      latestMs: Math.max(...seats.map((seat) => seat.updatedAtMs)),
      searchable: [rosterName, threadTitle, waveId, ...seats.map(seatTitle)],
      run: () => onSelectWave(threadId, waveId),
    };
  });
  return rows
    .filter((row) => matchesTerm(parsedTerm, row.searchable))
    .toSorted(
      (left, right) =>
        Number(right.activeCount > 0) - Number(left.activeCount > 0) ||
        right.latestMs - left.latestMs,
    )
    .map(({ latestMs: _latestMs, searchable: _searchable, ...row }) => row);
}

export function buildFileEntries({
  mode,
  parsedTerm,
  indexedSeats,
  onInspectSeat,
}: {
  readonly mode: PaletteMode;
  readonly parsedTerm: string;
  readonly indexedSeats: ReadonlyArray<InspectableSeat>;
  readonly onInspectSeat: (seat: InspectableSeat) => void;
}): ReadonlyArray<FileResultEntry> {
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
    if (!matchesTerm(parsedTerm, [path])) continue;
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
      run: () => onInspectSeat(target.seat),
    });
  }
  return rows
    .toSorted(
      (left, right) => Number(right.collision) - Number(left.collision) || right.at - left.at,
    )
    .slice(0, FILE_RESULT_LIMIT)
    .map(({ at: _at, ...row }) => row);
}

export function buildPaletteSections({
  mode,
  isEmptyQuery,
  hasActiveThread,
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
}: {
  readonly mode: PaletteMode;
  readonly isEmptyQuery: boolean;
  readonly hasActiveThread: boolean;
  readonly quickActions: ReadonlyArray<QuickActionEntry>;
  readonly threadActions: ReadonlyArray<QuickActionEntry>;
  readonly workspaceEntries: ReadonlyArray<QuickActionEntry>;
  readonly filteredActions: ReadonlyArray<QuickActionEntry>;
  readonly threadResults: ReadonlyArray<ThreadResultEntry>;
  readonly seatEntries: ReadonlyArray<SeatResultEntry>;
  readonly approvalEntries: ReadonlyArray<ApprovalResultEntry>;
  readonly contextEntries: ReadonlyArray<ContextResultEntry>;
  readonly rosterEntries: ReadonlyArray<RosterResultEntry>;
  readonly waveVerbEntries: {
    readonly reviews: ReadonlyArray<QuickActionEntry>;
    readonly stops: ReadonlyArray<QuickActionEntry>;
  };
  readonly waveEntries: ReadonlyArray<WaveResultEntry>;
  readonly fileEntries: ReadonlyArray<FileResultEntry>;
  readonly t: Translator;
}): ReadonlyArray<PaletteSection> {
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
              { label: hasActiveThread ? t("This Thread") : t("Draft"), entries: threadActions },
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
}
