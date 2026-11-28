import type {
  WireOrchestrationV2ThreadShell,
  WireSubagentPendingAction,
} from "@hobotnica/contracts/cockpitWireTypes";

import type { FleetAgentEntry } from "./fleetReducer.ts";

export type CanonicalAgentStatusKind =
  | "starting"
  | "thinking"
  | "tool"
  | "waiting_children"
  | "needs_you"
  | "asked_parent"
  | "done"
  | "failed"
  | "stopped"
  | "interrupted";

export type AgentStatusTone = "working" | "success" | "needs_you" | "input" | "failed" | "muted";

export interface AgentStatusDescription {
  readonly kind: CanonicalAgentStatusKind;
  readonly tone: AgentStatusTone;
  readonly label: string;
  readonly detail: string | null;
  readonly dotColorVar: string;
  readonly isTerminal: boolean;
  readonly isActive: boolean;
  readonly needsOperatorAttention: boolean;
}

export interface FleetSummaryCounts {
  readonly total: number;
  readonly running: number;
  readonly needsYou: number;
  readonly failed: number;
  readonly stopped: number;
  readonly done: number;
  readonly worstTone: "needs_you" | "failed" | "working" | "success" | "muted";
}

export interface WorkingSetCollision {
  readonly path: string;
  readonly peerTitles: ReadonlyArray<string>;
}

const RAW_TOOL_LABELS: Readonly<Record<string, string>> = {
  command_execution: "Running command",
  file_change: "Editing file",
  file_read: "Reading file",
  file_search: "Searching files",
  web_search: "Searching web",
  web_fetch: "Fetching web page",
  dynamic_tool: "Running tool",
  delegate_task: "Delegating task",
  bash: "Running command",
  shell: "Running command",
  run_command: "Running command",
  terminal: "Running command",
  edit_file: "Editing file",
  write_file: "Editing file",
  apply_patch: "Editing file",
  read_file: "Reading file",
  grep: "Searching files",
  rg: "Searching files",
  glob: "Searching files",
  find_files: "Searching files",
  search_web: "Searching web",
  fetch_url: "Fetching web page",
};

const TONE_DOT_VARS: Readonly<Record<AgentStatusTone, string>> = {
  working: "var(--status-working)",
  success: "var(--status-success)",
  needs_you: "var(--status-needs-you)",
  input: "var(--status-input)",
  failed: "var(--status-failed)",
  muted: "var(--ink-muted)",
};

const DETAIL_MAX_CHARS = 180;

function nonEmpty(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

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
  const cleaned = nonEmpty(value);
  if (cleaned === null) return null;
  const single = collapseSingleLine(cleaned, maxChars);
  if (normalizeForDedupe(single) === normalizeForDedupe(title)) {
    return null;
  }
  return single;
}

function humanizeToolName(toolName: string | null | undefined): string | null {
  const cleaned = nonEmpty(toolName);
  if (cleaned === null) return null;
  const lower = cleaned.toLowerCase();
  const direct = RAW_TOOL_LABELS[lower];
  if (direct !== undefined) return direct;

  const stripped = cleaned
    .replace(/^mcp__[^_]+__/iu, "")
    .replace(/^mcp_[a-z0-9-]+_/iu, "")
    .replace(/^[^.:/]+[.:/]/u, "")
    .trim();
  const strippedDirect = RAW_TOOL_LABELS[stripped.toLowerCase()];
  if (strippedDirect !== undefined) return strippedDirect;

  const words = stripped.replace(/[_-]+/gu, " ").replace(/\s+/gu, " ").trim();
  if (words.length === 0) return null;
  return `${words[0]!.toUpperCase()}${words.slice(1)}`;
}

function humanizeIfRawToolEnum(value: string | null | undefined): string | null {
  const cleaned = nonEmpty(value);
  if (cleaned === null) return null;
  return RAW_TOOL_LABELS[cleaned.toLowerCase()] ?? cleaned;
}

function formatUsageLimitResetHint(resetAt: string | null | undefined): string | null {
  const cleaned = nonEmpty(resetAt);
  if (cleaned === null) return null;
  const parsed = Date.parse(cleaned);
  if (!Number.isFinite(parsed)) {
    return `resets ${cleaned}`;
  }
  const date = new Date(parsed);
  const hh = String(date.getUTCHours()).padStart(2, "0");
  const mm = String(date.getUTCMinutes()).padStart(2, "0");
  return `resets ${hh}:${mm} UTC`;
}

