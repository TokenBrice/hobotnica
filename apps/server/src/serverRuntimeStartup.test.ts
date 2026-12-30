import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  ProviderInstanceId,
  ProviderDriverKind,
  CommandId,
} from "@hobotnica/contracts";
import { DEFAULT_SIGNAL_EXPORT } from "@hobotnica/shared/observability";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as OtelEnvironment from "./lib/otelEnvironment.ts";
import { HttpServer } from "effect/http";
import * as NetAddress from "effect/net/NetAddress";
import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as GitVcsDriver from "./vcs/GitVcsDriver.ts";
import { AutomaticPullTarget } from "./vcs/GitVcsDriverCore.process.ts";

import * as ServerConfig from "./config.ts";
import * as ServerRuntimeStartup from "./serverRuntimeStartup.ts";
import * as LocalAuth from "./security/LocalAuth.ts";
import * as EffectWorker from "./orchestration-v2/EffectWorker.ts";
import * as Orchestrator from "./orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "./orchestration-v2/ProjectStore.ts";
import * as ProviderRuntimeRecovery from "./orchestration-v2/ProviderRuntimeRecoveryService.ts";
import * as ProviderSessionManager from "./orchestration-v2/ProviderSessionManager.ts";
import * as ThreadLaunch from "./orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "./orchestration-v2/ThreadManagementService.ts";
import * as ExternalLauncher from "./process/externalLauncher.ts";
import * as ProjectService from "./project/ProjectService.ts";
import { ServerActivation } from "./serverActivation.ts";
import * as ServerLifecycleEvents from "./serverLifecycleEvents.ts";
import * as ServerSettings from "./serverSettings.ts";
import * as ServerSecretStore from "./security/ServerSecretStore.ts";

