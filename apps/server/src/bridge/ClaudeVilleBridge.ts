// @effect-diagnostics-next-line nodeBuiltinImport:off -- uses lstatSync/openSync(O_NOFOLLOW)/fstatSync to validate private 0600 token files without following symlinks.
import * as NodeFS from "node:fs";

import {
  SUBAGENT_PLAN_STEPS_MAX_ENTRIES,
  SUBAGENT_PLAN_STEP_TEXT_MAX_CHARS,
  type ClaudeVilleFocusInput,
  type ClaudeVilleFocusResult,
  type OrchestrationV2SubagentTelemetryFrame,
  type SubagentPendingAction,
  type SubagentTelemetryEntry,
} from "@hobotnica/contracts";
import { assertNotStockT3Home } from "@hobotnica/shared/devHome";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { FetchHttpClient, HttpClient, HttpClientError, HttpClientRequest } from "effect/http";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SubagentActivityHub from "../orchestration-v2/SubagentActivityHub.ts";
import { base64UrlEncode, timingSafeEqualStrings } from "../security/utils.ts";
import { forkParked } from "../serverActivation.ts";

export const DEFAULT_CLAUDEVILLE_BASE_URL = "http://127.0.0.1:4000";
export const CLAUDEVILLE_PROTOCOL_VERSION = "hobotnica-telemetry.v1";
export const CLAUDEVILLE_TOKEN_FILENAME = "claudeville-bridge-token";
export const CLAUDEVILLE_SNAPSHOT_MAX_BYTES = 240 * 1024;
export const CLAUDEVILLE_SNAPSHOT_HARD_LIMIT_BYTES = 256 * 1024;

export const CLAUDEVILLE_BRIDGE_TITLE_MAX_CHARS = 256;
export const CLAUDEVILLE_BRIDGE_ACTIVITY_LABEL_MAX_CHARS = 120;
export const CLAUDEVILLE_BRIDGE_SNIPPET_MAX_CHARS = 140;
export const CLAUDEVILLE_BRIDGE_WORKING_SET_MAX_ENTRIES = 16;
const CLAUDEVILLE_BRIDGE_PATH_MAX_CHARS = 240;
const CLAUDEVILLE_BRIDGE_ROLE_MAX_CHARS = 120;
const CLAUDEVILLE_BRIDGE_ID_MAX_CHARS = 256;
const CLAUDEVILLE_BRIDGE_CWD_MAX_CHARS = 512;
const CLAUDEVILLE_BRIDGE_PENDING_ACTIONS_MAX_ENTRIES = 16;

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const LEVEL_05_HOOK_PROVIDERS = new Set(["claude", "codex", "antigravity"]);
const MAX_TOKEN_FILE_BYTES = 4096;
const FOCUS_TIMEOUT_MS = 2_000;
const PUSH_TIMEOUT_MS = 2_000;
const PORTRAIT_TIMEOUT_MS = 1_500;
const PORTRAIT_STATUS_FRESH_TTL_MS = 10_000;
const PORTRAIT_STATUS_MAX_BODY_BYTES = 4_096;
const PORTRAIT_UNREACHABLE_MIN_BACKOFF_MS = 5_000;
const PORTRAIT_UNREACHABLE_MAX_BACKOFF_MS = 30_000;
const PORTRAIT_CACHE_MAX_ENTRIES = 256;
const PORTRAIT_CACHE_MAX_BYTES = 8 * 1024 * 1024;
const PORTRAIT_CACHE_MATCHED_TTL_MS = 60_000;
const PORTRAIT_CACHE_FALLBACK_TTL_MS = 5_000;
const PORTRAIT_MAX_BODY_BYTES = 65_536;
const PORTRAIT_MODEL_MAX_CHARS = 128;
const PORTRAIT_PROVIDER_MAX_CHARS = 64;
const PORTRAIT_EFFORT_MAX_CHARS = 32;
const PORTRAIT_ID_MAX_CHARS = 256;
const PORTRAIT_HEADER_MAX_CHARS = 256;
const PNG_MAGIC_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MIN_BACKOFF_MS = 2_000;
const MAX_BACKOFF_MS = 30_000;
const HEARTBEAT_INTERVAL_MS = 5_000;
const TOKEN_BYTES = 32;

export type ClaudeVilleBridgeMode = "dev" | "prod";
export type ClaudeVilleTurnState = "working" | "tool_pending" | "awaiting_input" | "unknown";

export interface ClaudeVilleAgentWirePayload {
  readonly key: string;
  readonly subagentId: string;
  readonly owningThreadId: string;
  readonly parentThreadId: string | null;
  readonly childThreadId: string | null;
  readonly origin: SubagentTelemetryEntry["origin"];
  readonly waveId: string | null;
  readonly teamName: null;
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
  readonly model?: string;
  readonly provider?: string;
  readonly effort?: string;
  readonly agentId?: string;
  readonly sessionId?: string;
  readonly nativeSessionId?: string;
  readonly threadId?: string;
  readonly subagentId?: string;
  readonly size?: 32 | 64;
}

export interface ClaudeVillePortraitStatus {
  readonly available: boolean;
  readonly assetVersion: string | null;
  readonly bridgeConfigured: boolean;
}

export type ClaudeVillePortraitResult =
  | {
      readonly status: "ok";
      readonly bytes: Uint8Array;
      readonly etag: string | null;
      readonly assetVersion: string | null;
      readonly spriteId: string | null;
    }
  | { readonly status: "not_found" }
  | { readonly status: "unreachable" };

export interface ClaudeVilleBridgeOptions {
  readonly baseUrl?: string;
  readonly tokenPath?: string;
  readonly pushEnabled?: boolean;
  readonly heartbeatIntervalMs?: number;
  readonly maxChunkBytes?: number;
  readonly instanceId?: string;
  readonly bootId?: string;
  readonly mode?: ClaudeVilleBridgeMode;
  readonly focusTimeoutMs?: number;
  readonly pushTimeoutMs?: number;
  readonly portraitTimeoutMs?: number;
}

