import type {
  WireOrchestrationV2ApprovalRequestTurnItem,
  WireOrchestrationV2RuntimeRequest,
  WireOrchestrationV2ThreadShell,
  WireSubagentTelemetryEntry,
} from "@hobotnica/contracts/cockpitWireTypes";

import { getT, type Translator } from "../i18n/index.ts";
import {
  DEFAULT_APPROVAL_OPTIONS,
  hasApprovalOptionWarning,
  isApprovalEscalated,
  isSafeInlineApproval,
} from "./approvalResolution.ts";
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

function inboxCategory(row: AttentionInboxRow) {
  return row.backgroundTask ? "question" : row.action?.kind;
}

export function matchesTriageCategory(row: AttentionInboxRow, category: TriageCategory): boolean {
  return category === "all" || inboxCategory(row) === category;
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
  for (const row of rows) {
    const category = inboxCategory(row);
    if (category) counts[category] += 1;
  }
  return counts;
}

function pathBasename(path: string): string {
  const segments = path.split(/[\\/]+/u).filter((segment) => segment.length > 0);
  return segments.at(-1) ?? path;
}

/** Pass the caller's `useT("approvals")` so a memoized summary relabels when the language changes. */
export function deriveTriageBlastRadius(
  row: AttentionInboxRow,
  shell: ShellState,
  t: Translator = getT("approvals"),
): TriageBlastRadiusSummary {
  const thread = shell.threadsById[row.thread.id] ?? row.thread;
  const isSeat = thread.lineage.relationshipToParent === "subagent";
  const worktree = thread.worktreePath === null ? null : pathBasename(thread.worktreePath);
  const model = thread.modelSelection.model;
  const runtime = thread.runtimeMode.toUpperCase();
  const scopeSeal = t(worktree === null ? "RUNS IN MAIN CHECKOUT" : "RUNS IN ISOLATED WORKTREE");

  const ownerId = findChildAttentionOwner(shell.threadsById, thread);
  const projectTitle = shell.projectsById[thread.projectId]?.title ?? t("Unknown project");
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
          policyLabel: t("0600 TMPFS · ZERO-LEAK"),
          policyDetail: t(
            "The value is sealed into an owner-only tmpfs file for this thread and never enters transcripts, events or logs.",
          ),
          securitySeals: [
            t("DELIVERY: 0600 TMPFS FILE"),
            t("REDACTED FROM LOGS & EVENTS"),
            t("THREAD-BOUND HMAC"),
          ],
        };
      case "approval":
        return {
          policyLabel: t("SUPERVISED GATE"),
          policyDetail: t("The agent is blocked until you approve or deny. Runtime mode: {mode}.", {
            mode: thread.runtimeMode,
          }),
          securitySeals: [
            t("AGENT BLOCKED UNTIL DECISION"),
            t("RUNTIME: {mode}", { mode: runtime }),
            scopeSeal,
          ],
        };
      case "question":
        return {
          policyLabel: t("OPERATOR CLARIFICATION"),
          policyDetail: t("The agent is waiting on your answer before it continues this turn."),
          securitySeals: [t("AGENT BLOCKED UNTIL ANSWER"), t("REPLY ROUTED TO THIS THREAD")],
        };
      case "paused_task":
        return {
          policyLabel: t("TURN / SEAT LIMIT"),
          policyDetail: t(
            "The delegated seat stopped at its turn or seat budget. Continue it or let it settle.",
          ),
          securitySeals: [t("SEAT HALTED UNTIL CONTINUED"), t("PARTIAL SUMMARY PRESERVED")],
        };
      case undefined:
        if (row.backgroundTask) {
          return {
            policyLabel: t("ACTION NEEDED"),
            policyDetail: t("Open the thread to see what the background task needs from you."),
            securitySeals: [scopeSeal],
          };
        }
        return {
          policyLabel: t("OPERATOR QUEUE"),
          policyDetail: t("More actions wait in this thread. Open it to resolve them in order."),
          securitySeals: [scopeSeal],
        };
    }
  })();

  return {
    scopeLabel: t(worktree === null ? "MAIN CHECKOUT" : "ISOLATED WORKTREE"),
    scopeDetail: worktree ?? t("Primary workspace checkout"),
    scopeTone: worktree === null ? "gold" : "mint",
    blastScope:
      thread.runtimeMode === "full-access"
        ? "full-access"
        : worktree === null
          ? "main"
          : "worktree",
    originLabel: t(isSeat ? "SUBAGENT SEAT" : "ROOT ORCHESTRATOR"),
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
  t: Translator = getT("approvals"),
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
    t,
  );
  return {
    project: summary.provenancePath[0] ?? t("Unknown project"),
    seat: thread.lineage.relationshipToParent === "subagent" ? thread.title : t("ROOT"),
    checkout: summary.scopeLabel,
  };
}

