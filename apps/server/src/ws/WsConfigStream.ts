// @effect-diagnostics-next-line nodeBuiltinImport:off -- A synchronous digest inside the pure provider mapping.
import * as NodeCrypto from "node:crypto";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as DrainService from "../orchestration-v2/DrainService.ts";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as ServerConfig from "../config.ts";
import * as ExternalLauncher from "../process/externalLauncher.ts";
import * as ThemeSyncService from "../bridge/ThemeSyncService.ts";
import * as DashboardUsageCache from "../provider/DashboardUsageCache.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as EventLoopMonitor from "../observability/EventLoopMonitor.ts";
import * as LocalAuth from "../security/LocalAuth.ts";
import { rpcInitialItems } from "../rpcInitialItems.ts";
import {
  type EditorId,
  type FileManagerRevealKind,
  type ServerConfig as ClientServerConfig,
  type ServerConfigStreamEvent,
  type ServerProvider,
  serverProviderDeltas,
  type WsSubscribeServerConfigRpc,
} from "@hobotnica/contracts";
import { withUsageLimitsCommands } from "../lib/usageLimits.ts";
import type { Rpc } from "effect/rpc";

const CONFIG_DISCOVERY_TIMEOUT = Duration.seconds(5);

const resolveDiscoveryForConfig = <A, E, R>(
  discovery: Effect.Effect<A, E, R>,
  onTimeout: () => A,
) =>
  discovery.pipe(
    Effect.timeoutOption(CONFIG_DISCOVERY_TIMEOUT),
    Effect.map(Option.getOrElse(onTimeout)),
  );

const resolveAvailableEditorsForConfig = <A, E, R>(
  discovery: Effect.Effect<ReadonlyArray<A>, E, R>,
) => resolveDiscoveryForConfig(discovery, () => []);

const resolveFileManagerRevealKindForConfig = <E, R>(
  discovery: Effect.Effect<FileManagerRevealKind | undefined, E, R>,
) => resolveDiscoveryForConfig(discovery, () => undefined);

type EditorDiscovery = Pick<
  ExternalLauncher.ExternalLauncher["Service"],
  "resolveAvailableEditors" | "resolveFileManagerRevealKind"
>;

const resolveEditorConfig = Effect.fn("ws.resolveEditorConfig")(function* <E, R>(
  availableEditors: ReadonlyArray<EditorId>,
  revealKind: Effect.Effect<FileManagerRevealKind | undefined, E, R>,
) {
  const fileManagerRevealKind = availableEditors.includes("file-manager")
    ? yield* revealKind
    : undefined;
  return {
    availableEditors,
    ...(fileManagerRevealKind === undefined
      ? {}
      : {
          shellRevealInFileManager: true,
          shellRevealInFileManagerKind: fileManagerRevealKind,
        }),
  };
});

export const withLateConfigDiscovery = <E, R>(
  config: ClientServerConfig,
  liveUpdates: Stream.Stream<ServerConfigStreamEvent, E, R>,
  launcher: EditorDiscovery,
  releaseUpdates: Stream.Stream<
    Pick<ClientServerConfig, "buildInfo" | "drainState">
  > = Stream.empty,
  themeUpdates: Stream.Stream<NonNullable<ClientServerConfig["theme"]>> = Stream.empty,
) => {
  const lateEditorConfig = Stream.fromEffect(launcher.resolveAvailableEditors()).pipe(
    Stream.filter(
      (editors) =>
        editors.join() !== config.availableEditors.join() ||
        (editors.includes("file-manager") && config.shellRevealInFileManagerKind === undefined),
    ),
    // Unbounded, unlike the snapshot: this exists to deliver a probe that
    // outlasts the snapshot's timeout.
    Stream.mapEffect((editors) =>
      resolveEditorConfig(editors, launcher.resolveFileManagerRevealKind()),
    ),
    Stream.filter(
      (editorConfig) =>
        editorConfig.availableEditors.join() !== config.availableEditors.join() ||
        editorConfig.shellRevealInFileManagerKind !== config.shellRevealInFileManagerKind,
    ),
    Stream.map((editorConfig) => ({ type: "editorsResolved" as const, editorConfig })),
  );

  return Stream.merge(
    Stream.merge(
      Stream.merge(liveUpdates, lateEditorConfig),
      themeUpdates.pipe(Stream.map((theme) => ({ type: "themeUpdated" as const, theme }))),
    ),
    releaseUpdates.pipe(Stream.map((state) => ({ type: "releaseUpdated" as const, state }))),
  ).pipe(
    Stream.mapAccum(
      (): ClientServerConfig => config,
      (current, event): readonly [ClientServerConfig, ReadonlyArray<ServerConfigStreamEvent>] => {
        switch (event.type) {
          case "editorsResolved": {
            const {
              availableEditors: _editors,
              shellRevealInFileManager: _reveal,
              shellRevealInFileManagerKind: _revealKind,
              ...rest
            } = current;
            const next = { ...rest, ...event.editorConfig };
            return [next, [{ version: 1, type: "snapshot", config: next }]];
          }
          case "releaseUpdated": {
            const next = { ...current, ...event.state };
            return [next, [{ version: 1, type: "snapshot", config: next }]];
          }
          case "themeUpdated": {
            const next = {
              ...current,
              ...(event.theme === undefined ? {} : { theme: event.theme }),
            };
            return [next, [{ version: 1, type: "snapshot", config: next }]];
          }
          case "providerStatuses":
            return [{ ...current, providers: event.payload.providers }, [event]];
          case "settingsUpdated":
            return [{ ...current, settings: event.payload.settings }, [event]];
          default:
            return [current, [event]];
        }
      },
    ),
  );
};

