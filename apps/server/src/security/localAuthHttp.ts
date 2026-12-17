import * as NodeOS from "node:os";

import * as NodeHttpServerRequest from "@effect/platform-node/NodeHttpServerRequest";
import {
  authScopeRequiredResponse,
  type AuthEnvironmentScope,
  EnvironmentAuthenticatedAuth,
  EnvironmentAuthenticatedPrincipal,
  EnvironmentAuthInvalidError,
  type EnvironmentAuthInvalidReason,
  EnvironmentHttpApi,
  EnvironmentInternalError,
  type EnvironmentInternalErrorReason,
  EnvironmentRequestInvalidError,
  type EnvironmentRequestInvalidReason,
  EnvironmentResourceNotFoundError,
  type EnvironmentResourceNotFoundReason,
  EnvironmentScopeRequiredError,
} from "@hobotnica/contracts";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import { causeErrorTag } from "@hobotnica/shared/observability";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Cookies from "effect/http/Cookies";
import * as HttpEffect from "effect/http/HttpEffect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import { verifyLoopbackPeerUid } from "../bridge/loopbackPeerUid.ts";
import * as ServerConfig from "../config.ts";
import { requestUrl } from "../requestUrl.ts";
import { buildLaunchUrl, resolveLocalOrigin } from "../startupAccess.ts";
import * as LocalAuth from "./LocalAuth.ts";
import * as LoopbackGuard from "./LoopbackGuard.ts";
import { parseBearerToken, readSessionCookie } from "./utils.ts";

const CREDENTIAL_RESPONSE_HEADERS = {
  "cache-control": "no-store",
  pragma: "no-cache",
} as const;

const appendCredentialResponseHeaders = HttpEffect.appendPreResponseHandler((_request, response) =>
  Effect.succeed(HttpServerResponse.setHeaders(response, CREDENTIAL_RESPONSE_HEADERS)),
);

const currentEnvironmentTraceId = Effect.currentParentSpan.pipe(
  Effect.map((span) => span.traceId),
  Effect.orElseSucceed(() => "unavailable"),
);

export const annotateEnvironmentRequest =
  /* Request instrumentation already owns the span; keep this helper in that context. */
  Effect.fnUntraced(function* (endpoint: string) {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const url = requestUrl(request);
    const traceId = yield* currentEnvironmentTraceId;

    yield* Effect.addFinalizer((exit) =>
      exit._tag === "Failure"
        ? Effect.logWarning("environment api request failed", {
            endpoint,
            traceId,
            errorTag: causeErrorTag(exit.cause),
            cause: exit.cause,
          })
        : Effect.void,
    );
    yield* Effect.annotateLogsScoped({ "environment.endpoint": endpoint, traceId });
    yield* Effect.annotateCurrentSpan({
      "environment.endpoint": endpoint,
      "http.request.method": request.method,
      "url.path": url._tag === "Some" ? url.value.pathname : "unknown",
    });
  });

export function failEnvironmentAuthInvalid(reason: EnvironmentAuthInvalidReason) {
  return currentEnvironmentTraceId.pipe(
    Effect.flatMap((traceId) =>
      Effect.fail(
        new EnvironmentAuthInvalidError({
          code: "auth_invalid",
          reason,
          traceId,
        }),
      ),
    ),
  );
}

export function failEnvironmentInvalidRequest(reason: EnvironmentRequestInvalidReason) {
  return currentEnvironmentTraceId.pipe(
    Effect.flatMap((traceId) =>
      Effect.fail(new EnvironmentRequestInvalidError({ code: "invalid_request", reason, traceId })),
    ),
  );
}

function failEnvironmentScopeRequired(requiredScope: AuthEnvironmentScope) {
  return currentEnvironmentTraceId.pipe(
    Effect.flatMap((traceId) =>
      Effect.fail(
        new EnvironmentScopeRequiredError({
          code: "insufficient_scope",
          ...authScopeRequiredResponse(requiredScope),
          traceId,
        }),
      ),
    ),
  );
}

export function failEnvironmentNotFound(reason: EnvironmentResourceNotFoundReason) {
  return currentEnvironmentTraceId.pipe(
    Effect.flatMap((traceId) =>
      Effect.fail(new EnvironmentResourceNotFoundError({ code: "not_found", reason, traceId })),
    ),
  );
}

