import {
  EnvironmentId,
  OrchestrationV2WorkspaceAccess,
  ProviderInstanceId,
  RunId,
  ThreadId,
} from "@hobotnica/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SynchronizedRef from "effect/SynchronizedRef";
import { HttpServer } from "effect/http";
import * as NetAddress from "effect/net/NetAddress";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ServerSecretStore from "../security/ServerSecretStore.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpProviderSession from "@hobotnica/provider-core/server/mcpSession";
import { routineSpan } from "@hobotnica/shared/observability";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import { clearWorkerToolCalls, makeWorkerToolCallGuard } from "./WorkerToolCalls.ts";
import { codexWorkerEnabled } from "../provider/worker/Identity.ts";

export interface McpCredentialRequest {
  readonly threadId: ThreadId;
  readonly providerInstanceId: ProviderInstanceId;
  /** False omits the preview capability wherever the token is honored. Defaults to full access. */
  readonly browserToolsAvailable?: boolean;
  readonly capabilities?: ReadonlySet<McpInvocationContext.McpCapability>;
  readonly subagent?: boolean;
  readonly workspaceAccess?: OrchestrationV2WorkspaceAccess;
  readonly workerRunId?: RunId;
}

export interface McpIssuedCredential {
  readonly config: McpProviderSession.McpProviderSessionConfig;
}

export interface McpSessionRegistryShape {
  readonly issue: (request: McpCredentialRequest) => Effect.Effect<McpIssuedCredential>;
  readonly resolve: (
    rawToken: string,
  ) => Effect.Effect<McpInvocationContext.McpThreadInvocationScope | undefined>;
  readonly touch: (threadId: ThreadId) => Effect.Effect<void>;
  readonly revokeProviderSession: (providerSessionId: string) => Effect.Effect<void>;
  readonly revokeThread: (threadId: ThreadId) => Effect.Effect<void>;
  readonly revokeAll: Effect.Effect<void>;
  readonly workerToolGuard?: (
    namespace: string,
    runId: RunId,
    active: Effect.Effect<boolean>,
  ) => ReturnType<ReturnType<typeof makeWorkerToolCallGuard>>;
  readonly finishWorkerRun?: (runId: RunId) => Effect.Effect<void>;
  readonly bindWorkerRun?: (
    config: McpProviderSession.McpProviderSessionConfig,
    runId: RunId,
  ) => Effect.Effect<void>;
}

export class McpSessionRegistry extends Context.Service<
  McpSessionRegistry,
  McpSessionRegistryShape
>()("hobotnica/mcp/McpSessionRegistry") {}

interface AliveMark {
  readonly wallMs: number;
  readonly monotonicMs: number;
}

interface CredentialRecord {
  readonly tokenHash: string;
  readonly scope: McpInvocationContext.McpThreadInvocationScope;
  readonly lastAlive: AliveMark;
  /** Set when a request finds the token idle; only `touch` clears it, whatever the clocks do. */
  readonly expired: boolean;
}

interface RegistryState {
  readonly records: ReadonlyMap<string, CredentialRecord>;
  readonly revoked: ReadonlySet<string>;
}

export interface McpSessionRegistryOptions {
  readonly livenessWindowMs?: number;
  /** Drives both the wall and monotonic readings. */
  readonly now?: () => number;
  readonly persistence?: Pick<
    ServerSecretStore.ServerSecretStore["Service"],
    "get" | "set" | "create" | "removeByPrefix"
  >;
}

const PERSISTED_CREDENTIALS = "codex-worker-mcp-credentials-v1";
const TokenHash = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u));
const PersistedCredentials = Schema.fromJsonString(
  Schema.Struct({
    records: Schema.Array(
      Schema.Struct({
        tokenHash: TokenHash,
        environmentId: EnvironmentId,
        providerSessionId: Schema.NonEmptyString,
        providerInstanceId: ProviderInstanceId,
        threadId: ThreadId,
        workerRunId: RunId,
        subagent: Schema.Boolean,
        workspaceAccess: Schema.optionalKey(OrchestrationV2WorkspaceAccess),
        capabilities: Schema.Array(
          Schema.Literals([...McpInvocationContext.ALL_MCP_CAPABILITIES, "device"]),
        ),
        issuedAt: Schema.Finite,
        lastAliveWallMs: Schema.Finite,
        expired: Schema.Boolean,
      }),
    ),
    revoked: Schema.Array(TokenHash),
  }),
);
const decodeCredentials = Schema.decodeEffect(PersistedCredentials);
const encodeCredentials = Schema.encodeEffect(PersistedCredentials);

/**
 * `/mcp` is outside environment auth, so idle tokens stop authenticating.
 * Keep expired records until explicit revocation: a trusted provider turn can
 * refresh the token its subprocess still holds; MCP requests cannot.
 */