// Discoveries run side by side so the slowest one, not their sum, bounds the
// server config snapshot. Each degrades on timeout rather than failing it.
export const resolveOpenDiscoveryForConfig = <E1, R1, E2, R2>(discovery: {
  readonly editors: Effect.Effect<ReadonlyArray<EditorId>, E1, R1>;
  readonly fileManagerRevealKind: Effect.Effect<FileManagerRevealKind | undefined, E2, R2>;
}) =>
  Effect.all(
    [
      resolveAvailableEditorsForConfig(discovery.editors),
      resolveFileManagerRevealKindForConfig(discovery.fileManagerRevealKind),
    ],
    { concurrency: 2 },
  ).pipe(
    Effect.flatMap(([availableEditors, reveal]) =>
      resolveEditorConfig(availableEditors, Effect.succeed(reveal)),
    ),
  );

// A failed scan leaves no cwd snapshot, so a client without the machine catalog gets it
// as a pending snapshot, which it shows while it retries the scan.
export function workspaceSnapshotOrCatalog(
  provider: ServerProvider,
  cwd: string,
  catalogOnDemand: boolean,
) {
  const snapshots = (provider.workspaceSnapshots ?? []).filter((snapshot) => snapshot.cwd === cwd);
  if (snapshots.length > 0 || !catalogOnDemand) return snapshots;
  return [
    {
      cwd,
      checkedAt: provider.checkedAt,
      slashCommands: provider.slashCommands,
      slashCommandsPending: true,
      skills: provider.skills,
    },
  ];
}

// What an on-demand catalog client keeps of the machine catalog: full entries come from the
// cwd snapshot it fetches, and skill names and labels keep skill links working without one.
export function machineCatalogNames(provider: Pick<ServerProvider, "slashCommands" | "skills">) {
  return {
    slashCommands: provider.slashCommands.map(({ name }) => ({ name })),
    skills: provider.skills.map(({ description: _d, shortDescription: _s, ...skill }) => skill),
  };
}

// Adding /usage-limits creates a new array on each projection. Keep its identity stable
// for the digest cache while the underlying command catalog is unchanged.
const commandsWithUsage = new WeakMap<
  ServerProvider["slashCommands"],
  ServerProvider["slashCommands"]
>();
export const withConfigUsageCommands = (providers: ReadonlyArray<ServerProvider>) =>
  withUsageLimitsCommands(providers, []).map((provider, index) => {
    const original = providers[index]!.slashCommands;
    if (original === provider.slashCommands) return provider;
    const cached = commandsWithUsage.get(original);
    if (cached) return { ...provider, slashCommands: cached };
    commandsWithUsage.set(original, provider.slashCommands);
    return provider;
  });

// Stable across restarts, so a client's cached lists stay current until the catalog changes.
// It covers the full entries: a changed description or input hint must reach the client too.
const catalogDigestsByCommands = new WeakMap<
  ServerProvider["slashCommands"],
  WeakMap<ServerProvider["skills"], string>
>();
export const machineCatalogDigest = ({
  slashCommands,
  skills,
}: Pick<ServerProvider, "slashCommands" | "skills">) => {
  let digests = catalogDigestsByCommands.get(slashCommands);
  if (digests === undefined) {
    digests = new WeakMap();
    catalogDigestsByCommands.set(slashCommands, digests);
  }
  const cached = digests.get(skills);
  if (cached !== undefined) return cached;
  const digest = NodeCrypto.createHash("sha256")
    .update(JSON.stringify([slashCommands, skills]))
    .digest("hex")
    .slice(0, 16);
  digests.set(skills, digest);
  return digest;
};

