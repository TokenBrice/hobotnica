import * as NodeFS from "node:fs";
import * as DocumentText from "../../provider/DocumentText.ts";
import * as OtelEnvironment from "../../lib/otelEnvironment.ts";
import { DEFAULT_SIGNAL_EXPORT } from "@hobotnica/shared/observability";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type { ProviderDriverKind, ProviderReplayTranscript } from "@hobotnica/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as References from "effect/References";
import * as Scope from "effect/Scope";
import type * as SqlClient from "effect/sql/SqlClient";
import type { MigrationError } from "effect/sql/Migrator";
import type { SqlError } from "effect/sql/SqlError";

import { checkpointWorkspace } from "@hobotnica/provider-testing/replayWorkspace";
import * as ServerConfig from "../../config.ts";
import * as SqliteTestkit from "../../persistence/Sqlite.testkit.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as ThreadManagementService from "../ThreadManagementService.ts";
import * as McpProviderSessions from "@hobotnica/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import * as McpSessionRegistryTestkit from "../../mcp/McpSessionRegistry.testkit.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import * as CommandPolicy from "../CommandPolicy.ts";
import * as CommandReceiptStore from "../CommandReceiptStore.ts";
import * as ContextHandoffService from "../ContextHandoffService.ts";
import * as EffectOutbox from "../EffectOutbox.ts";
import * as EffectWorker from "../EffectWorker.ts";
import * as EventSink from "../EventSink.ts";
import * as ThreadViewers from "../ThreadViewers.ts";
import * as EventStoreTestkit from "../EventStore.testkit.ts";
import * as IdAllocator from "@hobotnica/provider-core/server/IdAllocator";
import * as Orchestrator from "../Orchestrator.ts";
import * as ProjectionMaintenance from "../ProjectionMaintenance.ts";
import * as ProjectionStore from "../ProjectionStore.ts";
import * as ProjectStore from "../ProjectStore.ts";
import * as ProviderAdapterRegistry from "../ProviderAdapterRegistry.ts";
import * as ProviderAdapterRegistryTestkit from "../ProviderAdapterRegistry.testkit.ts";
import * as ProviderAuthService from "../../provider/ProviderAuthService.ts";
import * as ProviderContinuationRequests from "@hobotnica/provider-core/server/ProviderContinuationRequests";
import * as ProviderContinuationService from "../ProviderContinuationService.ts";
import * as ProviderEventIngestor from "../ProviderEventIngestor.ts";
import * as ProviderInstallationGate from "../../provider/ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "../../provider/ProviderInstanceRegistry.ts";
import type * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import * as ProviderRegistryMock from "../../provider/testUtils/providerRegistryMock.ts";
import * as ProviderRuntimeRecoveryService from "../ProviderRuntimeRecoveryService.ts";
import * as ProviderSessionManager from "../ProviderSessionManager.ts";
import * as CommandOutputRecorder from "./CommandOutputRecorder.ts";
import * as ProviderSwitchService from "../ProviderSwitchService.ts";
import * as ProviderTurnControlService from "../ProviderTurnControlService.ts";
import * as ProviderTurnStartService from "../ProviderTurnStartService.ts";
import * as ProviderTurnStartServiceTestkit from "../ProviderTurnStartService.testkit.ts";
import * as RunExecutionService from "../RunExecutionService.ts";
import * as RunFinalizationService from "../RunFinalizationService.ts";
import * as ThreadTitleRegenerationService from "../ThreadTitleRegenerationService.ts";
import * as RuntimePolicy from "../RuntimePolicy.ts";
import * as TaskFolderStore from "../../workspace/TaskFolderStore.ts";
import * as TurnItemPositionStore from "../TurnItemPositionStore.ts";
import * as RuntimeRequestService from "../RuntimeRequestService.ts";
import * as ThreadCommandExecutor from "../ThreadCommandExecutor.ts";
import * as ThreadForkService from "../ThreadForkService.ts";
import { ThreadWorktreeRestore } from "../../workspace/restoreMissingWorktree.ts";
import {
  runOrchestratorV2Scenario,
  type OrchestratorV2ScenarioStepError,
  type OrchestratorV2Scenario,
  type OrchestratorV2ScenarioResult,
} from "./OrchestratorScenario.ts";
import {
  makeProviderReplayGate,
  type ProviderReplayGate,
} from "@hobotnica/provider-testing/replayGate";