it.effect.each([
  "disabled-codex",
  "disabled-default",
  "launch-failure",
  "project-failure",
  "project-refused",
] as const)("keeps bootstrap launch failures separate from project failures: %s", (scenario) =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("bootstrap-project");
    const instanceId = ProviderInstanceId.make(
      scenario === "disabled-default" ? "custom" : "codex",
    );
    let bootstrapAttempted = false;
    let launchAttempted = false;
    const activating = yield* Deferred.make<void>();
    const activate = yield* Deferred.make<void>();
    const recovery = {
      terminalizedRuns: 0,
      stoppedSessions: 0,
      closedRequests: 0,
      retiredEffects: 0,
      requeuedEffects: 0,
    };
    const dependencies = Layer.mergeAll(
      NodeCrypto.layer,
      Path.layer,
      Layer.mock(ServerConfig.ServerConfig)({
        ...(yield* ServerConfig.deriveServerPaths("/bootstrap-project", undefined).pipe(
          Effect.provide(Path.layer),
        )),
        baseDir: "/bootstrap-project",
        logLevel: "Error",
        traceMinLevel: "Info",
        traceTimingEnabled: false,
        traceBatchWindowMs: 200,
        traceMaxBytes: 1024,
        traceMaxFiles: 1,
        otlpTracesUrl: undefined,
        otlpMetricsUrl: undefined,
        otlpLogsUrl: undefined,
        otlpTracesExport: DEFAULT_SIGNAL_EXPORT,
        otlpMetricsExport: DEFAULT_SIGNAL_EXPORT,
        otlpLogsExport: DEFAULT_SIGNAL_EXPORT,
        otelEnvironment: OtelEnvironment.none,
        staticDir: undefined,
        devAllowedOrigins: [],
        logWebSocketEvents: false,
        mode: "web",
        cwd: "/bootstrap-project",
        host: "localhost",
        port: 3773,
        devUrl: undefined,
        noBrowser: true,
        startupPresentation: "browser",
        autoBootstrapProjectFromCwd: true,
      }),
      Layer.mock(ProviderRuntimeRecovery.ProviderRuntimeRecoveryService)({
        recover: Effect.succeed(recovery),
        prepareForShutdown: Effect.void,
        reconcile: () => Effect.succeed(recovery),
      }),
      Layer.mock(Orchestrator.OrchestratorV2)({
        recoverDelegatedTasks: Effect.void,
        startTaskTimeouts: Effect.void,
      }),
      Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({ shutdown: Effect.void }),
      Layer.mock(EffectWorker.OrchestrationEffectWorkerV2)({ runOnce: () => Effect.never }),
      ServerLifecycleEvents.layer,
      Layer.mock(ServerSettings.ServerSettingsService)({
        start: Effect.void,
        getSettings: Effect.succeed({
          ...DEFAULT_SERVER_SETTINGS,
          defaultModelSelection:
            scenario === "disabled-default" ? { instanceId, model: "custom-model" } : null,
          providerInstances: {
            [instanceId]: {
              driver: ProviderDriverKind.make("codex"),
              enabled: false,
              config: {},
            },
          },
        }),
      }),
      Layer.mock(ProjectStore.ProjectStoreV2)({}),
      Layer.mock(ProjectService.ProjectService)({
        bootstrap: (input) => {
          bootstrapAttempted = true;
          assert.equal(input.workspaceRoot, "/bootstrap-project");
          return scenario === "project-failure"
            ? Effect.die("project bootstrap failed")
            : scenario === "project-refused"
              ? Effect.fail(
                  new ProjectService.ProjectInvalidError({ projectId, detail: "refused folder" }),
                )
              : Effect.succeed({
                  created: true,
                  project: {
                    id: projectId,
                    title: "Project",
                    workspaceRoot: "/bootstrap-project",
                    repositoryIdentity: null,
                    faviconPath: null,
                    scripts: [],
                    createdAt: "2026-01-01T00:00:00Z",
                    updatedAt: "2026-01-01T00:00:00Z",
                    deletedAt: null,
                    defaultModelSelection:
                      scenario === "disabled-default"
                        ? { instanceId, model: "custom-model" }
                        : null,
                  },
                });
        },
      }),
      Layer.mock(ThreadManagement.ThreadManagementService)({
        listActiveShellIndex: () => Effect.succeed([]),
      }),
      Layer.mock(ThreadLaunch.ThreadLaunchService)({
        launch: (input) => {
          launchAttempted = true;
          assert.equal(input.projectId, projectId);
          assert.equal(input.modelSelection.instanceId, instanceId);
          return scenario === "launch-failure"
            ? Effect.fail(
                new ThreadLaunch.ThreadLaunchError({
                  operation: "create-thread",
                  commandId: CommandId.make("bootstrap-command"),
                  projectId,
                  cause: "test launch failure",
                }),
              )
            : Effect.fail(
                new ThreadManagement.ThreadManagementProviderInstanceDisabledError({
                  projectId,
                  instanceId,
                }),
              );
        },
      }),
      Layer.mock(GitVcsDriver.GitVcsDriver)({}),
      FileSystem.layerNoop({}),
      Layer.mock(ServerSecretStore.ServerSecretStore)({ get: () => Effect.succeedNone }),
      Layer.mock(LocalAuth.LocalAuth)({}),
      Layer.mock(ExternalLauncher.ExternalLauncher)({}),
      Layer.mock(HttpServer.HttpServer)({
        address: NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", 3773),
      }),
    );
    yield* Effect.gen(function* () {
      const startup = yield* ServerRuntimeStartup.ServerRuntimeStartup;
      const lifecycle = yield* ServerLifecycleEvents.ServerLifecycleEvents;
      const ready = yield* lifecycle.awaitReady.pipe(Effect.forkScoped({ startImmediately: true }));
      yield* startup.markHttpListening;
      if (scenario === "project-failure") {
        assert.isTrue(Exit.isFailure(yield* Effect.exit(startup.awaitCommandReady)));
      } else {
        yield* Deferred.await(activating);
      }
      assert.isTrue(bootstrapAttempted);
      assert.equal(
        launchAttempted,
        scenario !== "project-failure" && scenario !== "project-refused",
      );
      assert.isUndefined(ready.pollUnsafe());
      if (scenario !== "project-failure") {
        yield* Deferred.succeed(activate, undefined);
        yield* startup.awaitCommandReady;
        yield* Fiber.join(ready);
      }
    }).pipe(
      Effect.provide(
        ServerRuntimeStartup.layerWithOptions({
          activate: Deferred.succeed(activating, undefined).pipe(
            Effect.andThen(Deferred.await(activate)),
          ),
        }).pipe(Layer.provideMerge(dependencies)),
      ),
      Effect.provideService(ServerActivation, Effect.never),
    );
  }),
);

