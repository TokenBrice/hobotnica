import {
  CommandId,
  DEFAULT_AUTOMATIC_GIT_FETCH_INTERVAL,
  DEFAULT_MODEL,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  DEFAULT_SERVER_SETTINGS,
  isListedThreadLineage,
  type ModelSelection,
  type Project,
  ProjectId,
  ProviderInstanceId,
} from "@hobotnica/contracts";
import { resolveProjectSettings } from "@hobotnica/shared/projectSettings";
import * as Cause from "effect/Cause";
import * as Console from "effect/Console";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import { HttpServer } from "effect/http";

import * as ServerConfig from "./config.ts";
import { flushCompileCache } from "./compileCache.ts";
import * as ExternalLauncher from "./process/externalLauncher.ts";
import * as EffectWorker from "./orchestration-v2/EffectWorker.ts";
import * as Orchestrator from "./orchestration-v2/Orchestrator.ts";
import * as ProviderRuntimeRecovery from "./orchestration-v2/ProviderRuntimeRecoveryService.ts";
import * as ProviderSessionManager from "./orchestration-v2/ProviderSessionManager.ts";
import * as ThreadLaunch from "./orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "./orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "./project/ProjectService.ts";
import * as GitVcsDriver from "./vcs/GitVcsDriver.ts";
import { AutomaticPullTarget } from "./vcs/GitVcsDriverCore.process.ts";
import { VcsAutomaticFetchInterval } from "./vcs/VcsAutomaticFetchInterval.ts";
import * as ProjectStore from "./orchestration-v2/ProjectStore.ts";
import * as ServerLifecycleEvents from "./serverLifecycleEvents.ts";
import * as ServerSettings from "./serverSettings.ts";
import { forkParked, forkParkedFiber } from "./serverActivation.ts";
import * as LocalAuth from "./security/LocalAuth.ts";
import { headlessServeOutput, resolveListeningPort, resolveLocalOrigin } from "./startupAccess.ts";

export class ServerRuntimeStartupError extends Schema.TaggedError<ServerRuntimeStartupError>()(
  "ServerRuntimeStartupError",
  {
    mode: ServerConfig.RuntimeMode,
    host: Schema.NullOr(Schema.String),
    port: Schema.Number,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return "Server runtime startup failed before command readiness.";
  }
}

export class ServerRuntimeStartup extends Context.Service<
  ServerRuntimeStartup,
  {
    readonly awaitCommandReady: Effect.Effect<void, ServerRuntimeStartupError>;
    readonly markHttpListening: Effect.Effect<void>;
    readonly enqueueCommand: <A, E>(
      effect: Effect.Effect<A, E>,
    ) => Effect.Effect<A, E | ServerRuntimeStartupError>;
  }
>()("hobotnica/serverRuntimeStartup") {}

interface QueuedCommand {
  readonly run: Effect.Effect<void, never>;
}

type CommandReadinessState = "pending" | "ready" | ServerRuntimeStartupError;

interface CommandGate {
  readonly awaitCommandReady: Effect.Effect<void, ServerRuntimeStartupError>;
  readonly signalCommandReady: Effect.Effect<void>;
  readonly failCommandReady: (error: ServerRuntimeStartupError) => Effect.Effect<void>;
  readonly enqueueCommand: <A, E>(
    effect: Effect.Effect<A, E>,
  ) => Effect.Effect<A, E | ServerRuntimeStartupError>;
}

const settleQueuedCommand = <A, E>(deferred: Deferred.Deferred<A, E>, exit: Exit.Exit<A, E>) =>
  Exit.isSuccess(exit)
    ? Deferred.succeed(deferred, exit.value)
    : Deferred.failCause(deferred, exit.cause);