export interface ClaudeVilleBridgeShape {
  readonly baseUrl: string;
  readonly tokenPath: string;
  readonly instanceId: string;
  readonly bootId: string;
  readonly mode: ClaudeVilleBridgeMode;
  readonly verifyBridgeToken: (candidate: string) => Effect.Effect<boolean>;
  readonly focus: (input: ClaudeVilleFocusInput) => Effect.Effect<ClaudeVilleFocusResult>;
  readonly getPortraitStatus: (options?: {
    readonly force?: boolean;
  }) => Effect.Effect<ClaudeVillePortraitStatus>;
  readonly fetchPortrait: (
    query: ClaudeVillePortraitQuery,
  ) => Effect.Effect<ClaudeVillePortraitResult>;
}

export class ClaudeVilleBridge extends Context.Service<ClaudeVilleBridge, ClaudeVilleBridgeShape>()(
  "hobotnica/bridge/ClaudeVilleBridge",
) {}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();
const decodeUnknownJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

function byteLength(value: string): number {
  return textEncoder.encode(value).byteLength;
}

function boundString(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  return `${value.slice(0, Math.max(1, maxChars - 1))}…`;
}

function boundNullableString(value: string | null | undefined, maxChars: number): string | null {
  if (value == null) return null;
  return boundString(value, maxChars);
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function sanitizePortraitHeaderValue(raw: string | undefined): string | null {
  if (raw === undefined || hasControlChars(raw)) return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > PORTRAIT_HEADER_MAX_CHARS) return null;
  return trimmed;
}

