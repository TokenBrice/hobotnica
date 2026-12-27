import * as CodexInstallation from "../CodexInstallation.ts";
import * as CodexManagedTokenBroker from "../CodexManagedTokenBroker.ts";
import * as ServerSecretStore from "../../security/ServerSecretStore.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as NodePath from "node:path";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProviderInstanceId,
  ProviderSessionId,
  type ServerProvider,
  ThreadId,
} from "@hobotnica/contracts";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as BackgroundPolicy from "../../background/BackgroundPolicy.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as ProviderLatestVersions from "@hobotnica/provider-core/server/ProviderLatestVersions";
import * as McpProviderSessions from "@hobotnica/provider-core/server/McpProviderSessions";
import * as ProviderEventLoggers from "@hobotnica/provider-core/server/ProviderEventLoggers";
import * as ModelManifestTestkit from "../ModelManifest.testkit.ts";
import {
  createProviderVersionAdvisory,
  resolveLatestProviderVersion,
} from "@hobotnica/provider-core/server/maintenanceResolver";
import { codexAppServerArgs } from "../codexLaunchArgs.ts";
import { CodexDriver } from "./CodexDriver.ts";
import {
  CodexAppServerClientFactory,
  type CodexAppServerClientFactoryShape,
} from "../../orchestration-v2/Adapters/codexAppServer.ts";
import * as IdAllocator from "@hobotnica/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import * as ProviderCredentialStore from "../ProviderCredentialStore.ts";
import * as ProviderHostLive from "../ProviderHostLive.ts";
import { layerNodePlatform } from "../../testUtils/layers.ts";

const layerDeps = ServerConfig.layerTest(process.cwd(), {
  prefix: "hobotnica-codex-driver-maintenance-",
}).pipe(
  Layer.provideMerge(layerNodePlatform),
  Layer.provideMerge(IdAllocator.layer),
  Layer.provideMerge(McpProviderSessions.layer),
  Layer.provideMerge(
    Layer.mock(CodexAppServerClientFactory)({
      open: () => Effect.die("Maintenance resolution must not open a Codex session"),
    }),
  ),
  Layer.provideMerge(
    Layer.mock(CodexInstallation.CodexInstallation)({
      managedDirectory: "unused-managed-installation",
    }),
  ),
  Layer.provideMerge(Layer.mock(ServerSecretStore.ServerSecretStore)({})),
  Layer.provideMerge(
    Layer.mock(CodexManagedTokenBroker.CodexManagedTokenBroker)({
      endpoint: Effect.succeed("unused-private-pipe"),
      awaitIdle: Effect.void,
    }),
  ),
  Layer.provideMerge(
    Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
      getEnvironmentId: Effect.succeed(EnvironmentId.make("00000000-0000-4000-8000-000000000001")),
    }),
  ),
  Layer.provideMerge(ServerSettings.layerTest()),
  Layer.provideMerge(ModelManifestTestkit.layerTest),
  Layer.provideMerge(
    Layer.mock(BackgroundPolicy.BackgroundPolicy)({
      shouldRunScopeWork: () => Effect.succeed(false),
    }),
  ),
  Layer.provideMerge(
    Layer.succeed(
      ProviderEventLoggers.ProviderEventLoggers,
      ProviderEventLoggers.NoOpProviderEventLoggers,
    ),
  ),
  Layer.provideMerge(ProviderLatestVersions.layer),
  Layer.provideMerge(
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make(() => Effect.die("Disabled Codex must not make an HTTP request")),
    ),
  ),
);
const layerTest = ProviderHostLive.layer.pipe(Layer.provideMerge(layerDeps));

// The `#!/bin/sh` stub below cannot be resolved as an executable on Windows.
const windowsHost = HostProcess.Platform.defaultValue() === "win32";

const noSpawn = ChildProcessSpawner.make(() =>
  Effect.die("Disabled Codex must not spawn a process"),
);
const encodeCredentials = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const encodeReply = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeRequest = Schema.decodeSync(
  Schema.fromJsonString(
    Schema.Struct({ id: Schema.optional(Schema.Number), method: Schema.String }),
  ),
);

