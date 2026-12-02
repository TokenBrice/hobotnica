import { TextGenerationError, type ServerProviderModel } from "@hobotnica/contracts";
import * as ModelCatalog from "@hobotnica/provider-core/server/ModelCatalog";
import * as ProviderHost from "@hobotnica/provider-core/server/ProviderHost";
import * as ProviderEventLoggers from "@hobotnica/provider-core/server/ProviderEventLoggers";
import { makeAcpNativeLoggerFactory } from "@hobotnica/provider-acp/server/nativeLogging";
import {
  defaultProviderContinuationIdentity,
  type ProviderDriver,
  type ProviderDriverCreateInput,
} from "@hobotnica/provider-core/server/driver";
import { ProviderDriverError } from "@hobotnica/provider-core/server/errors";
import { withInstanceIdentity } from "@hobotnica/provider-core/server/instanceIdentity";
import { makeManualOnlyProviderMaintenanceCapabilities } from "@hobotnica/provider-core/server/maintenanceResolver";
import { makeManagedServerProvider } from "@hobotnica/provider-core/server/managedProvider";
import {
  haveProviderSnapshotSettingsChanged,
  makeProviderSnapshotSettingsSource,
} from "@hobotnica/provider-core/server/snapshotSettings";
import type { ProviderTextGeneration } from "@hobotnica/provider-core/server/textGeneration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { deepseekClient } from "../client.ts";
import { DeepSeekSettings } from "../settings.ts";
import { deepSeekEnvironment, prepareDeepSeekHome, resolveDeepSeekBinary } from "./acpSupport.ts";
import { makeDeepSeekAdapter } from "./adapter.ts";
import {
  deepSeekLiveModels,
  deepSeekOfflineModels,
  deepSeekSnapshot,
  probeDeepSeek,
} from "./status.ts";

const { driverKind, label } = deepseekClient;
const decodeSettings = Schema.decodeSync(DeepSeekSettings);
const decodeContextWindow = Schema.decodeUnknownOption(
  Schema.Struct({ contextWindowTokens: Schema.Int.check(Schema.isGreaterThan(0)) }),
);
const maintenance = makeManualOnlyProviderMaintenanceCapabilities({
  provider: driverKind,
  packageName: null,
  manualCommand: "npm install -g @deepseek-ai/dsh",
});

const unsupported = (operation: keyof ProviderTextGeneration) => () =>
  Effect.fail(
    new TextGenerationError({
      operation,
      detail: "DeepSeek does not support background text generation.",
    }),
  );
const textGeneration: ProviderTextGeneration = {
  generateTranscriptionPostProcessing: unsupported("generateTranscriptionPostProcessing"),
  generateCommitMessage: unsupported("generateCommitMessage"),
  generatePrContent: unsupported("generatePrContent"),
  generateBranchName: unsupported("generateBranchName"),
  generateThreadTitle: unsupported("generateThreadTitle"),
  generateReviewGuide: unsupported("generateReviewGuide"),
};

