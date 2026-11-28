import type {
  WireOrchestrationV2DynamicToolTurnItem,
  WireOrchestrationV2Subagent,
  WireOrchestrationV2SubagentStatus,
  WireOrchestrationV2SubagentSummary,
  WireOrchestrationV2SubagentTurnItem,
  WireOrchestrationV2ThreadProjection,
  WireOrchestrationV2TurnItem,
  WireSubagentActivityPhase,
  WireSubagentPendingAction,
  WireSubagentPlanProgress,
  WireSubagentTelemetryEntry,
  WireSubagentTokenUsage,
  WireSubagentWorkingSetEntry,
} from "@hobotnica/contracts/cockpitWireTypes";

import { extractHtmlRenderMeta, extractSentMessage } from "./cockpitHelpers.ts";
import { formatElapsedDuration } from "./elapsedTimer.ts";
import { resolveProviderVisualMeta } from "./providerOptions.ts";

export type FleetFilterMode = "active" | "all" | "failed" | "attention";

export interface FleetAgentEntry {
  readonly key: string;
  readonly subagentId: string;
  readonly owningThreadId: string;
  readonly childThreadId: string | null;
  readonly origin: "app_owned" | "provider_native";
  readonly waveId: string;
  readonly waveOrder: number;
  readonly runId?: string | null;
  readonly role: string | null;
  readonly title: string;
  readonly providerInstanceId: string | null;
  readonly providerDriver: string | null;
  readonly model: string | null;
  readonly effort: string | null;
  readonly status: WireOrchestrationV2SubagentStatus;
  readonly phase: WireSubagentActivityPhase;
  readonly isActive: boolean;
  readonly isFailed: boolean;
  readonly isStopped: boolean;
  readonly activeToolName: string | null;
  readonly currentActivityLabel: string | null;
  readonly latestSnippet: string | null;
  readonly planProgress: WireSubagentPlanProgress | null;
  readonly workingSet: ReadonlyArray<WireSubagentWorkingSetEntry>;
  readonly tokenUsage: WireSubagentTokenUsage | null;
  readonly toolCount: number;
  readonly pendingActions: ReadonlyArray<WireSubagentPendingAction>;
  readonly pendingActionCount: number;
  readonly operatorPendingActions: ReadonlyArray<WireSubagentPendingAction>;
  readonly operatorPendingActionCount: number;
  readonly failureSummary: string | null;
  readonly failureClass: string | null;
  readonly promptPreview: string;
  readonly resultPreview: string | null;
  readonly fullResult: string | null;
  readonly turnItemId: string | null;
  readonly nativeSessionId: string | null;
  readonly startedAtMs: number;
  readonly updatedAtMs: number;
  readonly completedAtMs: number | null;
}

export interface FleetWaveGroup {
  readonly waveId: string;
  readonly label: string;
  readonly waveNumber: number;
  readonly agents: ReadonlyArray<FleetAgentEntry>;
  readonly totalCount: number;
  readonly activeCount: number;
  readonly completedCount: number;
  readonly failedCount: number;
  readonly stoppedCount: number;
  readonly needsYouCount: number;
  readonly startedAtMs: number;
}

export type CouncilVerdictKind = "block" | "approve" | "changes" | "warning" | "neutral";

export interface CouncilVerdictSummary {
  readonly label: string;
  readonly kind: CouncilVerdictKind;
  readonly blockersCount: number;
  readonly majorsCount: number;
  readonly minorsCount: number;
}

export interface MarkdownHeadingAnchor {
  readonly id: string;
  readonly normalizedKey: string;
  readonly text: string;
  readonly level: number;
}

const ACTIVE_PHASES = new Set<WireSubagentActivityPhase>([
  "starting",
  "thinking",
  "tool_running",
  "awaiting_approval",
]);

const TERMINAL_PHASES = new Set<WireSubagentActivityPhase>(["completed", "failed", "interrupted"]);

const ACTIVE_STATUSES = new Set<string>(["starting", "pending", "running", "waiting"]);

const FAILED_PHASES = new Set<WireSubagentActivityPhase>(["failed"]);

const FAILED_STATUSES = new Set<string>(["failed", "error"]);

const STOPPED_PHASES = new Set<WireSubagentActivityPhase>(["interrupted"]);

const STOPPED_STATUSES = new Set<string>(["cancelled", "interrupted"]);

const TERMINAL_STATUSES = new Set<WireOrchestrationV2SubagentStatus>([
  "completed",
  "failed",
  "cancelled",
  "interrupted",
]);

const PREVIEW_MAX_CHARS = 240;
const MAX_ARM_SEGMENTS = 8;
const DIGEST_MAX_CHARS = 6_000;
const DIGEST_MAX_ITEMS_PER_SEVERITY = 5;
const DIGEST_ITEM_MAX_CHARS = 180;

function parseIsoMs(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : null;
}