it.layer(layerTest)("CodexDriver", (it) => {
  const checkManagedAccount = (replacementTiming: "unchanged" | "during-probe") =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("restored-managed-account");
      const credentials = new Map<string, Uint8Array>();
      const catalogTokens: Array<string | undefined> = [];
      const probeEntered = yield* Deferred.make<void>();
      const resumeProbe = yield* Deferred.make<void>();
      const secrets = ServerSecretStore.ServerSecretStore.of({
        get: (key) => Effect.sync(() => Option.fromUndefinedOr(credentials.get(key))),
        set: (key, value) =>
          Effect.sync(() => {
            credentials.set(key, value);
          }),
        remove: (key) =>
          Effect.sync(() => {
            credentials.delete(key);
          }),
        create: () => Effect.die("unused"),
        getOrCreateRandom: () => Effect.die("unused"),
      });
      yield* Effect.gen(function* () {
        const store = yield* ProviderCredentialStore.make("codex-chatgpt", instanceId);
        const json = yield* encodeCredentials({
          clientId: "oaiapp_test",
          accessToken: "dummy-owned-access",
          refreshToken: "dummy-refresh",
          expiresAt: Number.MAX_SAFE_INTEGER,
          earliestRefreshAt: null,
          scopes: ["chatgpt.tokens.use.direct"],
          subject: "test-user",
          email: "account@example.test",
        });
        yield* store.set(new TextEncoder().encode(json));
        const replacement = yield* encodeCredentials({
          clientId: "oaiapp_replacement",
          subject: "replacement-user",
          email: "replacement@example.test",
          accessToken: "replacement-access",
          refreshToken: "replacement-refresh",
          expiresAt: Number.MAX_SAFE_INTEGER,
          earliestRefreshAt: null,
          scopes: ["chatgpt.tokens.use.direct"],
        });
        const replaceAccount = store.set(new TextEncoder().encode(replacement)).pipe(Effect.orDie);
        const executable = {
          executablePath: "/user/bin/codex",
          managedVersionDirectory: null,
          source: "local" as const,
          version: "0.156.1",
        };
        const installation = yield* CodexInstallation.CodexInstallation;
        const serverConfig = yield* ServerConfig.ServerConfig;
        const sharedHome = NodePath.join(serverConfig.stateDir, "shared-codex-home");
        const fs = yield* FileSystem.FileSystem;
        let materializations = 0;
        const launches: Array<Parameters<CodexAppServerClientFactoryShape["open"]>[0]> = [];

        let checks = 0;
        let stallAcquire = false;
        const acquiring = yield* Deferred.make<void>();
        const released = yield* Deferred.make<void>();
        let failAcquire = false;
        const startupCheckInterrupted = yield* Deferred.make<void>();
        const acquire = () =>
          Effect.suspend(() => {
            if (failAcquire)
              return Effect.fail(
                new CodexInstallation.CodexInstallationError({
                  operation: "acquire",
                  detail: "The fixture runtime is unavailable",
                }),
              );
            if (stallAcquire)
              return Effect.gen(function* () {
                yield* Effect.addFinalizer(() => Deferred.succeed(released, undefined));
                yield* Deferred.succeed(acquiring, undefined);
                return yield* Effect.never;
              });
            checks++;
            return checks === 1
              ? Deferred.succeed(startupCheckInterrupted, undefined).pipe(
                  Effect.andThen(Effect.interrupt),
                )
              : Effect.succeed(executable);
          });
        const instance = yield* CodexDriver.create({
          instanceId,
          displayName: "Restored account",
          enabled: true,
          environment: [
            { name: "OPENAI_API_KEY", value: "ambient-key", sensitive: true },
            { name: "HOBOTNICA_CODEX_PROBE_TIMEOUT_MS", value: "25000", sensitive: false },
          ],
          config: { ...CodexDriver.defaultConfig(), setupMode: "managed", homePath: sharedHome },
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            readDirectory: (path, options) =>
              (path === sharedHome
                ? Effect.sync(() => {
                    materializations++;
                  })
                : Effect.void
              ).pipe(Effect.andThen(fs.readDirectory(path, options))),
          }),
          Effect.provideService(
            CodexAppServerClientFactory,
            CodexAppServerClientFactory.of({
              open: (launch) =>
                Effect.sync(() => launches.push(launch)).pipe(
                  Effect.andThen(Effect.die("The fixture stops after recording the launch")),
                ),
            }),
          ),
          Effect.provideService(
            CodexInstallation.CodexInstallation,
            CodexInstallation.CodexInstallation.of({
              ...installation,
              managedDirectory: "unused-managed-installation",
              resolve: () => Effect.succeed(executable),
              acquire,
            }),
          ),
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make((command) =>
              Effect.gen(function* () {
                if (command._tag !== "StandardCommand")
                  return yield* Effect.die("unexpected pipeline");
                expect(command.options.extendEnv).toBe(false);
                expect(command.options.env?.OPENAI_API_KEY).toBeUndefined();
                expect(command.options.env?.CODEX_HOME).toContain(instanceId);
                if (replacementTiming === "during-probe") {
                  yield* Deferred.succeed(probeEntered, undefined);
                  yield* Deferred.await(resumeProbe);
                }
                return yield* PlatformError.badArgument({
                  module: "ChildProcessSpawner",
                  method: "spawn",
                  description: "The fixture app-server is unavailable",
                });
              }),
            ),
          ),
        );
        const observedAccount = yield* Deferred.make<void>();
        const disconnected = yield* instance.snapshot.streamChanges.pipe(
          Stream.tap((provider) =>
            provider.auth.status === "authenticated"
              ? Deferred.succeed(observedAccount, undefined).pipe(Effect.asVoid)
              : Effect.void,
          ),
          Stream.filter((provider) => provider.auth.status === "unauthenticated"),
          Stream.runHead,
          Effect.forkScoped,
        );
        yield* Deferred.await(startupCheckInterrupted);
        const refresh = yield* instance.snapshot.refresh.pipe(Effect.forkChild);
        if (replacementTiming === "during-probe") {
          yield* Deferred.await(probeEntered);
          yield* replaceAccount;
          yield* Deferred.succeed(resumeProbe, undefined);
        }
        const restored = yield* Fiber.join(refresh);
        // Exactly one startup check and one explicit refresh, even after auth methods arrive.
        expect(checks).toBe(2);
        if (replacementTiming === "during-probe") {
          expect(catalogTokens).toEqual([]);
          expect(restored.models).toEqual([]);
          expect(restored.auth.email).toBe("replacement@example.test");
          expect(restored.auth.profileId).toBe("oaiapp_replacement");
          return;
        }
        expect(catalogTokens).toEqual(["Bearer dummy-owned-access"]);
        expect(restored.auth.email).toBe("account@example.test");
        expect(restored.runtimePaths?.homePath).toBe(sharedHome);
        expect(restored.runtimePaths?.shadowHomePath).toContain(
          NodePath.join("providers", "codex", instanceId, "shadow"),
        );
        const scan = yield* instance.snapshotForCwd!(serverConfig.stateDir).pipe(Effect.exit);
        expect(Exit.isFailure(scan)).toBe(true);
        failAcquire = true;
        const runtimeScan = yield* instance.snapshotForCwd!(serverConfig.stateDir).pipe(
          Effect.exit,
        );
        failAcquire = false;
        expect(Exit.isFailure(runtimeScan)).toBe(true);
        yield* Deferred.await(observedAccount);
        stallAcquire = true;
        const stalled = yield* instance.snapshotForCwd!(serverConfig.stateDir).pipe(
          Effect.flip,
          Effect.forkScoped,
        );
        yield* Deferred.await(acquiring);
        yield* TestClock.adjust("20 seconds");
        expect(stalled.pollUnsafe()).toBeUndefined();
        yield* TestClock.adjust("5 seconds");
        expect((yield* Fiber.join(stalled))._tag).toBe("ProviderDriverError");
        expect(yield* Deferred.isDone(released)).toBe(true);
        stallAcquire = false;

        const threadId = ThreadId.make("managed-account-thread");
        const beforeOpen = materializations;
        yield* instance.orchestrationAdapter
          .openSession({
            threadId,
            providerSessionId: ProviderSessionId.make("managed-account-session"),
            modelSelection: { instanceId, model: "gpt-5.4" },
            runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
              runtimeMode: "full-access",
              interactionMode: "default",
              cwd: serverConfig.stateDir,
            }),
          })
          .pipe(Effect.scoped, Effect.exit);
        expect(launches).toHaveLength(1);
        expect(materializations - beforeOpen).toBe(1);
        const launch = launches[0]!;
        expect(launch.settings.binaryPath).toBe(executable.executablePath);
        expect(launch.settings.homePath).toBe(restored.runtimePaths?.shadowHomePath);
        expect(launch.settings.launchArgs).toContain("openai_token_sharing");
        expect(launch.environment.ACCESS_TOKEN).toBeUndefined();
        expect(launch.settings.launchArgs).toContain("__managed-chatgpt-token");
        expect(launch.settings.launchArgs).not.toContain("dummy-owned-access");
        expect(launch.environment.OPENAI_API_KEY).toBeUndefined();
        expect(launch.environment.CODEX_HOME).toBe(launch.settings.homePath);
        const before = yield* instance.auth!.subscribe("test-owner").pipe(Stream.runHead);
        expect(Option.getOrThrow(before).phase).toBe("idle");
        yield* instance.auth!.logout(Effect.void);
        const after = Option.getOrThrow(yield* Fiber.join(disconnected));
        expect(after.auth.status).toBe("unauthenticated");
        expect(after.auth.email).toBeUndefined();
        expect(after.installed).toBe(true);
        expect(after.models).toEqual([]);
        expect(Option.isNone(yield* store.get)).toBe(true);
        const signedOutScan = yield* instance.snapshotForCwd!(serverConfig.stateDir);
        expect(signedOutScan.skills).toEqual([]);
      }).pipe(
        Effect.provideService(ServerSecretStore.ServerSecretStore, secrets),
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            Effect.sync(() => {
              expect([
                "https://auth.openai.com/.well-known/openid-configuration",
                "https://auth.openai.com/revoke",
                "https://api.openai.com/v1/models",
              ]).toContain(request.url);
              if (request.url.endsWith("/models")) {
                catalogTokens.push(request.headers.authorization);
                return HttpClientResponse.fromWeb(request, Response.json({ models: [] }));
              }
              return HttpClientResponse.fromWeb(
                request,
                request.url.endsWith("/revoke")
                  ? new Response(null, { status: 200 })
                  : Response.json({
                      issuer: "https://auth.openai.com",
                      authorization_endpoint: "https://auth.openai.com/api/accounts/authorize",
                      token_endpoint: "https://auth.openai.com/api/accounts/oauth/token",
                      jwks_uri: "https://auth.openai.com/jwks",
                      revocation_endpoint: "https://auth.openai.com/revoke",
                    }),
              );
            }),
          ),
        ),
      );
    }).pipe(Effect.scoped);
  // regression: a sign-in that replaces the account mid-probe must not label the old
  // account's catalog with the new identity.
  it.effect.each(["unchanged", "during-probe"] as const)(
    "managed catalog keeps its account label and token together: %s",
    checkManagedAccount,
  );

  it.effect.skipIf(windowsHost)(
    "runs the standalone updater against the shared home, not the shadow home",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tempDir = yield* fs
          .makeTempDirectoryScoped({ prefix: "hobotnica-codex-driver-" })
          .pipe(Effect.flatMap((directory) => fs.realPath(directory)));
        const sharedHome = NodePath.join(tempDir, "codex-home");
        const shadowHome = NodePath.join(tempDir, "codex-shadow");
        const binaryPath = NodePath.join(sharedHome, "packages", "standalone", "bin", "codex");
        yield* fs.makeDirectory(NodePath.dirname(binaryPath), { recursive: true });
        yield* fs.writeFileString(binaryPath, "#!/bin/sh\n");
        yield* fs.chmod(binaryPath, 0o755);

        const instance = yield* CodexDriver.create({
          instanceId: ProviderInstanceId.make("codex-shadow"),
          displayName: "Codex test",
          enabled: false,
          environment: [],
          config: {
            ...CodexDriver.defaultConfig(),
            binaryPath,
            homePath: sharedHome,
            shadowHomePath: shadowHome,
          },
        });

        const capabilities = yield* instance.snapshot.resolveMaintenance();
        expect(capabilities.update).toMatchObject({
          executable: binaryPath,
          args: ["update"],
          lockKey: "codex-native",
          env: { CODEX_HOME: sharedHome },
        });
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn)),
  );

  const checkStandaloneHome = (mode: "direct" | "overlay") =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "hobotnica-codex-driver-" });
      const sharedHome = NodePath.join(tempDir, "codex home");
      const shadowHome = mode === "overlay" ? NodePath.join(tempDir, "codex shadow") : "";
      const expectedHome = shadowHome || sharedHome;
      let materializations = 0;
      const launches: Array<Parameters<CodexAppServerClientFactoryShape["open"]>[0]> = [];
      const instance = yield* CodexDriver.create({
        instanceId: ProviderInstanceId.make(`codex-${mode}`),
        displayName: "Codex test",
        enabled: false,
        environment: [{ name: "CODEX_HOME", value: sharedHome, sensitive: false }],
        config: {
          ...CodexDriver.defaultConfig(),
          binaryPath: "~/bin/codex",
          homePath: "",
          shadowHomePath: shadowHome,
          launchArgs: "-c model_auto_compact_token_limit=250000",
        },
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          readDirectory: (path, options) =>
            (path === sharedHome
              ? Effect.sync(() => {
                  materializations++;
                })
              : Effect.void
            ).pipe(Effect.andThen(fs.readDirectory(path, options))),
        }),
        Effect.provideService(
          CodexAppServerClientFactory,
          CodexAppServerClientFactory.of({
            open: (launch) =>
              Effect.sync(() => launches.push(launch)).pipe(
                Effect.andThen(Effect.die("The fixture stops after recording the launch")),
              ),
          }),
        ),
      );

      const snapshot = yield* instance.snapshot.getSnapshot;
      expect(snapshot).toMatchObject({ instanceId: instance.instanceId, enabled: false });
      expect(snapshot.continuation?.groupKey).toBe(`codex:home:${sharedHome}`);

      yield* instance.orchestrationAdapter
        .openSession({
          threadId: ThreadId.make("shadow-home-thread"),
          providerSessionId: ProviderSessionId.make("shadow-home-session"),
          modelSelection: { instanceId: instance.instanceId, model: "gpt-5.4" },
          runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
            runtimeMode: "full-access",
            interactionMode: "default",
            cwd: tempDir,
          }),
        })
        .pipe(Effect.scoped, Effect.exit);

      expect(launches).toHaveLength(1);
      expect(materializations).toBe(mode === "overlay" ? 1 : 0);
      const { settings, environment } = launches[0]!;
      expect(settings).toMatchObject({
        homePath: expectedHome,
        binaryPath: NodePath.join(yield* HostProcess.HomeDirectory, "bin", "codex"),
        enabled: false,
      });
      expect(environment.CODEX_HOME).toBe(sharedHome);
      const bundledSource = NodePath.join(
        shadowHome,
        ".tmp",
        "bundled-marketplaces",
        "openai-bundled",
      );
      expect(codexAppServerArgs(settings.launchArgs)).toEqual([
        "app-server",
        "-c",
        "thread_unload_delay_secs=0",
        ...(mode === "overlay"
          ? ["-c", `marketplaces.openai-bundled.source=${JSON.stringify(bundledSource)}`]
          : []),
        "-c",
        "model_auto_compact_token_limit=250000",
      ]);
    }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn), Effect.scoped);

  it.effect.each(["direct", "overlay"] as const)(
    "prepares the %s Codex home once and reuses its launch settings",
    checkStandaloneHome,
  );

  it.effect.skipIf(windowsHost)(
    "runs the standalone updater against the home that holds a shared install",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tempDir = yield* fs
          .makeTempDirectoryScoped({ prefix: "hobotnica-codex-driver-" })
          .pipe(Effect.flatMap((directory) => fs.realPath(directory)));
        // One standalone install, linked onto PATH and used by two account homes.
        // `İ` gets longer when lowercased, so the home must not be sliced from a
        // lowercased copy of the path.
        const installHome = NodePath.join(tempDir, "codex-İnstall");
        const realBinaryPath = NodePath.join(
          installHome,
          "packages",
          "standalone",
          "releases",
          "0.162.1-x86_64-unknown-linux-musl",
          "bin",
          "codex",
        );
        const binaryPath = NodePath.join(tempDir, "bin", "codex");
        yield* fs.makeDirectory(NodePath.dirname(realBinaryPath), { recursive: true });
        yield* fs.makeDirectory(NodePath.dirname(binaryPath), { recursive: true });
        yield* fs.writeFileString(realBinaryPath, "#!/bin/sh\n");
        yield* fs.chmod(realBinaryPath, 0o755);
        yield* fs.symlink(realBinaryPath, binaryPath);

        const updates = yield* Effect.forEach(["codex-p", "codex-vm"], (account) =>
          Effect.gen(function* () {
            const homePath = NodePath.join(tempDir, `home-${account}`);
            yield* fs.makeDirectory(homePath, { recursive: true });
            const instance = yield* CodexDriver.create({
              instanceId: ProviderInstanceId.make(account),
              displayName: account,
              enabled: false,
              environment: [],
              config: { ...CodexDriver.defaultConfig(), binaryPath, homePath },
            });
            return (yield* instance.snapshot.resolveMaintenance()).update;
          }),
        );

        for (const update of updates) {
          expect(update).toMatchObject({
            command: `${binaryPath} update`,
            args: ["update"],
            lockKey: "codex-native",
            env: { CODEX_HOME: installHome },
          });
        }
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn)),
  );

  it.effect.skipIf(windowsHost)("derives the standalone update home from either command path", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const tempDir = yield* fs
        .makeTempDirectoryScoped({ prefix: "hobotnica-codex-update-home-" })
        .pipe(Effect.flatMap((directory) => fs.realPath(directory)));
      const linkedInstallHome = NodePath.join(tempDir, "install");
      const fixtures = [
        { binary: "codex", realPath: "/packages/standalone/bin/codex", home: "/" },
        { binary: "codex", realPath: "C:\\Packages\\Standalone\\bin\\codex.exe", home: "C:\\" },
        // The standalone tree itself is a symlink, so only the resolved path names its home.
        {
          binary: NodePath.join("install", "packages", "standalone", "bin", "codex"),
          realPath: "/disk/codex/releases/0.163.0/bin/codex",
          home: linkedInstallHome,
        },
      ];

      for (const fixture of fixtures) {
        const binaryPath = NodePath.join(tempDir, fixture.binary);
        yield* fs.makeDirectory(NodePath.dirname(binaryPath), { recursive: true });
        yield* fs.writeFileString(binaryPath, "#!/bin/sh\n");
        yield* fs.chmod(binaryPath, 0o755);
        const instance = yield* CodexDriver.create({
          instanceId: ProviderInstanceId.make("codex-update-home"),
          displayName: "Codex update home",
          enabled: false,
          environment: [],
          config: { ...CodexDriver.defaultConfig(), binaryPath, homePath: tempDir },
        }).pipe(
          // Virtualize only the executable target: these trees do not belong to this test.
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            realPath: (path) =>
              path === binaryPath ? Effect.succeed(fixture.realPath) : fs.realPath(path),
          }),
        );
        expect((yield* instance.snapshot.resolveMaintenance()).update?.env).toEqual({
          CODEX_HOME: fixture.home,
        });
      }
    }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn)),
  );

  // regression: #23937 `codex update` installs the native channel's release, which can lag npm.
  it.effect.skipIf(windowsHost)(
    "does not advertise npm's latest Codex to a standalone install",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tempDir = yield* fs
          .makeTempDirectoryScoped({ prefix: "hobotnica-codex-driver-" })
          .pipe(Effect.flatMap((directory) => fs.realPath(directory)));
        const home = NodePath.join(tempDir, "codex-home");
        const binaryPath = NodePath.join(home, "packages", "standalone", "current", "bin", "codex");
        yield* fs.makeDirectory(NodePath.dirname(binaryPath), { recursive: true });
        yield* fs.writeFileString(binaryPath, "#!/bin/sh\n");
        yield* fs.chmod(binaryPath, 0o755);
        // npm's latest tag is ahead of the native channel, as during a staggered release.
        const npmView = ChildProcessSpawner.make((command) => {
          if (!ChildProcess.isStandardCommand(command) || command.args[0] !== "view") {
            return Effect.die("Version lookup must not run a provider or updater");
          }
          return Effect.succeed(
            ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(1),
              exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
              exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(0) }),
              isRunning: Effect.succeed(false),
              kill: () => Effect.void,
              unref: Effect.succeed(Effect.void),
              stdin: Sink.drain,
              stdout: Stream.encodeText(Stream.make('"0.164.0"')),
              stderr: Stream.empty,
              all: Stream.empty,
              getInputFd: () => Sink.drain,
              getOutputFd: () => Stream.empty,
            }),
          );
        });
        const instance = yield* CodexDriver.create({
          instanceId: ProviderInstanceId.make("codex-standalone-latest"),
          displayName: "Codex standalone",
          enabled: false,
          environment: [],
          config: { ...CodexDriver.defaultConfig(), binaryPath, homePath: home },
        }).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, npmView),
          Effect.provideService(
            HttpClient.HttpClient,
            HttpClient.make(() => Effect.die("Codex maintenance must not make remote HTTP calls")),
          ),
        );
        const capabilities = yield* instance.snapshot.resolveMaintenance();
        expect(capabilities.update?.lockKey).toBe("codex-native");

        const latestVersion = yield* resolveLatestProviderVersion(capabilities).pipe(
          Effect.provide(ProviderLatestVersions.layer),
        );
        expect(latestVersion).toBeNull();
        expect(
          createProviderVersionAdvisory({
            driver: CodexDriver.driverKind,
            currentVersion: "0.163.0",
            latestVersion,
            maintenanceCapabilities: capabilities,
          }).status,
        ).toBe("unknown");
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn)),
  );

  it.effect("uses each instance's environment CODEX_HOME for continuation", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "hobotnica-codex-driver-" });
      for (const [index, account] of ["work", "personal", "work "].entries()) {
        const codexHome = NodePath.join(tempDir, account);
        const instance = yield* CodexDriver.create({
          instanceId: ProviderInstanceId.make(`account-${index}`),
          displayName: account,
          enabled: false,
          environment: [{ name: "CODEX_HOME", value: codexHome, sensitive: false }],
          config: CodexDriver.defaultConfig(),
        });
        expect(instance.continuationIdentity.continuationKey).toBe(`codex:home:${codexHome}`);
      }
    }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn)),
  );

  it.effect.skipIf(windowsHost)(
    "shares state from the environment CODEX_HOME in a shadow home",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tempDir = yield* fs
          .makeTempDirectoryScoped({ prefix: "hobotnica-codex-driver-" })
          .pipe(Effect.flatMap((directory) => fs.realPath(directory)));
        const codexHome = NodePath.join(tempDir, "custom-codex");
        const shadowHome = NodePath.join(tempDir, "shadow");
        yield* fs.makeDirectory(codexHome, { recursive: true });
        yield* fs.writeFileString(NodePath.join(codexHome, "config.toml"), 'model = "custom"\n');
        const instance = yield* CodexDriver.create({
          instanceId: ProviderInstanceId.make("env-shadow"),
          displayName: "env-shadow",
          enabled: false,
          environment: [{ name: "CODEX_HOME", value: codexHome, sensitive: false }],
          config: { ...CodexDriver.defaultConfig(), shadowHomePath: shadowHome },
        }).pipe(Effect.provideService(HostProcess.HomeDirectory, NodePath.join(tempDir, "user")));
        expect(instance.continuationIdentity.continuationKey).toBe(`codex:home:${codexHome}`);
        expect(yield* fs.readLink(NodePath.join(shadowHome, "config.toml"))).toBe(
          NodePath.join(codexHome, "config.toml"),
        );
        expect(yield* fs.readLink(NodePath.join(shadowHome, "sessions"))).toBe(
          NodePath.join(codexHome, "sessions"),
        );
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn)),
  );

  for (const fixture of [
    {
      name: "leaves mise npm-backend installations manual-only",
      installSegments: ["mise", "installs", "npm-openai-codex", "0.110.0"],
      npmOwned: false,
    },
    {
      name: "leaves mise tool aliases backed by npm manual-only",
      installSegments: ["mise", "installs", "codex", "0.110.0"],
      npmOwned: false,
    },
    {
      name: "keeps npm updates for globals in a mise Node installation",
      installSegments: ["mise", "installs", "node", "24.0.0"],
      npmOwned: true,
    },
    {
      name: "keeps npm updates for ordinary global installations",
      installSegments: ["npm-global"],
      npmOwned: true,
    },
  ] as const) {
    it.effect.skipIf(windowsHost)(fixture.name, () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tempDir = yield* fs
          .makeTempDirectoryScoped({ prefix: "hobotnica-codex-installer-" })
          .pipe(Effect.flatMap((directory) => fs.realPath(directory)));
        const installPath = NodePath.join(tempDir, ...fixture.installSegments);
        const realBinaryPath = NodePath.join(
          installPath,
          "lib",
          "node_modules",
          "@openai",
          "codex",
          "bin",
          "codex.js",
        );
        const binaryPath = NodePath.join(tempDir, "bin", "codex");
        yield* fs.makeDirectory(NodePath.dirname(realBinaryPath), { recursive: true });
        yield* fs.makeDirectory(NodePath.dirname(binaryPath), { recursive: true });
        yield* fs.writeFileString(realBinaryPath, "#!/bin/sh\n");
        yield* fs.chmod(realBinaryPath, 0o755);
        yield* fs.symlink(realBinaryPath, binaryPath);

        const instance = yield* CodexDriver.create({
          instanceId: ProviderInstanceId.make("codex-installer"),
          displayName: "Codex installer test",
          enabled: false,
          environment: [],
          config: {
            ...CodexDriver.defaultConfig(),
            binaryPath,
            homePath: NodePath.join(tempDir, "codex-home"),
          },
        });

        const update = (yield* instance.snapshot.resolveMaintenance()).update;
        if (fixture.npmOwned) {
          expect(update).toMatchObject({
            executable: "npm",
            args: [
              "install",
              "-g",
              "--prefix",
              installPath,
              "--allow-scripts=@openai/codex",
              "@openai/codex@latest",
            ],
          });
        } else {
          expect(update).toBeNull();
        }
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn)),
    );
  }

  it.effect.each([
    {
      name: "conventional shim",
      dataRoot: "mise",
      commandName: "codex",
      version: "0.153.4",
      nodeFirst: false,
    },
    {
      name: "custom data directory",
      dataRoot: "custom-tool-data",
      commandName: "codex",
      version: "0.153.4",
      nodeFirst: false,
    },
    {
      name: "renamed configured command",
      dataRoot: "mise",
      commandName: "custom-codex",
      version: "0.153.4",
      nodeFirst: false,
    },
    {
      name: "outdated provider",
      dataRoot: "mise",
      commandName: "codex",
      version: "0.153.3",
      nodeFirst: false,
    },
    {
      name: "npm before shim",
      dataRoot: "mise",
      commandName: "codex",
      version: "0.153.4",
      nodeFirst: true,
    },
  ])(
    "does not mistake Homebrew mise for Codex's installer: $name",
    (fixture) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tempDir = yield* fs
          .makeTempDirectoryScoped({ prefix: "hobotnica-codex-mise-shim-" })
          .pipe(Effect.flatMap((directory) => fs.realPath(directory)));
        const brewPrefix = NodePath.join(tempDir, "homebrew");
        const brewPath = NodePath.join(brewPrefix, "bin", "brew");
        const misePath = NodePath.join(brewPrefix, "Cellar", "mise", "2026.9.1", "bin", "mise");
        const shimDir = NodePath.join(tempDir, fixture.dataRoot, "shims");
        const npmPrefix = NodePath.join(tempDir, "mise", "installs", "node", "24.13.0");
        const npmBin = NodePath.join(npmPrefix, "bin");
        const npmPath = NodePath.join(npmBin, "npm");
        const npmEntry = NodePath.join(
          npmPrefix,
          "lib",
          "node_modules",
          "@openai",
          "codex",
          "bin",
          "codex.js",
        );
        for (const file of [brewPath, misePath, npmPath, npmEntry]) {
          yield* fs.makeDirectory(NodePath.dirname(file), { recursive: true });
          yield* fs.writeFileString(file, "#!/bin/sh\n");
          yield* fs.chmod(file, 0o755);
        }
        yield* fs.makeDirectory(shimDir, { recursive: true });
        yield* fs.makeDirectory(npmBin, { recursive: true });
        yield* fs.symlink(misePath, NodePath.join(shimDir, fixture.commandName));
        yield* fs.symlink(npmEntry, NodePath.join(npmBin, fixture.commandName));
        const lookupPath = [
          ...(fixture.nodeFirst ? [npmBin, shimDir] : [shimDir, npmBin]),
          NodePath.dirname(brewPath),
        ].join(NodePath.delimiter);
        const probes: Array<ReadonlyArray<string>> = [];
        const metadataSpawner = ChildProcessSpawner.make((command) => {
          const isNpmOutdated =
            ChildProcess.isStandardCommand(command) &&
            command.command === npmPath &&
            command.args[0] === "outdated";
          if (
            !ChildProcess.isStandardCommand(command) ||
            (command.command !== brewPath && !isNpmOutdated)
          ) {
            return Effect.die("Provider resolution must not execute a provider or updater");
          }
          if (!isNpmOutdated) probes.push(command.args.map(String));
          const stdout = isNpmOutdated
            ? JSON.stringify({ "@openai/codex": { latest: "0.153.4" } })
            : command.args[0] === "--prefix"
              ? brewPrefix
              : JSON.stringify({ formulae: [{ versions: { stable: "2026.9.1" } }] });
          return Effect.succeed(
            ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(1),
              exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
              exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(0) }),
              isRunning: Effect.succeed(false),
              kill: () => Effect.void,
              unref: Effect.succeed(Effect.void),
              stdin: Sink.drain,
              stdout: Stream.encodeText(Stream.make(stdout)),
              stderr: Stream.empty,
              all: Stream.empty,
              getInputFd: () => Sink.drain,
              getOutputFd: () => Stream.empty,
            }),
          );
        });
        const instance = yield* CodexDriver.create({
          instanceId: ProviderInstanceId.make("codex-mise-shim"),
          displayName: "Codex shim test",
          enabled: false,
          environment: [{ name: "PATH", value: lookupPath, sensitive: false }],
          config: {
            ...CodexDriver.defaultConfig(),
            binaryPath: fixture.commandName,
            homePath: NodePath.join(tempDir, "codex-home"),
          },
        }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, metadataSpawner));
        const capabilities = yield* instance.snapshot
          .resolveMaintenance()
          .pipe(Effect.provideService(HostProcess.Environment, { PATH: "" }));
        const latestVersion = yield* resolveLatestProviderVersion(capabilities).pipe(
          Effect.provide(ProviderLatestVersions.layer),
        );
        expect(probes).toEqual([]);
        expect(latestVersion).toBeNull();
        expect(
          createProviderVersionAdvisory({
            driver: CodexDriver.driverKind,
            currentVersion: fixture.version,
            latestVersion,
            maintenanceCapabilities: capabilities,
          }),
        ).toMatchObject({
          status: "unknown",
          currentVersion: fixture.version,
          latestVersion: null,
          canUpdate: fixture.nodeFirst,
        });
        if (fixture.nodeFirst) {
          expect(capabilities.update).toMatchObject({
            executable: "npm",
            args: expect.arrayContaining([
              "--prefix",
              yield* fs.realPath(npmPrefix),
              "@openai/codex@latest",
            ]),
          });
        } else {
          expect(capabilities.update).toBeNull();
        }
      }),
    { skip: windowsHost },
  );

  it.effect.each(["auth", "missing", "replaced"] as const)(
    "watches Codex login after a home change (%s)",
    (mode) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const codexHome = yield* fs.makeTempDirectoryScoped({
          prefix: "hobotnica-codex-auth-watch-",
        });
        const nextHome = yield* fs.makeTempDirectoryScoped({ prefix: "hobotnica-new-home-" });
        const before = yield* fs.stat(codexHome);
        const after = yield* fs.stat(nextHome);
        const watchedPath = yield* Queue.unbounded<string>();
        const watchReady = yield* Deferred.make<void>();
        let changed = false;
        const homeEvents = yield* Queue.unbounded<FileSystem.WatchEvent>();
        const probes = yield* Queue.unbounded<void>();
        yield* CodexDriver.create({
          instanceId: ProviderInstanceId.make("codex-auth-watch"),
          displayName: "Codex auth watch",
          enabled: true,
          environment: [],
          config: { ...CodexDriver.defaultConfig(), homePath: codexHome },
        }).pipe(
          // OS watchers can miss events written right after they start, so the test supplies them.
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            stat: (path) =>
              path !== codexHome
                ? fs.stat(path)
                : Effect.suspend(() =>
                    changed
                      ? Effect.succeed(after)
                      : mode === "missing"
                        ? fs.stat(NodePath.join(codexHome, "missing"))
                        : Effect.succeed(before),
                  ),
            watch: (path, options) =>
              Stream.unwrap(
                Effect.gen(function* () {
                  yield* Queue.offer(watchedPath, path);
                  if (!changed && mode === "missing") return Stream.empty;
                  if (changed) yield* Deferred.await(watchReady);
                  options?.onReady?.();
                  return Stream.fromQueue(homeEvents);
                }),
              ),
          }),
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make((command) =>
              (ChildProcess.isStandardCommand(command) && command.args.includes("app-server")
                ? Queue.offer(probes, undefined)
                : Effect.void
              ).pipe(
                Effect.andThen(
                  PlatformError.badArgument({
                    module: "ChildProcessSpawner",
                    method: "spawn",
                    description: "The fixture has no Codex executable",
                  }),
                ),
              ),
            ),
          ),
        );
        expect(yield* Queue.take(watchedPath)).toBe(codexHome);
        yield* Queue.take(probes);

        if (mode === "auth") {
          // Advancing the clock drains the watcher fibers before the debounce timer fires.
          yield* Queue.offer(homeEvents, { _tag: "Update", path: "auth.json" }).pipe(
            Effect.delay("1 millis"),
            Effect.forkChild,
          );
          yield* TestClock.adjust("251 millis");
        } else {
          yield* Effect.yieldNow;
          changed = true;
          yield* TestClock.adjust("1 second");
          expect(yield* Queue.take(watchedPath)).toBe(codexHome);
          yield* Deferred.succeed(watchReady, undefined).pipe(
            Effect.delay("1 millis"),
            Effect.forkChild,
          );
          yield* TestClock.adjust("251 millis");
        }

        yield* Queue.take(probes);
      }),
  );

  it.effect("retires the account of a Codex home renamed away until the home returns", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const codexHome = yield* fs.makeTempDirectoryScoped({ prefix: "hobotnica-codex-renamed-" });
      const nextHome = yield* fs.makeTempDirectoryScoped({ prefix: "hobotnica-codex-returned-" });
      // Raised without I/O, so the watch reports it before the test clock moves on.
      const notFound = yield* fs.stat(NodePath.join(codexHome, "missing")).pipe(Effect.flip);
      // A ChatGPT catalog probe waits for Codex to stamp this cache.
      yield* fs.writeFileString(
        NodePath.join(codexHome, "models_cache.json"),
        encodeReply({ fetched_at: "2026-01-01T00:00:00.000Z" }),
      );
      const oldInfo = yield* fs.stat(codexHome);
      const newInfo = yield* fs.stat(nextHome);
      // The account signed in to the home currently at the configured path, if there is one.
      let account: string | undefined = "old@example.test";
      let settleWatch = Deferred.makeUnsafe<void>();
      const watchedPath = yield* Queue.unbounded<string>();
      const startProbes = yield* Deferred.make<void>();
      const processes: Array<{ readonly closed: Deferred.Deferred<void> }> = [];
      const spawner = ChildProcessSpawner.make((command) =>
        Effect.gen(function* () {
          yield* Deferred.await(startProbes);
          const email = account;
          if (
            email === undefined ||
            !ChildProcess.isStandardCommand(command) ||
            !command.args.includes("app-server")
          )
            return yield* PlatformError.badArgument({
              module: "ChildProcessSpawner",
              method: "spawn",
              description: "The fixture has no Codex home",
            });
          const output = yield* Queue.unbounded<Uint8Array>();
          const closed = yield* Deferred.make<void>();
          processes.push({ closed });
          yield* Effect.addFinalizer(() => Deferred.succeed(closed, undefined));
          const results: Record<string, unknown> = {
            initialize: {
              codexHome,
              platformFamily: "unix",
              platformOs: "linux",
              userAgent: "codex/0.180.0",
            },
            "account/read": {
              account: { type: "chatgpt", email, planType: "pro" },
              requiresOpenaiAuth: true,
            },
            "config/read": { config: {}, origins: {} },
            "account/rateLimits/read": {
              accountId: email,
              rateLimits: {
                planType: "pro",
                primary: { usedPercent: 37, windowDurationMins: 300 },
              },
            },
            "skills/list": { data: [] },
            "model/list": { data: [], nextCursor: null },
          };
          return ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(900_000_000 + processes.length),
            exitCode: Effect.never,
            exitStatus: Effect.never,
            isRunning: Effect.succeed(true),
            kill: () => Effect.void,
            unref: Effect.succeed(Effect.void),
            stdin: Sink.forEach((chunk: string | Uint8Array) =>
              Effect.forEach(
                (typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk))
                  .split("\n")
                  .filter(Boolean),
                (line) => {
                  const { id, method } = decodeRequest(line);
                  if (id === undefined) return Effect.void;
                  const reply =
                    method in results
                      ? { id, result: results[method] }
                      : { id, error: { code: -32601, message: `Unsupported ${method}` } };
                  return Queue.offer(output, new TextEncoder().encode(`${encodeReply(reply)}\n`));
                },
                { discard: true },
              ),
            ),
            stdout: Stream.fromQueue(output),
            stderr: Stream.empty,
            all: Stream.empty,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
          });
        }),
      );
      const instance = yield* CodexDriver.create({
        instanceId: ProviderInstanceId.make("codex-renamed-home"),
        displayName: "Codex renamed home",
        enabled: true,
        environment: [],
        config: { ...CodexDriver.defaultConfig(), homePath: codexHome },
      }).pipe(
        // OS watchers can miss events written right after they start, so the test supplies them.
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          stat: (path) =>
            path !== codexHome
              ? fs.stat(path)
              : Effect.suspend(() =>
                  account === undefined
                    ? Effect.fail(notFound)
                    : Effect.succeed(account === "old@example.test" ? oldInfo : newInfo),
                ),
          watch: (path, options) =>
            Stream.unwrap(
              Effect.gen(function* () {
                yield* Queue.offer(watchedPath, path);
                yield* Deferred.await(settleWatch);
                if (account === undefined) return Stream.fail(notFound);
                options?.onReady?.();
                return Stream.never;
              }),
            ),
        }),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      const nextSnapshot = (matches: (snapshot: ServerProvider) => boolean) =>
        instance.snapshot.streamChanges.pipe(
          Stream.filter(matches),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
          Effect.forkScoped({ startImmediately: true }),
        );
      // Moves the home, lets the identity probe rebuild the watch, then passes the debounce.
      const moveHome = Effect.fnUntraced(function* (nextAccount: string | undefined) {
        settleWatch = Deferred.makeUnsafe<void>();
        account = nextAccount;
        yield* TestClock.adjust("1 second");
        expect(yield* Queue.take(watchedPath)).toBe(codexHome);
        yield* Deferred.succeed(settleWatch, undefined).pipe(
          Effect.delay("1 millis"),
          Effect.forkChild,
        );
        yield* TestClock.adjust("251 millis");
      });

      const signedIn = yield* nextSnapshot(({ status }) => status === "ready");
      expect(yield* Queue.take(watchedPath)).toBe(codexHome);
      yield* Deferred.succeed(settleWatch, undefined);
      yield* Deferred.succeed(startProbes, undefined);
      expect((yield* Fiber.join(signedIn)).auth.email).toBe("old@example.test");
      const beforeHelper = processes.length;
      // The helper takes its spawner from the caller.
      yield* instance.snapshotForCwd!(nextHome).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      expect(processes).toHaveLength(beforeHelper + 1);
      const helper = processes[beforeHelper]!;
      expect(yield* Deferred.isDone(helper.closed)).toBe(false);

      const retired = yield* nextSnapshot(({ status }) => status !== "ready");
      yield* moveHome(undefined);
      yield* Deferred.await(helper.closed);
      const gone = yield* Fiber.join(retired);
      expect(gone.status).toBe("error");
      expect(gone.auth.status).not.toBe("authenticated");
      expect(gone.auth.email).toBeUndefined();

      const recovered = yield* nextSnapshot(({ status }) => status === "ready");
      yield* moveHome("new@example.test");
      expect((yield* Fiber.join(recovered)).auth.email).toBe("new@example.test");
    }),
  );
});
