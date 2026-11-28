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
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";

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
}

export interface ClaudeVilleBridgeShape {
  readonly baseUrl: string;
  readonly tokenPath: string;
  readonly instanceId: string;
  readonly bootId: string;
  readonly mode: ClaudeVilleBridgeMode;
  readonly verifyBridgeToken: (candidate: string) => Effect.Effect<boolean>;
  readonly focus: (input: ClaudeVilleFocusInput) => Effect.Effect<ClaudeVilleFocusResult>;
}

export class ClaudeVilleBridge extends Context.Service<ClaudeVilleBridge, ClaudeVilleBridgeShape>()(
  "hobotnica/bridge/ClaudeVilleBridge",
) {}

const textEncoder = new TextEncoder();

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
        const json = response.json;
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