function nonEmptyString(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function truncatePreview(
  text: string | null | undefined,
  maxChars = PREVIEW_MAX_CHARS,
): string | null {
  const cleaned = nonEmptyString(text);
  if (cleaned === null) return null;
  const singleLine = cleaned.replace(/\s+/gu, " ");
  if (singleLine.length <= maxChars) return singleLine;
  return `${singleLine.slice(0, Math.max(1, maxChars - 1))}…`;
}

function phaseFromStatus(status: WireOrchestrationV2SubagentStatus): WireSubagentActivityPhase {
  switch (status) {
    case "idle":
    case "pending":
      return "starting";
    case "running":
    case "waiting":
      return "thinking";
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "cancelled":
    case "interrupted":
      return "interrupted";
  }
}

function statusFromPhase(phase: WireSubagentActivityPhase): WireOrchestrationV2SubagentStatus {
  switch (phase) {
    case "starting":
      return "pending";
    case "thinking":
    case "tool_running":
      return "running";
    case "awaiting_approval":
      return "waiting";
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "interrupted":
      return "interrupted";
  }
}

const DELIMITED_EFFORT_REGEX =
  /(?:[([:@/]\s*|\beffort\s*[:=]\s*)(ultrathink|ultracode|xhigh|max|high|medium|low)(?=\s*[\])]|$|\s|,)/iu;

function extractEffort(
  subagent: WireOrchestrationV2Subagent | null,
  model: string | null,
  title: string | null,
): string | null {
  const options = subagent?.modelSelection?.options;
  if (options !== undefined) {
    for (const option of options) {
      if (
        (option.id === "effort" || option.id === "reasoningEffort" || option.id === "reasoning") &&
        typeof option.value === "string" &&
        option.value.trim().length > 0
      ) {
        return option.value.trim().toLowerCase();
      }
      if (option.id === "ultrathink" && option.value === true) {
        return "ultrathink";
      }
    }
  }
  const workflowEffort = subagent?.workflow?.agents.find((agent) =>
    nonEmptyString(agent.effort),
  )?.effort;
  if (workflowEffort) {
    return workflowEffort.trim().toLowerCase();
  }
  for (const source of [model, title]) {
    if (!source) continue;
    const match = DELIMITED_EFFORT_REGEX.exec(source);
    if (match?.[1]) {
      return match[1].toLowerCase();
    }
  }
  return null;
}

interface MergeBucket {
  subagentId: string;
  owningThreadId: string;
  childThreadId: string | null;
  telemetry: WireSubagentTelemetryEntry | null;
  summary: WireOrchestrationV2SubagentSummary | null;
  projectionSubagent: WireOrchestrationV2Subagent | null;
  turnItem: WireOrchestrationV2SubagentTurnItem | null;
}

function collectSubagentTurnItems(
  projection: WireOrchestrationV2ThreadProjection | null,
): ReadonlyArray<WireOrchestrationV2SubagentTurnItem> {
  if (projection === null) return [];
  const byId = new Map<string, WireOrchestrationV2SubagentTurnItem>();
  for (const item of projection.turnItems) {
    if (item.type === "subagent") {
      byId.set(item.id, item);
    }
  }
  for (const row of projection.visibleTurnItems) {
    if (row.item.type === "subagent") {
      const existing = byId.get(row.item.id);
      if (
        existing === undefined ||
        (existing.result === null && row.item.result !== null) ||
        row.item.updatedAt > existing.updatedAt
      ) {
        byId.set(row.item.id, row.item);
      }
    }
  }
  return [...byId.values()];
}

export function selectFleetAgentsForThread(input: {
  readonly threadId: string;
  readonly telemetryByKey: Readonly<Record<string, WireSubagentTelemetryEntry>>;
  readonly summaries: ReadonlyArray<WireOrchestrationV2SubagentSummary>;
  readonly projection: WireOrchestrationV2ThreadProjection | null;
}): ReadonlyArray<FleetAgentEntry> {
  const { threadId, telemetryByKey, summaries, projection } = input;
  const buckets: MergeBucket[] = [];
  const byChildThreadId = new Map<string, MergeBucket>();
  const bySubagentId = new Map<string, MergeBucket>();

  const registerBucketKeys = (bucket: MergeBucket) => {
    bySubagentId.set(bucket.subagentId, bucket);
    if (bucket.childThreadId !== null) {
      byChildThreadId.set(bucket.childThreadId, bucket);
    }
  };

  const getOrCreateBucket = (subagentId: string, childThreadId: string | null): MergeBucket => {
    const byChild = childThreadId !== null ? byChildThreadId.get(childThreadId) : undefined;
    const bySub = bySubagentId.get(subagentId);

    if (byChild !== undefined && bySub !== undefined && byChild !== bySub) {
      // Merge both into the bucket with live telemetry preference so no pre-bound entry duplicates.
      const merged: MergeBucket = {
        subagentId: bySub.subagentId || byChild.subagentId,
        owningThreadId: threadId,
        childThreadId: byChild.childThreadId ?? bySub.childThreadId,
        telemetry:
          byChild.telemetry !== null && bySub.telemetry !== null
            ? byChild.telemetry.updatedAtMs >= bySub.telemetry.updatedAtMs
              ? byChild.telemetry
              : bySub.telemetry
            : (byChild.telemetry ?? bySub.telemetry),
        summary: byChild.summary ?? bySub.summary,
        projectionSubagent: byChild.projectionSubagent ?? bySub.projectionSubagent,
        turnItem: byChild.turnItem ?? bySub.turnItem,
      };
      const removeIdx = buckets.indexOf(bySub);
      if (removeIdx !== -1) buckets.splice(removeIdx, 1);
      const replaceIdx = buckets.indexOf(byChild);
      if (replaceIdx !== -1) buckets[replaceIdx] = merged;
      for (const [key, value] of bySubagentId.entries()) {
        if (value === byChild || value === bySub) {
          bySubagentId.set(key, merged);
        }
      }
      for (const [key, value] of byChildThreadId.entries()) {
        if (value === byChild || value === bySub) {
          byChildThreadId.set(key, merged);
        }
      }
      registerBucketKeys(merged);
      return merged;
    }

    const existing = byChild ?? bySub;
    if (existing !== undefined) {
      if (existing.childThreadId === null && childThreadId !== null) {
        existing.childThreadId = childThreadId;
      }
      if (existing.subagentId.length === 0 && subagentId.length > 0) {
        existing.subagentId = subagentId;
      }
      registerBucketKeys(existing);
      return existing;
    }

    const created: MergeBucket = {
      subagentId,
      owningThreadId: threadId,
      childThreadId,
      telemetry: null,
      summary: null,
      projectionSubagent: null,
      turnItem: null,
    };
    buckets.push(created);
    registerBucketKeys(created);
    return created;
  };

  for (const summary of summaries) {
    if (summary.threadId !== threadId) continue;
    const bucket = getOrCreateBucket(summary.subagentId, summary.childThreadId);
    if (bucket.summary === null || summary.updatedAtMs >= bucket.summary.updatedAtMs) {
      bucket.summary = summary;
    }
  }

  if (projection !== null && projection.thread.id === threadId) {
    for (const subagent of projection.subagents) {
      if (subagent.threadId !== threadId) continue;
      const bucket = getOrCreateBucket(subagent.id, subagent.childThreadId);
      bucket.projectionSubagent = subagent;
    }
    for (const turnItem of collectSubagentTurnItems(projection)) {
      const bucket = getOrCreateBucket(turnItem.subagentId, turnItem.childThreadId);
      bucket.turnItem = turnItem;
    }
  }

  for (const entry of Object.values(telemetryByKey)) {
    if (entry.origin === "root") continue;
    if (entry.owningThreadId !== threadId && entry.parentThreadId !== threadId) continue;
    const bucket = getOrCreateBucket(entry.subagentId, entry.childThreadId);
    if (
      bucket.telemetry === null ||
      entry.updatedAtMs > bucket.telemetry.updatedAtMs ||
      (entry.updatedAtMs === bucket.telemetry.updatedAtMs &&
        entry.childThreadId !== null &&
        bucket.telemetry.childThreadId === null)
    ) {
      bucket.telemetry = entry;
    }
  }

  const drafts = buckets.map((bucket) => {
    const telemetry = bucket.telemetry;
    const summary = bucket.summary;
    const proj = bucket.projectionSubagent;
    const turnItem = bucket.turnItem;

    const childThreadId =
      telemetry?.childThreadId ??
      summary?.childThreadId ??
      proj?.childThreadId ??
      turnItem?.childThreadId ??
      bucket.childThreadId;
    const subagentId = bucket.subagentId;
    const key = childThreadId ?? subagentId;

    const origin: "app_owned" | "provider_native" =
      telemetry?.origin === "provider_native" || telemetry?.origin === "app_owned"
        ? telemetry.origin
        : (summary?.origin ??
          proj?.origin ??
          turnItem?.origin ??
          (childThreadId ? "app_owned" : "provider_native"));

    const runId = proj?.runId ?? summary?.runId ?? turnItem?.runId ?? null;
    const waveId =
      nonEmptyString(telemetry?.waveId) ??
      nonEmptyString(summary?.waveId) ??
      (runId !== null ? `${runId}:wave-1` : "wave-default");

    const projStartedMs = parseIsoMs(proj?.startedAt ?? turnItem?.startedAt);
    const projUpdatedMs = parseIsoMs(proj?.updatedAt ?? turnItem?.updatedAt);
    const projCompletedMs = parseIsoMs(proj?.completedAt ?? turnItem?.completedAt);

    const updatedAtMs = Math.max(
      telemetry?.updatedAtMs ?? 0,
      summary?.updatedAtMs ?? 0,
      projUpdatedMs ?? 0,
    );
    const startedAtMs =
      telemetry?.startedAtMs ?? summary?.startedAtMs ?? projStartedMs ?? updatedAtMs;
    const completedAtMs =
      telemetry?.completedAtMs ?? summary?.completedAtMs ?? projCompletedMs ?? null;

    const durableUpdatedAtMs = Math.max(summary?.updatedAtMs ?? 0, projUpdatedMs ?? 0);
    const durableStatus: WireOrchestrationV2SubagentStatus | null =
      proj !== null && summary !== null
        ? (projUpdatedMs ?? 0) >= summary.updatedAtMs
          ? proj.status
          : summary.status
        : (summary?.status ?? proj?.status ?? null);

    let phase: WireSubagentActivityPhase;
    let status: WireOrchestrationV2SubagentStatus;

    if (telemetry !== null) {
      if (
        durableStatus !== null &&
        TERMINAL_STATUSES.has(durableStatus) &&
        !TERMINAL_PHASES.has(telemetry.phase) &&
        durableUpdatedAtMs > telemetry.updatedAtMs
      ) {
        status = durableStatus;
        phase = phaseFromStatus(durableStatus);
      } else {
        phase = telemetry.phase;
        if (durableStatus !== null && !TERMINAL_PHASES.has(telemetry.phase)) {
          status = TERMINAL_STATUSES.has(durableStatus)
            ? statusFromPhase(telemetry.phase)
            : durableStatus;
        } else if (
          durableStatus !== null &&
          TERMINAL_PHASES.has(telemetry.phase) &&
          TERMINAL_STATUSES.has(durableStatus)
        ) {
          status = durableStatus;
        } else {
          status = statusFromPhase(telemetry.phase);
        }
      }
    } else if (summary !== null) {
      status = durableStatus ?? summary.status;
      phase =
        proj !== null && (projUpdatedMs ?? 0) > summary.updatedAtMs
          ? phaseFromStatus(proj.status)
          : summary.phase;
    } else if (proj !== null) {
      status = proj.status;
      phase = phaseFromStatus(proj.status);
    } else if (turnItem !== null) {
      status =
        turnItem.status === "completed"
          ? "completed"
          : turnItem.status === "failed"
            ? "failed"
            : turnItem.status === "interrupted"
              ? "interrupted"
              : turnItem.status === "waiting"
                ? "waiting"
                : turnItem.status === "running"
                  ? "running"
                  : "pending";
      phase = phaseFromStatus(status);
    } else {
      status = "pending";
      phase = "starting";
    }

    const isActive =
      ACTIVE_PHASES.has(phase) || (!TERMINAL_PHASES.has(phase) && ACTIVE_STATUSES.has(status));
    const isFailed = FAILED_PHASES.has(phase) || FAILED_STATUSES.has(status);
    const isStopped = !isFailed && (STOPPED_PHASES.has(phase) || STOPPED_STATUSES.has(status));

    const role = nonEmptyString(telemetry?.role) ?? nonEmptyString(summary?.role) ?? null;
    const rawTitle =
      nonEmptyString(telemetry?.title) ??
      nonEmptyString(summary?.title) ??
      nonEmptyString(proj?.title) ??
      nonEmptyString(turnItem?.title);
    const title = rawTitle ?? role ?? subagentId;

    const providerInstanceId =
      nonEmptyString(telemetry?.providerInstanceId) ??
      nonEmptyString(summary?.providerInstanceId) ??
      nonEmptyString(proj?.providerInstanceId) ??
      nonEmptyString(turnItem?.providerInstanceId) ??
      null;
    const providerDriver =
      nonEmptyString(telemetry?.providerDriver) ??
      nonEmptyString(summary?.driver) ??
      nonEmptyString(proj?.driver) ??
      nonEmptyString(turnItem?.driver) ??
      null;
    const model =
      nonEmptyString(telemetry?.model) ??
      nonEmptyString(summary?.model) ??
      nonEmptyString(proj?.executedModel) ??
      nonEmptyString(proj?.model) ??
      nonEmptyString(proj?.modelSelection?.model) ??
      null;
    const explicitEffort = nonEmptyString(telemetry?.effort) ?? nonEmptyString(summary?.effort);
    const effort =
      explicitEffort !== null ? explicitEffort.toLowerCase() : extractEffort(proj, model, rawTitle);

    const workingSet = telemetry?.workingSet ?? [];
    const pendingActions = telemetry?.pendingActions ?? [];
    const operatorPendingActions = pendingActions.filter((action) => action.audience !== "parent");
    const pendingActionCount = Math.max(pendingActions.length, summary?.pendingActionCount ?? 0);
    const hasFreshOrParentOnlyTelemetry =
      telemetry !== null &&
      (summary === null ||
        telemetry.updatedAtMs >= summary.updatedAtMs ||
        (pendingActions.length > 0 && operatorPendingActions.length === 0));
    const operatorPendingActionCount = hasFreshOrParentOnlyTelemetry
      ? operatorPendingActions.length
      : Math.max(operatorPendingActions.length, summary?.pendingActionCount ?? 0);

    const failureSummary =
      nonEmptyString(telemetry?.failureSummary) ?? nonEmptyString(summary?.failureSummary) ?? null;
    const failureClass =
      nonEmptyString(telemetry?.failureClass) ?? nonEmptyString(summary?.failureClass) ?? null;

    const rawFullResult =
      (proj !== null && !proj.resultOmitted && nonEmptyString(proj.result) !== null
        ? proj.result
        : null) ??
      (turnItem !== null && !turnItem.resultOmitted && nonEmptyString(turnItem.result) !== null
        ? turnItem.result
        : null);

    const promptPreview =
      nonEmptyString(summary?.promptPreview) ??
      truncatePreview(proj?.prompt ?? turnItem?.prompt) ??
      "";
    const resultPreview =
      nonEmptyString(summary?.resultPreview) ?? truncatePreview(rawFullResult) ?? null;

    const telemetryToolCallCount =
      typeof telemetry?.toolCallCount === "number" && Number.isFinite(telemetry.toolCallCount)
        ? telemetry.toolCallCount
        : 0;
    const summaryToolCallCount =
      typeof summary?.toolCallCount === "number" && Number.isFinite(summary.toolCallCount)
        ? summary.toolCallCount
        : 0;
    const workflowToolCalls =
      typeof proj?.workflow?.toolCalls === "number" && Number.isFinite(proj.workflow.toolCalls)
        ? proj.workflow.toolCalls
        : 0;
    const toolCount = Math.max(
      telemetryToolCallCount,
      summaryToolCallCount,
      workflowToolCalls,
      workingSet.length,
    );

    const nativeSessionId =
      nonEmptyString(telemetry?.nativeSessionId) ??
      nonEmptyString(proj?.nativeTaskRef?.nativeId) ??
      null;

    return {
      key,
      subagentId,
      owningThreadId: threadId,
      childThreadId,
      origin,
      waveId,
      waveOrder: startedAtMs,
      runId,
      role,
      title,
      providerInstanceId,
      providerDriver,
      model,
      effort,
      status,
      phase,
      isActive,
      isFailed,
      isStopped,
      activeToolName: telemetry?.activeToolName ?? summary?.activeToolName ?? null,
      currentActivityLabel:
        telemetry?.currentActivityLabel ??
        summary?.currentActivityLabel ??
        truncatePreview(proj?.progress ?? turnItem?.progress) ??
        null,
      latestSnippet:
        telemetry?.latestSnippet ??
        summary?.latestSnippet ??
        truncatePreview(rawFullResult ?? proj?.progress ?? turnItem?.progress) ??
        null,
      planProgress: telemetry?.planProgress ?? summary?.planProgress ?? null,
      workingSet,
      tokenUsage: telemetry?.tokenUsage ?? summary?.tokenUsage ?? null,
      toolCount,
      pendingActions,
      pendingActionCount,
      operatorPendingActions,
      operatorPendingActionCount,
      failureSummary,
      failureClass,
      promptPreview,
      resultPreview,
      fullResult: rawFullResult,
      turnItemId: turnItem?.id ?? null,
      nativeSessionId,
      startedAtMs,
      updatedAtMs,
      completedAtMs,
    } satisfies FleetAgentEntry;
  });

  const waveOrderById = new Map<string, number>();
  for (const draft of drafts) {
    const candidate = draft.startedAtMs > 0 ? draft.startedAtMs : draft.updatedAtMs;
    const existing = waveOrderById.get(draft.waveId);
    if (existing === undefined || candidate < existing) {
      waveOrderById.set(draft.waveId, candidate);
    }
  }

  return drafts
    .map((draft) => ({
      ...draft,
      waveOrder: waveOrderById.get(draft.waveId) ?? draft.waveOrder,
    }))
    .toSorted((left, right) => {
      if (left.waveOrder !== right.waveOrder) return left.waveOrder - right.waveOrder;
      if (left.waveId !== right.waveId) return left.waveId.localeCompare(right.waveId);
      if (left.startedAtMs !== right.startedAtMs) return left.startedAtMs - right.startedAtMs;
      return left.key.localeCompare(right.key);
    });
}

export function groupFleetAgentsByWave(
  agents: ReadonlyArray<FleetAgentEntry>,
  filter: FleetFilterMode = "all",
): ReadonlyArray<FleetWaveGroup> {
  if (agents.length === 0) return [];

  const buckets = new Map<string, FleetAgentEntry[]>();
  for (const agent of agents) {
    const existing = buckets.get(agent.waveId);
    if (existing === undefined) {
      buckets.set(agent.waveId, [agent]);
    } else {
      existing.push(agent);
    }
  }

  const chronologicalWaves = [...buckets.entries()]
    .map(([waveId, waveAgents]) => {
      const sortedAgents = waveAgents.toSorted((left, right) => {
        if (left.startedAtMs !== right.startedAtMs) return left.startedAtMs - right.startedAtMs;
        return left.key.localeCompare(right.key);
      });
      let startedAtMs = Number.POSITIVE_INFINITY;
      let waveOrder = Number.POSITIVE_INFINITY;
      let activeCount = 0;
      let completedCount = 0;
      let failedCount = 0;
      let stoppedCount = 0;
      let needsYouCount = 0;

      for (const agent of sortedAgents) {
        if (agent.startedAtMs < startedAtMs) startedAtMs = agent.startedAtMs;
        if (agent.waveOrder < waveOrder) waveOrder = agent.waveOrder;
        if (agent.isActive) activeCount += 1;
        if (agent.isFailed) {
          failedCount += 1;
        } else if (agent.isStopped) {
          stoppedCount += 1;
        } else if (
          !agent.isActive &&
          (agent.phase === "completed" || agent.status === "completed")
        ) {
          completedCount += 1;
        }
        if (agent.operatorPendingActionCount > 0) {
          needsYouCount += agent.operatorPendingActionCount;
        }
      }

      return {
        waveId,
        waveOrder: Number.isFinite(waveOrder) ? waveOrder : 0,
        startedAtMs: Number.isFinite(startedAtMs) ? startedAtMs : 0,
        allAgents: sortedAgents,
        totalCount: sortedAgents.length,
        activeCount,
        completedCount,
        failedCount,
        stoppedCount,
        needsYouCount,
      };
    })
    .toSorted((left, right) => {
      if (left.waveOrder !== right.waveOrder) return left.waveOrder - right.waveOrder;
      if (left.startedAtMs !== right.startedAtMs) return left.startedAtMs - right.startedAtMs;
      return left.waveId.localeCompare(right.waveId);
    });

  const numberedWaves: FleetWaveGroup[] = [];
  for (let index = 0; index < chronologicalWaves.length; index += 1) {
    const wave = chronologicalWaves[index]!;
    const waveNumber = index + 1;
    const filteredAgents =
      filter === "active"
        ? wave.allAgents.filter((agent) => agent.isActive)
        : filter === "failed"
          ? wave.allAgents.filter((agent) => agent.isFailed)
          : filter === "attention"
            ? wave.allAgents.filter(
                (agent) => agent.operatorPendingActionCount > 0 || agent.isFailed,
              )
            : wave.allAgents;

    if (filter !== "all" && filteredAgents.length === 0) {
      continue;
    }

    numberedWaves.push({
      waveId: wave.waveId,
      label: `Wave ${waveNumber}`,
      waveNumber,
      agents: filteredAgents,
      totalCount: wave.totalCount,
      activeCount: wave.activeCount,
      completedCount: wave.completedCount,
      failedCount: wave.failedCount,
      stoppedCount: wave.stoppedCount,
      needsYouCount: wave.needsYouCount,
      startedAtMs: wave.startedAtMs,
    });
  }

  return numberedWaves.toReversed();
}

const GENERIC_WAVE_LABEL_REGEX = /^wave\s+\d+$/iu;

const HUMAN_ROLE_LABELS: Readonly<Record<string, string>> = {
  review: "Review",
  reviewer: "Review",
  research: "Research",
  researcher: "Research",
  implementation: "Implementation",
  implementer: "Implementation",
  design: "Design",
  designer: "Design",
  test: "Tests",
  tester: "Tests",
  security: "Security",
  architect: "Architecture",
  explorer: "Exploration",
};

function parseToolInputRecord(input: unknown): Readonly<Record<string, unknown>> | null {
  if (input === null || input === undefined) return null;
  if (typeof input === "string") {
    const trimmed = input.trim();
    if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return null;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
        ? (parsed as Readonly<Record<string, unknown>>)
        : null;
    } catch {
      return null;
    }
  }
  if (typeof input === "object" && !Array.isArray(input)) {
    return input as Readonly<Record<string, unknown>>;
  }
  return null;
}