// Many replays fail on purpose. Their expected error traces drown real failures, so opt in.
const REPLAY_LOG_LEVEL = process.env.HOBOTNICA_TEST_VERBOSE_LOGS === "1" ? "Error" : "Fatal";

export function makeReplayServerConfig(
  scenario: string,
): Effect.Effect<
  ServerConfig.ServerConfig["Service"],
  PlatformError.PlatformError,
  FileSystem.FileSystem | Path.Path | Scope.Scope
> {
  const safeScenario = scenario.replace(/[^a-z0-9_-]+/gi, "-");
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({
      prefix: `hobotnica-orchestration-v2-replay-${safeScenario}-`,
    });
    const stateDir = path.join(baseDir, "userdata");
    const logsDir = path.join(stateDir, "logs");
    const providerLogsDir = path.join(logsDir, "provider");
    const attachmentsDir = path.join(stateDir, "attachments");
    const worktreesDir = path.join(baseDir, "worktrees");
    const providerStatusCacheDir = path.join(baseDir, "caches");

    for (const directory of [
      stateDir,
      logsDir,
      providerLogsDir,
      attachmentsDir,
      worktreesDir,
      providerStatusCacheDir,
    ]) {
      yield* fs.makeDirectory(directory, { recursive: true });
    }

    return {
      logLevel: REPLAY_LOG_LEVEL,
      traceMinLevel: "Info",
      traceTimingEnabled: true,
      traceBatchWindowMs: 200,
      traceMaxBytes: 10 * 1024 * 1024,
      traceMaxFiles: 10,
      otelEnvironment: OtelEnvironment.none,
      otlpTracesUrl: undefined,
      otlpMetricsUrl: undefined,
      otlpLogsUrl: undefined,
      otlpTracesExport: DEFAULT_SIGNAL_EXPORT,
      otlpMetricsExport: DEFAULT_SIGNAL_EXPORT,
      otlpLogsExport: DEFAULT_SIGNAL_EXPORT,
      mode: "web",
      port: 0,
      host: undefined,
      cwd: process.cwd(),
      baseDir,
      staticDir: undefined,
      devUrl: undefined,
      devAllowedOrigins: [],
      noBrowser: false,
      startupPresentation: "browser",
      autoBootstrapProjectFromCwd: false,
      logWebSocketEvents: false,
      stateDir,
      dbPath: path.join(stateDir, "state.sqlite"),
      settingsPath: path.join(stateDir, "settings.json"),
      providerStatusCacheDir,
      worktreesDir,
      attachmentsDir,
      browserArtifactsDir: path.join(stateDir, "browser-artifacts"),
      logsDir,
      serverTracePath: path.join(logsDir, "server.trace.ndjson"),
      providerLogsDir,
      providerEventLogPath: path.join(providerLogsDir, "events.log"),
      environmentIdPath: path.join(stateDir, "environment-id"),
      serverRuntimeStatePath: path.join(stateDir, "server-runtime.json"),
      secretsDir: path.join(stateDir, "secrets"),
    } satisfies ServerConfig.ServerConfig["Service"];
  });
}

export interface OrchestratorV2ProviderReplayScenario<
  Transcript extends ProviderReplayTranscript = ProviderReplayTranscript,
> extends OrchestratorV2Scenario {
  readonly transcript: Transcript;
  readonly runtimePolicyOverride?: RuntimePolicy.RuntimePolicyV2Override;
}

