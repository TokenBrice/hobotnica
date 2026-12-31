import {
  SUBAGENT_PLAN_STEPS_MAX_ENTRIES,
  SUBAGENT_PLAN_STEP_TEXT_MAX_CHARS,
  type OrchestrationV2ChiefOfStaffScope,
  type SubagentPendingAction,
  type SubagentTelemetryEntry,
} from "@hobotnica/contracts";
import { isDelegatedTaskObservationPaused } from "@hobotnica/shared/delegatedTaskLifecycle";
import { isLoopbackHostname } from "@hobotnica/shared/hostClassification";
import { sanitizeProjectSlug } from "@hobotnica/shared/path";

import { hasControlChars } from "../lib/text.ts";
import { sanitizeExternalText } from "./externalText.ts";

export const DEFAULT_CLAUDEVILLE_BASE_URL = "http://127.0.0.1:4000";
export const CLAUDEVILLE_PROTOCOL_VERSION = "hobotnica-telemetry.v1";

export const CLAUDEVILLE_SNAPSHOT_MAX_BYTES = 240 * 1024;
export const CLAUDEVILLE_SNAPSHOT_HARD_LIMIT_BYTES = 256 * 1024;

export const CLAUDEVILLE_BRIDGE_TITLE_MAX_CHARS = 256;
export const CLAUDEVILLE_BRIDGE_ACTIVITY_LABEL_MAX_CHARS = 120;
export const CLAUDEVILLE_BRIDGE_SNIPPET_MAX_CHARS = 140;
export const CLAUDEVILLE_BRIDGE_WORKING_SET_MAX_ENTRIES = 16;
const CLAUDEVILLE_BRIDGE_PATH_MAX_CHARS = 240;
const CLAUDEVILLE_BRIDGE_ROLE_MAX_CHARS = 120;
export const CLAUDEVILLE_BRIDGE_ID_MAX_CHARS = 256;
export const CLAUDEVILLE_BRIDGE_CWD_MAX_CHARS = 512;
const CLAUDEVILLE_BRIDGE_PENDING_ACTIONS_MAX_ENTRIES = 16;

export const PORTRAIT_MAX_BODY_BYTES = 65_536;

const PORTRAIT_MODEL_MAX_CHARS = 128;
const PORTRAIT_PROVIDER_MAX_CHARS = 64;
const PORTRAIT_EFFORT_MAX_CHARS = 32;
const PORTRAIT_PROJECT_MAX_CHARS = 64;
const PORTRAIT_ID_MAX_CHARS = 256;
export const PORTRAIT_HEADER_MAX_CHARS = 256;
const PNG_MAGIC_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export type ClaudeVilleBridgeMode = "dev" | "prod";
export type ClaudeVilleTurnState = "working" | "tool_pending" | "awaiting_input" | "unknown";

const claudeVilleMoods = ["working", "reviewing", "blocked", "paused", "done"] as const;
type ClaudeVilleMood = (typeof claudeVilleMoods)[number];

export function isClaudeVilleMood(value: unknown): value is ClaudeVilleMood {
  return claudeVilleMoods.some((mood) => mood === value);
}

const claudeVilleChiefOfStaffScopes = ["project", "global"] as const;

export function isClaudeVilleChiefOfStaffScope(
  value: unknown,
): value is OrchestrationV2ChiefOfStaffScope {
  return claudeVilleChiefOfStaffScopes.some((scope) => scope === value);
}

export function normalizeClaudeVilleChiefOfStaffScope(
  raw: string | null | undefined,
): OrchestrationV2ChiefOfStaffScope | undefined {
  if (typeof raw !== "string") return undefined;
  const normalized = raw.trim().toLowerCase();
  return isClaudeVilleChiefOfStaffScope(normalized) ? normalized : undefined;
}