// Names, or the digest that stands for them, still change the config when the machine catalog
// does, so the client refetches its cwd snapshot.
export function withoutWorkspaceSnapshots(
  providers: ReadonlyArray<ServerProvider>,
  catalogsPerCwd: ReadonlySet<string> = new Set(),
  catalogDigests = false,
): ServerProvider[] {
  return providers.map(({ workspaceSnapshots: _workspaceSnapshots, ...provider }) => {
    if (!catalogsPerCwd.has(provider.instanceId)) return provider;
    return catalogDigests
      ? {
          ...provider,
          slashCommands: [],
          skills: [],
          catalogDigest: machineCatalogDigest(provider),
        }
      : { ...provider, ...machineCatalogNames(provider) };
  });
}

// Deltas are taken from the list this client last received, which a late snapshot replaces.
const withProviderStatusDeltas = (sent: ReadonlyArray<ServerProvider>) =>
  Stream.mapAccum(
    () => sent,
    (
      previous,
      event: ServerConfigStreamEvent,
    ): readonly [ReadonlyArray<ServerProvider>, ReadonlyArray<ServerConfigStreamEvent>] => {
      if (event.type === "snapshot") return [event.config.providers, [event]];
      if (event.type !== "providerStatuses") return [previous, [event]];
      const { providers } = event.payload;
      return [
        providers,
        [
          {
            version: 1,
            type: "providerStatusDeltas",
            payload: { providers: serverProviderDeltas(previous, providers) },
          },
        ],
      ];
    },
  );

const PROVIDER_STATUS_DEBOUNCE_MS = 200;

// Both subscriptions drain all pending snapshots per chunk. A full sliding buffer may
// have dropped history, so reacquire both before a fresh snapshot resets the delta base.
const configOverflow = "config-overflow" as const;
const checkConfigBacklog =
  (capacity: number) =>
  <A>(stream: Stream.Stream<A>) =>
    stream.pipe(
      Stream.mapArrayEffect((batch) =>
        batch.length >= capacity ? Effect.fail(configOverflow) : Effect.succeed(batch),
      ),
    );

type ReleaseState = Pick<ClientServerConfig, "buildInfo" | "drainState">;
const readReleaseState = (
  drain: DrainService.DrainService["Service"],
): Effect.Effect<ReleaseState> =>
  Effect.all({
    buildInfo: drain.buildInfo,
    drainState: drain.snapshot.pipe(Effect.orElseSucceed(() => undefined)),
  }).pipe(
    Effect.map(({ buildInfo, drainState }) => ({
      buildInfo,
      ...(drainState === undefined ? {} : { drainState }),
    })),
  );

