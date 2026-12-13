import type {
  WireOrchestrationV2ApprovalRequestTurnItem,
  WireOrchestrationV2ThreadShell,
  WireProviderApprovalOption,
  WireSubagentTelemetryEntry,
} from "@hobotnica/contracts/cockpitWireTypes";

import type { AttentionInboxRow } from "./attentionInbox.ts";
import { computeSeatFlatlineMs } from "./neuralTape.ts";
import { findChildAttentionOwner, isLiveShellThread, type ShellState } from "./shellReducer.ts";

export type TriageCategory = "all" | "approval" | "secret" | "question" | "paused_task" | "stalled";

export const TRIAGE_CATEGORIES: ReadonlyArray<TriageCategory> = [
  "all",
  "approval",
  "secret",
  "question",
  "paused_task",
  "stalled",
];

/** How far a seat can reach: its own worktree, the shared main checkout, or the whole machine. */
export type TriageBlastScope = "worktree" | "main" | "full-access";

export interface TriageBlastRadiusSummary {
  readonly scopeLabel: string;
  readonly scopeDetail: string;
  readonly scopeTone: "mint" | "gold";
  readonly blastScope: TriageBlastScope;
  readonly originLabel: string;
  readonly originDetail: string;
  readonly policyLabel: string;
  readonly policyDetail: string;
  readonly securitySeals: ReadonlyArray<string>;
  readonly provenancePath: ReadonlyArray<string>;
}

const SECRET_SECURITY_SEALS: ReadonlyArray<string> = [
  "DELIVERY: 0600 TMPFS FILE",
  "REDACTED FROM LOGS & EVENTS",
  "THREAD-BOUND HMAC",
];

export function matchesTriageCategory(row: AttentionInboxRow, category: TriageCategory): boolean {
  return category === "all" || row.action?.kind === category;
}

export function countTriageCategories(
  rows: ReadonlyArray<AttentionInboxRow>,
  stalledCount = 0,
): Readonly<Record<TriageCategory, number>> {
  const counts = {
    all: rows.length + stalledCount,
    approval: 0,
    secret: 0,
    question: 0,
    paused_task: 0,
    stalled: stalledCount,
  };
  for (const row of rows) if (row.action) counts[row.action.kind] += 1;
  return counts;
}

function pathBasename(path: string): string {
  const segments = path.split(/[\\/]+/u).filter((segment) => segment.length > 0);
  return segments.at(-1) ?? path;
}