function extractCommonTitlePrefix(titles: ReadonlyArray<string>): string | null {
  if (titles.length === 0) return null;
  if (titles.length === 1) {
    return truncatePreview(titles[0], 42);
  }
  const tokenized = titles
    .map((title) => title.trim().split(/\s+/u).filter(Boolean))
    .filter((words) => words.length > 0);
  if (tokenized.length < 2) return null;

  const first = tokenized[0]!;
  const shared: string[] = [];
  for (let i = 0; i < first.length; i += 1) {
    const candidate = first[i]!;
    const lower = candidate.toLowerCase();
    if (tokenized.every((words) => words[i]?.toLowerCase() === lower)) {
      shared.push(candidate);
    } else {
      break;
    }
  }

  if (shared.length === 0) return null;
  const joined = shared
    .join(" ")
    .replace(/[\s:–—\-/·([,]+$/u, "")
    .trim();
  return joined.length >= 3 ? truncatePreview(joined, 42) : null;
}

function humanizeWaveRole(role: string): string | null {
  const cleaned = role.trim().toLowerCase();
  if (cleaned.length === 0 || cleaned === "general") return null;
  const mapped = HUMAN_ROLE_LABELS[cleaned];
  if (mapped !== undefined) return mapped;
  const words = cleaned.replace(/[_-]+/gu, " ").replace(/\s+/gu, " ").trim();
  return words.length > 0 ? `${words[0]!.toUpperCase()}${words.slice(1)}` : null;
}

export function deriveWaveDisplayLabel(
  wave: Pick<FleetWaveGroup, "label" | "waveNumber" | "agents">,
  foldedTools?: ReadonlyArray<WireOrchestrationV2DynamicToolTurnItem>,
): string {
  const existing = nonEmptyString(wave.label);
  if (existing !== null && !GENERIC_WAVE_LABEL_REGEX.test(existing)) {
    return existing;
  }

  const toolTitles: string[] = [];
  const toolRoles: string[] = [];
  for (const tool of foldedTools ?? []) {
    if (!isDelegationLaunchToolItem(tool)) continue;
    const record = parseToolInputRecord(tool.input);
    if (record === null) continue;
    const title = nonEmptyString(typeof record.title === "string" ? record.title : null);
    if (title !== null) toolTitles.push(title);
    const role = nonEmptyString(typeof record.role === "string" ? record.role : null);
    if (role !== null) toolRoles.push(role);
  }

  const fromToolTitles = extractCommonTitlePrefix(toolTitles);
  if (fromToolTitles !== null) return fromToolTitles;

  if (toolRoles.length > 0) {
    const uniqueRoles = new Set(toolRoles.map((role) => role.toLowerCase()));
    if (uniqueRoles.size === 1) {
      const label = humanizeWaveRole(toolRoles[0]!);
      if (label !== null) return label;
    }
  }

  const agentTitles = wave.agents
    .map((agent) => nonEmptyString(agent.title))
    .filter((value): value is string => value !== null);
  if (agentTitles.length >= 2) {
    const fromAgentTitles = extractCommonTitlePrefix(agentTitles);
    if (fromAgentTitles !== null) return fromAgentTitles;
  }

  const agentRoles = wave.agents
    .map((agent) => nonEmptyString(agent.role))
    .filter((value): value is string => value !== null);
  if (agentRoles.length > 0) {
    const uniqueAgentRoles = new Set(agentRoles.map((role) => role.toLowerCase()));
    if (uniqueAgentRoles.size === 1) {
      const label = humanizeWaveRole(agentRoles[0]!);
      if (label !== null) return label;
    }
  }

  return existing ?? `Wave ${wave.waveNumber}`;
}

export function selectActiveChildProviderColors(
  telemetryByKey: Readonly<Record<string, WireSubagentTelemetryEntry>>,
  rootThreadId: string,
): ReadonlyArray<string> {
  const deduped = new Map<string, WireSubagentTelemetryEntry>();

  for (const entry of Object.values(telemetryByKey)) {
    if (entry.origin === "root") continue;
    if (entry.owningThreadId !== rootThreadId && entry.parentThreadId !== rootThreadId) continue;
    if (!ACTIVE_PHASES.has(entry.phase)) continue;
    const canonicalKey = entry.childThreadId ?? entry.subagentId;
    const existing = deduped.get(canonicalKey);
    if (existing === undefined || entry.updatedAtMs >= existing.updatedAtMs) {
      deduped.set(canonicalKey, entry);
    }
  }

  return [...deduped.values()]
    .toSorted((left, right) => {
      if (left.startedAtMs !== right.startedAtMs) return left.startedAtMs - right.startedAtMs;
      return left.key.localeCompare(right.key);
    })
    .slice(0, MAX_ARM_SEGMENTS)
    .map(
      (entry) =>
        resolveProviderVisualMeta(entry.providerDriver || entry.providerInstanceId).colorVar,
    );
}

interface FenceState {
  readonly char: "`" | "~";
  readonly length: number;
}

function updateFenceState(
  trimmedLine: string,
  current: FenceState | null,
): {
  readonly next: FenceState | null;
  readonly isFenceLine: boolean;
} {
  const first = trimmedLine[0];
  if (first !== "`" && first !== "~") {
    return { next: current, isFenceLine: false };
  }
  let run = 0;
  while (run < trimmedLine.length && trimmedLine[run] === first) {
    run += 1;
  }
  if (run < 3) {
    return { next: current, isFenceLine: false };
  }
  if (current === null) {
    return { next: { char: first, length: run }, isFenceLine: true };
  }
  if (
    current.char === first &&
    run >= current.length &&
    trimmedLine.slice(run).trim().length === 0
  ) {
    return { next: null, isFenceLine: true };
  }
  return { next: current, isFenceLine: false };
}

function stripInlineMarkdown(raw: string): string {
  let text = raw.trim();
  // Replace markdown links `[label](url)` with `label` linearly.
  text = text.replace(/\[([^\]]+)\]\([^)]*\)/gu, "$1");
  text = text.replace(/[*_`~]/gu, "");
  return text.replace(/\s+/gu, " ").trim();
}

function parseAtxHeading(line: string): { readonly level: number; readonly text: string } | null {
  let idx = 0;
  while (idx < line.length && idx < 3 && line[idx] === " ") {
    idx += 1;
  }
  let hashes = 0;
  while (idx + hashes < line.length && line[idx + hashes] === "#") {
    hashes += 1;
  }
  if (hashes < 1 || hashes > 4) return null;
  const afterHashes = line[idx + hashes];
  if (afterHashes !== " " && afterHashes !== "\t") return null;

  let body = line.slice(idx + hashes).trim();
  // Strip optional closing hashes preceded by whitespace.
  let end = body.length;
  while (end > 0 && body[end - 1] === "#") {
    end -= 1;
  }
  if (end < body.length && (end === 0 || body[end - 1] === " " || body[end - 1] === "\t")) {
    body = body.slice(0, end).trim();
  }
  const cleanText = stripInlineMarkdown(body);
  return cleanText.length > 0 ? { level: hashes, text: cleanText } : null;
}

function normalizeHeadingKey(rawText: string): string {
  let normalized = stripInlineMarkdown(rawText).toLowerCase();
  // Strip leading numeric or section prefixes such as "1.", "2.1)", "3 -".
  normalized = normalized.replace(/^\d+(?:\.\d+)*[.):-]?\s+/u, "");
  // Strip trailing parenthetical/bracketed counts such as "(2)", "(0 items)", "[3]".
  normalized = normalized.replace(/\s*[([]\s*\d+[^)\]]*[)\]]\s*$/u, "");
  // Strip trailing colon/dash counts such as ": 2" or "— 3".
  normalized = normalized.replace(/\s*[:—–-]\s*\d+\s*$/u, "");
  // Keep alphanumeric + spaces.
  normalized = normalized
    .replace(/[^a-z0-9\s]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  return normalized;
}

function slugifyHeading(key: string): string {
  const slug = key.replace(/\s+/gu, "-").replace(/^-+|-+$/gu, "");
  return slug.length > 0 ? slug : "section";
}

function stemHeadingWord(word: string): string {
  if (word === "blockers" || word === "blocking" || word === "blocker") return "blocker";
  if (word === "majors" || word === "major") return "major";
  if (word === "minors" || word === "minor") return "minor";
  if (word === "nits" || word === "nit" || word === "nitpicks" || word === "nitpick") return "nit";
  if (word.length > 4 && word.endsWith("ies")) return `${word.slice(0, -3)}y`;
  if (word.length > 3 && word.endsWith("s") && !word.endsWith("ss")) return word.slice(0, -1);
  return word;
}

function stemHeadingPhrase(normalized: string): ReadonlyArray<string> {
  if (normalized.length === 0) return [];
  return normalized.split(" ").filter(Boolean).map(stemHeadingWord);
}

export function extractMarkdownHeadings(
  markdown: string | null | undefined,
): ReadonlyArray<MarkdownHeadingAnchor> {
  if (!markdown || markdown.trim().length === 0) return [];
  const lines = markdown.split(/\r?\n/u);
  const anchors: MarkdownHeadingAnchor[] = [];
  const usedIds = new Map<string, number>();
  let fence: FenceState | null = null;

  for (const line of lines) {
    const trimmed = line.trim();
    const fenceResult = updateFenceState(trimmed, fence);
    fence = fenceResult.next;
    if (fenceResult.isFenceLine || fence !== null) continue;

    const heading = parseAtxHeading(line);
    if (heading === null) continue;

    const normalizedKey = normalizeHeadingKey(heading.text);
    const baseId = slugifyHeading(normalizedKey);
    const count = (usedIds.get(baseId) ?? 0) + 1;
    usedIds.set(baseId, count);
    const id = count === 1 ? baseId : `${baseId}-${count}`;

    anchors.push({
      id,
      normalizedKey,
      text: heading.text,
      level: heading.level,
    });
  }

  return anchors;
}

export function findMatchingHeadingKey(
  headings: ReadonlyArray<MarkdownHeadingAnchor>,
  targetKey: string,
): string | null {
  const normalizedTarget = normalizeHeadingKey(targetKey);
  if (normalizedTarget.length === 0 || headings.length === 0) return null;

  // 1. Exact normalizedKey match.
  for (const heading of headings) {
    if (heading.normalizedKey === normalizedTarget) {
      return heading.normalizedKey;
    }
  }

  // 2. Prefix match on normalizedKey.
  for (const heading of headings) {
    if (
      heading.normalizedKey.length > 0 &&
      (heading.normalizedKey.startsWith(normalizedTarget) ||
        normalizedTarget.startsWith(heading.normalizedKey))
    ) {
      return heading.normalizedKey;
    }
  }

  // 3. Word-stem match (e.g. "blocker" <-> "blockers", "major" <-> "major findings").
  const targetStems = stemHeadingPhrase(normalizedTarget);
  if (targetStems.length === 0) return null;
  const targetPrimary = targetStems[0]!;

  for (const heading of headings) {
    const candidateStems = stemHeadingPhrase(heading.normalizedKey);
    if (candidateStems.length === 0) continue;
    if (candidateStems[0] === targetPrimary) {
      return heading.normalizedKey;
    }
    const shorter = targetStems.length <= candidateStems.length ? targetStems : candidateStems;
    const longerSet = new Set(
      targetStems.length <= candidateStems.length ? candidateStems : targetStems,
    );
    if (shorter.every((stem) => longerSet.has(stem))) {
      return heading.normalizedKey;
    }
  }

  return null;
}

type SeverityBucket = "blockers" | "majors" | "minors";

function classifySeverityHeading(normalizedHeading: string): SeverityBucket | null {
  if (normalizedHeading.length === 0) return null;
  const words = normalizedHeading.split(" ");
  if (
    words.includes("blocker") ||
    words.includes("blockers") ||
    words.includes("blocking") ||
    words.includes("critical") ||
    words.includes("p0")
  ) {
    return "blockers";
  }
  if (
    words.includes("major") ||
    words.includes("majors") ||
    words.includes("p1") ||
    normalizedHeading.includes("high priority")
  ) {
    return "majors";
  }
  if (
    words.includes("minor") ||
    words.includes("minors") ||
    words.includes("nit") ||
    words.includes("nits") ||
    words.includes("nitpick") ||
    words.includes("nitpicks") ||
    words.includes("p2") ||
    normalizedHeading.includes("low priority")
  ) {
    return "minors";
  }
  return null;
}

function extractExplicitHeadingCount(rawHeadingText: string): number | null {
  const parenMatch = /\((\d+)\)\s*$/u.exec(rawHeadingText.trim());
  if (parenMatch?.[1]) {
    const value = Number(parenMatch[1]);
    return Number.isSafeInteger(value) ? value : null;
  }
  return null;
}

function isNonePlaceholder(text: string): boolean {
  const cleaned = stripInlineMarkdown(text)
    .toLowerCase()
    .replace(/[.!;:]+$/u, "")
    .trim();
  if (cleaned.length === 0) return true;
  return (
    cleaned === "none" ||
    cleaned === "n/a" ||
    cleaned === "na" ||
    cleaned === "nil" ||
    cleaned === "-" ||
    cleaned === "0" ||
    cleaned.startsWith("no blocker") ||
    cleaned.startsWith("no major") ||
    cleaned.startsWith("no minor") ||
    cleaned.startsWith("no nit") ||
    cleaned.startsWith("no issue") ||
    cleaned.startsWith("no finding") ||
    cleaned.startsWith("nothing to")
  );
}

function parseTopLevelListItem(line: string): string | null {
  const indent = line.length - line.trimStart().length;
  if (indent > 2) return null;
  const trimmed = line.trimStart();
  if (trimmed.startsWith("- ") || trimmed.startsWith("* ") || trimmed.startsWith("+ ")) {
    return trimmed.slice(2).trim();
  }
  const orderedMatch = /^\d+[.)]\s+(.+)$/u.exec(trimmed);
  return orderedMatch?.[1] ? orderedMatch[1].trim() : null;
}

function isTableSeparatorRow(trimmedLine: string): boolean {
  if (!trimmedLine.startsWith("|")) return false;
  const cells = trimmedLine
    .slice(1, trimmedLine.endsWith("|") ? -1 : undefined)
    .split("|")
    .map((cell) => cell.trim());
  return cells.length > 0 && cells.every((cell) => /^:?-{2,}:?$/u.test(cell));
}

function parseTableRowText(trimmedLine: string): string | null {
  if (!trimmedLine.startsWith("|") || isTableSeparatorRow(trimmedLine)) return null;
  const cells = trimmedLine
    .slice(1, trimmedLine.endsWith("|") ? -1 : undefined)
    .split("|")
    .map((cell) => stripInlineMarkdown(cell))
    .filter((cell) => cell.length > 0);
  if (cells.length === 0) return null;
  return cells.join(": ");
}

function parseStandaloneBoldSectionHeader(trimmedLine: string): string | null {
  if (!trimmedLine.startsWith("**")) return null;
  const closeIdx = trimmedLine.indexOf("**", 2);
  if (closeIdx === -1) return null;
  const trailing = trimmedLine.slice(closeIdx + 2).trim();
  if (trailing.length > 1 || (trailing.length === 1 && trailing !== ":")) return null;
  return trimmedLine.slice(2, closeIdx).replace(/:$/u, "").trim();
}

interface ParsedSeveritySections {
  readonly blockersCount: number;
  readonly majorsCount: number;
  readonly minorsCount: number;
  readonly blockerItems: ReadonlyArray<string>;
  readonly majorItems: ReadonlyArray<string>;
}

function parseSeveritySections(markdown: string): ParsedSeveritySections {
  const lines = markdown.split(/\r?\n/u);
  let fence: FenceState | null = null;

  interface ActiveSection {
    readonly bucket: SeverityBucket;
    readonly headingLevel: number;
    readonly explicitCount: number | null;
    subheadingItems: string[];
    bulletItems: string[];
    tableItems: string[];
    sawTableHeader: boolean;
    sawTableSeparator: boolean;
    sawNone: boolean;
  }

  let active: ActiveSection | null = null;
  const totals: Record<SeverityBucket, number> = {
    blockers: 0,
    majors: 0,
    minors: 0,
  };
  const collectedItems: Record<"blockers" | "majors", string[]> = {
    blockers: [],
    majors: [],
  };

  const finalizeActive = () => {
    if (active === null) return;
    let count = 0;
    let items: ReadonlyArray<string> = [];

    if (active.subheadingItems.length > 0) {
      count = active.subheadingItems.length;
      items = active.subheadingItems;
    } else if (active.tableItems.length > 0) {
      count = active.tableItems.length;
      items = active.tableItems;
    } else if (active.bulletItems.length > 0) {
      count = active.bulletItems.length;
      items = active.bulletItems;
    } else if (!active.sawNone && active.explicitCount !== null) {
      count = active.explicitCount;
    }

    totals[active.bucket] += count;
    if (active.bucket === "blockers" || active.bucket === "majors") {
      collectedItems[active.bucket].push(...items);
    }
    active = null;
  };

  for (const line of lines) {
    const trimmed = line.trim();
    const fenceResult = updateFenceState(trimmed, fence);
    fence = fenceResult.next;
    if (fenceResult.isFenceLine || fence !== null) continue;

    const heading = parseAtxHeading(line);
    if (heading !== null) {
      const normalized = normalizeHeadingKey(heading.text);
      const bucket = classifySeverityHeading(normalized);
      if (bucket !== null) {
        finalizeActive();
        active = {
          bucket,
          headingLevel: heading.level,
          explicitCount: extractExplicitHeadingCount(heading.text),
          subheadingItems: [],
          bulletItems: [],
          tableItems: [],
          sawTableHeader: false,
          sawTableSeparator: false,
          sawNone: false,
        };
        continue;
      }
      if (active !== null && heading.level > active.headingLevel) {
        if (!isNonePlaceholder(heading.text)) {
          active.subheadingItems.push(heading.text);
        }
        continue;
      }
      finalizeActive();
      continue;
    }

    const boldHeader = parseStandaloneBoldSectionHeader(trimmed);
    if (boldHeader !== null) {
      const bucket = classifySeverityHeading(normalizeHeadingKey(boldHeader));
      if (bucket !== null) {
        finalizeActive();
        active = {
          bucket,
          headingLevel: 4,
          explicitCount: extractExplicitHeadingCount(boldHeader),
          subheadingItems: [],
          bulletItems: [],
          tableItems: [],
          sawTableHeader: false,
          sawTableSeparator: false,
          sawNone: false,
        };
        continue;
      }
    }

    if (active === null || trimmed.length === 0) continue;

    if (trimmed.startsWith("|")) {
      if (isTableSeparatorRow(trimmed)) {
        active.sawTableSeparator = true;
      } else if (!active.sawTableHeader && !active.sawTableSeparator) {
        active.sawTableHeader = true;
      } else {
        const rowText = parseTableRowText(trimmed);
        if (rowText !== null) {
          if (isNonePlaceholder(rowText)) {
            active.sawNone = true;
          } else {
            active.tableItems.push(rowText);
          }
        }
      }
      continue;
    }

    const listItem = parseTopLevelListItem(line);
    if (listItem !== null) {
      if (isNonePlaceholder(listItem)) {
        active.sawNone = true;
      } else {
        active.bulletItems.push(stripInlineMarkdown(listItem));
      }
      continue;
    }

    if (isNonePlaceholder(trimmed)) {
      active.sawNone = true;
    }
  }

  finalizeActive();

  return {
    blockersCount: totals.blockers,
    majorsCount: totals.majors,
    minorsCount: totals.minors,
    blockerItems: collectedItems.blockers,
    majorItems: collectedItems.majors,
  };
}

function matchVerdictToken(text: string): {
  readonly label: string;
  readonly kind: CouncilVerdictKind;
} | null {
  const sample = stripInlineMarkdown(text).slice(0, 240);
  if (sample.length === 0) return null;

  if (/\b(?:changes\s+requested|request(?:ed)?\s+changes|needs?\s+changes)\b/iu.test(sample)) {
    return { label: "CHANGES REQUESTED", kind: "changes" };
  }
  if (/\b(?:do\s+not\s+(?:merge|approve|ship)|not\s+ready)\b/iu.test(sample)) {
    return { label: "BLOCK", kind: "block" };
  }
  if (/\b(?:block|blocked|reject|rejected)\b/iu.test(sample)) {
    return { label: "BLOCK", kind: "block" };
  }
  if (/\b(?:fail|failed)\b/iu.test(sample)) {
    return { label: "FAIL", kind: "block" };
  }
  if (
    /\b(?:approve(?:d)?\s+with\s+(?:nits|comments|minor)|conditional\s+approve)\b/iu.test(sample)
  ) {
    return { label: "APPROVE WITH NITS", kind: "warning" };
  }
  if (/\b(?:warn|warning|caution)\b/iu.test(sample)) {
    return { label: "WARNING", kind: "warning" };
  }
  if (/\b(?:approve|approved|lgtm)\b/iu.test(sample)) {
    return { label: "APPROVE", kind: "approve" };
  }
  if (/\b(?:ready(?:\s+to\s+merge)?|ship\s+it)\b/iu.test(sample)) {
    return { label: "READY", kind: "approve" };
  }
  if (/\b(?:pass|passed)\b/iu.test(sample)) {
    return { label: "PASS", kind: "approve" };
  }
  return null;
}

function extractExplicitVerdict(markdown: string): {
  readonly label: string;
  readonly kind: CouncilVerdictKind;
} | null {
  const lines = markdown.split(/\r?\n/u);
  let fence: FenceState | null = null;
  let awaitingVerdictBody = false;
  let nonEmptySeen = 0;
  let earlyFallback: { readonly label: string; readonly kind: CouncilVerdictKind } | null = null;

  for (const line of lines) {
    const trimmed = line.trim();
    const fenceResult = updateFenceState(trimmed, fence);
    fence = fenceResult.next;
    if (fenceResult.isFenceLine || fence !== null) continue;
    if (trimmed.length === 0) continue;

    nonEmptySeen += 1;
    const cleaned = stripInlineMarkdown(trimmed);

    if (awaitingVerdictBody) {
      awaitingVerdictBody = false;
      const bodyVerdict = matchVerdictToken(cleaned);
      if (bodyVerdict !== null) return bodyVerdict;
    }

    const heading = parseAtxHeading(line);
    if (heading !== null) {
      const normalized = normalizeHeadingKey(heading.text);
      if (
        normalized === "verdict" ||
        normalized === "decision" ||
        normalized === "overall verdict" ||
        normalized === "review verdict" ||
        normalized === "final verdict"
      ) {
        awaitingVerdictBody = true;
        continue;
      }
      if (/^(?:verdict|decision|status|recommendation)\s*[:—–-]/iu.test(heading.text)) {
        const inlineMatch = matchVerdictToken(heading.text);
        if (inlineMatch !== null) return inlineMatch;
      }
      continue;
    }

    const labelMatch =
      /^(?:overall\s+|final\s+|review\s+)?(?:verdict|decision|status|recommendation)\s*[:—–-]\s*(.+)$/iu.exec(
        cleaned,
      );
    if (labelMatch?.[1]) {
      const explicit = matchVerdictToken(labelMatch[1]);
      if (explicit !== null) return explicit;
    }

    if (earlyFallback === null && nonEmptySeen <= 8) {
      earlyFallback = matchVerdictToken(cleaned);
    }
  }

  return earlyFallback;
}

export function parseCouncilVerdict(markdown: string | null | undefined): CouncilVerdictSummary {
  if (!markdown || markdown.trim().length === 0) {
    return {
      label: "Pending",
      kind: "neutral",
      blockersCount: 0,
      majorsCount: 0,
      minorsCount: 0,
    };
  }

  const sections = parseSeveritySections(markdown);
  const explicit = extractExplicitVerdict(markdown);

  if (explicit !== null) {
    return {
      label: explicit.label,
      kind: explicit.kind,
      blockersCount: sections.blockersCount,
      majorsCount: sections.majorsCount,
      minorsCount: sections.minorsCount,
    };
  }

  if (sections.blockersCount > 0) {
    return {
      label: "BLOCK",
      kind: "block",
      blockersCount: sections.blockersCount,
      majorsCount: sections.majorsCount,
      minorsCount: sections.minorsCount,
    };
  }

  if (sections.majorsCount > 0) {
    return {
      label: "CHANGES REQUESTED",
      kind: "changes",
      blockersCount: sections.blockersCount,
      majorsCount: sections.majorsCount,
      minorsCount: sections.minorsCount,
    };
  }

  return {
    label: "Done",
    kind: "neutral",
    blockersCount: sections.blockersCount,
    majorsCount: sections.majorsCount,
    minorsCount: sections.minorsCount,
  };
}

function escapeMarkdownTableCell(value: string): string {
  return value.replace(/\|/gu, "\\|").replace(/\s+/gu, " ").trim();
}

const DIGEST_NON_REVIEW_EXCERPT_MAX_CHARS = 400;

function resolveCompareSeatStatusLabel(
  entry: FleetAgentEntry,
  verdict: CouncilVerdictSummary,
): string {
  if (entry.isFailed) return "Failed";
  if (entry.isStopped) return entry.status === "cancelled" ? "Stopped" : "Interrupted";
  if (entry.isActive) return "Running";
  if (verdict.kind !== "neutral") return verdict.label;
  return "Done";
}

function resolveCompareSeatDuration(entry: FleetAgentEntry): string {
  const endMs =
    entry.completedAtMs ??
    (!entry.isActive && entry.updatedAtMs > entry.startedAtMs ? entry.updatedAtMs : null);
  return formatElapsedDuration(entry.startedAtMs, endMs);
}

export function buildCouncilCompareDigest(
  seats: ReadonlyArray<{
    readonly entry: FleetAgentEntry;
    readonly verdict: CouncilVerdictSummary;
    readonly markdown: string;
  }>,
): string {
  if (seats.length === 0) return "";

  const hasReviewFindings = seats.some(
    (seat) => seat.verdict.blockersCount + seat.verdict.majorsCount + seat.verdict.minorsCount > 0,
  );

  if (!hasReviewFindings) {
    const lines: string[] = [
      "## Council Compare Digest",
      "",
      "| Seat | Provider / Model | Status | Duration |",
      "| --- | --- | --- | --- |",
    ];

    for (const seat of seats) {
      const providerMeta = resolveProviderVisualMeta(
        seat.entry.providerDriver || seat.entry.providerInstanceId,
      );
      const modelLabel = [
        providerMeta.label,
        seat.entry.model ?? null,
        seat.entry.effort ? `(${seat.entry.effort})` : null,
      ]
        .filter((part): part is string => part !== null && part.length > 0)
        .join(" · ");
      const statusLabel = resolveCompareSeatStatusLabel(seat.entry, seat.verdict);
      const durationLabel = resolveCompareSeatDuration(seat.entry);

      lines.push(
        `| ${escapeMarkdownTableCell(seat.entry.title)} | ${escapeMarkdownTableCell(modelLabel)} | ${escapeMarkdownTableCell(statusLabel)} | ${escapeMarkdownTableCell(durationLabel)} |`,
      );
    }

    for (const seat of seats) {
      const excerpt = truncatePreview(
        nonEmptyString(seat.markdown) ?? seat.entry.resultPreview,
        DIGEST_NON_REVIEW_EXCERPT_MAX_CHARS,
      );
      if (excerpt === null) continue;
      lines.push("", `### ${seat.entry.title}`, excerpt);
    }

    const joined = lines.join("\n");
    if (joined.length <= DIGEST_MAX_CHARS) {
      return joined;
    }
    return `${joined.slice(0, DIGEST_MAX_CHARS - 20).trimEnd()}\n\n…(truncated)`;
  }

  const lines: string[] = [
    "## Council Compare Digest",
    "",
    "| Seat | Provider / Model | Verdict | Blockers | Majors | Minors |",
    "| --- | --- | --- | ---: | ---: | ---: |",
  ];

  for (const seat of seats) {
    const providerMeta = resolveProviderVisualMeta(
      seat.entry.providerDriver || seat.entry.providerInstanceId,
    );
    const modelLabel = [
      providerMeta.label,
      seat.entry.model ?? null,
      seat.entry.effort ? `(${seat.entry.effort})` : null,
    ]
      .filter((part): part is string => part !== null && part.length > 0)
      .join(" · ");

    lines.push(
      `| ${escapeMarkdownTableCell(seat.entry.title)} | ${escapeMarkdownTableCell(modelLabel)} | ${escapeMarkdownTableCell(seat.verdict.label)} | ${seat.verdict.blockersCount} | ${seat.verdict.majorsCount} | ${seat.verdict.minorsCount} |`,
    );
  }

  for (const seat of seats) {
    const sections = parseSeveritySections(seat.markdown);
    const blockers = sections.blockerItems.slice(0, DIGEST_MAX_ITEMS_PER_SEVERITY);
    const majors = sections.majorItems.slice(0, DIGEST_MAX_ITEMS_PER_SEVERITY);
    if (blockers.length === 0 && majors.length === 0) continue;

    lines.push("", `### ${seat.entry.title} (${seat.verdict.label})`);
    for (const item of blockers) {
      const clipped = truncatePreview(item, DIGEST_ITEM_MAX_CHARS) ?? item;
      lines.push(`- **[Blocker]** ${clipped}`);
    }
    for (const item of majors) {
      const clipped = truncatePreview(item, DIGEST_ITEM_MAX_CHARS) ?? item;
      lines.push(`- **[Major]** ${clipped}`);
    }
  }

  const joined = lines.join("\n");
  if (joined.length <= DIGEST_MAX_CHARS) {
    return joined;
  }
  return `${joined.slice(0, DIGEST_MAX_CHARS - 20).trimEnd()}\n\n…(truncated)`;
}