function moodForEntry(entry: SubagentTelemetryEntry): ClaudeVilleMood {
  if (isDelegatedTaskObservationPaused(entry)) return "paused";
  if (
    entry.pendingActions.length > 0 ||
    entry.phase === "awaiting_approval" ||
    entry.phase === "failed" ||
    entry.phase === "interrupted"
  )
    return "blocked";
  if (entry.phase === "completed") return "done";
  if (/\breview(?:er|ing)?\b/i.test(entry.role ?? "")) return "reviewing";
  return "working";
}

export interface ClaudeVilleAgentWirePayload {
  readonly key: string;
  readonly subagentId: string;
  readonly owningThreadId: string;
  readonly parentThreadId: string | null;
  readonly childThreadId: string | null;
  readonly origin: SubagentTelemetryEntry["origin"];
  /** Always sent: ClaudeVille merges deltas, so only an explicit null clears a previous role. */
  readonly chiefOfStaffScope: OrchestrationV2ChiefOfStaffScope | null;
  readonly waveId: string | null;
  readonly teamName: string | null;
  readonly lastTurnActivityAtMs?: number;
  readonly mood?: ClaudeVilleMood;
  readonly supersedes: string | null;
  readonly role: string | null;
  readonly title: string | null;
  readonly provider: string | null;
  readonly providerDriver: string | null;
  readonly providerInstanceId: string | null;
  readonly model: string | null;
  readonly nativeSessionId: string | null;
  readonly cwd: string | null;
  readonly projectName: string | null;
  readonly turnState: ClaudeVilleTurnState;
  readonly phase: SubagentTelemetryEntry["phase"];
  readonly activeToolName: string | null;
  readonly currentActivityLabel: string | null;
  readonly latestSnippet: string | null;
  readonly workingSet: SubagentTelemetryEntry["workingSet"];
  readonly planProgress: SubagentTelemetryEntry["planProgress"];
  readonly tokenUsage: SubagentTelemetryEntry["tokenUsage"];
  readonly pendingActions: SubagentTelemetryEntry["pendingActions"];
  readonly waitAudience: "operator" | "parent" | null;
  readonly startedAtMs: number;
  readonly updatedAtMs: number;
  readonly completedAtMs: number | null;
}

export interface ClaudeVilleEnvelopeMeta {
  readonly protocol: typeof CLAUDEVILLE_PROTOCOL_VERSION;
  readonly instanceId: string;
  readonly bootId: string;
  readonly seq: number;
  readonly mode: ClaudeVilleBridgeMode;
  readonly serverTimeMs: number;
}

export interface ClaudeVilleSnapshotChunkEnvelope extends ClaudeVilleEnvelopeMeta {
  readonly type: "snapshot";
  readonly snapshotId: string;
  readonly chunkIndex: number;
  readonly totalChunks: number;
  readonly agents: ReadonlyArray<ClaudeVilleAgentWirePayload>;
}

export interface ClaudeVilleDeltaEnvelope extends ClaudeVilleEnvelopeMeta {
  readonly type: "delta";
  readonly upserts: ReadonlyArray<ClaudeVilleAgentWirePayload>;
  readonly removes: ReadonlyArray<string>;
}

export interface ClaudeVilleHeartbeatEnvelope extends ClaudeVilleEnvelopeMeta {
  readonly type: "heartbeat";
  readonly activeCount: number;
}

export interface ClaudeVillePortraitQuery {
  readonly mood?: ClaudeVilleMood;
  readonly model?: string;
  readonly provider?: string;
  readonly effort?: string;
  readonly chiefOfStaffScope?: OrchestrationV2ChiefOfStaffScope;
  readonly project?: string;
  readonly agentId?: string;
  readonly sessionId?: string;
  readonly nativeSessionId?: string;
  readonly threadId?: string;
  readonly subagentId?: string;
  readonly size?: 32 | 64;
}

const textEncoder = new TextEncoder();

export function byteLength(value: string): number {
  return textEncoder.encode(value).byteLength;
}

export function boundString(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  return `${value.slice(0, Math.max(1, maxChars - 1))}…`;
}

export function boundNullableString(
  value: string | null | undefined,
  maxChars: number,
): string | null {
  if (value == null) return null;
  return boundString(value, maxChars);
}

