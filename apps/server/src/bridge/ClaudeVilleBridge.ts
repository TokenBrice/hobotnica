import {
  type ClaudeVilleFocusInput,
  type ClaudeVilleFocusResult,
  type OrchestrationV2SubagentTelemetryFrame,
  type SubagentTelemetryEntry,
} from "@hobotnica/contracts";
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
import { hasControlChars } from "../lib/text.ts";
import * as SubagentActivityHub from "../orchestration-v2/SubagentActivityHub.ts";
import { makeVerifiedLoopbackClient } from "../security/loopbackPeerUid.ts";
import {
  createPrivateTokenFile,
  ensurePrivateTokenDirectory,
  inspectPrivateTokenFile,
  readValidatedPrivateTokenFile,
} from "../security/privateTokenFile.ts";
import { base64UrlEncode, timingSafeEqualStrings } from "../security/utils.ts";
import { forkParked } from "../serverActivation.ts";
import {
  boundNullableString,
  boundString,
  chunkTelemetryDelta,
  chunkTelemetrySnapshot,
  CLAUDEVILLE_BRIDGE_ACTIVITY_LABEL_MAX_CHARS,
  CLAUDEVILLE_BRIDGE_CWD_MAX_CHARS,
  CLAUDEVILLE_BRIDGE_ID_MAX_CHARS,
  CLAUDEVILLE_PROTOCOL_VERSION,
  CLAUDEVILLE_SNAPSHOT_MAX_BYTES,
  type ClaudeVilleBridgeMode,
  type ClaudeVilleHeartbeatEnvelope,
  type ClaudeVillePortraitQuery,
  isBridgeEligibleEntry,
  isValidPngBytes,
  normalizeClaudeVilleProvider,
  normalizePortraitQuery,
  operatorHookKey,
  PORTRAIT_HEADER_MAX_CHARS,
  PORTRAIT_MAX_BODY_BYTES,
  resolveDefaultPushEnabled,
  resolveLoopbackClaudeVilleUrl,
  sanitizePortraitHeaderValue,
} from "./claudeVilleProtocol.ts";

export const CLAUDEVILLE_TOKEN_FILENAME = "claudeville-bridge-token";

const LEVEL_05_HOOK_PROVIDERS = new Set(["claude", "codex", "antigravity"]);
const FOCUS_TIMEOUT_MS = 2_000;
const PUSH_TIMEOUT_MS = 2_000;
const POST_ACK_MAX_BYTES = 64 * 1024;
const PORTRAIT_TIMEOUT_MS = 1_500;
const PORTRAIT_STATUS_FRESH_TTL_MS = 10_000;
const PORTRAIT_STATUS_MAX_BODY_BYTES = 4_096;
const PORTRAIT_UNREACHABLE_MIN_BACKOFF_MS = 5_000;
const PORTRAIT_UNREACHABLE_MAX_BACKOFF_MS = 30_000;
const PORTRAIT_CACHE_MAX_ENTRIES = 256;
const PORTRAIT_CACHE_MAX_BYTES = 8 * 1024 * 1024;
const PORTRAIT_CACHE_MATCHED_TTL_MS = 60_000;
const PORTRAIT_CACHE_FALLBACK_TTL_MS = 5_000;
const MIN_BACKOFF_MS = 2_000;
const MAX_BACKOFF_MS = 30_000;
const HEARTBEAT_INTERVAL_MS = 5_000;
// Undici's 4 s default would drop the verified connection between heartbeats. A shorter
// `Keep-Alive: timeout` from the peer still wins.
const MIN_KEEP_ALIVE_MS = 15_000;
const TOKEN_BYTES = 32;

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
  readonly mode: ClaudeVilleBridgeMode | "disabled";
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

const textDecoder = new TextDecoder();
const decodeJsonObject = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);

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

type BridgeTokenLoadResult =
  | { readonly status: "ready"; readonly token: string }
  | { readonly status: "unsafe"; readonly reason: string };