export interface ProviderReplayAdapterOptions {
  readonly replayGate?: ProviderReplayGate;
  /**
   * Receives a wait for the inbound frames the replay can still emit on its own. A provider may
   * send frames after its last committed event, so no stored event marks the end of the transcript.
   */
  readonly onReplayStarted?: (awaitInboundDrained: () => Promise<void>) => void;
}

export interface OrchestratorV2ProviderReplayHarness<
  Transcript extends ProviderReplayTranscript = ProviderReplayTranscript,
  Error = never,
> {
  readonly driver: ProviderDriverKind;
  readonly decodeTranscript: (
    transcript: ProviderReplayTranscript,
  ) => Effect.Effect<Transcript, Error>;
  readonly makeProviderAdapterRegistryLayer: (
    transcript: Transcript,
    options?: ProviderReplayAdapterOptions,
  ) => Layer.Layer<
    ProviderAdapterRegistry.ProviderAdapterRegistryV2,
    Error,
    McpProviderSessions.McpProviderSessions
  >;
}

export function runOrchestratorV2ProviderReplayScenario<
  Transcript extends ProviderReplayTranscript,
  Error,
>(
  scenario: OrchestratorV2ProviderReplayScenario<Transcript>,
  harness: OrchestratorV2ProviderReplayHarness<Transcript, Error>,
  options: {
    readonly databaseLayer?: Layer.Layer<
      SqlClient.SqlClient,
      MigrationError | PlatformError.PlatformError | SqlError
    >;
    readonly runEffectWorker?: boolean;
    readonly runContinuationWorker?: boolean;
    readonly recoverOnStartup?: boolean;
    readonly continueThreadsAfterServerUpdate?: boolean;
    readonly providerInstances?: Partial<
      ProviderInstanceRegistry.ProviderInstanceRegistry["Service"]
    >;
  } = {},
): Effect.Effect<
  OrchestratorV2ScenarioResult,
  | Orchestrator.OrchestratorV2Error
  | OrchestratorV2ScenarioStepError
  | Error
  | MigrationError
  | PlatformError.PlatformError
  | SqlError,
  never
> {
  const replayGate = makeProviderReplayGate(
    scenario.steps?.flatMap((step) =>
      step.type === "release_replay_gate" || step.type === "release_replay_gate_after_waiting"
        ? [step.label]
        : [],
    ) ?? [],
  );
  let awaitInboundDrained: () => Promise<void> = () => Promise.resolve();
  const layer = layerProviderReplay(scenario, harness, {
    ...options,
    replayGate,
    onReplayStarted: (drained) => {
      awaitInboundDrained = drained;
    },
  });

  return Effect.gen(function* () {
    const result = yield* runOrchestratorV2Scenario(scenario, {
      replayGate,
      awaitInboundDrained: () => awaitInboundDrained(),
    });
    const recorder = yield* CommandOutputRecorder.CommandOutputRecorder;
    return { ...result, commandOutput: yield* recorder.snapshot };
  }).pipe(Effect.provide(layer));
}

export function layerProviderReplay<Transcript extends ProviderReplayTranscript, Error>(
  scenario: OrchestratorV2ProviderReplayScenario<Transcript>,
  harness: OrchestratorV2ProviderReplayHarness<Transcript, Error>,
  options: {
    readonly databaseLayer?: Layer.Layer<
      SqlClient.SqlClient,
      MigrationError | PlatformError.PlatformError | SqlError
    >;
    readonly runEffectWorker?: boolean;
    readonly runContinuationWorker?: boolean;
    readonly recoverOnStartup?: boolean;
    readonly continueThreadsAfterServerUpdate?: boolean;
    readonly providerInstances?: Partial<
      ProviderInstanceRegistry.ProviderInstanceRegistry["Service"]
    >;
  } & ProviderReplayAdapterOptions = {},
): Layer.Layer<
  | Orchestrator.OrchestratorV2
  | EffectWorker.OrchestrationEffectWorkerV2
  | EventSink.EventSinkV2
  | CommandOutputRecorder.CommandOutputRecorder
  | ProviderSessionManager.ProviderSessionManagerV2,
  Error | MigrationError | PlatformError.PlatformError | SqlError