/** A running seat silent this long with nothing to wait on reads as hung. */
const FLATLINE_THRESHOLD_MS = 180_000;

export interface SeatWaitSignals {
  readonly awaitingAdmission?: boolean | undefined;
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
  if (!running || seat.awaitingAdmission === true) return null;
  const background = seat.pendingBackgroundTasks ?? 0;
  if (background > 0) return { kind: "background", count: background };
  if (seat.blockedOnThreadWait === true) return { kind: "thread_wait" };
  const flatlineMs = computeSeatFlatlineMs(seat.lastTurnActivityAtMs, nowMs);
  return flatlineMs !== null && flatlineMs >= FLATLINE_THRESHOLD_MS
    ? { kind: "flatline", flatlineMs }
    : null;
}

export function formatFlatlineDuration(ms: number, t: Translator = getT("approvals")): string {
  const minutes = Math.max(0, Math.floor(ms / 60_000));
  if (minutes < 60) return t("{minutes}m", { minutes });
  return t("{hours}h {minutes}m", {
    hours: Math.floor(minutes / 60),
    minutes: String(minutes % 60).padStart(2, "0"),
  });
}

/** Pass the caller's `useT("approvals")` so a memoized label relabels when the language changes. */
export function formatSeatWaitState(
  state: SeatWaitState,
  t: Translator = getT("approvals"),
): string {
  switch (state.kind) {
    case "background":
      return t(state.count === 1 ? "⧗ WAITING · {count} BG TASK" : "⧗ WAITING · {count} BG TASKS", {
        count: state.count,
      });
    case "thread_wait":
      return t("⧗ THREAD WAIT");
    case "flatline":
      return t("FLATLINE {duration}", {
        duration: formatFlatlineDuration(state.flatlineMs, t),
      });
  }
}

