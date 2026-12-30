import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { layer as nodeCryptoLayer } from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  AuthSessionId,
  EnvironmentHttpApi,
  EnvironmentId,
  ORCHESTRATION_PROTOCOL_HEADER,
  ORCHESTRATION_PROTOCOL_VERSION_TEXT,
} from "@hobotnica/contracts";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as TestClock from "effect/testing/TestClock";
import { HttpBody, HttpClient, HttpRouter, HttpServer, HttpServerRequest } from "effect/http";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as NetAddress from "effect/net/NetAddress";
import { vi } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as LocalAuth from "./LocalAuth.ts";
import * as LocalAuthHttp from "./localAuthHttp.ts";
import * as LoopbackGuard from "./LoopbackGuard.ts";
import * as ServerSecretStore from "./ServerSecretStore.ts";
import { SESSION_COOKIE_NAME, sessionCookieName } from "./utils.ts";

vi.mock("node:os", async (importOriginal) => ({
  ...(await importOriginal<typeof NodeOS>()),
  release: vi.fn(() => "6.8.0-generic"),
}));

class LocalAuthTestApi extends HttpApi.make("environment")
  .add(EnvironmentHttpApi.groups.auth)
  .add(EnvironmentHttpApi.groups.orchestration) {}

const readShell = (http: HttpClient.HttpClient, headers?: Readonly<Record<string, string>>) =>
  http.get("/api/orchestration/shell", {
    headers: { ...headers, [ORCHESTRATION_PROTOCOL_HEADER]: ORCHESTRATION_PROTOCOL_VERSION_TEXT },
  });

const layerTestShell = HttpApiBuilder.group(LocalAuthTestApi, "orchestration", (handlers) =>
  handlers
    .handle("shellSnapshot", () =>
      Effect.succeed({
        schemaVersion: 1,
        snapshotSequence: 0,
        projects: [],
        threads: [],
        archivedThreads: [],
      }),
    )
    .handle("threadSnapshot", () => Effect.die("unused"))
    .handle("threadBoundedSnapshot", () => Effect.die("unused"))
    .handle("threadHistoryPage", () => Effect.die("unused")),
);

const environmentId = EnvironmentId.make("env-local-auth-test");

const makeAuthTestLayer = (baseDir: string, fileSystem?: FileSystem.FileSystem) => {
  const layerConfig = ServerConfig.layerTest(process.cwd(), baseDir).pipe(
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, nodeCryptoLayer)),
  );
  const layerSecrets = ServerSecretStore.layer.pipe(Layer.provideMerge(layerConfig));
  const layerEnv = Layer.mock(ServerEnvironment.ServerEnvironment)({
    getEnvironmentId: Effect.succeed(environmentId),
  });
  const layerAuth =
    fileSystem === undefined
      ? LocalAuth.layer
      : LocalAuth.layer.pipe(Layer.provide(Layer.succeed(FileSystem.FileSystem, fileSystem)));
  return layerAuth.pipe(Layer.provideMerge(layerSecrets), Layer.provide(layerEnv));
};

const makeServedHttpLayer = (baseDir: string, fileSystem?: FileSystem.FileSystem) => {
  const layerAuth = makeAuthTestLayer(baseDir, fileSystem);
  const layerRoutes = HttpApiBuilder.layer(LocalAuthTestApi).pipe(
    Layer.provide(LocalAuthHttp.layer),
    Layer.provide(layerTestShell),
    Layer.provide(LocalAuthHttp.layerAuthenticatedAuth),
    Layer.provide(LoopbackGuard.layer),
  );
  return HttpRouter.serve(layerRoutes, { disableListenLog: true, disableLogger: true }).pipe(
    Layer.provideMerge(layerAuth),
    Layer.provideMerge(NodeHttpServer.layerTest),
  );
};