export function sanitizePortraitHeaderValue(raw: string | undefined): string | null {
  if (raw === undefined || hasControlChars(raw)) return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > PORTRAIT_HEADER_MAX_CHARS) return null;
  return trimmed;
}

export function isValidPngBytes(bytes: Uint8Array): boolean {
  if (bytes.byteLength < PNG_MAGIC_BYTES.byteLength || bytes.byteLength > PORTRAIT_MAX_BODY_BYTES) {
    return false;
  }
  for (let i = 0; i < PNG_MAGIC_BYTES.byteLength; i += 1) {
    if (bytes[i] !== PNG_MAGIC_BYTES[i]) return false;
  }
  return true;
}

function normalizePortraitQueryField(
  raw: string | undefined,
  maxChars: number,
): { readonly ok: true; readonly value: string | undefined } | { readonly ok: false } {
  if (raw === undefined) return { ok: true, value: undefined };
  if (hasControlChars(raw)) return { ok: false };
  const trimmed = raw.trim();
  if (trimmed.length === 0) return { ok: true, value: undefined };
  return { ok: true, value: trimmed.slice(0, maxChars) };
}

export function normalizePortraitQuery(query: ClaudeVillePortraitQuery): string | null {
  const model = normalizePortraitQueryField(query.model, PORTRAIT_MODEL_MAX_CHARS);
  const rawProvider = normalizePortraitQueryField(query.provider, PORTRAIT_PROVIDER_MAX_CHARS);
  const effort = normalizePortraitQueryField(query.effort, PORTRAIT_EFFORT_MAX_CHARS);
  const rawChiefOfStaffScope = normalizePortraitQueryField(query.chiefOfStaffScope, 32);
  const rawProject = normalizePortraitQueryField(query.project, PORTRAIT_PROJECT_MAX_CHARS);
  const agentId = normalizePortraitQueryField(query.agentId, PORTRAIT_ID_MAX_CHARS);
  const sessionId = normalizePortraitQueryField(query.sessionId, PORTRAIT_ID_MAX_CHARS);
  const nativeSessionId = normalizePortraitQueryField(query.nativeSessionId, PORTRAIT_ID_MAX_CHARS);
  const threadId = normalizePortraitQueryField(query.threadId, PORTRAIT_ID_MAX_CHARS);
  const subagentId = normalizePortraitQueryField(query.subagentId, PORTRAIT_ID_MAX_CHARS);
  if (
    !model.ok ||
    !rawProvider.ok ||
    !effort.ok ||
    !rawChiefOfStaffScope.ok ||
    !rawProject.ok ||
    !agentId.ok ||
    !sessionId.ok ||
    !nativeSessionId.ok ||
    !threadId.ok ||
    !subagentId.ok
  ) {
    return null;
  }

  const normalizedProvider =
    rawProvider.value === undefined
      ? undefined
      : (normalizeClaudeVilleProvider(rawProvider.value, model.value)?.slice(
          0,
          PORTRAIT_PROVIDER_MAX_CHARS,
        ) ?? undefined);
  const normalizedChiefOfStaffScope = normalizeClaudeVilleChiefOfStaffScope(
    rawChiefOfStaffScope.value,
  );
  // Boundary-only slug check: reject paths or traversal strings instead of forwarding raw input.
  const normalizedProject = sanitizeProjectSlug(rawProject.value);
  const size: 32 | 64 = query.size === 32 ? 32 : 64;

  const params = new URLSearchParams();
  if (isClaudeVilleMood(query.mood)) params.set("mood", query.mood);
  if (model.value !== undefined) params.set("model", model.value);
  if (normalizedProvider !== undefined) params.set("provider", normalizedProvider);
  if (effort.value !== undefined) params.set("effort", effort.value);
  if (normalizedChiefOfStaffScope !== undefined) {
    params.set("chiefOfStaffScope", normalizedChiefOfStaffScope);
  }
  if (normalizedProject !== undefined) params.set("project", normalizedProject);
  if (agentId.value !== undefined) params.set("agentId", agentId.value);
  if (sessionId.value !== undefined) params.set("sessionId", sessionId.value);
  if (nativeSessionId.value !== undefined) params.set("nativeSessionId", nativeSessionId.value);
  if (threadId.value !== undefined) params.set("threadId", threadId.value);
  if (subagentId.value !== undefined) params.set("subagentId", subagentId.value);
  params.set("size", String(size));
  return params.toString();
}

