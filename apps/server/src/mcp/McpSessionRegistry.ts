import {
  type OrchestrationV2WorkspaceAccess,
  ProviderInstanceId,
  ThreadId,
} from "@hobotnica/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpServer } from "effect/http";
import * as NetAddress from "effect/net/NetAddress";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpProviderSession from "@hobotnica/provider-core/server/mcpSession";
import { routineSpan } from "@hobotnica/shared/observability";

export interface McpCredentialRequest {
  readonly threadId: ThreadId;
  readonly providerInstanceId: ProviderInstanceId;
  /** False omits the preview capability wherever the token is honored. Defaults to full access. */
  readonly browserToolsAvailable?: boolean;
  readonly capabilities?: ReadonlySet<McpInvocationContext.McpCapability>;
  readonly subagent?: boolean;
  readonly workspaceAccess?: OrchestrationV2WorkspaceAccess;
}

export interface McpIssuedCredential {
  readonly config: McpProviderSession.McpProviderSessionConfig;
}

export type McpSessionRevokeEvent =
  | { readonly type: "thread"; readonly threadId: ThreadId }
  | { readonly type: "providerSession"; readonly providerSessionId: string }
  | { readonly type: "all" };

export interface McpSessionRegistryShape {
  readonly issue: (request: McpCredentialRequest) => Effect.Effect<McpIssuedCredential>;
  readonly resolve: (
    rawToken: string,
  ) => Effect.Effect<McpInvocationContext.McpThreadInvocationScope | undefined>;
  readonly touch: (threadId: ThreadId) => Effect.Effect<void>;
  readonly revokeProviderSession: (providerSessionId: string) => Effect.Effect<void>;
  readonly revokeThread: (threadId: ThreadId) => Effect.Effect<void>;
  readonly revokeAll: Effect.Effect<void>;
  readonly onRevoke?: (
    listener: (event: McpSessionRevokeEvent) => Effect.Effect<void>,
  ) => () => void;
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
  readonly scope: McpInvocationContext.McpThreadInvocationScope;
  lastAlive: AliveMark;
  /** Set when a request finds the token idle; only `touch` clears it, whatever the clocks do. */
  expired: boolean;
}

export interface McpSessionRegistryOptions {
  readonly livenessWindowMs?: number;
  /** Drives both the wall and monotonic readings. */
  readonly now?: () => number;
}

/**
 * `/mcp` is outside environment auth, so idle tokens stop authenticating.
 * Keep expired records until explicit revocation: a trusted provider turn can
 * refresh the token its subprocess still holds; MCP requests cannot.
 */
const DEFAULT_LIVENESS_WINDOW_MS = 24 * 60 * 60 * 1_000;

const tokenFromBytes = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64url");

// The larger elapsed reading wins: stepping the wall clock back cannot extend a token,
// and wall time that passes while the host sleeps still counts.
const idleMs = (since: AliveMark, now: AliveMark): number =>
  Math.max(now.wallMs - since.wallMs, now.monotonicMs - since.monotonicMs);

const getHttpMcpEndpointHost = (address: NetAddress.IpAddress): string =>
  NetAddress.isUnspecified(address)
    ? "127.0.0.1"
    : NetAddress.formatUrlHostString(NetAddress.formatIp(address));