it.effect("queues commands until startup signals readiness", () =>
  Effect.gen(function* () {
    const gate = yield* ServerRuntimeStartup.makeCommandGate;
    const count = yield* Ref.make(0);
    const queued = yield* gate
      .enqueueCommand(Ref.updateAndGet(count, (value) => value + 1))
      .pipe(Effect.forkScoped);

    yield* Effect.yieldNow;
    assert.equal(yield* Ref.get(count), 0);
    yield* gate.signalCommandReady;
    assert.equal(yield* Fiber.join(queued), 1);
  }),
);

it.effect("enqueueCommand fails queued work when readiness fails", () =>
  Effect.gen(function* () {
    const commandGate = yield* ServerRuntimeStartup.makeCommandGate;
    const failure = yield* Deferred.make<void, never>();

    const queuedCommandFiber = yield* commandGate
      .enqueueCommand(Deferred.await(failure).pipe(Effect.as("should-not-run")))
      .pipe(Effect.forkScoped);

    yield* commandGate.failCommandReady(
      new ServerRuntimeStartup.ServerRuntimeStartupError({
        mode: "web",
        host: "127.0.0.1",
        port: 3773,
        cause: new Error("test startup failure"),
      }),
    );

    const error = yield* Effect.flip(Fiber.join(queuedCommandFiber));
    assert.equal(error.message, "Server runtime startup failed before command readiness.");
  }),
);

it.effect("automatic pull only updates enabled, behind, clean default-branch checkouts", () =>
  Effect.gen(function* () {
    const pulled: Array<{ cwd: string; target: typeof AutomaticPullTarget.Service }> = [];
    const oid = "a".repeat(40);
    const status = (cwd: string) => ({
      branch: cwd === "/detached" ? null : "main",
      isRepo: true,
      isDefaultBranch: cwd !== "/feature",
      hasUpstream: true,
      hasWorkingTreeChanges: cwd === "/dirty",
      aheadCount: cwd === "/ahead" ? 1 : 0,
      behindCount: cwd === "/current" ? 0 : 1,
    });
    const git = {
      statusDetails: (cwd: string) => Effect.succeed(status(cwd)),
      readStatusRefreshRefs: (cwd: string, { branch }: { branch: string }) =>
        Effect.succeed(cwd === "/missing" || branch !== "main" ? null : oid),
      statusDetailsLocal: (cwd: string) =>
        Effect.succeed({
          ...status(cwd),
          branch: cwd === "/switched" ? "different" : "main",
          hasWorkingTreeChanges: cwd === "/edited",
        }),
      pullCurrentBranch: (cwd: string) =>
        Effect.map(AutomaticPullTarget, (target) => {
          pulled.push({ cwd, target });
          return {
            status: "pulled" as const,
            refName: "main",
            upstreamRef: "origin/main",
          };
        }),
    } as unknown as GitVcsDriver.GitVcsDriver["Service"];
    const project = (workspaceRoot: string) =>
      ({ id: ProjectId.make(workspaceRoot), workspaceRoot }) as never;
    const overrides = (entries: Record<string, boolean>) => ({
      ...DEFAULT_SERVER_SETTINGS,
      projectSettingsOverrides: Object.fromEntries(
        Object.entries(entries).map(([root, defaultAutoPull]) => [
          ProjectId.make(root),
          { defaultAutoPull },
        ]),
      ),
    });

    yield* ServerRuntimeStartup.autoPullProjects(
      [
        project("/clean"),
        project("/current"),
        project("/dirty"),
        project("/ahead"),
        project("/feature"),
        project("/disabled"),
      ],
      overrides({
        "/clean": true,
        "/current": true,
        "/dirty": true,
        "/ahead": true,
        "/feature": true,
        "/disabled": false,
      }),
    ).pipe(Effect.provideService(GitVcsDriver.GitVcsDriver, git));

    assert.deepStrictEqual(pulled, [{ cwd: "/clean", target: { branch: "main", oid } }]);

    pulled.length = 0;
    yield* ServerRuntimeStartup.autoPullProjects(
      [
        project("/inherited"),
        project("/opted-out"),
        project("/dirty"),
        project("/detached"),
        project("/missing"),
        project("/switched"),
        project("/edited"),
      ],
      { ...overrides({ "/opted-out": false }), defaultAutoPull: true },
    ).pipe(Effect.provideService(GitVcsDriver.GitVcsDriver, git));
    assert.deepStrictEqual(pulled, [{ cwd: "/inherited", target: { branch: "main", oid } }]);
  }),
);