export function deriveTriageBlastRadius(
  row: AttentionInboxRow,
  shell: ShellState,
): TriageBlastRadiusSummary {
  const thread = shell.threadsById[row.thread.id] ?? row.thread;
  const isSeat = thread.lineage.relationshipToParent === "subagent";
  const worktree = thread.worktreePath === null ? null : pathBasename(thread.worktreePath);
  const model = thread.modelSelection.model;
  const runtime = thread.runtimeMode.toUpperCase();
  const scopeSeal = worktree === null ? "RUNS IN MAIN CHECKOUT" : "RUNS IN ISOLATED WORKTREE";

  const ownerId = findChildAttentionOwner(shell.threadsById, thread);
  const projectTitle = shell.projectsById[thread.projectId]?.title ?? "Unknown project";
  // Breadcrumb segments are keyed by label, so a repeated title collapses into one crumb.
  const provenancePath = [
    ...new Set(
      [
        projectTitle,
        ownerId === null ? null : (shell.threadsById[ownerId]?.title ?? null),
        thread.title,
        thread.branch ?? worktree,
      ].filter((segment): segment is string => segment !== null && segment.length > 0),
    ),
  ];

  const policy = ((): Pick<
    TriageBlastRadiusSummary,
    "policyLabel" | "policyDetail" | "securitySeals"
  > => {
    switch (row.action?.kind) {
      case "secret":
        return {
          policyLabel: "0600 TMPFS · ZERO-LEAK",
          policyDetail:
            "The value is sealed into an owner-only tmpfs file for this thread and never enters transcripts, events or logs.",
          securitySeals: SECRET_SECURITY_SEALS,
        };
      case "approval":
        return {
          policyLabel: "SUPERVISED GATE",
          policyDetail: `The agent is blocked until you approve or deny. Runtime mode: ${thread.runtimeMode}.`,
          securitySeals: ["AGENT BLOCKED UNTIL DECISION", `RUNTIME: ${runtime}`, scopeSeal],
        };
      case "question":
        return {
          policyLabel: "OPERATOR CLARIFICATION",
          policyDetail: "The agent is waiting on your answer before it continues this turn.",
          securitySeals: ["AGENT BLOCKED UNTIL ANSWER", "REPLY ROUTED TO THIS THREAD"],
        };
      case "paused_task":
        return {
          policyLabel: "TURN / SEAT LIMIT",
          policyDetail:
            "The delegated seat stopped at its turn or seat budget. Continue it or let it settle.",
          securitySeals: ["SEAT HALTED UNTIL CONTINUED", "PARTIAL SUMMARY PRESERVED"],
        };
      case undefined:
        return {
          policyLabel: "OPERATOR QUEUE",
          policyDetail: "More actions wait in this thread. Open it to resolve them in order.",
          securitySeals: [scopeSeal],
        };
    }
  })();

  return {
    scopeLabel: worktree === null ? "MAIN CHECKOUT" : "ISOLATED WORKTREE",
    scopeDetail: worktree ?? "Primary workspace checkout",
    scopeTone: worktree === null ? "gold" : "mint",
    blastScope:
      thread.runtimeMode === "full-access"
        ? "full-access"
        : worktree === null
          ? "main"
          : "worktree",
    originLabel: isSeat ? "SUBAGENT SEAT" : "ROOT ORCHESTRATOR",
    originDetail: [thread.title, model ? `${thread.providerInstanceId} / ${model}` : null]
      .filter(Boolean)
      .join(" · "),
    ...policy,
    provenancePath,
  };
}

export interface TrayProvenance {
  readonly project: string;
  readonly seat: string;
  readonly checkout: string;
}

/** Compact project · seat · checkout line for a Needs You card raised by `threadId`. */
export function deriveTrayProvenance(
  shell: ShellState,
  threadId: string,
  kind: NonNullable<AttentionInboxRow["action"]>["kind"],
  requestId: string,
  createdAt: string,
): TrayProvenance | null {
  const thread = shell.threadsById[threadId];
  if (thread === undefined) return null;
  const summary = deriveTriageBlastRadius(
    {
      key: requestId,
      thread,
      action: { kind, id: requestId, summary: "", createdAt },
      label: "",
      destination: threadId,
    },
    shell,
  );
  return {
    project: summary.provenancePath[0] ?? "Unknown project",
    seat: summary.originLabel === "SUBAGENT SEAT" ? thread.title : "ROOT",
    checkout: summary.scopeLabel,
  };
}

/** A running seat silent this long with nothing to wait on reads as hung. */
export const FLATLINE_THRESHOLD_MS = 180_000;

export interface SeatWaitSignals {
  readonly lastTurnActivityAtMs?: number | null | undefined;
  readonly pendingBackgroundTasks?: number | undefined;
  readonly blockedOnThreadWait?: boolean | undefined;
}

export type SeatWaitState =
  | { readonly kind: "background"; readonly count: number }
  | { readonly kind: "thread_wait" }
  | { readonly kind: "flatline"; readonly flatlineMs: number };

/**
 * Tells a waiting seat apart from a hung one. Background tasks and thread waits explain the
 * silence, so they win over the flatline; only `running` seats can flatline at all.
 */
export function resolveSeatWaitState(
  seat: SeatWaitSignals,
  running: boolean,
  nowMs: number,
): SeatWaitState | null {
  if (!running) return null;
  const background = seat.pendingBackgroundTasks ?? 0;
  if (background > 0) return { kind: "background", count: background };
  if (seat.blockedOnThreadWait === true) return { kind: "thread_wait" };
  const flatlineMs = computeSeatFlatlineMs(seat.lastTurnActivityAtMs, nowMs);
  return flatlineMs !== null && flatlineMs >= FLATLINE_THRESHOLD_MS
    ? { kind: "flatline", flatlineMs }
    : null;
}