> {
  const layerRegistry = harness.makeProviderAdapterRegistryLayer(scenario.transcript, {
    ...(options.replayGate === undefined ? {} : { replayGate: options.replayGate }),
    ...(options.onReplayStarted === undefined ? {} : { onReplayStarted: options.onReplayStarted }),
  });
  // Kept out of layerWithRegistry, whose tests may assert on the warnings they log.
  return layerWithRegistry(scenario, layerRegistry, options).pipe(
    Layer.provideMerge(Layer.succeed(References.MinimumLogLevel, REPLAY_LOG_LEVEL)),
  );
}

/**
 * An in-memory orchestrator over `adapters` with its effect worker off, plus the shared database
 * and projection store: the setup of tests that dispatch commands but never run a provider.
 */
export const replayHarnessLayer = (
  name: string,
  adapters: ReadonlyArray<ProviderAdapter.ProviderAdapterV2["Service"]>,
  options: Omit<Parameters<typeof layerWithRegistry>[2] & {}, "databaseLayer"> = {},
) => {
  const layerDatabase = SqliteTestkit.layerMemory;
  return Layer.mergeAll(
    layerDatabase,
    ProjectionStore.layer.pipe(Layer.provide(layerDatabase)),
    EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
    layerWithRegistry({ name }, ProviderAdapterRegistryTestkit.layerFromAdapters(adapters), {
      runEffectWorker: false,
      ...options,
      databaseLayer: layerDatabase,
    }),
  );
};

/**
 * The scenario's runtime policy: a lazy default checkpoint workspace, optional test overrides, and
 * the guard that refuses any resolved cwd inside the checkout running the tests.
 */
