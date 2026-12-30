import type { CSSProperties } from "react";
import type {
  WireClaudeVilleFocusStatus,
  WireDelegatedTaskPause,
  WireOrchestrationV2ThreadShell,
  WireRunLedgerRollup,
  WireSubagentPendingAction,
  WireSubagentTelemetryEntry,
  WireSubagentTokenUsage,
} from "@hobotnica/contracts/cockpitWireTypes";

import { getT, type Translator } from "../i18n/index.ts";
import type { ClaudeVillePortraitMood } from "./claudevillePortraitCache.ts";
import { formatCompactTokens } from "./cockpitHelpers.ts";
import { formatCompactDuration, formatDurationMs } from "./elapsedTimer.ts";

import {
  isShellRuntimeRequestOperatorTargeted,
  type FleetAgentEntry,
  type FleetWaveGroup,
} from "./fleetReducer.ts";
import { nonEmptyString } from "./valueHelpers.ts";

export type CanonicalAgentStatusKind =
  | "queued"
  | "starting"
  | "thinking"
  | "tool"
  | "waiting_children"
  | "needs_you"
  | "asked_parent"
  | "done"
  | "paused"
  | "failed"
  | "stopped"
  | "interrupted";

export type AgentStatusTone = "working" | "success" | "needs_you" | "input" | "failed" | "muted";

export interface AgentStatusDescription {
  readonly kind: CanonicalAgentStatusKind;
  readonly tone: AgentStatusTone;
  /** Language-independent label code, such as TIMED_OUT, for stamps and data attributes. */
  readonly code: string;
  readonly label: string;
  readonly detail: string | null;
  readonly dotColorVar: string;
  readonly isTerminal: boolean;
  readonly isActive: boolean;
  readonly needsOperatorAttention: boolean;
}

export function deriveAgentPortraitMood(
  status: Pick<AgentStatusDescription, "kind" | "isActive" | "isTerminal">,
  role?: string | null,
): ClaudeVillePortraitMood | undefined {
  if (status.kind === "paused") return "paused";
  if (
    status.kind === "needs_you" ||
    status.kind === "asked_parent" ||
    status.kind === "failed" ||
    status.kind === "interrupted" ||
    status.kind === "stopped"
  ) {
    return "blocked";
  }
  if (status.kind === "done") return "done";
  if (role && /\breview(?:er|ing)?\b/i.test(role)) return "reviewing";
  if (status.isActive) return "working";
  return status.isTerminal ? "done" : undefined;
}

export interface FleetSummaryCounts {
  readonly total: number;
  readonly running: number;
  readonly queued: number;
  readonly needsYou: number;
  readonly failed: number;
  readonly stopped: number;
  readonly done: number;
  readonly worstTone: "needs_you" | "failed" | "working" | "success" | "muted";
}

type ToolActivity =
  | "command"
  | "edit"
  | "read"
  | "search_files"
  | "search_web"
  | "fetch_web"
  | "tool"
  | "delegate";

const RAW_TOOL_ACTIVITY: Readonly<Record<string, ToolActivity>> = {
  command_execution: "command",
  file_change: "edit",
  file_read: "read",
  file_search: "search_files",
  web_search: "search_web",
  web_fetch: "fetch_web",
  dynamic_tool: "tool",
  delegate_task: "delegate",
  bash: "command",
  shell: "command",
  run_command: "command",
  terminal: "command",
  edit_file: "edit",
  write_file: "edit",
  apply_patch: "edit",
  read_file: "read",
  grep: "search_files",
  rg: "search_files",
  glob: "search_files",
  find_files: "search_files",
  search_web: "search_web",
  fetch_url: "fetch_web",
};

function rawToolLabel(name: string): string | null {
  const key = name.toLowerCase();
  if (!Object.hasOwn(RAW_TOOL_ACTIVITY, key)) return null;
  const t = getT("fleet");
  switch (RAW_TOOL_ACTIVITY[key]) {
    case "command":
      return t("Running command");
    case "edit":
      return t("Editing file");
    case "read":
      return t("Reading file");
    case "search_files":
      return t("Searching files");
    case "search_web":
      return t("Searching web");
    case "fetch_web":
      return t("Fetching web page");
    case "tool":
      return t("Running tool");
    case "delegate":
      return t("Delegating task");
    default:
      return null;
  }
}

const TONE_DOT_VARS: Readonly<Record<AgentStatusTone, string>> = {
  working: "var(--status-working)",
  success: "var(--status-success)",
  needs_you: "var(--status-needs-you)",
  input: "var(--status-input)",
  failed: "var(--status-failed)",
  muted: "var(--ink-muted)",
};

