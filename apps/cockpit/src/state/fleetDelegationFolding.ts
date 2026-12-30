import type {
  WireOrchestrationV2DynamicToolTurnItem,
  WireOrchestrationV2TurnItem,
} from "@hobotnica/contracts/cockpitWireTypes";

import { extractHtmlRenderMeta, extractSentMessage } from "./cockpitHelpers.ts";
import type { FleetWaveGroup } from "./fleetReducer.ts";
import { nonEmptyString } from "./valueHelpers.ts";

const DELEGATION_LAUNCH_TOOL_REGEX = /(?:^|[._:/-])delegate_(task|wave)$/i;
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
  readonly waveById: ReadonlyMap<string, FleetWaveGroup>;
  readonly waveBySubagentId: ReadonlyMap<string, FleetWaveGroup>;
  readonly waveByChildThreadId?: ReadonlyMap<string, FleetWaveGroup>;
  readonly waveByRunId?: ReadonlyMap<string, FleetWaveGroup | null>;
  readonly ambiguousRunIds?: ReadonlySet<string>;
}

export function isDelegationLaunchToolItem(
  item: WireOrchestrationV2TurnItem,
): item is WireOrchestrationV2DynamicToolTurnItem & { readonly toolName: string } {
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
  const waveById = new Map<string, FleetWaveGroup>();
  const waveBySubagentId = new Map<string, FleetWaveGroup>();
  const waveByChildThreadId = new Map<string, FleetWaveGroup>();
  const waveByRunId = new Map<string, FleetWaveGroup | null>();
  const ambiguousRunIds = new Set<string>();

  for (const wave of waves) {
    waveById.set(wave.waveId, wave);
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
    waveById,
    waveBySubagentId,
    waveByChildThreadId,
    waveByRunId,
    ambiguousRunIds,
  };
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
  const launch = DELEGATION_LAUNCH_TOOL_REGEX.exec(normalizedToolName);
  const output = typeof item.output === "object" ? item.output : null;
  if (output && "isError" in output && output.isError === true) return null;
  const waveId =
    output && "waveId" in output && typeof output.waveId === "string" ? output.waveId : null;
  if (launch) {
    if (!FOLDABLE_LAUNCH_STATUSES.has(item.status)) return null;
    // Several waves may start in one run. Only a confirmed wave ID identifies a batch launch.
    if (launch[1]?.toLowerCase() === "wave") {
      return waveId === null ? null : (lookups.waveById.get(waveId) ?? null);
    }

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
    if (waveId !== null) return lookups.waveById.get(waveId) ?? null;
    const input = item.input;
    if (typeof input === "object" && input !== null) {
      if ("waveId" in input && typeof input.waveId === "string")
        return lookups.waveById.get(input.waveId) ?? null;
      if ("taskIds" in input && Array.isArray(input.taskIds)) {
        const [first] = input.taskIds;
        const wave = typeof first === "string" ? lookups.waveBySubagentId.get(first) : undefined;
        return wave &&
          input.taskIds.every(
            (id: unknown) => typeof id === "string" && lookups.waveBySubagentId.get(id) === wave,
          )
          ? wave
          : null;
      }
    }
    const targetIds = [
      ...new Set([...extractDelegatedTaskIds(item.input), ...extractDelegatedTaskIds(item.output)]),
    ];
    if (targetIds.length === 0) return null;
    return matchCandidateIdsToUniqueWave(targetIds, lookups);
  }

  return null;
}