export const makeCommandGate = Effect.gen(function* () {
  const commandReady = yield* Deferred.make<void, ServerRuntimeStartupError>();
  const commandQueue = yield* Queue.unbounded<QueuedCommand>();
  const commandReadinessState = yield* Ref.make<CommandReadinessState>("pending");

  const commandWorker = Effect.forever(
    Queue.take(commandQueue).pipe(Effect.flatMap((command) => command.run)),
  );
  yield* Effect.forkScoped(commandWorker);

  const enqueueCommand = Effect.fn("serverRuntimeStartup.enqueueCommand")(function* <A, E>(
    effect: Effect.Effect<A, E>,
  ): Effect.fn.Return<A, E | ServerRuntimeStartupError> {
    const readinessState = yield* Ref.get(commandReadinessState);
    if (readinessState === "ready") {
      return yield* effect;
    }
    if (readinessState !== "pending") {
      return yield* readinessState;
    }

    const result = yield* Deferred.make<A, E | ServerRuntimeStartupError>();
    yield* Queue.offer(commandQueue, {
      run: Deferred.await(commandReady).pipe(
        Effect.flatMap(() => effect),
        Effect.exit,
        Effect.flatMap((exit) => settleQueuedCommand(result, exit)),
      ),
    });
    return yield* Deferred.await(result);
  });

  return {
    awaitCommandReady: Deferred.await(commandReady),
    signalCommandReady: Effect.gen(function* () {
      yield* Ref.set(commandReadinessState, "ready");
      yield* Deferred.succeed(commandReady, undefined).pipe(Effect.orDie);
    }),
    failCommandReady: Effect.fn("serverRuntimeStartup.failCommandReady")(function* (error) {
      yield* Ref.set(commandReadinessState, error);
      yield* Deferred.fail(commandReady, error).pipe(Effect.orDie);
    }),
    enqueueCommand,
  } satisfies CommandGate;
});

const getAutoBootstrapThreadModelSelection = (): ModelSelection => ({
  instanceId: ProviderInstanceId.make("codex"),
  model: DEFAULT_MODEL,
});

export const autoPullProjects = Effect.fn("autoPullProjects")(function* (
  projects: ReadonlyArray<Pick<Project, "id" | "workspaceRoot" | "autoPull">>,
  settings = DEFAULT_SERVER_SETTINGS,
) {
  const git = yield* GitVcsDriver.GitVcsDriver;
  const workspaceRoots = [
    ...new Set(
      projects
        .filter((project) => resolveProjectSettings(settings, project.id).settings.defaultAutoPull)
        .map((project) => project.workspaceRoot),
    ),
  ];

  yield* Effect.forEach(
    workspaceRoots,
    (cwd) =>
      Effect.gen(function* () {
        // Startup checks once, so it waits for the fetch rather than reading the old references.
        const status = yield* git
          .statusDetails(cwd)
          .pipe(Effect.provideService(GitVcsDriver.AwaitStatusFetch, true));
        if (
          !status.isRepo ||
          !status.isDefaultBranch ||
          !status.hasUpstream ||
          status.hasWorkingTreeChanges ||
          status.aheadCount > 0
        ) {
          yield* Effect.logDebug("Skipped automatic project pull", {
            cwd,
            reason: !status.isRepo
              ? "not-a-repository"
              : !status.isDefaultBranch
                ? "not-on-default-branch"
                : !status.hasUpstream
                  ? "no-upstream"
                  : status.hasWorkingTreeChanges
                    ? "working-tree-changes"
                    : "local-commits",
          });
          return;
        }

        const { branch } = status;
        if (status.behindCount <= 0 || !branch) return;
        const oid = yield* git.readStatusRefreshRefs(cwd, { branch });
        if (!oid) return;
        const local = yield* git.statusDetailsLocal(cwd, { includeBranchChanges: false });
        if (
          !local.isRepo ||
          !local.isDefaultBranch ||
          local.branch !== branch ||
          !local.hasUpstream ||
          local.hasWorkingTreeChanges ||
          local.aheadCount > 0 ||
          local.behindCount <= 0
        )
          return;

        const result = yield* git
          .pullCurrentBranch(cwd)
          .pipe(Effect.provideService(AutomaticPullTarget, { branch, oid }));
        yield* Effect.logDebug("Automatic project pull completed", {
          cwd,
          status: result.status,
          refName: result.refName,
        });
      }).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Automatic project pull failed", {
            cwd,
            cause,
          }),
        ),
      ),
    { concurrency: 4, discard: true },
  );
});