const DETAIL_MAX_CHARS = 180;

function collapseSingleLine(value: string, maxChars = DETAIL_MAX_CHARS): string {
  const single = value.trim().replace(/\s+/gu, " ");
  if (single.length <= maxChars) return single;
  return `${single.slice(0, Math.max(1, maxChars - 1))}…`;
}

function normalizeForDedupe(value: string): string {
  return value.trim().replace(/\s+/gu, " ").toLowerCase();
}

function dedupeAgainstTitle(
  value: string | null | undefined,
  title: string,
  maxChars = DETAIL_MAX_CHARS,
): string | null {
  const cleaned = nonEmptyString(value);
  if (cleaned === null) return null;
  const single = collapseSingleLine(cleaned, maxChars);
  if (normalizeForDedupe(single) === normalizeForDedupe(title)) {
    return null;
  }
  return single;
}

function humanizeToolName(toolName: string | null | undefined): string | null {
  const cleaned = nonEmptyString(toolName);
  if (cleaned === null) return null;
  const direct = rawToolLabel(cleaned);
  if (direct !== null) return direct;

  const stripped = cleaned
    .replace(/^mcp__[^_]+__/iu, "")
    .replace(/^mcp_[a-z0-9-]+_/iu, "")
    .replace(/^[^.:/]+[.:/]/u, "")
    .trim();
  const strippedDirect = rawToolLabel(stripped);
  if (strippedDirect !== null) return strippedDirect;

  const words = stripped.replace(/[_-]+/gu, " ").replace(/\s+/gu, " ").trim();
  if (words.length === 0) return null;
  return `${words[0]!.toUpperCase()}${words.slice(1)}`;
}

function humanizeIfRawToolEnum(value: string | null | undefined): string | null {
  const cleaned = nonEmptyString(value);
  if (cleaned === null) return null;
  return rawToolLabel(cleaned) ?? cleaned;
}

function formatUsageLimitResetHint(resetAt: string | null | undefined): string | null {
  const cleaned = nonEmptyString(resetAt);
  if (cleaned === null) return null;
  const parsed = Date.parse(cleaned);
  const t = getT("fleet");
  if (!Number.isFinite(parsed)) {
    return t("resets {time}", { time: cleaned });
  }
  const date = new Date(parsed);
  const hh = String(date.getUTCHours()).padStart(2, "0");
  const mm = String(date.getUTCMinutes()).padStart(2, "0");
  return t("resets {time} UTC", { time: `${hh}:${mm}` });
}

export function getOperatorPendingActions(
  agent: FleetAgentEntry,
): ReadonlyArray<WireSubagentPendingAction> {
  if (Array.isArray(agent.operatorPendingActions)) {
    return agent.operatorPendingActions;
  }
  return agent.pendingActions.filter((action) => action.audience !== "parent");
}

function buildStatus(
  kind: CanonicalAgentStatusKind,
  tone: AgentStatusTone,
  code: string,
  label: string,
  detail: string | null,
  flags: {
    readonly isTerminal: boolean;
    readonly isActive: boolean;
    readonly needsOperatorAttention: boolean;
  },
): AgentStatusDescription {
  return {
    kind,
    tone,
    code,
    label,
    detail,
    dotColorVar: TONE_DOT_VARS[tone],
    isTerminal: flags.isTerminal,
    isActive: flags.isActive,
    needsOperatorAttention: flags.needsOperatorAttention,
  };
}

export function formatPausedReason(
  pause: WireDelegatedTaskPause,
  executionTimeoutMs?: number,
): string {
  const t = getT("fleet");
  if (pause.reason === "execution_timeout") {
    return executionTimeoutMs !== undefined
      ? t("Timed out ({duration})", { duration: formatCompactDuration(executionTimeoutMs) })
      : t("Timed out");
  }
  return t("Turn limit reached");
}

