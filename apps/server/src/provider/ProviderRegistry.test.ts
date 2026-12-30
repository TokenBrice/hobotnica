import * as CodexErrors from "effect-codex-app-server/errors";
import { vi } from "vite-plus/test";
import * as ServerSecretStore from "../security/ServerSecretStore.ts";
import * as CodexInstallation from "./CodexInstallation.ts";
import * as CodexManagedTokenBroker from "./CodexManagedTokenBroker.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type { ModelInfo } from "@anthropic-ai/claude-agent-sdk";
import { describe, it, assert, expect } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Scheduler from "effect/Scheduler";
import * as Schema from "effect/Schema";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import {
  EnvironmentId,
  ClaudeSettings,
  CodexSettings,
  DEFAULT_SERVER_SETTINGS,
  PROVIDER_WORKSPACE_SNAPSHOT_TTL_MS,
  ProviderDriverKind,
  ProviderInstanceId,
  ServerSettings,
  ServerSettingsError,
  ServerProvider,
  type ServerProviderSlashCommand,
  type ServerProviderUpdateState,
  type ServerProviderVersionAdvisoryStatus,
  type ServerSettings as ContractServerSettings,
} from "@hobotnica/contracts";
import { HttpClient, HttpClientResponse } from "effect/http";
import { ChildProcessSpawner } from "effect/process";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import { WindowsShellEnvironment } from "@hobotnica/shared/shell";
import { deepMerge } from "@hobotnica/shared/Struct";
import { createModelCapabilities } from "@hobotnica/shared/model";
import { applyServerSettingsPatch } from "@hobotnica/shared/serverSettings";

import {
  checkCodexProviderStatus,
  mapCodexModelCapabilities,
  type CodexAppServerProviderSnapshot,
} from "./CodexProvider.ts";
import { BUNDLED_CLAUDE_MODEL_CATALOG } from "./ClaudeModelCatalog.ts";
import { checkClaudeProviderStatus } from "./ClaudeProvider.ts";
import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as AntigravityInstallation from "./AntigravityInstallation.ts";
import * as ModelManifest from "./ModelManifest.ts";
import * as ModelManifestTestkit from "./ModelManifest.testkit.ts";
import { applyProviderCompatibility } from "./providerCompatibility.ts";
import * as ProviderLatestVersions from "@hobotnica/provider-core/server/ProviderLatestVersions";
import * as McpProviderSessions from "@hobotnica/provider-core/server/McpProviderSessions";
import * as ProviderEventLoggers from "@hobotnica/provider-core/server/ProviderEventLoggers";
import * as ProviderInstallationGate from "./ProviderInstallationGate.ts";
import * as ProviderInstanceRegistryHydration from "./ProviderInstanceRegistryHydration.ts";
import * as ServerConfig from "../config.ts";
import * as ServerSettingsModule from "../serverSettings.ts";
import * as SqliteTestkit from "../persistence/Sqlite.testkit.ts";
import {
  readProviderStatusCache,
  resolveProviderStatusCachePath,
  writeProviderStatusCache,
} from "./providerStatusCache.ts";
import { COMPACT_SLASH_COMMAND } from "@hobotnica/provider-core/server/snapshotProbe";
import type {
  ProviderInstance,
  ProviderWorkspaceSnapshot,
} from "@hobotnica/provider-core/server/driver";
import * as ProviderInstanceRegistry from "./ProviderInstanceRegistry.ts";
import * as ProviderInstanceRegistryMutator from "./ProviderInstanceRegistryMutator.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";
import { ProviderDriverError } from "@hobotnica/provider-core/server/errors";
import { mergeProviderInstanceEnvironment } from "@hobotnica/provider-core/server/instanceEnvironment";
import { makeManualOnlyProviderMaintenanceCapabilities } from "@hobotnica/provider-core/server/maintenanceResolver";
import { configTest, layerNodePlatform } from "../testUtils/layers.ts";
vi.mock("@anthropic-ai/claude-agent-sdk", { spy: true });

const decodeServerProvider = Schema.decodeSync(ServerProvider);
const encodeServerProvider = Schema.encodeSync(ServerProvider);
const decodeServerSettings = Schema.decodeSync(ServerSettings);
const encodeServerSettings = Schema.encodeSync(ServerSettings);
const encodedDefaultServerSettings = encodeServerSettings(DEFAULT_SERVER_SETTINGS);

const disabledDefaultSlots: ContractServerSettings["providerInstances"] = Object.fromEntries(
  Object.entries(
    ProviderInstanceRegistryHydration.deriveProviderInstanceConfigMap(DEFAULT_SERVER_SETTINGS),
  ).map(([instanceId, { driver }]) => [instanceId, { driver, enabled: false }]),
);

const defaultClaudeSettings: ClaudeSettings = Schema.decodeSync(ClaudeSettings)({});
const decodeCodexSettings = Schema.decodeSync(CodexSettings);
const defaultCodexSettings: CodexSettings = Schema.decodeSync(CodexSettings)({});

const encoder = new TextEncoder();
const withBundledCompatibility = (snapshot: ServerProvider) =>
  applyProviderCompatibility(
    snapshot,
    undefined,
    ModelManifest.BUNDLED_MODEL_MANIFEST.compatibility,
  );

const layerUnusedMutator = Layer.mock(
  ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutator,
)({});

const layerTestHttpClient = Layer.succeed(
  HttpClient.HttpClient,
  HttpClient.make((request) =>
    Effect.succeed(HttpClientResponse.fromWeb(request, Response.json({ version: "0.0.0" }))),
  ),
).pipe(Layer.provideMerge(ModelManifestTestkit.layerTest));

const layerBackgroundPolicyAlwaysRun = Layer.mock(BackgroundPolicy.BackgroundPolicy)({
  shouldRunScopeWork: () => Effect.succeed(true),
});

type Snapshot = ProviderInstance["snapshot"];

function makeProviderInstance(
  instanceId: ProviderInstanceId,
  driverKind: ProviderDriverKind,
  continuationKey: string,
  getSnapshot: Snapshot["getSnapshot"],
  {
    snapshot,
    ...overrides
  }: Partial<
    Pick<
      ProviderInstance,
      | "afterUpdate"
      | "enabled"
      | "invalidateCaches"
      | "listsWorkspaceModels"
      | "snapshotForCwd"
      | "workspaceRescans"
      | "displayName"
    >
  > & { readonly snapshot?: Partial<Snapshot> } = {},
): ProviderInstance {
  return {
    instanceId,
    driverKind,
    continuationIdentity: { driverKind, continuationKey },
    displayName: undefined,
    enabled: true,
    snapshot: {
      resolveMaintenance: () =>
        Effect.succeed(
          makeManualOnlyProviderMaintenanceCapabilities({
            provider: driverKind,
            packageName: null,
          }),
        ),
      getSnapshot,
      refresh: getSnapshot,
      streamChanges: Stream.empty,
      applyUsageLimits: () => Effect.void,
      ...snapshot,
    },
    orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
    textGeneration: {} as ProviderInstance["textGeneration"],
    ...overrides,
  };
}

it.effect("limits-only refresh selects enabled instances with a dedicated probe", () =>
  Effect.gen(function* () {
    const calls: string[] = [];
    const instance = (id: string, enabled = true, probe = true) =>
      makeProviderInstance(
        ProviderInstanceId.make(id),
        ProviderDriverKind.make("codex"),
        id,
        Effect.die("health probe"),
        {
          enabled,
          snapshot: {
            refreshUsage: Effect.sync(() => calls.push("legacy")).pipe(Effect.asVoid),
            ...(probe
              ? { refreshLimitsOnly: Effect.sync(() => calls.push(id)).pipe(Effect.asVoid) }
              : {}),
          },
        },
      );
    const instances = [
      instance("a"),
      instance("b"),
      instance("disabled", false),
      instance("unsupported", true, false),
    ];
    yield* ProviderRegistry.refreshUsageLimits(instances, ProviderInstanceId.make("b"));
    assert.deepStrictEqual(calls, ["b"]);
    yield* ProviderRegistry.refreshUsageLimits(instances);
    assert.deepStrictEqual(calls.toSorted(), ["a", "b", "b"]);
  }),
);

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

function selectDescriptor(
  id: string,
  label: string,
  options: ReadonlyArray<{ id: string; label: string; isDefault?: boolean }>,
) {
  return {
    id,
    label,
    type: "select" as const,
    options: [...options],
    ...(options.find((option) => option.isDefault)?.id
      ? { currentValue: options.find((option) => option.isDefault)?.id }
      : {}),
  };
}

function booleanDescriptor(id: string, label: string) {
  return {
    id,
    label,
    type: "boolean" as const,
  };
}

type TestClaudeCapabilities = {
  readonly email: string | undefined;
  readonly subscriptionType: string | undefined;
  readonly tokenSource: string | undefined;
  readonly apiKeySource: string | undefined;
  readonly apiProvider: string | undefined;
  readonly slashCommands: ReadonlyArray<ServerProviderSlashCommand>;
  readonly models?: ReadonlyArray<ModelInfo>;
};

function claudeCapabilities(overrides: Partial<TestClaudeCapabilities> = {}) {
  return () =>
    Effect.succeed({
      email: undefined,
      subscriptionType: undefined,
      tokenSource: undefined,
      apiKeySource: undefined,
      apiProvider: undefined,
      slashCommands: [],
      ...overrides,
    });
}

function mockHandle(result: { stdout: string; stderr: string; code: number }) {
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(1),
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(result.code)),
    exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(result.code) }),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: Stream.make(encoder.encode(result.stdout)),
    stderr: Stream.make(encoder.encode(result.stderr)),
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });
}

function layerMockSpawner(
  handler: (args: ReadonlyArray<string>) => {
    stdout: string;
    stderr: string;
    code: number;
  },
) {
  return Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make((command) => {
      const cmd = command as unknown as { args: ReadonlyArray<string> };
      return Effect.succeed(mockHandle(handler(cmd.args)));
    }),
  );
}