/** Rejects any non-loopback or non-HTTP URL so outbound bridge calls never leave loopback. */
export function resolveLoopbackClaudeVilleUrl(rawUrl: string | undefined): string {
  if (rawUrl === undefined || rawUrl.trim().length === 0) {
    return DEFAULT_CLAUDEVILLE_BASE_URL;
  }
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== "http:" || !isLoopbackHostname(parsed.hostname)) {
      return DEFAULT_CLAUDEVILLE_BASE_URL;
    }
    return parsed.origin;
  } catch {
    return DEFAULT_CLAUDEVILLE_BASE_URL;
  }
}

export function isBridgeEligibleEntry(entry: SubagentTelemetryEntry): boolean {
  return entry.origin !== "provider_native";
}

export function mapPhaseToClaudeVilleTurnState(
  phase: SubagentTelemetryEntry["phase"],
): ClaudeVilleTurnState {
  switch (phase) {
    case "starting":
    case "thinking":
      return "working";
    case "tool_running":
      return "tool_pending";
    case "awaiting_approval":
    case "completed":
      return "awaiting_input";
    case "failed":
    case "interrupted":
      return "unknown";
  }
}

const ZAI_GLM_HINT_PATTERN = /(?:^|[^a-z0-9])(?:glm|zai)(?:$|[^a-z0-9])/i;

function isZaiGlmHint(value: string | null | undefined): boolean {
  if (value == null) return false;
  const trimmed = value.trim();
  if (trimmed.length === 0) return false;
  return ZAI_GLM_HINT_PATTERN.test(trimmed) || trimmed.toLowerCase().startsWith("glm");
}

const DEEPSEEK_HINT_PATTERN = /(?:^|[^a-z0-9])deepseek(?:$|[^a-z0-9])/i;

function isDeepSeekHint(value: string | null | undefined): boolean {
  return value != null && DEEPSEEK_HINT_PATTERN.test(value.trim());
}

export function normalizeClaudeVilleProvider(
  driver: string | null | undefined,
  model?: string | null,
  instanceId?: string | null,
): string | null {
  if (driver == null) return null;
  const normalized = driver.trim().toLowerCase();
  if (normalized.length === 0) return null;
  if (
    normalized === "claudeagent" ||
    normalized === "claude-agent" ||
    normalized === "claude_agent" ||
    normalized === "claude"
  ) {
    return "claude";
  }
  if (normalized === "codex") return "codex";
  if (normalized === "antigravity") return "antigravity";
  if (normalized === "zai" || normalized === "glm") return "zai";
  if (normalized === "deepseek" || normalized === "dsh") return "deepseek";
  if (
    normalized === "acp" ||
    normalized === "acpregistry" ||
    normalized === "acp-registry" ||
    normalized === "acp_registry"
  ) {
    if (isZaiGlmHint(model) || isZaiGlmHint(instanceId)) return "zai";
    if (isDeepSeekHint(model) || isDeepSeekHint(instanceId)) return "deepseek";
  }
  return normalized;
}