const DELEGATION_LAUNCH_TOOL_REGEX = /(?:^|[._:/-])delegate_task$/i;
const DELEGATION_FOLLOWUP_TOOL_REGEX =
  /(?:^|[.:/-]|__|mcp_[a-z0-9-]+_)(?:task_status|task_cancel|hobotnica_thread_wait)$/i;
const CAPABILITIES_LOOKUP_TOOL_REGEX = /(?:^|[._:/-])orchestrator_capabilities$/i;
const FOLDABLE_LAUNCH_STATUSES = new Set<string>(["completed", "running", "pending"]);
const DELEGATED_TASK_ID_KEYS = [
  "taskId",
  "childThreadId",
  "threadId",
  "subagentId",
  "childNodeId",
] as const;
const MAX_DELEGATION_OUTPUT_DEPTH = 6;

export interface DelegationWaveLookups {
  readonly waveBySubagentId: ReadonlyMap<string, FleetWaveGroup>;
  readonly waveByChildThreadId?: ReadonlyMap<string, FleetWaveGroup>;
  readonly waveByRunId?: ReadonlyMap<string, FleetWaveGroup | null>;
  readonly ambiguousRunIds?: ReadonlySet<string>;
}

export function isDelegationLaunchToolItem(
  item: WireOrchestrationV2TurnItem,
): item is WireOrchestrationV2DynamicToolTurnItem {
  return (
    item.type === "dynamic_tool" &&
    typeof item.toolName === "string" &&
    DELEGATION_LAUNCH_TOOL_REGEX.test(item.toolName.trim())
  );
}