const DEFAULT_LIVENESS_WINDOW_MS = 24 * 60 * 60 * 1_000;

const bytesToHex = (bytes: Uint8Array): string =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

const tokenFromBytes = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64url");

// The larger elapsed reading wins: stepping the wall clock back cannot extend a token,
// and wall time that passes while the host sleeps still counts.
const idleMs = (since: AliveMark, now: AliveMark): number =>
  Math.max(now.wallMs - since.wallMs, now.monotonicMs - since.monotonicMs);

const getHttpMcpEndpointHost = (address: NetAddress.IpAddress): string =>
  NetAddress.isUnspecified(address)
    ? "127.0.0.1"
    : NetAddress.formatUrlHostString(NetAddress.formatIp(address));

const makeWithOptions = Effect.fn("McpSessionRegistry.make")(function* (
  options: McpSessionRegistryOptions = {},
) {
  const random = yield* SecureRandom.SecureRandom;
  const digest = yield* Digest.Digest;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const environmentId = yield* environment.getEnvironmentId;
  const httpServer = yield* HttpServer.HttpServer;
  const { now } = options;
  const currentAliveMark: Effect.Effect<AliveMark> = now
    ? Effect.sync(() => {
        const timestamp = now();
        return { wallMs: timestamp, monotonicMs: timestamp };
      })
    : Effect.all({
        wallMs: Clock.currentTimeMillis,
        monotonicMs: Clock.monotonicTimeNanos.pipe(
          Effect.map((nanos) => Number(nanos / 1_000_000n)),
        ),
      });
  const livenessWindowMs = options.livenessWindowMs ?? DEFAULT_LIVENESS_WINDOW_MS;
  const endpoint = NetAddress.isInetAddress(httpServer.address)
    ? `http://${getHttpMcpEndpointHost(httpServer.address.address)}:${httpServer.address.port}/mcp`
    : "http://127.0.0.1/mcp";

  const { persistence } = options;
  const records = new Map<string, CredentialRecord>();
  const revoked = new Set<string>();
  if (persistence !== undefined) {
    const saved = yield* persistence.get(PERSISTED_CREDENTIALS).pipe(Effect.orDie);
    if (Option.isSome(saved)) {
      const persisted = yield* decodeCredentials(new TextDecoder().decode(saved.value)).pipe(
        Effect.orDie,
      );
      const alive = yield* currentAliveMark;
      for (const tokenHash of persisted.revoked) revoked.add(tokenHash);
      for (const entry of persisted.records) {
        if (entry.environmentId !== environmentId || revoked.has(entry.tokenHash)) continue;
        const age = alive.wallMs - entry.lastAliveWallMs;
        records.set(entry.tokenHash, {
          tokenHash: entry.tokenHash,
          expired: entry.expired || age < 0 || age > livenessWindowMs,
          lastAlive: { wallMs: entry.lastAliveWallMs, monotonicMs: alive.monotonicMs - age },
          scope: {
            environmentId,
            requestNamespace: entry.providerSessionId,
            thread: {
              threadId: entry.threadId,
              providerSessionId: entry.providerSessionId,
              providerInstanceId: entry.providerInstanceId,
              subagent: entry.subagent,
              workerRunId: entry.workerRunId,
            },
            client: undefined,
            ...(entry.workspaceAccess === undefined
              ? {}
              : { workspaceAccess: entry.workspaceAccess }),
            capabilities: new Set(
              entry.capabilities.filter((capability) => capability !== "device"),
            ),
            issuedAt: entry.issuedAt,
          },
        });
      }
    }
  }
  const state = yield* SynchronizedRef.make<RegistryState>({ records, revoked });
  // Run cleanup waits for in-flight claims without blocking credential resolution.
  const workerClaims = new Map<RunId, { semaphore: Semaphore.Semaphore; users: number }>();
  const withWorkerClaims = <A>(runId: RunId, effect: Effect.Effect<A>) =>
    Effect.suspend(() => {
      const lock = workerClaims.get(runId) ?? { semaphore: Semaphore.makeUnsafe(1), users: 0 };
      workerClaims.set(runId, lock);
      lock.users++;
      return lock.semaphore.withPermit(effect).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            lock.users--;
            if (lock.users === 0) workerClaims.delete(runId);
          }),
        ),
      );
    });
  const persist = Effect.fn("McpSessionRegistry.persist")(function* (state: RegistryState) {
    if (persistence === undefined) return;
    const encoded = yield* encodeCredentials({
      records: [...state.records.values()].flatMap((record) =>
        record.scope.thread.workerRunId !== undefined
          ? [
              {
                ...record.scope.thread,
                workerRunId: record.scope.thread.workerRunId,
                tokenHash: record.tokenHash,
                environmentId: record.scope.environmentId,
                subagent: record.scope.thread.subagent === true,
                ...(record.scope.workspaceAccess === undefined
                  ? {}
                  : { workspaceAccess: record.scope.workspaceAccess }),
                capabilities: [...record.scope.capabilities],
                issuedAt: record.scope.issuedAt,
                lastAliveWallMs: record.lastAlive.wallMs,
                expired: record.expired,
              },
            ]
          : [],
      ),
      revoked: [...state.revoked],
    });
    yield* persistence.set(PERSISTED_CREDENTIALS, new TextEncoder().encode(encoded));
  }, Effect.orDie);

  const hashToken = (token: string) =>
    digest
      .digest(Digest.sha256, new TextEncoder().encode(token))
      .pipe(Effect.map(bytesToHex), Effect.orDie);

  const issue: McpSessionRegistryShape["issue"] = Effect.fn("McpSessionRegistry.issue")(
    function* (request) {
      const issuedAlive = yield* currentAliveMark;
      const providerSessionId = yield* random.uuidV4();
      const rawToken = yield* random.randomBytes(32).pipe(Effect.map(tokenFromBytes), Effect.orDie);
      const tokenHash = yield* hashToken(rawToken);
      const browserToolsAvailable = request.browserToolsAvailable ?? true;
      const scope: McpInvocationContext.McpThreadInvocationScope = {
        environmentId,
        requestNamespace: providerSessionId,
        thread: {
          threadId: ThreadId.make(request.threadId),
          providerSessionId,
          providerInstanceId: ProviderInstanceId.make(request.providerInstanceId),
          subagent: request.subagent === true,
          ...(request.workerRunId === undefined ? {} : { workerRunId: request.workerRunId }),
        },
        client: undefined,
        ...(request.workspaceAccess === undefined
          ? {}
          : { workspaceAccess: request.workspaceAccess }),
        capabilities: new Set<McpInvocationContext.McpCapability>([
          "orchestration",
          "worktree",
          "pull-requests",
          "issues",
          ...(request.capabilities ?? (browserToolsAvailable ? (["preview"] as const) : [])),
        ]),
        issuedAt: issuedAlive.wallMs,
        ...(request.workerRunId === undefined
          ? { toolExposure: { activated: new Set<string>(), revoked: false } }
          : {}),
      };
      const persistent = request.workerRunId !== undefined;
      if (persistent && persistence === undefined) {
        return yield* Effect.die("Persistent MCP credential storage is unavailable.");
      }
      yield* SynchronizedRef.updateEffect(state, (current) => {
        const next = {
          ...current,
          records: new Map(current.records).set(tokenHash, {
            tokenHash,
            scope,
            lastAlive: issuedAlive,
            expired: false,
          }),
        };
        return persistent ? persist(next).pipe(Effect.as(next)) : Effect.succeed(next);
      }).pipe(Effect.uninterruptible);
      return {
        config: {
          environmentId,
          threadId: scope.thread.threadId,
          providerSessionId,
          providerInstanceId: scope.thread.providerInstanceId,
          endpoint,
          authorizationHeader: `Bearer ${rawToken}`,
          browserToolsAvailable: scope.capabilities.has("preview"),
          capabilities: scope.capabilities,
        },
      };
    },
  );

  const resolve: McpSessionRegistryShape["resolve"] = Effect.fn("McpSessionRegistry.resolve", {
    attributes: routineSpan,
  })(function* (rawToken) {
    if (rawToken.length === 0) return undefined;
    const tokenHash = yield* hashToken(rawToken);
    const alive = yield* currentAliveMark;
    return yield* SynchronizedRef.modifyEffect(state, (current) => {
      const record = current.records.get(tokenHash);
      if (!record || record.expired) return Effect.succeed([undefined, current] as const);
      const expired = idleMs(record.lastAlive, alive) > livenessWindowMs;
      const next = {
        ...current,
        records: new Map(current.records).set(
          tokenHash,
          expired ? { ...record, expired } : { ...record, lastAlive: alive },
        ),
      };
      const result = [expired ? undefined : record.scope, next] as const;
      return record.scope.thread.workerRunId !== undefined
        ? persist(next).pipe(Effect.as(result))
        : Effect.succeed(result);
    }).pipe(Effect.uninterruptible);
  });

  const touch: McpSessionRegistryShape["touch"] = Effect.fn("McpSessionRegistry.touch")(
    function* (threadId) {
      const alive = yield* currentAliveMark;
      yield* SynchronizedRef.updateEffect(state, (current) => {
        const records = new Map(current.records);
        let durableChange = false;
        for (const [tokenHash, record] of current.records) {
          if (record.scope.thread.threadId === threadId) {
            records.set(tokenHash, { ...record, lastAlive: alive, expired: false });
            durableChange ||= record.scope.thread.workerRunId !== undefined;
          }
        }
        const next = { ...current, records };
        return durableChange ? persist(next).pipe(Effect.as(next)) : Effect.succeed(next);
      }).pipe(Effect.uninterruptible);
    },
  );

  const revokeWhere = (predicate: (record: CredentialRecord) => boolean) =>
    SynchronizedRef.updateEffect(state, (current) => {
      const records = new Map(current.records);
      const revoked = new Set(current.revoked);
      for (const [tokenHash, record] of current.records) {
        if (!predicate(record)) continue;
        records.delete(tokenHash);
        const exposure = record.scope.toolExposure;
        if (exposure !== undefined) {
          exposure.revoked = true;
          exposure.activated.clear();
        }
        if (record.scope.thread.workerRunId !== undefined) revoked.add(tokenHash);
      }
      const next = { records, revoked };
      return revoked.size > current.revoked.size
        ? persist(next).pipe(Effect.as(next))
        : Effect.succeed(next);
    }).pipe(Effect.uninterruptible);

  return McpSessionRegistry.of({
    issue,
    resolve,
    touch,
    revokeProviderSession: Effect.fn("McpSessionRegistry.revokeProviderSession")(
      function* (providerSessionId) {
        yield* revokeWhere((record) => record.scope.thread.providerSessionId === providerSessionId);
      },
    ),
    revokeThread: Effect.fn("McpSessionRegistry.revokeThread")(function* (threadId) {
      yield* revokeWhere((record) => record.scope.thread.threadId === threadId);
    }),
    revokeAll: revokeWhere(() => true),
    ...(persistence === undefined
      ? {}
      : {
          bindWorkerRun: Effect.fn("McpSessionRegistry.bindWorkerRun")(function* (config, runId) {
            const tokenHash = yield* hashToken(config.authorizationHeader.slice("Bearer ".length));
            yield* SynchronizedRef.updateEffect(state, (current) => {
              const record = current.records.get(tokenHash);
              if (
                record === undefined ||
                record.scope.thread.providerSessionId !== config.providerSessionId
              ) {
                return Effect.succeed(current);
              }
              const records = new Map(current.records).set(tokenHash, {
                ...record,
                scope: { ...record.scope, thread: { ...record.scope.thread, workerRunId: runId } },
              });
              const next = { ...current, records };
              return persist(next).pipe(Effect.as(next));
            }).pipe(Effect.uninterruptible);
          }),
          workerToolGuard: (namespace, runId, active) => {
            const claim = makeWorkerToolCallGuard(persistence)(namespace, runId);
            const bound = SynchronizedRef.modify(state, (current) => [
              [...current.records.values()].some(
                ({ scope, expired }) =>
                  !expired &&
                  scope.requestNamespace === namespace &&
                  scope.thread.workerRunId === runId,
              ),
              current,
            ]);
            return (tool, payload, annotations, invocationId) =>
              withWorkerClaims(
                runId,
                Effect.gen(function* () {
                  return (
                    (yield* bound) &&
                    (yield* active) &&
                    (yield* bound) &&
                    (yield* claim(tool, payload, annotations, invocationId)) &&
                    (yield* bound)
                  );
                }),
              );
          },
          finishWorkerRun: (runId) =>
            withWorkerClaims(runId, clearWorkerToolCalls(persistence, runId)),
        }),
  });
});