const emptyRecovery = {
  terminalizedRuns: 0,
  stoppedSessions: 0,
  closedRequests: 0,
  retiredEffects: 0,
  requeuedEffects: 0,
};

const headlessDependencies = (input: {
  readonly serviceManaged: boolean;
  readonly onLaunchNonce?: () => void;
  readonly recover?: ProviderRuntimeRecovery.ProviderRuntimeRecoveryService["Service"]["recover"];
}) =>
  Effect.gen(function* () {
    return Layer.mergeAll(
      NodeCrypto.layer,
      Path.layer,
      Layer.succeed(HostProcess.Platform, "linux"),
      Layer.mock(ServerConfig.ServerConfig)({
        ...(yield* ServerConfig.deriveServerPaths("/headless-project", undefined).pipe(
          Effect.provide(Path.layer),
        )),
        baseDir: "/headless-project",
        logLevel: "Error",
        traceMinLevel: "Info",
        traceTimingEnabled: false,
        traceBatchWindowMs: 200,
        traceMaxBytes: 1024,
        traceMaxFiles: 1,
        otlpTracesUrl: undefined,
        otlpMetricsUrl: undefined,
        otlpLogsUrl: undefined,
        otlpTracesExport: DEFAULT_SIGNAL_EXPORT,
        otlpMetricsExport: DEFAULT_SIGNAL_EXPORT,
        otlpLogsExport: DEFAULT_SIGNAL_EXPORT,
        otelEnvironment: OtelEnvironment.none,
        staticDir: undefined,
        devAllowedOrigins: [],
        logWebSocketEvents: false,
        mode: "web",
        cwd: "/headless-project",
        host: "127.0.0.1",
        port: 3873,
        devUrl: undefined,
        noBrowser: true,
        startupPresentation: "headless",
        serviceManaged: input.serviceManaged,
        autoBootstrapProjectFromCwd: false,
      }),
      Layer.mock(ProviderRuntimeRecovery.ProviderRuntimeRecoveryService)({
        recover: input.recover ?? Effect.succeed(emptyRecovery),
        prepareForShutdown: Effect.void,
        reconcile: () => Effect.succeed(emptyRecovery),
      }),
      Layer.mock(Orchestrator.OrchestratorV2)({
        recoverDelegatedTasks: Effect.void,
        startTaskTimeouts: Effect.void,
      }),
      Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({ shutdown: Effect.void }),
      Layer.mock(EffectWorker.OrchestrationEffectWorkerV2)({ runOnce: () => Effect.never }),
      ServerLifecycleEvents.layer,
      Layer.mock(ServerSettings.ServerSettingsService)({
        start: Effect.void,
        getSettings: Effect.succeed(DEFAULT_SERVER_SETTINGS),
      }),
      Layer.mock(ProjectStore.ProjectStoreV2)({
        listShells: () => Effect.succeed([]),
      }),
      Layer.mock(ProjectService.ProjectService)({}),
      Layer.mock(ThreadManagement.ThreadManagementService)({
        listActiveShellIndex: () => Effect.succeed([]),
      }),
      Layer.mock(ThreadLaunch.ThreadLaunchService)({}),
      Layer.mock(GitVcsDriver.GitVcsDriver)({}),
      FileSystem.layerNoop({}),
      Layer.mock(ServerSecretStore.ServerSecretStore)({ get: () => Effect.succeedNone }),
      Layer.mock(LocalAuth.LocalAuth)({
        issueLaunchNonce: () =>
          Effect.sync(() => {
            input.onLaunchNonce?.();
            return { nonce: "test-launch-nonce", expiresAt: DateTime.makeUnsafe(0) };
          }),
      }),
      Layer.mock(ExternalLauncher.ExternalLauncher)({}),
      Layer.mock(HttpServer.HttpServer)({
        address: NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", 3873),
      }),
    );
  });

