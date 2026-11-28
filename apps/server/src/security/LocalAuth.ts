import {
  AuthAdministrativeClientScopes,
  AuthSessionId,
  type AuthEnvironmentScope,
  type EnvironmentId,
  type LocalAuthSessionState,
  type ServerAuthDescriptor,
  type ServerAuthSessionMethod,
} from "@hobotnica/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SynchronizedRef from "effect/SynchronizedRef";
import * as HttpServer from "effect/http/HttpServer";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as NetAddress from "effect/net/NetAddress";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ServerSecretStore from "./ServerSecretStore.ts";
import {
  base64UrlEncode,
  parseBearerToken,
  readSessionCookie,
  sessionCookieName,
  timingSafeEqualStrings,
} from "./utils.ts";

export const OWNER_TOKEN_SECRET_NAME = "owner-token";

const OWNER_TOKEN_BYTES = 32;
const LAUNCH_NONCE_BYTES = 32;
const SESSION_TOKEN_BYTES = 32;
const LAUNCH_NONCE_TTL_MS = 5 * 60 * 1_000;
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1_000;
// Keep individual sleep intervals well below Node's 32-bit signed setTimeout limit (~24.8 days).
const MAX_EXPIRY_SLEEP_CHUNK_MS = 24 * 60 * 60 * 1_000;
const MAX_LAUNCH_NONCES = 64;
const MAX_SESSIONS = 256;

export class LocalAuthCredentialError extends Schema.TaggedError<LocalAuthCredentialError>()(
  "LocalAuthCredentialError",
  {
    reason: Schema.Literals(["missing_credential", "invalid_credential"]),
  },
) {
  override get message(): string {
    return this.reason === "missing_credential"
      ? "Authentication is required."
      : "Invalid authentication credential.";
  }
}

export const isLocalAuthCredentialError = Schema.is(LocalAuthCredentialError);

export interface LocalAuthSession {
  readonly sessionId: AuthSessionId;
  readonly subject: string;
  readonly method: ServerAuthSessionMethod;
  readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
  readonly expiresAt?: DateTime.Utc;
}

export interface IssuedLaunchNonce {
  readonly nonce: string;
  readonly expiresAt: DateTime.Utc;
}

export interface IssuedBrowserSession {
  readonly sessionId: AuthSessionId;
  readonly sessionToken: string;
  readonly expiresAt: DateTime.Utc;
}

interface StoredSession {
  readonly sessionId: AuthSessionId;
  readonly tokenHash: string;
  readonly expiresAtMs: number;
  readonly expiresAt: DateTime.Utc;
  readonly invalidated: Deferred.Deferred<void>;
}

const bytesToHex = (bytes: Uint8Array): string =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

/** Reads or creates the durable local owner token stored in `secrets/` (0600), never `process.env`. */
export const readOwnerToken = Effect.fn("LocalAuth.readOwnerToken")(function* () {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const bytes = yield* secrets.getOrCreateRandom(OWNER_TOKEN_SECRET_NAME, OWNER_TOKEN_BYTES);
  return base64UrlEncode(bytes);
});

export class LocalAuth extends Context.Service<
  LocalAuth,
  {
    readonly getDescriptor: () => Effect.Effect<ServerAuthDescriptor>;
    readonly getSessionState: (
      request: HttpServerRequest.HttpServerRequest,
    ) => Effect.Effect<LocalAuthSessionState>;
    readonly issueLaunchNonce: () => Effect.Effect<IssuedLaunchNonce>;
    readonly exchangeLaunchNonce: (nonce: string) => Effect.Effect<boolean>;
    readonly buildLaunchUrl: (baseUrl: string) => Effect.Effect<string>;
    readonly verifyOwnerToken: (candidate: string) => Effect.Effect<boolean>;
    readonly createSession: () => Effect.Effect<IssuedBrowserSession>;
    readonly revokeSessionToken: (sessionToken: string) => Effect.Effect<boolean>;
    readonly awaitSessionInvalidation: (
      session: Pick<LocalAuthSession, "sessionId" | "method">,
    ) => Effect.Effect<void>;
    readonly authenticateHttp: (
      request: HttpServerRequest.HttpServerRequest,
    ) => Effect.Effect<LocalAuthSession, LocalAuthCredentialError>;
    readonly authenticateWebSocket: (
      request: HttpServerRequest.HttpServerRequest,
    ) => Effect.Effect<LocalAuthSession, LocalAuthCredentialError>;
  }
