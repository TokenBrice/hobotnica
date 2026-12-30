import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, it, assert, expect } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Scheduler from "effect/Scheduler";
import * as Schema from "effect/Schema";
import { ChildProcessSpawner } from "effect/process";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import {
  DEFAULT_SERVER_SETTINGS,
  PROVIDER_WORKSPACE_SNAPSHOT_TTL_MS,
  ProviderDriverKind,
  ProviderInstanceId,
  ServerProvider,
  ServerSettings,
  ServerSettingsError,
  type ServerProviderUpdateState,
  type ServerProviderVersionAdvisoryStatus,
  type ServerSettings as ContractServerSettings,
} from "@hobotnica/contracts";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import { createModelCapabilities } from "@hobotnica/shared/model";
import { WindowsShellEnvironment } from "@hobotnica/shared/shell";
import { deepMerge } from "@hobotnica/shared/Struct";
import { applyServerSettingsPatch } from "@hobotnica/shared/serverSettings";
import type {
  ProviderInstance,
  ProviderWorkspaceSnapshot,
} from "@hobotnica/provider-core/server/driver";
import { ProviderDriverError } from "@hobotnica/provider-core/server/errors";
import { makeManualOnlyProviderMaintenanceCapabilities } from "@hobotnica/provider-core/server/maintenanceResolver";
import * as McpProviderSessions from "@hobotnica/provider-core/server/McpProviderSessions";
import * as ProviderEventLoggers from "@hobotnica/provider-core/server/ProviderEventLoggers";
import * as ProviderLatestVersions from "@hobotnica/provider-core/server/ProviderLatestVersions";
import { COMPACT_SLASH_COMMAND } from "@hobotnica/provider-core/server/snapshotProbe";

import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as ServerConfig from "../config.ts";
import * as SqliteTestkit from "../persistence/Sqlite.testkit.ts";
import * as ServerSecretStore from "../security/ServerSecretStore.ts";
import * as ServerSettingsModule from "../serverSettings.ts";
import { configTest, layerNodePlatform } from "../testUtils/layers.ts";
import * as AntigravityInstallation from "./AntigravityInstallation.ts";
import * as ModelManifest from "./ModelManifest.ts";
import * as ModelManifestTestkit from "./ModelManifest.testkit.ts";
import * as ProviderInstallationGate from "./ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "./ProviderInstanceRegistry.ts";
import * as ProviderInstanceRegistryHydration from "./ProviderInstanceRegistryHydration.ts";
import * as ProviderInstanceRegistryMutator from "./ProviderInstanceRegistryMutator.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";
import {
  readProviderStatusCache,
  resolveProviderStatusCachePath,
  writeProviderStatusCache,
} from "./providerStatusCache.ts";
import {
  codexModelCapabilities,
  layerProviderRegistryTestEnv,
  layerTestHttpClient,
  lifecycleSnapshot,
  makeProviderInstance,
  selectDescriptor,
  withBundledCompatibility,
} from "./ProviderRegistry.testkit.ts";

const decodeServerProvider = Schema.decodeSync(ServerProvider);
const decodeServerSettings = Schema.decodeSync(ServerSettings);
const encodeServerSettings = Schema.encodeSync(ServerSettings);
const encodedDefaultServerSettings = encodeServerSettings(DEFAULT_SERVER_SETTINGS);

const disabledDefaultSlots: ContractServerSettings["providerInstances"] = Object.fromEntries(
  Object.entries(
    ProviderInstanceRegistryHydration.deriveProviderInstanceConfigMap(DEFAULT_SERVER_SETTINGS),
  ).map(([instanceId, { driver }]) => [instanceId, { driver, enabled: false }]),
);

const layerUnusedMutator = Layer.mock(
  ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutator,
)({});

const layerBackgroundPolicyAlwaysRun = Layer.mock(BackgroundPolicy.BackgroundPolicy)({
  shouldRunScopeWork: () => Effect.succeed(true),
});

const layerStaticInstanceRegistry = (instances: ReadonlyArray<ProviderInstance>) =>
  Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
    getInstance: (id) => Effect.succeed(instances.find((instance) => instance.instanceId === id)),
    listInstances: Effect.succeed(instances),
    listUnavailable: Effect.succeed([]),
    streamChanges: Stream.empty,
    subscribeChanges: Effect.flatMap(PubSub.unbounded<void>(), PubSub.subscribe),
  });

const makeWorkspaceRescanHarness = Effect.gen(function* () {
  const instanceId = ProviderInstanceId.make("claude");
  const driver = ProviderDriverKind.make("claudeCode");
  const provider = {
    instanceId,
    driver,
    status: "ready",
    enabled: true,
    installed: true,
    auth: { status: "authenticated" },
    checkedAt: "1970-01-01T00:00:00.000Z",
    version: "1.0.0",
    models: [],
    slashCommands: [],
    skills: [],
  } as const satisfies ServerProvider;
  const scans = yield* Queue.unbounded<{
    readonly cwd: string;
    readonly result: Deferred.Deferred<ProviderWorkspaceSnapshot>;
  }>();
  const makeInstance = Effect.gen(function* () {
    const rescans = yield* Queue.unbounded<string>();
    const reports = yield* Queue.unbounded<string>();
    const instance: ProviderInstance = makeProviderInstance(
      instanceId,
      driver,
      "claude:rescan-test",
      Effect.succeed(provider),
      {
        // A pull-based stream pulls the next report only after the registry queued the last.
        workspaceRescans: Stream.fromQueue(rescans).pipe(
          Stream.tap((cwd) => Queue.offer(reports, cwd)),
        ),
        snapshotForCwd: (cwd) =>
          Effect.gen(function* () {
            const result = yield* Deferred.make<ProviderWorkspaceSnapshot>();
            yield* Queue.offer(scans, { cwd, result });
            return yield* Deferred.await(result);
          }),
      },
    );
    return { instance, rescans, reports };
  });
  const first = yield* makeInstance;
  const instances = yield* Ref.make([first.instance]);
  const changes = yield* PubSub.unbounded<void>();
  const scope = yield* Scope.make();
  yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
  const services = yield* Layer.build(
    ProviderRegistry.layer.pipe(
      Layer.provide(layerUnusedMutator),
      Layer.provideMerge(
        Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
          getInstance: (id) =>
            Ref.get(instances).pipe(Effect.map((all) => all.find((i) => i.instanceId === id))),
          listInstances: Ref.get(instances),
          listUnavailable: Effect.succeed([]),
          streamChanges: Stream.fromPubSub(changes),
          subscribeChanges: PubSub.subscribe(changes),
        }),
      ),
      Layer.provideMerge(configTest("t3-workspace-rescan-")),
      Layer.provideMerge(layerNodePlatform),
    ),
  ).pipe(Scope.provide(scope));
  const registry = yield* ProviderRegistry.ProviderRegistry.pipe(Effect.provide(services));
  const snapshot = (name: string): ProviderWorkspaceSnapshot => ({
    ...provider,
    skills: [{ name, path: `/workspace/${name}/SKILL.md`, enabled: true }],
  });
  const nextScan = Effect.fnUntraced(function* (cwd: string) {
    const scan = yield* Queue.take(scans);
    assert.equal(scan.cwd, cwd);
    return (name: string, workspaceModels?: ProviderWorkspaceSnapshot["workspaceModels"]) =>
      Deferred.succeed(scan.result, {
        ...snapshot(name),
        ...(workspaceModels ? { workspaceModels } : {}),
      });
  });
  const refresh = (cwd: string, fresh = false) =>
    registry.refreshWorkspaceSnapshot({ instanceId, cwd, fresh });
  const seed = Effect.fnUntraced(function* (cwd: string) {
    const pending = yield* refresh(cwd).pipe(Effect.forkChild);
    const complete = yield* nextScan(cwd);
    yield* complete("initial");
    yield* Fiber.join(pending);
  });
  // A later requested cwd reaching the serial consumer proves the previous rescan settled,
  // including when that rescan correctly publishes no change. Seed "/barrier" first; it rescans
  // to the skills it was seeded with, so it never stamps workspaceRescannedAt.
  const drainRescans = Effect.gen(function* () {
    yield* Queue.offer(first.rescans, "/barrier");
    const complete = yield* nextScan("/barrier");
    yield* complete("initial");
  });
  const skillsOf = (cwd: string) =>
    Effect.map(registry.getProviders, (providers) =>
      providers[0]?.workspaceSnapshots?.find((s) => s.cwd === cwd)?.skills?.map((s) => s.name),
    );
  const rescannedAtOf = Effect.map(
    registry.getProviders,
    (providers) => providers[0]?.workspaceRescannedAt,
  );
  return {
    first,
    makeInstance,
    instances,
    changes,
    registry,
    scans,
    nextScan,
    refresh,
    seed,
    drainRescans,
    skillsOf,
    rescannedAtOf,
  };
});

function makeMutableServerSettingsService(
  initial: ContractServerSettings = DEFAULT_SERVER_SETTINGS,
) {
  return Effect.gen(function* () {
    const settingsRef = yield* Ref.make(initial);
    const changes = yield* PubSub.unbounded<ContractServerSettings>();

    return {
      start: Effect.void,
      ready: Effect.void,
      getSettings: Ref.get(settingsRef),
      getSourceControlSettings: Ref.get(settingsRef),
      updateSettings: (patch) =>
        Effect.gen(function* () {
          const current = yield* Ref.get(settingsRef);
          const next = applyServerSettingsPatch(current, patch);
          encodeServerSettings(next);
          yield* Ref.set(settingsRef, next);
          yield* PubSub.publish(changes, next);
          return next;
        }),
      mutateSettings: () => Effect.die("Unexpected settings mutation"),
      updateProviderInstance: (mutation, patch = {}) =>
        Effect.gen(function* () {
          const current = yield* Ref.get(settingsRef);
          const next = ServerSettingsModule.applyProviderInstanceMutation(
            applyServerSettingsPatch(current, patch),
            mutation,
          );
          encodeServerSettings(next);
          yield* Ref.set(settingsRef, next);
          yield* PubSub.publish(changes, next);
          return next;
        }),
      withSettingsSnapshot: (use) => Ref.get(settingsRef).pipe(Effect.flatMap(use)),
      get streamChanges() {
        return Stream.fromPubSub(changes);
      },
      get subscribeChanges() {
        return PubSub.subscribe(changes).pipe(
          Effect.map((subscription) => Stream.fromSubscription(subscription)),
        );
      },
    } satisfies ServerSettingsModule.ServerSettingsService["Service"];
  });
}

const awaitPersistedProvider = (
  registry: ProviderRegistry.ProviderRegistry["Service"],
  checkedAt: string,
) =>
  registry.streamChanges.pipe(
    Stream.filter((providers) => providers.some((provider) => provider.checkedAt === checkedAt)),
    Stream.take(1),
    Stream.runDrain,
    Effect.forkScoped,
  );

const codexUpdateSnapshot = (advisory: ServerProviderVersionAdvisoryStatus) =>
  ({
    instanceId: ProviderInstanceId.make("codex"),
    driver: ProviderDriverKind.make("codex"),
    status: "ready",
    enabled: true,
    installed: true,
    auth: { status: "authenticated" },
    checkedAt: "2026-06-10T00:00:00.000Z",
    version: "1.0.0",
    models: [],
    slashCommands: [],
    skills: [],
    versionAdvisory: {
      status: advisory,
      currentVersion: "1.0.0",
      latestVersion: advisory === "unknown" ? null : advisory === "current" ? "1.0.0" : "2.0.0",
      updateCommand: null,
      canUpdate: true,
      checkedAt: "2026-06-10T00:00:00.000Z",
      message: null,
    },
  }) as const satisfies ServerProvider;

const makeUpdateState = (status: ServerProviderUpdateState["status"]) =>
  ({
    status,
    startedAt: "2026-06-10T00:00:00.000Z",
    finishedAt: status === "queued" || status === "running" ? null : "2026-06-10T00:01:00.000Z",
    message: `update ${status}`,
    output: null,
  }) satisfies ServerProviderUpdateState;

// One Codex instance whose probe returns whatever `snapshot` currently holds.
const buildRegistryOverSnapshot = Effect.fn("buildRegistryOverSnapshot")(function* (
  snapshot: Ref.Ref<ServerProvider>,
) {
  const driver = ProviderDriverKind.make("codex");
  const instance = makeProviderInstance(
    ProviderInstanceId.make("codex"),
    driver,
    "codex:instance:codex",
    Ref.get(snapshot),
  );
  const layerInstanceRegistry = layerStaticInstanceRegistry([instance]);
  const scope = yield* Scope.make();
  yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
  return yield* Layer.build(
    ProviderRegistry.layer.pipe(
      Layer.provide(layerUnusedMutator),
      Layer.provideMerge(layerInstanceRegistry),
      Layer.provideMerge(configTest("t3-provider-registry-update-state-")),
      Layer.provideMerge(layerBackgroundPolicyAlwaysRun),
      Layer.provideMerge(layerNodePlatform),
    ),
  ).pipe(Scope.provide(scope));
});

// A registry over a mutable instance list, closed by the test to observe shutdown.
const makeLifecycleHarness = Effect.fnUntraced(function* (
  initial: ReadonlyArray<ProviderInstance>,
  layerFileSystem: Layer.Layer<FileSystem.FileSystem> = NodeServices.layer,
) {
  const instances = yield* Ref.make(initial);
  const changes = yield* PubSub.unbounded<void>();
  const scope = yield* Scope.make();
  yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
  const services = yield* Layer.build(
    ProviderRegistry.layer.pipe(
      Layer.provide(layerUnusedMutator),
      Layer.provide(layerFileSystem),
      Layer.provideMerge(
        Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
          getInstance: (id) =>
            Ref.get(instances).pipe(Effect.map((all) => all.find((i) => i.instanceId === id))),
          listInstances: Ref.get(instances),
          listUnavailable: Effect.succeed([]),
          streamChanges: Stream.fromPubSub(changes),
          subscribeChanges: PubSub.subscribe(changes),
        }),
      ),
      Layer.provideMerge(configTest("t3-provider-registry-lifecycle-")),
      Layer.provideMerge(layerNodePlatform),
    ),
  ).pipe(Scope.provide(scope));
  const registry = yield* ProviderRegistry.ProviderRegistry.pipe(Effect.provide(services));
  const cachePath = (instanceId: ProviderInstanceId) =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      return yield* resolveProviderStatusCachePath({
        cacheDir: config.providerStatusCacheDir,
        instanceId,
      });
    }).pipe(Effect.provide(services));
  // Resolves once the registry has reconciled `next`, which changes what it publishes.
  const reconcile = Effect.fnUntraced(function* (
    next: ReadonlyArray<ProviderInstance>,
    settled: (providers: ReadonlyArray<ServerProvider>) => boolean,
  ) {
    const published = yield* registry.streamChanges.pipe(
      Stream.filter(settled),
      Stream.runHead,
      Effect.forkChild({ startImmediately: true }),
    );
    yield* Ref.set(instances, next);
    yield* PubSub.publish(changes, undefined);
    yield* Fiber.join(published);
  });
  return { registry, instances, scope, services, cachePath, reconcile };
});

