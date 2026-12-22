import { ProviderDriverError } from "@hobotnica/provider-core/server/errors";
import {
  defaultProviderContinuationIdentity,
  type ProviderDriver,
  type ProviderInstance,
} from "@hobotnica/provider-core/server/driver";
import { withInstanceIdentity } from "@hobotnica/provider-core/server/instanceIdentity";
import { makeManualOnlyProviderMaintenanceCapabilities } from "@hobotnica/provider-core/server/maintenanceResolver";
import { makeManagedServerProvider } from "@hobotnica/provider-core/server/managedProvider";
import * as ProviderHost from "@hobotnica/provider-core/server/ProviderHost";
import {
  haveProviderSnapshotSettingsChanged,
  makeProviderSnapshotSettingsSource,
} from "@hobotnica/provider-core/server/snapshotSettings";
import { unsupportedTextGeneration } from "@hobotnica/provider-core/server/textGeneration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { grokClient } from "../client.ts";
import { GrokSettings } from "../settings.ts";
import { mergeGrokInstanceEnvironment } from "./acpSupport.ts";
import { makeGrokInstanceAdapter, type GrokAdapterV2DriverEnv } from "./adapter.ts";
import { buildInitialGrokProviderSnapshot, checkGrokProviderStatus } from "./status.ts";

const { driverKind, label } = grokClient;
const decodeSettings = Schema.decodeSync(GrokSettings);

const maintenance = makeManualOnlyProviderMaintenanceCapabilities({
  provider: driverKind,
  packageName: null,
  manualCommand: "grok update",
});

const textGeneration = unsupportedTextGeneration(
  "Grok does not support background text generation.",
);

export type GrokDriverEnv = GrokAdapterV2DriverEnv;

export const GrokDriver: ProviderDriver<GrokSettings, GrokDriverEnv> = {
  driverKind,
  metadata: {
    displayName: label,
    supportsMultipleInstances: true,
  },
  configSchema: GrokSettings,
  defaultConfig: () => decodeSettings({}),
  create: Effect.fn("GrokDriver.create")(function* (input) {
    const { instanceId, displayName, accentColor, environment, enabled, config } = input;
    const host = yield* ProviderHost.ProviderHost;
    const processEnvironment = yield* mergeGrokInstanceEnvironment(environment, {
      instanceId,
      stateDir: host.paths.stateDir,
    });
    const context = yield* Effect.context<GrokDriverEnv>();
    const continuationIdentity = defaultProviderContinuationIdentity({ driverKind, instanceId });
    const stampIdentity = withInstanceIdentity({
      instanceId,
      driverKind,
      displayName,
      accentColor,
      continuationGroupKey: continuationIdentity.continuationKey,
    });

    const orchestrationAdapter = yield* makeGrokInstanceAdapter(input).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: driverKind,
            instanceId,
            detail: "Failed to build Grok orchestration adapter.",
            cause,
          }),
      ),
    );
    const effectiveConfig = { ...config, enabled };
    const snapshotSettings = yield* makeProviderSnapshotSettingsSource(effectiveConfig);
    const snapshot = yield* makeManagedServerProvider({
      ...snapshotSettings,
      resolveMaintenance: () => Effect.succeed(maintenance),
      haveSettingsChanged: haveProviderSnapshotSettingsChanged,
      refreshOnInterval: false,
      initialSnapshot: ({ provider }) =>
        buildInitialGrokProviderSnapshot(provider).pipe(Effect.map(stampIdentity)),
      checkProvider: checkGrokProviderStatus(
        effectiveConfig,
        processEnvironment,
        host.paths.cwd,
      ).pipe(Effect.map(stampIdentity), Effect.provide(context)),
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: driverKind,
            instanceId,
            detail: "Failed to build Grok snapshot.",
            cause,
          }),
      ),
    );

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
    } satisfies ProviderInstance;
  }),
};