export function describeAgentStatus(
  agent: FleetAgentEntry,
  childShell?: WireOrchestrationV2ThreadShell | null,
  t: Translator = getT("fleet"),
): AgentStatusDescription {
  if (agent.pause !== null) {
    return buildStatus(
      "paused",
      "needs_you",
      "PAUSED",
      t("Paused"),
      formatPausedReason(agent.pause, agent.executionTimeoutMs),
      {
        isTerminal: false,
        isActive: false,
        needsOperatorAttention: true,
      },
    );
  }
  const isTerminal = !agent.isActive;
  if (isTerminal) {
    if (agent.isFailed || agent.status === "failed" || agent.phase === "failed") {
      const baseDetail =
        nonEmptyString(agent.failureSummary) ??
        nonEmptyString(childShell?.lastError) ??
        nonEmptyString(agent.failureClass) ??
        nonEmptyString(childShell?.lastErrorClass) ??
        t("Failed");
      const resetHint = formatUsageLimitResetHint(childShell?.usageLimitResetAt);
      const detail =
        resetHint !== null && !baseDetail.toLowerCase().includes("reset")
          ? collapseSingleLine(`${baseDetail} · ${resetHint}`)
          : collapseSingleLine(baseDetail);
      return buildStatus("failed", "failed", "FAILED", t("Failed"), detail, {
        isTerminal: true,
        isActive: false,
        needsOperatorAttention: false,
      });
    }

    if (
      (agent.status === "cancelled" ||
        agent.status === "interrupted" ||
        agent.phase === "interrupted" ||
        agent.isStopped) &&
      agent.cancellationReason === "execution_timeout"
    ) {
      const detail =
        agent.executionTimeoutMs !== undefined
          ? t("Timed out ({duration})", {
              duration: formatCompactDuration(agent.executionTimeoutMs),
            })
          : null;
      return buildStatus("stopped", "muted", "TIMED_OUT", t("Timed out"), detail, {
        isTerminal: true,
        isActive: false,
        needsOperatorAttention: false,
      });
    }

    if (agent.status === "cancelled" || agent.status === "rolled_back") {
      const rolledBack = agent.status === "rolled_back";
      return buildStatus(
        "stopped",
        "muted",
        rolledBack ? "ROLLED_BACK" : "STOPPED",
        rolledBack ? t("Rolled back") : t("Stopped"),
        null,
        {
          isTerminal: true,
          isActive: false,
          needsOperatorAttention: false,
        },
      );
    }

    if (agent.status === "interrupted" || agent.phase === "interrupted" || agent.isStopped) {
      return buildStatus("interrupted", "muted", "INTERRUPTED", t("Interrupted"), null, {
        isTerminal: true,
        isActive: false,
        needsOperatorAttention: false,
      });
    }

    // Terminal done: never show stale live tool activity; show only 1-line resultPreview deduped against title.
    const resultDetail = dedupeAgainstTitle(agent.resultPreview, agent.title);
    return buildStatus("done", "success", "DONE", t("Done"), resultDetail, {
      isTerminal: true,
      isActive: false,
      needsOperatorAttention: false,
    });
  }

  const operatorPending = getOperatorPendingActions(agent);
  const parentPending = agent.pendingActions.filter((action) => action.audience === "parent");
  const shellOperatorActions = childShell?.pendingOperatorActions ?? [];
  const shellRuntimeOp = isShellRuntimeRequestOperatorTargeted(childShell, parentPending.length);

  const shellOperatorCount =
    typeof childShell?.pendingOperatorActionCount === "number"
      ? Math.max(0, childShell.pendingOperatorActionCount)
      : 0;
  const hasOperatorPending =
    operatorPending.length > 0 ||
    agent.operatorPendingActionCount > 0 ||
    shellOperatorActions.length > 0 ||
    shellOperatorCount > 0 ||
    shellRuntimeOp;

  if (hasOperatorPending) {
    const hasApprovalOrSecret =
      operatorPending.some((action) => action.kind === "approval" || action.kind === "secret") ||
      shellOperatorActions.some(
        (action) => action.kind === "approval" || action.kind === "secret",
      ) ||
      (shellRuntimeOp && childShell?.pendingRuntimeRequest?.kind !== "user_input");

    const isSecretOnly =
      !operatorPending.some((action) => action.kind === "approval") &&
      !shellOperatorActions.some((action) => action.kind === "approval") &&
      !(shellRuntimeOp && childShell?.pendingRuntimeRequest?.kind !== "user_input") &&
      (operatorPending.some((action) => action.kind === "secret") ||
        shellOperatorActions.some((action) => action.kind === "secret"));

    const isQuestionOnly =
      !hasApprovalOrSecret &&
      (operatorPending.some((action) => action.kind === "question") ||
        shellOperatorActions.some((action) => action.kind === "question") ||
        (shellRuntimeOp && childShell?.pendingRuntimeRequest?.kind === "user_input"));

    const tone: AgentStatusTone = isQuestionOnly ? "input" : "needs_you";
    const code = isQuestionOnly ? "NEEDS_INPUT" : isSecretOnly ? "NEEDS_SECRET" : "NEEDS_APPROVAL";
    const label = isQuestionOnly
      ? t("Needs input")
      : isSecretOnly
        ? t("Needs secret")
        : t("Needs approval");
    const detail = dedupeAgainstTitle(
      operatorPending[0]?.summary ?? shellOperatorActions[0]?.summary,
      agent.title,
    );

    return buildStatus("needs_you", tone, code, label, detail, {
      isTerminal: false,
      isActive: true,
      needsOperatorAttention: true,
    });
  }

  if (parentPending.length > 0) {
    const detail = dedupeAgainstTitle(parentPending[0]?.summary, agent.title);
    return buildStatus("asked_parent", "working", "ASKED_PARENT", t("Asked parent"), detail, {
      isTerminal: false,
      isActive: true,
      needsOperatorAttention: false,
    });
  }

  const activeGrandchildren = childShell?.activeSubagentCount ?? 0;
  if (childShell?.blockedOnThreadWait === true || activeGrandchildren > 0) {
    const label =
      activeGrandchildren === 1
        ? t("Waiting on {count} agent", { count: 1 })
        : activeGrandchildren > 1
          ? t("Waiting on {count} agents", { count: activeGrandchildren })
          : t("Waiting on agents");
    const detail = dedupeAgainstTitle(
      humanizeIfRawToolEnum(agent.currentActivityLabel),
      agent.title,
    );
    return buildStatus("waiting_children", "working", "WAITING_ON_AGENTS", label, detail, {
      isTerminal: false,
      isActive: true,
      needsOperatorAttention: false,
    });
  }

  const normalizedActivity = dedupeAgainstTitle(
    humanizeIfRawToolEnum(agent.currentActivityLabel),
    agent.title,
  );
  const humanizedTool = humanizeToolName(agent.activeToolName);

  if (agent.phase === "tool_running" || humanizedTool !== null) {
    const detail =
      normalizedActivity ??
      (humanizedTool !== null ? dedupeAgainstTitle(humanizedTool, agent.title) : null);
    return buildStatus(
      "tool",
      "working",
      humanizedTool === null ? "WORKING" : "TOOL",
      humanizedTool ?? t("Working"),
      detail,
      {
        isTerminal: false,
        isActive: true,
        needsOperatorAttention: false,
      },
    );
  }

  if (agent.phase === "starting" && agent.awaitingAdmission === true) {
    return buildStatus("queued", "muted", "QUEUED", t("Queued"), normalizedActivity, {
      isTerminal: false,
      isActive: true,
      needsOperatorAttention: false,
    });
  }

  if (agent.phase === "starting") {
    return buildStatus("starting", "working", "STARTING", t("Starting"), normalizedActivity, {
      isTerminal: false,
      isActive: true,
      needsOperatorAttention: false,
    });
  }

  // Thinking state: prefer currentActivityLabel, falling back to latestSnippet deduped against title.
  const thinkingDetail = normalizedActivity ?? dedupeAgainstTitle(agent.latestSnippet, agent.title);
  return buildStatus("thinking", "working", "THINKING", t("Thinking"), thinkingDetail, {
    isTerminal: false,
    isActive: true,
    needsOperatorAttention: false,
  });
}