const bootstrapProjectFromCwd = Effect.gen(function* () {
  const random = yield* SecureRandom.SecureRandom;
  const randomUUID = random.uuidV4();
  const serverConfig = yield* ServerConfig.ServerConfig;
  const projects = yield* ProjectService.ProjectService;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const threadLaunch = yield* ThreadLaunch.ThreadLaunchService;
  const path = yield* Path.Path;

  const threadModelSelection = getAutoBootstrapThreadModelSelection();
  const bootstrapped = yield* projects
    .bootstrap({
      commandId: CommandId.make(yield* randomUUID),
      projectId: ProjectId.make(yield* randomUUID),
      title: path.basename(serverConfig.cwd) || "project",
      workspaceRoot: serverConfig.cwd,
    })
    .pipe(
      // A folder the project rules refuse must not stop the server from starting there.
      Effect.catchTags({
        ProjectInvalidError: (error) =>
          Effect.logWarning("Skipped bootstrap project", { detail: error.detail }).pipe(
            Effect.as(undefined),
          ),
      }),
    );
  if (bootstrapped === undefined) return;
  const { project } = bootstrapped;
  const existingThread = (yield* threads.listActiveShellIndex()).find(
    (thread) => thread.projectId === project.id && isListedThreadLineage(thread.lineage),
  );
  if (existingThread !== undefined) return;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const settings = yield* serverSettings.getSettings;
  yield* threadLaunch
    .launch({
      commandId: CommandId.make(yield* randomUUID),
      projectId: project.id,
      title: "New thread",
      modelSelection:
        resolveProjectSettings(settings, project.id, project).settings.defaultModelSelection ??
        threadModelSelection,
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
      runtimeMode: resolveProjectSettings(settings, project.id, project).settings
        .defaultRuntimeMode,
      workspaceStrategy: { type: "root" },
      createdBy: "system",
      creationSource: "server",
    })
    .pipe(
      // The bootstrap thread is optional; its launch must not prevent opening the app.
      Effect.catchTags({
        ThreadManagementProviderInstanceDisabledError: (error) =>
          Effect.logInfo("Skipped bootstrap thread because its provider instance is disabled", {
            projectId: project.id,
            instanceId: error.instanceId,
          }).pipe(Effect.asVoid),
        ThreadLaunchError: (error) =>
          Effect.logWarning("Failed to launch bootstrap thread", {
            projectId: project.id,
            operation: error.operation,
          }).pipe(Effect.asVoid),
      }),
    );
});

/** @public */
export const resolveStartupBrowserTarget = Effect.gen(function* () {
  const serverConfig = yield* ServerConfig.ServerConfig;
  const localAuth = yield* LocalAuth.LocalAuth;
  const { address } = yield* HttpServer.HttpServer;
  const baseTarget =
    serverConfig.devUrl?.toString() ??
    // The bound port, because a configured 0 names no address.
    resolveLocalOrigin(serverConfig.host, resolveListeningPort(address, serverConfig.port));
  return serverConfig.mode === "desktop" ? baseTarget : yield* localAuth.buildLaunchUrl(baseTarget);
});

/** Prints the single-use local launch URL to stdout only; logger records reach trace files and collectors. */
export const announceStartupPairingUrl = (launchUrl: string) =>
  Effect.logInfo("Authentication required. Open Hobotnica using the launch URL.").pipe(
    Effect.andThen(Console.log(`  launchUrl: ${launchUrl}`)),
  );

// Launch nonces belong only in announceStartupPairingUrl's stdout output.
export const logBrowserAutoOpenUnavailable = Effect.logInfo("browser auto-open unavailable", {
  hint: "Open the launch URL above in your browser.",
});

export const maybeOpenBrowser = Effect.fn("serverRuntimeStartup.maybeOpenBrowser")(function* (
  target: string,
) {
  const serverConfig = yield* ServerConfig.ServerConfig;
  if (serverConfig.noBrowser) {
    return;
  }
  const externalLauncher = yield* ExternalLauncher.ExternalLauncher;

  yield* externalLauncher.launchBrowser(target).pipe(
    // The target carries the pairing token, and a failed launch records its
    // command line on the span, so this call stays out of traces.
    Effect.withTracerEnabled(false),
    Effect.catch(() => logBrowserAutoOpenUnavailable),
  );
});

