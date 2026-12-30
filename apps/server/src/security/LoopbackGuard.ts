// @effect-diagnostics nodeBuiltinImport:off -- Reads the interface addresses a wildcard bind serves.
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";

import {
  formatHostForUrl,
  isLocalLoopbackHost,
  isLoopbackIpAddress,
  isWildcardHost,
} from "@hobotnica/shared/hostClassification";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as FindMyWay from "effect/http/FindMyWay";
import { HttpRouter, HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as NetAddress from "effect/net/NetAddress";

import * as ServerConfig from "../config.ts";
import { MCP_HTTP_PATH } from "../httpCors.ts";
import { hasAnySessionCookie, parseBearerToken } from "./utils.ts";

export const DEV_ORIGIN_PORT = 5833;

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);
const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

type GuardedRoute = "mcp" | "ws";

// HttpRouter's own matcher: `/MCP`, `//mcp`, `/%6dcp`, `/mcp;x` and `/WS` reach the same handlers as
// `/mcp` and `/ws`, so comparing the raw path would let them skip a check.
const guardedRoutes = FindMyWay.make<GuardedRoute>({ maxParamLength: Number.MAX_SAFE_INTEGER });
guardedRoutes.on("GET", MCP_HTTP_PATH, "mcp");
guardedRoutes.on("GET", `${MCP_HTTP_PATH}/*`, "mcp");
guardedRoutes.on("GET", "/ws", "ws");

const guardedRoute = (requestTarget: string): GuardedRoute | undefined =>
  guardedRoutes.find("GET", requestTarget)?.handler;

export const isMcpRequestTarget = (requestTarget: string): boolean =>
  guardedRoute(requestTarget) === "mcp";

export interface LoopbackGuardPolicy {
  readonly port: number;
  readonly allowedDevPorts?: ReadonlyArray<number>;
  readonly allowedDevOrigins?: ReadonlyArray<string>;
  /** Admits non-loopback peers and `boundHosts` literals. `/mcp` stays loopback-only regardless. */
  readonly allowNonLoopback?: boolean;
  /**
   * IP literals this server is bound to, in Host header form. Read per check: interfaces change.
   * Loopback ones, such as `--host 127.0.0.2`, are admitted without `allowNonLoopback`.
   */
  readonly boundHosts?: () => ReadonlySet<string>;
  /** The bind address as given, wildcards included. */
  readonly bindHost?: string | undefined;
}

export interface LoopbackRequestInput {
  readonly method: string;
  /** The raw request target; it is matched the way HttpRouter matches it. */
  readonly pathname: string;
  readonly host: string | undefined;
  readonly origin: string | undefined;
  readonly remoteAddress?: string | undefined;
  readonly hasSessionCookie: boolean;
  readonly hasAuthorizationBearer: boolean;
}

export type LoopbackGuardRejectionCode =
  | "non_loopback_peer"
  | "invalid_host"
  | "invalid_origin"
  | "missing_origin"
  | "mcp_origin_forbidden"
  | "mcp_cookie_forbidden";

export type LoopbackGuardResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly status: 421 | 403;
      readonly code: LoopbackGuardRejectionCode;
      readonly message: string;
    };

/** An IP literal as a browser writes it in Host and Origin; undefined for any hostname. */
function ipLiteralHost(host: string): string | undefined {
  const bare = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  if (NodeNet.isIPv4(bare)) return bare;
  // A zone ID never appears in a Host header.
  if (!NodeNet.isIPv6(bare) || bare.includes("%")) return undefined;
  return new URL(`http://${formatHostForUrl(bare)}`).hostname;
}

/** The literals a server bound to `host` answers for: that IP, or each local one for a wildcard. */
export function resolveBoundHosts(
  host: string | undefined,
  interfaces: () => ReturnType<typeof NodeOS.networkInterfaces> = NodeOS.networkInterfaces,
): ReadonlySet<string> {
  if (host === undefined) return new Set();
  const addresses = isWildcardHost(host)
    ? Object.values(interfaces())
        .flatMap((entries) => entries ?? [])
        // An IPv4 wildcard does not listen on IPv6.
        .filter(({ family }) => host !== "0.0.0.0" || family === "IPv4")
        .map(({ address }) => address)
    : [host];
  return new Set(addresses.flatMap((address) => ipLiteralHost(address) ?? []));
}

function parseHostHeader(
  rawHost: string | undefined,
  boundHosts: ReadonlySet<string>,
): { readonly host: string; readonly port: number } | undefined {
  if (!rawHost) return undefined;
  const trimmed = rawHost.trim().toLowerCase();
  if (trimmed.length === 0 || /[\s/@\\]/.test(trimmed)) return undefined;

  let host: string;
  let portText: string;
  if (trimmed.startsWith("[")) {
    const endBracket = trimmed.indexOf("]");
    if (endBracket <= 0 || trimmed[endBracket + 1] !== ":") return undefined;
    host = trimmed.slice(0, endBracket + 1);
    portText = trimmed.slice(endBracket + 2);
  } else {
    const colon = trimmed.indexOf(":");
    if (colon <= 0 || trimmed.indexOf(":", colon + 1) !== -1) return undefined;
    host = trimmed.slice(0, colon);
    portText = trimmed.slice(colon + 1);
  }

  if (!LOOPBACK_HOSTS.has(host) && !boundHosts.has(ipLiteralHost(host) ?? "")) return undefined;
  if (!/^\d+$/.test(portText)) return undefined;
  const port = Number(portText);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return undefined;
  return { host, port };
}

