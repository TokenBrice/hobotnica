import {
  AuthAdministrativeClientScopes,
  AuthSessionId,
  type AuthEnvironmentScope,
  type EnvironmentId,
  type LocalAuthSessionState,
  type ServerAuthDescriptor,
  type ServerAuthSessionMethod,
} from "@hobotnica/contracts";
import { assertNotStockT3Home } from "@hobotnica/shared/devHome";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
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
const MAX_SESSION_FILE_BYTES = 64n * 1024n;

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

export interface LocalAuthSession {
  readonly sessionId: AuthSessionId;
  readonly subject: "local-owner" | "local-browser";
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

const PersistedSessions = Schema.fromJsonString(
  Schema.Array(
    Schema.Struct({
      sessionId: AuthSessionId,
      tokenHash: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
      expiresAtMs: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 8.64e15 })),
    }),
  ).check(Schema.isMaxLength(MAX_SESSIONS)),
);
const decodePersistedSessions = Schema.decodeUnknownEffect(PersistedSessions);
const encodePersistedSessions = Schema.encodeEffect(PersistedSessions);

class SessionFileError extends Schema.TaggedError<SessionFileError>()("SessionFileError", {
  path: Schema.String,
  reason: Schema.String,
}) {
  override get message(): string {
    return `Refused the unsafe browser session file ${this.path}: ${this.reason}.`;
  }
}

/** Why the server must not trust this session file, or `undefined` when it may. */
const sessionFileDefect = (info: FileSystem.File.Info): string | undefined => {
  if (info.type !== "File") return `it is a ${info.type}, not a regular file`;
  const links = Option.getOrElse(info.nlink, () => 1n);
  if (links !== 1n) return `it has ${links} hard links`;
  const mode = info.mode & 0o777;
  if (mode !== 0o600) return `its mode is ${mode.toString(8).padStart(3, "0")}, not 600`;
  if (info.size > MAX_SESSION_FILE_BYTES) return `it holds ${info.size} bytes`;
  return undefined;
};

class LocalAuthSessionRevocationError extends Schema.TaggedError<LocalAuthSessionRevocationError>()(
  "LocalAuthSessionRevocationError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not durably revoke the browser session.";
  }
}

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
    readonly revokeSessionToken: (
      sessionToken: string,
    ) => Effect.Effect<boolean, LocalAuthSessionRevocationError>;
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