export function toClaudeVilleAgentPayload(
  entry: SubagentTelemetryEntry,
): ClaudeVilleAgentWirePayload {
  const pendingActions = entry.pendingActions
    .slice(0, CLAUDEVILLE_BRIDGE_PENDING_ACTIONS_MAX_ENTRIES)
    .map((action) => ({
      ...action,
      targetThreadId: boundString(
        action.targetThreadId,
        CLAUDEVILLE_BRIDGE_ID_MAX_CHARS,
      ) as SubagentPendingAction["targetThreadId"],
      summary: boundString(action.summary, CLAUDEVILLE_BRIDGE_ACTIVITY_LABEL_MAX_CHARS),
      ...(action.requestId === undefined
        ? {}
        : { requestId: boundString(action.requestId, CLAUDEVILLE_BRIDGE_ID_MAX_CHARS) }),
      ...(action.turnItemId === undefined
        ? {}
        : { turnItemId: boundString(action.turnItemId, CLAUDEVILLE_BRIDGE_ID_MAX_CHARS) }),
    }));
  const waitAudience = pendingActions.some((action) => action.audience === "operator")
    ? "operator"
    : pendingActions.some((action) => action.audience === "parent")
      ? "parent"
      : null;
  const workingSet = entry.workingSet
    .slice(-CLAUDEVILLE_BRIDGE_WORKING_SET_MAX_ENTRIES)
    .map((item) => ({
      ...item,
      path: boundString(item.path, CLAUDEVILLE_BRIDGE_PATH_MAX_CHARS),
    }));
  const planProgress =
    entry.planProgress === null
      ? null
      : {
          ...entry.planProgress,
          currentStep: boundNullableString(
            entry.planProgress.currentStep,
            CLAUDEVILLE_BRIDGE_ACTIVITY_LABEL_MAX_CHARS,
          ),
          ...(entry.planProgress.steps === undefined
            ? {}
            : {
                steps: entry.planProgress.steps
                  .slice(0, SUBAGENT_PLAN_STEPS_MAX_ENTRIES)
                  .map((step) => ({
                    text: boundString(step.text, SUBAGENT_PLAN_STEP_TEXT_MAX_CHARS),
                    status: step.status,
                  })),
              }),
        };
  return {
    key: boundString(entry.key, CLAUDEVILLE_BRIDGE_ID_MAX_CHARS),
    subagentId: boundString(entry.subagentId, CLAUDEVILLE_BRIDGE_ID_MAX_CHARS),
    owningThreadId: boundString(entry.owningThreadId, CLAUDEVILLE_BRIDGE_ID_MAX_CHARS),
    parentThreadId: boundNullableString(entry.parentThreadId, CLAUDEVILLE_BRIDGE_ID_MAX_CHARS),
    childThreadId: boundNullableString(entry.childThreadId, CLAUDEVILLE_BRIDGE_ID_MAX_CHARS),
    origin: entry.origin,
    chiefOfStaffScope: entry.chiefOfStaffScope ?? null,
    waveId: boundNullableString(entry.waveId, CLAUDEVILLE_BRIDGE_ID_MAX_CHARS),
    teamName: sanitizeExternalText(entry.rosterName ?? "", 64).trim() || null,
    ...(entry.lastTurnActivityAtMs === undefined
      ? {}
      : { lastTurnActivityAtMs: entry.lastTurnActivityAtMs }),
    mood: moodForEntry(entry),
    supersedes: boundNullableString(entry.supersedes, CLAUDEVILLE_BRIDGE_ID_MAX_CHARS),
    role: boundNullableString(entry.role, CLAUDEVILLE_BRIDGE_ROLE_MAX_CHARS),
    title: boundNullableString(entry.title, CLAUDEVILLE_BRIDGE_TITLE_MAX_CHARS),
    provider: boundNullableString(
      normalizeClaudeVilleProvider(entry.providerDriver, entry.model, entry.providerInstanceId),
      CLAUDEVILLE_BRIDGE_ID_MAX_CHARS,
    ),
    providerDriver: boundNullableString(entry.providerDriver, CLAUDEVILLE_BRIDGE_ID_MAX_CHARS),
    providerInstanceId: boundNullableString(
      entry.providerInstanceId,
      CLAUDEVILLE_BRIDGE_ID_MAX_CHARS,
    ),
    model: boundNullableString(entry.model, CLAUDEVILLE_BRIDGE_ID_MAX_CHARS),
    nativeSessionId: boundNullableString(entry.nativeSessionId, CLAUDEVILLE_BRIDGE_ID_MAX_CHARS),
    cwd: boundNullableString(entry.cwd, CLAUDEVILLE_BRIDGE_CWD_MAX_CHARS),
    projectName: boundNullableString(entry.projectName, CLAUDEVILLE_BRIDGE_TITLE_MAX_CHARS),
    turnState: mapPhaseToClaudeVilleTurnState(entry.phase),
    phase: entry.phase,
    activeToolName: boundNullableString(
      entry.activeToolName,
      CLAUDEVILLE_BRIDGE_ACTIVITY_LABEL_MAX_CHARS,
    ),
    currentActivityLabel: boundNullableString(
      entry.currentActivityLabel,
      CLAUDEVILLE_BRIDGE_ACTIVITY_LABEL_MAX_CHARS,
    ),
    latestSnippet: boundNullableString(entry.latestSnippet, CLAUDEVILLE_BRIDGE_SNIPPET_MAX_CHARS),
    workingSet,
    planProgress,
    tokenUsage: entry.tokenUsage,
    pendingActions,
    waitAudience,
    startedAtMs: entry.startedAtMs,
    updatedAtMs: entry.updatedAtMs,
    completedAtMs: entry.completedAtMs,
  };
}