export function formatFlatlineDuration(ms: number): string {
  const minutes = Math.max(0, Math.floor(ms / 60_000));
  if (minutes < 60) return `${minutes}m`;
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
}

export function formatSeatWaitState(state: SeatWaitState): string {
  switch (state.kind) {
    case "background":
      return `⧗ WAITING · ${state.count} BG ${state.count === 1 ? "TASK" : "TASKS"}`;
    case "thread_wait":
      return "⧗ THREAD WAIT";
    case "flatline":
      return `FLATLINE ${formatFlatlineDuration(state.flatlineMs)}`;
  }
}

export interface StalledSeat {
  readonly key: string;
  readonly subagentId: string;
  readonly owningThreadId: string;
  readonly childThreadId: string | null;
  readonly origin: "app_owned" | "provider_native";
  readonly title: string;
  readonly waveId: string | null;
  readonly lastTurnActivityAtMs: number;
  readonly flatlineMs: number;
}

const SETTLED_PHASES = new Set<WireSubagentTelemetryEntry["phase"]>([
  "completed",
  "failed",
  "interrupted",
  "awaiting_approval",
]);

/**
 * Running seats that went silent past the flatline threshold. Gated seats already sit in the
 * approval queue, and seats waiting on background tasks or another thread are not hung.
 */
export function deriveStalledSeats(input: {
  readonly telemetryByKey: Readonly<Record<string, WireSubagentTelemetryEntry>>;
  readonly threadsById: Readonly<Record<string, WireOrchestrationV2ThreadShell>>;
  readonly nowMs: number;
}): ReadonlyArray<StalledSeat> {
  const seats: StalledSeat[] = [];
  for (const entry of Object.values(input.telemetryByKey)) {
    if (entry.origin === "root") continue;
    if (entry.completedAtMs !== null || entry.workState === "paused") continue;
    if (SETTLED_PHASES.has(entry.phase) || entry.pendingActions.length > 0) continue;
    const child = entry.childThreadId === null ? undefined : input.threadsById[entry.childThreadId];
    if (child !== undefined && !isLiveShellThread(child)) continue;
    const state = resolveSeatWaitState(
      {
        lastTurnActivityAtMs: entry.lastTurnActivityAtMs,
        pendingBackgroundTasks: child?.pendingBackgroundTasks?.length ?? 0,
        blockedOnThreadWait: child?.blockedOnThreadWait === true,
      },
      true,
      input.nowMs,
    );
    if (state?.kind !== "flatline" || entry.lastTurnActivityAtMs === undefined) continue;
    seats.push({
      key: entry.key,
      subagentId: entry.subagentId,
      owningThreadId: entry.owningThreadId,
      childThreadId: entry.childThreadId,
      origin: entry.origin,
      title: entry.title ?? child?.title ?? entry.subagentId,
      waveId: entry.waveId,
      lastTurnActivityAtMs: entry.lastTurnActivityAtMs,
      flatlineMs: state.flatlineMs,
    });
  }
  return seats.sort(
    (left, right) =>
      left.lastTurnActivityAtMs - right.lastTurnActivityAtMs || left.key.localeCompare(right.key),
  );
}

export interface ApprovalStrikeCandidate {
  /** The attention row key. */
  readonly key: string;
  /** The thread that owns the runtime request. */
  readonly threadId: string;
  /** The row's action id, which must match the loaded item's runtime request id. */
  readonly requestId: string;
  readonly item: WireOrchestrationV2ApprovalRequestTurnItem | null;
}

export type ApprovalStrikeBlock = "unverified" | "resolved" | "escalated" | "warned" | "no_accept";

export type ApprovalStrikeVerdict =
  | { readonly safe: true; readonly requestId: string; readonly command: string | null }
  | { readonly safe: false; readonly reason: ApprovalStrikeBlock };

const DEFAULT_APPROVAL_OPTIONS: ReadonlyArray<WireProviderApprovalOption> = [
  { decision: "accept", label: "Approve" },
  { decision: "acceptForSession", label: "Approve Session" },
  { decision: "decline", label: "Deny" },
];