export function layerReplayRuntimePolicy(
  scenario: Pick<OrchestratorV2ProviderReplayScenario, "name" | "runtimePolicyOverride">,
): Layer.Layer<RuntimePolicy.RuntimePolicyV2> {
  const safeScenarioName = scenario.name.replace(/[^a-z0-9_-]+/gi, "-");
  // A thread without a worktree would otherwise fall back to process.cwd(), so turns
  // would run against the checkout running the tests and race its other users.
  const layerScenarioWorkspacePolicy = Layer.effect(
    RuntimePolicy.RuntimePolicyV2,
    Effect.gen(function* () {
      const scope = yield* Effect.scope;
      // Acquire lazily: tests that never resolve a default cwd, or that supply an override cwd,
      // must not pay for a throwaway Git repository.
      const defaultWorkspace = yield* Effect.cached(
        checkpointWorkspace(safeScenarioName).pipe(Scope.provide(scope), Effect.orDie),
      );
      return {
        resolve: (input) =>
          Effect.gen(function* () {
            const cwd = input.thread.worktreePath ?? (yield* defaultWorkspace);
            return {
              runtimeMode: input.thread.runtimeMode,
              interactionMode: input.thread.interactionMode,
              cwd,
              ...(input.thread.workspaceAccess === undefined
                ? {}
                : { workspaceAccess: input.thread.workspaceAccess }),
            };
          }),
      };
    }),
  );
  const layerRuntimeBase =
    scenario.runtimePolicyOverride === undefined
      ? layerScenarioWorkspacePolicy
      : Layer.effect(
          RuntimePolicy.RuntimePolicyV2,
          Effect.gen(function* () {
            const base = yield* RuntimePolicy.RuntimePolicyV2;
            const override = scenario.runtimePolicyOverride!;
            return {
              resolve: (input) =>
                override.cwd === undefined
                  ? base.resolve(input).pipe(
                      Effect.map((policy) =>
                        ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
                          ...policy,
                          ...(override.approvalPolicy === undefined
                            ? {}
                            : { approvalPolicy: override.approvalPolicy }),
                          ...(override.sandboxPolicy === undefined
                            ? {}
                            : { sandboxPolicy: override.sandboxPolicy }),
                          ...(override.reasoningEffort === undefined
                            ? {}
                            : { reasoningEffort: override.reasoningEffort }),
                        }),
                      ),
                    )
                  : Effect.succeed(
                      ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
                        runtimeMode: input.thread.runtimeMode,
                        interactionMode: input.thread.interactionMode,
                        cwd: override.cwd,
                        ...(input.thread.workspaceAccess === undefined
                          ? {}
                          : { workspaceAccess: input.thread.workspaceAccess }),
                        ...(override.approvalPolicy === undefined
                          ? {}
                          : { approvalPolicy: override.approvalPolicy }),
                        ...(override.sandboxPolicy === undefined
                          ? {}
                          : { sandboxPolicy: override.sandboxPolicy }),
                        ...(override.reasoningEffort === undefined
                          ? {}
                          : { reasoningEffort: override.reasoningEffort }),
                      }),
                    ),
            } satisfies RuntimePolicy.RuntimePolicyV2Shape;
          }),
        ).pipe(Layer.provide(layerScenarioWorkspacePolicy));
  // Hard guard: a replay turn must never resolve its cwd inside the checkout running the tests.
  return Layer.effect(
    RuntimePolicy.RuntimePolicyV2,
    Effect.gen(function* () {
      const base = yield* RuntimePolicy.RuntimePolicyV2;
      const path = yield* Path.Path;
      const canonicalize = (target: string): string => {
        const resolved = path.resolve(target);
        const suffix: Array<string> = [];
        let cursor = resolved;
        while (true) {
          try {
            const real = NodeFS.realpathSync(cursor);
            return suffix.length === 0 ? real : path.join(real, ...suffix.toReversed());
          } catch {
            const parent = path.dirname(cursor);
            if (parent === cursor) return resolved;
            suffix.push(path.basename(cursor));
            cursor = parent;
          }
        }
      };
      const isContainedIn = (root: string, candidate: string): boolean => {
        const relative = path.relative(root, candidate);
        return (
          relative === "" ||
          (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
        );
      };
      const repoRoot = path.resolve(import.meta.dirname, "../../../../..");
      const canonicalRepoRoot = canonicalize(repoRoot);
      return {
        resolve: (input) =>
          base.resolve(input).pipe(
            Effect.tap((policy) => {
              if (policy.cwd === null) return Effect.void;
              const lexicalCwd = path.resolve(policy.cwd);
              const canonicalCwd = canonicalize(lexicalCwd);
              const insideCheckout =
                isContainedIn(repoRoot, lexicalCwd) ||
                isContainedIn(canonicalRepoRoot, canonicalCwd);
              return insideCheckout
                ? Effect.die(
                    new Error(
                      `ProviderReplayHarness refused replay cwd ${lexicalCwd} (resolved ${canonicalCwd}): it is inside the live repository checkout ${canonicalRepoRoot}.`,
                    ),
                  )
                : Effect.void;
            }),
          ),
      } satisfies RuntimePolicy.RuntimePolicyV2Shape;
    }),
  ).pipe(Layer.provide(layerRuntimeBase), Layer.provide(NodeServices.layer));
}