let activeMcpSessionRegistry: McpSessionRegistryShape | undefined;

const acquire = (options: McpSessionRegistryOptions = {}) =>
  Effect.acquireRelease(
    makeWithOptions(options).pipe(
      Effect.tap((registry) =>
        Effect.sync(() => {
          activeMcpSessionRegistry = registry;
        }),
      ),
    ),
    (registry) =>
      Effect.sync(() => {
        if (activeMcpSessionRegistry === registry) {
          activeMcpSessionRegistry = undefined;
        }
      }),
  );

export const layer = Layer.effect(McpSessionRegistry, acquire());
export const layerProduction = Layer.effect(
  McpSessionRegistry,
  Effect.gen(function* () {
    const environment = yield* HostProcess.Environment;
    return yield* codexWorkerEnabled(environment.HOBOTNICA_PROVIDER_WORKER_PILOT)
      ? acquire({ persistence: yield* ServerSecretStore.ServerSecretStore })
      : acquire();
  }),
);

export const touchActiveMcpThread = (threadId: ThreadId): Effect.Effect<void> =>
  activeMcpSessionRegistry ? activeMcpSessionRegistry.touch(threadId) : Effect.void;

export const finishActiveWorkerRun = (runId: RunId): Effect.Effect<void> =>
  activeMcpSessionRegistry?.finishWorkerRun?.(runId) ?? Effect.void;

export const __testing = {
  make: makeWithOptions,
};
