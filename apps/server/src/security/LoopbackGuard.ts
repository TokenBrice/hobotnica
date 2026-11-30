import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { HttpRouter, HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as NetAddress from "effect/net/NetAddress";

import * as ServerConfig from "../config.ts";
import { hasAnySessionCookie, parseBearerToken } from "./utils.ts";

export const DEV_ORIGIN_PORT = 5833;

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);
const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const IPV4_LOOPBACK_PATTERN =
  /^127\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;

export function isLoopbackPeerAddress(address: string): boolean {
  const trimmed = address.trim().toLowerCase();
  if (trimmed.length === 0) return false;
  const bare = trimmed.startsWith("[") && trimmed.endsWith("]") ? trimmed.slice(1, -1) : trimmed;
  if (bare === "::1") return true;
  const ipv4 = bare.startsWith("::ffff:") ? bare.slice("::ffff:".length) : bare;
  return IPV4_LOOPBACK_PATTERN.test(ipv4);
}

export interface LoopbackGuardPolicy {
  readonly port: number;
  readonly allowedDevPorts?: ReadonlyArray<number>;
  readonly allowedDevOrigins?: ReadonlyArray<string>;
  readonly allowNonLoopback?: boolean;
}

export interface LoopbackRequestInput {
  readonly method: string;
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

function parseLoopbackHostHeader(
  rawHost: string | undefined,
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

  if (!LOOPBACK_HOSTS.has(host) || !/^\d+$/.test(portText)) return undefined;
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
): ReadonlySet<string> {
  const origins = new Set<string>();
  for (const port of allowedPorts) {
    origins.add(`http://127.0.0.1:${port}`);
    origins.add(`http://localhost:${port}`);
    origins.add(`http://[::1]:${port}`);
  }
  for (const rawOrigin of policy.allowedDevOrigins ?? []) {
    const trimmed = rawOrigin.trim().toLowerCase();
    if (trimmed.length > 0 && trimmed !== "null") {
      origins.add(trimmed);
    }
  }
  return origins;
}

export function checkLoopbackRequest(
  input: LoopbackRequestInput,
  policy: LoopbackGuardPolicy,
): LoopbackGuardResult {
  if (
    policy.allowNonLoopback !== true &&
    input.remoteAddress !== undefined &&
    !isLoopbackPeerAddress(input.remoteAddress)
  ) {
    return {
      ok: false,
      status: 403,
      code: "non_loopback_peer",
      message: "Forbidden: connections from non-loopback peers are not allowed.",
    };
  }

  const allowedPorts = buildAllowedPorts(policy);
  const parsedHost = parseLoopbackHostHeader(input.host);
  if (parsedHost === undefined || !allowedPorts.has(parsedHost.port)) {
    return {
      ok: false,
      status: 421,
      code: "invalid_host",
      message: "Misdirected Request: Host header must target this loopback server.",
    };
  }

  const isMcpRoute = input.pathname === "/mcp" || input.pathname.startsWith("/mcp/");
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
    const normalizedOrigin = input.origin.trim().toLowerCase();
    if (normalizedOrigin === "null") {
      return {
        ok: false,
        status: 403,
        code: "invalid_origin",
        message: "Forbidden: null Origin is not allowed.",
      };
    }
    const allowedOrigins = buildAllowedOrigins(policy, allowedPorts);
    if (!allowedOrigins.has(normalizedOrigin)) {
      return {
        ok: false,
        status: 403,
        code: "invalid_origin",
        message: "Forbidden: Origin is not an allowed loopback origin.",
      };
    }
    return { ok: true };
  }

  const isCookieAuth = input.hasSessionCookie && !input.hasAuthorizationBearer;
  const requiresOrigin =
    isCookieAuth && (input.pathname === "/ws" || MUTATING_METHODS.has(input.method.toUpperCase()));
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
  const pathname = request.url.split("?", 1)[0] ?? request.url;
  // The owner-private Unix listener has no IP peer. Its requests still pass Host and Origin checks.
  const remoteAddress = Option.getOrUndefined(
    Option.orElse(request.peerAddress, () => request.remoteAddress),
  );
  return checkLoopbackRequest(
    {
      method: request.method,
      pathname,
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

export function resolvePolicyFromConfig(
  config: Pick<ServerConfig.ServerConfig["Service"], "port" | "devUrl" | "devAllowedOrigins">,
  boundPort?: number,
  allowNonLoopback?: boolean,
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
    ...(allowNonLoopback === true ? { allowNonLoopback: true } : {}),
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
  const boundPort =
    Option.isSome(httpServer) && NetAddress.isInetAddress(httpServer.value.address)
      ? httpServer.value.address.port
      : undefined;
  return resolvePolicyFromConfig(config, boundPort, allowNonLoopback);
});

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const policy = yield* resolveActivePolicy;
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