function isShellRuntimeRequestOperatorTargeted(
  childShell: WireOrchestrationV2ThreadShell | null | undefined,
  parentPendingCount: number,
): boolean {
  if (!childShell || childShell.pendingRuntimeRequest === null) return false;
  const req = childShell.pendingRuntimeRequest;
  if (Array.isArray(childShell.pendingOperatorActions)) {
    if (childShell.pendingOperatorActions.some((action) => action.id === req.id)) {
      return true;
    }
    const totalCount =
      typeof childShell.pendingOperatorActionCount === "number"
        ? childShell.pendingOperatorActionCount
        : 0;
    if (childShell.pendingOperatorActions.length < totalCount && req.kind !== "user_input") {
      return true;
    }
    return false;
  }
  if (typeof childShell.pendingOperatorActionCount === "number") {
    return childShell.pendingOperatorActionCount > 0;
  }
  if (req.userOnly === true) {
    return true;
  }
  return parentPendingCount === 0;
}

function getOperatorPendingActions(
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
    label,
    detail,
    dotColorVar: TONE_DOT_VARS[tone],
    isTerminal: flags.isTerminal,
    isActive: flags.isActive,
    needsOperatorAttention: flags.needsOperatorAttention,
  };
}

export function describeAgentStatus(
  agent: FleetAgentEntry,
  childShell?: WireOrchestrationV2ThreadShell | null,
): AgentStatusDescription {
  const isTerminal = !agent.isActive;
  if (isTerminal) {
    if (agent.isFailed || agent.status === "failed" || agent.phase === "failed") {
      const baseDetail =
        nonEmpty(agent.failureSummary) ??
        nonEmpty(childShell?.lastError) ??
        nonEmpty(agent.failureClass) ??
        nonEmpty(childShell?.lastErrorClass) ??
        "Failed";
      const resetHint = formatUsageLimitResetHint(childShell?.usageLimitResetAt);
      const detail =
        resetHint !== null && !baseDetail.toLowerCase().includes("reset")
          ? collapseSingleLine(`${baseDetail} · ${resetHint}`)
          : collapseSingleLine(baseDetail);
      return buildStatus("failed", "failed", "Failed", detail, {
        isTerminal: true,
        isActive: false,
        needsOperatorAttention: false,
      });
    }

    if (agent.status === "cancelled") {
      return buildStatus("stopped", "muted", "Stopped", null, {
        isTerminal: true,
        isActive: false,
        needsOperatorAttention: false,
      });
    }

    if (agent.status === "interrupted" || agent.phase === "interrupted" || agent.isStopped) {
      return buildStatus("interrupted", "muted", "Interrupted", null, {
        isTerminal: true,
        isActive: false,
        needsOperatorAttention: false,
      });
    }

    // Terminal done: never show stale live tool activity; show only 1-line resultPreview deduped against title.
    const resultDetail = dedupeAgainstTitle(agent.resultPreview, agent.title);
    return buildStatus("done", "success", "Done", resultDetail, {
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
    const label = isQuestionOnly ? "Needs input" : isSecretOnly ? "Needs secret" : "Needs approval";
    const detail = dedupeAgainstTitle(
      operatorPending[0]?.summary ?? shellOperatorActions[0]?.summary,
      agent.title,
    );

    return buildStatus("needs_you", tone, label, detail, {
      isTerminal: false,
      isActive: true,
      needsOperatorAttention: true,
    });
  }

  if (parentPending.length > 0) {
    const detail = dedupeAgainstTitle(parentPending[0]?.summary, agent.title);
    return buildStatus("asked_parent", "working", "Asked parent", detail, {
      isTerminal: false,
      isActive: true,
      needsOperatorAttention: false,
    });
  }

  const activeGrandchildren = childShell?.activeSubagentCount ?? 0;
  if (childShell?.blockedOnThreadWait === true || activeGrandchildren > 0) {
    const label =
      activeGrandchildren === 1
        ? "Waiting on 1 agent"
        : activeGrandchildren > 1
          ? `Waiting on ${activeGrandchildren} agents`
          : "Waiting on agents";
    const detail = dedupeAgainstTitle(
      humanizeIfRawToolEnum(agent.currentActivityLabel),
      agent.title,
    );
    return buildStatus("waiting_children", "working", label, detail, {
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
    return buildStatus("tool", "working", humanizedTool ?? "Working", detail, {
      isTerminal: false,
      isActive: true,
      needsOperatorAttention: false,
    });
  }

  if (agent.phase === "starting") {
    return buildStatus("starting", "working", "Starting", normalizedActivity, {
      isTerminal: false,
      isActive: true,
      needsOperatorAttention: false,
    });
  }

  // Thinking state: prefer currentActivityLabel, falling back to latestSnippet deduped against title.
  const thinkingDetail = normalizedActivity ?? dedupeAgainstTitle(agent.latestSnippet, agent.title);
  return buildStatus("thinking", "working", "Thinking", thinkingDetail, {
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
  let needsYou = 0;
  let failed = 0;
  let stopped = 0;
  let done = 0;

  for (const agent of agents) {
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
    } else if (desc.isActive) {
      running += 1;
    }
  }

  const worstTone: FleetSummaryCounts["worstTone"] =
    needsYou > 0
      ? "needs_you"
      : failed > 0
        ? "failed"
        : running > 0
          ? "working"
          : done > 0
            ? "success"
            : "muted";

  return {
    total: agents.length,
    running,
    needsYou,
    failed,
    stopped,
    done,
    worstTone,
  };
}

function compactModelName(model: string): string {
  let next = model.trim().replace(/(?:-20\d{6}|-20\d{2}-\d{2}-\d{2})$/u, "");
  const hadClaudePrefix = /^claude-/iu.test(next);
  if (hadClaudePrefix) {
    next = next.replace(/^claude-(?=[a-z])/iu, "");
  }
  if (hadClaudePrefix || /^(?:opus|sonnet|haiku)-\d+-\d+$/iu.test(next)) {
    next = next.replace(/-(\d+)-(\d+)$/u, "-$1.$2");
  }
  return next.trim() || model.trim();
}

export function formatCompactModelEffort(
  model: string | null | undefined,
  effort: string | null | undefined,
  compact = false,
): string | null {
  const cleanModel = nonEmpty(model);
  const cleanEffort = nonEmpty(effort);
  const formattedModel =
    cleanModel !== null ? (compact ? compactModelName(cleanModel) : cleanModel) : null;

  if (formattedModel !== null && cleanEffort !== null) {
    return `${formattedModel} · ${cleanEffort}`;
  }
  return formattedModel ?? cleanEffort ?? null;
}

export function resolveFirstOperatorPendingRequestId(
  agent: FleetAgentEntry,
  threadsById?: Readonly<Record<string, WireOrchestrationV2ThreadShell>>,
): string | null {
  const operatorPending = getOperatorPendingActions(agent);
  for (const action of operatorPending) {
    if (action.requestId) return action.requestId;
  }

  if (agent.childThreadId !== null) {
    const childShell = threadsById?.[agent.childThreadId];
    const shellOperatorActionId = childShell?.pendingOperatorActions?.[0]?.id;
    if (shellOperatorActionId) return shellOperatorActionId;

    const parentPendingCount = agent.pendingActions.filter(
      (action) => action.audience === "parent",
    ).length;
    if (isShellRuntimeRequestOperatorTargeted(childShell, parentPendingCount)) {
      const runtimeId = childShell?.pendingRuntimeRequest?.id;
      if (runtimeId) return runtimeId;
    }
  }

  for (const action of operatorPending) {
    if (action.turnItemId) return action.turnItemId;
  }

  return null;
}

function normalizeWorkingSetPath(rawPath: string): string | null {
  const normalized = rawPath
    .trim()
    .replace(/\\/gu, "/")
    .replace(/\/+/gu, "/")
    .replace(/^(?:\.\/)+/u, "")
    .replace(/\/+$/u, "");
  return normalized.length > 0 ? normalized : null;
}

export interface DetectWorkingSetCollisionsOptions {
  readonly includeCompleted?: boolean | undefined;
}

export function detectWorkingSetCollisions(
  agents: ReadonlyArray<FleetAgentEntry>,
  options?: DetectWorkingSetCollisionsOptions,
): ReadonlyMap<string, ReadonlyArray<WorkingSetCollision>> {
  const includeCompleted = options?.includeCompleted === true;
  const editorsByPath = new Map<string, FleetAgentEntry[]>();

  for (const agent of agents) {
    if (!includeCompleted && !agent.isActive) continue;
    const seenPaths = new Set<string>();
    for (const entry of agent.workingSet) {
      if (entry.op !== "edit" && entry.op !== "write") continue;
      const normalized = normalizeWorkingSetPath(entry.path);
      if (normalized === null || seenPaths.has(normalized)) continue;
      seenPaths.add(normalized);
      const list = editorsByPath.get(normalized);
      if (list === undefined) {
        editorsByPath.set(normalized, [agent]);
      } else {
        list.push(agent);
      }
    }
  }

  const collisionsByAgentKey = new Map<string, WorkingSetCollision[]>();
  const collidingPaths = [...editorsByPath.entries()]
    .filter(([, editors]) => editors.length >= 2)
    .toSorted(([left], [right]) => left.localeCompare(right));

  for (const [path, editors] of collidingPaths) {
    for (const agent of editors) {
      const peerTitles = editors.filter((peer) => peer.key !== agent.key).map((peer) => peer.title);
      const existing = collisionsByAgentKey.get(agent.key);
      const item: WorkingSetCollision = { path, peerTitles };
      if (existing === undefined) {
        collisionsByAgentKey.set(agent.key, [item]);
      } else {
        existing.push(item);
      }
    }
  }

  return collisionsByAgentKey;
}