it.layer(layerProviderRegistryTestEnv)("ProviderRegistry.lifecycle", (it) => {
  describe("ProviderRegistry.layer", () => {
    describe("Codex model inventories", () => {
      const cachedProvider = {
        instanceId: ProviderInstanceId.make("codex-personal"),
        driver: ProviderDriverKind.make("codex"),
        status: "ready",
        enabled: true,
        installed: true,
        auth: { status: "authenticated" },
        checkedAt: "2026-09-04T19:00:00.000Z",
        version: "0.153.3",
        models: ["vega-alpha", "joule-alpha", "kindle-alpha", "ultima-alpha", "solstice-alpha"].map(
          (slug) => ({ slug, name: slug, isCustom: false, capabilities: null }),
        ),
        slashCommands: [],
        skills: [],
      } satisfies ServerProvider;
      const customModel = {
        slug: "custom-model",
        name: "Custom model",
        isCustom: true,
        capabilities: null,
      } as const;
      const refreshedProvider = {
        ...cachedProvider,
        checkedAt: "2026-09-04T19:01:00.000Z",
        models: [
          { slug: "gpt-6-astra", name: "GPT 6 Astra", isCustom: false, capabilities: null },
          cachedProvider.models[0]!,
          customModel,
        ],
      } satisfies ServerProvider;
      const pendingProvider = {
        ...cachedProvider,
        status: "warning",
        installed: false,
        auth: { status: "unknown" },
        models: [customModel],
      } satisfies ServerProvider;
      const failedProvider = {
        ...pendingProvider,
        checkedAt: "2026-09-04T19:02:00.000Z",
        status: "error",
        installed: true,
      } satisfies ServerProvider;

      it.effect("persists removals across failed refreshes and registry restarts", () =>
        Effect.gen(function* () {
          const config = yield* ServerConfig.ServerConfig;
          const filePath = yield* resolveProviderStatusCachePath({
            cacheDir: config.providerStatusCacheDir,
            instanceId: cachedProvider.instanceId,
          });
          yield* writeProviderStatusCache({ filePath, provider: cachedProvider });
          const nextProvider = yield* Ref.make<ServerProvider>(refreshedProvider);
          const currentProvider = yield* Ref.make<ServerProvider>(pendingProvider);
          const instance = makeProviderInstance(
            cachedProvider.instanceId,
            cachedProvider.driver,
            "codex:instance:codex-personal",
            Ref.get(currentProvider),
            {
              snapshot: {
                isAwaitingFirstCheck: Ref.get(currentProvider).pipe(
                  Effect.map((provider) => provider === pendingProvider),
                ),
                refresh: Ref.get(nextProvider).pipe(
                  Effect.tap((provider) => Ref.set(currentProvider, provider)),
                ),
              },
            },
          );
          const layerInstanceRegistry = layerStaticInstanceRegistry([instance]);
          const retainedModels = [
            customModel,
            ...refreshedProvider.models.filter((model) => !model.isCustom),
          ];

          for (const restarted of [false, true]) {
            yield* Ref.set(currentProvider, pendingProvider);
            yield* Effect.gen(function* () {
              const registry = yield* ProviderRegistry.ProviderRegistry;
              const expectedModels = restarted
                ? retainedModels
                : [customModel, ...cachedProvider.models];
              assert.deepStrictEqual((yield* registry.getProviders)[0]?.models, expectedModels);
              if (!restarted) {
                const probeFields = ({ status, installed, auth, version }: ServerProvider) => ({
                  status,
                  installed,
                  auth,
                  version,
                });
                // Boot reads the probe state from the cache, not the pending snapshot, and never persists the pending one.
                assert.deepStrictEqual(
                  probeFields((yield* registry.getProviders)[0]!),
                  probeFields(cachedProvider),
                );
                assert.deepStrictEqual(
                  probeFields((yield* readProviderStatusCache(filePath))!),
                  probeFields(cachedProvider),
                );
              }

              yield* registry.refreshInstance(instance.instanceId);
              assert.deepStrictEqual(
                (yield* readProviderStatusCache(filePath))?.models,
                restarted ? retainedModels : refreshedProvider.models,
              );

              yield* Ref.set(nextProvider, failedProvider);
              const afterFailure = yield* registry.refreshInstance(instance.instanceId);
              assert.deepStrictEqual(afterFailure[0]?.models, retainedModels);
              assert.deepStrictEqual(
                (yield* readProviderStatusCache(filePath))?.models,
                retainedModels,
              );
            }).pipe(
              Effect.provide(
                ProviderRegistry.layer.pipe(
                  Layer.provide(layerInstanceRegistry),
                  Layer.provide(layerUnusedMutator),
                ),
              ),
              Effect.scoped,
            );
          }
        }).pipe(
          Effect.provide(
            ServerConfig.layerTest(process.cwd(), {
              prefix: "t3-codex-retired-model-cache-",
            }).pipe(Layer.provideMerge(layerNodePlatform)),
          ),
        ),
      );
      it.effect("keeps a check that finished before boot over the cached status", () =>
        Effect.gen(function* () {
          const config = yield* ServerConfig.ServerConfig;
          const filePath = yield* resolveProviderStatusCachePath({
            cacheDir: config.providerStatusCacheDir,
            instanceId: cachedProvider.instanceId,
          });
          const instance = makeProviderInstance(
            cachedProvider.instanceId,
            cachedProvider.driver,
            "codex:instance:codex-personal",
            Effect.succeed(failedProvider),
            { snapshot: { isAwaitingFirstCheck: Effect.succeed(false) } },
          );
          const layerInstanceRegistry = layerStaticInstanceRegistry([instance]);

          // First boot has no cache file; the second has a stale ready one.
          for (const hasCache of [false, true]) {
            if (hasCache) {
              yield* writeProviderStatusCache({
                filePath,
                provider: { ...cachedProvider, status: "ready" },
              });
            }
            yield* Effect.gen(function* () {
              const registry = yield* ProviderRegistry.ProviderRegistry;
              assert.strictEqual((yield* registry.getProviders)[0]?.status, failedProvider.status);
              assert.strictEqual(
                (yield* readProviderStatusCache(filePath))?.status,
                failedProvider.status,
              );
            }).pipe(
              Effect.provide(
                ProviderRegistry.layer.pipe(
                  Layer.provide(layerInstanceRegistry),
                  Layer.provide(layerUnusedMutator),
                ),
              ),
              Effect.scoped,
            );
          }
        }).pipe(
          Effect.provide(
            ServerConfig.layerTest(process.cwd(), {
              prefix: "t3-codex-probed-before-boot-",
            }).pipe(Layer.provideMerge(layerNodePlatform)),
          ),
        ),
      );
    });

    describe("instance lifecycle", () => {
      const makeStreamedInstance = Effect.fnUntraced(function* (snapshot: ServerProvider) {
        const emissions = yield* Queue.unbounded<ServerProvider>();
        const pulled = yield* Queue.unbounded<string | null>();
        const unsubscribed = yield* Deferred.make<void>();
        const instance = makeProviderInstance(
          snapshot.instanceId,
          snapshot.driver,
          `${snapshot.driver}:work`,
          Effect.succeed(snapshot),
          {
            snapshot: {
              // Pull-based: the registry has handled an emission once it pulls the next one.
              streamChanges: Stream.fromQueue(emissions).pipe(
                Stream.tap((emitted) => Queue.offer(pulled, emitted.version)),
                Stream.ensuring(Deferred.succeed(unsubscribed, undefined)),
              ),
            },
          },
        );
        return { instance, emissions, pulled, unsubscribed };
      });

      it.effect.each(["removed", "replaced"] as const)(
        "ignores late emissions from a %s instance and closes its subscription",
        (scenario) =>
          Effect.gen(function* () {
            const retired = yield* makeStreamedInstance(lifecycleSnapshot("1.0.0"));
            const replacement = yield* makeStreamedInstance(lifecycleSnapshot("2.0.0"));
            const h = yield* makeLifecycleHarness([retired.instance]);
            const next = scenario === "removed" ? [] : [replacement.instance];

            // The instance registry has moved on, but this registry has not reconciled yet.
            yield* Ref.set(h.instances, next);
            yield* Queue.offerAll(retired.emissions, [
              lifecycleSnapshot("late-1"),
              lifecycleSnapshot("late-2"),
            ]);
            yield* Queue.take(retired.pulled);
            yield* Queue.take(retired.pulled);
            assert.deepStrictEqual(
              (yield* h.registry.getProviders).map(({ version }) => version),
              ["1.0.0"],
            );

            yield* h.reconcile(next, (providers) => providers[0]?.version !== "1.0.0");
            yield* Deferred.await(retired.unsubscribed);
            assert.deepStrictEqual(
              (yield* h.registry.getProviders).map(({ version }) => version),
              scenario === "removed" ? [] : ["2.0.0"],
            );
          }),
      );

      it.effect("gives a probe the service scope, not the scope of the request that asked", () =>
        Effect.gen(function* () {
          const probeScopes = yield* Queue.unbounded<Option.Option<Scope.Scope>>();
          const snapshot = lifecycleSnapshot("1.0.0");
          const instance = makeProviderInstance(
            snapshot.instanceId,
            snapshot.driver,
            "codex:work",
            Effect.serviceOption(Scope.Scope).pipe(
              Effect.tap((scope) => Queue.offer(probeScopes, scope)),
              Effect.as(snapshot),
            ),
          );
          const h = yield* makeLifecycleHarness([instance]);
          yield* Queue.clear(probeScopes);
          const request = yield* Scope.make();
          yield* h.registry.refreshInstance(snapshot.instanceId).pipe(Scope.provide(request));
          yield* Scope.close(request, Exit.void);
          const scope = Option.getOrThrow(yield* Queue.take(probeScopes));
          assert.notStrictEqual(scope, request);
          assert.strictEqual(scope.state._tag, "Open");
        }),
      );

      it.effect("starts clean when an instance id is given to another driver", () =>
        Effect.gen(function* () {
          const model = {
            slug: "gpt-6.1-sol",
            name: "Sol",
            isCustom: false,
            capabilities: codexModelCapabilities,
          } satisfies ServerProvider["models"][number];
          const codex = yield* makeStreamedInstance({
            ...lifecycleSnapshot("1.0.0"),
            models: [model],
          });
          // An unfinished check keeps the same driver's earlier models.
          const acp = yield* makeStreamedInstance({
            ...lifecycleSnapshot("0.1.0", "acpRegistry"),
            status: "warning",
          });
          const h = yield* makeLifecycleHarness([codex.instance]);
          yield* h.registry.setProviderMaintenanceActionState({
            instanceId: codex.instance.instanceId,
            action: "update",
            state: makeUpdateState("failed"),
          });
          yield* h.reconcile([acp.instance], ([provider]) => provider?.driver === "acpRegistry");

          const [published] = yield* h.registry.getProviders;
          assert.deepStrictEqual(published?.models, []);
          assert.strictEqual(published?.updateState, undefined);
          const cached = yield* readProviderStatusCache(
            yield* h.cachePath(codex.instance.instanceId),
          ).pipe(Effect.provide(NodeServices.layer));
          assert.strictEqual(cached?.driver, "acpRegistry");
          assert.deepStrictEqual(cached?.models, []);
        }),
      );

      it.effect("never lets a slow older cache write land after a newer one", () =>
        Effect.gen(function* () {
          const firstRename = yield* Deferred.make<void>();
          const releaseFirst = yield* Deferred.make<void>();
          const landed: Array<string> = [];
          let gated = false;
          // Synchronous, so an unserialized second write would finish while the first is held.
          const pending = new Map<string, string>();
          const notFound = (method: string) =>
            Effect.fail(
              PlatformError.systemError({ _tag: "NotFound", module: "FileSystem", method }),
            );
          const layerMemoryFileSystem = FileSystem.layerNoop({
            readLink: () => notFound("readLink"),
            readFileString: () => notFound("readFileString"),
            stat: () => notFound("stat"),
            exists: () => Effect.succeed(false),
            makeDirectory: () => Effect.void,
            makeTempDirectory: () => Effect.succeed("/memory/temporary"),
            remove: () => Effect.void,
            chmod: () => Effect.void,
            open: (path) =>
              Effect.succeed({
                writeAll: (bytes: Uint8Array) =>
                  Effect.sync(() => void pending.set(path, new TextDecoder().decode(bytes))),
                sync: Effect.void,
              } as unknown as FileSystem.File),
            rename: (from) => {
              const { version } = decodeServerProvider(JSON.parse(pending.get(from) ?? "{}"));
              const land = Effect.sync(() => void landed.push(version ?? "none"));
              if (gated || version !== "2.0.0") return land;
              gated = true;
              return Deferred.succeed(firstRename, undefined).pipe(
                Effect.andThen(Deferred.await(releaseFirst)),
                Effect.andThen(land),
              );
            },
          });
          const probed = yield* Deferred.make<void>();
          const current = yield* Ref.make<ServerProvider>(lifecycleSnapshot("1.0.0"));
          const emissions = yield* Queue.unbounded<ServerProvider>();
          const newest = lifecycleSnapshot("3.0.0");
          const instance = makeProviderInstance(
            newest.instanceId,
            newest.driver,
            "codex:work",
            Ref.get(current),
            {
              snapshot: {
                refresh: Ref.set(current, newest).pipe(
                  Effect.andThen(Deferred.succeed(probed, undefined)),
                  Effect.as(newest),
                ),
                streamChanges: Stream.fromQueue(emissions),
              },
            },
          );
          const h = yield* makeLifecycleHarness([instance], layerMemoryFileSystem);
          yield* Queue.offer(emissions, lifecycleSnapshot("2.0.0"));
          yield* Deferred.await(firstRename);

          const refresh = yield* h.registry
            .refreshInstance(newest.instanceId)
            .pipe(Effect.forkChild({ startImmediately: true }));
          yield* Deferred.await(probed);
          yield* Effect.yieldNow;
          assert.notInclude(landed, "3.0.0");
          yield* Deferred.succeed(releaseFirst, undefined);
          yield* Fiber.join(refresh);
          assert.strictEqual(landed.at(-1), "3.0.0");
        }),
      );

      it.effect.each(["instance", "all"] as const)(
        "interrupts an in-flight refresh (%s) when the registry closes",
        (target) =>
          Effect.gen(function* () {
            const probeStarted = yield* Deferred.make<void>();
            const probeInterrupted = yield* Deferred.make<void>();
            const initial = lifecycleSnapshot("1.0.0");
            const h = yield* makeLifecycleHarness([
              makeProviderInstance(
                initial.instanceId,
                initial.driver,
                "codex:work",
                Effect.succeed(initial),
                {
                  snapshot: {
                    refresh: Deferred.succeed(probeStarted, undefined).pipe(
                      Effect.andThen(Effect.never),
                      Effect.onInterrupt(() => Deferred.succeed(probeInterrupted, undefined)),
                    ),
                  },
                },
              ),
            ]);
            const cachePath = yield* h.cachePath(initial.instanceId);
            const readCache = readProviderStatusCache(cachePath).pipe(
              Effect.provide(NodeServices.layer),
            );
            assert.isDefined(yield* readCache);
            const run =
              target === "all"
                ? h.registry.refresh()
                : h.registry.refreshInstance(initial.instanceId);
            const caller = yield* run.pipe(Effect.forkChild);
            yield* Deferred.await(probeStarted);

            yield* Scope.close(h.scope, Exit.void);
            yield* Deferred.await(probeInterrupted);
            // The waiting caller settles instead of hanging, and so does one that arrives later.
            assert.isTrue(Exit.hasInterrupts(yield* Fiber.await(caller)));
            assert.isTrue(Exit.hasInterrupts(yield* Effect.exit(run)));
            // Closing removed the cache directory, so any later write would bring it back.
            assert.isUndefined(yield* readCache);
          }),
      );
    });

    it.effect("invalidates model caches only for an explicit model refresh", () =>
      Effect.gen(function* () {
        const updateEvents = yield* Ref.make<ReadonlyArray<string>>([]);
        const hookFails = yield* Ref.make(false);
        const makeInstance = (name: string) =>
          Effect.gen(function* () {
            const driver = ProviderDriverKind.make("codex");
            const instanceId = ProviderInstanceId.make(name);
            const provider = {
              instanceId,
              driver,
              status: "ready",
              enabled: true,
              installed: true,
              auth: { status: "authenticated" },
              checkedAt: "2026-06-10T00:00:00.000Z",
              version: "1.0.0",
              models: [],
              slashCommands: [],
              skills: [],
            } as const satisfies ServerProvider;
            const invalidations = yield* Ref.make(0);
            const probes = yield* Ref.make(0);
            const maintenanceReads = yield* Ref.make<ReadonlyArray<boolean | "afterUpdate">>([]);
            const instance = makeProviderInstance(
              instanceId,
              driver,
              `codex:instance:${name}`,
              Effect.succeed(provider),
              {
                invalidateCaches: Ref.update(invalidations, (count) => count + 1).pipe(
                  Effect.andThen(
                    Ref.update(updateEvents, (events) => [...events, `invalidate:${name}`]),
                  ),
                ),
                afterUpdate: Ref.update(maintenanceReads, (reads) => [
                  ...reads,
                  "afterUpdate" as const,
                ]).pipe(
                  Effect.andThen(
                    Ref.update(updateEvents, (events) => [...events, `afterUpdate:${name}`]),
                  ),
                  Effect.andThen(Ref.get(hookFails)),
                  Effect.flatMap((fails) =>
                    fails
                      ? Effect.fail(new ProviderDriverError({ driver, instanceId, detail: "hook" }))
                      : Effect.void,
                  ),
                ),
                snapshot: {
                  resolveMaintenance: (options) =>
                    Ref.update(maintenanceReads, (reads) => [
                      ...reads,
                      options?.fresh === true,
                    ]).pipe(
                      Effect.as(
                        makeManualOnlyProviderMaintenanceCapabilities({
                          provider: driver,
                          packageName: `${name}-package`,
                        }),
                      ),
                    ),
                  refresh: Ref.update(probes, (count) => count + 1).pipe(Effect.as(provider)),
                },
              },
            );
            const takeMaintenanceReads = Ref.getAndSet(maintenanceReads, []);
            return { instance, invalidations, probes, takeMaintenanceReads };
          });
        const first = yield* makeInstance("codex_first");
        const second = yield* makeInstance("codex_second");
        const instances = [first.instance, second.instance];
        const layerInstanceRegistry = layerStaticInstanceRegistry(instances);
        const cachedVersions = new Map<string, string | null>([
          ["codex_first-package", "1.0.0"],
          ["codex_second-package", "1.0.0"],
        ]);
        const layerLatestVersions = Layer.succeed(ProviderLatestVersions.ProviderLatestVersions, {
          cached: (key, lookup) =>
            cachedVersions.has(key)
              ? Effect.succeed(cachedVersions.get(key) ?? null)
              : lookup.pipe(
                  Effect.tap((value) => Effect.sync(() => void cachedVersions.set(key, value))),
                ),
          invalidate: (key) => Effect.sync(() => void cachedVersions.delete(key)),
        });
        const readCachedVersion = (key: string, latest = "2.0.0") =>
          ProviderLatestVersions.ProviderLatestVersions.use((latestVersions) =>
            latestVersions.cached(key, Effect.succeed(latest)),
          );

        yield* Effect.gen(function* () {
          const registry = yield* ProviderRegistry.ProviderRegistry;

          yield* registry.refreshInstance(first.instance.instanceId);
          yield* registry.refresh();
          assert.strictEqual(yield* Ref.get(first.invalidations), 0);
          assert.strictEqual(yield* readCachedVersion("codex_first-package"), "1.0.0");
          yield* first.takeMaintenanceReads;

          yield* registry.invalidateModelCaches({ instanceId: first.instance.instanceId });
          // The instance refresh that follows resolves installer metadata fresh itself.
          assert.deepStrictEqual(yield* first.takeMaintenanceReads, [false]);
          assert.strictEqual(yield* Ref.get(first.invalidations), 1);
          assert.strictEqual(yield* Ref.get(second.invalidations), 0);
          assert.strictEqual(yield* readCachedVersion("codex_first-package"), "2.0.0");
          assert.strictEqual(yield* readCachedVersion("codex_second-package"), "1.0.0");

          yield* registry.invalidateModelCaches({});
          assert.strictEqual(yield* Ref.get(first.invalidations), 2);
          assert.strictEqual(yield* Ref.get(second.invalidations), 1);
          assert.strictEqual(yield* readCachedVersion("codex_second-package"), "2.0.0");
          yield* first.takeMaintenanceReads;

          // Only a cached workspace refresh leaves the fresh resolution to this call.
          const workspace = { instanceId: first.instance.instanceId, cwd: process.cwd() };
          yield* registry.invalidateModelCaches(workspace);
          assert.deepStrictEqual(yield* first.takeMaintenanceReads, [true]);
          yield* registry.invalidateModelCaches({ ...workspace, fresh: true });
          assert.deepStrictEqual(yield* first.takeMaintenanceReads, [false]);

          yield* first.takeMaintenanceReads;
          yield* Ref.set(updateEvents, []);
          yield* registry.refreshAfterUpdate(first.instance.driverKind, first.instance.instanceId);
          assert.deepStrictEqual((yield* first.takeMaintenanceReads).slice(0, 2), [
            "afterUpdate",
            true,
          ]);
          assert.notInclude(yield* second.takeMaintenanceReads, "afterUpdate");
          // Instances sharing the replaced service must not cache its old version.
          assert.strictEqual((yield* Ref.get(updateEvents))[0], "afterUpdate:codex_first");

          // A failed hook leaves the probe to report what is running.
          yield* Ref.set(hookFails, true);
          const probesBeforeFailedHook = yield* Ref.get(first.probes);
          const refreshed = yield* registry.refreshAfterUpdate(
            first.instance.driverKind,
            first.instance.instanceId,
          );
          assert.strictEqual(yield* Ref.get(first.probes), probesBeforeFailedHook + 1);
          assert.include(
            refreshed.map((provider) => provider.instanceId),
            first.instance.instanceId,
          );
        }).pipe(
          Effect.provide(
            ProviderRegistry.layer.pipe(
              Layer.provideMerge(layerInstanceRegistry),
              Layer.provideMerge(ModelManifest.layerBundledOnly),
              Layer.provideMerge(layerLatestVersions),
              Layer.provide(layerUnusedMutator),
              Layer.provideMerge(
                ServerConfig.layerTest(process.cwd(), {
                  prefix: "t3-provider-registry-model-cache-",
                }),
              ),
              Layer.provideMerge(NodeServices.layer),
            ),
          ),
        );
      }),
    );

    it.effect(
      "a second request for a cwd being scanned gets its result, even if the first leaves",
      () =>
        Effect.gen(function* () {
          const driver = ProviderDriverKind.make("codex");
          const instanceId = ProviderInstanceId.make("codex");
          const provider = {
            instanceId,
            driver,
            status: "ready",
            enabled: true,
            installed: true,
            auth: { status: "authenticated" },
            checkedAt: "2026-06-10T00:00:00.000Z",
            version: "1.0.0",
            models: [],
            slashCommands: [],
            skills: [],
          } as const satisfies ServerProvider;
          const scanStarted = yield* Deferred.make<void>();
          const releaseScan = yield* Deferred.make<void>();
          const scans = yield* Ref.make(0);
          const instance: ProviderInstance = makeProviderInstance(
            instanceId,
            driver,
            "codex:instance:codex",
            Effect.succeed(provider),
            {
              snapshotForCwd: () =>
                Ref.update(scans, (count) => count + 1).pipe(
                  Effect.andThen(Deferred.succeed(scanStarted, undefined)),
                  Effect.andThen(Deferred.await(releaseScan)),
                  Effect.as(provider),
                ),
            },
          );
          const layerInstanceRegistry = layerStaticInstanceRegistry([instance]);
          const scope = yield* Scope.make();
          yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
          const runtimeServices = yield* Layer.build(
            ProviderRegistry.layer.pipe(
              Layer.provide(layerUnusedMutator),
              Layer.provideMerge(layerInstanceRegistry),
              Layer.provideMerge(
                ServerConfig.layerTest(process.cwd(), {
                  prefix: "t3-provider-registry-shared-workspace-scan-",
                }),
              ),
              Layer.provideMerge(layerNodePlatform),
            ),
          ).pipe(Scope.provide(scope));

          yield* Effect.gen(function* () {
            const registry = yield* ProviderRegistry.ProviderRegistry;
            const refresh = registry.refreshWorkspaceSnapshot({ instanceId, cwd: "/workspace" });
            const first = yield* Effect.forkChild(refresh);
            yield* Deferred.await(scanStarted);
            const second = yield* Effect.forkChild(refresh, { startImmediately: true });
            yield* Fiber.interrupt(first);
            yield* Deferred.succeed(releaseScan, undefined);
            assert.deepStrictEqual(
              (yield* Fiber.join(second))[0]?.workspaceSnapshots?.map((snapshot) => snapshot.cwd),
              ["/workspace"],
            );
            assert.strictEqual(yield* Ref.get(scans), 1);
          }).pipe(Effect.provide(runtimeServices));
        }),
    );

    // A login shell stand-in that prints the capture with one more PATH entry, as a profile edited
    // after launch would.
    const withLateLoginShell = <A, E, R>(effect: (shell: string) => Effect.Effect<A, E, R>) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-login-shell-" });
        const shell = `${dir}/sh`;
        yield* fs.writeFileString(
          shell,
          '#!/bin/sh\nPATH=/opt/late:/usr/bin exec /bin/sh -c "$2"\n',
        );
        yield* fs.chmod(shell, 0o755);
        return yield* effect(shell);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

    it.effect.each([
      {
        name: "Windows PATH",
        platform: "win32" as const,
        path: "C:\\Windows",
        expectedPath: "C:\\Windows;C:\\Tools",
      },
      {
        name: "login-shell PATH",
        platform: "linux" as const,
        path: "/usr/bin",
        expectedPath: "/opt/late:/usr/bin",
      },
    ])("rebuilds only instances missing their CLI when a refresh finds a new $name", (host) =>
      withLateLoginShell((shell) => {
        const env: NodeJS.ProcessEnv = { PATH: host.path, SHELL: shell };
        return Effect.gen(function* () {
          const driver = ProviderDriverKind.make("codex");
          const makeInstance = (id: string, installed: boolean): ProviderInstance => {
            const instanceId = ProviderInstanceId.make(id);
            const provider = {
              instanceId,
              driver,
              status: installed ? "ready" : "error",
              enabled: true,
              installed,
              auth: { status: "unknown" },
              checkedAt: "1970-01-01T00:00:00.000Z",
              version: null,
              models: [],
              slashCommands: [],
              skills: [],
            } as const satisfies ServerProvider;
            return makeProviderInstance(
              instanceId,
              driver,
              `codex:${id}`,
              Effect.succeed(provider),
            );
          };
          const instances = [makeInstance("present", true), makeInstance("missing", false)];
          const rebuilt: Array<ReadonlyArray<ProviderInstanceId>> = [];
          const changes = yield* PubSub.unbounded<void>();
          const services = yield* Layer.build(
            ProviderRegistry.layer.pipe(
              Layer.provide(
                Layer.mock(ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutator)({
                  rebuild: (ids) => Effect.sync(() => void rebuilt.push(ids)),
                }),
              ),
              Layer.provideMerge(
                Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
                  getInstance: (id) => Effect.succeed(instances.find((i) => i.instanceId === id)),
                  listInstances: Effect.succeed(instances),
                  listUnavailable: Effect.succeed([]),
                  streamChanges: Stream.fromPubSub(changes),
                  subscribeChanges: PubSub.subscribe(changes),
                }),
              ),
              Layer.provideMerge(
                ServerConfig.layerTest(process.cwd(), {
                  prefix: "t3-provider-registry-path-",
                }),
              ),
              Layer.provideMerge(layerNodePlatform),
            ),
          );
          const registry = yield* ProviderRegistry.ProviderRegistry.pipe(Effect.provide(services));

          yield* registry.refresh();

          assert.strictEqual(env.PATH, host.expectedPath);
          assert.deepStrictEqual(rebuilt, [[ProviderInstanceId.make("missing")]]);
        }).pipe(
          Effect.provideService(HostProcess.Platform, host.platform),
          Effect.provideService(HostProcess.Environment, env),
          Effect.provideService(WindowsShellEnvironment, () =>
            Effect.succeed({ PATH: "C:\\Windows;C:\\Tools" }),
          ),
        );
      }),
    );

    it.effect("publishes a new label for an instance the registry kept live", () =>
      Effect.gen(function* () {
        const driver = ProviderDriverKind.make("antigravity");
        const instanceId = ProviderInstanceId.make("account-a");
        let displayName = "Account A";
        const instance: ProviderInstance = {
          ...makeProviderInstance(
            instanceId,
            driver,
            "antigravity:account-a",
            Effect.sync(() => ({
              instanceId,
              driver,
              displayName,
              status: "ready" as const,
              enabled: true,
              installed: true,
              auth: { status: "authenticated" as const },
              checkedAt: "1970-01-01T00:00:00.000Z",
              version: "1.0.0",
              models: [],
              slashCommands: [],
              skills: [],
            })),
            { snapshot: { refresh: Effect.die("unused") } },
          ),
          get displayName() {
            return displayName;
          },
        };
        const changes = yield* PubSub.unbounded<void>();
        const scope = yield* Scope.make();
        yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
        const services = yield* Layer.build(
          ProviderRegistry.layer.pipe(
            Layer.provide(layerUnusedMutator),
            Layer.provideMerge(
              Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
                getInstance: () => Effect.succeed(instance),
                listInstances: Effect.succeed([instance]),
                listUnavailable: Effect.succeed([]),
                streamChanges: Stream.fromPubSub(changes),
                subscribeChanges: PubSub.subscribe(changes),
              }),
            ),
            Layer.provideMerge(configTest("t3-provider-registry-label-")),
            Layer.provideMerge(layerNodePlatform),
          ),
        ).pipe(Scope.provide(scope));
        const registry = yield* ProviderRegistry.ProviderRegistry.pipe(Effect.provide(services));
        const relabelled = yield* registry.streamChanges.pipe(
          Stream.filter((providers) => providers[0]?.displayName === "Account B"),
          Stream.runHead,
          Effect.forkChild({ startImmediately: true }),
        );
        displayName = "Account B";
        yield* PubSub.publish(changes, undefined);
        assert.isTrue(Option.isSome(yield* Fiber.join(relabelled)));
      }),
    );

    it.effect(
      "fills manifest thought_level fallbacks for unobserved Antigravity models while keeping live probes",
      () =>
        Effect.gen(function* () {
          const driver = ProviderDriverKind.make("antigravity");
          const instanceId = ProviderInstanceId.make("antigravity");
          const snapshot = yield* Ref.make<ServerProvider>({
            instanceId,
            driver,
            displayName: "Antigravity",
            status: "ready",
            enabled: true,
            installed: true,
            auth: { status: "authenticated" },
            checkedAt: "2026-12-18T18:00:00.000Z",
            version: "1.6.0",
            models: [
              {
                slug: "gemini-4-carbon",
                name: "Gemini 4 Carbon",
                isCustom: false,
                capabilities: null,
              },
              {
                slug: "gemini-helium",
                name: "Gemini Helium",
                isCustom: false,
                capabilities: null,
              },
              {
                slug: "gemini-pro-orchestrator-neon",
                name: "Orchestrator (Neon)",
                isCustom: false,
                capabilities: null,
              },
            ],
            slashCommands: [],
            skills: [],
          });
          const instance = makeProviderInstance(
            instanceId,
            driver,
            "antigravity:antigravity",
            Ref.get(snapshot),
            { snapshot: { refresh: Ref.get(snapshot) } },
          );
          const changes = yield* PubSub.unbounded<void>();
          const scope = yield* Scope.make();
          yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
          const services = yield* Layer.build(
            ProviderRegistry.layer.pipe(
              Layer.provide(layerUnusedMutator),
              Layer.provideMerge(
                Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
                  getInstance: () => Effect.succeed(instance),
                  listInstances: Effect.succeed([instance]),
                  listUnavailable: Effect.succeed([]),
                  streamChanges: Stream.fromPubSub(changes),
                  subscribeChanges: PubSub.subscribe(changes),
                }),
              ),
              Layer.provideMerge(configTest("t3-provider-registry-antigravity-manifest-")),
              Layer.provideMerge(layerNodePlatform),
            ),
          ).pipe(Scope.provide(scope));
          const registry = yield* ProviderRegistry.ProviderRegistry.pipe(Effect.provide(services));

          const levelsOf = (providers: ReadonlyArray<ServerProvider>, slug: string) => {
            const descriptor = providers[0]?.models.find((model) => model.slug === slug)
              ?.capabilities?.optionDescriptors?.[0];
            return descriptor?.type === "select"
              ? descriptor.options.map((choice) => choice.id)
              : [];
          };

          const initial = yield* registry.refreshInstance(instanceId);
          assert.deepStrictEqual(levelsOf(initial, "gemini-4-carbon"), ["low", "medium", "high"]);
          assert.deepStrictEqual(levelsOf(initial, "gemini-helium"), [
            "low",
            "medium",
            "high",
            "xhigh",
          ]);
          assert.deepStrictEqual(levelsOf(initial, "gemini-pro-orchestrator-neon"), []);

          // A live probe overrides the manifest fallback and stays retained across unobserved snapshots.
          const liveHelium = createModelCapabilities({
            optionDescriptors: [
              selectDescriptor("thought_level", "Thinking Level", [
                { id: "minimal", label: "Minimal" },
                { id: "low", label: "Low" },
                { id: "medium", label: "Medium" },
                { id: "high", label: "High", isDefault: true },
                { id: "xhigh", label: "Extra" },
              ]),
            ],
          });
          yield* Ref.update(snapshot, (current) => ({
            ...current,
            checkedAt: "2026-12-18T18:01:00.000Z",
            models: current.models.map((model) =>
              model.slug === "gemini-helium" ? { ...model, capabilities: liveHelium } : model,
            ),
          }));
          const probed = yield* registry.refreshInstance(instanceId);
          assert.deepStrictEqual(levelsOf(probed, "gemini-helium"), [
            "minimal",
            "low",
            "medium",
            "high",
            "xhigh",
          ]);

          yield* Ref.update(snapshot, (current) => ({
            ...current,
            checkedAt: "2026-12-18T18:02:00.000Z",
            models: current.models.map((model) =>
              model.slug === "gemini-helium" ? { ...model, capabilities: null } : model,
            ),
          }));
          const afterUnobserved = yield* registry.refreshInstance(instanceId);
          assert.deepStrictEqual(levelsOf(afterUnobserved, "gemini-helium"), [
            "minimal",
            "low",
            "medium",
            "high",
            "xhigh",
          ]);
        }),
    );

    it.effect("reports a provider's mode limits, and none where it has no say", () =>
      Effect.gen(function* () {
        const h = yield* makeWorkspaceRescanHarness;
        const limitsOf = (id: ProviderInstanceId) =>
          h.registry.runtimeModeLimits({ instanceId: id, scanCwd: "/workspace" });
        assert.deepEqual(yield* limitsOf(h.first.instance.instanceId), []);
        assert.isNull(yield* limitsOf(ProviderInstanceId.make("removed")));
        yield* Ref.set(h.instances, [
          {
            ...h.first.instance,
            runtimeModeLimitsForCwd: (cwd) =>
              Effect.succeed(
                cwd === "/workspace" ? [{ mode: "auto", reason: "project-settings" }] : [],
              ),
          },
        ]);
        assert.deepEqual(yield* limitsOf(h.first.instance.instanceId), [
          { mode: "auto", reason: "project-settings" },
        ]);
      }),
    );

    it.effect("rescans a requested cwd whose snapshot is still current", () =>
      Effect.gen(function* () {
        const h = yield* makeWorkspaceRescanHarness;
        yield* h.seed("/barrier");
        yield* h.seed("/workspace");
        assert.deepEqual(yield* h.skillsOf("/workspace"), ["initial"]);
        yield* Queue.offer(h.first.rescans, "/workspace");
        const complete = yield* h.nextScan("/workspace");
        yield* complete("hook");
        yield* h.drainRescans;
        assert.deepEqual(yield* h.skillsOf("/workspace"), ["hook"]);
        // Clients that fetched the old skills are told to fetch again.
        const scannedAt = (yield* h.registry.getProviders)[0]?.workspaceSnapshots?.find(
          (snapshot) => snapshot.cwd === "/workspace",
        )?.checkedAt;
        assert.isString(scannedAt);
        assert.equal(yield* h.rescannedAtOf, scannedAt);
      }),
    );

    it.effect("stamps a rescan whose awaited scan already published the change", () =>
      Effect.gen(function* () {
        const h = yield* makeWorkspaceRescanHarness;
        yield* h.seed("/barrier");
        yield* h.seed("/workspace");
        const ordinary = yield* h.refresh("/workspace", true).pipe(Effect.forkChild);
        const completeOrdinary = yield* h.nextScan("/workspace");
        yield* Queue.offer(h.first.rescans, "/workspace");
        yield* Queue.take(h.first.reports);
        // Let the consumer reach its wait on the running scan.
        yield* TestClock.adjust(0);
        yield* completeOrdinary("hook");
        yield* Fiber.join(ordinary);
        const completeRescan = yield* h.nextScan("/workspace");
        yield* completeRescan("hook");
        yield* h.drainRescans;
        assert.isString(yield* h.rescannedAtOf);
      }),
    );

    it.effect("stamps a rescan that changed only the directory's models", () =>
      Effect.gen(function* () {
        const h = yield* makeWorkspaceRescanHarness;
        yield* h.seed("/barrier");
        yield* h.seed("/workspace");
        yield* Queue.offer(h.first.rescans, "/workspace");
        const complete = yield* h.nextScan("/workspace");
        yield* complete("initial", [
          { slug: "vendor/live", name: "Live", isCustom: false, capabilities: null },
        ]);
        yield* h.drainRescans;
        assert.isString(yield* h.rescannedAtOf);
      }),
    );

    it.effect("leaves workspaceRescannedAt unset when a rescan changes nothing", () =>
      Effect.gen(function* () {
        const h = yield* makeWorkspaceRescanHarness;
        yield* h.seed("/barrier");
        yield* h.seed("/workspace");
        yield* Queue.offer(h.first.rescans, "/workspace");
        const complete = yield* h.nextScan("/workspace");
        yield* complete("initial");
        yield* h.drainRescans;
        assert.deepEqual(yield* h.skillsOf("/workspace"), ["initial"]);
        assert.equal(yield* h.rescannedAtOf, undefined);
      }),
    );

    it.effect("starts no scan for a reported cwd nobody requested", () =>
      Effect.gen(function* () {
        const h = yield* makeWorkspaceRescanHarness;
        yield* h.seed("/barrier");
        yield* Queue.offer(h.first.rescans, "/unrequested");
        // The next scan being the barrier's shows the report started none.
        yield* h.drainRescans;
        assert.deepEqual(yield* h.skillsOf("/unrequested"), undefined);
      }),
    );

    it.effect("rescans after an initial scan in flight when the hook report arrives", () =>
      Effect.gen(function* () {
        const h = yield* makeWorkspaceRescanHarness;
        yield* h.seed("/barrier");
        const initial = yield* h.refresh("/workspace").pipe(Effect.forkChild);
        const completeInitial = yield* h.nextScan("/workspace");
        yield* Queue.offer(h.first.rescans, "/workspace");
        yield* Queue.take(h.first.reports);
        // Let the consumer reach its wait on the running scan.
        yield* TestClock.adjust(0);
        yield* completeInitial("initial");
        // The requesting client's reply is its only copy of the scan, so the rescan must not
        // supersede it.
        const reply = yield* Fiber.join(initial);
        assert.deepEqual(
          reply[0]?.workspaceSnapshots
            ?.find((s) => s.cwd === "/workspace")
            ?.skills?.map((s) => s.name),
          ["initial"],
        );
        const completeRescan = yield* h.nextScan("/workspace");
        yield* completeRescan("hook");
        yield* h.drainRescans;
        assert.deepEqual(yield* h.skillsOf("/workspace"), ["hook"]);
      }),
    );

    it.effect("lets a fresh refresh started while a rescan waits keep its own result", () =>
      Effect.gen(function* () {
        const h = yield* makeWorkspaceRescanHarness;
        yield* h.seed("/barrier");
        const initial = yield* h.refresh("/workspace").pipe(Effect.forkChild);
        const completeInitial = yield* h.nextScan("/workspace");
        yield* Queue.offer(h.first.rescans, "/workspace");
        yield* Queue.take(h.first.reports);
        // Let the consumer reach its wait on the running scan.
        yield* TestClock.adjust(0);
        const fresh = yield* h.refresh("/workspace", true).pipe(Effect.forkChild);
        const completeFresh = yield* h.nextScan("/workspace");
        yield* completeInitial("initial");
        yield* completeFresh("fresh");
        yield* Fiber.join(initial);
        const reply = yield* Fiber.join(fresh);
        assert.deepEqual(
          reply[0]?.workspaceSnapshots
            ?.find((s) => s.cwd === "/workspace")
            ?.skills?.map((s) => s.name),
          ["fresh"],
        );
        // The rescan joins the fresh scan, so the next scan started is the barrier's.
        yield* h.drainRescans;
        assert.deepEqual(yield* h.skillsOf("/workspace"), ["fresh"]);
      }),
    );

    it.effect("ignores a queued rescan from a replaced instance", () =>
      Effect.gen(function* () {
        const h = yield* makeWorkspaceRescanHarness;
        yield* h.seed("/workspace");
        yield* h.seed("/barrier");
        const replacement = yield* h.makeInstance;
        // The first rescan holds the serial consumer. The forwarder pulls the last report only
        // after queueing the one before it.
        yield* Queue.offerAll(h.first.rescans, ["/barrier", "/workspace", "/workspace"]);
        const completeRetiredBarrier = yield* h.nextScan("/barrier");
        yield* Queue.take(h.first.reports);
        yield* Queue.take(h.first.reports);
        yield* Queue.take(h.first.reports);
        const rebuilt = yield* h.registry.streamChanges.pipe(
          Stream.filter((providers) => providers[0]?.workspaceSnapshots === undefined),
          Stream.runHead,
          Effect.forkChild({ startImmediately: true }),
        );
        yield* Ref.set(h.instances, [replacement.instance]);
        yield* PubSub.publish(h.changes, undefined);
        yield* Fiber.join(rebuilt);
        yield* h.seed("/workspace");
        yield* h.seed("/barrier");
        yield* completeRetiredBarrier("retired");
        yield* Queue.offer(replacement.rescans, "/barrier");
        // A scan started for the stale report would come before the barrier's.
        const completeBarrier = yield* h.nextScan("/barrier");
        yield* completeBarrier("barrier");
        assert.deepEqual(yield* h.skillsOf("/workspace"), ["initial"]);
      }),
    );

    it.effect("scans scanCwd for skills only on a normal workspace refresh", () =>
      Effect.gen(function* () {
        const driver = ProviderDriverKind.make("codex");
        const instanceId = ProviderInstanceId.make("codex");
        const provider = {
          instanceId,
          driver,
          status: "ready",
          enabled: true,
          installed: true,
          auth: { status: "authenticated" },
          checkedAt: "2026-06-10T00:00:00.000Z",
          version: "1.0.0",
          models: [],
          slashCommands: [],
          skills: [],
        } as const satisfies ServerProvider;
        const scannedDirectories = yield* Ref.make<ReadonlyArray<string>>([]);
        const instance: ProviderInstance = makeProviderInstance(
          instanceId,
          driver,
          "codex:instance:codex",
          Effect.succeed(provider),
          {
            snapshotForCwd: (directory) =>
              Ref.update(scannedDirectories, (directories) => [...directories, directory]).pipe(
                Effect.as({
                  ...provider,
                  skills: [{ name: "finalize", path: `${directory}/finalize`, enabled: true }],
                }),
              ),
          },
        );
        const layerInstanceRegistry = layerStaticInstanceRegistry([instance]);
        const scope = yield* Scope.make();
        yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
        const runtimeServices = yield* Layer.build(
          ProviderRegistry.layer.pipe(
            Layer.provide(layerUnusedMutator),
            Layer.provideMerge(layerInstanceRegistry),
            Layer.provideMerge(
              ServerConfig.layerTest(process.cwd(), {
                prefix: "t3-provider-registry-scan-cwd-",
              }),
            ),
            Layer.provideMerge(layerNodePlatform),
          ),
        ).pipe(Scope.provide(scope));

        yield* Effect.gen(function* () {
          const registry = yield* ProviderRegistry.ProviderRegistry;
          let resolutions = 0;
          const skipped = yield* registry.refreshWorkspaceSnapshot({
            instanceId,
            cwd: "/worktree",
            modelsOnly: true,
            resolveScanCwd: () => {
              resolutions++;
              return Effect.succeed("/project");
            },
          });
          assert.equal(resolutions, 0);
          assert.deepStrictEqual(yield* Ref.get(scannedDirectories), []);
          assert.isUndefined(skipped[0]?.workspaceSnapshots?.[0]);
          const providers = yield* registry.refreshWorkspaceSnapshot({
            instanceId,
            cwd: "/worktree",
            scanCwd: "/project",
          });
          assert.deepStrictEqual(yield* Ref.get(scannedDirectories), ["/project"]);
          assert.deepStrictEqual(
            providers[0]?.workspaceSnapshots
              ?.find((snapshot) => snapshot.cwd === "/worktree")
              ?.skills?.map((skill) => skill.path),
            ["/project/finalize"],
          );
        }).pipe(Effect.provide(runtimeServices));
      }),
    );

    it.effect("publishes workspace skills while machine health is in error", () =>
      Effect.gen(function* () {
        const driver = ProviderDriverKind.make("codex");
        const instanceId = ProviderInstanceId.make("codex");
        const healthyProvider = {
          instanceId,
          driver,
          status: "ready",
          enabled: true,
          installed: true,
          auth: { status: "authenticated" },
          checkedAt: "2026-06-10T00:00:00.000Z",
          version: "1.0.0",
          models: [],
          slashCommands: [COMPACT_SLASH_COMMAND],
          skills: [],
        } as const satisfies ServerProvider;
        const unhealthyProvider = {
          ...healthyProvider,
          status: "error",
          auth: { status: "unknown" },
          message: "Codex app-server provider probe failed: unauthorized (401).",
          slashCommands: [],
        } as const satisfies ServerProvider;
        const firstSkills = [{ name: "first", path: "/workspace/first/SKILL.md", enabled: true }];
        const laterSkills = [{ name: "later", path: "/workspace/later/SKILL.md", enabled: true }];
        const scanResult = yield* Ref.make<ProviderWorkspaceSnapshot>({
          ...healthyProvider,
          skills: firstSkills,
        });
        const instance: ProviderInstance = makeProviderInstance(
          instanceId,
          driver,
          "codex:instance:codex",
          Effect.succeed(unhealthyProvider),
          { snapshotForCwd: () => Ref.get(scanResult) },
        );
        const layerInstanceRegistry = layerStaticInstanceRegistry([instance]);
        const scope = yield* Scope.make();
        yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
        const runtimeServices = yield* Layer.build(
          ProviderRegistry.layer.pipe(
            Layer.provide(layerUnusedMutator),
            Layer.provideMerge(layerInstanceRegistry),
            Layer.provideMerge(
              ServerConfig.layerTest(process.cwd(), {
                prefix: "t3-provider-registry-unhealthy-workspace-",
              }),
            ),
            Layer.provideMerge(layerNodePlatform),
          ),
        ).pipe(Scope.provide(scope));

        yield* Effect.gen(function* () {
          const registry = yield* ProviderRegistry.ProviderRegistry;
          const workspaceOf = Effect.map(
            registry.getProviders,
            (providers) => providers[0]?.workspaceSnapshots?.[0],
          );
          yield* registry.refreshWorkspaceSnapshot({ instanceId, cwd: "/workspace" });
          assert.deepStrictEqual((yield* workspaceOf)?.slashCommands, [COMPACT_SLASH_COMMAND]);

          yield* TestClock.adjust(PROVIDER_WORKSPACE_SNAPSHOT_TTL_MS);
          yield* Ref.set(scanResult, { ...unhealthyProvider, skills: laterSkills });
          yield* registry.refreshWorkspaceSnapshot({ instanceId, cwd: "/workspace" });
          const unhealthy = yield* workspaceOf;
          assert.deepStrictEqual(unhealthy?.skills, laterSkills);
          assert.deepStrictEqual(unhealthy?.slashCommands, [COMPACT_SLASH_COMMAND]);
          assert.strictEqual(unhealthy?.slashCommandsPending, true);
          const provider = (yield* registry.getProviders)[0];
          assert.strictEqual(provider?.status, "error");
          assert.strictEqual(provider?.message, unhealthyProvider.message);

          yield* Ref.set(scanResult, { ...unhealthyProvider, skills: [] });
          yield* registry.refreshWorkspaceSnapshot({ instanceId, cwd: "/workspace" });
          assert.deepStrictEqual((yield* workspaceOf)?.skills, []);

          const discoveredCommand = { name: "review", description: "Review changes" };
          yield* Ref.set(scanResult, {
            ...unhealthyProvider,
            slashCommands: [discoveredCommand],
            slashCommandsPending: false,
          });
          yield* registry.refreshWorkspaceSnapshot({ instanceId, cwd: "/workspace" });
          const discovered = yield* workspaceOf;
          assert.deepStrictEqual(discovered?.slashCommands, [discoveredCommand]);
          assert.strictEqual(discovered?.slashCommandsPending, undefined);

          yield* TestClock.adjust(PROVIDER_WORKSPACE_SNAPSHOT_TTL_MS);
          yield* Ref.set(scanResult, { ...healthyProvider, skills: laterSkills });
          yield* registry.refreshWorkspaceSnapshot({ instanceId, cwd: "/workspace" });
          const recovered = yield* workspaceOf;
          assert.deepStrictEqual(recovered?.skills, laterSkills);
          assert.deepStrictEqual(recovered?.slashCommands, [COMPACT_SLASH_COMMAND]);
          assert.strictEqual(recovered?.slashCommandsPending, undefined);
        }).pipe(Effect.provide(runtimeServices));
      }),
    );

    it.effect("rescans a folder whose model catalog could not be read before its TTL", () =>
      Effect.gen(function* () {
        const driver = ProviderDriverKind.make("opencode");
        const instanceId = ProviderInstanceId.make("opencode");
        const machineModel = {
          slug: "opencode/big-pickle",
          name: "Big Pickle",
          isCustom: false,
          capabilities: null,
        } satisfies ServerProvider["models"][number];
        const projectModel = { ...machineModel, slug: "uni/medium-gpt", name: "Medium GPT" };
        const provider = {
          instanceId,
          driver,
          status: "ready",
          enabled: true,
          installed: true,
          auth: { status: "authenticated" },
          checkedAt: "2026-06-10T00:00:00.000Z",
          version: "2.0.0",
          models: [machineModel],
          slashCommands: [],
          skills: [],
        } as const satisfies ServerProvider;
        const machineProvider = yield* Ref.make<ServerProvider>(provider);
        const scanResult = yield* Ref.make<ProviderWorkspaceSnapshot>({
          ...provider,
          slashCommandsPending: false,
          workspaceModelsPending: true,
        });
        const scannedDirectories: Array<string> = [];
        const instance: ProviderInstance = makeProviderInstance(
          instanceId,
          driver,
          "opencode:instance:opencode",
          Ref.get(machineProvider),
          {
            listsWorkspaceModels: true,
            snapshotForCwd: (cwd) => {
              scannedDirectories.push(cwd);
              return Ref.get(scanResult);
            },
          },
        );
        const layerInstanceRegistry = layerStaticInstanceRegistry([instance]);
        const scope = yield* Scope.make();
        yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
        const runtimeServices = yield* Layer.build(
          ProviderRegistry.layer.pipe(
            Layer.provide(layerUnusedMutator),
            Layer.provideMerge(layerInstanceRegistry),
            Layer.provideMerge(
              ServerConfig.layerTest(process.cwd(), {
                prefix: "t3-provider-registry-pending-workspace-models-",
              }),
            ),
            Layer.provideMerge(NodeServices.layer),
          ),
        ).pipe(Scope.provide(scope));

        yield* Effect.gen(function* () {
          const registry = yield* ProviderRegistry.ProviderRegistry;
          const workspaceOf = Effect.map(
            registry.getProviders,
            (providers) => providers[0]?.workspaceSnapshots?.[0],
          );
          yield* registry.refreshWorkspaceSnapshot({ instanceId, cwd: "/project" });
          const unread = yield* workspaceOf;
          assert.strictEqual(unread?.models, undefined);
          assert.strictEqual(unread?.modelsPending, true);

          const workspaceModels = [machineModel, projectModel];
          yield* Ref.set(scanResult, { ...provider, slashCommandsPending: false, workspaceModels });
          yield* registry.refreshWorkspaceSnapshot({
            instanceId,
            cwd: "/project",
            modelsOnly: true,
            resolveScanCwd: () => Effect.succeed("/fallback"),
          });
          assert.deepEqual(scannedDirectories, ["/project", "/fallback"]);
          const recovered = yield* workspaceOf;
          assert.deepStrictEqual(recovered?.models, workspaceModels);
          assert.strictEqual(recovered?.modelsPending, undefined);

          // A fresh refresh whose machine models change still publishes the folder read it ran.
          const addedModel = { ...machineModel, slug: "opencode/new", name: "New" };
          const nextWorkspaceModels = [machineModel, addedModel, projectModel];
          yield* Ref.set(machineProvider, { ...provider, models: [machineModel, addedModel] });
          yield* Ref.set(scanResult, {
            ...provider,
            slashCommandsPending: false,
            workspaceModels: nextWorkspaceModels,
          });
          yield* registry.refreshWorkspaceSnapshot({ instanceId, cwd: "/project", fresh: true });
          const rescanned = yield* workspaceOf;
          assert.deepStrictEqual(rescanned?.models, nextWorkspaceModels);
          assert.strictEqual(rescanned?.modelsPending, undefined);
        }).pipe(Effect.provide(runtimeServices));
      }),
    );

    it.effect("shares one in-flight pass between concurrent untargeted refreshes", () =>
      Effect.gen(function* () {
        const driver = ProviderDriverKind.make("codex");
        const instanceId = ProviderInstanceId.make("codex");
        const provider = {
          instanceId,
          driver,
          status: "ready",
          enabled: true,
          installed: true,
          auth: { status: "authenticated" },
          checkedAt: "2026-06-10T00:00:00.000Z",
          version: "1.0.0",
          models: [],
          slashCommands: [],
          skills: [],
        } as const satisfies ServerProvider;
        const refreshCalls = yield* Ref.make(0);
        const probeStarted = yield* Deferred.make<void>();
        const releaseProbe = yield* Deferred.make<void>();
        const instances = [
          makeProviderInstance(
            instanceId,
            driver,
            "codex:instance:codex",
            Effect.succeed(provider),
            {
              snapshot: {
                refresh: Effect.gen(function* () {
                  yield* Ref.update(refreshCalls, (count) => count + 1);
                  yield* Deferred.succeed(probeStarted, undefined);
                  yield* Deferred.await(releaseProbe);
                  return provider;
                }),
              },
            },
          ),
        ] satisfies ReadonlyArray<ProviderInstance>;
        const instanceRegistryLayer = layerStaticInstanceRegistry(instances);
        const scope = yield* Scope.make();
        yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
        const runtimeServices = yield* Layer.build(
          ProviderRegistry.layer.pipe(
            Layer.provide(layerUnusedMutator),
            Layer.provideMerge(instanceRegistryLayer),
            Layer.provideMerge(
              ServerConfig.layerTest(process.cwd(), {
                prefix: "t3-provider-registry-shared-refresh-",
              }),
            ),
            Layer.provideMerge(layerNodePlatform),
          ),
        ).pipe(Scope.provide(scope));

        yield* Effect.gen(function* () {
          const registry = yield* ProviderRegistry.ProviderRegistry;
          const first = yield* registry.refresh().pipe(Effect.forkChild);
          yield* Deferred.await(probeStarted);
          const second = yield* registry.refresh().pipe(Effect.forkChild);
          yield* Effect.yieldNow;
          assert.strictEqual(yield* Ref.get(refreshCalls), 1);
          yield* Deferred.succeed(releaseProbe, undefined);
          expect(yield* Fiber.join(first)).toEqual([expect.objectContaining(provider)]);
          expect(yield* Fiber.join(second)).toEqual([expect.objectContaining(provider)]);
          assert.strictEqual(yield* Ref.get(refreshCalls), 1);

          yield* registry.refresh();
          assert.strictEqual(yield* Ref.get(refreshCalls), 2);
        }).pipe(Effect.provide(runtimeServices));
      }),
    );

    it.effect(
      "an interruption at any point before the probe starts never strands later refreshes",
      () =>
        Effect.gen(function* () {
          const driver = ProviderDriverKind.make("codex");
          const instanceId = ProviderInstanceId.make("codex");
          const provider = {
            instanceId,
            driver,
            status: "ready",
            enabled: true,
            installed: true,
            auth: { status: "authenticated" },
            checkedAt: "2026-06-10T00:00:00.000Z",
            version: "1.0.0",
            models: [],
            slashCommands: [],
            skills: [],
          } as const satisfies ServerProvider;
          const instances = [
            makeProviderInstance(
              instanceId,
              driver,
              "codex:instance:codex",
              Effect.succeed(provider),
              { snapshot: { refresh: Effect.succeed(provider) } },
            ),
          ] satisfies ReadonlyArray<ProviderInstance>;
          const scope = yield* Scope.make();
          yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
          const runtimeServices = yield* Layer.build(
            ProviderRegistry.layer.pipe(
              Layer.provide(layerUnusedMutator),
              Layer.provideMerge(layerStaticInstanceRegistry(instances)),
              Layer.provideMerge(
                ServerConfig.layerTest(process.cwd(), {
                  prefix: "t3-provider-registry-interrupted-claim-",
                }),
              ),
              Layer.provideMerge(layerNodePlatform),
            ),
          ).pipe(Scope.provide(scope));

          yield* Effect.gen(function* () {
            const registry = yield* ProviderRegistry.ProviderRegistry;
            // Warm the cached PATH refresh so every later step runs synchronously.
            yield* registry.refreshInstance(instanceId);
            // One op per slice makes each parent yield advance the refresh by one instruction,
            // so the sweep interrupts it at every boundary, including between claim and fork.
            for (const refresh of [registry.refreshInstance(instanceId), registry.refresh()]) {
              for (let steps = 0; steps < 120; steps++) {
                const victim = yield* refresh.pipe(
                  Effect.provideService(Scheduler.MaxOpsBeforeYield, 1),
                  Effect.forkChild,
                );
                for (let step = 0; step < steps; step++) yield* Effect.yieldNow;
                yield* Fiber.interrupt(victim);
                // A stranded claim would leave these joining a completion nothing settles.
                expect(yield* registry.refreshInstance(instanceId)).toEqual([
                  expect.objectContaining(provider),
                ]);
                expect(yield* registry.refresh()).toEqual([expect.objectContaining(provider)]);
              }
            }
          }).pipe(Effect.provide(runtimeServices));
        }),
    );

    it.effect(
      "coalesces overlapping targeted refreshes, survives first-caller interruption, and shares probes with full refreshes",
      () =>
        Effect.gen(function* () {
          const driver = ProviderDriverKind.make("codex");
          const instanceId = ProviderInstanceId.make("codex");
          const otherDriver = ProviderDriverKind.make("claudeAgent");
          const otherInstanceId = ProviderInstanceId.make("claudeAgent");
          const codexProvider = {
            instanceId,
            driver,
            status: "ready",
            enabled: true,
            installed: true,
            auth: { status: "authenticated" },
            checkedAt: "2026-06-10T00:00:00.000Z",
            version: "1.0.0",
            models: [],
            slashCommands: [],
            skills: [],
          } as const satisfies ServerProvider;
          const claudeProvider = {
            ...codexProvider,
            instanceId: otherInstanceId,
            driver: otherDriver,
          } as const satisfies ServerProvider;
          const codexRefreshCalls = yield* Ref.make(0);
          const claudeRefreshCalls = yield* Ref.make(0);
          const claudeProbed = yield* Deferred.make<void>();
          const probeStarted = yield* Ref.make(yield* Deferred.make<void>());
          const releaseProbe = yield* Ref.make(yield* Deferred.make<void>());
          const instances = [
            makeProviderInstance(
              instanceId,
              driver,
              "codex:instance:codex",
              Effect.succeed(codexProvider),
              {
                snapshot: {
                  refresh: Effect.gen(function* () {
                    yield* Ref.update(codexRefreshCalls, (count) => count + 1);
                    yield* Deferred.succeed(yield* Ref.get(probeStarted), undefined);
                    yield* Deferred.await(yield* Ref.get(releaseProbe));
                    return codexProvider;
                  }),
                },
              },
            ),
            makeProviderInstance(
              otherInstanceId,
              otherDriver,
              "claudeAgent:instance:claudeAgent",
              Effect.succeed(claudeProvider),
              {
                snapshot: {
                  refresh: Ref.update(claudeRefreshCalls, (count) => count + 1).pipe(
                    Effect.andThen(Deferred.succeed(claudeProbed, undefined)),
                    Effect.as(claudeProvider),
                  ),
                },
              },
            ),
          ] satisfies ReadonlyArray<ProviderInstance>;
          const scope = yield* Scope.make();
          yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
          const runtimeServices = yield* Layer.build(
            ProviderRegistry.layer.pipe(
              Layer.provide(layerUnusedMutator),
              Layer.provideMerge(layerStaticInstanceRegistry(instances)),
              Layer.provideMerge(
                ServerConfig.layerTest(process.cwd(), {
                  prefix: "t3-provider-registry-shared-targeted-",
                }),
              ),
              Layer.provideMerge(layerNodePlatform),
            ),
          ).pipe(Scope.provide(scope));

          yield* Effect.gen(function* () {
            const registry = yield* ProviderRegistry.ProviderRegistry;

            // Overlapping targeted refreshes + full refresh share one probe, and interrupting
            // the first caller does not cancel remaining waiters.
            const first = yield* registry.refreshInstance(instanceId).pipe(Effect.forkChild);
            yield* Deferred.await(yield* Ref.get(probeStarted));
            const second = yield* registry.refreshInstance(instanceId).pipe(Effect.forkChild);
            const full = yield* registry.refresh().pipe(Effect.forkChild);
            // Waiting for claudeProbed proves full (and second ahead of it on syncSemaphore)
            // have completed syncLiveSourcesAndContinue and entered refreshOneSourceShared.
            yield* Deferred.await(claudeProbed);
            yield* Effect.yieldNow;
            assert.strictEqual(yield* Ref.get(codexRefreshCalls), 1);
            yield* Fiber.interrupt(first);
            yield* Deferred.succeed(yield* Ref.get(releaseProbe), undefined);
            expect(yield* Fiber.join(second)).toEqual(
              expect.arrayContaining([expect.objectContaining(codexProvider)]),
            );
            expect(yield* Fiber.join(full)).toEqual(
              expect.arrayContaining([
                expect.objectContaining(codexProvider),
                expect.objectContaining(claudeProvider),
              ]),
            );
            assert.strictEqual(yield* Ref.get(codexRefreshCalls), 1);
            assert.strictEqual(yield* Ref.get(claudeRefreshCalls), 1);

            // Explicit invalidation and refreshAfterUpdate never join a pre-invalidation probe.
            const staleStarted = yield* Deferred.make<void>();
            const releaseStale = yield* Deferred.make<void>();
            yield* Ref.set(probeStarted, staleStarted);
            yield* Ref.set(releaseProbe, releaseStale);
            const preInvalidation = yield* registry
              .refreshInstance(instanceId)
              .pipe(Effect.forkChild);
            yield* Deferred.await(staleStarted);
            assert.strictEqual(yield* Ref.get(codexRefreshCalls), 2);

            const postUpdateStarted = yield* Deferred.make<void>();
            const releasePostUpdate = yield* Deferred.make<void>();
            yield* Ref.set(probeStarted, postUpdateStarted);
            yield* Ref.set(releaseProbe, releasePostUpdate);
            const postUpdate = yield* registry
              .refreshAfterUpdate(driver, instanceId)
              .pipe(Effect.forkChild);
            yield* Deferred.await(postUpdateStarted);
            assert.strictEqual(yield* Ref.get(codexRefreshCalls), 3);

            // After invalidation cleared the stale in-flight slot, a new targeted refresh starts
            // its own probe instead of joining the pre-invalidation one.
            const freshStarted = yield* Deferred.make<void>();
            const releaseFresh = yield* Deferred.make<void>();
            yield* Ref.set(probeStarted, freshStarted);
            yield* Ref.set(releaseProbe, releaseFresh);
            const afterInvalidation = yield* registry
              .refreshInstance(instanceId)
              .pipe(Effect.forkChild);
            yield* Deferred.await(freshStarted);
            assert.strictEqual(yield* Ref.get(codexRefreshCalls), 4);

            yield* Deferred.succeed(releaseStale, undefined);
            yield* Deferred.succeed(releasePostUpdate, undefined);
            yield* Deferred.succeed(releaseFresh, undefined);
            yield* Fiber.join(preInvalidation);
            yield* Fiber.join(postUpdate);
            yield* Fiber.join(afterInvalidation);
          }).pipe(Effect.provide(runtimeServices));
        }),
    );

    it.effect(
      "probes a replacement instance immediately instead of joining a retired instance's in-flight refresh",
      () =>
        Effect.gen(function* () {
          const driver = ProviderDriverKind.make("codex");
          const instanceId = ProviderInstanceId.make("codex");
          const oldProvider = {
            instanceId,
            driver,
            status: "ready",
            enabled: true,
            installed: true,
            auth: { status: "authenticated" },
            checkedAt: "2026-06-10T00:00:00.000Z",
            version: "1.0.0",
            models: [],
            slashCommands: [],
            skills: [],
          } as const satisfies ServerProvider;
          const newProvider = {
            ...oldProvider,
            version: "2.0.0",
          } as const satisfies ServerProvider;
          const oldProbeStarted = yield* Deferred.make<void>();
          const releaseOldProbe = yield* Deferred.make<void>();
          const newRefreshCalls = yield* Ref.make(0);
          const oldInstance = makeProviderInstance(
            instanceId,
            driver,
            "codex:instance:old",
            Effect.succeed(oldProvider),
            {
              snapshot: {
                refresh: Deferred.succeed(oldProbeStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(releaseOldProbe)),
                  Effect.as(oldProvider),
                ),
              },
            },
          );
          const newInstance = makeProviderInstance(
            instanceId,
            driver,
            "codex:instance:new",
            Effect.succeed(newProvider),
            {
              snapshot: {
                refresh: Ref.update(newRefreshCalls, (count) => count + 1).pipe(
                  Effect.as(newProvider),
                ),
              },
            },
          );
          const currentInstanceRef = yield* Ref.make<ProviderInstance>(oldInstance);
          const changesPubSub = yield* PubSub.unbounded<void>();
          const dynamicRegistryLayer = Layer.succeed(
            ProviderInstanceRegistry.ProviderInstanceRegistry,
            {
              listInstances: Ref.get(currentInstanceRef).pipe(Effect.map((inst) => [inst])),
              listUnavailable: Effect.succeed([]),
              getInstance: (id) =>
                Ref.get(currentInstanceRef).pipe(
                  Effect.map((inst) => (inst.instanceId === id ? inst : undefined)),
                ),
              subscribeChanges: PubSub.subscribe(changesPubSub),
              streamChanges: Stream.fromPubSub(changesPubSub),
            } satisfies ProviderInstanceRegistry.ProviderInstanceRegistry["Service"],
          );
          const scope = yield* Scope.make();
          yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
          const runtimeServices = yield* Layer.build(
            ProviderRegistry.layer.pipe(
              Layer.provide(layerUnusedMutator),
              Layer.provideMerge(dynamicRegistryLayer),
              Layer.provideMerge(
                ServerConfig.layerTest(process.cwd(), {
                  prefix: "t3-provider-registry-replace-targeted-",
                }),
              ),
              Layer.provideMerge(layerNodePlatform),
            ),
          ).pipe(Scope.provide(scope));

          yield* Effect.gen(function* () {
            const registry = yield* ProviderRegistry.ProviderRegistry;
            const oldRefresh = yield* registry.refreshInstance(instanceId).pipe(Effect.forkChild);
            yield* Deferred.await(oldProbeStarted);

            // Replace the instance while the old probe is still running.
            yield* Ref.set(currentInstanceRef, newInstance);
            yield* PubSub.publish(changesPubSub, undefined);

            const refreshed = yield* registry.refreshInstance(instanceId);
            assert.strictEqual(yield* Ref.get(newRefreshCalls), 1);
            expect(refreshed).toEqual([expect.objectContaining(newProvider)]);

            yield* Deferred.succeed(releaseOldProbe, undefined);
            yield* Fiber.join(oldRefresh);
            expect(yield* registry.getProviders).toEqual([expect.objectContaining(newProvider)]);
          }).pipe(Effect.provide(runtimeServices));
        }),
    );

    it.effect("ignores a probe from an instance that settings replaced mid-refresh", () =>
      Effect.gen(function* () {
        const scenario = Effect.fn(function* (
          probeFails: boolean,
          run: (
            registry: ProviderRegistry.ProviderRegistry["Service"],
          ) => Effect.Effect<ReadonlyArray<ServerProvider>>,
        ) {
          const driver = ProviderDriverKind.make("codex");
          const instanceId = ProviderInstanceId.make("codex");
          const provider = {
            instanceId,
            driver,
            status: "ready",
            enabled: true,
            installed: true,
            auth: { status: "authenticated" },
            checkedAt: "2026-06-10T00:00:00.000Z",
            version: "2.0.0",
            models: [],
            slashCommands: [],
            skills: [],
          } as const satisfies ServerProvider;
          const retiredProbe = {
            ...provider,
            status: "error",
            installed: false,
            version: "1.0.0",
            message: "Codex CLI is not installed.",
          } as const satisfies ServerProvider;
          const probeStarted = yield* Deferred.make<void>();
          const releaseProbe = yield* Deferred.make<void>();
          const makeInstance = (snapshot: ServerProvider, refresh: Effect.Effect<void>) =>
            makeProviderInstance(
              instanceId,
              driver,
              "codex:instance:codex",
              Effect.succeed(snapshot),
              { snapshot: { refresh: Effect.as(refresh, snapshot) } },
            );
          const retiredInstance = makeInstance(
            retiredProbe,
            Deferred.succeed(probeStarted, undefined).pipe(
              Effect.andThen(Deferred.await(releaseProbe)),
              Effect.andThen(probeFails ? Effect.die(new Error("probe failed")) : Effect.void),
            ),
          );
          const rebuiltInstance = makeInstance(provider, Effect.void);
          const instances = yield* Ref.make<ReadonlyArray<ProviderInstance>>([retiredInstance]);
          const changes = yield* PubSub.unbounded<void>();
          const instanceRegistryLayer = Layer.succeed(
            ProviderInstanceRegistry.ProviderInstanceRegistry,
            {
              getInstance: (requestedId) =>
                Ref.get(instances).pipe(
                  Effect.map((current) =>
                    current.find((instance) => instance.instanceId === requestedId),
                  ),
                ),
              listInstances: Ref.get(instances),
              listUnavailable: Effect.succeed([]),
              streamChanges: Stream.empty,
              subscribeChanges: PubSub.subscribe(changes),
            },
          );
          const scope = yield* Scope.make();
          yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
          const runtimeServices = yield* Layer.build(
            ProviderRegistry.layer.pipe(
              Layer.provide(layerUnusedMutator),
              Layer.provideMerge(instanceRegistryLayer),
              Layer.provideMerge(
                ServerConfig.layerTest(process.cwd(), {
                  prefix: "t3-provider-registry-retired-refresh-",
                }),
              ),
              Layer.provideMerge(layerNodePlatform),
            ),
          ).pipe(Scope.provide(scope));

          return yield* Effect.gen(function* () {
            const registry = yield* ProviderRegistry.ProviderRegistry;
            const rebuiltPublished = yield* Stream.toPull(
              registry.streamChanges.pipe(
                Stream.filter((providers) => providers[0]?.version === provider.version),
              ),
            );
            const refresh = yield* run(registry).pipe(Effect.forkChild);
            yield* Deferred.await(probeStarted);
            yield* Ref.set(instances, [rebuiltInstance]);
            yield* PubSub.publish(changes, undefined);
            yield* rebuiltPublished;
            yield* Deferred.succeed(releaseProbe, undefined);
            return {
              provider,
              result: yield* Fiber.join(refresh),
              providers: yield* registry.getProviders,
            };
          }).pipe(Effect.provide(runtimeServices));
        });
        const driver = ProviderDriverKind.make("codex");
        const instanceId = ProviderInstanceId.make("codex");

        const manual = yield* scenario(false, (registry) => registry.refresh());
        expect(manual.result).toEqual([expect.objectContaining(manual.provider)]);
        expect(manual.providers).toEqual([expect.objectContaining(manual.provider)]);

        // Neither the retired probe's failure nor its cached row can stand in for the replacement.
        for (const probeFails of [true, false]) {
          const afterUpdate = yield* scenario(probeFails, (registry) =>
            registry.refreshAfterUpdate(driver, instanceId),
          );
          expect(afterUpdate.result).toEqual([]);
          expect(afterUpdate.providers).toEqual([expect.objectContaining(afterUpdate.provider)]);
        }
      }),
    );

    it.effect("keeps an enriched snapshot that streams in before a manual refresh returns", () =>
      Effect.gen(function* () {
        const driver = ProviderDriverKind.make("acpRegistry");
        const instanceId = ProviderInstanceId.make("gemini");
        const initialProvider = {
          instanceId,
          driver,
          status: "ready",
          enabled: true,
          installed: true,
          auth: { status: "authenticated" },
          checkedAt: "2026-06-10T00:00:00.000Z",
          version: "1.0.0",
          models: [],
          slashCommands: [],
          skills: [],
        } as const satisfies ServerProvider;
        const pendingProvider = {
          ...initialProvider,
          status: "warning",
          auth: { status: "unknown" },
          checkedAt: "2026-06-10T00:01:00.000Z",
          message: "Checking ACP authentication, models, and commands in the background...",
        } as const satisfies ServerProvider;
        const enrichedProvider = {
          ...initialProvider,
          status: "error",
          auth: { status: "unauthenticated" },
          checkedAt: "2026-06-10T00:01:01.000Z",
          message: "Sign in to Gemini to use this agent.",
        } as const satisfies ServerProvider;
        const snapshotRef = yield* Ref.make<ServerProvider>(initialProvider);
        const changes = yield* PubSub.unbounded<ServerProvider>();
        const publishSnapshot = (provider: ServerProvider) =>
          Ref.set(snapshotRef, provider).pipe(Effect.andThen(PubSub.publish(changes, provider)));
        const releaseRefresh = yield* Deferred.make<void>();
        const instance = makeProviderInstance(
          instanceId,
          driver,
          "acpRegistry:gemini",
          Ref.get(snapshotRef),
          {
            snapshot: {
              // Like a managed provider: publish the probe, let enrichment publish its result,
              // then return the probe after a slow tail such as ACP's refreshMethods.
              refresh: Effect.gen(function* () {
                yield* publishSnapshot(pendingProvider);
                yield* publishSnapshot(enrichedProvider);
                yield* Deferred.await(releaseRefresh);
                return pendingProvider;
              }),
              streamChanges: Stream.fromPubSub(changes),
            },
          },
        );
        const instanceRegistryLayer = layerStaticInstanceRegistry([instance]);
        const scope = yield* Scope.make();
        yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
        const runtimeServices = yield* Layer.build(
          ProviderRegistry.layer.pipe(
            Layer.provide(layerUnusedMutator),
            Layer.provideMerge(instanceRegistryLayer),
            Layer.provideMerge(
              ServerConfig.layerTest(process.cwd(), {
                prefix: "t3-provider-registry-enriched-refresh-",
              }),
            ),
            Layer.provideMerge(NodeServices.layer),
          ),
        ).pipe(Scope.provide(scope));

        yield* Effect.gen(function* () {
          const registry = yield* ProviderRegistry.ProviderRegistry;
          const config = yield* ServerConfig.ServerConfig;
          const filePath = yield* resolveProviderStatusCachePath({
            cacheDir: config.providerStatusCacheDir,
            instanceId,
          });
          expect(yield* registry.getProviders).toEqual([expect.objectContaining(initialProvider)]);

          const enrichedObserved = yield* awaitPersistedProvider(
            registry,
            enrichedProvider.checkedAt,
          );
          const refreshed = yield* registry.refreshInstance(instanceId).pipe(Effect.forkChild);
          yield* Fiber.join(enrichedObserved);
          yield* Deferred.succeed(releaseRefresh, undefined);
          const returned = yield* Fiber.join(refreshed);

          const enriched = {
            status: enrichedProvider.status,
            auth: enrichedProvider.auth,
            message: enrichedProvider.message,
            checkedAt: enrichedProvider.checkedAt,
          };
          expect(
            yield* registry.getProviders,
            "getProviders should hold the enriched snapshot, not the stale pending one refresh returned",
          ).toEqual([expect.objectContaining(enriched)]);
          expect(returned).toEqual([expect.objectContaining(enriched)]);
          expect(yield* readProviderStatusCache(filePath)).toEqual(
            expect.objectContaining(enriched),
          );
        }).pipe(Effect.provide(runtimeServices));
      }),
    );

    it.effect("persists the merged snapshot when a live update has empty models", () =>
      Effect.gen(function* () {
        const cursorDriver = ProviderDriverKind.make("cursor");
        const cursorInstanceId = ProviderInstanceId.make("cursor");
        const initialProvider = {
          instanceId: cursorInstanceId,
          driver: cursorDriver,
          status: "ready",
          enabled: true,
          installed: true,
          auth: { status: "authenticated" },
          checkedAt: "2026-04-14T00:00:00.000Z",
          version: "2026.04.09-f2b0fcd",
          models: [
            {
              slug: "claude-opus-4-6",
              name: "Opus 4.6",
              isCustom: false,
              capabilities: createModelCapabilities({
                optionDescriptors: [
                  selectDescriptor("reasoning", "Reasoning", [
                    { id: "high", label: "High", isDefault: true },
                  ]),
                ],
              }),
            },
          ],
          slashCommands: [],
          skills: [],
        } as const satisfies ServerProvider;
        const refreshedProvider = {
          ...initialProvider,
          status: "warning",
          checkedAt: "2026-04-14T00:01:00.000Z",
          models: [],
        } satisfies ServerProvider;
        const changes = yield* PubSub.unbounded<ServerProvider>();
        const instance = makeProviderInstance(
          cursorInstanceId,
          cursorDriver,
          "cursor:instance:cursor",
          Effect.succeed(initialProvider),
          {
            snapshot: {
              refresh: Effect.succeed(refreshedProvider),
              streamChanges: Stream.fromPubSub(changes),
            },
          },
        );
        const layerInstanceRegistry = layerStaticInstanceRegistry([instance]);
        const scope = yield* Scope.make();
        yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
        const runtimeServices = yield* Layer.build(
          ProviderRegistry.layer.pipe(
            Layer.provide(layerUnusedMutator),
            Layer.provideMerge(layerInstanceRegistry),
            Layer.provideMerge(
              ServerConfig.layerTest(process.cwd(), {
                prefix: "t3-provider-registry-merged-persist-",
              }),
            ),
            Layer.provideMerge(layerBackgroundPolicyAlwaysRun),
            Layer.provideMerge(layerNodePlatform),
          ),
        ).pipe(Scope.provide(scope));

        yield* Effect.gen(function* () {
          const registry = yield* ProviderRegistry.ProviderRegistry;
          const config = yield* ServerConfig.ServerConfig;
          const filePath = yield* resolveProviderStatusCachePath({
            cacheDir: config.providerStatusCacheDir,
            instanceId: cursorInstanceId,
          });

          assert.deepStrictEqual((yield* registry.getProviders)[0]?.models, [
            ...initialProvider.models,
          ]);
          const persisted = yield* awaitPersistedProvider(registry, refreshedProvider.checkedAt);
          yield* PubSub.publish(changes, refreshedProvider);
          yield* Fiber.join(persisted);
          const cachedProvider = yield* readProviderStatusCache(filePath);

          assert.deepStrictEqual(
            cachedProvider,
            withBundledCompatibility({
              ...refreshedProvider,
              models: [...initialProvider.models],
              modelsRetained: true,
            }),
          );
        }).pipe(Effect.provide(runtimeServices));
      }),
    );

    it.effect("streams the terminal update state when it lands during a slow cache write", () =>
      Effect.gen(function* () {
        const claudeDriver = ProviderDriverKind.make("claude");
        const claudeInstanceId = ProviderInstanceId.make("claude");
        const initialProvider = {
          instanceId: claudeInstanceId,
          driver: claudeDriver,
          status: "ready",
          enabled: true,
          installed: true,
          auth: { status: "authenticated" },
          checkedAt: "2026-04-14T00:00:00.000Z",
          version: "2.1.300",
          models: [],
          slashCommands: [],
          skills: [],
        } as const satisfies ServerProvider;
        const verifyingProvider = { ...initialProvider, checkedAt: "2026-04-14T00:01:00.000Z" };
        const laterProvider = { ...initialProvider, checkedAt: "2026-04-14T00:02:00.000Z" };
        const changes = yield* PubSub.unbounded<ServerProvider>();
        const instance = makeProviderInstance(
          claudeInstanceId,
          claudeDriver,
          "claude:instance:claude",
          Effect.succeed(initialProvider),
          { snapshot: { streamChanges: Stream.fromPubSub(changes) } },
        );
        const layerInstanceRegistry = layerStaticInstanceRegistry([instance]);
        const writeStarted = yield* Deferred.make<void>();
        const releaseWrite = yield* Deferred.make<void>();
        const gatedCachePath = yield* Ref.make<string | undefined>(undefined);
        const layerGatedFileSystem = Layer.effect(
          FileSystem.FileSystem,
          Effect.gen(function* () {
            const fileSystem = yield* FileSystem.FileSystem;
            return {
              ...fileSystem,
              rename: (from, to) =>
                Ref.modify(gatedCachePath, (path) =>
                  path === to ? [true, undefined] : [false, path],
                ).pipe(
                  Effect.flatMap((gated) =>
                    gated
                      ? Deferred.succeed(writeStarted, undefined).pipe(
                          Effect.andThen(Deferred.await(releaseWrite)),
                        )
                      : Effect.void,
                  ),
                  Effect.andThen(fileSystem.rename(from, to)),
                ),
            } satisfies FileSystem.FileSystem;
          }),
        ).pipe(Layer.provide(NodeServices.layer));
        const scope = yield* Scope.make();
        yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
        const runtimeServices = yield* Layer.build(
          ProviderRegistry.layer.pipe(
            Layer.provide(layerUnusedMutator),
            Layer.provideMerge(layerInstanceRegistry),
            Layer.provideMerge(
              ServerConfig.layerTest(process.cwd(), {
                prefix: "t3-provider-registry-update-state-race-",
              }),
            ),
            Layer.provideMerge(layerBackgroundPolicyAlwaysRun),
            Layer.provideMerge(layerGatedFileSystem),
            Layer.provideMerge(NodeServices.layer),
          ),
        ).pipe(Scope.provide(scope));

        yield* Effect.gen(function* () {
          const registry = yield* ProviderRegistry.ProviderRegistry;
          const config = yield* ServerConfig.ServerConfig;
          const running = {
            status: "running",
            startedAt: "2026-04-14T00:00:30.000Z",
            finishedAt: null,
            message: "Verifying the installed version",
            output: null,
          } as const;
          const unchanged = {
            ...running,
            status: "unchanged",
            finishedAt: "2026-04-14T00:01:30.000Z",
            message:
              "Update command completed, but T3 Code still detects an outdated provider version.",
          } as const;
          yield* registry.setProviderMaintenanceActionState({
            instanceId: claudeInstanceId,
            action: "update",
            state: running,
          });
          const streamed = yield* registry.streamChanges.pipe(
            Stream.takeUntil((providers) =>
              providers.some((provider) => provider.checkedAt === laterProvider.checkedAt),
            ),
            Stream.runCollect,
            Effect.forkScoped({ startImmediately: true }),
          );

          yield* Ref.set(
            gatedCachePath,
            yield* resolveProviderStatusCachePath({
              cacheDir: config.providerStatusCacheDir,
              instanceId: claudeInstanceId,
            }),
          );
          yield* PubSub.publish(changes, verifyingProvider);
          yield* Deferred.await(writeStarted);
          yield* registry.setProviderMaintenanceActionState({
            instanceId: claudeInstanceId,
            action: "update",
            state: unchanged,
          });
          yield* Deferred.succeed(releaseWrite, undefined);
          // The snapshot stream is consumed in order, so this lands after the slow write publishes.
          yield* PubSub.publish(changes, laterProvider);

          const updateStateOf = (providers: ReadonlyArray<ServerProvider> | undefined) =>
            providers?.find((provider) => provider.instanceId === claudeInstanceId)?.updateState;
          const beforeLater = (yield* Fiber.join(streamed)).slice(0, -1);
          assert.deepStrictEqual(updateStateOf(yield* registry.getProviders), unchanged);
          assert.deepStrictEqual(
            updateStateOf(beforeLater.at(-1)),
            unchanged,
            "the last streamed providers before the next snapshot should carry the terminal update state",
          );
        }).pipe(Effect.provide(runtimeServices));
      }),
    );

    it.effect(
      "persists authoritative OpenCode removals without resurrecting them on a failed live refresh",
      () =>
        Effect.gen(function* () {
          const openCodeDriver = ProviderDriverKind.make("opencode");
          const openCodeInstanceId = ProviderInstanceId.make("opencode");
          const initialProvider = {
            instanceId: openCodeInstanceId,
            driver: openCodeDriver,
            status: "ready",
            enabled: true,
            installed: true,
            auth: { status: "authenticated" },
            checkedAt: "2026-07-17T00:00:00.000Z",
            version: "1.0.0",
            models: [
              {
                slug: "github/gpt-5",
                name: "GPT-5",
                subProvider: "GitHub",
                isCustom: false,
                capabilities: null,
              },
              {
                slug: "removed-plugin/model",
                name: "Removed Plugin Model",
                subProvider: "Removed Plugin",
                isCustom: false,
                capabilities: null,
              },
            ],
            slashCommands: [],
            skills: [],
          } as const satisfies ServerProvider;
          const authoritativeProvider = {
            ...initialProvider,
            checkedAt: "2026-07-17T00:01:00.000Z",
            models: [initialProvider.models[0]!],
          } satisfies ServerProvider;
          const failedProvider = {
            ...authoritativeProvider,
            status: "error",
            auth: { status: "unknown" },
            checkedAt: "2026-07-17T00:02:00.000Z",
            models: [],
            message: "Failed to refresh OpenCode models.",
          } satisfies ServerProvider;
          const changes = yield* PubSub.unbounded<ServerProvider>();
          const instance = makeProviderInstance(
            openCodeInstanceId,
            openCodeDriver,
            "opencode:instance:opencode",
            Effect.succeed(initialProvider),
            {
              snapshot: {
                refresh: Effect.succeed(authoritativeProvider),
                streamChanges: Stream.fromPubSub(changes),
              },
            },
          );
          const layerInstanceRegistry = layerStaticInstanceRegistry([instance]);
          const scope = yield* Scope.make();
          yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
          const runtimeServices = yield* Layer.build(
            ProviderRegistry.layer.pipe(
              Layer.provide(layerUnusedMutator),
              Layer.provideMerge(layerInstanceRegistry),
              Layer.provideMerge(
                ServerConfig.layerTest(process.cwd(), {
                  prefix: "t3-provider-registry-opencode-authoritative-persist-",
                }),
              ),
              Layer.provideMerge(layerNodePlatform),
            ),
          ).pipe(Scope.provide(scope));

          yield* Effect.gen(function* () {
            const registry = yield* ProviderRegistry.ProviderRegistry;
            const config = yield* ServerConfig.ServerConfig;
            const filePath = yield* resolveProviderStatusCachePath({
              cacheDir: config.providerStatusCacheDir,
              instanceId: openCodeInstanceId,
            });

            const authoritativePersisted = yield* awaitPersistedProvider(
              registry,
              authoritativeProvider.checkedAt,
            );
            yield* PubSub.publish(changes, authoritativeProvider);
            yield* Fiber.join(authoritativePersisted);
            let cachedProvider = yield* readProviderStatusCache(filePath);

            assert.deepStrictEqual(cachedProvider?.models, [authoritativeProvider.models[0]!]);

            const failedPersisted = yield* awaitPersistedProvider(
              registry,
              failedProvider.checkedAt,
            );
            yield* PubSub.publish(changes, failedProvider);
            yield* Fiber.join(failedPersisted);
            cachedProvider = yield* readProviderStatusCache(filePath);

            assert.deepStrictEqual(cachedProvider?.models, [authoritativeProvider.models[0]!]);
            assert.deepStrictEqual((yield* registry.getProviders)[0]?.models, [
              authoritativeProvider.models[0]!,
            ]);
          }).pipe(Effect.provide(runtimeServices));
        }),
    );

    it.effect("returns the cached provider list when a manual refresh fails", () =>
      Effect.gen(function* () {
        const codexDriver = ProviderDriverKind.make("codex");
        const codexInstanceId = ProviderInstanceId.make("codex");
        const cachedProvider = {
          instanceId: codexInstanceId,
          driver: codexDriver,
          status: "ready",
          enabled: true,
          installed: true,
          auth: { status: "authenticated" },
          checkedAt: "2026-04-29T10:00:00.000Z",
          version: "1.0.0",
          models: [],
          slashCommands: [],
          skills: [],
        } as const satisfies ServerProvider;
        const instance = makeProviderInstance(
          codexInstanceId,
          codexDriver,
          "codex:instance:codex",
          Effect.succeed(cachedProvider),
          { snapshot: { refresh: Effect.die(new Error("simulated refresh failure")) } },
        );
        const layerInstanceRegistry = layerStaticInstanceRegistry([instance]);
        const scope = yield* Scope.make();
        yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
        const runtimeServices = yield* Layer.build(
          ProviderRegistry.layer.pipe(
            Layer.provide(layerUnusedMutator),
            Layer.provideMerge(layerInstanceRegistry),
            Layer.provideMerge(
              ServerConfig.layerTest(process.cwd(), {
                prefix: "t3-provider-registry-refresh-failure-",
              }),
            ),
            Layer.provideMerge(layerBackgroundPolicyAlwaysRun),
            Layer.provideMerge(layerNodePlatform),
          ),
        ).pipe(Scope.provide(scope));

        yield* Effect.gen(function* () {
          const registry = yield* ProviderRegistry.ProviderRegistry;

          assert.deepStrictEqual(yield* registry.getProviders, [
            withBundledCompatibility(cachedProvider),
          ]);
          assert.deepStrictEqual(yield* registry.refresh(codexDriver), [
            withBundledCompatibility(cachedProvider),
          ]);
          assert.deepStrictEqual(yield* registry.refreshInstance(codexInstanceId), [
            withBundledCompatibility(cachedProvider),
          ]);
        }).pipe(Effect.provide(runtimeServices));
      }),
    );

    describe("update results across refreshes", () => {
      const instanceId = ProviderInstanceId.make("codex");

      it.effect.each([
        { status: "unchanged", advisory: "current", retired: true },
        { status: "failed", advisory: "current", retired: true },
        { status: "unchanged", advisory: "behind_latest", retired: false },
        { status: "failed", advisory: "behind_latest", retired: false },
        // The probe publishes `unknown` until the latest-version check lands.
        { status: "unchanged", advisory: "unknown", retired: false },
        { status: "queued", advisory: "current", retired: false },
        { status: "running", advisory: "current", retired: false },
        { status: "succeeded", advisory: "current", retired: false },
        { status: "failed", advisory: "unknown", retired: false },
      ] as const)(
        "a $status update result is retired: $retired when a refresh reports the provider $advisory",
        ({ status, advisory, retired }) =>
          Effect.gen(function* () {
            const snapshot = yield* Ref.make<ServerProvider>(codexUpdateSnapshot("behind_latest"));
            const runtimeServices = yield* buildRegistryOverSnapshot(snapshot);

            yield* Effect.gen(function* () {
              const registry = yield* ProviderRegistry.ProviderRegistry;
              const state = makeUpdateState(status);
              yield* registry.setProviderMaintenanceActionState({
                instanceId,
                action: "update",
                state,
              });
              yield* Ref.set(snapshot, codexUpdateSnapshot(advisory));

              const [refreshed] = yield* registry.refresh(ProviderDriverKind.make("codex"));

              expect(refreshed?.updateState).toEqual(retired ? undefined : state);
            }).pipe(Effect.provide(runtimeServices));
          }),
      );

      it.effect.each(["failed", "unchanged"] as const)(
        "keeps a %s recommended-version install after a current refresh",
        (status) =>
          Effect.gen(function* () {
            const snapshot = yield* Ref.make<ServerProvider>(codexUpdateSnapshot("current"));
            const runtimeServices = yield* buildRegistryOverSnapshot(snapshot);
            yield* Effect.gen(function* () {
              const registry = yield* ProviderRegistry.ProviderRegistry;
              const state = makeUpdateState(status);
              const input = {
                instanceId,
                action: "update" as const,
                state,
                targetVersion: "0.9.0",
              };
              yield* registry.setProviderMaintenanceActionState(input);
              const [refreshed] = yield* registry.refresh(ProviderDriverKind.make("codex"));
              expect(refreshed?.updateState).toEqual(state);
            }).pipe(Effect.provide(runtimeServices));
          }),
      );
    });

    it.effect("re-probes when settings change the codex binaryPath", () =>
      Effect.gen(function* () {
        const firstMissing = `t3code_codex_first_`;
        const secondMissing = `t3code_codex_second_`;
        const spawnedCommands: Array<string> = [];
        const secondProbeStarted = yield* Deferred.make<void>();
        const releaseSecondProbe = yield* Deferred.make<void>();
        const allowLazySettingsStream = yield* Deferred.make<void>();
        const mutableServerSettings = yield* makeMutableServerSettingsService(
          decodeServerSettings(
            deepMerge(encodedDefaultServerSettings, {
              providerInstances: {
                ...disabledDefaultSlots,
                [ProviderInstanceId.make("codex")]: {
                  driver: ProviderDriverKind.make("codex"),
                  enabled: true,
                  config: { binaryPath: firstMissing },
                },
              },
            }),
          ),
        );
        const serverSettings = {
          ...mutableServerSettings,
          streamChanges: Stream.unwrap(
            Deferred.await(allowLazySettingsStream).pipe(
              Effect.as(mutableServerSettings.streamChanges),
            ),
          ),
        } satisfies ServerSettingsModule.ServerSettingsService["Service"];
        const scope = yield* Scope.make();
        yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
        const isolatedHome = yield* FileSystem.FileSystem.pipe(
          Effect.flatMap((fs) => fs.makeTempDirectoryScoped({ prefix: "t3-codex-reprobe-home-" })),
          Effect.provide(NodeServices.layer),
          Scope.provide(scope),
        );
        const layerProviderRegistry = ProviderRegistry.layer.pipe(
          Layer.provideMerge(
            ProviderInstanceRegistryHydration.layer.pipe(
              Layer.provide(
                Layer.mergeAll(ProviderInstallationGate.layer, SqliteTestkit.layerMemory),
              ),
            ),
          ),
          Layer.provideMerge(AntigravityInstallation.AntigravityInstallation.layer),
          Layer.provideMerge(
            Layer.succeed(ServerSettingsModule.ServerSettingsService, serverSettings),
          ),
          Layer.provideMerge(ServerSecretStore.layer),
          Layer.provideMerge(
            ServerConfig.layerTest(process.cwd(), {
              prefix: "t3-provider-registry-",
            }),
          ),
          Layer.provideMerge(layerTestHttpClient),
          Layer.provideMerge(
            Layer.succeed(
              ProviderEventLoggers.ProviderEventLoggers,
              ProviderEventLoggers.NoOpProviderEventLoggers,
            ),
          ),
          Layer.provideMerge(ProviderLatestVersions.layer),
          Layer.provideMerge(McpProviderSessions.layer),
          Layer.provideMerge(ModelManifestTestkit.layerTest),
          Layer.updateService(ChildProcessSpawner.ChildProcessSpawner, (spawner) =>
            ChildProcessSpawner.make((command) => {
              if (command._tag !== "StandardCommand") return spawner.spawn(command);
              spawnedCommands.push(command.command);
              const beforeSpawn =
                command.command === secondMissing
                  ? Deferred.succeed(secondProbeStarted, undefined).pipe(
                      Effect.andThen(Deferred.await(releaseSecondProbe)),
                    )
                  : Effect.void;
              return beforeSpawn.pipe(Effect.andThen(spawner.spawn(command)));
            }),
          ),
          Layer.provideMerge(layerNodePlatform),
          Layer.provideMerge(layerBackgroundPolicyAlwaysRun),
          Layer.provideMerge(Layer.succeed(HostProcess.HomeDirectory, isolatedHome)),
          Layer.provideMerge(
            Layer.succeed(HostProcess.Environment, {
              ...process.env,
              HOME: isolatedHome,
              XDG_DATA_HOME: isolatedHome,
              HOBOTNICA_GLM_ACP_AGENT: "",
              PATH: "",
              SHELL: "/usr/bin/true",
            }),
          ),
        );
        const runtimeServices = yield* Layer.build(layerProviderRegistry).pipe(
          Scope.provide(scope),
        );

        yield* Effect.gen(function* () {
          const registry = yield* ProviderRegistry.ProviderRegistry;
          const codexSnapshots = registry.streamChanges.pipe(
            Stream.map((providers) =>
              providers.find((provider) => provider.instanceId === "codex"),
            ),
            Stream.filter((provider): provider is ServerProvider => provider !== undefined),
          );
          const firstError = yield* Stream.toPull(
            codexSnapshots.pipe(Stream.filter((provider) => provider.status === "error")),
          );
          const currentCodex = (yield* registry.getProviders).find(
            (provider) => provider.instanceId === "codex",
          );
          const initialCodex =
            currentCodex?.status === "error" ? currentCodex : (yield* firstError)[0];
          assert.strictEqual(initialCodex?.status, "error");
          assert.strictEqual(initialCodex?.installed, false);
          assert.deepStrictEqual(spawnedCommands, [firstMissing]);

          const pendingRebuild = yield* Stream.toPull(
            codexSnapshots.pipe(
              Stream.filter((provider) => provider.status === "warning" && !provider.installed),
            ),
          );
          yield* serverSettings.updateSettings({
            providerInstances: {
              ...disabledDefaultSlots,
              [ProviderInstanceId.make("codex")]: {
                driver: ProviderDriverKind.make("codex"),
                enabled: true,
                config: { binaryPath: secondMissing },
              },
            },
          });
          yield* Deferred.succeed(allowLazySettingsStream, undefined);

          yield* Deferred.await(secondProbeStarted);
          yield* pendingRebuild;
          const rebuiltError = yield* Stream.toPull(
            codexSnapshots.pipe(Stream.filter((provider) => provider.status === "error")),
          );
          yield* Deferred.succeed(releaseSecondProbe, undefined);
          const [reprobedCodex] = yield* rebuiltError;
          assert.deepStrictEqual(spawnedCommands, [firstMissing, secondMissing]);
          assert.strictEqual(reprobedCodex?.status, "error");
          assert.strictEqual(reprobedCodex?.installed, false);
        }).pipe(Effect.provide(runtimeServices));
      }),
    );

    it.effect("includes unavailable instance snapshots in getProviders", () =>
      Effect.gen(function* () {
        const serverSettings = yield* makeMutableServerSettingsService(
          decodeServerSettings(
            deepMerge(encodedDefaultServerSettings, {
              providerInstances: {
                ...disabledDefaultSlots,
                ghost_main: {
                  driver: "ghostDriver",
                  displayName: "A fork-only driver we don't ship",
                  enabled: false,
                  config: { arbitrary: "payload" },
                },
              } as unknown as (typeof ServerSettings.Encoded)["providerInstances"],
            }),
          ),
        );
        const scope = yield* Scope.make();
        yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
        const layerProviderRegistry = ProviderRegistry.layer.pipe(
          Layer.provideMerge(
            ProviderInstanceRegistryHydration.layer.pipe(
              Layer.provide(
                Layer.mergeAll(ProviderInstallationGate.layer, SqliteTestkit.layerMemory),
              ),
            ),
          ),
          Layer.provideMerge(AntigravityInstallation.AntigravityInstallation.layer),
          Layer.provideMerge(
            Layer.succeed(ServerSettingsModule.ServerSettingsService, serverSettings),
          ),
          Layer.provideMerge(ServerSecretStore.layer),
          Layer.provideMerge(
            ServerConfig.layerTest(process.cwd(), {
              prefix: "t3-provider-registry-",
            }),
          ),
          Layer.provideMerge(layerTestHttpClient),
          Layer.provideMerge(
            Layer.succeed(
              ProviderEventLoggers.ProviderEventLoggers,
              ProviderEventLoggers.NoOpProviderEventLoggers,
            ),
          ),
          Layer.provideMerge(ProviderLatestVersions.layer),
          Layer.provideMerge(McpProviderSessions.layer),
          Layer.provideMerge(ModelManifestTestkit.layerTest),
          Layer.provideMerge(layerNodePlatform),
          Layer.provideMerge(layerBackgroundPolicyAlwaysRun),
        );
        const runtimeServices = yield* Layer.build(layerProviderRegistry).pipe(
          Scope.provide(scope),
        );

        yield* Effect.gen(function* () {
          const registry = yield* ProviderRegistry.ProviderRegistry;
          const providers = yield* registry.getProviders;
          const ghost = providers.find((provider) => provider.instanceId === "ghost_main");

          assert.notStrictEqual(ghost, undefined);
          assert.strictEqual(ghost?.driver, "ghostDriver");
          assert.strictEqual(ghost?.availability, "unavailable");
          assert.strictEqual(Object.hasOwn(ghost ?? {}, "setup"), false);
          assert.match(ghost?.unavailableReason ?? "", /ghostDriver/);
        }).pipe(Effect.provide(runtimeServices));
      }),
    );

    const startupSettings = (instanceId?: string) =>
      decodeServerSettings({
        ...encodedDefaultServerSettings,
        providerInstances: {
          ...disabledDefaultSlots,
          ...(instanceId ? { [instanceId]: { driver: "ghostDriver" } } : {}),
        },
      });

    const hydrateDuringSettingsChange = Effect.fnUntraced(function* (input: {
      seed: ContractServerSettings;
      saved: ContractServerSettings;
      current: ContractServerSettings;
      failCurrentRead?: boolean;
    }) {
      const changes = yield* PubSub.unbounded<ContractServerSettings | undefined>();
      const consume = yield* Deferred.make<void>();
      const drained: Array<Deferred.Deferred<void>> = [];
      let readSeed = true;
      let failCurrentRead = false;
      const settings = yield* makeMutableServerSettingsService(input.current);
      const serverSettings = {
        ...settings,
        getSettings: Effect.suspend(() => {
          if (!readSeed) {
            readSeed = true;
            return PubSub.publish(changes, input.saved).pipe(Effect.as(input.seed));
          }
          return failCurrentRead
            ? Effect.fail(
                new ServerSettingsError({
                  settingsPath: "<memory>",
                  operation: "read-secret",
                  cause: new Error("secret materialization failed"),
                }),
              )
            : settings.getSettings;
        }),
        streamChanges: Stream.empty,
        subscribeChanges: Effect.gen(function* () {
          const subscription = yield* PubSub.subscribe(changes);
          const done = yield* Deferred.make<void>();
          drained.push(done);
          // The terminal marker acknowledges preceding reconciles, including no-op/failed reads.
          return Stream.fromEffectRepeat(
            Deferred.await(consume).pipe(Effect.andThen(PubSub.take(subscription))),
          ).pipe(
            Stream.takeWhile((next): next is ContractServerSettings => next !== undefined),
            Stream.ensuring(Deferred.succeed(done, undefined)),
          );
        }),
      } satisfies ServerSettingsModule.ServerSettingsService["Service"];
      const dependencies = yield* Layer.build(
        Layer.mergeAll(
          AntigravityInstallation.AntigravityInstallation.layer,
          ServerSecretStore.layer,
        ).pipe(
          Layer.provideMerge(
            Layer.succeed(ServerSettingsModule.ServerSettingsService, serverSettings),
          ),
          Layer.provideMerge(configTest("t3-provider-registry-")),
          Layer.provideMerge(layerTestHttpClient),
          Layer.provideMerge(
            Layer.succeed(
              ProviderEventLoggers.ProviderEventLoggers,
              ProviderEventLoggers.NoOpProviderEventLoggers,
            ),
          ),
          Layer.provideMerge(ProviderLatestVersions.layer),
          Layer.provideMerge(McpProviderSessions.layer),
          Layer.provideMerge(layerBackgroundPolicyAlwaysRun),
        ),
      );
      readSeed = false;
      const services = yield* Layer.build(
        ProviderInstanceRegistryHydration.layer.pipe(
          Layer.provide(Layer.mergeAll(ProviderInstallationGate.layer, SqliteTestkit.layerMemory)),
        ),
      ).pipe(Effect.provide(dependencies));
      failCurrentRead = input.failCurrentRead ?? false;
      yield* PubSub.publish(changes, undefined);
      yield* Deferred.succeed(consume, undefined);
      yield* Effect.forEach(drained, Deferred.await);
      const registry = yield* ProviderInstanceRegistry.ProviderInstanceRegistry.pipe(
        Effect.provide(services),
      );
      return (yield* registry.listUnavailable).map(
        (provider): string | undefined => provider.instanceId,
      );
    });

    it.effect("applies a settings change saved while the provider registry starts", () =>
      Effect.gen(function* () {
        const saved = startupSettings("ghost_late");
        const unavailable = yield* hydrateDuringSettingsChange({
          seed: startupSettings(),
          saved,
          current: saved,
        });
        assert.include(unavailable, "ghost_late");
      }),
    );

    it.effect("does not apply a queued settings change older than the registry seed", () =>
      Effect.gen(function* () {
        const seed = startupSettings("ghost_current");
        const unavailable = yield* hydrateDuringSettingsChange({
          seed,
          saved: startupSettings("ghost_stale"),
          current: seed,
        });
        assert.include(unavailable, "ghost_current");
        assert.notInclude(unavailable, "ghost_stale");
      }),
    );

    it.effect(
      "retains the newer registry seed when a queued stale change cannot read current settings",
      () =>
        Effect.gen(function* () {
          const seed = startupSettings("ghost_current");
          const unavailable = yield* hydrateDuringSettingsChange({
            seed,
            saved: startupSettings("ghost_stale"),
            current: seed,
            failCurrentRead: true,
          });
          assert.include(unavailable, "ghost_current");
          assert.notInclude(unavailable, "ghost_stale");
        }),
    );
  });
});