const runStartupPhase = <A, E, R>(phase: string, effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    // Use span attributes; annotations would follow long-lived forked fibers for the server's lifetime.
    Effect.withSpan(`server.startup.${phase}`, { attributes: { "startup.phase": phase } }),
  );

interface StartupOptions {
  readonly activate?: Effect.Effect<void>;
  readonly awaitAuxiliaryParked?: Effect.Effect<void>;
  readonly abort?: (error: ServerRuntimeStartupError) => Effect.Effect<void>;
}

const make = Effect.fn("serverRuntimeStartup.make")(function* (options?: StartupOptions) {
  const serverConfig = yield* ServerConfig.ServerConfig;
  const providerRuntimeRecovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const providerSessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
  const lifecycleEvents = yield* ServerLifecycleEvents.ServerLifecycleEvents;
  const serverSettings = yield* ServerSettings.ServerSettingsService;

  const commandGate = yield* makeCommandGate;
  const httpListening = yield* Deferred.make<void>();
  const effectWorkerFiber = yield* Ref.make<Fiber.Fiber<void, never> | null>(null);

  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      yield* commandGate.failCommandReady(
        new ServerRuntimeStartupError({
          mode: serverConfig.mode,
          host: serverConfig.host ?? null,
          port: serverConfig.port,
          cause: "Server runtime is shutting down.",
        }),
      );
      const workerFiber = yield* Ref.getAndSet(effectWorkerFiber, null);
      if (workerFiber !== null) {
        yield* Fiber.interrupt(workerFiber).pipe(Effect.ignore);
      }
      yield* providerRuntimeRecovery.prepareForShutdown.pipe(
        Effect.ensuring(providerSessions.shutdown),
      );
      const reconciliation = yield* providerRuntimeRecovery.reconcile("shutdown");
      yield* Effect.logInfo("V2 orchestration shutdown reconciliation completed", reconciliation);
    }).pipe(
      Effect.withSpan("server.shutdown"),
      Effect.catchCause((cause) =>
        Effect.logWarning("V2 orchestration shutdown reconciliation failed", {
          cause: Cause.pretty(cause),
        }),
      ),
    ),
  );

  const startup = Effect.gen(function* () {
    yield* Effect.logDebug("startup phase: starting server settings runtime");
    yield* runStartupPhase(
      "settings.start",
      serverSettings.start.pipe(
        Effect.catch((error) =>
          Effect.logWarning("failed to start server settings runtime", {
            path: error.settingsPath,
            operation: error.operation,
            providerInstanceId: error.providerInstanceId,
            environmentVariable: error.environmentVariable,
            cause: error.cause,
          }),
        ),
      ),
    );

    const recovery = yield* runStartupPhase(
      "orchestration-v2.recovery",
      providerRuntimeRecovery.recover,
    );
    yield* runStartupPhase(
      "orchestration-v2.delegated-tasks.recover",
      orchestrator.recoverDelegatedTasks.pipe(Effect.andThen(orchestrator.startTaskTimeouts)),
    );
    yield* runStartupPhase(
      "orchestration-v2.effect-worker.start",
      forkParkedFiber(EffectWorker.runDaemon).pipe(
        Effect.flatMap((fiber) => Ref.set(effectWorkerFiber, fiber)),
      ),
    );
    if (serverConfig.autoBootstrapProjectFromCwd) {
      yield* runStartupPhase("project.autobootstrap", bootstrapProjectFromCwd);
    }
    yield* Effect.logInfo("V2 orchestration recovery completed", recovery);
    // Runs after activation: the status check fetches every enabled project's
    // remote, and awaiting it here held command readiness for that long.
    const projectStore = yield* ProjectStore.ProjectStoreV2;
    const automaticFetchInterval = yield* VcsAutomaticFetchInterval;
    const autoPullEnabledProjects = Effect.gen(function* () {
      const projects = yield* projectStore.listShells();
      const settings = yield* serverSettings.getSettings;
      yield* autoPullProjects(projects, settings);
    }).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Failed to load projects for automatic pull", { cause }),
      ),
    );
    // Status subscriptions only poll roots someone views, so unviewed roots are pulled here.
    // Auto-pull is an explicit per-project opt-in, so it runs without UI presence.
    const autoPullOnFetchInterval = Effect.gen(function* () {
      const interval = yield* automaticFetchInterval;
      yield* Effect.sleep(
        Duration.isZero(interval) ? DEFAULT_AUTOMATIC_GIT_FETCH_INTERVAL : interval,
      );
      if (!Duration.isZero(interval)) {
        yield* autoPullEnabledProjects;
      }
    }).pipe(Effect.forever);
    yield* runStartupPhase("projects.auto-pull", autoPullEnabledProjects).pipe(
      Effect.andThen(autoPullOnFetchInterval),
      forkParked,
    );

    yield* forkParked(
      Effect.gen(function* () {
        if (serverConfig.startupPresentation === "headless") {
          yield* Effect.logDebug("startup phase: headless access info");
          const output = yield* headlessServeOutput({
            serviceManaged: serverConfig.serviceManaged === true,
          });
          yield* runStartupPhase("headless.output", Console.log(output));
        } else {
          yield* Effect.logDebug("startup phase: browser open check");
          const startupBrowserTarget = yield* resolveStartupBrowserTarget;
          if (serverConfig.mode !== "desktop") {
            yield* announceStartupPairingUrl(startupBrowserTarget);
          }
          yield* runStartupPhase("browser.open", maybeOpenBrowser(startupBrowserTarget));
        }
      }),
    );

    yield* Effect.logDebug("startup phase: waiting for http listener");
    yield* runStartupPhase("http.wait", Deferred.await(httpListening));
    yield* runStartupPhase("auxiliary-roots.parked", options?.awaitAuxiliaryParked ?? Effect.void);

    yield* options?.activate ?? Effect.void;
    yield* Effect.logDebug("Accepting commands");
    yield* commandGate.signalCommandReady;
    yield* lifecycleEvents.markReady;
    yield* Effect.logDebug("startup phase: complete");
    yield* flushCompileCache;
  }).pipe(
    Effect.withSpan("server.startup", {
      kind: "server",
      root: true,
      attributes: {
        "server.mode": serverConfig.mode,
        "server.port": serverConfig.port,
        "server.host": serverConfig.host ?? "default",
      },
    }),
  );

  yield* Effect.forkScoped(
    Effect.exit(startup).pipe(
      Effect.flatMap((startupExit) => {
        if (Exit.isSuccess(startupExit)) return Effect.void;
        const error = new ServerRuntimeStartupError({
          mode: serverConfig.mode,
          host: serverConfig.host ?? null,
          port: serverConfig.port,
          cause: startupExit.cause,
        });
        return Effect.logError("server runtime startup failed", {
          cause: Cause.pretty(startupExit.cause),
        }).pipe(
          Effect.andThen(commandGate.failCommandReady(error)),
          Effect.andThen(options?.abort?.(error) ?? Effect.void),
        );
      }),
    ),
  );

  return {
    awaitCommandReady: commandGate.awaitCommandReady,
    markHttpListening: Deferred.succeed(httpListening, undefined),
    enqueueCommand: commandGate.enqueueCommand,
  } satisfies ServerRuntimeStartup["Service"];
});

/**
 * Runs the server layer until it stops or `abort` ends it. Startup runs in a background fiber, so
 * its failure must close the layer's scope or the process keeps the ownership lock and port.
 */
export const launch = Effect.fnUntraced(function* <A, E, R>(
  makeLayer: (abort: NonNullable<StartupOptions["abort"]>) => Layer.Layer<A, E, R>,
) {
  const failed = yield* Deferred.make<never, ServerRuntimeStartupError>();
  return yield* Effect.raceFirst(
    Layer.launch(makeLayer((error) => Deferred.fail(failed, error).pipe(Effect.asVoid))),
    Deferred.await(failed),
  );
});

export const layerWithOptions = (options?: StartupOptions) =>
  Layer.effect(ServerRuntimeStartup, make(options));