export function layerWithRegistry<Error>(
  scenario: Pick<OrchestratorV2ProviderReplayScenario, "name" | "runtimePolicyOverride">,
  registryLayer: Layer.Layer<
    ProviderAdapterRegistry.ProviderAdapterRegistryV2,
    Error,
    McpProviderSessions.McpProviderSessions
  >,
  options: {
    readonly databaseLayer?: Layer.Layer<
      SqlClient.SqlClient,
      MigrationError | PlatformError.PlatformError | SqlError
    >;
    readonly runEffectWorker?: boolean;
    readonly runContinuationWorker?: boolean;
    readonly recoverOnStartup?: boolean;
    readonly continueThreadsAfterServerUpdate?: boolean;
    /** Lets a test hold a projection read open to order concurrent dispatches. */
    readonly wrapProjectionStore?: (
      store: ProjectionStore.ProjectionStoreV2Shape,
    ) => ProjectionStore.ProjectionStoreV2Shape;
    readonly wrapContextHandoff?: (
      service: ContextHandoffService.ContextHandoffServiceV2Shape,
    ) => ContextHandoffService.ContextHandoffServiceV2Shape;
    readonly serverSettingsLayer?: ReturnType<typeof ServerSettings.layerTest>;
    readonly providerRegistryLayer?: Layer.Layer<ProviderRegistry.ProviderRegistry>;
    readonly finalizationGitLayer?: Layer.Layer<GitVcsDriver.GitVcsDriver>;
    /** The instances the ingestor reads snapshots from, such as an endpoint behind a hub. */
    readonly providerInstances?: Partial<
      ProviderInstanceRegistry.ProviderInstanceRegistry["Service"]
    >;
  } = {},
): Layer.Layer<
  | Orchestrator.OrchestratorV2
  | EffectOutbox.EffectOutboxV2
  | EffectWorker.OrchestrationEffectWorkerV2
  | EventSink.EventSinkV2
  | ProviderSessionManager.ProviderSessionManagerV2
  | RunExecutionService.RunExecutionServiceV2
  | ProjectionStore.ProjectionStoreV2
  | ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService
  | McpProviderSessions.McpProviderSessions
  | CommandOutputRecorder.CommandOutputRecorder
  | ThreadCommandExecutor.ThreadCommandExecutor,
  Error | MigrationError | PlatformError.PlatformError | SqlError