export function summarizeFleet(
  agents: ReadonlyArray<FleetAgentEntry>,
  threadsById?: Readonly<Record<string, WireOrchestrationV2ThreadShell>>,
): FleetSummaryCounts {
  let running = 0;
  let queued = 0;
  let needsYou = 0;
  let failed = 0;
  let stopped = 0;
  let done = 0;
  let total = 0;

  for (const agent of agents) {
    total++;
    const childShell =
      agent.childThreadId !== null ? (threadsById?.[agent.childThreadId] ?? null) : null;
    const desc = describeAgentStatus(agent, childShell);
    if (desc.needsOperatorAttention) {
      needsYou += 1;
    } else if (desc.kind === "failed") {
      failed += 1;
    } else if (desc.kind === "stopped" || desc.kind === "interrupted") {
      stopped += 1;
    } else if (desc.kind === "done") {
      done += 1;
    } else if (desc.kind === "queued") {
      queued += 1;
    } else if (desc.isActive) {
      running += 1;
    }
  }

  const worstTone: FleetSummaryCounts["worstTone"] =
    needsYou > 0
      ? "needs_you"
      : failed > 0
        ? "failed"
        : running > 0 || queued > 0
          ? "working"
          : done > 0
            ? "success"
            : "muted";

  return {
    total,
    running,
    queued,
    needsYou,
    failed,
    stopped,
    done,
    worstTone,
  };
}