const create = Effect.fn("DeepSeekDriver.create")(
  function* (input: ProviderDriverCreateInput<DeepSeekSettings>) {
    const { instanceId, displayName, accentColor, enabled } = input;
    const config = { ...input.config, enabled };
    const { paths } = yield* ProviderHost.ProviderHost;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const modelCatalog = yield* ModelCatalog.ModelCatalog;
    const catalog = modelCatalog.bundled(driverKind);
    const offline = deepSeekOfflineModels(catalog);
    const live = yield* SubscriptionRef.make<ReadonlyArray<ServerProviderModel>>(offline);
    const executable = yield* Ref.make<
      { readonly realpath: string; readonly version: string } | undefined
    >(undefined);
    const location = enabled
      ? yield* prepareDeepSeekHome({ ...paths, instanceId, dshHomePath: config.dshHomePath })
      : undefined;
    const environment = yield* deepSeekEnvironment(input.environment);
    const command = yield* resolveDeepSeekBinary(config.binaryPath, environment, paths.cwd);
    const providerEventLoggers = yield* ProviderEventLoggers.ProviderEventLoggers;
    const makeNativeLogger = yield* makeAcpNativeLoggerFactory();
    const orchestrationAdapter = yield* makeDeepSeekAdapter({
      instanceId,
      command,
      environment,
      location,
      maxSessionsPerProcess: config.maxSessionsPerProcess,
      enableUsagePatchPlugin: config.enableUsagePatchPlugin,
      nativeLogging: (threadId) =>
        makeNativeLogger({
          nativeEventLogger: providerEventLoggers.native,
          provider: driverKind,
          threadId,
        }),
      onSessionConfigurationUpdate: (options) =>
        SubscriptionRef.update(live, (current) => deepSeekLiveModels(options, current, offline)),
      probedExecutable: Ref.get(executable),
      contextWindow: (slug) => {
        const decoded = decodeContextWindow(
          catalog?.models.find((entry) => entry.slug === slug)?.profileAdapter,
        );
        return decoded._tag === "Some" ? decoded.value.contextWindowTokens : undefined;
      },
    });
    const continuationIdentity = defaultProviderContinuationIdentity({ driverKind, instanceId });
    const stampIdentity = withInstanceIdentity({
      instanceId,
      driverKind,
      displayName,
      accentColor,
      continuationGroupKey: continuationIdentity.continuationKey,
    });
    const snapshotSettings = yield* makeProviderSnapshotSettingsSource(config);
    const checkProvider = Effect.gen(function* () {
      if (location === undefined) return stampIdentity(yield* deepSeekSnapshot(config, offline));
      const probeBinary = yield* resolveDeepSeekBinary(config.binaryPath, environment, paths.cwd);
      const probe = yield* probeDeepSeek(probeBinary, location.cwd, {
        ...environment,
        DSH_HOME: location.home,
      });
      const realpath =
        probe.version === null || probeBinary !== command || !path.isAbsolute(probeBinary)
          ? undefined
          : yield* fs.realPath(probeBinary).pipe(Effect.orElseSucceed(() => undefined));
      yield* Ref.set(
        executable,
        realpath === undefined || probe.version === null
          ? undefined
          : { realpath, version: probe.version },
      );
      return stampIdentity(
        yield* deepSeekSnapshot(config, yield* SubscriptionRef.get(live), probe),
      );
    });
    const context = yield* Effect.context<Effect.Services<typeof checkProvider>>();
    const snapshot = yield* makeManagedServerProvider({
      ...snapshotSettings,
      resolveMaintenance: () => Effect.succeed(maintenance),
      haveSettingsChanged: haveProviderSnapshotSettingsChanged,
      refreshOnInterval: false,
      initialSnapshot: () => deepSeekSnapshot(config, offline).pipe(Effect.map(stampIdentity)),
      checkProvider: checkProvider.pipe(Effect.provide(context)),
      enrichSnapshot: ({ snapshot, getSnapshot, publishSnapshot }) =>
        snapshot.enabled
          ? SubscriptionRef.changes(live).pipe(
              Stream.runForEach((models) =>
                Effect.gen(function* () {
                  const current = yield* getSnapshot;
                  const catalogSnapshot = yield* deepSeekSnapshot(config, models);
                  yield* publishSnapshot({ ...current, models: catalogSnapshot.models });
                }),
              ),
            )
          : Effect.void,
    });
    return {
      instanceId,
      driverKind,
      continuationIdentity,
      displayName,
      accentColor,
      enabled,
      snapshot,
      orchestrationAdapter,
      textGeneration,
    };
  },
  (effect, input) =>
    effect.pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: driverKind,
            instanceId: input.instanceId,
            detail: "Failed to create the DeepSeek ACP driver.",
            cause,
          }),
      ),
    ),
);

export type DeepSeekDriverEnv = Exclude<Effect.Services<ReturnType<typeof create>>, Scope.Scope>;

export const DeepSeekDriver: ProviderDriver<DeepSeekSettings, DeepSeekDriverEnv> = {
  driverKind,
  metadata: { displayName: label, supportsMultipleInstances: true },
  configSchema: DeepSeekSettings,
  defaultConfig: () => decodeSettings({}),
  create,
};
