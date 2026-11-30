import * as ProviderRegistry from "../ProviderRegistry.ts";
import type { ServerProvider } from "@hobotnica/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { makeManualOnlyProviderMaintenanceCapabilities } from "@hobotnica/provider-core/server/maintenanceResolver";

const makeProviderRegistryMock = (
  providers: ReadonlyArray<ServerProvider> = [],
  runtimeModeLimits: ProviderRegistry.ProviderRegistry["Service"]["runtimeModeLimits"] = () =>
    Effect.succeed([]),
): ProviderRegistry.ProviderRegistry["Service"] => ({
  getProviders: Effect.succeed(providers),
  refresh: () => Effect.succeed(providers),
  refreshInstance: () => Effect.succeed(providers),
  reloadSecretsAndRefresh: () => Effect.succeed(providers),
  rebuildMissingAndRefresh: Effect.succeed(providers),
  applySecretAndRefresh: () => Effect.succeed(providers),
  refreshAfterUpdate: () => Effect.succeed(providers),
  refreshWorkspaceSnapshot: () => Effect.succeed(providers),
  runtimeModeLimits,
  invalidateModelCaches: () => Effect.void,
  refreshModelCatalog: Effect.void,
  getProviderMaintenanceCapabilitiesForInstance: (_instanceId, provider) =>
    Effect.succeed(makeManualOnlyProviderMaintenanceCapabilities({ provider, packageName: null })),
  setProviderMaintenanceActionState: () => Effect.succeed(providers),
  streamChanges: Stream.empty,
  subscribeChanges: Effect.succeed(Stream.empty),
});

export const layer = (...args: Parameters<typeof makeProviderRegistryMock>) =>
  Layer.succeed(ProviderRegistry.ProviderRegistry, makeProviderRegistryMock(...args));
