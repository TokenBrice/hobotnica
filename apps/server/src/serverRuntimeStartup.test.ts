import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  ProviderInstanceId,
  ProviderDriverKind,
  CommandId,
  EnvironmentId,
  type ServerLifecycleStreamEvent,
} from "@hobotnica/contracts";
import { DEFAULT_SIGNAL_EXPORT } from "@hobotnica/shared/observability";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as OtelEnvironment from "@hobotnica/shared/otelEnvironment";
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

import * as ServerConfig from "./config.ts";
import * as ServerRuntimeStartup from "./serverRuntimeStartup.ts";
import * as LocalAuth from "./security/LocalAuth.ts";
import * as ServerEnvironment from "./environment/ServerEnvironment.ts";
import * as Keybindings from "./keybindings.ts";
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
import { FencedWorkerInstances, WorkerFencing } from "./provider/worker/Fencing.ts";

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
    const events: ServerLifecycleStreamEvent[] = [];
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
        desktopBootstrapToken: undefined,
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
      Layer.mock(Keybindings.Keybindings)({ start: Effect.void }),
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
      Layer.mock(ServerLifecycleEvents.ServerLifecycleEvents)({
        publish: (event) =>
          Effect.sync(() => {
            const published = { ...event, sequence: events.length + 1 };
            events.push(published);
            return published;
          }),
      }),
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
      Layer.mock(ServerEnvironment.ServerEnvironment)({
        getDescriptor: Effect.succeed({
          environmentId: EnvironmentId.make("bootstrap-environment"),
          label: "Test environment",
          platform: { os: "linux", arch: "x64" },
          serverVersion: "0.0.0-test",
          capabilities: { repositoryIdentity: true },
        }),
      }),
      Layer.mock(ProjectStore.ProjectStoreV2)({}),
      Layer.mock(ProjectService.ProjectService)({
        bootstrap: () =>
          scenario === "project-failure"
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
                }),
      }),
      Layer.mock(ThreadManagement.ThreadManagementService)({
        countThreads: () => Effect.succeed(0),
        listActiveShellIndex: () => Effect.succeed([]),
      }),
      Layer.mock(ThreadLaunch.ThreadLaunchService)({
        launch: (input) => {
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
      yield* startup.markHttpListening;
      const ready = yield* Effect.exit(startup.awaitCommandReady);
      assert.equal(Exit.isSuccess(ready), scenario !== "project-failure");
      const welcome = events.find((event) => event.type === "welcome");
      if (scenario === "project-failure") {
        assert.isUndefined(welcome);
      } else {
        assert.isDefined(welcome);
        if (welcome?.type === "welcome") {
          assert.equal(
            welcome.payload.bootstrapProjectId,
            scenario === "project-refused" ? undefined : projectId,
          );
          assert.isUndefined(welcome.payload.bootstrapThreadId);
        }
      }
    }).pipe(
      Effect.provide(ServerRuntimeStartup.layerWithOptions().pipe(Layer.provide(dependencies))),
      Effect.provideService(ServerActivation, Effect.never),
    );
  }),
);

it.effect("interrupts the effect worker when awareness relay startup fails", () =>
  Effect.gen(function* () {
    const workerInterrupted = yield* Ref.make(false);
    const workerFiberRef = yield* Ref.make<Fiber.Fiber<void, never> | null>(null);

    const exit = yield* ServerRuntimeStartup.startEffectWorkerWithRelay({
      runWorker: Effect.never.pipe(Effect.ensuring(Ref.set(workerInterrupted, true))),
      startRelay: Effect.yieldNow.pipe(
        Effect.andThen(Effect.die("awareness relay startup failed")),
      ),
      workerFiberRef,
    }).pipe(Effect.exit);

    assert.isTrue(Exit.isFailure(exit));
    assert.isTrue(yield* Ref.get(workerInterrupted));
    assert.isNull(yield* Ref.get(workerFiberRef));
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
    const pulled: string[] = [];
    const git = {
      statusDetails: (cwd: string) =>
        Effect.succeed({
          isRepo: true,
          isDefaultBranch: cwd !== "/feature",
          hasUpstream: true,
          hasWorkingTreeChanges: cwd === "/dirty",
          aheadCount: cwd === "/ahead" ? 1 : 0,
          behindCount: cwd === "/current" ? 0 : 1,
        } as never),
      pullCurrentBranch: (cwd: string) =>
        Effect.sync(() => {
          pulled.push(cwd);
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

    assert.deepStrictEqual(pulled, ["/clean"]);

    pulled.length = 0;
    yield* ServerRuntimeStartup.autoPullProjects(
      [project("/inherited"), project("/opted-out"), project("/dirty")],
      { ...overrides({ "/opted-out": false }), defaultAutoPull: true },
    ).pipe(Effect.provideService(GitVcsDriver.GitVcsDriver, git));
    assert.deepStrictEqual(pulled, ["/inherited"]);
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
        desktopBootstrapToken: undefined,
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
      Layer.mock(Keybindings.Keybindings)({ start: Effect.void }),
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
      Layer.mock(ServerLifecycleEvents.ServerLifecycleEvents)({
        publish: (event) => Effect.succeed({ ...event, sequence: 1 }),
      }),
      Layer.mock(ServerSettings.ServerSettingsService)({
        start: Effect.void,
        getSettings: Effect.succeed(DEFAULT_SERVER_SETTINGS),
      }),
      Layer.mock(ServerEnvironment.ServerEnvironment)({
        getDescriptor: Effect.succeed({
          environmentId: EnvironmentId.make("headless-environment"),
          label: "Test environment",
          platform: { os: "linux", arch: "x64" },
          serverVersion: "0.0.0-test",
          capabilities: { repositoryIdentity: true },
        }),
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

it.effect.each([
  ["succeeds", true],
  ["fails", false],
] as const)(
  "fences leftover worker scopes before recovery and clears their records only if recovery %s",
  ([, recovers]) =>
    Effect.gen(function* () {
      const order: Array<string> = [];
      const codex = ProviderInstanceId.make("codex");
      const dependencies = Layer.mergeAll(
        yield* headlessDependencies({
          serviceManaged: true,
          recover: Effect.gen(function* () {
            const fenced = yield* FencedWorkerInstances;
            order.push(`recover:${[...fenced].join(",")}`);
            if (!recovers) return yield* Effect.die("recovery failed");
            return emptyRecovery;
          }),
        }),
        Layer.mock(WorkerFencing)({
          fenceLeftovers: Effect.sync(() => {
            order.push("fence");
            return {
              instances: new Set([codex]),
              acknowledge: Effect.sync(() => order.push("acknowledge")),
            };
          }),
        }),
      );
      yield* Effect.gen(function* () {
        const startup = yield* ServerRuntimeStartup.ServerRuntimeStartup;
        yield* startup.markHttpListening;
        const ready = yield* Effect.exit(startup.awaitCommandReady);
        assert.equal(Exit.isSuccess(ready), recovers);
        assert.deepEqual(
          order,
          recovers ? ["fence", "recover:codex", "acknowledge"] : ["fence", "recover:codex"],
        );
      }).pipe(
        Effect.provide(
          ServerRuntimeStartup.layerWithOptions({
            activate: Effect.void,
            awaitAuxiliaryParked: Effect.void,
          }).pipe(Layer.provide(dependencies)),
        ),
        Effect.provideService(ServerActivation, Effect.void),
        Effect.provideService(Console.Console, { ...(yield* Console.Console), log: () => {} }),
      );
    }),
);