function isValidPngBytes(bytes: Uint8Array): boolean {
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

function normalizePortraitQuery(query: ClaudeVillePortraitQuery): string | null {
  const model = normalizePortraitQueryField(query.model, PORTRAIT_MODEL_MAX_CHARS);
  const rawProvider = normalizePortraitQueryField(query.provider, PORTRAIT_PROVIDER_MAX_CHARS);
  const effort = normalizePortraitQueryField(query.effort, PORTRAIT_EFFORT_MAX_CHARS);
  const agentId = normalizePortraitQueryField(query.agentId, PORTRAIT_ID_MAX_CHARS);
  const sessionId = normalizePortraitQueryField(query.sessionId, PORTRAIT_ID_MAX_CHARS);
  const nativeSessionId = normalizePortraitQueryField(query.nativeSessionId, PORTRAIT_ID_MAX_CHARS);
  const threadId = normalizePortraitQueryField(query.threadId, PORTRAIT_ID_MAX_CHARS);
  const subagentId = normalizePortraitQueryField(query.subagentId, PORTRAIT_ID_MAX_CHARS);
  if (
    !model.ok ||
    !rawProvider.ok ||
    !effort.ok ||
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
  const size: 32 | 64 = query.size === 32 ? 32 : 64;

  const params = new URLSearchParams();
  if (model.value !== undefined) params.set("model", model.value);
  if (normalizedProvider !== undefined) params.set("provider", normalizedProvider);
  if (effort.value !== undefined) params.set("effort", effort.value);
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
    const hostname = parsed.hostname.toLowerCase();
    if (parsed.protocol !== "http:" || !LOOPBACK_HOSTS.has(hostname)) {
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
  if (
    (normalized === "acp" ||
      normalized === "acpregistry" ||
      normalized === "acp-registry" ||
      normalized === "acp_registry") &&
    (isZaiGlmHint(model) || isZaiGlmHint(instanceId))
  ) {
    return "zai";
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
    waveId: boundNullableString(entry.waveId, CLAUDEVILLE_BRIDGE_ID_MAX_CHARS),
    teamName: null,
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

function operatorHookKey(entryKey: string, action: SubagentPendingAction): string {
  return `${entryKey}:${action.kind}:${action.requestId ?? action.turnItemId ?? action.awaitingSinceMs}`;
}

const BridgeEnvConfig = Config.all({
  tokenPath: Config.String("HOBOTNICA_CLAUDEVILLE_TOKEN_PATH").pipe(
    Config.option,
    Config.map(Option.getOrUndefined),
  ),
  baseUrl: Config.String("HOBOTNICA_CLAUDEVILLE_URL").pipe(
    Config.option,
    Config.map(Option.getOrUndefined),
  ),
  bridgeFlag: Config.String("HOBOTNICA_CLAUDEVILLE_BRIDGE").pipe(
    Config.option,
    Config.map(Option.getOrUndefined),
  ),
});

/** Opt-in by default: background telemetry push only runs when HOBOTNICA_CLAUDEVILLE_BRIDGE=1. */
export function resolveDefaultPushEnabled(env: {
  readonly bridgeFlag: string | undefined;
}): boolean {
  return env.bridgeFlag?.trim() === "1";
}

type PrivateTokenFileInspection =
  | { readonly status: "valid"; readonly token: string }
  | { readonly status: "missing" }
  | { readonly status: "unsafe"; readonly reason: string };

function inspectPrivateTokenFile(
  tokenPath: string,
  options: {
    readonly platform: NodeJS.Platform;
    readonly uid: number | undefined;
  },
): PrivateTokenFileInspection {
  let lstat: NodeFS.Stats;
  try {
    lstat = NodeFS.lstatSync(tokenPath);
  } catch (error: unknown) {
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      (error as { readonly code?: unknown }).code === "ENOENT"
    ) {
      return { status: "missing" };
    }
    return {
      status: "unsafe",
      reason: error instanceof Error ? error.message : String(error),
    };
  }

  if (lstat.isSymbolicLink()) {
    return { status: "unsafe", reason: "token path must not be a symlink" };
  }
  if (!lstat.isFile()) {
    return { status: "unsafe", reason: "token path must be a regular file" };
  }
  if (options.platform !== "win32") {
    if ((lstat.mode & 0o077) !== 0) {
      return { status: "unsafe", reason: "token file permissions must be 0600" };
    }
    if (options.uid !== undefined && lstat.uid !== options.uid) {
      return { status: "unsafe", reason: "token file must be owned by the current user" };
    }
  }
  if (lstat.size <= 0 || lstat.size > MAX_TOKEN_FILE_BYTES) {
    return {
      status: "unsafe",
      reason: `token file size must be between 1 and ${MAX_TOKEN_FILE_BYTES} bytes`,
    };
  }

  const openFlags = NodeFS.constants.O_RDONLY | (NodeFS.constants.O_NOFOLLOW ?? 0);
  let fd: number | undefined;
  try {
    fd = NodeFS.openSync(tokenPath, openFlags);
    const fdStat = NodeFS.fstatSync(fd);
    if (!fdStat.isFile()) {
      return { status: "unsafe", reason: "token path must be a regular file" };
    }
    if (options.platform !== "win32") {
      if ((fdStat.mode & 0o077) !== 0) {
        return { status: "unsafe", reason: "token file permissions must be 0600" };
      }
      if (options.uid !== undefined && fdStat.uid !== options.uid) {
        return { status: "unsafe", reason: "token file must be owned by the current user" };
      }
    }
    if (fdStat.size <= 0 || fdStat.size > MAX_TOKEN_FILE_BYTES) {
      return {
        status: "unsafe",
        reason: `token file size must be between 1 and ${MAX_TOKEN_FILE_BYTES} bytes`,
      };
    }
    const token = NodeFS.readFileSync(fd, "utf8").trim();
    if (token.length === 0) {
      return { status: "unsafe", reason: "token file must not be empty" };
    }
    return { status: "valid", token };
  } catch (error: unknown) {
    return {
      status: "unsafe",
      reason: error instanceof Error ? error.message : String(error),
    };
  } finally {
    if (fd !== undefined) {
      try {
        NodeFS.closeSync(fd);
      } catch {
        // Ignore close failure on already-failed descriptor.
      }
    }
  }
}

export function readValidatedPrivateTokenFile(
  tokenPath: string,
  options?: {
    readonly platform?: NodeJS.Platform;
    readonly uid?: number | undefined;
  },
): string | null {
  const inspection = inspectPrivateTokenFile(tokenPath, {
    platform: options?.platform ?? HostProcess.Platform.defaultValue(),
    uid: options && "uid" in options ? options.uid : HostProcess.UserId.defaultValue(),
  });
  return inspection.status === "valid" ? inspection.token : null;
}

const loadOrCreateBridgeToken = Effect.fn("ClaudeVilleBridge.loadOrCreateBridgeToken")(function* (
  tokenPath: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const platform = yield* HostProcess.Platform;
  const uid = yield* HostProcess.UserId;

  yield* assertNotStockT3Home(tokenPath).pipe(Effect.orDie);
  const dir = path.dirname(tokenPath);
  yield* fs.makeDirectory(dir, { recursive: true }).pipe(Effect.orDie);
  yield* fs.chmod(dir, 0o700).pipe(Effect.ignore);

  const inspection = yield* Effect.sync(() =>
    inspectPrivateTokenFile(tokenPath, { platform, uid }),
  );
  if (inspection.status === "valid") {
    return inspection.token;
  }
  if (inspection.status === "unsafe") {
    return yield* Effect.die(
      new Error(`Refusing unsafe ClaudeVille bridge token at ${tokenPath}: ${inspection.reason}`),
    );
  }

  const generated = base64UrlEncode(yield* random.randomBytes(TOKEN_BYTES).pipe(Effect.orDie));
  const suffix = yield* random.uuidV4().pipe(Effect.orDie);
  const tempPath = `${tokenPath}.${suffix}.tmp`;
  yield* Effect.gen(function* () {
    yield* fs.writeFileString(tempPath, `${generated}\n`, { mode: 0o600 });
    yield* fs.chmod(tempPath, 0o600);
    yield* fs.rename(tempPath, tokenPath);
    yield* fs.chmod(tokenPath, 0o600);
  }).pipe(Effect.ensuring(fs.remove(tempPath).pipe(Effect.ignore)), Effect.orDie);
  return generated;
});

interface IngestAck {
  readonly ok: boolean;
  readonly claudevilleBootId?: string;
  readonly wsClients?: number;
}

interface NotifiedOperatorActionMeta {
  readonly entryKey: string;
  readonly provider: string;
  readonly sessionId: string;
  readonly cwd: string | null;
}

export const make = Effect.fn("ClaudeVilleBridge.make")(function* (
  options: ClaudeVilleBridgeOptions = {},
) {
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const httpClient = yield* HttpClient.HttpClient;
  const hub = yield* Effect.serviceOption(SubagentActivityHub.SubagentActivityHub);
  const envIdentity = yield* Effect.serviceOption(ServerEnvironment.ServerEnvironmentIdentity);
  const env = yield* BridgeEnvConfig.pipe(
    Effect.orElseSucceed(() => ({
      tokenPath: undefined,
      baseUrl: undefined,
      bridgeFlag: undefined,
    })),
  );

  const configuredTokenPath =
    options.tokenPath ??
    env.tokenPath?.trim() ??
    path.join(config.secretsDir, CLAUDEVILLE_TOKEN_FILENAME);
  const tokenPath =
    configuredTokenPath.length > 0
      ? configuredTokenPath
      : path.join(config.secretsDir, CLAUDEVILLE_TOKEN_FILENAME);
  const bridgeToken = yield* loadOrCreateBridgeToken(tokenPath);

  const bootId = options.bootId ?? (yield* random.uuidV4().pipe(Effect.orDie));
  const instanceId: string =
    options.instanceId ??
    (Option.isSome(envIdentity)
      ? yield* envIdentity.value.getEnvironmentId
      : yield* fs.readFileString(config.environmentIdPath).pipe(
          Effect.map((raw) => raw.trim()),
          Effect.map((trimmed) => (trimmed.length > 0 ? trimmed : bootId)),
          Effect.orElseSucceed(() => bootId),
        ));
  const mode: ClaudeVilleBridgeMode =
    options.mode ??
    (config.devUrl !== undefined || ServerConfig.telemetryChannel === "dev" ? "dev" : "prod");

  const baseUrl = resolveLoopbackClaudeVilleUrl(options.baseUrl ?? env.baseUrl);
  const pushEnabled = options.pushEnabled ?? resolveDefaultPushEnabled(env);
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? HEARTBEAT_INTERVAL_MS;
  const maxChunkBytes = options.maxChunkBytes ?? CLAUDEVILLE_SNAPSHOT_MAX_BYTES;
  const focusTimeoutMs = options.focusTimeoutMs ?? FOCUS_TIMEOUT_MS;
  const pushTimeoutMs = options.pushTimeoutMs ?? PUSH_TIMEOUT_MS;
  const portraitTimeoutMs = options.portraitTimeoutMs ?? PORTRAIT_TIMEOUT_MS;

  interface CachedPortraitEntry {
    readonly bytes: Uint8Array;
    readonly etag: string | null;
    readonly assetVersion: string | null;
    readonly spriteId: string | null;
    readonly identity: "matched" | "fallback";
    readonly expiresAtMs: number;
  }

  let portraitProbed = false;
  let portraitAvailable = false;
  let portraitAssetVersion: string | null = null;
  let portraitCheckedAtMs = 0;
  let portraitUnreachableUntilMs = 0;
  let portraitUnreachableBackoffMs = PORTRAIT_UNREACHABLE_MIN_BACKOFF_MS;
  const portraitCache = new Map<string, CachedPortraitEntry>();
  const inFlightPortraits = new Map<string, Deferred.Deferred<ClaudeVillePortraitResult | null>>();
  let portraitCacheBytes = 0;

  const clearPortraitCache = (): void => {
    portraitCache.clear();
    portraitCacheBytes = 0;
  };

  const evictFallbackPortraits = (): void => {
    for (const [key, entry] of portraitCache.entries()) {
      if (entry.identity === "fallback") {
        portraitCache.delete(key);
        portraitCacheBytes -= entry.bytes.byteLength;
      }
    }
  };

  const portraitCacheKey = (version: string | null, queryString: string): string =>
    `${version ?? ""}\0${queryString}`;

  const getCachedPortrait = (key: string, nowMs: number): CachedPortraitEntry | undefined => {
    const existing = portraitCache.get(key);
    if (existing === undefined) return undefined;
    if (nowMs >= existing.expiresAtMs) {
      portraitCache.delete(key);
      portraitCacheBytes -= existing.bytes.byteLength;
      return undefined;
    }
    portraitCache.delete(key);
    portraitCache.set(key, existing);
    return existing;
  };

  const setCachedPortrait = (key: string, entry: CachedPortraitEntry): void => {
    const entryBytes = entry.bytes.byteLength;
    if (entryBytes > PORTRAIT_CACHE_MAX_BYTES) return;
    const existing = portraitCache.get(key);
    if (existing !== undefined) {
      portraitCacheBytes -= existing.bytes.byteLength;
      portraitCache.delete(key);
    }
    while (
      portraitCache.size >= PORTRAIT_CACHE_MAX_ENTRIES ||
      portraitCacheBytes + entryBytes > PORTRAIT_CACHE_MAX_BYTES
    ) {
      const oldest = portraitCache.entries().next().value;
      if (oldest === undefined) break;
      portraitCache.delete(oldest[0]);
      portraitCacheBytes -= oldest[1].bytes.byteLength;
    }
    portraitCache.set(key, entry);
    portraitCacheBytes += entryBytes;
  };

  const recordPortraitAvailable = (nowMs: number, nextAssetVersion: string | null): void => {
    if (nextAssetVersion !== portraitAssetVersion) {
      clearPortraitCache();
      portraitAssetVersion = nextAssetVersion;
    }
    portraitProbed = true;
    portraitAvailable = true;
    portraitCheckedAtMs = nowMs;
    portraitUnreachableUntilMs = 0;
    portraitUnreachableBackoffMs = PORTRAIT_UNREACHABLE_MIN_BACKOFF_MS;
  };

  const recordPortraitUnreachable = (nowMs: number): void => {
    portraitProbed = true;
    portraitAvailable = false;
    portraitAssetVersion = null;
    portraitCheckedAtMs = nowMs;
    // Escalate at most once per active backoff window so concurrent misses do not compound.
    if (nowMs < portraitUnreachableUntilMs) {
      return;
    }
    portraitUnreachableUntilMs = nowMs + portraitUnreachableBackoffMs;
    portraitUnreachableBackoffMs = Math.min(
      portraitUnreachableBackoffMs * 2,
      PORTRAIT_UNREACHABLE_MAX_BACKOFF_MS,
    );
  };

  const verifyBridgeToken: ClaudeVilleBridgeShape["verifyBridgeToken"] = Effect.fn(
    "ClaudeVilleBridge.verifyBridgeToken",
  )(function* (candidate: string) {
    const platform = yield* HostProcess.Platform;
    const uid = yield* HostProcess.UserId;
    const trimmed = candidate.trim();
    if (trimmed.length === 0) return false;
    const diskToken = yield* Effect.sync(() =>
      readValidatedPrivateTokenFile(tokenPath, { platform, uid }),
    );
    if (diskToken === null) return false;
    return timingSafeEqualStrings(trimmed, diskToken);
  });

  const postJson = Effect.fnUntraced(function* (
    pathname: string,
    payload: unknown,
    timeoutMs: number,
    extraHeaders?: Readonly<Record<string, string>>,
  ): Effect.fn.Return<{
    readonly status: number;
    readonly json: Record<string, unknown> | null;
  } | null> {
    return yield* Effect.gen(function* () {
      let request = HttpClientRequest.post(`${baseUrl}${pathname}`).pipe(
        HttpClientRequest.setHeader("authorization", `Bearer ${bridgeToken}`),
      );
      if (extraHeaders !== undefined) {
        for (const [name, value] of Object.entries(extraHeaders)) {
          request = HttpClientRequest.setHeader(request, name, value);
        }
      }
      const prepared = yield* HttpClientRequest.bodyJson(request, payload);
      const response = yield* httpClient.execute(prepared);
      // Reject every redirect status explicitly in addition to FetchHttpClient redirect:"error".
      if (response.status >= 300 && response.status < 400) {
        return null;
      }
      const body = yield* response.json.pipe(
        Effect.map((parsed) =>
          typeof parsed === "object" && parsed !== null
            ? (parsed as Record<string, unknown>)
            : null,
        ),
        Effect.orElseSucceed(() => null),
      );
      return { status: response.status, json: body };
    }).pipe(
      // Block HTTP redirects so bridge tokens and payloads can never leave loopback.
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
      // Timeout covers both the HTTP roundtrip and full response body read.
      Effect.timeoutOption(Duration.millis(timeoutMs)),
      Effect.map((result) => (Option.isSome(result) ? result.value : null)),
      Effect.orElseSucceed(() => null),
    );
  });

  const getJson = Effect.fnUntraced(function* (
    pathname: string,
    timeoutMs: number,
    maxBytes = PORTRAIT_STATUS_MAX_BODY_BYTES,
  ): Effect.fn.Return<{
    readonly status: number;
    readonly json: Record<string, unknown> | null;
  } | null> {
    return yield* Effect.gen(function* () {
      // Portrait status is an unauthenticated loopback GET; never send the bridge token.
      const request = HttpClientRequest.get(`${baseUrl}${pathname}`);
      const response = yield* httpClient.execute(request);
      // Reject every redirect status explicitly in addition to FetchHttpClient redirect:"error".
      if (response.status >= 300 && response.status < 400) {
        return null;
      }
      const contentLengthHeader = response.headers["content-length"];
      if (contentLengthHeader !== undefined) {
        const declaredBytes = Number(contentLengthHeader);
        if (!Number.isFinite(declaredBytes) || declaredBytes <= 0 || declaredBytes > maxBytes) {
          return { status: response.status, json: null };
        }
      }
      const bytes = yield* readBoundedBytes(response.stream, maxBytes);
      if (bytes === null) {
        return { status: response.status, json: null };
      }
      const body = yield* decodeUnknownJson(textDecoder.decode(bytes)).pipe(
        Effect.map((parsed) =>
          typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
            ? (parsed as Record<string, unknown>)
            : null,
        ),
        Effect.orElseSucceed(() => null),
      );
      return { status: response.status, json: body };
    }).pipe(
      // Block HTTP redirects so outbound requests never leave loopback.
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
      // Timeout covers both the HTTP roundtrip and full response body read.
      Effect.timeoutOption(Duration.millis(timeoutMs)),
      Effect.map((result) => (Option.isSome(result) ? result.value : null)),
      Effect.orElseSucceed(() => null),
    );
  });

  // Shared across bounded portrait status and PNG fetches.
  const readBoundedBytes = Effect.fnUntraced(function* (
    stream: Stream.Stream<Uint8Array, HttpClientError.HttpClientError>,
    maxBytes: number,
  ): Effect.fn.Return<Uint8Array | null, HttpClientError.HttpClientError> {
    const chunks: Array<Uint8Array> = [];
    let totalBytes = 0;
    let exceeded = false;
    yield* stream.pipe(
      Stream.takeUntil((chunk) => {
        if (totalBytes + chunk.byteLength > maxBytes) {
          exceeded = true;
          return true;
        }
        chunks.push(chunk);
        totalBytes += chunk.byteLength;
        return false;
      }),
      Stream.runDrain,
    );
    if (exceeded || totalBytes === 0) return null;
    if (chunks.length === 1) return chunks[0]!;
    const merged = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return merged;
  });

  const getPortraitStatus: ClaudeVilleBridgeShape["getPortraitStatus"] = Effect.fn(
    "ClaudeVilleBridge.getPortraitStatus",
  )(function* (options?: { readonly force?: boolean }) {
    const force = options?.force === true;
    const nowMs = yield* Clock.currentTimeMillis;
    if (!force && portraitProbed) {
      if (portraitAvailable && nowMs - portraitCheckedAtMs < PORTRAIT_STATUS_FRESH_TTL_MS) {
        return {
          available: true,
          assetVersion: portraitAssetVersion,
          bridgeConfigured: pushEnabled,
        };
      }
      if (!portraitAvailable && nowMs < portraitUnreachableUntilMs) {
        return {
          available: false,
          assetVersion: null,
          bridgeConfigured: pushEnabled,
        };
      }
    }

    const result = yield* getJson(
      "/api/portrait/status",
      portraitTimeoutMs,
      PORTRAIT_STATUS_MAX_BODY_BYTES,
    );
    const probeTimeMs = yield* Clock.currentTimeMillis;
    const isAvailable =
      result !== null &&
      result.status === 200 &&
      result.json !== null &&
      (result.json.available === true ||
        (result.json.available !== false && result.json.portraitApi === true));
    if (isAvailable) {
      const version =
        typeof result.json?.assetVersion === "string"
          ? sanitizePortraitHeaderValue(result.json.assetVersion)
          : null;
      recordPortraitAvailable(probeTimeMs, version);
      return {
        available: true,
        assetVersion: portraitAssetVersion,
        bridgeConfigured: pushEnabled,
      };
    }

    recordPortraitUnreachable(probeTimeMs);
    return {
      available: false,
      assetVersion: null,
      bridgeConfigured: pushEnabled,
    };
  });

  const fetchPortrait: ClaudeVilleBridgeShape["fetchPortrait"] = Effect.fn(
    "ClaudeVilleBridge.fetchPortrait",
  )(function* (query: ClaudeVillePortraitQuery) {
    const queryString = normalizePortraitQuery(query);
    if (queryString === null) {
      return { status: "not_found" as const };
    }

    const nowMs = yield* Clock.currentTimeMillis;
    const dedupKey = portraitCacheKey(portraitAssetVersion, queryString);
    const cached = getCachedPortrait(dedupKey, nowMs);
    if (cached !== undefined) {
      return {
        status: "ok" as const,
        bytes: cached.bytes,
        etag: cached.etag,
        assetVersion: cached.assetVersion,
        spriteId: cached.spriteId,
      };
    }

    if (portraitProbed && !portraitAvailable && nowMs < portraitUnreachableUntilMs) {
      return { status: "unreachable" as const };
    }

    const existingInFlight = inFlightPortraits.get(dedupKey);
    if (existingInFlight !== undefined) {
      const shared = yield* Deferred.await(existingInFlight);
      return shared ?? { status: "unreachable" as const };
    }

    type PortraitFetchOutcome =
      | {
          readonly _tag: "ok";
          readonly bytes: Uint8Array;
          readonly etag: string | null;
          readonly assetVersion: string | null;
          readonly spriteId: string | null;
          readonly identity: "matched" | "fallback";
        }
      | { readonly _tag: "not_found" }
      | { readonly _tag: "invalid_response" }
      | { readonly _tag: "transport_error" };

    const deferred = yield* Deferred.make<ClaudeVillePortraitResult | null>();
    inFlightPortraits.set(dedupKey, deferred);
    let finalResult: ClaudeVillePortraitResult | null = null;

    return yield* Effect.gen(function* () {
      const outcome: PortraitFetchOutcome = yield* Effect.gen(function* () {
        // Portrait GET is unauthenticated on loopback; never attach the bridge token.
        const request = HttpClientRequest.get(`${baseUrl}/api/portrait?${queryString}`);
        const response = yield* httpClient.execute(request);
        if (response.status >= 300 && response.status < 400) {
          return { _tag: "invalid_response" as const };
        }
        if (response.status === 404) {
          return { _tag: "not_found" as const };
        }
        if (response.status !== 200) {
          return { _tag: "invalid_response" as const };
        }
        const rawContentType = response.headers["content-type"]?.trim().toLowerCase() ?? "";
        if (rawContentType !== "image/png" && !rawContentType.startsWith("image/png;")) {
          return { _tag: "invalid_response" as const };
        }
        const contentLengthHeader = response.headers["content-length"];
        if (contentLengthHeader !== undefined) {
          const declaredBytes = Number(contentLengthHeader);
          if (
            !Number.isFinite(declaredBytes) ||
            declaredBytes <= 0 ||
            declaredBytes > PORTRAIT_MAX_BODY_BYTES
          ) {
            return { _tag: "invalid_response" as const };
          }
        }
        const bytes = yield* readBoundedBytes(response.stream, PORTRAIT_MAX_BODY_BYTES);
        if (bytes === null || !isValidPngBytes(bytes)) {
          return { _tag: "invalid_response" as const };
        }
        const rawIdentity = sanitizePortraitHeaderValue(
          response.headers["x-claudeville-identity"],
        )?.toLowerCase();
        const identity: "matched" | "fallback" =
          rawIdentity === "fallback" ? "fallback" : "matched";
        return {
          _tag: "ok" as const,
          bytes,
          etag: sanitizePortraitHeaderValue(response.headers.etag),
          assetVersion: sanitizePortraitHeaderValue(
            response.headers["x-claudeville-asset-version"],
          ),
          spriteId: sanitizePortraitHeaderValue(response.headers["x-claudeville-sprite-id"]),
          identity,
        };
      }).pipe(
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
        Effect.timeoutOption(Duration.millis(portraitTimeoutMs)),
        Effect.map((result) =>
          Option.isSome(result) ? result.value : ({ _tag: "transport_error" as const } as const),
        ),
        Effect.orElseSucceed(() => ({ _tag: "transport_error" as const })),
      );

      const completedAtMs = yield* Clock.currentTimeMillis;
      if (outcome._tag === "not_found") {
        finalResult = { status: "not_found" as const };
        return finalResult;
      }
      if (outcome._tag === "invalid_response") {
        finalResult = { status: "unreachable" as const };
        return finalResult;
      }
      if (outcome._tag === "transport_error") {
        recordPortraitUnreachable(completedAtMs);
        finalResult = { status: "unreachable" as const };
        return finalResult;
      }

      if (outcome.assetVersion !== null) {
        recordPortraitAvailable(completedAtMs, outcome.assetVersion);
      } else {
        portraitUnreachableUntilMs = 0;
        portraitUnreachableBackoffMs = PORTRAIT_UNREACHABLE_MIN_BACKOFF_MS;
        if (portraitProbed && !portraitAvailable) {
          portraitProbed = false;
        }
      }

      const resolvedAssetVersion = outcome.assetVersion ?? portraitAssetVersion;
      const ttlMs =
        outcome.identity === "fallback"
          ? PORTRAIT_CACHE_FALLBACK_TTL_MS
          : PORTRAIT_CACHE_MATCHED_TTL_MS;
      const entry: CachedPortraitEntry = {
        bytes: outcome.bytes,
        etag: outcome.etag,
        assetVersion: resolvedAssetVersion,
        spriteId: outcome.spriteId,
        identity: outcome.identity,
        expiresAtMs: completedAtMs + ttlMs,
      };
      setCachedPortrait(portraitCacheKey(portraitAssetVersion, queryString), entry);
      finalResult = {
        status: "ok" as const,
        bytes: entry.bytes,
        etag: entry.etag,
        assetVersion: entry.assetVersion,
        spriteId: entry.spriteId,
      };
      return finalResult;
    }).pipe(
      Effect.ensuring(
        Effect.gen(function* () {
          if (inFlightPortraits.get(dedupKey) === deferred) {
            inFlightPortraits.delete(dedupKey);
          }
          yield* Deferred.succeed(deferred, finalResult);
        }),
      ),
    );
  });

  const focus: ClaudeVilleBridgeShape["focus"] = Effect.fn("ClaudeVilleBridge.focus")(function* (
    input: ClaudeVilleFocusInput,
  ) {
    const sessionId = input.nativeSessionId ?? input.threadId ?? input.subagentId;
    const normalizedProvider = normalizeClaudeVilleProvider(input.provider);
    const body = {
      ...(sessionId === undefined ? {} : { sessionId }),
      ...(input.nativeSessionId === undefined ? {} : { nativeSessionId: input.nativeSessionId }),
      ...(input.threadId === undefined ? {} : { threadId: input.threadId }),
      ...(input.subagentId === undefined ? {} : { subagentId: input.subagentId }),
      ...(normalizedProvider === null ? {} : { provider: normalizedProvider }),
    };
    const result = yield* postJson("/api/focus", body, focusTimeoutMs);
    if (result === null) {
      return {
        ok: false,
        status: "unreachable" as const,
        detail: `ClaudeVille is not reachable at ${baseUrl}.`,
      };
    }
    if (result.status >= 200 && result.status < 300) {
      if (result.json?.focused === false) {
        return {
          ok: false,
          status: "unreachable" as const,
          detail: "No ClaudeVille window is connected.",
        };
      }
      return { ok: true, status: "focused" as const };
    }
    return {
      ok: false,
      status: "rejected" as const,
      detail: `ClaudeVille rejected focus request with HTTP ${result.status}.`,
    };
  });

  if (pushEnabled && Option.isSome(hub)) {
    const activityHub = hub.value;
    const pushLoop = Effect.gen(function* () {
      let needsSnapshot = true;
      let backoffMs = MIN_BACKOFF_MS;
      let nextRetryAtMs = 0;
      let hookBackoffMs = MIN_BACKOFF_MS;
      let nextHookRetryAtMs = 0;
      let reachable = true;
      let lastBootId: string | undefined;
      let remoteWsClients: number | undefined;
      let lastHeartbeatAtMs = 0;
      let snapshotCounter = 0;
      let seq = 0;
      const pushedKeys = new Set<string>();
      const notifiedOperatorActions = new Map<string, NotifiedOperatorActionMeta>();

      const nextSeq = (): number => {
        seq += 1;
        return seq;
      };

      const postIngest = Effect.fnUntraced(function* (
        payload: unknown,
      ): Effect.fn.Return<IngestAck> {
        const nowMs = yield* Clock.currentTimeMillis;
        if (!reachable && nowMs < nextRetryAtMs) {
          return { ok: false };
        }
        const response = yield* postJson("/api/ingest/hobotnica", payload, pushTimeoutMs);
        if (response === null || response.status < 200 || response.status >= 300) {
          reachable = false;
          needsSnapshot = true;
          nextRetryAtMs = nowMs + backoffMs;
          backoffMs = Math.min(backoffMs * 2, MAX_BACKOFF_MS);
          return { ok: false };
        }
        reachable = true;
        backoffMs = MIN_BACKOFF_MS;
        nextRetryAtMs = 0;
        evictFallbackPortraits();
        const json = response.json;
        if (
          response.status === 200 &&
          json?.portraitApi === true &&
          typeof json.assetVersion === "string" &&
          !hasControlChars(json.assetVersion)
        ) {
          const trimmedVersion = json.assetVersion.trim();
          const sanitizedVersion =
            trimmedVersion.length > 0 && trimmedVersion.length <= PORTRAIT_HEADER_MAX_CHARS
              ? trimmedVersion
              : null;
          recordPortraitAvailable(nowMs, sanitizedVersion);
        }
        const claudevilleBootId =
          typeof json?.claudevilleBootId === "string" ? json.claudevilleBootId : undefined;
        const wsClients =
          typeof json?.wsClients === "number" && Number.isFinite(json.wsClients)
            ? json.wsClients
            : undefined;
        const bootChanged =
          claudevilleBootId !== undefined &&
          lastBootId !== undefined &&
          claudevilleBootId !== lastBootId;
        const wokeFromZeroClients =
          remoteWsClients === 0 && wsClients !== undefined && wsClients > 0;
        if (claudevilleBootId !== undefined) {
          lastBootId = claudevilleBootId;
        }
        if (wsClients !== undefined) {
          remoteWsClients = wsClients;
        }
        if (bootChanged || wokeFromZeroClients) {
          needsSnapshot = true;
        }
        return {
          ok: true,
          ...(claudevilleBootId === undefined ? {} : { claudevilleBootId }),
          ...(wsClients === undefined ? {} : { wsClients }),
        };
      });

      const sendOperatorHooks = Effect.fnUntraced(function* (
        entries: ReadonlyArray<SubagentTelemetryEntry>,
        options: {
          readonly fullSnapshot: boolean;
          readonly removedEntryKeys?: ReadonlyArray<string>;
        },
      ) {
        const nowMs = yield* Clock.currentTimeMillis;
        if ((!reachable && nowMs < nextRetryAtMs) || nowMs < nextHookRetryAtMs) {
          return;
        }

        const seenEntryKeys = new Set<string>();
        for (const entry of entries) {
          seenEntryKeys.add(entry.key);
        }
        const removedEntryKeySet = new Set<string>(options.removedEntryKeys ?? []);

        const eligible = entries.filter(isBridgeEligibleEntry);
        const activeKeys = new Set<string>();
        for (const entry of eligible) {
          const normalizedProvider = normalizeClaudeVilleProvider(
            entry.providerDriver,
            entry.model,
            entry.providerInstanceId,
          );
          if (normalizedProvider === null || !LEVEL_05_HOOK_PROVIDERS.has(normalizedProvider)) {
            continue;
          }
          const boundedCwd = boundNullableString(entry.cwd, CLAUDEVILLE_BRIDGE_CWD_MAX_CHARS);
          const activeTool = boundNullableString(
            entry.activeToolName,
            CLAUDEVILLE_BRIDGE_ACTIVITY_LABEL_MAX_CHARS,
          );
          for (const action of entry.pendingActions) {
            if (action.audience !== "operator") continue;
            const actionKey = operatorHookKey(entry.key, action);
            activeKeys.add(actionKey);
            if (notifiedOperatorActions.has(actionKey) || entry.nativeSessionId === null) {
              continue;
            }
            const summary = boundString(
              action.summary,
              CLAUDEVILLE_BRIDGE_ACTIVITY_LABEL_MAX_CHARS,
            );
            const response = yield* postJson(
              "/api/ingest/hook",
              {
                provider: normalizedProvider,
                sessionId: entry.nativeSessionId,
                cwd: boundedCwd,
                ts: action.awaitingSinceMs,
                kind: action.kind === "approval" ? "PermissionRequest" : "Notification",
                tool: activeTool ?? (action.kind === "approval" ? "Approval" : "Prompt"),
                input: { message: summary },
                message: summary,
                threadId: boundString(entry.owningThreadId, CLAUDEVILLE_BRIDGE_ID_MAX_CHARS),
                subagentId: boundString(entry.subagentId, CLAUDEVILLE_BRIDGE_ID_MAX_CHARS),
              },
              pushTimeoutMs,
              { "x-claudeville-ingest-token": bridgeToken },
            );
            // Mark notified only after a 2xx acknowledgement so failed hooks retry after backoff.
            if (response !== null && response.status >= 200 && response.status < 300) {
              hookBackoffMs = MIN_BACKOFF_MS;
              nextHookRetryAtMs = 0;
              notifiedOperatorActions.set(actionKey, {
                entryKey: entry.key,
                provider: normalizedProvider,
                sessionId: entry.nativeSessionId,
                cwd: boundedCwd,
              });
            } else {
              nextHookRetryAtMs = nowMs + hookBackoffMs;
              hookBackoffMs = Math.min(hookBackoffMs * 2, MAX_BACKOFF_MS);
              return;
            }
          }
        }

        for (const [actionKey, meta] of notifiedOperatorActions.entries()) {
          if (activeKeys.has(actionKey)) continue;
          const shouldResolve =
            options.fullSnapshot ||
            seenEntryKeys.has(meta.entryKey) ||
            removedEntryKeySet.has(meta.entryKey);
          if (!shouldResolve) continue;
          const response = yield* postJson(
            "/api/ingest/hook",
            {
              provider: meta.provider,
              sessionId: meta.sessionId,
              cwd: meta.cwd,
              ts: nowMs,
              kind: "PostToolUse",
            },
            pushTimeoutMs,
            { "x-claudeville-ingest-token": bridgeToken },
          );
          if (response !== null && response.status >= 200 && response.status < 300) {
            hookBackoffMs = MIN_BACKOFF_MS;
            nextHookRetryAtMs = 0;
            notifiedOperatorActions.delete(actionKey);
          } else {
            nextHookRetryAtMs = nowMs + hookBackoffMs;
            hookBackoffMs = Math.min(hookBackoffMs * 2, MAX_BACKOFF_MS);
            return;
          }
        }
      });

      const flushSnapshotIfNeeded = Effect.fnUntraced(function* (
        serverTimeMs: number,
        entriesOverride?: ReadonlyArray<SubagentTelemetryEntry>,
      ): Effect.fn.Return<IngestAck> {
        if (!needsSnapshot) return { ok: true };
        const rawEntries = entriesOverride ?? (yield* activityHub.getSnapshot());
        const eligible = rawEntries.filter(isBridgeEligibleEntry);
        snapshotCounter += 1;
        const startSeq = seq + 1;
        const chunks = chunkTelemetrySnapshot({
          snapshotId: `snap-${serverTimeMs}-${snapshotCounter}`,
          serverTimeMs,
          entries: eligible,
          maxBytes: maxChunkBytes,
          instanceId,
          bootId,
          startSeq,
          mode,
        });
        seq = startSeq + chunks.length - 1;
        let lastAck: IngestAck = { ok: true };
        const bootIdBeforeSnapshot = lastBootId;
        for (const chunk of chunks) {
          lastAck = yield* postIngest(chunk);
          if (!lastAck.ok) {
            needsSnapshot = true;
            return lastAck;
          }
        }
        const bootChangedMidSnapshot =
          bootIdBeforeSnapshot !== undefined &&
          lastBootId !== undefined &&
          lastBootId !== bootIdBeforeSnapshot &&
          chunks.length > 1;
        if (!bootChangedMidSnapshot) {
          needsSnapshot = false;
          pushedKeys.clear();
          for (const entry of eligible) {
            pushedKeys.add(entry.key);
          }
        }
        return lastAck;
      });

      const sendHeartbeat = Effect.fnUntraced(function* (nowMs: number) {
        lastHeartbeatAtMs = nowMs;
        const allEntries = yield* activityHub.getSnapshot();
        const eligible = allEntries.filter(isBridgeEligibleEntry);
        const hbAck = yield* postIngest({
          protocol: CLAUDEVILLE_PROTOCOL_VERSION,
          type: "heartbeat",
          instanceId,
          bootId,
          seq: nextSeq(),
          mode,
          serverTimeMs: nowMs,
          activeCount: eligible.length,
        } satisfies ClaudeVilleHeartbeatEnvelope);
        if (hbAck.ok && needsSnapshot) {
          yield* flushSnapshotIfNeeded(nowMs, eligible);
        }
      });

      const handleFrame = Effect.fnUntraced(function* (
        frame: OrchestrationV2SubagentTelemetryFrame,
      ) {
        if (frame.type === "snapshot") {
          needsSnapshot = true;
          yield* sendOperatorHooks(frame.entries, { fullSnapshot: true });
          yield* flushSnapshotIfNeeded(frame.serverTimeMs, frame.entries);
          return;
        }
        if (frame.type === "upsert") {
          yield* sendOperatorHooks(frame.entries, { fullSnapshot: false });
        } else if (frame.type === "remove") {
          yield* sendOperatorHooks([], { fullSnapshot: false, removedEntryKeys: frame.keys });
        }
        if (needsSnapshot) {
          yield* flushSnapshotIfNeeded(frame.serverTimeMs);
          return;
        }
        if (remoteWsClients === 0) {
          const nowMs = yield* Clock.currentTimeMillis;
          if (nowMs - lastHeartbeatAtMs < heartbeatIntervalMs) return;
          yield* sendHeartbeat(nowMs);
          return;
        }
        const eligibleUpserts =
          frame.type === "upsert" ? frame.entries.filter(isBridgeEligibleEntry) : [];
        const trackedRemoves =
          frame.type === "remove" ? frame.keys.filter((key) => pushedKeys.has(key)) : [];
        if (eligibleUpserts.length === 0 && trackedRemoves.length === 0) {
          return;
        }
        const startSeq = seq + 1;
        const deltaBatches = chunkTelemetryDelta({
          instanceId,
          bootId,
          mode,
          startSeq,
          serverTimeMs: frame.serverTimeMs,
          upserts: eligibleUpserts,
          removes: trackedRemoves,
          maxBytes: maxChunkBytes,
        });
        if (deltaBatches.length === 0) return;
        seq = startSeq + deltaBatches.length - 1;
        for (const batch of deltaBatches) {
          const ack = yield* postIngest(batch);
          if (!ack.ok) return;
          for (const entry of batch.upserts) pushedKeys.add(entry.key);
          for (const key of batch.removes) pushedKeys.delete(key);
        }
        if (needsSnapshot) {
          yield* flushSnapshotIfNeeded(frame.serverTimeMs);
        }
      });

      // Drop the immediate t=0 tick because subscribeBridge() already emits an initial snapshot at t=0.
      const heartbeatStream = Stream.tick(Duration.millis(heartbeatIntervalMs)).pipe(
        Stream.drop(1),
        Stream.mapEffect(() =>
          Effect.gen(function* () {
            const nowMs = yield* Clock.currentTimeMillis;
            const allEntries = yield* activityHub.getSnapshot();
            if (reachable || nowMs >= nextRetryAtMs) {
              yield* sendOperatorHooks(allEntries, { fullSnapshot: true });
            }
            if (needsSnapshot) {
              lastHeartbeatAtMs = nowMs;
              yield* flushSnapshotIfNeeded(nowMs, allEntries);
              return;
            }
            yield* sendHeartbeat(nowMs);
          }),
        ),
      );

      const telemetryStream = activityHub.subscribeBridge().pipe(Stream.mapEffect(handleFrame));

      yield* Stream.merge(telemetryStream, heartbeatStream).pipe(
        Stream.runDrain,
        Effect.ignoreCause,
      );
    });

    yield* forkParked(pushLoop);
  }

  return ClaudeVilleBridge.of({
    baseUrl,
    tokenPath,
    instanceId,
    bootId,
    mode,
    verifyBridgeToken,
    focus,
    getPortraitStatus,
    fetchPortrait,
  });
});

export const layer: Layer.Layer<
  ClaudeVilleBridge,
  never,
  | ServerConfig.ServerConfig
  | FileSystem.FileSystem
  | Path.Path
  | SecureRandom.SecureRandom
  | HttpClient.HttpClient
> = Layer.effect(ClaudeVilleBridge, make());