// A Codex CLI on disk whose `app-server` and `--version` behave as `script` says.
const writeFakeCodexCli = Effect.fn("writeFakeCodexCli")(function* (script: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-fake-codex-" });
  const binaryPath = path.join(directory, "codex");
  yield* fs.writeFileString(binaryPath, `#!/bin/sh\n${script}\n`);
  yield* fs.chmod(binaryPath, 0o755);
  return { directory, binaryPath };
});

// The npm `@openai/codex` 0.1 CLI treats `app-server` as a prompt and exits 1.
const OBSOLETE_CODEX_APP_SERVER = `echo "Missing OpenAI API key." >&2; exit 1`;

const codexModelCapabilities = createModelCapabilities({
  optionDescriptors: [
    selectDescriptor("reasoningEffort", "Reasoning", [
      { id: "high", label: "High", isDefault: true },
      { id: "low", label: "Low" },
    ]),
    booleanDescriptor("fastMode", "Fast Mode"),
  ],
}) satisfies NonNullable<ServerProvider["models"][number]["capabilities"]>;

function makeCodexProbeSnapshot(
  input: Partial<CodexAppServerProviderSnapshot> = {},
): CodexAppServerProviderSnapshot {
  return {
    version: "1.0.0",
    account: {
      account: {
        type: "chatgpt",
        email: "test@example.com",
        planType: "pro",
      },
      requiresOpenaiAuth: false,
    },
    models: [
      {
        slug: "gpt-live-codex",
        name: "GPT Live Codex",
        isCustom: false,
        capabilities: codexModelCapabilities,
      },
    ],
    skills: [],
    ...input,
  };
}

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

const lifecycleSnapshot = (version: string, driver = "codex") =>
  ({
    instanceId: ProviderInstanceId.make("work"),
    driver: ProviderDriverKind.make(driver),
    status: "ready",
    enabled: true,
    installed: true,
    auth: { status: "authenticated" },
    checkedAt: "2026-06-10T00:00:00.000Z",
    version,
    models: [],
    slashCommands: [],
    skills: [],
  }) satisfies ServerProvider;

const layerTestNodeServices = Layer.mergeAll(
  ProviderLatestVersions.layer,
  NodeServices.layer,
  NodeCrypto.layer,
  Layer.mock(CodexManagedTokenBroker.CodexManagedTokenBroker)({
    endpoint: Effect.succeed("unused-private-pipe"),
  }),
  Layer.mock(CodexInstallation.CodexInstallation)({
    managedDirectory: "unused-managed-installation",
  }),
  Layer.mock(ServerSecretStore.ServerSecretStore)({}),
  Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
    getEnvironmentId: Effect.succeed(EnvironmentId.make("00000000-0000-4000-8000-000000000001")),
  }),
  // A login shell that prints nothing, so refreshes never take PATH from the developer's profile.
  Layer.effect(
    HostProcess.Environment,
    Effect.sync(() => ({ ...process.env, SHELL: "/usr/bin/true" })),
  ),
  // An empty home, so the developer's own Claude settings never reach provider probes.
  Layer.effect(
    HostProcess.HomeDirectory,
    Effect.gen(function* () {
      return yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
    }),
  ).pipe(Layer.provide(NodeServices.layer)),
);