export function isCapabilitiesLookupToolItem(
  item: WireOrchestrationV2TurnItem,
): item is WireOrchestrationV2DynamicToolTurnItem {
  return (
    item.type === "dynamic_tool" &&
    typeof item.toolName === "string" &&
    CAPABILITIES_LOOKUP_TOOL_REGEX.test(item.toolName.trim())
  );
}

export function extractDelegatedTaskIds(output: unknown): ReadonlyArray<string> {
  const ids = new Set<string>();
  const visited = new WeakSet<object>();

  const walk = (value: unknown, depth: number): void => {
    if (value === null || value === undefined || depth > MAX_DELEGATION_OUTPUT_DEPTH) {
      return;
    }
    if (typeof value === "string") {
      const trimmed = value.trim();
      if (
        (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
        (trimmed.startsWith("[") && trimmed.endsWith("]"))
      ) {
        try {
          walk(JSON.parse(trimmed) as unknown, depth + 1);
        } catch {
          // Malformed or truncated JSON strings never throw.
        }
      }
      return;
    }
    if (typeof value !== "object") {
      return;
    }
    if (visited.has(value)) {
      return;
    }
    visited.add(value);

    if (Array.isArray(value)) {
      for (const entry of value) {
        walk(entry, depth + 1);
      }
      return;
    }

    const record = value as Readonly<Record<string, unknown>>;
    for (const key of DELEGATED_TASK_ID_KEYS) {
      const candidate = record[key];
      if (typeof candidate === "string") {
        const cleaned = candidate.trim();
        if (cleaned.length > 0) {
          ids.add(cleaned);
        }
      }
    }
    for (const entry of Object.values(record)) {
      if (entry !== null && (typeof entry === "object" || typeof entry === "string")) {
        walk(entry, depth + 1);
      }
    }
  };

  walk(output, 0);
  return [...ids];
}

export function buildDelegationWaveLookups(
  waves: ReadonlyArray<FleetWaveGroup>,
): DelegationWaveLookups {
  const waveBySubagentId = new Map<string, FleetWaveGroup>();
  const waveByChildThreadId = new Map<string, FleetWaveGroup>();
  const waveByRunId = new Map<string, FleetWaveGroup | null>();
  const ambiguousRunIds = new Set<string>();

  for (const wave of waves) {
    for (const agent of wave.agents) {
      waveBySubagentId.set(agent.subagentId, wave);
      if (agent.childThreadId !== null) {
        waveByChildThreadId.set(agent.childThreadId, wave);
      }
      const runId = nonEmptyString(agent.runId);
      if (runId !== null) {
        const existing = waveByRunId.get(runId);
        if (existing === undefined) {
          waveByRunId.set(runId, wave);
        } else if (existing !== null && existing.waveId !== wave.waveId) {
          waveByRunId.set(runId, null);
          ambiguousRunIds.add(runId);
        }
      }
    }
  }

  return {
    waveBySubagentId,
    waveByChildThreadId,
    waveByRunId,
    ambiguousRunIds,
  };
}

export function isDelegationFollowupToolItem(
  item: WireOrchestrationV2TurnItem,
): item is WireOrchestrationV2DynamicToolTurnItem {
  return (
    item.type === "dynamic_tool" &&
    typeof item.toolName === "string" &&
    DELEGATION_FOLLOWUP_TOOL_REGEX.test(item.toolName.trim())
  );
}

function matchCandidateIdsToUniqueWave(
  candidateIds: ReadonlyArray<string>,
  lookups: DelegationWaveLookups,
): FleetWaveGroup | null {
  const matchedWaves = new Map<string, FleetWaveGroup>();
  for (const id of candidateIds) {
    const bySubagent = lookups.waveBySubagentId.get(id);
    if (bySubagent !== undefined) {
      matchedWaves.set(bySubagent.waveId, bySubagent);
    }
    const byChildThread = lookups.waveByChildThreadId?.get(id);
    if (byChildThread !== undefined) {
      matchedWaves.set(byChildThread.waveId, byChildThread);
    }
  }
  if (matchedWaves.size !== 1) {
    return null;
  }
  return [...matchedWaves.values()][0] ?? null;
}

export function matchDelegationToolToWave(
  item: WireOrchestrationV2TurnItem,
  lookups: DelegationWaveLookups,
): FleetWaveGroup | null {
  if (item.type !== "dynamic_tool" || typeof item.toolName !== "string") return null;
  if (extractHtmlRenderMeta(item.output) !== null || extractSentMessage(item.output) !== null) {
    return null;
  }

  const normalizedToolName = item.toolName.trim();
  if (DELEGATION_LAUNCH_TOOL_REGEX.test(normalizedToolName)) {
    if (!FOLDABLE_LAUNCH_STATUSES.has(item.status)) return null;

    const outputIds = extractDelegatedTaskIds(item.output);
    if (outputIds.length > 0) {
      return matchCandidateIdsToUniqueWave(outputIds, lookups);
    }

    const inputIds = extractDelegatedTaskIds(item.input);
    if (inputIds.length > 0) {
      const matched = matchCandidateIdsToUniqueWave(inputIds, lookups);
      if (matched !== null) return matched;
    }

    const runId = nonEmptyString(item.runId);
    if (runId === null || lookups.ambiguousRunIds?.has(runId)) {
      return null;
    }
    return lookups.waveByRunId?.get(runId) ?? null;
  }

  if (DELEGATION_FOLLOWUP_TOOL_REGEX.test(normalizedToolName)) {
    if (item.status !== "completed") return null;
    const targetIds = [
      ...new Set([...extractDelegatedTaskIds(item.input), ...extractDelegatedTaskIds(item.output)]),
    ];
    if (targetIds.length === 0) return null;
    return matchCandidateIdsToUniqueWave(targetIds, lookups);
  }

  return null;
}

export function resolveCompareCandidateKeys(
  agents: ReadonlyArray<FleetAgentEntry>,
  pinnedKeys: ReadonlyArray<string>,
): ReadonlyArray<string> {
  if (agents.length === 0) return [];

  const byKey = new Map<string, FleetAgentEntry>();
  for (const agent of agents) {
    byKey.set(agent.key, agent);
  }

  const validPinnedKeys: string[] = [];
  const seenPinned = new Set<string>();
  for (const key of pinnedKeys) {
    if (seenPinned.has(key) || !byKey.has(key)) continue;
    seenPinned.add(key);
    validPinnedKeys.push(key);
  }

  if (validPinnedKeys.length >= 2) {
    return validPinnedKeys;
  }

  const waves = groupFleetAgentsByWave(agents, "all");
  const latestWaveAgents = waves[0]?.agents ?? agents;

  if (validPinnedKeys.length === 1) {
    const pinnedKey = validPinnedKeys[0]!;
    const pinnedAgent = byKey.get(pinnedKey)!;
    const pinnedWave = waves.find((wave) => wave.waveId === pinnedAgent.waveId);
    const ordered: string[] = [pinnedKey];
    const included = new Set<string>([pinnedKey]);

    const appendAgents = (source: ReadonlyArray<FleetAgentEntry>) => {
      for (const candidate of source) {
        if (included.has(candidate.key)) continue;
        included.add(candidate.key);
        ordered.push(candidate.key);
      }
    };

    if (pinnedWave !== undefined) {
      appendAgents(pinnedWave.agents);
    }
    if (ordered.length < 2) {
      appendAgents(latestWaveAgents);
    }
    if (ordered.length < 2) {
      appendAgents(waves.flatMap((wave) => wave.agents));
    }
    return ordered;
  }

  if (latestWaveAgents.length >= 2 || agents.length < 2) {
    return latestWaveAgents.map((agent) => agent.key);
  }

  const ordered: string[] = [];
  const included = new Set<string>();
  for (const wave of waves) {
    for (const agent of wave.agents) {
      if (included.has(agent.key)) continue;
      included.add(agent.key);
      ordered.push(agent.key);
    }
  }
  return ordered;
}