export const make = Effect.fn("McpSessionRegistry.make")(function* (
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

  // Every MCP request resolves here, so records change in place, each time in one synchronous step.
  const records = new Map<string, CredentialRecord>();
  const revokeListeners = new Set<(event: McpSessionRevokeEvent) => Effect.Effect<void>>();

  const notifyRevoke = (event: McpSessionRevokeEvent) =>
    Effect.forEach(
      Array.from(revokeListeners),
      (listener) => listener(event).pipe(Effect.ignoreCause({ log: true })),
      { discard: true },
    );

  const onRevoke: NonNullable<McpSessionRegistryShape["onRevoke"]> = (listener) => {
    revokeListeners.add(listener);
    return () => {
      revokeListeners.delete(listener);
    };
  };

  const DEFAULT_THREAD_CAPABILITIES: ReadonlyArray<McpInvocationContext.McpCapability> = [
    "orchestration",
    "worktree",
    "pull-requests",
    "issues",
  ];

  const hashToken = (token: string) =>
    digest.digest(Digest.sha256, new TextEncoder().encode(token)).pipe(
      Effect.map((bytes) => bytes.toHex()),
      Effect.orDie,
    );

  const issue: McpSessionRegistryShape["issue"] = Effect.fn("McpSessionRegistry.issue")(
    function* (request) {
      const issuedAlive = yield* currentAliveMark;
      const providerSessionId = yield* random.uuidV4();
      const rawToken = yield* random.randomBytes(32).pipe(Effect.map(tokenFromBytes), Effect.orDie);
      const tokenHash = yield* hashToken(rawToken);
      const browserToolsAvailable = request.browserToolsAvailable ?? true;
      const capabilities =
        request.capabilities === undefined
          ? new Set<McpInvocationContext.McpCapability>([
              ...DEFAULT_THREAD_CAPABILITIES,
              ...(browserToolsAvailable ? (["preview"] as const) : []),
            ])
          : new Set<McpInvocationContext.McpCapability>(
              request.browserToolsAvailable === false
                ? [...request.capabilities].filter((cap) => cap !== "preview")
                : request.capabilities,
            );
      const scope: McpInvocationContext.McpThreadInvocationScope = {
        environmentId,
        requestNamespace: providerSessionId,
        thread: {
          threadId: ThreadId.make(request.threadId),
          providerSessionId,
          providerInstanceId: ProviderInstanceId.make(request.providerInstanceId),
          subagent: request.subagent === true,
        },
        client: undefined,
        ...(request.workspaceAccess === undefined
          ? {}
          : { workspaceAccess: request.workspaceAccess }),
        capabilities,
        issuedAt: issuedAlive.wallMs,
        toolExposure: { activated: new Set<string>(), revoked: false },
      };
      records.set(tokenHash, { scope, lastAlive: issuedAlive, expired: false });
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
    const record = records.get(tokenHash);
    if (!record || record.expired) return undefined;
    if (idleMs(record.lastAlive, alive) > livenessWindowMs) {
      record.expired = true;
      return undefined;
    }
    record.lastAlive = alive;
    return record.scope;
  });

  const touch: McpSessionRegistryShape["touch"] = Effect.fn("McpSessionRegistry.touch")(
    function* (threadId) {
      const alive = yield* currentAliveMark;
      for (const record of records.values()) {
        if (record.scope.thread.threadId !== threadId) continue;
        record.lastAlive = alive;
        record.expired = false;
      }
    },
  );

  const revokeWhere = (predicate: (record: CredentialRecord) => boolean) =>
    Effect.sync(() => {
      for (const [tokenHash, record] of records) {
        if (!predicate(record)) continue;
        records.delete(tokenHash);
        const exposure = record.scope.toolExposure;
        if (exposure !== undefined) {
          exposure.revoked = true;
          exposure.activated.clear();
        }
      }
    });

  return McpSessionRegistry.of({
    issue,
    resolve,
    touch,
    revokeProviderSession: Effect.fn("McpSessionRegistry.revokeProviderSession")(
      function* (providerSessionId) {
        yield* revokeWhere((record) => record.scope.thread.providerSessionId === providerSessionId);
        yield* notifyRevoke({ type: "providerSession", providerSessionId });
      },
    ),
    revokeThread: Effect.fn("McpSessionRegistry.revokeThread")(function* (threadId) {
      yield* revokeWhere((record) => record.scope.thread.threadId === threadId);
      yield* notifyRevoke({ type: "thread", threadId });
    }),
    revokeAll: revokeWhere(() => true).pipe(Effect.andThen(notifyRevoke({ type: "all" }))),
    onRevoke,
  });
});

let activeMcpSessionRegistry: McpSessionRegistryShape | undefined;

const acquire = (options: McpSessionRegistryOptions = {}) =>
  Effect.acquireRelease(
    make(options).pipe(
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

export const touchActiveMcpThread = (threadId: ThreadId): Effect.Effect<void> =>
  activeMcpSessionRegistry ? activeMcpSessionRegistry.touch(threadId) : Effect.void;