it.effect.each([false, true] as const)(
  "headless startup passes serviceManaged=%s to suppress launch nonces in managed services",
  (serviceManaged) =>
    Effect.gen(function* () {
      let nonceCalls = 0;
      const loggedOutput = yield* Deferred.make<string>();
      const baseConsole = yield* Console.Console;
      const dependencies = yield* headlessDependencies({
        serviceManaged,
        onLaunchNonce: () => {
          nonceCalls += 1;
        },
      });

      yield* Effect.gen(function* () {
        const startup = yield* ServerRuntimeStartup.ServerRuntimeStartup;
        yield* startup.markHttpListening;
        yield* startup.awaitCommandReady;
        const output = yield* Deferred.await(loggedOutput);
        if (serviceManaged) {
          assert.equal(nonceCalls, 0);
          assert.notInclude(output, "#nonce=");
          assert.include(output, "Connection string: http://127.0.0.1:3873");
        } else {
          assert.equal(nonceCalls, 1);
          assert.include(output, "#nonce=test-launch-nonce");
        }
      }).pipe(
        Effect.provide(
          ServerRuntimeStartup.layerWithOptions({
            activate: Effect.void,
            awaitAuxiliaryParked: Effect.void,
          }).pipe(Layer.provide(dependencies)),
        ),
        Effect.provideService(ServerActivation, Effect.void),
        Effect.provideService(Console.Console, {
          ...baseConsole,
          log: (...args: ReadonlyArray<unknown>) => {
            const line = String(args[0] ?? "");
            if (line.includes("Hobotnica server is ready.")) {
              Deferred.doneUnsafe(loggedOutput, Exit.succeed(line));
            }
          },
        }),
      );
    }),
);

it.effect.each(["before", "after"] as const)(
  "a startup failure %s activation ends the launch and releases what the server holds",
  (when) =>
    Effect.gen(function* () {
      const dependencies = yield* headlessDependencies({
        serviceManaged: true,
        ...(when === "before" ? { recover: Effect.die("recovery failed") } : {}),
      });
      let held = false;
      const ownership = Layer.effectDiscard(
        Effect.acquireRelease(
          Effect.sync(() => {
            held = true;
          }),
          () =>
            Effect.yieldNow.pipe(
              Effect.andThen(
                Effect.sync(() => {
                  held = false;
                }),
              ),
            ),
        ),
      );
      const listening = Layer.effectDiscard(
        Effect.flatMap(
          ServerRuntimeStartup.ServerRuntimeStartup,
          (startup) => startup.markHttpListening,
        ),
      );

      const error = yield* ServerRuntimeStartup.launch((abort) =>
        listening.pipe(
          Layer.provide(
            ServerRuntimeStartup.layerWithOptions({
              // Stands for any step that dies once the runtime state layer is already built.
              activate: Effect.sync(() => assert.isTrue(held)).pipe(
                Effect.andThen(Effect.die("activation failed")),
              ),
              abort,
            }),
          ),
          Layer.provide(dependencies),
          Layer.provideMerge(ownership),
        ),
      ).pipe(Effect.flip);

      assert.equal(error._tag, "ServerRuntimeStartupError");
      assert.isFalse(held);
    }).pipe(Effect.provideService(ServerActivation, Effect.never)),
);

it.effect("opens the bound port when the configured port is 0", () =>
  Effect.gen(function* () {
    const target = yield* ServerRuntimeStartup.resolveStartupBrowserTarget.pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.mock(ServerConfig.ServerConfig)({
            mode: "web",
            host: "::",
            port: 0,
            devUrl: undefined,
          } as never),
          Layer.mock(LocalAuth.LocalAuth)({
            buildLaunchUrl: (baseUrl) => Effect.succeed(`${baseUrl}/#nonce=test`),
          }),
          Layer.mock(HttpServer.HttpServer)({
            address: NetAddress.inetAddressFromIpStringUnsafe("::", 49152),
          }),
        ),
      ),
    );
    assert.equal(target, "http://[::1]:49152/#nonce=test");
  }),
);