>()("hobotnica/security/LocalAuth") {}

export const make = Effect.gen(function* () {
  const random = yield* SecureRandom.SecureRandom;
  const digest = yield* Digest.Digest;
  const environment = yield* Effect.serviceOption(ServerEnvironment.ServerEnvironment);
  const maybeConfig = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  const maybeHttpServer = yield* Effect.serviceOption(HttpServer.HttpServer);
  const boundPort =
    Option.isSome(maybeHttpServer) && NetAddress.isInetAddress(maybeHttpServer.value.address)
      ? maybeHttpServer.value.address.port
      : undefined;
  const configuredPort =
    Option.isSome(maybeConfig) && maybeConfig.value.port > 0 ? maybeConfig.value.port : undefined;
  const cookieName = sessionCookieName(boundPort ?? configuredPort);
  const environmentId: EnvironmentId | undefined = Option.isSome(environment)
    ? yield* environment.value.getEnvironmentId
    : undefined;
  const ownerToken = yield* readOwnerToken();

  const noncesRef = yield* SynchronizedRef.make<ReadonlyMap<string, number>>(new Map());
  const sessionsRef = yield* SynchronizedRef.make<ReadonlyMap<string, StoredSession>>(new Map());

  const hashToken = (token: string) =>
    digest
      .digest(Digest.sha256, new TextEncoder().encode(token))
      .pipe(Effect.map(bytesToHex), Effect.orDie);

  const issueLaunchNonce: LocalAuth["Service"]["issueLaunchNonce"] = Effect.fn(
    "LocalAuth.issueLaunchNonce",
  )(function* () {
    const nowMs = yield* Clock.currentTimeMillis;
    const expiresAtMs = nowMs + LAUNCH_NONCE_TTL_MS;
    const nonce = base64UrlEncode(yield* random.randomBytes(LAUNCH_NONCE_BYTES).pipe(Effect.orDie));
    yield* SynchronizedRef.update(noncesRef, (current) => {
      const next = new Map<string, number>();
      for (const [key, exp] of current) {
        if (exp > nowMs) next.set(key, exp);
      }
      while (next.size >= MAX_LAUNCH_NONCES) {
        const oldest = next.keys().next().value;
        if (oldest === undefined) break;
        next.delete(oldest);
      }
      next.set(nonce, expiresAtMs);
      return next;
    });
    return { nonce, expiresAt: DateTime.makeUnsafe(expiresAtMs) };
  });

  const exchangeLaunchNonce: LocalAuth["Service"]["exchangeLaunchNonce"] = Effect.fn(
    "LocalAuth.exchangeLaunchNonce",
  )(function* (rawNonce: string) {
    const candidate = rawNonce.trim();
    if (candidate.length === 0) return false;
    const nowMs = yield* Clock.currentTimeMillis;
    return yield* SynchronizedRef.modify(noncesRef, (current) => {
      const next = new Map<string, number>();
      let matched = false;
      for (const [storedNonce, exp] of current) {
        if (exp <= nowMs) continue;
        if (!matched && timingSafeEqualStrings(storedNonce, candidate)) {
          // Single-use: consume atomically so replay always fails.
          matched = true;
          continue;
        }
        next.set(storedNonce, exp);
      }
      return [matched, next] as const;
    });
  });

  const buildLaunchUrl: LocalAuth["Service"]["buildLaunchUrl"] = Effect.fn(
    "LocalAuth.buildLaunchUrl",
  )(function* (baseUrl: string) {
    const { nonce } = yield* issueLaunchNonce();
    const url = new URL(baseUrl);
    url.searchParams.delete("nonce");
    url.searchParams.delete("token");
    url.hash = new URLSearchParams([["nonce", nonce]]).toString();
    return url.toString();
  });

  const verifyOwnerToken: LocalAuth["Service"]["verifyOwnerToken"] = (candidate) =>
    Effect.sync(() => {
      const trimmed = candidate.trim();
      return trimmed.length > 0 && timingSafeEqualStrings(trimmed, ownerToken);
    });

  const createSession: LocalAuth["Service"]["createSession"] = Effect.fn("LocalAuth.createSession")(
    function* () {
      const nowMs = yield* Clock.currentTimeMillis;
      const expiresAtMs = nowMs + SESSION_TTL_MS;
      const expiresAt = DateTime.makeUnsafe(expiresAtMs);
      const sessionId = AuthSessionId.make(yield* random.uuidV4());
      const sessionToken = base64UrlEncode(
        yield* random.randomBytes(SESSION_TOKEN_BYTES).pipe(Effect.orDie),
      );
      const tokenHash = yield* hashToken(sessionToken);
      const invalidated = yield* Deferred.make<void>();
      const evicted: Array<Deferred.Deferred<void>> = [];

      yield* SynchronizedRef.update(sessionsRef, (current) => {
        const next = new Map<string, StoredSession>();
        for (const [key, session] of current) {
          if (session.expiresAtMs > nowMs) {
            next.set(key, session);
          } else {
            evicted.push(session.invalidated);
          }
        }
        while (next.size >= MAX_SESSIONS) {
          const oldestEntry = next.entries().next().value;
          if (oldestEntry === undefined) break;
          next.delete(oldestEntry[0]);
          evicted.push(oldestEntry[1].invalidated);
        }
        next.set(tokenHash, { sessionId, tokenHash, expiresAtMs, expiresAt, invalidated });
        return next;
      });

      for (const deferred of evicted) {
        yield* Deferred.succeed(deferred, undefined).pipe(Effect.ignore);
      }

      return { sessionId, sessionToken, expiresAt };
    },
  );

  const revokeSessionToken: LocalAuth["Service"]["revokeSessionToken"] = Effect.fn(
    "LocalAuth.revokeSessionToken",
  )(function* (sessionToken: string) {
    if (sessionToken.trim().length === 0) return false;
    const tokenHash = yield* hashToken(sessionToken);
    const removed = yield* SynchronizedRef.modify(sessionsRef, (current) => {
      const existing = current.get(tokenHash);
      if (existing === undefined) return [undefined, current] as const;
      const next = new Map(current);
      next.delete(tokenHash);
      return [existing, next] as const;
    });
    if (removed === undefined) return false;
    yield* Deferred.succeed(removed.invalidated, undefined).pipe(Effect.ignore);
    return true;
  });

  const awaitExpiry = Effect.fn("LocalAuth.awaitExpiry")(function* (expiresAtMs: number) {
    while (true) {
      const nowMs = yield* Clock.currentTimeMillis;
      const remainingMs = expiresAtMs - nowMs;
      if (remainingMs <= 0) return;
      yield* Effect.sleep(Duration.millis(Math.min(remainingMs, MAX_EXPIRY_SLEEP_CHUNK_MS)));
    }
  });

  const expireSessionIfStillPresent = Effect.fn("LocalAuth.expireSessionIfStillPresent")(function* (
    tokenHash: string,
  ) {
    const removed = yield* SynchronizedRef.modify(sessionsRef, (current) => {
      const existing = current.get(tokenHash);
      if (existing === undefined) return [undefined, current] as const;
      const next = new Map(current);
      next.delete(tokenHash);
      return [existing, next] as const;
    });
    if (removed !== undefined) {
      yield* Deferred.succeed(removed.invalidated, undefined).pipe(Effect.ignore);
    }
  });

  const awaitSessionInvalidation: LocalAuth["Service"]["awaitSessionInvalidation"] = Effect.fn(
    "LocalAuth.awaitSessionInvalidation",
  )(function* (session: Pick<LocalAuthSession, "sessionId" | "method">) {
    if (session.method !== "browser-session-cookie") {
      return yield* Effect.never;
    }

    const nowMs = yield* Clock.currentTimeMillis;
    const sessions = yield* SynchronizedRef.get(sessionsRef);
    let record: StoredSession | undefined;
    for (const candidate of sessions.values()) {
      if (candidate.sessionId === session.sessionId) {
        record = candidate;
        break;
      }
    }
    if (record === undefined) {
      return;
    }
    if (record.expiresAtMs <= nowMs) {
      yield* expireSessionIfStillPresent(record.tokenHash);
      return;
    }

    yield* Effect.raceFirst(
      Deferred.await(record.invalidated),
      awaitExpiry(record.expiresAtMs).pipe(
        Effect.andThen(expireSessionIfStillPresent(record.tokenHash)),
      ),
    );
  });

  const authenticateRequest = Effect.fn("LocalAuth.authenticateRequest")(function* (
    request: HttpServerRequest.HttpServerRequest,
  ) {
    const authorization = request.headers.authorization;
    if (authorization !== undefined) {
      const bearer = parseBearerToken(request);
      if (bearer !== undefined && timingSafeEqualStrings(bearer, ownerToken)) {
        return {
          sessionId: AuthSessionId.make("owner-token"),
          subject: "local-owner",
          method: "bearer-access-token",
          scopes: AuthAdministrativeClientScopes,
        } satisfies LocalAuthSession;
      }
      return yield* new LocalAuthCredentialError({ reason: "invalid_credential" });
    }

    const cookieToken = readSessionCookie(request, cookieName);
    if (cookieToken === undefined) {
      return yield* new LocalAuthCredentialError({ reason: "missing_credential" });
    }

    const tokenHash = yield* hashToken(cookieToken);
    const nowMs = yield* Clock.currentTimeMillis;
    type SessionLookup =
      | { readonly _tag: "missing" }
      | { readonly _tag: "expired"; readonly session: StoredSession }
      | { readonly _tag: "valid"; readonly session: StoredSession };
    const matched = yield* SynchronizedRef.modify(
      sessionsRef,
      (current): readonly [SessionLookup, ReadonlyMap<string, StoredSession>] => {
        const existing = current.get(tokenHash);
        if (existing === undefined) return [{ _tag: "missing" }, current];
        if (existing.expiresAtMs <= nowMs) {
          const next = new Map(current);
          next.delete(tokenHash);
          return [{ _tag: "expired", session: existing }, next];
        }
        return [{ _tag: "valid", session: existing }, current];
      },
    );

    if (matched._tag === "missing") {
      return yield* new LocalAuthCredentialError({ reason: "invalid_credential" });
    }
    if (matched._tag === "expired") {
      yield* Deferred.succeed(matched.session.invalidated, undefined).pipe(Effect.ignore);
      return yield* new LocalAuthCredentialError({ reason: "invalid_credential" });
    }

    return {
      sessionId: matched.session.sessionId,
      subject: "local-browser",
      method: "browser-session-cookie",
      scopes: AuthAdministrativeClientScopes,
      expiresAt: matched.session.expiresAt,
    } satisfies LocalAuthSession;
  });

  const getDescriptor: LocalAuth["Service"]["getDescriptor"] = () =>
    Effect.succeed({
      policy: "loopback-browser",
      bootstrapMethods: ["one-time-token"],
      sessionMethods: ["browser-session-cookie", "bearer-access-token"],
      sessionCookieName: cookieName,
    });

  const getSessionState: LocalAuth["Service"]["getSessionState"] = Effect.fn(
    "LocalAuth.getSessionState",
  )(function* (request: HttpServerRequest.HttpServerRequest) {
    const authenticated = yield* authenticateRequest(request).pipe(
      Effect.as(true),
      Effect.catchTags({ LocalAuthCredentialError: () => Effect.succeed(false) }),
    );
    return {
      authenticated,
      mode: "local",
      ...(environmentId === undefined ? {} : { environmentId }),
    } satisfies LocalAuthSessionState;
  });

  return LocalAuth.of({
    getDescriptor,
    getSessionState,
    issueLaunchNonce,
    exchangeLaunchNonce,
    buildLaunchUrl,
    verifyOwnerToken,
    createSession,
    revokeSessionToken,
    awaitSessionInvalidation,
    authenticateHttp: authenticateRequest,
    authenticateWebSocket: authenticateRequest,
  });
});

export const layer = Layer.effect(LocalAuth, make);