> {
  const layerServerConfig = Layer.effect(
    ServerConfig.ServerConfig,
    makeReplayServerConfig(scenario.name).pipe(Effect.orDie),
  ).pipe(Layer.provide(NodeServices.layer));
  const layerRuntime = layerReplayRuntimePolicy(scenario);
  const layerDatabase = options.databaseLayer ?? SqliteTestkit.layerMemory;
  // Share one continuation queue across adapters, orchestrator, and worker through layer memoization.
  const layerContinuationRequests =
    options.runContinuationWorker === true ? ProviderContinuationRequests.layer : Layer.empty;
  const layerProvidedRegistry = registryLayer.pipe(
    Layer.provide(Layer.merge(layerContinuationRequests, McpProviderSessions.layer)),
  );
  const layerServerSettings =
    options.serverSettingsLayer ??
    ServerSettings.layerTest({
      responseStreamingMode: "turn",
      ...(options.continueThreadsAfterServerUpdate === undefined
        ? {}
        : { continueThreadsAfterServerUpdate: options.continueThreadsAfterServerUpdate }),
    });
  const layerEffectOutboxProvided = EffectOutbox.layer.pipe(Layer.provide(layerDatabase));
  const wrapProjectionStore = options.wrapProjectionStore;
  const layerProjectionStore =
    wrapProjectionStore === undefined
      ? ProjectionStore.layer
      : Layer.effect(
          ProjectionStore.ProjectionStoreV2,
          Effect.gen(function* () {
            return wrapProjectionStore(yield* ProjectionStore.ProjectionStoreV2);
          }),
        ).pipe(Layer.provide(ProjectionStore.layer));
  const layerStores = Layer.mergeAll(
    EventStoreTestkit.layer,
    layerProjectionStore,
    ProjectStore.layer,
    CommandReceiptStore.layer,
    layerEffectOutboxProvided,
    TurnItemPositionStore.layer,
  ).pipe(Layer.provide(layerDatabase));
  const layerEventSinkProvided = EventSink.layerFromStores.pipe(
    Layer.provide(Layer.mergeAll(layerStores, layerDatabase, ThreadViewers.layer)),
  );
  const layerCommandReceiptStoreProvided = CommandReceiptStore.layer.pipe(
    Layer.provide(layerDatabase),
  );
  const layerProviderEventIngestorProvided = ProviderEventIngestor.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)(
          options.providerInstances ?? { getInstance: () => Effect.undefined },
        ),
        layerStores,
        layerEventSinkProvided,
        IdAllocator.layer,
        ThreadCommandExecutor.layer,
        GitVcsDriver.layer.pipe(
          Layer.provide(layerServerConfig),
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    ),
  );
  const handoff = ContextHandoffService.layer.pipe(Layer.provide(IdAllocator.layer));
  const wrapContextHandoff = options.wrapContextHandoff;
  const layerContextHandoffServiceProvided =
    wrapContextHandoff === undefined
      ? handoff
      : Layer.effect(
          ContextHandoffService.ContextHandoffServiceV2,
          Effect.map(ContextHandoffService.ContextHandoffServiceV2, wrapContextHandoff),
        ).pipe(Layer.provide(handoff));
  const layerPersistence = Layer.mergeAll(
    layerStores,
    layerEventSinkProvided,
    layerCommandReceiptStoreProvided,
    IdAllocator.layer,
    layerProviderEventIngestorProvided,
  );
  const layerCommandOutputHubProvided = CommandOutputRecorder.layer.pipe(
    Layer.provide(Layer.merge(layerEventSinkProvided, layerStores)),
  );
  const layerProviderSessionManagerProvided = ProviderSessionManager.layerWithOptions({
    configureMcp: false,
  }).pipe(
    Layer.provide(
      Layer.mergeAll(
        layerCommandOutputHubProvided,
        layerProvidedRegistry,
        layerEventSinkProvided,
        IdAllocator.layer,
        McpProviderSessions.layer,
        McpSessionRegistryTestkit.layer,
        layerProviderEventIngestorProvided,
        layerStores,
        layerDatabase,
        ProviderInstallationGate.layer,
      ),
    ),
  );
  const layerProviderSwitchServiceProvided = ProviderSwitchService.layer.pipe(
    Layer.provide(layerProvidedRegistry),
  );
  const layerRunExecutionServiceProvided = RunExecutionService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerEventSinkProvided,
        IdAllocator.layer,
        layerProviderEventIngestorProvided,
        layerServerSettings,
        layerStores,
        ThreadCommandExecutor.layer,
      ),
    ),
  );
  const layerProviderTurnStartServiceProvided = ProviderTurnStartService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerContextHandoffServiceProvided,
        layerEventSinkProvided,
        IdAllocator.layer,
        layerStores,
        layerProviderSessionManagerProvided,
        Layer.mock(ProviderAuthService.ProviderAuthService)({
          tryHandlePromptCommand: () => Effect.succeed(false),
        }),
        layerRunExecutionServiceProvided,
        layerRuntime,
        layerServerConfig,
        layerServerSettings,
        Layer.mock(ThreadWorktreeRestore)({ takeRecreated: () => Effect.undefined }),
      ),
    ),
  );
  const layerProviderTurnControlServiceProvided = ProviderTurnControlService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerEventSinkProvided,
        layerStores,
        layerProviderSessionManagerProvided,
        layerServerSettings,
      ),
    ),
  );
  const layerRuntimeRequestServiceProvided = RuntimeRequestService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerStores,
        layerProviderSessionManagerProvided,
        layerServerConfig,
        DocumentText.layer,
      ),
    ),
  );
  const layerRunFinalizationServiceProvided = RunFinalizationService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerStores,
        layerEventSinkProvided,
        options.finalizationGitLayer ?? Layer.empty,
      ),
    ),
  );
  const layerThreadTitleRegenerationTest = Layer.succeed(
    ThreadTitleRegenerationService.ThreadTitleRegenerationService,
    ThreadTitleRegenerationService.ThreadTitleRegenerationService.of({
      execute: Effect.fn("ThreadTitleRegenerationService.execute")(function () {
        return Effect.void;
      }),
    }),
  );
  const layerOrchestratorProvided = Orchestrator.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        CommandPolicy.layer,
        layerContextHandoffServiceProvided,
        layerPersistence,
        layerProvidedRegistry,
        options.providerRegistryLayer ?? ProviderRegistryMock.layer(),
        layerContinuationRequests,
        layerRuntime,
        layerProviderSessionManagerProvided,
        layerProviderSwitchServiceProvided,
        layerRunExecutionServiceProvided,
        layerServerSettings,
        TaskFolderStore.layer.pipe(Layer.provide(layerDatabase)),
        ThreadForkService.layer,
      ),
    ),
  );
  const layerThreadManagementProvided = Layer.unwrap(
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      return Layer.mock(ThreadManagementService.ThreadManagementService)({
        dispatch: orchestrator.dispatch,
        getThreadRecords: orchestrator.getThreadRecords,
        getThreadProjection: orchestrator.getThreadProjection,
        recoverDelegatedTask: orchestrator.recoverDelegatedTask,
        cancelDelegatedTask: orchestrator.cancelDelegatedTask,
        delegatedTaskResultPending: orchestrator.delegatedTaskResultPending,
        streamStoredEventsFrom: orchestrator.streamStoredEventsFrom,
      });
    }),
  ).pipe(Layer.provide(layerOrchestratorProvided));
  const layerContinuationWorkerProvided =
    options.runContinuationWorker === true
      ? ProviderContinuationService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              layerContinuationRequests,
              layerThreadManagementProvided,
              IdAllocator.layer,
            ),
          ),
        )
      : Layer.empty;
  const layerEffectExecutorProvided = EffectWorker.layerExecutor.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerRunFinalizationServiceProvided,
        layerProviderSessionManagerProvided,
        layerProviderTurnControlServiceProvided,
        layerProviderTurnStartServiceProvided,
        layerRuntimeRequestServiceProvided,
        layerThreadTitleRegenerationTest,
        layerServerSettings,
        layerThreadManagementProvided,
        layerStores,
        ProjectionMaintenance.layer.pipe(Layer.provide(layerDatabase)),
      ),
    ),
  );
  const layerEffectWorkerProvided = EffectWorker.layer.pipe(
    Layer.provide(Layer.merge(layerStores, layerEffectExecutorProvided)),
  );
  const layerReplayRuntime = Layer.mergeAll(
    ProviderRuntimeRecoveryService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          layerDatabase,
          layerStores,
          layerEventSinkProvided,
          IdAllocator.layer,
          layerServerSettings,
        ),
      ),
    ),
    layerRunExecutionServiceProvided,
    layerStores,
    McpProviderSessions.layer,
    layerEffectOutboxProvided,
    layerOrchestratorProvided,
    layerProviderSessionManagerProvided,
    layerEffectWorkerProvided,
    layerEventSinkProvided,
    layerContinuationWorkerProvided,
    layerCommandOutputHubProvided,
    ThreadCommandExecutor.layer,
  ).pipe(
    Layer.provide(ProviderTurnStartServiceTestkit.layer),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

  if (options.runEffectWorker === false) {
    return layerReplayRuntime;
  }
  // Build recovery before runtime so it commits before the effect worker claims work.
  const layerStartupRecovery: Layer.Layer<
    never,
    MigrationError | PlatformError.PlatformError | SqlError
  > =
    options.recoverOnStartup === true
      ? Layer.effectDiscard(
          ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService.use(
            (recovery) => recovery.recover,
          ).pipe(Effect.orDie),
        ).pipe(
          Layer.provide(ProviderRuntimeRecoveryService.layer),
          Layer.provide(
            Layer.mergeAll(
              layerDatabase,
              layerStores,
              layerEventSinkProvided,
              IdAllocator.layer,
              layerServerSettings,
            ),
          ),
        )
      : Layer.empty;
  return Layer.effect(
    Orchestrator.OrchestratorV2,
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      yield* orchestrator.recoverDelegatedTasks;
      yield* EffectWorker.runDaemon.pipe(Effect.forkScoped);
      return orchestrator;
    }),
  ).pipe(Layer.provideMerge(layerReplayRuntime), Layer.provide(layerStartupRecovery));
}