describe("LocalAuth", () => {
  it.effect("persists only session digests and keeps revocation and expiry across restarts", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "hobotnica-auth-restart-" });
        const restart = () => LocalAuth.LocalAuth.pipe(Effect.provide(makeAuthTestLayer(baseDir)));
        const localAuth = yield* restart();
        const request = (cookieName: string, token: string) =>
          HttpServerRequest.fromWeb(
            new Request("http://127.0.0.1/api/auth/session", {
              headers: { cookie: `${cookieName}=${token}` },
            }),
          );
        const { sessionCookieName: cookieName } = yield* localAuth.getDescriptor();
        const [session, revoke] = yield* Effect.all(
          [localAuth.createSession(), localAuth.createSession()],
          { concurrency: "unbounded" },
        );
        const sessionsPath = NodePath.join(baseDir, "userdata", "secrets", "sessions.json");
        const body = yield* fs.readFileString(sessionsPath);
        const stat = NodeFS.statSync(sessionsPath);
        expect(stat.mode & 0o777).toBe(0o600);
        for (const { sessionToken } of [session, revoke]) {
          expect(body).not.toContain(sessionToken);
          expect(body).toContain(
            NodeCrypto.createHash("sha256").update(sessionToken).digest("hex"),
          );
        }

        const reloaded = yield* restart();
        const activeRequest = request(cookieName, session.sessionToken);
        const revokedRequest = request(cookieName, revoke.sessionToken);
        expect((yield* reloaded.authenticateHttp(activeRequest)).sessionId).toBe(session.sessionId);
        expect((yield* reloaded.authenticateHttp(revokedRequest)).sessionId).toBe(revoke.sessionId);
        expect(yield* reloaded.revokeSessionToken(revoke.sessionToken)).toBe(true);
        expect(NodeFS.statSync(sessionsPath).ino).not.toBe(stat.ino);

        const afterRevoke = yield* restart();
        expect((yield* afterRevoke.getSessionState(revokedRequest)).authenticated).toBe(false);
        expect((yield* afterRevoke.getSessionState(activeRequest)).authenticated).toBe(true);

        yield* TestClock.adjust("30 days");
        const afterExpiry = yield* restart();
        expect((yield* afterExpiry.getSessionState(activeRequest)).authenticated).toBe(false);
        expect(JSON.parse(yield* fs.readFileString(sessionsPath))).toEqual([]);

        yield* fs.writeFileString(sessionsPath, "corrupt JSON");
        const afterCorruption = yield* restart();
        expect((yield* afterCorruption.getSessionState(activeRequest)).authenticated).toBe(false);
        const replacement = yield* afterCorruption.createSession();
        const repaired = yield* restart();
        expect(
          (yield* repaired.getSessionState(request(cookieName, replacement.sessionToken)))
            .authenticated,
        ).toBe(true);
      }),
    ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, nodeCryptoLayer))),
  );

  it.effect("keeps browsers signed in when stored sessions carry legacy scopes", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "hobotnica-auth-legacy-" });
      const sessionsPath = NodePath.join(baseDir, "userdata", "secrets", "sessions.json");
      const restart = () => LocalAuth.LocalAuth.pipe(Effect.provide(makeAuthTestLayer(baseDir)));
      const initial = yield* restart();
      const { sessionCookieName: name } = yield* initial.getDescriptor();
      const { sessionId, sessionToken } = yield* initial.createSession();
      const stored = JSON.parse(yield* fs.readFileString(sessionsPath)) as ReadonlyArray<object>;
      yield* fs.writeFileString(
        sessionsPath,
        JSON.stringify(
          stored.map((record) => ({ ...record, scopes: ["orchestration:read", "retired:scope"] })),
        ),
      );

      const session = yield* (yield* restart()).authenticateHttp(
        HttpServerRequest.fromWeb(
          new Request("http://127.0.0.1/api/auth/session", {
            headers: { cookie: `${name}=${sessionToken}` },
          }),
        ),
      );
      expect(session).toMatchObject({ sessionId, subject: "local-browser" });
      expect(session).not.toHaveProperty("scopes");
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, nodeCryptoLayer))),
  );

  it.effect.each(["mode 644", "mode 400", "hard link", "oversized"] as const)(
    "moves an unsafe session file aside so login keeps working across restarts: %s",
    (defect) => {
      const warnings: Array<unknown> = [];
      const logger = Logger.make(({ message }) => void warnings.push(message));
      return Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "hobotnica-auth-unsafe-" });
        const secretsDir = NodePath.join(baseDir, "userdata", "secrets");
        const sessionsPath = NodePath.join(secretsDir, "sessions.json");
        const restart = () => LocalAuth.LocalAuth.pipe(Effect.provide(makeAuthTestLayer(baseDir)));
        const initial = yield* restart();
        const { sessionCookieName: name } = yield* initial.getDescriptor();
        const authenticated = (auth: LocalAuth.LocalAuth["Service"], token: string) =>
          auth
            .getSessionState(
              HttpServerRequest.fromWeb(
                new Request("http://127.0.0.1/api/auth/session", {
                  headers: { cookie: `${name}=${token}` },
                }),
              ),
            )
            .pipe(Effect.map((state) => state.authenticated));
        const untrusted = yield* initial.createSession();
        if (defect === "mode 644") NodeFS.chmodSync(sessionsPath, 0o644);
        else if (defect === "mode 400") NodeFS.chmodSync(sessionsPath, 0o400);
        else if (defect === "hard link") {
          NodeFS.linkSync(sessionsPath, NodePath.join(baseDir, "other-name"));
        } else NodeFS.appendFileSync(sessionsPath, " ".repeat(64 * 1024));
        const rejected = yield* fs.readFileString(sessionsPath);

        const booted = yield* restart();
        expect(yield* authenticated(booted, untrusted.sessionToken)).toBe(false);
        const login = yield* booted.createSession();
        const rebooted = yield* restart();
        expect(yield* authenticated(rebooted, login.sessionToken)).toBe(true);
        expect(yield* authenticated(rebooted, untrusted.sessionToken)).toBe(false);

        const aside = (yield* fs.readDirectory(secretsDir)).filter((file) =>
          file.startsWith("sessions.json.rejected-"),
        );
        expect(aside).toHaveLength(1);
        expect(yield* fs.readFileString(NodePath.join(secretsDir, aside[0]!))).toBe(rejected);
        expect(JSON.stringify(warnings)).toContain(sessionsPath);
        expect(JSON.stringify(warnings)).toMatch(/its mode is|hard links|it holds/);
        expect(JSON.stringify(warnings)).not.toContain(untrusted.sessionToken);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            nodeCryptoLayer,
            Logger.layer([logger], { mergeWithExisting: false }),
          ),
        ),
      );
    },
  );

  it.effect.each(["symlink", "directory", "another owner"] as const)(
    "leaves a session file it does not own in place and refuses to write over it: %s",
    (kind) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "hobotnica-auth-foreign-" });
        const secretsDir = NodePath.join(baseDir, "userdata", "secrets");
        const sessionsPath = NodePath.join(secretsDir, "sessions.json");
        const target = NodePath.join(baseDir, "target.json");
        yield* LocalAuth.LocalAuth.pipe(Effect.provide(makeAuthTestLayer(baseDir)));
        NodeFS.writeFileSync(target, "[]", { mode: 0o600 });
        if (kind === "symlink") NodeFS.symlinkSync(target, sessionsPath);
        else if (kind === "directory") NodeFS.mkdirSync(sessionsPath);
        else {
          NodeFS.writeFileSync(sessionsPath, "[]");
          NodeFS.chmodSync(sessionsPath, 0o644);
        }
        const booted = yield* LocalAuth.LocalAuth.pipe(
          Effect.provide(
            makeAuthTestLayer(baseDir, {
              ...fs,
              lstat: (path) =>
                fs
                  .lstat(path)
                  .pipe(
                    Effect.map((info) =>
                      kind === "another owner" && path === sessionsPath
                        ? { ...info, uid: Option.some(4_294_967_294) }
                        : info,
                    ),
                  ),
            }),
          ),
        );
        expect(Exit.isFailure(yield* Effect.exit(booted.createSession()))).toBe(true);
        expect(NodeFS.readdirSync(secretsDir).filter((file) => file.includes("rejected"))).toEqual(
          [],
        );
        expect(NodeFS.lstatSync(sessionsPath).isSymbolicLink()).toBe(kind === "symlink");
        expect(NodeFS.readFileSync(target, "utf8")).toBe("[]");
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, nodeCryptoLayer))),
  );

  it.effect(
    "invalidates before the disk write and retries failed revocations without losing other sessions",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({
          prefix: "hobotnica-auth-write-error-",
        });
        const sessionsPath = NodePath.join(baseDir, "userdata", "secrets", "sessions.json");
        const ioError = (method: string) =>
          Effect.fail(PlatformError.systemError({ _tag: "Unknown", module: "FileSystem", method }));
        const writing = yield* Deferred.make<void>();
        const failRename = yield* Deferred.make<void>();
        let failWrite = false;
        const localAuth = yield* LocalAuth.LocalAuth.pipe(
          Effect.provide(
            makeAuthTestLayer(baseDir, {
              ...fs,
              rename: (source, destination) =>
                failWrite && destination === sessionsPath
                  ? Deferred.succeed(writing, undefined).pipe(
                      Effect.andThen(Deferred.await(failRename)),
                      Effect.andThen(ioError("rename")),
                    )
                  : fs.rename(source, destination),
            }),
          ),
        );
        const { sessionToken } = yield* localAuth.createSession();
        const other = yield* localAuth.createSession();
        const persistedBefore = yield* fs.readFileString(sessionsPath);
        const { sessionCookieName: cookieName } = yield* localAuth.getDescriptor();
        const requestFor = (token: string) =>
          HttpServerRequest.fromWeb(
            new Request("http://127.0.0.1/api/auth/session", {
              headers: { cookie: `${cookieName}=${token}` },
            }),
          );
        const request = requestFor(sessionToken);
        const otherRequest = requestFor(other.sessionToken);
        const session = yield* localAuth.authenticateHttp(request);
        const watcher = yield* Effect.forkChild(localAuth.awaitSessionInvalidation(session), {
          startImmediately: true,
        });
        failWrite = true;
        const revoking = yield* localAuth
          .revokeSessionToken(sessionToken)
          .pipe(Effect.flip, Effect.forkChild);
        yield* Deferred.await(writing);
        const states = yield* Effect.all([
          localAuth.getSessionState(request),
          localAuth.getSessionState(otherRequest),
        ]).pipe(Effect.ensuring(Deferred.succeed(failRename, undefined)));
        expect(states.map((state) => state.authenticated)).toEqual([false, true]);
        yield* Fiber.join(watcher);
        expect((yield* Fiber.join(revoking))._tag).toBe("LocalAuthSessionRevocationError");
        expect(yield* fs.readFileString(sessionsPath)).toBe(persistedBefore);

        failWrite = false;
        expect(yield* localAuth.revokeSessionToken(sessionToken)).toBe(true);
        const reloaded = yield* LocalAuth.LocalAuth.pipe(
          Effect.provide(makeAuthTestLayer(baseDir)),
        );
        expect((yield* reloaded.getSessionState(request)).authenticated).toBe(false);
        expect((yield* reloaded.getSessionState(otherRequest)).authenticated).toBe(true);
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, nodeCryptoLayer))),
  );

  it.effect(
    "retries logout after a startup read failure and clears the cookie only after durable revocation",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "hobotnica-auth-load-error-" });
        const sessionsPath = NodePath.join(baseDir, "userdata", "secrets", "sessions.json");
        const restart = () => LocalAuth.LocalAuth.pipe(Effect.provide(makeAuthTestLayer(baseDir)));
        const initial = yield* restart();
        const revoked = yield* initial.createSession();
        const retained = yield* initial.createSession();
        const before = yield* fs.readFileString(sessionsPath);
        let readFails = true;
        let failedReads = 0;
        yield* Effect.gen(function* () {
          const server = yield* HttpServer.HttpServer;
          if (!NetAddress.isInetAddress(server.address)) throw new Error("Expected TCP server");
          const origin = `http://127.0.0.1:${server.address.port}`;
          const http = yield* HttpClient.HttpClient;
          const auth = yield* LocalAuth.LocalAuth;
          const { sessionCookieName: name } = yield* auth.getDescriptor();
          const headers = { origin, cookie: `${name}=${revoked.sessionToken}` };
          const logout = () => http.del("/api/auth/session", { headers });
          expect(failedReads).toBe(1);

          const failed = yield* logout();
          expect(failed.status).toBe(500);
          expect(failed.headers["set-cookie"]).toBeUndefined();
          expect(failedReads).toBe(2);
          expect((yield* readShell(http, headers)).status).toBe(401);
          expect(yield* fs.readFileString(sessionsPath)).toBe(before);

          readFails = false;
          const recovered = yield* logout();
          expect(recovered.status).toBe(200);
          expect(recovered.headers["set-cookie"]).toContain(`${name}=;`);
          expect(recovered.headers["set-cookie"]).toMatch(/Max-Age=0/i);
        }).pipe(
          Effect.provide(
            makeServedHttpLayer(baseDir, {
              ...fs,
              readFileString: (file, encoding) =>
                file === sessionsPath && readFails
                  ? Effect.sync(() => {
                      failedReads += 1;
                    }).pipe(
                      Effect.andThen(
                        Effect.fail(
                          PlatformError.systemError({
                            _tag: "Unknown",
                            module: "FileSystem",
                            method: "readFileString",
                          }),
                        ),
                      ),
                    )
                  : fs.readFileString(file, encoding),
            }),
          ),
        );

        const reloaded = yield* restart();
        const { sessionCookieName: name } = yield* reloaded.getDescriptor();
        for (const [session, authenticated] of [
          [revoked, false],
          [retained, true],
        ] as const) {
          const request = HttpServerRequest.fromWeb(
            new Request("http://127.0.0.1/api/auth/session", {
              headers: { cookie: `${name}=${session.sessionToken}` },
            }),
          );
          expect((yield* reloaded.getSessionState(request)).authenticated).toBe(authenticated);
        }
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, nodeCryptoLayer))),
  );

  it.effect(
    "invalidates a session while a login is blocked in fsync and excludes it from the login snapshot",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({
          prefix: "hobotnica-auth-stalled-login-",
        });
        const syncing = yield* Deferred.make<void>();
        const releaseSync = yield* Deferred.make<void>();
        const committed: string[] = [];
        let blockLogin = false;
        const localAuth = yield* LocalAuth.LocalAuth.pipe(
          Effect.provide(
            makeAuthTestLayer(baseDir, {
              ...fs,
              open: (path, options) =>
                fs.open(path, options).pipe(
                  Effect.map((file) =>
                    blockLogin && options?.flag === "wx"
                      ? Object.defineProperty(file, "sync", {
                          value: Deferred.succeed(syncing, undefined).pipe(
                            Effect.andThen(Deferred.await(releaseSync)),
                            Effect.andThen(file.sync),
                          ),
                        })
                      : file,
                  ),
                ),
              rename: (from, to) =>
                fs.readFileString(from).pipe(
                  Effect.tap((body) =>
                    Effect.sync(() => {
                      committed.push(body);
                    }),
                  ),
                  Effect.andThen(fs.rename(from, to)),
                ),
            }),
          ),
        );
        const revoked = yield* localAuth.createSession();
        const { sessionCookieName: name } = yield* localAuth.getDescriptor();
        const request = HttpServerRequest.fromWeb(
          new Request("http://127.0.0.1/api/auth/session", {
            headers: { cookie: `${name}=${revoked.sessionToken}` },
          }),
        );
        const session = yield* localAuth.authenticateHttp(request);
        const watcher = yield* Effect.forkChild(localAuth.awaitSessionInvalidation(session), {
          startImmediately: true,
        });
        blockLogin = true;
        yield* Effect.gen(function* () {
          const login = yield* Effect.forkChild(localAuth.createSession());
          yield* Deferred.await(syncing);
          const logout = yield* Effect.forkChild(
            localAuth.revokeSessionToken(revoked.sessionToken),
          );
          yield* Fiber.join(watcher);
          expect((yield* localAuth.getSessionState(request)).authenticated).toBe(false);
          expect(login.pollUnsafe()).toBeUndefined();
          yield* Deferred.succeed(releaseSync, undefined);
          yield* Fiber.join(login);
          expect(yield* Fiber.join(logout)).toBe(true);
          expect((yield* localAuth.getSessionState(request)).authenticated).toBe(false);
          expect(committed.length).toBeGreaterThan(1);
          for (const body of committed.slice(1)) expect(body).not.toContain(revoked.sessionId);
        }).pipe(Effect.ensuring(Deferred.succeed(releaseSync, undefined)));
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, nodeCryptoLayer))),
  );

  it.effect(
    "persists a durable owner token in secrets/ with 0600 permissions and never in process.env",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "hobotnica-local-auth-" });
          const token1 = yield* LocalAuth.readOwnerToken().pipe(
            Effect.provide(makeAuthTestLayer(baseDir)),
          );
          const token2 = yield* LocalAuth.readOwnerToken().pipe(
            Effect.provide(makeAuthTestLayer(baseDir)),
          );

          expect(token1.length).toBeGreaterThanOrEqual(40);
          expect(token2).toBe(token1);

          const secretPath = NodePath.join(
            baseDir,
            "userdata",
            "secrets",
            `${LocalAuth.OWNER_TOKEN_SECRET_NAME}.bin`,
          );
          const stat = NodeFS.statSync(secretPath);
          expect(stat.mode & 0o777).toBe(0o600);

          for (const [key, value] of Object.entries(process.env)) {
            expect(value, `env var ${key} must not hold the owner token`).not.toContain(token1);
          }

          const localAuth = yield* LocalAuth.LocalAuth.pipe(
            Effect.provide(makeAuthTestLayer(baseDir)),
          );
          expect(yield* localAuth.verifyOwnerToken(token1)).toBe(true);
          expect(yield* localAuth.verifyOwnerToken("wrong-token")).toBe(false);
        }),
      ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, nodeCryptoLayer))),
  );

  it.effect("puts single-use launch nonces in the URL fragment, never in query parameters", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "hobotnica-launch-url-" });
        const localAuth = yield* LocalAuth.LocalAuth.pipe(
          Effect.provide(makeAuthTestLayer(baseDir)),
        );

        const launchUrl = yield* localAuth.buildLaunchUrl("http://127.0.0.1:3873/?nonce=old");
        const parsed = new URL(launchUrl);
        expect(parsed.searchParams.get("nonce")).toBeNull();
        expect(parsed.search).toBe("");
        const nonce = new URLSearchParams(parsed.hash.slice(1)).get("nonce");
        expect(nonce).toBeTruthy();

        expect(yield* localAuth.exchangeLaunchNonce(nonce!)).toBe(true);
        expect(yield* localAuth.exchangeLaunchNonce(nonce!)).toBe(false);
      }),
    ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, nodeCryptoLayer))),
  );

  it.effect.each([
    { uid: (HostProcess.UserId.defaultValue() ?? 0) + 1, allow: false, status: 403 },
    { uid: undefined, allow: false, status: 403 },
    { uid: undefined, allow: true, status: 200 },
    { uid: undefined, allow: false, status: 200, env: { WSL_DISTRO_NAME: "Ubuntu" } },
    { uid: undefined, allow: false, status: 200, env: { WSL_INTEROP: "/run/WSL/1_interop" } },
    { uid: undefined, allow: false, status: 200, release: "5.15.0-microsoft-standard" },
    { uid: undefined, allow: false, status: 200, release: "6.6.0-WSL2" },
  ])(
    "checks the Linux TCP peer before creating a session ($uid, allow=$allow, $env, $release)",
    ({ uid, allow, status, env = {}, release = "6.8.0-generic" }) =>
      Effect.gen(function* () {
        vi.mocked(NodeOS.release).mockReturnValue(release);
        yield* Effect.addFinalizer(() => Effect.sync(() => vi.mocked(NodeOS.release).mockReset()));
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped();
        yield* Effect.gen(function* () {
          const auth = yield* LocalAuth.LocalAuth;
          const http = yield* HttpClient.HttpClient;
          const { nonce } = yield* auth.issueLaunchNonce();
          for (const payload of [{ nonce }, { token: yield* LocalAuth.readOwnerToken() }]) {
            const response = yield* http.post("/api/auth/session", {
              body: HttpBody.jsonUnsafe(payload),
            });
            expect(response.status).toBe(status);
            if (status === 403) expect(response.headers["set-cookie"]).toBeUndefined();
          }
          expect(yield* auth.exchangeLaunchNonce(nonce)).toBe(status === 403);
        }).pipe(
          Effect.provide(makeServedHttpLayer(baseDir)),
          Effect.provideService(HostProcess.UserId, uid),
          Effect.provideService(HostProcess.Environment, env),
          Effect.provideService(HostProcess.Platform, "linux"),
          Effect.provide(
            ConfigProvider.layer(
              ConfigProvider.fromEnv({
                env: { HOBOTNICA_ALLOW_NON_LOOPBACK: allow ? "1" : "0" },
              }),
            ),
          ),
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "exchanges single-use nonces atomically, mints independent HttpOnly SameSite=Strict session cookies, and enforces bearer/cookie auth over HTTP",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "hobotnica-auth-http-" });
          const sessionsPath = NodePath.join(baseDir, "userdata", "secrets", "sessions.json");
          let failLogoutWrite = false;

          yield* Effect.gen(function* () {
            const server = yield* HttpServer.HttpServer;
            if (!NetAddress.isInetAddress(server.address)) {
              throw new Error("Expected TCP server address");
            }
            const port = server.address.port;
            const expectedCookieName = sessionCookieName(port);
            const origin = `http://127.0.0.1:${port}`;
            const httpClient = yield* HttpClient.HttpClient;
            const localAuth = yield* LocalAuth.LocalAuth;
            const ownerToken = yield* LocalAuth.readOwnerToken();
            expect((yield* localAuth.getDescriptor()).sessionCookieName).toBe(expectedCookieName);

            // 1. Unauthenticated session state returns 200 { authenticated: false, mode: "local" } without leaking secrets.
            const unauthSession = yield* httpClient.get("/api/auth/session");
            expect(unauthSession.status).toBe(200);
            const unauthBody = (yield* unauthSession.json) as Record<string, unknown>;
            expect(unauthBody).toEqual({
              authenticated: false,
              mode: "local",
              environmentId,
            });
            expect(JSON.stringify(unauthBody)).not.toContain(ownerToken);

            // 2. Protected route without credentials or with invalid credentials returns 401.
            expect((yield* readShell(httpClient)).status).toBe(401);
            expect(
              (yield* readShell(httpClient, { authorization: "Bearer wrong-owner-token" })).status,
            ).toBe(401);
            expect(
              (yield* readShell(httpClient, { cookie: `${SESSION_COOKIE_NAME}=forged-session` }))
                .status,
            ).toBe(401);

            for (const route of ["", "/bounded", "/history?cursor=any"]) {
              const denied = yield* httpClient.get(`/api/orchestration/threads/any${route}`, {
                headers: { [ORCHESTRATION_PROTOCOL_HEADER]: ORCHESTRATION_PROTOCOL_VERSION_TEXT },
              });
              expect(denied.status).toBe(401);
            }

            // 3. Bearer owner token authenticates both /api/auth/session and protected routes.
            const bearerSession = yield* httpClient.get("/api/auth/session", {
              headers: { authorization: `Bearer ${ownerToken}` },
            });
            expect(bearerSession.status).toBe(200);
            expect(yield* bearerSession.json).toEqual({
              authenticated: true,
              mode: "local",
              environmentId,
            });
            expect(
              (yield* readShell(httpClient, { authorization: `Bearer ${ownerToken}` })).status,
            ).toBe(200);

            // 4. Single-use launch nonce succeeds once even under concurrent exchange and fails on replay.
            const { nonce } = yield* localAuth.issueLaunchNonce();
            const postNonce = () =>
              httpClient.post("/api/auth/session", {
                headers: { origin },
                body: HttpBody.jsonUnsafe({ nonce }),
              });
            const [first, second] = yield* Effect.all([postNonce(), postNonce()], {
              concurrency: "unbounded",
            });
            const statuses = [first.status, second.status].toSorted((a, b) => a - b);
            expect(statuses).toEqual([200, 401]);

            const winner = first.status === 200 ? first : second;
            const setCookie = winner.headers["set-cookie"];
            expect(setCookie).toBeDefined();
            expect(setCookie).toContain(`${expectedCookieName}=`);
            expect(setCookie).toMatch(/HttpOnly/i);
            expect(setCookie).toMatch(/SameSite=Strict/i);
            expect(setCookie).toMatch(/Path=\//i);

            const cookiePair = setCookie!.split(";", 1)[0]!;
            const sessionToken = cookiePair.slice(`${expectedCookieName}=`.length);
            expect(sessionToken.length).toBeGreaterThanOrEqual(40);
            expect(sessionToken).not.toBe(ownerToken);

            // Cookies scoped to another port or without port suffix do not authenticate this port.
            expect(
              (yield* readShell(httpClient, { cookie: `${SESSION_COOKIE_NAME}=${sessionToken}` }))
                .status,
            ).toBe(401);
            expect(
              (yield* readShell(httpClient, {
                cookie: `${sessionCookieName(port === 65535 ? 65534 : port + 1)}=${sessionToken}`,
              })).status,
            ).toBe(401);

            // Replay fails.
            expect((yield* postNonce()).status).toBe(401);

            // 5. Independent browser session cookie authenticates subsequent requests.
            const authedByCookie = yield* httpClient.get("/api/auth/session", {
              headers: { cookie: cookiePair },
            });
            expect(authedByCookie.status).toBe(200);
            expect(yield* authedByCookie.json).toEqual({
              authenticated: true,
              mode: "local",
              environmentId,
            });
            expect((yield* readShell(httpClient, { cookie: cookiePair })).status).toBe(200);

            // 5b. POST /api/auth/launch-nonce requires owner bearer ONLY (never cookies or unauth).
            expect((yield* httpClient.post("/api/auth/launch-nonce")).status).toBe(401);
            expect(
              (yield* httpClient.post("/api/auth/launch-nonce", {
                headers: { authorization: "Bearer wrong-owner-token" },
              })).status,
            ).toBe(401);
            expect(
              (yield* httpClient.post("/api/auth/launch-nonce", {
                headers: { origin, cookie: cookiePair },
              })).status,
            ).toBe(401);
            const mintedRes = yield* httpClient.post("/api/auth/launch-nonce", {
              headers: { authorization: `Bearer ${ownerToken}` },
            });
            expect(mintedRes.status).toBe(200);
            expect(mintedRes.headers["cache-control"]).toContain("no-store");
            const minted = (yield* mintedRes.json) as {
              readonly nonce: string;
              readonly launchUrl: string;
            };
            expect(minted.nonce.length).toBeGreaterThanOrEqual(40);
            expect(minted.launchUrl).toBe(`${origin}/#nonce=${minted.nonce}`);
            const exchangeMinted = yield* httpClient.post("/api/auth/session", {
              headers: { origin },
              body: HttpBody.jsonUnsafe({ nonce: minted.nonce }),
            });
            expect(exchangeMinted.status).toBe(200);

            // 6. DELETE /api/auth/session revokes the session and expires the cookie.
            const deleteSession = () =>
              httpClient.del("/api/auth/session", {
                headers: { origin, cookie: cookiePair },
              });
            failLogoutWrite = true;
            const failedLogout = yield* deleteSession();
            expect(failedLogout.status).toBe(500);
            expect(failedLogout.headers["set-cookie"]).toBeUndefined();
            expect((yield* readShell(httpClient, { cookie: cookiePair })).status).toBe(401);
            const otherCookie = exchangeMinted.headers["set-cookie"]!.split(";", 1)[0]!;
            expect((yield* readShell(httpClient, { cookie: otherCookie })).status).toBe(200);

            failLogoutWrite = false;
            const logout = yield* deleteSession();
            expect(logout.status).toBe(200);
            expect(logout.headers["set-cookie"]).toContain(`${expectedCookieName}=;`);
            expect(logout.headers["set-cookie"]).toMatch(/Max-Age=0/i);
            expect((yield* readShell(httpClient, { cookie: cookiePair })).status).toBe(401);

            // 7. POST /api/auth/session also accepts owner token directly and rejects wrong token with 401.
            expect(
              (yield* httpClient.post("/api/auth/session", {
                headers: { origin },
                body: HttpBody.jsonUnsafe({ token: "wrong" }),
              })).status,
            ).toBe(401);
            const ownerLogin = yield* httpClient.post("/api/auth/session", {
              headers: { origin },
              body: HttpBody.jsonUnsafe({ token: ownerToken }),
            });
            expect(ownerLogin.status).toBe(200);
            const ownerCookie = ownerLogin.headers["set-cookie"]!.split(";", 1)[0]!;
            expect(ownerCookie.slice(`${expectedCookieName}=`.length)).not.toBe(ownerToken);
            expect((yield* readShell(httpClient, { cookie: ownerCookie })).status).toBe(200);
          }).pipe(
            Effect.provide(
              makeServedHttpLayer(baseDir, {
                ...fs,
                rename: (source, destination) =>
                  failLogoutWrite && destination === sessionsPath
                    ? Effect.fail(
                        PlatformError.systemError({
                          _tag: "Unknown",
                          module: "FileSystem",
                          method: "rename",
                        }),
                      )
                    : fs.rename(source, destination),
              }),
            ),
          );
        }),
      ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, nodeCryptoLayer))),
  );

  it.effect(
    "terminates awaitSessionInvalidation immediately on pre-revoked sessions, on live logout, and on expiry while keeping CLI bearer sessions open",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const baseDir = yield* fs.makeTempDirectoryScoped({
            prefix: "hobotnica-auth-invalidation-",
          });
          const localAuth = yield* LocalAuth.LocalAuth.pipe(
            Effect.provide(makeAuthTestLayer(baseDir)),
          );

          // (a) Logout BEFORE watcher attaches resolves immediately instead of hanging forever.
          const preRevoked = yield* localAuth.createSession();
          expect(yield* localAuth.revokeSessionToken(preRevoked.sessionToken)).toBe(true);
          const preRevokedFiber = yield* Effect.forkChild(
            localAuth.awaitSessionInvalidation({
              sessionId: preRevoked.sessionId,
              method: "browser-session-cookie",
            }),
          );
          yield* Fiber.await(preRevokedFiber);
          expect(preRevokedFiber.pollUnsafe()).toBeDefined();

          // (b) Logout AFTER watcher attaches resolves the watcher promptly.
          const liveSession = yield* localAuth.createSession();
          const liveWatcher = yield* Effect.forkChild(
            localAuth.awaitSessionInvalidation({
              sessionId: liveSession.sessionId,
              method: "browser-session-cookie",
            }),
          );
          yield* Effect.yieldNow;
          expect(liveWatcher.pollUnsafe()).toBeUndefined();
          expect(yield* localAuth.revokeSessionToken(liveSession.sessionToken)).toBe(true);
          yield* Fiber.await(liveWatcher);
          expect(liveWatcher.pollUnsafe()).toBeDefined();

          // (c) Expiry timer terminates the browser session watcher.
          const expiringSession = yield* localAuth.createSession();
          const expiryWatcher = yield* Effect.forkChild(
            localAuth.awaitSessionInvalidation({
              sessionId: expiringSession.sessionId,
              method: "browser-session-cookie",
            }),
          );
          yield* Effect.yieldNow;
          expect(expiryWatcher.pollUnsafe()).toBeUndefined();
          yield* TestClock.adjust("30 days");
          yield* Fiber.await(expiryWatcher);
          expect(expiryWatcher.pollUnsafe()).toBeDefined();

          // (d) Durable CLI owner-bearer sessions never expire via awaitSessionInvalidation.
          const cliWatcher = yield* Effect.forkChild(
            localAuth.awaitSessionInvalidation({
              sessionId: AuthSessionId.make("owner-token"),
              method: "bearer-access-token",
            }),
          );
          yield* TestClock.adjust("60 days");
          expect(cliWatcher.pollUnsafe()).toBeUndefined();
          yield* Fiber.interrupt(cliWatcher);
        }),
      ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, nodeCryptoLayer))),
  );
});