function buildAllowedPorts(policy: LoopbackGuardPolicy): ReadonlySet<number> {
  const ports = new Set<number>([policy.port]);
  for (const devPort of policy.allowedDevPorts ?? []) {
    if (Number.isInteger(devPort) && devPort >= 1 && devPort <= 65535) {
      ports.add(devPort);
    }
  }
  return ports;
}

function buildAllowedOrigins(
  policy: LoopbackGuardPolicy,
  allowedPorts: ReadonlySet<number>,
  boundHosts: ReadonlySet<string>,
): ReadonlySet<string> {
  const origins = new Set<string>();
  for (const port of allowedPorts) {
    for (const host of [...LOOPBACK_HOSTS, ...boundHosts]) origins.add(`http://${host}:${port}`);
  }
  for (const rawOrigin of policy.allowedDevOrigins ?? []) {
    const trimmed = rawOrigin.trim().toLowerCase();
    if (trimmed.length > 0 && trimmed !== "null") {
      origins.add(trimmed);
    }
  }
  return origins;
}

// Only literals: admitting a hostname would let DNS rebinding reach this server.
const admittedBoundHosts = (
  policy: LoopbackGuardPolicy,
  allowNonLoopback: boolean,
): ReadonlySet<string> => {
  const boundHosts = policy.boundHosts?.() ?? new Set<string>();
  return allowNonLoopback ? boundHosts : new Set([...boundHosts].filter(isLoopbackIpAddress));
};

/** Whether a browser page at `origin` may call this server. The guard and CORS share this answer. */
export function isAllowedOrigin(origin: string, policy: LoopbackGuardPolicy): boolean {
  return buildAllowedOrigins(
    policy,
    buildAllowedPorts(policy),
    admittedBoundHosts(policy, policy.allowNonLoopback === true),
  ).has(origin.trim().toLowerCase());
}

export function checkLoopbackRequest(
  input: LoopbackRequestInput,
  policy: LoopbackGuardPolicy,
): LoopbackGuardResult {
  const route = guardedRoute(input.pathname);
  const isMcpRoute = route === "mcp";
  const allowNonLoopback = policy.allowNonLoopback === true && !isMcpRoute;
  if (
    !allowNonLoopback &&
    input.remoteAddress !== undefined &&
    !isLoopbackIpAddress(input.remoteAddress)
  ) {
    return {
      ok: false,
      status: 403,
      code: "non_loopback_peer",
      message: "Forbidden: connections from non-loopback peers are not allowed.",
    };
  }

  const allowedPorts = buildAllowedPorts(policy);
  const boundHosts = admittedBoundHosts(policy, allowNonLoopback);
  const parsedHost = parseHostHeader(input.host, boundHosts);
  if (parsedHost === undefined || !allowedPorts.has(parsedHost.port)) {
    return {
      ok: false,
      status: 421,
      code: "invalid_host",
      message: allowNonLoopback
        ? "Misdirected Request: Host header must be loopback or an IP address this server is bound to."
        : "Misdirected Request: Host header must target this loopback server.",
    };
  }

  if (isMcpRoute) {
    if (input.origin !== undefined) {
      return {
        ok: false,
        status: 403,
        code: "mcp_origin_forbidden",
        message: "Forbidden: /mcp does not allow browser Origin headers.",
      };
    }
    if (input.hasSessionCookie) {
      return {
        ok: false,
        status: 403,
        code: "mcp_cookie_forbidden",
        message: "Forbidden: /mcp does not allow cookie authentication.",
      };
    }
    return { ok: true };
  }

  if (input.origin !== undefined) {
    if (input.origin.trim().toLowerCase() === "null") {
      return {
        ok: false,
        status: 403,
        code: "invalid_origin",
        message: "Forbidden: null Origin is not allowed.",
      };
    }
    if (!isAllowedOrigin(input.origin, policy)) {
      return {
        ok: false,
        status: 403,
        code: "invalid_origin",
        message: "Forbidden: Origin is not an allowed origin for this server.",
      };
    }
    return { ok: true };
  }

  const isCookieAuth = input.hasSessionCookie && !input.hasAuthorizationBearer;
  const requiresOrigin =
    isCookieAuth && (route === "ws" || MUTATING_METHODS.has(input.method.toUpperCase()));
  if (requiresOrigin) {
    return {
      ok: false,
      status: 403,
      code: "missing_origin",
      message: "Forbidden: Origin header is required for cookie-authenticated requests.",
    };
  }

  return { ok: true };
}