const make = Effect.gen(function* () {
  const random = yield* SecureRandom.SecureRandom;
  const digest = yield* Digest.Digest;
  const environment = yield* Effect.serviceOption(ServerEnvironment.ServerEnvironment);
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const maybeHttpServer = yield* Effect.serviceOption(HttpServer.HttpServer);
  const boundPort =
    Option.isSome(maybeHttpServer) && NetAddress.isInetAddress(maybeHttpServer.value.address)
      ? maybeHttpServer.value.address.port
      : undefined;
  const configuredPort = config.port > 0 ? config.port : undefined;
  const cookieName = sessionCookieName(boundPort ?? configuredPort);
  const environmentId: EnvironmentId | undefined = Option.isSome(environment)
    ? yield* environment.value.getEnvironmentId
    : undefined;
  const ownerToken = yield* readOwnerToken();

  const noncesRef = yield* SynchronizedRef.make<ReadonlyMap<string, number>>(new Map());
  const sessionsPath = path.join(config.secretsDir, "sessions.json");
  const pendingRevocations = new Set<string>();
  const processUid = yield* HostProcess.UserId;

  const syncSessionsDirectory = Effect.scoped(
    Effect.gen(function* () {
      const directory = yield* fs.open(config.secretsDir, { flag: "r" });
      yield* directory.sync;
    }),
  ).pipe(
    Effect.catchIf(
      ({ reason: { cause } }) =>
        Predicate.hasProperty(cause, "code") &&
        (cause.code === "EINVAL" || cause.code === "EISDIR" || cause.code === "EPERM"),
      () => Effect.void,
    ),
  );

  /**
   * Finds the session file, if any. One of ours that is unsafe is moved aside, because refusing it
   * would block browser login on every start. Its sessions are never trusted. Links, special files
   * and files of other users are refused.
   */
  const inspectSessionsFile = Effect.gen(function* () {
    yield* assertNotStockT3Home(sessionsPath);
    const info = yield* fs.lstat(sessionsPath).pipe(
      Effect.asSome,
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeedNone,
      ),
    );
    if (Option.isNone(info)) return info;
    const reason = sessionFileDefect(info.value);
    if (reason === undefined) return info;
    const owned = processUid === undefined || Option.contains(info.value.uid, processUid);
    if (info.value.type !== "File" || !owned) {
      return yield* new SessionFileError({
        path: sessionsPath,
        reason: owned ? reason : `${reason}, and another user owns it`,
      });
    }
    const rejectedPath = `${sessionsPath}.rejected-${yield* Clock.currentTimeMillis}`;
    yield* fs.rename(sessionsPath, rejectedPath);
    yield* syncSessionsDirectory;
    yield* Effect.logWarning(
      "Moved an unsafe browser session file aside. Its browser sessions must sign in again.",
      { path: sessionsPath, rejectedPath, reason },
    );
    return Option.none();
  });

  const persistSessions = (sessions: ReadonlyMap<string, StoredSession>) =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* inspectSessionsFile;
        const body = yield* encodePersistedSessions(
          Array.from(sessions.values(), ({ sessionId, tokenHash, expiresAtMs }) => ({
            sessionId,
            tokenHash,
            expiresAtMs,
          })),
        );
        const tempDir = yield* fs.makeTempDirectoryScoped({
          directory: config.secretsDir,
          prefix: ".sessions-",
        });
        const tempPath = path.join(tempDir, "sessions.json");
        yield* Effect.scoped(
          Effect.gen(function* () {
            const file = yield* fs.open(tempPath, { flag: "wx", mode: 0o600 });
            yield* fs.chmod(tempPath, 0o600);
            yield* file.writeAll(new TextEncoder().encode(body));
            yield* file.sync;
          }),
        );
        if (Array.from(pendingRevocations).some((hash) => sessions.has(hash))) return false;
        yield* fs.rename(tempPath, sessionsPath);
        yield* syncSessionsDirectory;
        return true;
      }),
    );

  const persistSessionUpdate = Effect.fn("LocalAuth.persistSessionUpdate")(function* (
    sessions: ReadonlyMap<string, StoredSession>,
  ) {
    const next = new Map(sessions);
    while (true) {
      const covered = [...pendingRevocations];
      for (const hash of covered) next.delete(hash);
      if (!(yield* persistSessions(next))) continue;
      // A revocation can arrive while rename or directory sync is in flight.
      if (Array.from(pendingRevocations).some((hash) => next.has(hash))) continue;
      for (const hash of covered) pendingRevocations.delete(hash);
      return next;
    }
  });

  const loadSessions = Effect.gen(function* () {
    const sessions = new Map<string, StoredSession>();
    const info = yield* inspectSessionsFile;
    if (Option.isNone(info)) return { sessions, needsPrune: false };
    const body = yield* fs.readFileString(sessionsPath);
    const decoded = yield* decodePersistedSessions(body).pipe(Effect.option);
    if (Option.isNone(decoded)) {
      yield* Effect.logWarning(
        "Could not decode the browser session file. Starting without sessions.",
      );
      return { sessions, needsPrune: false };
    }
    const records = decoded.value;
    const nowMs = yield* Clock.currentTimeMillis;
    for (const record of records) {
      if (record.expiresAtMs <= nowMs) continue;
      sessions.set(record.tokenHash, {
        ...record,
        expiresAt: DateTime.makeUnsafe(record.expiresAtMs),
        invalidated: yield* Deferred.make<void>(),
      });
    }
    return { sessions, needsPrune: sessions.size !== records.length };
  });
  const loaded = yield* loadSessions.pipe(
    Effect.tapError((error) =>
      Effect.logWarning("Could not load the browser session file.", {
        path: sessionsPath,
        reason: error.message,
      }),
    ),
    Effect.option,
  );
  let sessionStoreLoadFailed = Option.isNone(loaded);
  if (Option.isSome(loaded) && loaded.value.needsPrune) {
    yield* persistSessionUpdate(loaded.value.sessions).pipe(
      Effect.catch(() => Effect.logWarning("Could not prune the browser session file.")),
    );
  }
  const sessionsRef = yield* Ref.make<ReadonlyMap<string, StoredSession>>(
    Option.match(loaded, { onNone: () => new Map(), onSome: ({ sessions }) => sessions }),
  );
  const sessionWrites = yield* Semaphore.make(1);

  const publishSessions = Effect.fn("LocalAuth.publishSessions")(function* (
    sessions: ReadonlyMap<string, StoredSession>,
  ) {
    const invalidated = yield* Ref.modify(sessionsRef, (current) => {
      const next = new Map(sessions);
      for (const hash of pendingRevocations) next.delete(hash);
      return [[...current.values()].filter(({ tokenHash }) => !next.has(tokenHash)), next];
    });
    for (const session of invalidated) {
      yield* Deferred.succeed(session.invalidated, undefined);
    }
  });

  const reloadSessionStore = Effect.gen(function* () {
    if (!sessionStoreLoadFailed) return;
    const { sessions } = yield* loadSessions;
    yield* publishSessions(sessions);
    sessionStoreLoadFailed = false;
  });

  const hashToken = (token: string) =>
    digest.digest(Digest.sha256, new TextEncoder().encode(token)).pipe(
      Effect.map((bytes) => bytes.toHex()),
      Effect.orDie,
    );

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
      yield* Effect.gen(function* () {
        yield* reloadSessionStore;
        const current = yield* Ref.get(sessionsRef);
        const next = new Map(current);
        const writeTimeMs = yield* Clock.currentTimeMillis;
        for (const [key, session] of next) {
          if (session.expiresAtMs <= writeTimeMs) next.delete(key);
        }
        if (next.size >= MAX_SESSIONS) {
          const oldest = next.keys().next().value;
          if (oldest !== undefined) next.delete(oldest);
        }
        next.set(tokenHash, { sessionId, tokenHash, expiresAtMs, expiresAt, invalidated });
        yield* publishSessions(yield* persistSessionUpdate(next));
      }).pipe(
        Effect.catch(() => Effect.die(new Error("Could not persist browser sessions."))),
        Effect.uninterruptible,
        sessionWrites.withPermits(1),
      );

      return { sessionId, sessionToken, expiresAt };
    },
  );

  const revokeSessionToken: LocalAuth["Service"]["revokeSessionToken"] = Effect.fn(
    "LocalAuth.revokeSessionToken",
  )(function* (sessionToken: string) {
    if (sessionToken.trim().length === 0) return false;
    const tokenHash = yield* hashToken(sessionToken);
    return yield* Effect.gen(function* () {
      const session = yield* Ref.modify<
        ReadonlyMap<string, StoredSession>,
        StoredSession | false | undefined
      >(sessionsRef, (current) => {
        const session = current.get(tokenHash);
        if (
          session === undefined &&
          !sessionStoreLoadFailed &&
          !pendingRevocations.has(tokenHash)
        ) {
          return [false, current];
        }
        pendingRevocations.add(tokenHash);
        const next = new Map(current);
        next.delete(tokenHash);
        return [session, next];
      });
      if (session === false) return false;
      if (session !== undefined) yield* Deferred.succeed(session.invalidated, undefined);
      yield* Effect.gen(function* () {
        if (!pendingRevocations.has(tokenHash)) return;
        yield* reloadSessionStore;
        yield* persistSessionUpdate(yield* Ref.get(sessionsRef));
      }).pipe(
        Effect.mapError((cause) => new LocalAuthSessionRevocationError({ cause })),
        sessionWrites.withPermits(1),
      );
      return true;
    }).pipe(Effect.uninterruptible);
  });

  const awaitExpiry = Effect.fn("LocalAuth.awaitExpiry")(function* (expiresAtMs: number) {
    while (true) {
      const nowMs = yield* Clock.currentTimeMillis;
      const remainingMs = expiresAtMs - nowMs;
      if (remainingMs <= 0) return;
      yield* Effect.sleep(Duration.millis(Math.min(remainingMs, MAX_EXPIRY_SLEEP_CHUNK_MS)));
    }
  });

  const expireSessionIfStillPresent = Effect.fn("LocalAuth.expireSessionIfStillPresent")(
    function* (tokenHash: string) {
      const current = yield* Ref.get(sessionsRef);
      if (!current.has(tokenHash)) return;
      const next = new Map(current);
      next.delete(tokenHash);
      yield* publishSessions(next);
    },
    Effect.uninterruptible,
    sessionWrites.withPermits(1),
  );

  const awaitSessionInvalidation: LocalAuth["Service"]["awaitSessionInvalidation"] = Effect.fn(
    "LocalAuth.awaitSessionInvalidation",
  )(function* (session: Pick<LocalAuthSession, "sessionId" | "method">) {
    if (session.method !== "browser-session-cookie") {
      return yield* Effect.never;
    }

    const nowMs = yield* Clock.currentTimeMillis;
    const sessions = yield* Ref.get(sessionsRef);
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
    const matched = (yield* Ref.get(sessionsRef)).get(tokenHash);
    if (matched === undefined) {
      return yield* new LocalAuthCredentialError({ reason: "invalid_credential" });
    }
    if (matched.expiresAtMs <= nowMs) {
      yield* expireSessionIfStillPresent(tokenHash);
      return yield* new LocalAuthCredentialError({ reason: "invalid_credential" });
    }

    return {
      sessionId: matched.sessionId,
      subject: "local-browser",
      method: "browser-session-cookie",
      scopes: AuthAdministrativeClientScopes,
      expiresAt: matched.expiresAt,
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