/** Packs eligible snapshot agents into chunks strictly below maxBytes (default 240 KiB, < 256 KiB limit). */
export function chunkTelemetrySnapshot(input: {
  readonly snapshotId: string;
  readonly serverTimeMs: number;
  readonly entries: ReadonlyArray<SubagentTelemetryEntry>;
  readonly maxBytes?: number;
  readonly instanceId?: string;
  readonly bootId?: string;
  readonly startSeq?: number;
  readonly mode?: ClaudeVilleBridgeMode;
}): ReadonlyArray<ClaudeVilleSnapshotChunkEnvelope> {
  const maxBytes = Math.min(
    input.maxBytes ?? CLAUDEVILLE_SNAPSHOT_MAX_BYTES,
    CLAUDEVILLE_SNAPSHOT_HARD_LIMIT_BYTES - 1024,
  );
  const instanceId = input.instanceId ?? "local";
  const bootId = input.bootId ?? "unknown";
  const startSeq = Math.max(1, input.startSeq ?? 1);
  const mode: ClaudeVilleBridgeMode = input.mode ?? "dev";
  const agents = input.entries.filter(isBridgeEligibleEntry).map(toClaudeVilleAgentPayload);
  if (agents.length === 0) {
    return [
      {
        protocol: CLAUDEVILLE_PROTOCOL_VERSION,
        type: "snapshot",
        instanceId,
        bootId,
        seq: startSeq,
        mode,
        snapshotId: input.snapshotId,
        chunkIndex: 0,
        totalChunks: 1,
        serverTimeMs: input.serverTimeMs,
        agents: [],
      },
    ];
  }

  const envelopeOverhead =
    byteLength(
      JSON.stringify({
        protocol: CLAUDEVILLE_PROTOCOL_VERSION,
        type: "snapshot",
        instanceId,
        bootId,
        seq: startSeq + 999_999,
        mode,
        snapshotId: input.snapshotId,
        chunkIndex: 9999,
        totalChunks: 9999,
        serverTimeMs: input.serverTimeMs,
        agents: [],
      }),
    ) + 32;

  const chunks: Array<Array<ClaudeVilleAgentWirePayload>> = [];
  let current: Array<ClaudeVilleAgentWirePayload> = [];
  let currentBytes = envelopeOverhead;

  for (const agent of agents) {
    const serialized = JSON.stringify(agent);
    const entryBytes = byteLength(serialized) + 2;
    if (current.length > 0 && currentBytes + entryBytes > maxBytes) {
      chunks.push(current);
      current = [agent];
      currentBytes = envelopeOverhead + entryBytes;
    } else {
      current.push(agent);
      currentBytes += entryBytes;
    }
  }
  if (current.length > 0) chunks.push(current);

  const totalChunks = chunks.length;
  return chunks.map((chunkAgents, chunkIndex) => ({
    protocol: CLAUDEVILLE_PROTOCOL_VERSION,
    type: "snapshot" as const,
    instanceId,
    bootId,
    seq: startSeq + chunkIndex,
    mode,
    snapshotId: input.snapshotId,
    chunkIndex,
    totalChunks,
    serverTimeMs: input.serverTimeMs,
    agents: chunkAgents,
  }));
}