const RESOLVED_ITEM_STATUSES = new Set<WireOrchestrationV2ApprovalRequestTurnItem["status"]>([
  "completed",
  "cancelled",
  "failed",
  "interrupted",
]);

/** True for an id the cockpit synthesized from a turn item instead of a runtime request. */
export function isSyntheticRequestId(requestId: string): boolean {
  return requestId.length === 0 || requestId.startsWith("turn-item:");
}

/**
 * Whether a one-key or batch strike may answer this approval with a single-turn `accept`. Only a
 * loaded item that names the same runtime request and carries no escalation or warning qualifies.
 */
export function classifyApprovalStrike(candidate: ApprovalStrikeCandidate): ApprovalStrikeVerdict {
  const { item, requestId } = candidate;
  if (item === null || isSyntheticRequestId(requestId) || item.requestId !== requestId) {
    return { safe: false, reason: "unverified" };
  }
  if (RESOLVED_ITEM_STATUSES.has(item.status)) return { safe: false, reason: "resolved" };
  if (item.fullAccessOverride !== undefined || item.pushHooks !== undefined) {
    return { safe: false, reason: "escalated" };
  }
  const options = item.options ?? DEFAULT_APPROVAL_OPTIONS;
  if (options.some((option) => (option.warning?.trim().length ?? 0) > 0)) {
    return { safe: false, reason: "warned" };
  }
  if (!options.some((option) => option.decision === "accept")) {
    return { safe: false, reason: "no_accept" };
  }
  const command = item.requestKind === "command" ? (item.prompt?.trim() ?? "") : "";
  return { safe: true, requestId, command: command.length > 0 ? command : null };
}

/** Batches above this size need a second, explicit confirmation. */
export const BATCH_CONFIRM_THRESHOLD = 5;

export function requiresBatchConfirm(count: number): boolean {
  return count > BATCH_CONFIRM_THRESHOLD;
}

const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=\S*$/u;

/** The first two command words, skipping leading env assignments and a `cd <dir> &&` hop. */
export function normalizeCommandPrefix(command: string): string | null {
  let tokens = command
    .trim()
    .split(/\s+/u)
    .filter((token) => token.length > 0);
  if (tokens[0] === "cd" && tokens[2] === "&&") tokens = tokens.slice(3);
  while (tokens.length > 0 && ENV_ASSIGNMENT_RE.test(tokens[0]!)) tokens = tokens.slice(1);
  if (tokens.length === 0) return null;
  return tokens.slice(0, 2).join(" ");
}

export interface CommandApprovalStrike {
  readonly key: string;
  readonly threadId: string;
  readonly requestId: string;
  readonly command: string;
}

export interface CommandApprovalBatch {
  readonly prefix: string;
  readonly label: string;
  readonly strikes: ReadonlyArray<CommandApprovalStrike>;
}

/**
 * Groups safe single-turn command approvals that share a command prefix. Escalated, warned,
 * unverified, and non-command approvals never join a batch, and a batch needs two members.
 */
export function groupCommandApprovalBatches(
  candidates: ReadonlyArray<ApprovalStrikeCandidate>,
): ReadonlyArray<CommandApprovalBatch> {
  const byPrefix = new Map<string, CommandApprovalStrike[]>();
  for (const candidate of candidates) {
    const verdict = classifyApprovalStrike(candidate);
    if (!verdict.safe || verdict.command === null) continue;
    const prefix = normalizeCommandPrefix(verdict.command);
    if (prefix === null) continue;
    const strikes = byPrefix.get(prefix) ?? [];
    if (strikes.some((strike) => strike.requestId === verdict.requestId)) continue;
    strikes.push({
      key: candidate.key,
      threadId: candidate.threadId,
      requestId: verdict.requestId,
      command: verdict.command,
    });
    byPrefix.set(prefix, strikes);
  }
  return [...byPrefix]
    .filter(([, strikes]) => strikes.length >= 2)
    .map(([prefix, strikes]) => ({
      prefix,
      label: `▣ ${strikes.length}× EXEC · ${prefix} …`,
      strikes,
    }))
    .sort(
      (left, right) =>
        right.strikes.length - left.strikes.length || left.prefix.localeCompare(right.prefix),
    );
}