export function describePausedContinueBlock(pause: WireDelegatedTaskPause): string | null {
  const t = getT("fleet");
  if (!pause.canContinueInSession) return t("Its original session can no longer continue.");
  if (pause.remainingContinuations <= 0) return t("No continuations left for this task.");
  return null;
}

export function formatTurnProgress(
  pause: WireDelegatedTaskPause | null,
): { readonly label: string; readonly warn: boolean } | null {
  if (pause?.turnCount === undefined || pause.turnLimit === undefined || pause.turnLimit <= 0) {
    return null;
  }
  return {
    label: getT("fleet")("{used}/{count} turns", {
      used: pause.turnCount,
      count: pause.turnLimit,
    }),
    warn: pause.turnCount / pause.turnLimit >= 0.85,
  };
}

export function formatRunLedger(ledger: WireRunLedgerRollup | undefined): string | null {
  if (ledger === undefined || ledger.runs <= 0) return null;
  const t = getT("fleet");
  const parts = [
    ledger.runs === 1
      ? t("{count} run", { count: ledger.runs })
      : t("{count} runs", { count: ledger.runs }),
    formatDurationMs(Math.floor(ledger.wallMs / 1_000) * 1_000, "detailed", getT("timeline")),
  ];
  if (
    ledger.usageStatus !== "unknown" &&
    (ledger.inputTokens !== null || ledger.outputTokens !== null)
  ) {
    const tokens = formatCompactTokens((ledger.inputTokens ?? 0) + (ledger.outputTokens ?? 0));
    parts.push(
      ledger.usageStatus === "partial"
        ? t("{tokens} tok (partial)", { tokens })
        : t("{tokens} tok", { tokens }),
    );
  }
  if (ledger.pausedCount > 0) parts.push(t("{count} paused", { count: ledger.pausedCount }));
  return parts.join(" · ");
}

export function resolveTotalTokens(
  usage: WireSubagentTokenUsage | null | undefined,
): number | null {
  if (!usage) return null;
  if (
    typeof usage.totalTokens === "number" &&
    Number.isFinite(usage.totalTokens) &&
    usage.totalTokens > 0
  ) {
    return usage.totalTokens;
  }
  const sum = (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0);
  return Number.isFinite(sum) && sum > 0 ? sum : null;
}

export function resolveAgentCwd(
  agent: FleetAgentEntry,
  telemetryByKey: Readonly<Record<string, WireSubagentTelemetryEntry>>,
  threadsById: Readonly<Record<string, WireOrchestrationV2ThreadShell>>,
): string | null {
  const telemetryCwd =
    telemetryByKey[agent.key]?.cwd ??
    (agent.childThreadId !== null ? telemetryByKey[agent.childThreadId]?.cwd : null) ??
    telemetryByKey[agent.subagentId]?.cwd ??
    null;
  if (telemetryCwd && telemetryCwd.trim().length > 0) return telemetryCwd.trim();
  if (agent.childThreadId !== null) {
    const childWorktree = threadsById[agent.childThreadId]?.worktreePath;
    if (childWorktree && childWorktree.trim().length > 0) return childWorktree.trim();
  }
  return null;
}

/** When a settled wave finished: its latest agent completion, else its start. */
export function resolveWaveCompletedAtMs(wave: FleetWaveGroup, isLive: boolean): number | null {
  if (isLive || wave.agents.length === 0) return null;
  let maxCompletedAt: number | null = null;
  for (const agent of wave.agents) {
    const candidate = agent.completedAtMs ?? (agent.updatedAtMs > 0 ? agent.updatedAtMs : null);
    if (candidate !== null && (maxCompletedAt === null || candidate > maxCompletedAt)) {
      maxCompletedAt = candidate;
    }
  }
  return maxCompletedAt ?? (wave.startedAtMs > 0 ? wave.startedAtMs : null);
}

export function sumWaveTokens(agents: ReadonlyArray<FleetAgentEntry>): number {
  let total = 0;
  for (const agent of agents) {
    total += resolveTotalTokens(agent.tokenUsage) ?? 0;
  }
  return total;
}

export function seatColorStyle(colorVar: string): CSSProperties {
  return { "--syn-seat-color": colorVar } as CSSProperties;
}

export function labelForClaudeVilleStatus(status: WireClaudeVilleFocusStatus): string {
  const t = getT("fleet");
  switch (status) {
    case "focused":
      return t("Focused");
    case "unreachable":
      return t("Offline");
    case "rejected":
      return t("Rejected");
  }
}