it.layer(
  Layer.mergeAll(layerTestNodeServices, ServerSettingsModule.layerTest(), layerTestHttpClient),
)("ProviderRegistry", (it) => {
  describe("checkCodexProviderStatus", () => {
    it.effect("uses the app-server account and model list for provider status", () =>
      Effect.gen(function* () {
        const status = yield* checkCodexProviderStatus(defaultCodexSettings, () =>
          Effect.succeed(
            makeCodexProbeSnapshot({
              skills: [
                {
                  name: "github:gh-fix-ci",
                  path: "/Users/test/.codex/skills/gh-fix-ci/SKILL.md",
                  enabled: true,
                  displayName: "CI Debug",
                  shortDescription: "Debug failing GitHub Actions checks",
                },
              ],
            }),
          ),
        );
        assert.strictEqual(status.status, "ready");
        assert.strictEqual(status.installed, true);
        assert.strictEqual(status.version, "1.0.0");
        assert.strictEqual(status.auth.status, "authenticated");
        assert.strictEqual(status.auth.type, "chatgpt");
        assert.strictEqual(status.auth.label, "ChatGPT Pro 200 Subscription");
        assert.strictEqual(status.auth.email, "test@example.com");
        assert.deepStrictEqual(status.setup, { canAuthenticate: false, canInstall: false });
        assert.deepStrictEqual(status.models, [
          {
            slug: "gpt-live-codex",
            name: "GPT Live Codex",
            isCustom: false,
            capabilities: codexModelCapabilities,
          },
        ]);
        assert.deepStrictEqual(status.skills, [
          {
            name: "github:gh-fix-ci",
            path: "/Users/test/.codex/skills/gh-fix-ci/SKILL.md",
            enabled: true,
            displayName: "CI Debug",
            shortDescription: "Debug failing GitHub Actions checks",
          },
        ]);
        assert.deepStrictEqual(status.slashCommands.slice(1), [
          {
            name: "goal",
            description: "Set a goal Codex keeps working toward until it is done",
            input: { hint: "Objective, or pause, resume, clear" },
          },
          {
            name: "feedback",
            description: "Send this thread and Codex logs to OpenAI",
            input: { hint: "Describe the issue (optional)" },
          },
        ]);
      }),
    );

    it.effect("allows a slow successful Codex probe with a configured budget", () =>
      Effect.gen(function* () {
        const fiber = yield* checkCodexProviderStatus(
          defaultCodexSettings,
          () => Effect.sleep("22 seconds").pipe(Effect.as(makeCodexProbeSnapshot())),
          { HOBOTNICA_CODEX_PROBE_TIMEOUT_MS: "60000" },
        ).pipe(Effect.forkChild);
        yield* TestClock.adjust("22 seconds");
        const status = yield* Fiber.join(fiber);
        assert.strictEqual(status.status, "ready");
        assert.strictEqual(status.auth.status, "authenticated");
      }),
    );

    it.effect("labels the plan the usage read reports over the cached login plan", () =>
      Effect.gen(function* () {
        const statusWithUsagePlan = (planType: string | null) =>
          checkCodexProviderStatus(defaultCodexSettings, () =>
            Effect.succeed(
              makeCodexProbeSnapshot({
                rateLimits: { snapshot: { planType }, resetCredits: null },
              }),
            ),
          );

        const downgraded = yield* statusWithUsagePlan("free");
        assert.strictEqual(downgraded.auth.label, "ChatGPT Free Subscription");

        const unreported = yield* statusWithUsagePlan(null);
        assert.strictEqual(unreported.auth.label, "ChatGPT Pro 200 Subscription");

        const unknown = yield* statusWithUsagePlan("unknown");
        assert.strictEqual(unknown.auth.label, "ChatGPT Pro 200 Subscription");
      }),
    );

    it.effect("returns unauthenticated when app-server requires OpenAI auth", () =>
      Effect.gen(function* () {
        const status = yield* checkCodexProviderStatus(defaultCodexSettings, () =>
          Effect.succeed(
            makeCodexProbeSnapshot({
              account: {
                account: null,
                requiresOpenaiAuth: true,
              },
            }),
          ),
        );

        assert.strictEqual(status.status, "error");
        assert.strictEqual(status.auth.status, "unauthenticated");
        assert.strictEqual(
          status.message,
          "Codex CLI is not authenticated. Run `codex login` and try again.",
        );
        assert.deepStrictEqual(status.usageLimits?.unavailable, {
          reason: "probeFailed",
          message: "Codex CLI is not authenticated. Run `codex login` and try again.",
        });
      }),
    );

    it.effect("names the instance's CODEX_HOME in the sign-in hint for a custom home", () =>
      Effect.gen(function* () {
        const homePath = "/srv/codex-work-home";
        const status = yield* checkCodexProviderStatus(
          decodeCodexSettings({ binaryPath: "codex", homePath }),
          () =>
            Effect.succeed(
              makeCodexProbeSnapshot({
                account: { account: null, requiresOpenaiAuth: true },
              }),
            ),
        );

        assert.strictEqual(status.auth.status, "unauthenticated");
        assert.include(status.message ?? "", "CODEX_HOME");
        assert.include(status.message ?? "", homePath);
      }),
    );

    it.effect("returns ready with unknown auth when app-server does not require OpenAI auth", () =>
      Effect.gen(function* () {
        const status = yield* checkCodexProviderStatus(defaultCodexSettings, () =>
          Effect.succeed(
            makeCodexProbeSnapshot({
              account: {
                account: null,
                requiresOpenaiAuth: false,
              },
            }),
          ),
        );

        assert.strictEqual(status.status, "ready");
        assert.strictEqual(status.auth.status, "unknown");
      }),
    );

    it.effect("offers cyber access only on catalog models that advertise it", () =>
      Effect.gen(function* () {
        const catalogModel = (slug: string, cyber?: Array<"standard" | "daybreakBlue">) => ({
          slug,
          name: slug,
          isCustom: false,
          capabilities: mapCodexModelCapabilities({
            additionalSpeedTiers: [],
            ...(cyber ? { availableAccessPrograms: { cyber } } : {}),
            defaultReasoningEffort: "medium",
            description: slug,
            displayName: slug,
            hidden: false,
            id: slug,
            isDefault: false,
            model: slug,
            supportedReasoningEfforts: [],
          }),
        });
        const defaultPrograms = (snapshot: Partial<CodexAppServerProviderSnapshot>) =>
          checkCodexProviderStatus(decodeCodexSettings({ customModels: ["my-model"] }), () =>
            Effect.succeed(
              makeCodexProbeSnapshot({
                models: [
                  catalogModel("both", ["standard", "daybreakBlue"]),
                  catalogModel("daybreak-only", ["daybreakBlue"]),
                  catalogModel("plain"),
                ],
                ...snapshot,
              }),
            ),
          ).pipe(
            Effect.map((status) =>
              Object.fromEntries(
                status.models.map((model) => {
                  const descriptor = model.capabilities?.optionDescriptors?.find(
                    (option) => option.id === "cyberAccessProgram",
                  );
                  return [
                    model.slug,
                    descriptor?.type === "select"
                      ? (descriptor.currentValue ?? "no default")
                      : null,
                  ];
                }),
              ),
            ),
          );

        assert.deepStrictEqual(yield* defaultPrograms({ daybreakEnabled: false }), {
          both: "standard",
          "daybreak-only": "daybreakBlue",
          plain: null,
          "my-model": null,
        });
        assert.deepStrictEqual(yield* defaultPrograms({ daybreakEnabled: true }), {
          both: "daybreakBlue",
          "daybreak-only": "daybreakBlue",
          plain: null,
          "my-model": null,
        });
        // An unread config keeps the choice but cannot know Codex's default.
        assert.deepStrictEqual(yield* defaultPrograms({}), {
          both: "no default",
          "daybreak-only": "no default",
          plain: null,
          "my-model": null,
        });
        assert.deepStrictEqual(
          yield* defaultPrograms({
            account: { account: { type: "apiKey" }, requiresOpenaiAuth: false },
            cyberAccessProgramsUnavailable: true,
          }),
          { both: null, "daybreak-only": null, plain: null, "my-model": null },
        );
      }),
    );

    it.effect("reads the version of a Codex CLI too old to run app-server (#20351)", () =>
      Effect.gen(function* () {
        if ((yield* HostProcess.Platform) === "win32") return;
        const codexHome = yield* FileSystem.FileSystem.pipe(
          Effect.flatMap((fs) => fs.makeTempDirectoryScoped({ prefix: "t3-codex-home-" })),
        );
        const { binaryPath } = yield* writeFakeCodexCli(
          [
            `if [ "$1" = "--version" ]; then`,
            // The fallback runs with the provider's environment and CODEX_HOME.
            `  [ "$CODEX_HOME" = "${codexHome}" ] && [ "$FAKE_CODEX_ENV" = "kept" ] || exit 2`,
            `  echo 0.1.4161006; exit 0`,
            `fi`,
            OBSOLETE_CODEX_APP_SERVER,
          ].join("\n"),
        );
        const settings = decodeCodexSettings({ binaryPath, homePath: codexHome });

        const status = yield* checkCodexProviderStatus(settings, undefined, {
          ...process.env,
          FAKE_CODEX_ENV: "kept",
        });

        assert.strictEqual(status.status, "error");
        assert.strictEqual(status.installed, true);
        assert.strictEqual(status.version, "0.1.4161006");
        assert.match(status.message ?? "", /^Codex app-server provider probe failed: /);
        const classified = withBundledCompatibility({
          ...status,
          instanceId: ProviderInstanceId.make("codex"),
          driver: ProviderDriverKind.make("codex"),
        });
        assert.strictEqual(classified.compatibilityAdvisory?.status, "broken");
      }),
    );

    it.effect("keeps a prerelease --version unclassified instead of reading it as stable", () =>
      Effect.gen(function* () {
        if ((yield* HostProcess.Platform) === "win32") return;
        const { binaryPath } = yield* writeFakeCodexCli(
          [
            `[ "$1" = "--version" ] && { echo "codex-cli 0.159.0-alpha.1"; exit 0; }`,
            OBSOLETE_CODEX_APP_SERVER,
          ].join("\n"),
        );

        const status = yield* checkCodexProviderStatus(decodeCodexSettings({ binaryPath }));

        assert.strictEqual(status.version, "0.159.0-alpha.1");
        const classified = withBundledCompatibility({
          ...status,
          instanceId: ProviderInstanceId.make("codex"),
          driver: ProviderDriverKind.make("codex"),
        });
        assert.strictEqual(classified.compatibilityAdvisory?.status, "unknown");
      }),
    );

    it.effect("keeps the probe failure without a version when --version also fails", () =>
      Effect.gen(function* () {
        if ((yield* HostProcess.Platform) === "win32") return;
        const { binaryPath } = yield* writeFakeCodexCli(
          [
            `[ "$1" = "--version" ] && { echo "codex 0.1.0" >&2; exit 3; }`,
            OBSOLETE_CODEX_APP_SERVER,
          ].join("\n"),
        );

        const status = yield* checkCodexProviderStatus(decodeCodexSettings({ binaryPath }));

        assert.strictEqual(status.status, "error");
        assert.strictEqual(status.installed, true);
        assert.strictEqual(status.version, null);
        assert.match(status.message ?? "", /^Codex app-server provider probe failed: /);
      }),
    );

    it.effect("bounds a hanging Codex --version fallback and releases its process scope", () =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const released = yield* Deferred.make<void>();
        const spawner = ChildProcessSpawner.make(() =>
          Effect.gen(function* () {
            yield* Effect.addFinalizer(() => Deferred.succeed(released, undefined));
            return ChildProcessSpawner.makeHandle({
              ...mockHandle({ stdout: "", stderr: "", code: 0 }),
              exitCode: Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
            });
          }),
        );
        const fiber = yield* checkCodexProviderStatus(defaultCodexSettings, () =>
          Effect.fail(new CodexErrors.CodexAppServerProcessExitedError({ code: 1 })),
        ).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.forkChild,
        );
        yield* Deferred.await(started);
        yield* TestClock.adjust("4 seconds");
        const status = yield* Fiber.join(fiber);
        assert.strictEqual(status.version, null);
        assert.strictEqual(status.status, "error");
        assert.strictEqual(status.installed, true);
        assert.match(status.message ?? "", /^Codex app-server provider probe failed: /);
        assert.isTrue(yield* Deferred.isDone(released));
      }),
    );

    it.effect("shows Codex usage that answers after three seconds inside the probe budget", () =>
      Effect.gen(function* () {
        const usageRequested = yield* Deferred.make<void>();
        const spawner = ChildProcessSpawner.make(() =>
          Effect.gen(function* () {
            const scope = yield* Effect.scope;
            const output = yield* Queue.unbounded<Uint8Array>();
            const send = (message: unknown) =>
              Queue.offer(output, encoder.encode(`${JSON.stringify(message)}\n`));
            const results: Record<string, unknown> = {
              initialize: {
                userAgent: "codex_cli_rs/0.167.0",
                codexHome: "/nonexistent-codex-home",
                platformFamily: "unix",
                platformOs: "linux",
              },
              "account/read": {
                account: { type: "chatgpt", email: "test@example.com", planType: "pro" },
                requiresOpenaiAuth: true,
              },
              "config/read": { config: {}, origins: {} },
              "skills/list": { data: [] },
              "model/list": { data: [] },
            };
            const answer = (line: string) => {
              const { id, method } = JSON.parse(line) as { id?: number; method?: string };
              if (id === undefined || method === undefined) return Effect.void;
              if (method !== "account/rateLimits/read") {
                return send({ id, result: results[method] ?? {} });
              }
              return Deferred.succeed(usageRequested, undefined).pipe(
                Effect.andThen(Effect.sleep("4 seconds")),
                Effect.andThen(
                  send({
                    id,
                    result: {
                      rateLimits: {
                        limitId: "codex",
                        planType: "pro",
                        primary: { usedPercent: 42, windowDurationMins: 300, resetsAt: 2e9 },
                      },
                      rateLimitsByLimitId: null,
                      rateLimitResetCredits: null,
                      accountId: null,
                    },
                  }),
                ),
                Effect.forkIn(scope),
              );
            };
            const decoder = new TextDecoder();
            let buffered = "";
            return ChildProcessSpawner.makeHandle({
              ...mockHandle({ stdout: "", stderr: "", code: 0 }),
              exitCode: Effect.never,
              isRunning: Effect.succeed(true),
              stdin: Sink.forEach((chunk: Uint8Array) => {
                buffered += decoder.decode(chunk, { stream: true });
                const lines = buffered.split("\n");
                buffered = lines.pop() ?? "";
                return Effect.forEach(lines.filter(Boolean), answer, { discard: true });
              }),
              stdout: Stream.fromQueue(output),
            });
          }),
        );
        const fiber = yield* checkCodexProviderStatus(defaultCodexSettings).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.forkChild,
        );
        yield* Deferred.await(usageRequested);
        yield* TestClock.adjust("25 seconds");
        const status = yield* Fiber.join(fiber);

        assert.strictEqual(status.auth.status, "authenticated");
        assert.isUndefined(status.usageLimits?.unavailable);
        assert.strictEqual(status.usageLimits?.windows[0]?.usedPercent, 42);
      }),
    );

    it.effect("does not run --version when the Codex executable cannot start", () =>
      Effect.gen(function* () {
        if ((yield* HostProcess.Platform) === "win32") return;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { directory, binaryPath } = yield* writeFakeCodexCli(
          `touch "$(dirname "$0")/ran"; echo 0.1.4161006`,
        );

        const status = yield* checkCodexProviderStatus(decodeCodexSettings({ binaryPath }), () =>
          Effect.fail(
            new CodexErrors.CodexAppServerSpawnError({
              command: `${binaryPath} app-server`,
              cause: new Error("spawn ENOENT"),
            }),
          ),
        );

        assert.strictEqual(status.installed, false);
        assert.strictEqual(status.version, null);
        assert.isFalse(yield* fs.exists(path.join(directory, "ran")));
      }),
    );
  });

  describe("ProviderRegistry.layer", () => {
    it("marks folder catalogs pending when a machine refresh changes the machine models", () => {
      const machineModel = {
        slug: "opencode/big-pickle",
        name: "Big Pickle",
        isCustom: false,
        capabilities: null,
      } satisfies ServerProvider["models"][number];
      const projectModel = { ...machineModel, slug: "uni/medium-gpt", name: "Medium GPT" };
      const addedModel = { ...machineModel, slug: "opencode/new", name: "New" };
      const provider = {
        instanceId: ProviderInstanceId.make("opencode"),
        driver: ProviderDriverKind.make("opencode"),
        status: "ready",
        enabled: true,
        installed: true,
        auth: { status: "authenticated" },
        checkedAt: "2026-03-25T00:00:00.000Z",
        version: "2.0.0",
        models: [machineModel],
        slashCommands: [],
        skills: [],
      } satisfies ServerProvider;
      const withCatalog = ProviderRegistry.upsertProviderWorkspaceSnapshot(
        ProviderRegistry.upsertProviderWorkspaceSnapshot(provider, "/project", {
          ...provider,
          workspaceModels: [machineModel, projectModel],
        }),
        "/plain",
        provider,
      );

      const unchanged = ProviderRegistry.mergeProviderSnapshot(withCatalog, provider);
      assert.deepStrictEqual(
        unchanged.workspaceSnapshots?.map((snapshot) => snapshot.cwd),
        ["/project", "/plain"],
      );
      // A machine health refresh must not read as a rescan, nor erase the last one.
      const rescanned = { ...withCatalog, workspaceRescannedAt: "2026-03-25T00:01:00.000Z" };
      assert.equal(
        ProviderRegistry.mergeProviderSnapshot(rescanned, provider).workspaceRescannedAt,
        "2026-03-25T00:01:00.000Z",
      );
      assert.equal(
        ProviderRegistry.mergeProviderSnapshot(rescanned, {
          ...provider,
          workspaceRescannedAt: "2026-03-25T00:02:00.000Z",
        }).workspaceRescannedAt,
        "2026-03-25T00:02:00.000Z",
      );
      assert.equal(unchanged.workspaceRescannedAt, undefined);
      const changed = ProviderRegistry.mergeProviderSnapshot(withCatalog, {
        ...provider,
        models: [machineModel, addedModel],
      });
      assert.deepStrictEqual(
        changed.workspaceSnapshots?.map(({ cwd, models, modelsPending }) => ({
          cwd,
          models,
          modelsPending,
        })),
        [
          { cwd: "/project", models: [machineModel, projectModel], modelsPending: true },
          // Its folder may define a model the machine catalog just dropped.
          { cwd: "/plain", models: undefined, modelsPending: true },
        ],
      );
    });

    it("stores workspace skills, commands and options without changing machine metadata", () => {
      const provider = {
        instanceId: ProviderInstanceId.make("codex"),
        driver: ProviderDriverKind.make("codex"),
        status: "ready",
        enabled: true,
        installed: true,
        auth: { status: "authenticated" },
        checkedAt: "2026-03-25T00:00:00.000Z",
        version: "1.0.0",
        models: [],
        slashCommands: [{ name: "global" }],
        skills: [{ name: "global", path: "/global/SKILL.md", enabled: true }],
      } satisfies ServerProvider;
      const projectModels = [
        { slug: "project-model", name: "Project Model", isCustom: false, capabilities: null },
      ] satisfies ServerProvider["models"];
      const scopedSnapshot = {
        ...provider,
        checkedAt: "2026-03-25T00:01:00.000Z",
        slashCommands: [{ name: "project" }],
        skills: [{ name: "project", path: "/project/SKILL.md", enabled: true }],
        workspaceModels: projectModels,
        optionDescriptors: [
          {
            id: "agent",
            label: "Agent",
            type: "select",
            options: [{ id: "readonly", label: "Readonly" }],
          },
        ],
      } satisfies ProviderWorkspaceSnapshot;

      const result = ProviderRegistry.upsertProviderWorkspaceSnapshot(
        provider,
        "/project",
        scopedSnapshot,
      );

      assert.deepStrictEqual(result.slashCommands, provider.slashCommands);
      assert.deepStrictEqual(result.skills, provider.skills);
      assert.strictEqual(result.models, provider.models);
      const decoded = decodeServerProvider(encodeServerProvider(result));
      assert.deepStrictEqual(decoded.workspaceSnapshots, [
        {
          cwd: "/project",
          checkedAt: scopedSnapshot.checkedAt,
          slashCommands: scopedSnapshot.slashCommands,
          skills: scopedSnapshot.skills,
          optionDescriptors: scopedSnapshot.optionDescriptors,
          models: projectModels,
        },
      ]);

      const pendingSnapshot = {
        ...scopedSnapshot,
        slashCommands: [COMPACT_SLASH_COMMAND],
        slashCommandsPending: true,
        workspaceModelsPending: true,
      } satisfies ProviderWorkspaceSnapshot;
      const partial = ProviderRegistry.upsertProviderWorkspaceSnapshot(
        result,
        "/project",
        pendingSnapshot,
      );
      assert.deepStrictEqual(partial.workspaceSnapshots?.[0]?.slashCommands, [{ name: "project" }]);
      assert.strictEqual(partial.workspaceSnapshots?.[0]?.slashCommandsPending, true);
      assert.deepStrictEqual(partial.workspaceSnapshots?.[0]?.models, projectModels);
      assert.strictEqual(partial.workspaceSnapshots?.[0]?.modelsPending, true);
      const otherProject = ProviderRegistry.upsertProviderWorkspaceSnapshot(
        partial,
        "/other-project",
        pendingSnapshot,
      );
      assert.deepStrictEqual(otherProject.workspaceSnapshots?.[1]?.slashCommands, [
        COMPACT_SLASH_COMMAND,
      ]);
      const recovered = ProviderRegistry.upsertProviderWorkspaceSnapshot(partial, "/project", {
        ...scopedSnapshot,
        slashCommands: [COMPACT_SLASH_COMMAND, { name: "replacement" }],
      });
      assert.deepStrictEqual(recovered.workspaceSnapshots?.[0]?.slashCommands, [
        COMPACT_SLASH_COMMAND,
        { name: "replacement" },
      ]);
      assert.strictEqual(recovered.workspaceSnapshots?.[0]?.slashCommandsPending, undefined);
      assert.deepStrictEqual(recovered.workspaceSnapshots?.[0]?.models, projectModels);
      assert.strictEqual(recovered.workspaceSnapshots?.[0]?.modelsPending, undefined);
      const withoutModels = ProviderRegistry.upsertProviderWorkspaceSnapshot(
        recovered,
        "/project",
        { ...scopedSnapshot, workspaceModels: undefined },
      );
      assert.strictEqual(withoutModels.workspaceSnapshots?.[0]?.models, undefined);

      const { optionDescriptors, ...failedSnapshot } = scopedSnapshot;
      const firstFailure = ProviderRegistry.upsertProviderWorkspaceSnapshot(
        provider,
        "/project",
        failedSnapshot,
      );
      assert.strictEqual(
        Object.hasOwn(firstFailure.workspaceSnapshots![0]!, "optionDescriptors"),
        false,
      );
      const failedOtherProject = ProviderRegistry.upsertProviderWorkspaceSnapshot(
        recovered,
        "/other-project",
        failedSnapshot,
      );
      assert.strictEqual(
        Object.hasOwn(failedOtherProject.workspaceSnapshots![1]!, "optionDescriptors"),
        false,
      );

      for (const clearedDescriptors of [[], [{ ...optionDescriptors[0]!, options: [] }]]) {
        const cleared = ProviderRegistry.upsertProviderWorkspaceSnapshot(recovered, "/project", {
          ...scopedSnapshot,
          optionDescriptors: clearedDescriptors,
        });
        assert.deepStrictEqual(
          cleared.workspaceSnapshots?.[0]?.optionDescriptors,
          clearedDescriptors,
        );
      }

      const failedRefresh = ProviderRegistry.upsertProviderWorkspaceSnapshot(
        failedOtherProject,
        "/project",
        failedSnapshot,
      );
      assert.deepStrictEqual(
        failedRefresh.workspaceSnapshots?.[1]?.optionDescriptors,
        optionDescriptors,
      );
    });

    it("preserves previously discovered provider models when a refresh returns none", () => {
      const previousProvider = {
        instanceId: ProviderInstanceId.make("cursor"),
        driver: ProviderDriverKind.make("cursor"),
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
                booleanDescriptor("fastMode", "Fast Mode"),
                booleanDescriptor("thinking", "Thinking"),
              ],
            }),
          },
        ],
        slashCommands: [{ name: "review", description: "Review changes" }],
        skills: [
          {
            name: "typescript",
            description: "TypeScript help",
            path: "/skills/typescript/SKILL.md",
            enabled: true,
          },
        ],
      } as const satisfies ServerProvider;
      const refreshedProvider = {
        ...previousProvider,
        status: "warning",
        checkedAt: "2026-04-14T00:01:00.000Z",
        models: [],
        slashCommands: [],
        skills: [],
      } satisfies ServerProvider;

      assert.deepStrictEqual(
        ProviderRegistry.mergeProviderSnapshot(previousProvider, refreshedProvider).models,
        [...previousProvider.models],
      );
      assert.deepStrictEqual(
        ProviderRegistry.mergeProviderSnapshot(previousProvider, refreshedProvider).slashCommands,
        [],
      );
      assert.deepStrictEqual(
        ProviderRegistry.mergeProviderSnapshot(previousProvider, refreshedProvider).skills,
        [],
      );
    });

    it("does not bring back models the installed CLI is too old to run", () => {
      const pendingProvider = {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        driver: ProviderDriverKind.make("claudeAgent"),
        status: "warning",
        enabled: true,
        installed: false,
        auth: { status: "unknown" },
        checkedAt: "2026-04-14T00:00:00.000Z",
        version: null,
        models: [
          { slug: "claude-old", name: "Old", isCustom: false, capabilities: null },
          { slug: "claude-next", name: "Next", isCustom: false, capabilities: null },
        ],
        slashCommands: [],
        skills: [],
      } as const satisfies ServerProvider;
      const probedProvider = {
        ...pendingProvider,
        status: "ready",
        installed: true,
        auth: { status: "authenticated" },
        version: "1.0.0",
        models: [pendingProvider.models[0]],
        updateRequiredModels: [{ slug: "claude-next", name: "Next", minVersion: "1.1.0" }],
      } satisfies ServerProvider;

      assert.deepStrictEqual(
        ProviderRegistry.mergeProviderSnapshot(pendingProvider, probedProvider).models,
        [...probedProvider.models],
      );
    });

    it("does not bring back models on a sub-provider that is now unavailable", () => {
      const subProviderModel = (slug: string, subProvider: string) => ({
        slug,
        name: slug,
        subProvider,
        isCustom: false,
        capabilities: null,
      });
      const previousProvider = {
        instanceId: ProviderInstanceId.make("fx"),
        driver: ProviderDriverKind.make("fx"),
        status: "ready",
        enabled: true,
        installed: true,
        auth: { status: "authenticated" },
        checkedAt: "2026-04-14T00:00:00.000Z",
        version: "0.0.17",
        models: [subProviderModel("gateway:a", "Gateway"), subProviderModel("codex:b", "Codex")],
        subProviders: [{ name: "Gateway" }, { name: "Codex" }],
        slashCommands: [],
        skills: [],
      } as const satisfies ServerProvider;
      const refreshedProvider = {
        ...previousProvider,
        status: "warning",
        models: [],
        subProviders: [{ name: "Gateway" }, { name: "Codex", unavailableReason: "Signed out." }],
      } satisfies ServerProvider;

      assert.deepStrictEqual(
        ProviderRegistry.mergeProviderSnapshot(previousProvider, refreshedProvider).models,
        [previousProvider.models[0]],
      );
    });

    it("retains ACP Registry models while discovery has not completed", () => {
      const previousProvider = {
        instanceId: ProviderInstanceId.make("acpRegistry_codex"),
        driver: ProviderDriverKind.make("acpRegistry"),
        status: "ready",
        enabled: true,
        installed: true,
        auth: { status: "authenticated" },
        checkedAt: "2026-08-13T00:00:00.000Z",
        version: "1.2.0",
        models: [{ slug: "gpt-5.6-sol", name: "GPT-5.6-Sol", isCustom: false, capabilities: null }],
        slashCommands: [],
        skills: [],
      } as const satisfies ServerProvider;
      const checkingProvider = {
        ...previousProvider,
        checkedAt: "2026-08-13T00:01:00.000Z",
        auth: { status: "unknown" },
        message: "Checking ACP authentication, models, and commands in the background...",
        models: [{ slug: "default", name: "Default", isCustom: false, capabilities: null }],
      } satisfies ServerProvider;
      const confirmedCheckingProvider = {
        ...checkingProvider,
        auth: { status: "authenticated" },
      } satisfies ServerProvider;
      const failedProbeProvider = {
        ...checkingProvider,
        status: "warning",
        message: "ACP discovery failed.",
      } satisfies ServerProvider;

      assert.deepStrictEqual(
        ProviderRegistry.mergeProviderSnapshot(previousProvider, checkingProvider).models,
        [
          { slug: "default", name: "Default", isCustom: false, capabilities: null },
          { slug: "gpt-5.6-sol", name: "GPT-5.6-Sol", isCustom: false, capabilities: null },
        ],
      );
      assert.deepStrictEqual(
        ProviderRegistry.mergeProviderSnapshot(previousProvider, confirmedCheckingProvider).models,
        [
          { slug: "default", name: "Default", isCustom: false, capabilities: null },
          { slug: "gpt-5.6-sol", name: "GPT-5.6-Sol", isCustom: false, capabilities: null },
        ],
      );
      assert.deepStrictEqual(
        ProviderRegistry.mergeProviderSnapshot(previousProvider, failedProbeProvider).models,
        [
          { slug: "default", name: "Default", isCustom: false, capabilities: null },
          { slug: "gpt-5.6-sol", name: "GPT-5.6-Sol", isCustom: false, capabilities: null },
        ],
      );
    });

    it.each([
      ["grok", "warning"],
      ["cursor", "error"],
      ["muse", "error"],
      ["fx", "warning"],
    ] as const)("drops %s models a completed listing no longer returns", (driver, failedStatus) => {
      const previousProvider = {
        instanceId: ProviderInstanceId.make(driver),
        driver: ProviderDriverKind.make(driver),
        status: "ready",
        enabled: true,
        installed: true,
        auth: { status: "authenticated" },
        checkedAt: "2026-10-30T00:00:00.000Z",
        version: "1.0.0",
        models: [
          { slug: "current-model", name: "Current", isCustom: false, capabilities: null },
          { slug: "retired-model", name: "Retired", isCustom: false, capabilities: null },
        ],
        slashCommands: [],
        skills: [],
      } as const satisfies ServerProvider;
      const refreshedProvider = {
        ...previousProvider,
        checkedAt: "2026-10-30T00:01:00.000Z",
        models: [previousProvider.models[0]],
      } satisfies ServerProvider;
      const failedProvider = {
        ...refreshedProvider,
        status: failedStatus,
      } satisfies ServerProvider;

      assert.deepStrictEqual(
        ProviderRegistry.mergeProviderSnapshot(previousProvider, refreshedProvider).models,
        [previousProvider.models[0]],
      );
      assert.deepStrictEqual(
        ProviderRegistry.mergeProviderSnapshot(previousProvider, failedProvider).models,
        [...previousProvider.models],
      );
    });

    it("marks a ready catalog retained for one failed check", () => {
      const readyProvider = {
        instanceId: ProviderInstanceId.make("codex"),
        driver: ProviderDriverKind.make("codex"),
        status: "ready",
        enabled: true,
        installed: true,
        auth: { status: "authenticated" },
        checkedAt: "2026-10-30T00:00:00.000Z",
        version: "1.0.0",
        models: [{ slug: "gpt-5.5", name: "GPT-5.5", isCustom: false, capabilities: null }],
        slashCommands: [],
        skills: [],
      } as const satisfies ServerProvider;
      const failedProvider = {
        ...readyProvider,
        status: "error",
        auth: { status: "unknown" },
        checkedAt: "2026-10-30T00:01:00.000Z",
        models: [],
      } as const satisfies ServerProvider;
      const merge = ProviderRegistry.mergeProviderSnapshot;

      const failedOnce = merge(readyProvider, failedProvider);
      assert.deepStrictEqual(failedOnce.models, [...readyProvider.models]);
      assert.strictEqual(failedOnce.modelsRetained, true);
      assert.strictEqual(merge(failedOnce, failedProvider).modelsRetained, true);
      assert.strictEqual(
        merge(failedOnce, { ...failedProvider, checkedAt: "2026-10-30T00:02:00.000Z" })
          .modelsRetained,
        undefined,
      );
      assert.strictEqual(merge(failedOnce, readyProvider).modelsRetained, undefined);
      const customOnly = {
        ...readyProvider,
        models: [{ slug: "bailian", name: "bailian", isCustom: true, capabilities: null }],
      } satisfies ServerProvider;
      assert.strictEqual(
        merge(customOnly, { ...failedProvider, models: customOnly.models }).modelsRetained,
        true,
      );
      assert.strictEqual(
        merge(readyProvider, { ...failedProvider, installed: false }).modelsRetained,
        undefined,
      );
      assert.strictEqual(
        merge(readyProvider, { ...failedProvider, auth: { status: "unauthenticated" } })
          .modelsRetained,
        undefined,
      );
    });

    it.each(["claudeAgent"] as const)("keeps %s models a ready probe can omit", (driver) => {
      const previousProvider = {
        instanceId: ProviderInstanceId.make(driver),
        driver: ProviderDriverKind.make(driver),
        status: "ready",
        enabled: true,
        installed: true,
        auth: { status: "authenticated" },
        checkedAt: "2026-10-30T00:00:00.000Z",
        version: "1.0.0",
        models: [
          { slug: "built-in-model", name: "Built-in", isCustom: false, capabilities: null },
          { slug: "listed-model", name: "Listed", isCustom: false, capabilities: null },
        ],
        slashCommands: [],
        skills: [],
      } as const satisfies ServerProvider;
      const partialProvider = {
        ...previousProvider,
        checkedAt: "2026-10-30T00:01:00.000Z",
        models: [previousProvider.models[0]],
        ...(driver === "claudeAgent" ? { modelsIncomplete: true } : {}),
      } satisfies ServerProvider;

      assert.deepStrictEqual(
        ProviderRegistry.mergeProviderSnapshot(previousProvider, partialProvider).models,
        [...previousProvider.models],
      );
    });

    it("drops a Claude gateway model the same gateway no longer lists (#43603)", () => {
      const auth = {
        status: "authenticated",
        type: "customEndpoint",
        label: "Custom API endpoint",
        endpoint: "http://127.0.0.1:15721",
      } as const;
      const previousProvider = {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        driver: ProviderDriverKind.make("claudeAgent"),
        status: "ready",
        enabled: true,
        installed: true,
        auth,
        checkedAt: "2026-11-25T00:00:00.000Z",
        version: "2.1.332",
        models: [
          { slug: "claude-sonnet-5-5", name: "Sonnet 5.5", isCustom: false, capabilities: null },
          {
            slug: "gw--model:free[1m]",
            name: "gw--model:free",
            isCustom: false,
            capabilities: null,
          },
          { slug: "gw--model:free", name: "gw--model:free", isCustom: false, capabilities: null },
        ],
        slashCommands: [],
        skills: [],
      } as const satisfies ServerProvider;
      const refreshedProvider = {
        ...previousProvider,
        checkedAt: "2026-11-26T00:00:00.000Z",
        models: [previousProvider.models[0], previousProvider.models[1]],
      } satisfies ServerProvider;

      assert.deepStrictEqual(
        ProviderRegistry.mergeProviderSnapshot(previousProvider, refreshedProvider).models.map(
          (model) => model.slug,
        ),
        ["claude-sonnet-5-5", "gw--model:free[1m]"],
      );
    });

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

    describe("Antigravity model inventories", () => {
      const previousProvider = {
        instanceId: ProviderInstanceId.make("antigravity-personal"),
        driver: ProviderDriverKind.make("antigravity"),
        status: "ready",
        enabled: true,
        installed: true,
        auth: { status: "authenticated" },
        checkedAt: "2026-09-02T00:00:00.000Z",
        version: "0.1.3",
        models: [
          {
            slug: "gemini-3.1-pro-high",
            name: "Gemini 3.1 Pro High",
            isCustom: false,
            capabilities: null,
          },
          {
            slug: "gemini-3-flash",
            name: "Gemini 3 Flash",
            isCustom: false,
            capabilities: null,
          },
        ],
        slashCommands: [],
        skills: [],
      } as const satisfies ServerProvider;

      it("clears models after sign-out, disable, uninstall, or an empty successful refresh", () => {
        const emptyProvider = {
          ...previousProvider,
          checkedAt: "2026-09-02T00:01:00.000Z",
          models: [],
        } satisfies ServerProvider;
        const clearedProviders = [
          { ...emptyProvider, status: "warning", auth: { status: "unauthenticated" } },
          { ...emptyProvider, status: "error", auth: { status: "unauthenticated" } },
          { ...emptyProvider, status: "disabled", enabled: false },
          { ...emptyProvider, status: "error", enabled: false },
          { ...emptyProvider, status: "error", installed: false, auth: { status: "unknown" } },
          emptyProvider,
        ] satisfies ReadonlyArray<ServerProvider>;

        for (const provider of clearedProviders) {
          const afterRemoval = ProviderRegistry.mergeProviderSnapshot(previousProvider, provider);
          assert.deepStrictEqual(afterRemoval.models, []);

          const afterFailure = ProviderRegistry.mergeProviderSnapshot(afterRemoval, {
            ...emptyProvider,
            status: "error",
            auth: { status: "unknown" },
          });
          assert.deepStrictEqual(afterFailure.models, []);
        }
      });

      it("drops stale non-Google models when retaining Antigravity inventory across passive checks", () => {
        const previousWithThirdParty = {
          ...previousProvider,
          models: [
            ...previousProvider.models,
            {
              slug: "opus-5.5",
              name: "Claude Opus 5.5",
              isCustom: false,
              capabilities: null,
            },
          ],
        } satisfies ServerProvider;
        const passiveCheck = {
          ...previousProvider,
          status: "warning",
          auth: { status: "unknown" },
          checkedAt: "2026-09-02T00:01:00.000Z",
          models: [],
        } satisfies ServerProvider;

        const merged = ProviderRegistry.mergeProviderSnapshot(previousWithThirdParty, passiveCheck);
        assert.deepStrictEqual(
          merged.models.map((model) => model.slug),
          ["gemini-3.1-pro-high", "gemini-3-flash"],
        );
      });

      it("drops stale deepseek-v4-pro when retaining DeepSeek inventory across non-ready checks", () => {
        const deepseekDriver = ProviderDriverKind.make("deepseek");
        const previousDeepSeek = {
          instanceId: ProviderInstanceId.make("deepseek"),
          driver: deepseekDriver,
          status: "ready",
          enabled: true,
          installed: true,
          auth: { status: "authenticated", type: "api-key" },
          checkedAt: "2026-12-14T00:00:00.000Z",
          version: "0.2.2",
          models: [
            {
              slug: "deepseek-flash",
              name: "DeepSeek Flash",
              isCustom: false,
              isDefault: true,
              capabilities: null,
            },
            {
              slug: "deepseek-v4-pro",
              name: "DeepSeek V4 Pro",
              isCustom: false,
              capabilities: null,
            },
          ],
          slashCommands: [],
          skills: [],
        } satisfies ServerProvider;
        const failedCheck = {
          ...previousDeepSeek,
          status: "error",
          checkedAt: "2026-12-14T00:01:00.000Z",
          models: [],
        } satisfies ServerProvider;

        const merged = ProviderRegistry.mergeProviderSnapshot(previousDeepSeek, failedCheck);
        assert.deepStrictEqual(
          merged.models.map((model) => model.slug),
          ["deepseek-flash"],
        );
      });
    });

    describe("Antigravity saved account", () => {
      const signedIn = {
        instanceId: ProviderInstanceId.make("antigravity-personal"),
        driver: ProviderDriverKind.make("antigravity"),
        status: "ready",
        enabled: true,
        installed: true,
        auth: { status: "authenticated", type: "oauth-personal", label: "Google account" },
        checkedAt: "2026-09-05T00:00:00.000Z",
        version: "1.5.12",
        models: [
          {
            slug: "gemini-3.7-flash-high",
            name: "Gemini 3.7 Flash",
            isCustom: false,
            capabilities: null,
          },
        ],
        slashCommands: [{ name: "plan" }],
        skills: [],
      } as const satisfies ServerProvider;
      const uncheckedMessage =
        "Antigravity is installed. Google account access is not checked yet.";
      const restartProbe = {
        ...signedIn,
        status: "warning",
        auth: { status: "unknown" },
        checkedAt: "2026-09-05T00:01:00.000Z",
        message: uncheckedMessage,
        models: [],
      } as const satisfies ServerProvider;

      it("keeps the saved Google account through restart health checks", () => {
        const merged = ProviderRegistry.mergeProviderSnapshot(signedIn, restartProbe);
        const { message: _uncheckedMessage, ...probeWithoutMessage } = restartProbe;
        assert.deepStrictEqual(merged, {
          ...probeWithoutMessage,
          status: "ready",
          auth: signedIn.auth,
          models: signedIn.models,
        });
        assert.equal("message" in merged, false);
        assert.deepStrictEqual(
          ProviderRegistry.mergeProviderSnapshot(merged, restartProbe),
          merged,
        );
      });

      it("retains nextProvider.auth.email when the cached sign-in had no email or an older email", () => {
        const probeWithEmail = {
          ...restartProbe,
          auth: {
            status: "unknown",
            type: "oauth-personal",
            email: "startup@example.com",
          },
        } as const satisfies ServerProvider;
        const mergedFromEmailLessCache = ProviderRegistry.mergeProviderSnapshot(
          signedIn,
          probeWithEmail,
        );
        assert.deepStrictEqual(mergedFromEmailLessCache.auth, {
          ...signedIn.auth,
          email: "startup@example.com",
        });

        const updatedProbe = {
          ...restartProbe,
          auth: {
            status: "unknown",
            type: "oauth-personal",
            email: "updated@example.com",
          },
        } as const satisfies ServerProvider;
        assert.deepStrictEqual(
          ProviderRegistry.mergeProviderSnapshot(mergedFromEmailLessCache, updatedProbe).auth,
          {
            ...signedIn.auth,
            email: "updated@example.com",
          },
        );

        // When a subsequent probe omits email, keep the previously known email.
        assert.deepStrictEqual(
          ProviderRegistry.mergeProviderSnapshot(mergedFromEmailLessCache, restartProbe).auth,
          {
            ...signedIn.auth,
            email: "startup@example.com",
          },
        );
      });

      it("does not invent an account after sign-out, disable, uninstall, or for other providers", () => {
        const untouched = [
          { ...restartProbe, auth: { status: "unauthenticated" } },
          { ...restartProbe, status: "disabled", enabled: false },
          { ...restartProbe, status: "error", installed: false },
          { ...restartProbe, driver: ProviderDriverKind.make("codex") },
          { ...restartProbe, auth: { status: "unknown", type: "gemini-api-key" } },
        ] satisfies ReadonlyArray<ServerProvider>;
        for (const next of untouched) {
          const merged = ProviderRegistry.mergeProviderSnapshot(signedIn, next);
          assert.deepStrictEqual(merged.auth, next.auth);
          assert.equal(merged.status, next.status);
          assert.equal(merged.message, next.message);
        }
        assert.deepStrictEqual(
          ProviderRegistry.mergeProviderSnapshot(
            { ...signedIn, auth: { status: "unknown" } },
            restartProbe,
          ).auth,
          { status: "unknown" },
        );
        assert.equal(
          ProviderRegistry.mergeProviderSnapshot(
            { ...signedIn, driver: ProviderDriverKind.make("codex") },
            restartProbe,
          ).auth.status,
          "unknown",
        );
        assert.deepStrictEqual(
          ProviderRegistry.mergeProviderSnapshot(signedIn, {
            ...restartProbe,
            auth: { status: "unknown", type: "oauth-personal" },
          }).auth,
          signedIn.auth,
        );
      });

      it("keeps scanned folders through health checks until Antigravity cannot run", () => {
        const scanned = ["/project", "/plain"].reduce<ServerProvider>(
          (provider, cwd) =>
            ProviderRegistry.upsertProviderWorkspaceSnapshot(provider, cwd, {
              ...signedIn,
              skills: [{ name: "review", path: `${cwd}/SKILL.md`, enabled: true }],
            }),
          signedIn,
        );
        const healthCheck = { ...signedIn, checkedAt: "2026-09-05T00:01:00.000Z" };
        const sessionFolder = {
          cwd: "/project",
          checkedAt: healthCheck.checkedAt,
          slashCommands: [{ name: "swarm" }],
          skills: [],
        };
        const kept = [
          healthCheck,
          restartProbe,
          { ...restartProbe, installed: false, version: null },
        ] satisfies ReadonlyArray<ServerProvider>;
        for (const next of kept) {
          assert.deepStrictEqual(
            ProviderRegistry.mergeProviderSnapshot(scanned, { ...next, workspaceSnapshots: [] })
              .workspaceSnapshots,
            scanned.workspaceSnapshots,
          );
        }
        assert.deepStrictEqual(
          ProviderRegistry.mergeProviderSnapshot(scanned, {
            ...healthCheck,
            workspaceSnapshots: [sessionFolder],
          }).workspaceSnapshots,
          [...scanned.workspaceSnapshots!.slice(1), sessionFolder],
        );
        const cleared = [
          { ...healthCheck, auth: { status: "unauthenticated" } },
          { ...healthCheck, status: "disabled", enabled: false },
          { ...healthCheck, status: "error", installed: false },
        ] satisfies ReadonlyArray<ServerProvider>;
        for (const next of cleared) {
          assert.deepStrictEqual(
            ProviderRegistry.mergeProviderSnapshot(scanned, { ...next, workspaceSnapshots: [] })
              .workspaceSnapshots,
            [],
          );
        }
      });
    });

    it("fills missing capabilities from the previous provider snapshot", () => {
      const previousProvider = {
        instanceId: ProviderInstanceId.make("cursor"),
        driver: ProviderDriverKind.make("cursor"),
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
                booleanDescriptor("fastMode", "Fast Mode"),
                booleanDescriptor("thinking", "Thinking"),
              ],
            }),
          },
        ],
        slashCommands: [],
        skills: [],
      } as const satisfies ServerProvider;
      const refreshedProvider = {
        ...previousProvider,
        checkedAt: "2026-04-14T00:01:00.000Z",
        models: [
          {
            slug: "claude-opus-4-6",
            name: "Opus 4.6",
            isCustom: false,
            capabilities: createModelCapabilities({
              optionDescriptors: [],
            }),
          },
        ],
      } satisfies ServerProvider;

      assert.deepStrictEqual(
        ProviderRegistry.mergeProviderSnapshot(previousProvider, refreshedProvider).models,
        [...previousProvider.models],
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

    it("drops options that a new version's complete listing no longer reports", () => {
      const model = (capabilities: ServerProvider["models"][number]["capabilities"]) => ({
        slug: "gpt-6.1-sol",
        name: "Sol",
        isCustom: false,
        capabilities,
      });
      const empty = createModelCapabilities({ optionDescriptors: [] });
      const previous = { ...lifecycleSnapshot("1.0.0"), models: [model(codexModelCapabilities)] };
      const merged = (next: Partial<ServerProvider>, capabilities: typeof empty | null = empty) =>
        ProviderRegistry.mergeProviderSnapshot(previous, {
          ...lifecycleSnapshot("2.0.0"),
          ...next,
          models: [model(capabilities)],
        }).models[0]?.capabilities;

      assert.deepStrictEqual(merged({}), empty);
      assert.deepStrictEqual(merged({ version: "1.0.0" }), codexModelCapabilities);
      assert.deepStrictEqual(merged({ status: "warning" }), codexModelCapabilities);
      assert.deepStrictEqual(merged({}, null), codexModelCapabilities);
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

  describe("checkClaudeProviderStatus", () => {
    it.effect("adds models Claude Code reports that the catalog does not know", () =>
      Effect.gen(function* () {
        const status = yield* checkClaudeProviderStatus(
          {
            ...defaultClaudeSettings,
            customModels: [{ slug: "gateway/kimi-3[1m]", name: "Kimi (mine)" }],
          },
          claudeCapabilities({
            models: [
              { value: "default", displayName: "Default", description: "" },
              { value: "sonnet", displayName: "Sonnet", description: "" },
              { value: "claude-haiku-4-5[1m]", displayName: "Haiku", description: "" },
              {
                value: "best",
                resolvedModel: "claude-opus-5[1m]",
                displayName: "Best",
                description: "",
              },
              { value: "gateway/kimi-3[1m]", displayName: "Kimi 3", description: "" },
              { value: "gateway/glm-5[1m]", displayName: "GLM 5", description: "" },
              { value: "gateway/glm-5", displayName: "GLM 5 again", description: "" },
              {
                value: "gateway/claude-relay",
                displayName: "Claude Relay",
                description: "",
                supportsEffort: true,
                supportedEffortLevels: ["low", "high"],
                supportsFastMode: true,
              },
            ],
          }),
        );
        const catalogSlugs = new Set(BUNDLED_CLAUDE_MODEL_CATALOG.models.map((m) => m.model.slug));
        const added = status.models.filter((model) => !catalogSlugs.has(model.slug));

        assert.deepStrictEqual(
          added.map((model) => [model.slug, model.name, model.isCustom]),
          [
            ["gateway/glm-5[1m]", "GLM 5", false],
            ["gateway/claude-relay", "Claude Relay", false],
            ["gateway/kimi-3[1m]", "Kimi (mine)", true],
          ],
        );
        assert.strictEqual(status.modelsIncomplete, undefined);
        assert.deepStrictEqual(added[0]?.capabilities?.optionDescriptors, []);
        assert.deepStrictEqual(added[1]?.capabilities?.optionDescriptors, [
          {
            id: "effort",
            label: "Reasoning",
            type: "select",
            options: [
              { id: "default", label: "Default", isDefault: true },
              { id: "low", label: "Low" },
              { id: "high", label: "High" },
            ],
          },
          {
            id: "fastMode",
            label: "Fast Mode",
            type: "boolean",
          },
        ]);
      }).pipe(
        Effect.provide(
          layerMockSpawner((args) => {
            const joined = args.join(" ");
            if (joined === "--version") return { stdout: "1.0.0\n", stderr: "", code: 0 };
            throw new Error(`Unexpected args: ${joined}`);
          }),
        ),
      ),
    );

    it.effect("does not let a lazy mise shim install Claude during a status check (#33415)", () =>
      Effect.gen(function* () {
        if ((yield* HostProcess.Platform) === "win32") return;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-fake-mise-claude-" });
        const installMarker = path.join(directory, "installed");
        const binaryPath = path.join(directory, "claude");
        // A `lazy = true` mise shim downloads and installs the tool unless MISE_OFFLINE is set.
        yield* fs.writeFileString(
          binaryPath,
          [
            `#!/bin/sh`,
            `case "$MISE_OFFLINE" in`,
            `  1|true) cat >&2 <<'EOF'`,
            `mise WARN  Failed to resolve tool version list for claude: [/home/u/.config/mise/config.toml] claude@latest: no versions found for claude`,
            `mise ERROR Failed to install aqua:anthropics/claude-code@latest: no versions found for claude`,
            `mise ERROR Version: 2026.11.5 linux-x64 (2026-11-09)`,
            `mise ERROR Run with --verbose or MISE_VERBOSE=1 for more information`,
            `EOF`,
            `  exit 1 ;;`,
            `esac`,
            `touch "${installMarker}"`,
            `echo "2.1.0 (Claude Code)"`,
          ].join("\n"),
        );
        yield* fs.chmod(binaryPath, 0o755);
        const { MISE_OFFLINE: _, ...environment } = process.env;

        const status = yield* checkClaudeProviderStatus(
          { ...defaultClaudeSettings, binaryPath },
          claudeCapabilities(),
          environment,
        );

        assert.isFalse(
          yield* fs.exists(installMarker),
          "the Claude --version status probe let mise install Claude",
        );
        assert.isNull(status.version, "mise's own version is not Claude's");
      }),
    );

    it.effect("reports a logged-out CLI as unauthenticated", () =>
      Effect.gen(function* () {
        const status = yield* checkClaudeProviderStatus(
          defaultClaudeSettings,
          claudeCapabilities({
            tokenSource: "none",
            apiKeySource: "none",
            apiProvider: "firstParty",
          }),
          { ANTHROPIC_BASE_URL: "" },
        );
        assert.strictEqual(status.status, "error");
        assert.strictEqual(status.auth.status, "unauthenticated");
      }).pipe(
        Effect.provide(
          layerMockSpawner((args) => {
            const joined = args.join(" ");
            if (joined === "--version") return { stdout: "1.0.0\n", stderr: "", code: 0 };
            throw new Error(`Unexpected args: ${joined}`);
          }),
        ),
      ),
    );

    it.effect.each([
      {
        name: "its own home path",
        homePath: "/srv/claude-personal",
        environment: { ANTHROPIC_BASE_URL: "" },
        configDir: "/srv/claude-personal",
      },
      {
        name: "an inherited CLAUDE_CONFIG_DIR",
        homePath: "",
        environment: { ANTHROPIC_BASE_URL: "", CLAUDE_CONFIG_DIR: "/srv/claude-work" },
        configDir: "/srv/claude-work",
      },
      {
        name: "the default config dir",
        homePath: "",
        environment: { ANTHROPIC_BASE_URL: "" },
        configDir: undefined,
      },
    ])(
      "tells a logged-out instance on $name where to sign in",
      ({ homePath, environment, configDir }) =>
        Effect.gen(function* () {
          const status = yield* checkClaudeProviderStatus(
            { ...defaultClaudeSettings, homePath },
            claudeCapabilities({
              tokenSource: "none",
              apiKeySource: "none",
              apiProvider: "firstParty",
            }),
            environment,
          );
          assert.strictEqual(status.auth.status, "unauthenticated");
          if (configDir === undefined) {
            assert.strictEqual(
              status.message,
              "Claude Code is not authenticated. Run `claude auth login` and try again.",
            );
          } else {
            // A home path is resolved to a native path; an inherited value is kept literal.
            const expected = homePath ? (yield* Path.Path).resolve(configDir) : configDir;
            assert.include(
              status.message ?? "",
              `CLAUDE_CONFIG_DIR set to ${JSON.stringify(expected)}`,
              "a bare `claude auth login` signs in ~/.claude, not this instance's config dir",
            );
          }
        }).pipe(
          Effect.provide(
            layerMockSpawner((args) => {
              const joined = args.join(" ");
              if (joined === "--version") return { stdout: "1.0.0\n", stderr: "", code: 0 };
              throw new Error(`Unexpected args: ${joined}`);
            }),
          ),
        ),
    );

    it.effect("tells a logged-out CLI which models need a Claude Code update", () =>
      Effect.gen(function* () {
        const status = yield* checkClaudeProviderStatus(
          defaultClaudeSettings,
          claudeCapabilities({
            tokenSource: "none",
            apiKeySource: "none",
            apiProvider: "firstParty",
          }),
          { ANTHROPIC_BASE_URL: "" },
          undefined,
          {
            models: [
              {
                model: { slug: "claude-next", name: "Next", isCustom: false, capabilities: null },
                runtime: {},
                compatibility: { minVersion: "1.1.0" },
              },
            ],
          },
        );
        assert.strictEqual(status.auth.status, "unauthenticated");
        assert.deepStrictEqual(status.updateRequiredModels, [
          { slug: "claude-next", name: "Next", minVersion: "1.1.0" },
        ]);
      }).pipe(
        Effect.provide(
          layerMockSpawner((args) => {
            const joined = args.join(" ");
            if (joined === "--version") return { stdout: "1.0.0\n", stderr: "", code: 0 };
            throw new Error(`Unexpected args: ${joined}`);
          }),
        ),
      ),
    );

    it.effect.each([
      { source: "inherited HTTPS endpoint", baseUrl: "https://proxy.example/api", overrides: [] },
      {
        source: "instance HTTP endpoint overriding Anthropic",
        baseUrl: "https://api.anthropic.com",
        overrides: [
          { name: "ANTHROPIC_BASE_URL", value: "http://localhost:8080", sensitive: false },
        ],
      },
    ])("keeps Claude ready with an empty first-party account: $source", ({ baseUrl, overrides }) =>
      Effect.gen(function* () {
        const environment = yield* mergeProviderInstanceEnvironment(overrides, {
          ANTHROPIC_BASE_URL: baseUrl,
        });
        const status = yield* checkClaudeProviderStatus(
          defaultClaudeSettings,
          claudeCapabilities({
            tokenSource: "none",
            apiKeySource: "none",
            apiProvider: "firstParty",
          }),
          environment,
        );
        assert.strictEqual(status.status, "ready");
        assert.strictEqual(status.auth.status, "authenticated");
        assert.strictEqual(status.auth.type, "customEndpoint");
        assert.strictEqual(status.auth.label, "Custom API endpoint");
        assert.strictEqual(status.modelsIncomplete, true);
      }).pipe(
        Effect.provide(
          layerMockSpawner((args) => {
            const joined = args.join(" ");
            if (joined === "--version") return { stdout: "1.0.0\n", stderr: "", code: 0 };
            throw new Error(`Unexpected args: ${joined}`);
          }),
        ),
      ),
    );

    it.effect.each([
      {
        settings: { env: { ANTHROPIC_BASE_URL: "https://hub.example.ts.net:8317" } },
        baseUrl: "https://api.anthropic.com",
        type: "customEndpoint",
        label: "Custom API endpoint",
      },
      {
        settings: { env: { ANTHROPIC_BASE_URL: "https://api.anthropic.com" } },
        baseUrl: "https://proxy.example",
        type: "apiKey",
        label: "Claude API Key",
      },
      {
        settings: {},
        baseUrl: "https://proxy.example",
        type: "customEndpoint",
        label: "Custom API endpoint",
      },
    ])(
      "uses the settings endpoint before the process endpoint: $type / $baseUrl",
      ({ settings, baseUrl, type, label }) =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const configDir = yield* fileSystem.makeTempDirectoryScoped({
            prefix: "t3-claude-settings-",
          });
          yield* fileSystem.writeFileString(
            path.join(configDir, "settings.json"),
            JSON.stringify(settings),
          );
          const stateDir = yield* fileSystem.makeTempDirectoryScoped();
          yield* fileSystem.makeDirectory(path.join(stateDir, ".claude"));
          yield* fileSystem.writeFileString(
            path.join(stateDir, ".claude", "settings.json"),
            JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://state-dir.example" } }),
          );
          const status = yield* checkClaudeProviderStatus(
            { ...defaultClaudeSettings, homePath: configDir },
            claudeCapabilities({
              tokenSource: "ANTHROPIC_AUTH_TOKEN",
              apiKeySource: "none",
              apiProvider: "firstParty",
            }),
            { ANTHROPIC_BASE_URL: baseUrl },
            stateDir,
          );
          assert.strictEqual(status.status, "ready");
          assert.strictEqual(status.auth.type, type);
          assert.strictEqual(status.auth.label, label);
        }).pipe(
          Effect.provide(
            layerMockSpawner((args) => {
              const joined = args.join(" ");
              if (joined === "--version") return { stdout: "1.0.0\n", stderr: "", code: 0 };
              throw new Error(`Unexpected args: ${joined}`);
            }),
          ),
        ),
    );

    it.effect.each([
      "https://api.anthropic.com",
      "https://api.anthropic.com:443",
      "https://api.anthropic.com:8443",
      "openrouter.ai/api",
      "localhost:8080",
      "ftp://proxy.example",
    ])("keeps Claude logged out when the instance endpoint is %s", (baseUrl) =>
      Effect.gen(function* () {
        const environment = yield* mergeProviderInstanceEnvironment(
          [{ name: "ANTHROPIC_BASE_URL", value: baseUrl, sensitive: false }],
          { ANTHROPIC_BASE_URL: "https://proxy.example/api" },
        );
        const status = yield* checkClaudeProviderStatus(
          defaultClaudeSettings,
          claudeCapabilities({
            tokenSource: "none",
            apiKeySource: "none",
            apiProvider: "firstParty",
          }),
          environment,
        );
        assert.strictEqual(status.status, "error");
        assert.strictEqual(status.auth.status, "unauthenticated");
        assert.strictEqual(status.auth.type, undefined);
      }).pipe(
        Effect.provide(
          layerMockSpawner((args) => {
            const joined = args.join(" ");
            if (joined === "--version") return { stdout: "1.0.0\n", stderr: "", code: 0 };
            throw new Error(`Unexpected args: ${joined}`);
          }),
        ),
      ),
    );

    it.effect("keeps an API key install authenticated when it reports no token source", () =>
      Effect.gen(function* () {
        const status = yield* checkClaudeProviderStatus(
          defaultClaudeSettings,
          claudeCapabilities({
            tokenSource: "none",
            apiKeySource: "ANTHROPIC_API_KEY",
            apiProvider: "firstParty",
          }),
        );
        assert.strictEqual(status.status, "ready");
        assert.strictEqual(status.auth.status, "authenticated");
        assert.strictEqual(status.auth.label, "Claude API Key");
      }).pipe(
        Effect.provide(
          layerMockSpawner((args) => {
            const joined = args.join(" ");
            if (joined === "--version") return { stdout: "1.0.0\n", stderr: "", code: 0 };
            throw new Error(`Unexpected args: ${joined}`);
          }),
        ),
      ),
    );

    it.effect("keeps a CLI that says nothing about its account authenticated", () =>
      Effect.gen(function* () {
        const status = yield* checkClaudeProviderStatus(
          defaultClaudeSettings,
          claudeCapabilities(),
        );
        assert.strictEqual(status.status, "ready");
        assert.strictEqual(status.auth.status, "authenticated");
      }).pipe(
        Effect.provide(
          layerMockSpawner((args) => {
            const joined = args.join(" ");
            if (joined === "--version") return { stdout: "1.0.0\n", stderr: "", code: 0 };
            throw new Error(`Unexpected args: ${joined}`);
          }),
        ),
      ),
    );

    it.effect("advertises Ultracode as a toggle on custom models", () =>
      Effect.gen(function* () {
        const status = yield* checkClaudeProviderStatus(
          {
            ...defaultClaudeSettings,
            customModels: [
              {
                slug: "claude-custom-tuned",
                capabilities: {
                  optionDescriptors: [
                    {
                      id: "effort",
                      label: "Reasoning",
                      type: "select",
                      options: [
                        { id: "high", label: "High", isDefault: true },
                        { id: "ultracode", label: "Ultracode" },
                      ],
                    },
                  ],
                },
              },
            ],
          },
          claudeCapabilities(),
        );
        const custom = status.models.find((model) => model.slug === "claude-custom-tuned");
        assert.deepStrictEqual(
          custom?.capabilities?.optionDescriptors?.map((descriptor) =>
            descriptor.type === "select"
              ? `${descriptor.id}:${descriptor.options.map((option) => option.id).join("|")}`
              : `${descriptor.id}:${descriptor.type}`,
          ),
          ["effort:high|xhigh", "ultracode:boolean"],
        );
      }).pipe(
        Effect.provide(
          layerMockSpawner((args) => {
            const joined = args.join(" ");
            if (joined === "--version") return { stdout: "1.0.0\n", stderr: "", code: 0 };
            throw new Error(`Unexpected args: ${joined}`);
          }),
        ),
      ),
    );
  });
});

it("only reuses a complete workspace snapshot within its TTL", () => {
  const snapshot = {
    cwd: "/work",
    checkedAt: "2026-01-01T00:00:00.000Z",
    skills: [],
    slashCommands: [],
  };
  const now = Date.parse(snapshot.checkedAt);
  assert.isTrue(ProviderRegistry.workspaceSnapshotReady(snapshot, now));
  assert.isFalse(ProviderRegistry.workspaceSnapshotReady(undefined, now));
  assert.isFalse(
    ProviderRegistry.workspaceSnapshotReady({ ...snapshot, modelsPending: true }, now),
  );
  assert.isFalse(
    ProviderRegistry.workspaceSnapshotReady(snapshot, now + PROVIDER_WORKSPACE_SNAPSHOT_TTL_MS),
  );
});