/** Config snapshots and live updates for one connection. Untraced: it only builds the RPC layer. */
export const makeServerConfigStream = Effect.fnUntraced(function* (
  settingsClient: ServerSettings.SettingsClient,
  {
    drain,
    themeSync,
    dashboardUsage,
  }: {
    readonly drain: DrainService.DrainService["Service"] | undefined;
    readonly themeSync: ThemeSyncService.ThemeSyncService["Service"] | undefined;
    readonly dashboardUsage: DashboardUsageCache.DashboardUsageCache["Service"] | undefined;
  },
) {
  const releaseState =
    drain === undefined ? Effect.succeed<ReleaseState>({}) : readReleaseState(drain);
  const managedFolders = yield* ManagedProjectFolders.ManagedProjectFolders;
  const eventLoopMonitor = yield* EventLoopMonitor.EventLoopMonitor;
  const externalLauncher = yield* ExternalLauncher.ExternalLauncher;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const providerInstances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const config = yield* ServerConfig.ServerConfig;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const serverEnvironment = yield* ServerEnvironment.ServerEnvironment;
  const serverAuth = yield* LocalAuth.LocalAuth;

  // Unreadable settings cannot prove which instance owns a dashboard reading.
  const withDashboardUsage = (
    providers: ReadonlyArray<ServerProvider>,
    snapshot: DashboardUsageCache.DashboardUsageSnapshot,
  ) =>
    serverSettings.getSettings.pipe(
      Effect.map((settings) =>
        DashboardUsageCache.withDashboardReadings(providers, snapshot, settings.providerInstances),
      ),
      Effect.orElseSucceed(() => providers),
    );

  const loadServerConfig = Effect.fn("ws.loadServerConfig")(function* (options: {
    readonly usageLimitsCommand: boolean;
    readonly workspaceSnapshotsOnDemand: boolean;
    readonly deferNetworkDiscovery: boolean;
    readonly catalogsPerCwd?: ReadonlySet<string>;
    readonly catalogDigests?: boolean;
    readonly dashboardUsage?: DashboardUsageCache.DashboardUsageSnapshot;
  }) {
    const registryProviders = yield* providerRegistry.getProviders;
    const currentProviders =
      dashboardUsage === undefined
        ? registryProviders
        : yield* withDashboardUsage(
            registryProviders,
            options.dashboardUsage ?? (yield* dashboardUsage.read),
          );
    const commandProviders = options.usageLimitsCommand
      ? withConfigUsageCommands(currentProviders)
      : currentProviders;
    const providers = options.workspaceSnapshotsOnDemand
      ? withoutWorkspaceSnapshots(commandProviders, options.catalogsPerCwd, options.catalogDigests)
      : commandProviders;
    const settings = ServerSettings.redactServerSettingsForClient(
      yield* serverSettings.getSettings,
      settingsClient,
    );
    const environment = yield* serverEnvironment.getDescriptor;
    const auth = yield* serverAuth.getDescriptor();
    const scratchWorkspaceRoot = yield* managedFolders.scratchRoot;
    const lastEventLoopStall = yield* eventLoopMonitor.latestNoticeableStall;
    const discovery = yield* resolveOpenDiscoveryForConfig({
      editors: externalLauncher.resolveAvailableEditors(),
      fileManagerRevealKind: externalLauncher.resolveFileManagerRevealKind(),
    });

    return {
      ...(yield* releaseState),
      ...(themeSync === undefined ? {} : { theme: yield* themeSync.snapshot }),
      environment,
      auth,
      cwd: config.cwd,
      hostname: yield* HostProcess.Hostname,
      settingsPath: config.settingsPath,
      providers,
      ...discovery,
      observability: {
        logsDirectoryPath: config.logsDir,
        localTracingEnabled: true,
        ...(config.otlpTracesUrl !== undefined
          ? {
              otlpTracesUrl: config.otlpTracesUrl,
              otlpTracesSource: config.otlpTracesSource,
              otlpTracesVariable: config.otlpTracesVariable,
            }
          : {}),
        otlpTracesEnabled: config.otlpTracesUrl !== undefined,
        ...(config.otlpMetricsUrl !== undefined
          ? {
              otlpMetricsUrl: config.otlpMetricsUrl,
              otlpMetricsSource: config.otlpMetricsSource,
              otlpMetricsVariable: config.otlpMetricsVariable,
            }
          : {}),
        otlpMetricsEnabled: config.otlpMetricsUrl !== undefined,
        ...(config.otlpLogsUrl !== undefined
          ? {
              otlpLogsUrl: config.otlpLogsUrl,
              otlpLogsSource: config.otlpLogsSource,
              otlpLogsVariable: config.otlpLogsVariable,
            }
          : {}),
        otlpLogsEnabled: config.otlpLogsUrl !== undefined,
      },
      settings,
      ...Option.match(scratchWorkspaceRoot, {
        onNone: () => ({}),
        onSome: (root) => ({ scratchWorkspaceRoot: root }),
      }),
      newProjectsRoot: managedFolders.namedProjectsRoot,
      ...(lastEventLoopStall === undefined ? {} : { lastEventLoopStall }),
      serverTime: DateTime.formatIso(yield* DateTime.now),
    };
  });

  const subscribeServerConfig = (input: Rpc.Payload<typeof WsSubscribeServerConfigRpc>) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const usageLimitsCommand = input.usageLimitsCommand === true;
        const workspaceSnapshotsOnDemand = input.workspaceSnapshotsOnDemand === true;
        // Only providers that can scan a cwd answer the client's on-demand catalog fetch.
        // Read per update, since a replaced instance can change that.
        const currentCatalogsPerCwd =
          workspaceSnapshotsOnDemand && input.providerCatalogsOnDemand === true
            ? providerInstances.listInstances.pipe(
                Effect.map(
                  (instances) =>
                    new Set(
                      instances
                        .filter((instance) => instance.snapshotForCwd !== undefined)
                        .map((instance) => instance.instanceId),
                    ),
                ),
              )
            : Effect.succeed(new Set<string>());
        const catalogDigests = input.providerCatalogDigests === true;
        // Buffer changes through discovery and the initial snapshot's send.
        const settingsChanges = (yield* serverSettings.subscribeChanges).pipe(
          checkConfigBacklog(ServerSettings.SETTINGS_CHANGE_CAPACITY),
        );
        const providerChanges = (yield* providerRegistry.subscribeChanges).pipe(
          checkConfigBacklog(ProviderRegistry.PROVIDER_CHANGE_CAPACITY),
        );
        const dashboardChanges =
          dashboardUsage === undefined ? Stream.empty : yield* dashboardUsage.subscribeChanges;
        const initialDashboardUsage =
          dashboardUsage === undefined ? {} : yield* dashboardUsage.read;
        const config = yield* loadServerConfig({
          usageLimitsCommand,
          workspaceSnapshotsOnDemand,
          deferNetworkDiscovery: true,
          catalogsPerCwd: yield* currentCatalogsPerCwd,
          catalogDigests,
          dashboardUsage: initialDashboardUsage,
        });
        const latestDashboardUsage = yield* Ref.make(initialDashboardUsage);
        // A dashboard change republishes the registry's current list with the new reading.
        const registryStatuses =
          dashboardUsage === undefined
            ? providerChanges
            : Stream.merge(
                providerChanges,
                dashboardChanges.pipe(
                  Stream.mapEffect((snapshot) =>
                    Ref.set(latestDashboardUsage, snapshot).pipe(
                      Effect.andThen(providerRegistry.getProviders),
                    ),
                  ),
                ),
              ).pipe(
                Stream.mapEffect((providers) =>
                  Ref.get(latestDashboardUsage).pipe(
                    Effect.flatMap((snapshot) => withDashboardUsage(providers, snapshot)),
                  ),
                ),
              );
        const keyed = (providers: typeof config.providers) => ({
          providers,
          key: JSON.stringify(providers),
        });
        const initial = keyed(config.providers);
        const dedupeProviderStatuses = <E>(updates: Stream.Stream<typeof initial, E>) =>
          Stream.concat(rpcInitialItems([initial]), updates).pipe(
            Stream.changesWith((previous, next) => previous.key === next.key),
            Stream.drop(1),
          );
        const providerStatuses = registryStatuses.pipe(
          Stream.map((providers) =>
            usageLimitsCommand ? withConfigUsageCommands(providers) : providers,
          ),
          // Stripped before the de-dupe below, so snapshot-only changes send nothing.
          Stream.mapEffect((commandProviders) =>
            workspaceSnapshotsOnDemand
              ? currentCatalogsPerCwd.pipe(
                  Effect.map((catalogsPerCwd) =>
                    withoutWorkspaceSnapshots(commandProviders, catalogsPerCwd, catalogDigests),
                  ),
                )
              : Effect.succeed(commandProviders),
          ),
          Stream.map(keyed),
          dedupeProviderStatuses,
          Stream.debounce(Duration.millis(PROVIDER_STATUS_DEBOUNCE_MS)),
          dedupeProviderStatuses,
          Stream.map(({ providers }) => ({
            version: 1 as const,
            type: "providerStatuses" as const,
            payload: { providers },
          })),
        );
        const settingsUpdates = settingsChanges.pipe(
          Stream.map((settings) =>
            ServerSettings.redactServerSettingsForClient(settings, settingsClient),
          ),
          Stream.map((settings) => ({
            version: 1 as const,
            type: "settingsUpdated" as const,
            payload: { settings },
          })),
        );

        const liveUpdates = Stream.merge(providerStatuses, settingsUpdates);

        const releases =
          drain === undefined
            ? Stream.empty
            : Stream.concat(
                Stream.succeed({
                  buildInfo: config.buildInfo,
                  drainState: config.drainState,
                }),
                drain.changes,
              ).pipe(
                Stream.changesWith(
                  (previous, next) => JSON.stringify(previous) === JSON.stringify(next),
                ),
                Stream.drop(1),
              );
        const updates = withLateConfigDiscovery(
          config,
          liveUpdates,
          externalLauncher,
          releases,
          themeSync?.changes.pipe(Stream.dropWhile((theme) => theme === config.theme)),
        );
        return Stream.concat(
          rpcInitialItems([{ version: 1 as const, type: "snapshot" as const, config }]),
          input.providerStatusDeltas === true
            ? updates.pipe(withProviderStatusDeltas(config.providers))
            : updates,
        );
      }),
    ).pipe(
      Stream.retry(Schedule.forever.pipe(Schedule.while(({ input }) => input === configOverflow))),
      Stream.catchIf((error) => error === configOverflow, Stream.die),
    );

  return { withDashboardUsage, subscribeServerConfig };
});