export const failEnvironmentInternal =
  /* Request instrumentation already owns the span; keep this helper in that context. */
  Effect.fnUntraced(function* (
    reason: EnvironmentInternalErrorReason,
    error?: unknown,
    detail?: string,
  ) {
    const traceId = yield* currentEnvironmentTraceId;
    if (error !== undefined) {
      yield* Effect.logError("environment api operation failed", {
        reason,
        traceId,
        cause: error,
      });
    }
    return yield* new EnvironmentInternalError({
      code: "internal_error",
      reason,
      traceId,
      ...(detail === undefined ? {} : { detail }),
    });
  });

export const requireEnvironmentScope = Effect.fn("environment.auth.requireScope")(function* (
  scope: AuthEnvironmentScope,
) {
  const session = yield* EnvironmentAuthenticatedPrincipal;
  if (!session.scopes.has(scope)) {
    return yield* failEnvironmentScopeRequired(scope);
  }
  return session;
});

const sessionCookieOptions = {
  httpOnly: true,
  sameSite: "strict" as const,
  path: "/",
} as const;

export const layerAuthenticatedAuth = Layer.effect(
  EnvironmentAuthenticatedAuth,
  Effect.gen(function* () {
    const localAuth = yield* LocalAuth.LocalAuth;
    return (httpEffect) =>
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const session = yield* localAuth.authenticateHttp(request).pipe(
          Effect.catchTags({
            LocalAuthCredentialError: (error) => failEnvironmentAuthInvalid(error.reason),
          }),
        );
        return yield* httpEffect.pipe(
          Effect.provideService(EnvironmentAuthenticatedPrincipal, {
            sessionId: session.sessionId,
            subject: session.subject,
            method: session.method,
            scopes: new Set(session.scopes),
            ...(session.expiresAt === undefined ? {} : { expiresAt: session.expiresAt }),
          }),
        );
      });
  }),
);

function verifySessionPeer(request: HttpServerRequest.HttpServerRequest, uid: number | undefined) {
  const socket = NodeHttpServerRequest.toIncomingMessage(request).socket;
  if (socket?.destroyed) return Effect.succeed(false);
  // Unix control sockets and in-memory requests have no TCP port.
  if (socket?.remotePort === undefined && socket?.localPort === undefined)
    return Effect.succeed(true);
  return Effect.promise(() => verifyLoopbackPeerUid(socket, uid));
}