const loadOrCreateBridgeToken = Effect.fn("ClaudeVilleBridge.loadOrCreateBridgeToken")(function* (
  tokenPath: string,
  secretsDir: string,
) {
  const random = yield* SecureRandom.SecureRandom;
  const platform = yield* HostProcess.Platform;
  const uid = yield* HostProcess.UserId;

  yield* ensurePrivateTokenDirectory(tokenPath, { tightenDirectory: secretsDir }).pipe(
    Effect.orDie,
  );

  const inspection = yield* Effect.sync(() =>
    inspectPrivateTokenFile(tokenPath, { platform, uid }),
  );
  if (inspection.status === "valid") {
    return { status: "ready", token: inspection.token } satisfies BridgeTokenLoadResult;
  }
  if (inspection.status === "unsafe") {
    return { status: "unsafe", reason: inspection.reason } satisfies BridgeTokenLoadResult;
  }

  const generated = base64UrlEncode(yield* random.randomBytes(TOKEN_BYTES).pipe(Effect.orDie));
  return yield* createPrivateTokenFile(tokenPath, generated, {
    tightenDirectory: secretsDir,
  }).pipe(
    Effect.map((token): BridgeTokenLoadResult => ({ status: "ready", token })),
    Effect.catch((error) =>
      Effect.sync(() => inspectPrivateTokenFile(tokenPath, { platform, uid })).pipe(
        Effect.flatMap((after) =>
          after.status === "unsafe"
            ? Effect.succeed<BridgeTokenLoadResult>({ status: "unsafe", reason: after.reason })
            : Effect.die(error),
        ),
      ),
    ),
  );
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
  const servicePlatform = yield* HostProcess.Platform;
  const serviceUid = yield* HostProcess.UserId;
  const tokenLoad = yield* loadOrCreateBridgeToken(tokenPath, config.secretsDir);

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
  const baseUrl = resolveLoopbackClaudeVilleUrl(options.baseUrl ?? env.baseUrl);
  if (tokenLoad.status === "unsafe") {
    yield* Effect.logError(
      `Disabling ClaudeVille bridge due to unsafe token file at ${tokenPath}: ${tokenLoad.reason}`,
      { tokenPath, reason: tokenLoad.reason },
    );
    return ClaudeVilleBridge.of({
      baseUrl,
      tokenPath,
      instanceId,
      bootId,
      mode: "disabled",
      verifyBridgeToken: Effect.fn("ClaudeVilleBridge.verifyBridgeToken")(() =>
        Effect.succeed(false),
      ),
      focus: Effect.fn("ClaudeVilleBridge.focus")(() =>
        Effect.succeed({
          ok: false,
          status: "unreachable" as const,
          detail: `ClaudeVille bridge is disabled due to an unsafe token file at ${tokenPath}.`,
        }),
      ),
      getPortraitStatus: Effect.fn("ClaudeVilleBridge.getPortraitStatus")(() =>
        Effect.succeed({
          available: false,
          assetVersion: null,
          bridgeConfigured: false,
        }),
      ),
      fetchPortrait: Effect.fn("ClaudeVilleBridge.fetchPortrait")(() =>
        Effect.succeed({ status: "unreachable" as const }),
      ),
    });
  }

  const mode: ClaudeVilleBridgeMode =
    options.mode ??
    (config.devUrl !== undefined || ServerConfig.telemetryChannel === "dev" ? "dev" : "prod");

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
  let portraitStatusSeq = 0;
  let committedPortraitStatusSeq = 0;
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

  const readCurrentBridgeToken = () =>
    Effect.sync(() =>
      readValidatedPrivateTokenFile(tokenPath, { platform: servicePlatform, uid: serviceUid }),
    );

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

  const warnUnverifiedPeerUid = yield* Effect.cached(
    Effect.logWarning("ClaudeVille TCP peer UID verification is only available on Linux"),
  );
  const scopedHttpClient = HttpClient.withScope(httpClient);

  // Checking the peer reads /proc/net/tcp to its end, so POSTs share a connection and each
  // connection is checked once. The client only reaches HTTP through a checked socket.
  const bridgeClosed = yield* Effect.abortSignal;
  let verified:
    | {
        readonly uid: number | undefined;
        readonly client: ReturnType<typeof makeVerifiedLoopbackClient>;
      }
    | undefined;
  yield* Effect.addFinalizer(() =>
    Effect.promise(async () => {
      await verified?.client.destroy();
    }),
  );
  const verifiedClient = Effect.fnUntraced(function* () {
    const uid = yield* HostProcess.UserId;
    if (verified === undefined || verified.uid !== uid) {
      const replaced = verified?.client;
      const keepAliveMs = Math.max(MIN_KEEP_ALIVE_MS, heartbeatIntervalMs * 3);
      verified = {
        uid,
        client: makeVerifiedLoopbackClient(baseUrl, uid, bridgeClosed, keepAliveMs),
      };
      if (replaced !== undefined) yield* Effect.promise(() => replaced.destroy());
    }
    return verified.client;
  });

  const loopbackRequestInit = Effect.fnUntraced(function* (): Effect.fn.Return<RequestInit> {
    const platform = yield* HostProcess.Platform;
    if (platform !== "linux") yield* warnUnverifiedPeerUid;
    const dispatcher = platform === "linux" ? yield* verifiedClient() : undefined;
    const init: RequestInit = { redirect: "error" };
    if (dispatcher !== undefined) {
      // Node fetch and the installed Undici share the dispatcher protocol.
      init.dispatcher = dispatcher as unknown as NonNullable<RequestInit["dispatcher"]>;
    }
    return init;
  });

  const postJson = Effect.fnUntraced(function* (
    pathname: string,
    payload: unknown,
    timeoutMs: number,
    options?: { readonly includeIngestTokenHeader?: boolean },
  ): Effect.fn.Return<{
    readonly status: number;
    readonly json: Record<string, unknown> | null;
  } | null> {
    return yield* Effect.gen(function* () {
      const currentToken = yield* readCurrentBridgeToken();
      if (currentToken === null) return null;
      let request = HttpClientRequest.post(`${baseUrl}${pathname}`).pipe(
        HttpClientRequest.setHeader("authorization", `Bearer ${currentToken}`),
      );
      if (options?.includeIngestTokenHeader) {
        request = HttpClientRequest.setHeader(request, "x-claudeville-ingest-token", currentToken);
      }
      const prepared = yield* HttpClientRequest.bodyJson(request, payload);
      const init = yield* loopbackRequestInit();
      const response = yield* scopedHttpClient
        .execute(prepared)
        .pipe(Effect.provideService(FetchHttpClient.RequestInit, init));
      // Reject every redirect status explicitly in addition to FetchHttpClient redirect:"error".
      if (response.status >= 300 && response.status < 400) {
        return null;
      }
      if (Number(response.headers["content-length"]) > POST_ACK_MAX_BYTES) return null;
      const bytes = yield* readBoundedBytes(response.stream, POST_ACK_MAX_BYTES).pipe(
        Effect.orElseSucceed(() => undefined),
      );
      if (bytes === null) return null;
      const body =
        bytes === undefined
          ? null
          : yield* decodeJsonObject(textDecoder.decode(bytes)).pipe(
              Effect.orElseSucceed(() => null),
            );
      return { status: response.status, json: body };
    }).pipe(
      Effect.scoped,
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
      // Portrait status is an unauthenticated loopback GET; never send the bridge token,
      // but still verify peer UID on Linux so another local user cannot impersonate the bridge.
      const request = HttpClientRequest.get(`${baseUrl}${pathname}`);
      const init = yield* loopbackRequestInit();
      const response = yield* scopedHttpClient
        .execute(request)
        .pipe(Effect.provideService(FetchHttpClient.RequestInit, init));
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
      const body = yield* decodeJsonObject(textDecoder.decode(bytes)).pipe(
        Effect.orElseSucceed(() => null),
      );
      return { status: response.status, json: body };
    }).pipe(
      Effect.scoped,
      // Timeout covers both the HTTP roundtrip and full response body read.
      Effect.timeoutOption(Duration.millis(timeoutMs)),
      Effect.map((result) => (Option.isSome(result) ? result.value : null)),
      Effect.orElseSucceed(() => null),
    );
  });

  // Shared across POST acknowledgements and portrait reads.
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
    if (exceeded) return null;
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

    const probeSeq = ++portraitStatusSeq;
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
      if (probeSeq > committedPortraitStatusSeq) {
        committedPortraitStatusSeq = probeSeq;
        recordPortraitAvailable(probeTimeMs, version);
      }
      return {
        available: true,
        assetVersion: version,
        bridgeConfigured: pushEnabled,
      };
    }

    if (probeSeq > committedPortraitStatusSeq) {
      committedPortraitStatusSeq = probeSeq;
      recordPortraitUnreachable(probeTimeMs);
    }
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
        // Portrait GET is unauthenticated on loopback; never attach the bridge token,
        // but verify peer UID on Linux before sending server-resolved session or project hints.
        const request = HttpClientRequest.get(`${baseUrl}/api/portrait?${queryString}`);
        const init = yield* loopbackRequestInit();
        const response = yield* scopedHttpClient
          .execute(request)
          .pipe(Effect.provideService(FetchHttpClient.RequestInit, init));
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
        Effect.scoped,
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
      ...(input.mode === undefined ? {} : { mode: input.mode }),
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
      if (input.mode === "follow" && result.json?.followed === true) {
        return { ok: true, status: "focused" as const };
      }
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
              { includeIngestTokenHeader: true },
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
            { includeIngestTokenHeader: true },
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
        let firstObservedBootId = lastBootId;
        let bootChangedInBatch = false;
        for (const chunk of chunks) {
          lastAck = yield* postIngest(chunk);
          if (!lastAck.ok) {
            needsSnapshot = true;
            return lastAck;
          }
          if (lastAck.claudevilleBootId !== undefined) {
            if (firstObservedBootId === undefined) {
              firstObservedBootId = lastAck.claudevilleBootId;
            } else if (lastAck.claudevilleBootId !== firstObservedBootId) {
              bootChangedInBatch = true;
            }
          }
        }
        if (!bootChangedInBatch) {
          needsSnapshot = false;
          pushedKeys.clear();
          for (const entry of eligible) {
            pushedKeys.add(entry.key);
          }
        } else {
          needsSnapshot = true;
        }
        return lastAck;
      });

      const sendHeartbeat = Effect.fnUntraced(function* (
        nowMs: number,
        entries?: ReadonlyArray<SubagentTelemetryEntry>,
      ) {
        lastHeartbeatAtMs = nowMs;
        const allEntries = entries ?? (yield* activityHub.getSnapshot());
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

      // Merge before handling so a heartbeat cannot interleave snapshot chunks or pending hooks.
      const heartbeatStream = Stream.tick(Duration.millis(heartbeatIntervalMs)).pipe(
        Stream.drop(1),
      );
      yield* Stream.merge(activityHub.subscribeBridge(), heartbeatStream).pipe(
        Stream.runForEach(
          Effect.fnUntraced(function* (frame) {
            const nowMs = yield* Clock.currentTimeMillis;
            // A failed ingest already requires a fresh snapshot on recovery.
            if (!reachable && nowMs < nextRetryAtMs) return;
            if (frame !== undefined) return yield* handleFrame(frame);
            const allEntries = yield* activityHub.getSnapshot();
            yield* sendOperatorHooks(allEntries, { fullSnapshot: true });
            if (needsSnapshot) {
              lastHeartbeatAtMs = nowMs;
              yield* flushSnapshotIfNeeded(nowMs, allEntries);
              return;
            }
            yield* sendHeartbeat(nowMs, allEntries);
          }),
        ),
        Effect.ignoreCause({ log: true }),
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