export function checkHttpServerRequest(
  request: HttpServerRequest.HttpServerRequest,
  policy: LoopbackGuardPolicy,
): LoopbackGuardResult {
  // The owner-private Unix listener has no IP peer. Its requests still pass Host and Origin checks.
  const remoteAddress = Option.getOrUndefined(
    Option.orElse(request.peerAddress, () => request.remoteAddress),
  );
  return checkLoopbackRequest(
    {
      method: request.method,
      pathname: request.url,
      host: request.headers.host,
      origin: request.headers.origin,
      remoteAddress,
      hasSessionCookie: hasAnySessionCookie(request),
      hasAuthorizationBearer: parseBearerToken(request) !== undefined,
    },
    policy,
  );
}

export function rejectionResponse(
  result: Extract<LoopbackGuardResult, { readonly ok: false }>,
): HttpServerResponse.HttpServerResponse {
  return HttpServerResponse.jsonUnsafe(
    { error: result.code, message: result.message },
    { status: result.status, headers: { "cache-control": "no-store" } },
  );
}

function resolvePolicyFromConfig(
  config: Pick<ServerConfig.ServerConfig["Service"], "port" | "devUrl" | "devAllowedOrigins">,
  boundPort: number | undefined,
  boundHost: string | undefined,
  allowNonLoopback: boolean,
): LoopbackGuardPolicy {
  const port = boundPort ?? config.port;
  const devPorts: Array<number> = [];
  const devOrigins: Array<string> = [];
  if (config.devUrl !== undefined) {
    devPorts.push(DEV_ORIGIN_PORT);
    const parsedDevPort = Number(config.devUrl.port);
    if (Number.isInteger(parsedDevPort) && parsedDevPort >= 1 && parsedDevPort <= 65535) {
      devPorts.push(parsedDevPort);
    }
    devOrigins.push(config.devUrl.origin);
  }
  for (const origin of config.devAllowedOrigins) {
    if (origin.trim().length > 0) {
      devOrigins.push(origin.trim());
    }
  }
  return {
    port,
    ...(devPorts.length > 0 ? { allowedDevPorts: devPorts } : {}),
    ...(devOrigins.length > 0 ? { allowedDevOrigins: devOrigins } : {}),
    ...(allowNonLoopback ? { allowNonLoopback: true, bindHost: boundHost } : {}),
    ...(allowNonLoopback || (boundHost !== undefined && isLoopbackIpAddress(boundHost))
      ? { boundHosts: () => resolveBoundHosts(boundHost) }
      : {}),
  };
}

const AllowNonLoopbackConfig = Config.String("HOBOTNICA_ALLOW_NON_LOOPBACK").pipe(
  Config.option,
  Config.map((value) => Option.isSome(value) && value.value.trim() === "1"),
);

export const resolveActivePolicy = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const httpServer = yield* Effect.serviceOption(HttpServer.HttpServer);
  const allowNonLoopback = yield* AllowNonLoopbackConfig.pipe(Effect.orElseSucceed(() => false));
  const bound =
    Option.isSome(httpServer) && NetAddress.isInetAddress(httpServer.value.address)
      ? httpServer.value.address
      : undefined;
  return resolvePolicyFromConfig(
    config,
    bound?.port,
    bound === undefined ? config.host : NetAddress.formatIp(bound.address),
    allowNonLoopback,
  );
});

/** What a server reachable beyond loopback logs at startup; undefined while it is loopback-only. */
export function nonLoopbackWarning(policy: LoopbackGuardPolicy): string | undefined {
  const { bindHost } = policy;
  if (policy.allowNonLoopback !== true || bindHost === undefined || isLocalLoopbackHost(bindHost))
    return undefined;
  const origins = [...(policy.boundHosts?.() ?? [])]
    .filter((host) => !isLoopbackIpAddress(host))
    .map((host) => `http://${host}:${policy.port}`);
  // A wildcard bind may start before the network is up, and serves the address once it appears.
  const where = origins.length === 0 ? `${bindHost}:${policy.port}` : origins.join(", ");
  return `HOBOTNICA_ALLOW_NON_LOOPBACK=1: this server accepts connections from other machines over unencrypted HTTP at ${where}. Anyone who obtains a launch URL or session cookie gets full access as this user. Unset it and bind to 127.0.0.1 to return to loopback only.`;
}

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const policy = yield* resolveActivePolicy;
    const warning = nonLoopbackWarning(policy);
    if (warning !== undefined) yield* Effect.logWarning(warning);
    return HttpRouter.middleware(
      (httpEffect) =>
        Effect.flatMap(HttpServerRequest.HttpServerRequest, (request) => {
          const check = checkHttpServerRequest(request, policy);
          return check.ok ? httpEffect : Effect.succeed(rejectionResponse(check));
        }),
      { global: true },
    );
  }),
);