export const layer = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "auth",
  Effect.fnUntraced(function* (handlers) {
    const localAuth = yield* LocalAuth.LocalAuth;
    const { sessionCookieName } = yield* localAuth.getDescriptor();
    const maybeConfig = yield* Effect.serviceOption(ServerConfig.ServerConfig);
    const loopbackPolicy = Option.isSome(maybeConfig)
      ? yield* LoopbackGuard.resolveActivePolicy.pipe(
          Effect.provideService(ServerConfig.ServerConfig, maybeConfig.value),
        )
      : undefined;

    // WSL relays Windows browser connections without a verifiable Linux UID.
    // User services may only have the kernel release to identify WSL.
    const env = yield* HostProcess.Environment;
    const verifyTcpPeer =
      (yield* HostProcess.Platform) === "linux" &&
      !loopbackPolicy?.allowNonLoopback &&
      !env.WSL_DISTRO_NAME &&
      !env.WSL_INTEROP &&
      !/microsoft|wsl/i.test(NodeOS.release());
    const uid = yield* HostProcess.UserId;

    return handlers
      .handle(
        "session",
        Effect.fn("environment.auth.session")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.name);
          const request = yield* HttpServerRequest.HttpServerRequest;
          yield* appendCredentialResponseHeaders;
          return yield* localAuth.getSessionState(request);
        }),
      )
      .handle(
        "createSession",
        Effect.fn("environment.auth.createSession")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.name);
          const request = yield* HttpServerRequest.HttpServerRequest;
          if (loopbackPolicy !== undefined) {
            const check = LoopbackGuard.checkHttpServerRequest(request, loopbackPolicy);
            if (!check.ok) {
              return LoopbackGuard.rejectionResponse(check);
            }
          }

          if (verifyTcpPeer && !(yield* verifySessionPeer(request, uid))) {
            return HttpServerResponse.jsonUnsafe(
              { error: "unverified_peer", message: "Cannot verify the local session peer." },
              { status: 403, headers: { "cache-control": "no-store" } },
            );
          }

          const { nonce, token } = args.payload;
          let authorized = false;
          if (nonce !== undefined) {
            authorized = yield* localAuth.exchangeLaunchNonce(nonce);
          } else if (token !== undefined) {
            authorized = yield* localAuth.verifyOwnerToken(token);
          } else {
            return yield* failEnvironmentAuthInvalid("missing_credential");
          }

          if (!authorized) {
            return yield* failEnvironmentAuthInvalid("invalid_credential");
          }

          const issued = yield* localAuth.createSession();
          const cookies = yield* Effect.fromResult(
            Cookies.set(Cookies.empty, sessionCookieName, issued.sessionToken, {
              ...sessionCookieOptions,
              expires: DateTime.toDate(issued.expiresAt),
            }),
          ).pipe(Effect.catch(() => failEnvironmentInternal("browser_session_cookie_failed")));
          yield* HttpEffect.appendPreResponseHandler((_request, response) =>
            Effect.succeed(HttpServerResponse.mergeCookies(response, cookies)),
          );
          yield* appendCredentialResponseHeaders;
          const state = yield* localAuth.getSessionState(request);
          return {
            authenticated: true as const,
            mode: "local" as const,
            ...(state.environmentId === undefined ? {} : { environmentId: state.environmentId }),
          };
        }),
      )
      .handle(
        "createLaunchNonce",
        Effect.fn("environment.auth.createLaunchNonce")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.name);
          const request = yield* HttpServerRequest.HttpServerRequest;
          if (loopbackPolicy !== undefined) {
            const check = LoopbackGuard.checkHttpServerRequest(request, loopbackPolicy);
            if (!check.ok) {
              return LoopbackGuard.rejectionResponse(check);
            }
          }

          // Strictly owner bearer auth only; cookies are never accepted for minting launch nonces.
          const bearer = parseBearerToken(request);
          if (bearer === undefined) {
            return yield* failEnvironmentAuthInvalid("missing_credential");
          }
          const validOwner = yield* localAuth.verifyOwnerToken(bearer);
          if (!validOwner) {
            return yield* failEnvironmentAuthInvalid("invalid_credential");
          }

          const issued = yield* localAuth.issueLaunchNonce();
          const baseTarget =
            Option.isSome(maybeConfig) && maybeConfig.value.devUrl !== undefined
              ? maybeConfig.value.devUrl.toString()
              : loopbackPolicy !== undefined && loopbackPolicy.port > 0
                ? resolveLocalOrigin(Option.getOrUndefined(maybeConfig)?.host, loopbackPolicy.port)
                : Option.getOrElse(
                    Option.map(requestUrl(request), (url) => url.origin),
                    () => "http://127.0.0.1",
                  );
          yield* appendCredentialResponseHeaders;
          return {
            nonce: issued.nonce,
            launchUrl: buildLaunchUrl(baseTarget, issued.nonce),
          };
        }),
      )
      .handle(
        "deleteSession",
        Effect.fn("environment.auth.deleteSession")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.name);
          const request = yield* HttpServerRequest.HttpServerRequest;
          if (loopbackPolicy !== undefined) {
            const check = LoopbackGuard.checkHttpServerRequest(request, loopbackPolicy);
            if (!check.ok) {
              return LoopbackGuard.rejectionResponse(check);
            }
          }
          yield* appendCredentialResponseHeaders;
          const cookieToken = readSessionCookie(request, sessionCookieName);
          if (cookieToken !== undefined) {
            yield* localAuth.revokeSessionToken(cookieToken).pipe(
              Effect.tapError(() =>
                Effect.logWarning("Could not durably revoke the browser session."),
              ),
              Effect.catchTags({
                LocalAuthSessionRevocationError: () => failEnvironmentInternal("internal_error"),
              }),
            );
          }
          const clearedCookies = yield* Effect.fromResult(
            Cookies.set(Cookies.empty, sessionCookieName, "", {
              ...sessionCookieOptions,
              maxAge: 0,
            }),
          ).pipe(Effect.catch(() => failEnvironmentInternal("browser_session_cookie_failed")));
          yield* HttpEffect.appendPreResponseHandler((_request, response) =>
            Effect.succeed(HttpServerResponse.mergeCookies(response, clearedCookies)),
          );
          const state = yield* localAuth.getSessionState(request);
          return {
            authenticated: false as const,
            mode: "local" as const,
            ...(state.environmentId === undefined ? {} : { environmentId: state.environmentId }),
          };
        }),
      );
  }),
);