/** Packs delta upserts and removes into batches strictly below maxBytes (default 240 KiB, < 256 KiB limit). */
export function chunkTelemetryDelta(input: {
  readonly instanceId: string;
  readonly bootId: string;
  readonly mode: ClaudeVilleBridgeMode;
  readonly startSeq: number;
  readonly serverTimeMs: number;
  readonly upserts: ReadonlyArray<SubagentTelemetryEntry>;
  readonly removes: ReadonlyArray<string>;
  readonly maxBytes?: number;
}): ReadonlyArray<ClaudeVilleDeltaEnvelope> {
  const maxBytes = Math.min(
    input.maxBytes ?? CLAUDEVILLE_SNAPSHOT_MAX_BYTES,
    CLAUDEVILLE_SNAPSHOT_HARD_LIMIT_BYTES - 1024,
  );
  const agents = input.upserts.filter(isBridgeEligibleEntry).map(toClaudeVilleAgentPayload);
  const removes = input.removes.map((key) => boundString(key, CLAUDEVILLE_BRIDGE_ID_MAX_CHARS));
  if (agents.length === 0 && removes.length === 0) {
    return [];
  }

  const envelopeOverhead =
    byteLength(
      JSON.stringify({
        protocol: CLAUDEVILLE_PROTOCOL_VERSION,
        type: "delta",
        instanceId: input.instanceId,
        bootId: input.bootId,
        seq: input.startSeq + 999_999,
        mode: input.mode,
        serverTimeMs: input.serverTimeMs,
        upserts: [],
        removes: [],
      }),
    ) + 32;

  const batches: Array<{
    readonly upserts: Array<ClaudeVilleAgentWirePayload>;
    readonly removes: Array<string>;
  }> = [];
  let currentUpserts: Array<ClaudeVilleAgentWirePayload> = [];
  let currentRemoves: Array<string> = [];
  let currentBytes = envelopeOverhead;

  const flush = () => {
    if (currentUpserts.length > 0 || currentRemoves.length > 0) {
      batches.push({ upserts: currentUpserts, removes: currentRemoves });
      currentUpserts = [];
      currentRemoves = [];
      currentBytes = envelopeOverhead;
    }
  };

  for (const agent of agents) {
    const entryBytes = byteLength(JSON.stringify(agent)) + 2;
    if (
      (currentUpserts.length > 0 || currentRemoves.length > 0) &&
      currentBytes + entryBytes > maxBytes
    ) {
      flush();
    }
    currentUpserts.push(agent);
    currentBytes += entryBytes;
  }

  for (const key of removes) {
    const keyBytes = byteLength(JSON.stringify(key)) + 2;
    if (
      (currentUpserts.length > 0 || currentRemoves.length > 0) &&
      currentBytes + keyBytes > maxBytes
    ) {
      flush();
    }
    currentRemoves.push(key);
    currentBytes += keyBytes;
  }

  flush();

  return batches.map((batch, index) => ({
    protocol: CLAUDEVILLE_PROTOCOL_VERSION,
    type: "delta" as const,
    instanceId: input.instanceId,
    bootId: input.bootId,
    seq: input.startSeq + index,
    mode: input.mode,
    serverTimeMs: input.serverTimeMs,
    upserts: batch.upserts,
    removes: batch.removes,
  }));
}

export function operatorHookKey(entryKey: string, action: SubagentPendingAction): string {
  return `${entryKey}:${action.kind}:${action.requestId ?? action.turnItemId ?? action.awaitingSinceMs}`;
}

/** Opt-in by default: background telemetry push only runs when HOBOTNICA_CLAUDEVILLE_BRIDGE=1. */
export function resolveDefaultPushEnabled(env: {
  readonly bridgeFlag: string | undefined;
}): boolean {
  return env.bridgeFlag?.trim() === "1";
}