export interface StalledSeat {
  readonly key: string;
  readonly subagentId: string;
  readonly owningThreadId: string;
  readonly childThreadId: string | null;
  /** The child run that flatlined; a steer must land on this same run. */
  readonly childRunId: string | null;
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
    if (entry.awaitingAdmission === true) continue;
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
      childRunId: child?.activeRunId ?? null,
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

export type StalledSteerBlock = "settled" | "idle" | "run_changed" | "waiting";

/**
 * Rechecks live state right before a steer. The seat must still run the same child run, with
 * nothing to wait on; anything else fails closed so a steer never starts a fresh run.
 */
export function checkStalledSeatSteer(
  seat: StalledSeat,
  input: {
    readonly telemetryByKey: Readonly<Record<string, WireSubagentTelemetryEntry>>;
    readonly threadsById: Readonly<Record<string, WireOrchestrationV2ThreadShell>>;
  },
):
  | { readonly ok: true; readonly runId: string }
  | { readonly ok: false; readonly reason: StalledSteerBlock } {
  const entry = input.telemetryByKey[seat.key];
  if (
    entry === undefined ||
    entry.completedAtMs !== null ||
    entry.workState === "paused" ||
    SETTLED_PHASES.has(entry.phase)
  ) {
    return { ok: false, reason: "settled" };
  }
  const child = seat.childThreadId === null ? undefined : input.threadsById[seat.childThreadId];
  if (!isLiveShellThread(child) || child.activeRunId === null) return { ok: false, reason: "idle" };
  if (child.activeRunId !== seat.childRunId) return { ok: false, reason: "run_changed" };
  if ((child.pendingBackgroundTasks?.length ?? 0) > 0 || child.blockedOnThreadWait === true) {
    return { ok: false, reason: "waiting" };
  }
  return { ok: true, runId: child.activeRunId };
}

export interface ApprovalStrikeCandidate {
  /** The attention row key. */
  readonly key: string;
  /** The thread that owns the runtime request. */
  readonly threadId: string;
  /** The row's action id, which must match the loaded item's runtime request id. */
  readonly requestId: string;
  readonly item: WireOrchestrationV2ApprovalRequestTurnItem | null;
  /** The live runtime request; null until the owning thread's projection has loaded. */
  readonly request: WireOrchestrationV2RuntimeRequest | null;
  readonly projectId?: string | undefined;
  /** Worktree path the request runs in; null is the shared main checkout. */
  readonly checkout?: string | null | undefined;
}

export type ApprovalStrikeBlock =
  | "unverified"
  | "resolved"
  | "escalated"
  | "warned"
  | "no_accept"
  | "manual";

export type ApprovalStrikeVerdict =
  | { readonly safe: true; readonly requestId: string; readonly command: string | null }
  | { readonly safe: false; readonly reason: ApprovalStrikeBlock };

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

/** Non-shell tools reach the wire as kind `command` with a cut `Tool: input` summary as prompt. */
const TOOL_SUMMARY_RE = /^[A-Za-z][\w.-]*: /u;

const COMMAND_CONTEXT_RE = /^([^]*\S[^]*)\ncwd \/[^\n]*(?:\nnetwork [^\n]+)?$/u;

/**
 * The command inside a prompt that states the whole execution context. Codex alone sends the full
 * command with its working directory; other drivers send display text that may be cut, retitled or
 * miss a directory left by an earlier `cd`, so equal prompts there prove nothing.
 */
function readVerifiedCommand(candidate: ApprovalStrikeCandidate): string | null {
  const { item, request } = candidate;
  if (request?.nativeRequestRef?.driver !== "codex" || request.kind !== "command") return null;
  return COMMAND_CONTEXT_RE.exec(item?.prompt?.trim() ?? "")?.[1] ?? null;
}

/**
 * Whether a one-key or batch strike may answer this approval with a single-turn `accept`. Only a
 * loaded item that names the same runtime request and passes the palette's `isSafeInlineApproval`
 * gate qualifies; the checks before it only name the reason.
 */
export function classifyApprovalStrike(candidate: ApprovalStrikeCandidate): ApprovalStrikeVerdict {
  const { item, request, requestId } = candidate;
  if (
    item === null ||
    request === null ||
    isSyntheticRequestId(requestId) ||
    item.requestId !== requestId
  ) {
    return { safe: false, reason: "unverified" };
  }
  if (RESOLVED_ITEM_STATUSES.has(item.status) || request.status !== "pending") {
    return { safe: false, reason: "resolved" };
  }
  if (isApprovalEscalated(item)) {
    return { safe: false, reason: "escalated" };
  }
  const options = item.options ?? DEFAULT_APPROVAL_OPTIONS;
  if (hasApprovalOptionWarning(options)) {
    return { safe: false, reason: "warned" };
  }
  if (!options.some((option) => option.decision === "accept")) {
    return { safe: false, reason: "no_accept" };
  }
  if (!isSafeInlineApproval(request, item)) return { safe: false, reason: "manual" };
  const command = item.requestKind === "command" ? (item.prompt?.trim() ?? "") : "";
  if (TOOL_SUMMARY_RE.test(command) && readVerifiedCommand(candidate) === null) {
    return { safe: false, reason: "manual" };
  }
  return { safe: true, requestId, command: command.length > 0 ? command : null };
}

/** Batches above this size need a second, explicit confirmation. */
const BATCH_CONFIRM_THRESHOLD = 5;

export function requiresBatchConfirm(count: number): boolean {
  return count > BATCH_CONFIRM_THRESHOLD;
}

const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=\S*$/u;

/** The first two command words, skipping leading env assignments and a `cd <dir> &&` hop. */
function normalizeCommandPrefix(command: string): string | null {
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
  readonly checkout: string | null;
  readonly projectId: string | null;
  /** The provider stated the complete command and where it runs. */
  readonly verified: boolean;
}

export interface CommandApprovalBatch {
  readonly id: string;
  /**
   * `identical` batches run the exact same verified command in the same directory and may strike in
   * one click; `discovery` groups only look alike and need each member reviewed and selected.
   */
  readonly kind: "identical" | "discovery";
  readonly prefix: string;
  readonly label: string;
  readonly strikes: ReadonlyArray<CommandApprovalStrike>;
}

/**
 * Groups safe command approvals by prefix. Only a group whose every member is verified to run the
 * exact same command in one checkout of one project strikes in one click; any other group is for
 * discovery. Unsafe or non-command approvals never join, and a group needs two members.
 */
export function groupCommandApprovalBatches(
  candidates: ReadonlyArray<ApprovalStrikeCandidate>,
  t: Translator = getT("approvals"),
): ReadonlyArray<CommandApprovalBatch> {
  const byPrefix = new Map<string, CommandApprovalStrike[]>();
  for (const candidate of candidates) {
    const verdict = classifyApprovalStrike(candidate);
    if (!verdict.safe || verdict.command === null) continue;
    const verified = readVerifiedCommand(candidate);
    const prefix = normalizeCommandPrefix(verified ?? verdict.command);
    if (prefix === null) continue;
    const strikes = byPrefix.get(prefix) ?? [];
    if (
      strikes.some(
        (strike) =>
          strike.threadId === candidate.threadId && strike.requestId === verdict.requestId,
      )
    ) {
      continue;
    }
    strikes.push({
      key: candidate.key,
      threadId: candidate.threadId,
      requestId: verdict.requestId,
      command: verdict.command,
      checkout: candidate.checkout ?? null,
      projectId: candidate.projectId ?? null,
      verified: verified !== null,
    });
    byPrefix.set(prefix, strikes);
  }
  return [...byPrefix]
    .filter(([, strikes]) => strikes.length >= 2)
    .map(([prefix, strikes]): CommandApprovalBatch => {
      const identities = new Set(
        strikes.map((strike) =>
          JSON.stringify([
            strike.projectId,
            strike.checkout,
            strike.command,
            strike.verified ? null : strike.key,
          ]),
        ),
      );
      if (identities.size === 1) {
        return {
          id: `identical:${[...identities][0]!}`,
          kind: "identical",
          prefix,
          label: t("▣ {count}× EXEC · IDENTICAL", { count: strikes.length }),
          strikes,
        };
      }
      return {
        id: `discovery:${prefix}`,
        kind: "discovery",
        prefix,
        label: t("◇ {count} SIMILAR · {prefix} … · {distinct} DISTINCT", {
          count: strikes.length,
          prefix,
          distinct: identities.size,
        }),
        strikes,
      };
    })
    .sort(
      (left, right) =>
        right.strikes.length - left.strikes.length ||
        left.kind.localeCompare(right.kind) ||
        left.id.localeCompare(right.id),
    );
}

/**
 * Order-independent identity of an exact approval set. A confirmation armed for one set must not
 * fire for another, even one with the same size and command prefix.
 */
export function fingerprintApprovalStrikes(
  strikes: ReadonlyArray<{
    readonly threadId: string;
    readonly requestId: string;
    readonly command: string | null;
    readonly baseSig?: string;
    readonly approvalSig?: string | null;
  }>,
): string {
  return JSON.stringify(
    strikes
      .map((strike) =>
        JSON.stringify([
          strike.threadId,
          strike.requestId,
          strike.command,
          strike.baseSig,
          strike.approvalSig,
        ]),
      )
      .sort(),
  );
}

/**
 * Identity shared by a triage queue row and the Needs You card that resolves it. Paused seats are
 * keyed by subagent; every other card by the thread that owns the request and its id.
 */
export function trayCardKey(
  ref:
    | {
        readonly kind: "approval" | "question" | "secret";
        readonly threadId: string;
        readonly requestId: string;
      }
    | { readonly kind: "paused"; readonly subagentId: string },
): string {
  return ref.kind === "paused"
    ? JSON.stringify(["paused", ref.subagentId])
    : JSON.stringify([ref.kind, ref.threadId, ref.requestId]);
}

export function trayCardKeyOfRow(row: AttentionInboxRow): string | null {
  const action = row.action;
  if (action === null) return null;
  return action.kind === "paused_task"
    ? trayCardKey({ kind: "paused", subagentId: action.id })
    : trayCardKey({ kind: action.kind, threadId: row.thread.id, requestId: action.id });
}
