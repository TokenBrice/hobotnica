import * as NodeHttp from "node:http";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { EnvironmentHttpApi, EnvironmentId } from "@hobotnica/contracts";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as NetService from "@hobotnica/shared/Net";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as TestConsole from "effect/testing/TestConsole";
import { Command } from "effect/cli";
import { FetchHttpClient, HttpBody, HttpClient, HttpRouter, HttpServer } from "effect/http";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as NetAddress from "effect/net/NetAddress";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as LocalAuth from "../security/LocalAuth.ts";
import * as LocalAuthHttp from "../security/localAuthHttp.ts";
import * as LoopbackGuard from "../security/LoopbackGuard.ts";
import * as ServerSecretStore from "../security/ServerSecretStore.ts";
import { holdServerOwnershipLock } from "../serverOwnership.ts";
import {
  makePersistedServerRuntimeState,
  persistServerRuntimeState,
} from "../serverRuntimeState.ts";
import { openCommand } from "./open.ts";
import { serverClient } from "./runningServer.ts";
import { layerNodePlatform } from "../testUtils/layers.ts";

class OpenTestApi extends HttpApi.make("environment").add(EnvironmentHttpApi.groups.auth) {}

describe("hobotnica open", () => {
  const refuseBeforeReadingToken = Layer.mock(ServerSecretStore.ServerSecretStore)({
    getOrCreateRandom: () => Effect.die("Owner token was read for an untrusted transport"),
  });

  it.effect("refuses plain HTTP on Windows before reading the owner token", () =>
    Effect.gen(function* () {
      const state = yield* makePersistedServerRuntimeState({
        config: { host: "127.0.0.1", devUrl: undefined },
        port: 3873,
      });
      const refusal = yield* serverClient(state, "server-runtime.json").pipe(Effect.flip);
      expect(refusal._tag).toBe("RunningServerControlSocketError");
    }).pipe(
      Effect.provideService(HostProcess.Platform, "win32"),
      Effect.provide(Layer.merge(NodeServices.layer, refuseBeforeReadingToken)),
    ),
  );

  it.live.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "reads the 0600 owner token, mints a fresh launch URL via POST /api/auth/launch-nonce, and prints or launches it",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "hobotnica-cli-open-" });
          const tcp = NodeHttp.createServer();
          const layerHttpServer = NodeHttpServer.layer(() => tcp, {
            host: "127.0.0.1",
            port: 0,
          });
          const layerConfig = ServerConfig.layerTest(process.cwd(), baseDir).pipe(
            Layer.provideMerge(layerNodePlatform),
          );
          const layerEnv = Layer.mock(ServerEnvironment.ServerEnvironment)({
            getEnvironmentId: Effect.succeed(EnvironmentId.make("env-open-test")),
          });
          const layerAuth = LocalAuth.layer.pipe(
            Layer.provideMerge(ServerSecretStore.layer.pipe(Layer.provideMerge(layerConfig))),
            Layer.provideMerge(layerEnv),
            Layer.provideMerge(layerHttpServer),
          );
          const layerRoutes = HttpApiBuilder.layer(OpenTestApi).pipe(
            Layer.provide(LocalAuthHttp.layer),
            Layer.provide(LocalAuthHttp.layerAuthenticatedAuth),
            Layer.provide(LoopbackGuard.layer),
          );
          const context = yield* Layer.build(
            HttpRouter.serve(layerRoutes, { disableListenLog: true, disableLogger: true }).pipe(
              Layer.provideMerge(layerAuth),
            ),
          );
          const server = Context.get(context, HttpServer.HttpServer);
          if (!NetAddress.isInetAddress(server.address)) {
            throw new Error("Expected TCP server address");
          }
          const port = server.address.port;
          const origin = `http://127.0.0.1:${port}`;
          const stateDir = yield* fs.realPath(path.join(baseDir, "userdata"));
          const statePath = path.join(stateDir, "server-runtime.json");
          yield* holdServerOwnershipLock(statePath);
          const state = yield* makePersistedServerRuntimeState({
            config: { host: "127.0.0.1", devUrl: undefined },
            port,
          });
          const platform = yield* HostProcess.Platform;
          const controlSocketPath =
            platform === "win32" ? undefined : path.join(stateDir, "local-control.sock");
          if (controlSocketPath !== undefined) {
            const control = NodeHttp.createServer((req, res) => {
              tcp.emit("request", req, res);
            });
            yield* NodeHttpServer.make(() => control, { path: controlSocketPath });
            yield* fs.chmod(controlSocketPath, 0o600);
          }
          yield* persistServerRuntimeState({
            path: statePath,
            state: { ...state, ownerId: "open-test", controlSocketPath },
          });

          if (controlSocketPath !== undefined) {
            const command = Command.runWith(openCommand, { version: "0.0.0" });
            const attempt = command(["--print", "--base-dir", baseDir]).pipe(
              Effect.provide(
                Layer.merge(
                  NetService.layer,
                  ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
                ),
              ),
              Effect.flip,
            );
            yield* persistServerRuntimeState({
              path: statePath,
              state: { ...state, ownerId: "open-test" },
            });
            expect((yield* attempt)._tag).toBe("RunningServerControlSocketError");

            yield* persistServerRuntimeState({
              path: statePath,
              state: { ...state, ownerId: "open-test", controlSocketPath },
            });
            yield* fs.chmod(controlSocketPath, 0o660);
            expect((yield* attempt)._tag).toBe("RunningServerControlSocketError");
            yield* fs.chmod(controlSocketPath, 0o600);

            const ancestor = path.dirname(stateDir);
            yield* fs.chmod(ancestor, 0o777);
            const refusal = yield* serverClient({ ...state, controlSocketPath }, statePath).pipe(
              Effect.provide(refuseBeforeReadingToken),
              Effect.flip,
              Effect.ensuring(fs.chmod(ancestor, 0o700).pipe(Effect.orDie)),
            );
            expect(refusal._tag).toBe("RunningServerControlSocketError");
          }

          // 1. `--print` prints only the fresh `#nonce=...` launch URL without launching a browser.
          const launches: ChildProcess.StandardCommand[] = [];
          const mockLauncher = Layer.mock(ChildProcessSpawner.ChildProcessSpawner)({
            spawn: (command) => {
              if (ChildProcess.isStandardCommand(command)) launches.push(command);
              return Effect.fail(
                PlatformError.systemError({
                  _tag: "NotFound",
                  module: "ChildProcess",
                  method: "spawn",
                }),
              );
            },
          });

          // With a live server, an unusable token fails before any request and is not replaced.
          const secretsDir = path.join(stateDir, "secrets");
          const tokenPath = path.join(secretsDir, "owner-token.bin");
          const openPrint = Command.runWith(openCommand, { version: "0.0.0" })([
            "--print",
            "--base-dir",
            baseDir,
          ]).pipe(
            Effect.provide(
              Layer.mergeAll(
                NodeServices.layer,
                NodeCrypto.layer,
                NetService.layer,
                ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
              ),
            ),
          );
          const token = yield* fs.readFile(tokenPath);
          yield* fs.chmod(secretsDir, 0o750);
          yield* fs.remove(tokenPath);
          expect(String(yield* Effect.flip(openPrint))).toContain("(missing)");
          expect(yield* fs.exists(tokenPath)).toBe(false);
          yield* fs.writeFile(tokenPath, new Uint8Array(), { mode: 0o600 });
          expect(String(yield* Effect.flip(openPrint))).toContain("(not exactly 32 bytes long)");
          expect((yield* fs.readFile(tokenPath)).byteLength).toBe(0);
          yield* fs.writeFile(tokenPath, token);
          yield* openPrint;
          expect((yield* fs.stat(secretsDir)).mode & 0o777).toBe(0o750);

          const threadId = "delegated:" + "parent:wave:child%3A".repeat(20);
          yield* Command.runWith(openCommand, { version: "0.0.0" })([
            "--print",
            "--thread",
            threadId,
            "--base-dir",
            baseDir,
          ]).pipe(
            Effect.provide(
              Layer.mergeAll(
                NodeServices.layer,
                NodeCrypto.layer,
                NetService.layer,
                mockLauncher,
                ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
              ),
            ),
          );
          const printedLines = yield* TestConsole.logLines;
          const printedUrl = String(printedLines.at(-1));
          expect(printedUrl).toMatch(
            new RegExp(`^http://127\\.0\\.0\\.1:${port}/#nonce=[A-Za-z0-9_-]+&thread=delegated%3A`),
          );
          expect(launches).toEqual([]);

          // Verify the minted nonce exchanges cleanly for a browser session cookie.
          const fragment = new URLSearchParams(new URL(printedUrl).hash.slice(1));
          expect(fragment.get("thread")).toBe(threadId);
          const nonce = fragment.get("nonce");
          expect(nonce).toBeTruthy();
          const httpClient = yield* HttpClient.HttpClient.pipe(
            Effect.provide(FetchHttpClient.layer),
          );
          const exchangeRes = yield* httpClient.post(`${origin}/api/auth/session`, {
            headers: { origin },
            body: HttpBody.jsonUnsafe({ nonce }),
          });
          expect(exchangeRes.status).toBe(200);

          // 2. Without `--print`, `hobotnica open` launches the browser with a fresh launch URL.
          yield* Command.runWith(openCommand, { version: "0.0.0" })(["--base-dir", baseDir]).pipe(
            Effect.provide(
              Layer.mergeAll(
                NodeServices.layer,
                NodeCrypto.layer,
                NetService.layer,
                mockLauncher,
                ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
              ),
            ),
          );
          expect(launches).toHaveLength(1);
          const launchedUrl = String((yield* TestConsole.logLines).at(-1)).replace(
            /^Launch URL: /,
            "",
          );
          expect(launchedUrl).toMatch(
            new RegExp(`^http://127\\.0\\.0\\.1:${port}/#nonce=[A-Za-z0-9_-]+$`),
          );
          expect(launchedUrl).not.toBe(printedUrl);
          expect(launches[0]!.args).toEqual([launchedUrl]);

          // The private Unix listener can exchange the second nonce without a TCP peer.
          const controlClient = yield* serverClient(
            { ...state, controlSocketPath },
            statePath,
          ).pipe(Effect.provide(context));
          const launchedNonce = new URLSearchParams(new URL(launchedUrl).hash.slice(1)).get(
            "nonce",
          )!;
          const session = yield* controlClient.auth.createSession({
            payload: { nonce: launchedNonce },
          });
          expect(session.authenticated).toBe(true);
        }),
      ).pipe(
        Effect.provide(
          Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, Layer.fresh(TestConsole.layer)),
        ),
      ),
  );

  it.effect.each([false, true])(
    "fails cleanly with no owner lock (runtime record present: %s)",
    (recordPresent) =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const baseDir = yield* fs.makeTempDirectoryScoped({
            prefix: "hobotnica-cli-open-missing-",
          });
          if (recordPresent) {
            const path = yield* Path.Path;
            const state = yield* makePersistedServerRuntimeState({
              config: { host: "127.0.0.1", devUrl: undefined },
              port: 3873,
            });
            yield* persistServerRuntimeState({
              path: path.join(baseDir, "userdata", "server-runtime.json"),
              state: { ...state, origin: "https://localhost:3873", ownerId: "unrelated-process" },
            });
          }
          let requests = 0;
          const fetch: typeof globalThis.fetch = () => {
            requests++;
            return Promise.reject(new Error("Unexpected authenticated request"));
          };
          const error = yield* Command.runWith(openCommand, { version: "0.0.0" })([
            "--print",
            "--base-dir",
            baseDir,
          ]).pipe(
            Effect.provide(
              Layer.mergeAll(
                NodeServices.layer,
                NodeCrypto.layer,
                NetService.layer,
                ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
              ),
            ),
            Effect.provideService(FetchHttpClient.Fetch, fetch),
            Effect.flip,
          );
          expect(String(error)).toContain("No running Hobotnica server");
          expect(requests).toBe(0);
        }),
      ).pipe(Effect.provide(layerNodePlatform)),
  );
});
