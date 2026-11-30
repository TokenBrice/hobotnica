import {
  isProviderAvailable,
  isRuntimeModeAbove,
  resolveProjectProviderInstanceEnabled,
  unconfiguredDefaultInstanceDriver,
  type EnvironmentId,
  type ModelSelection,
  type ProjectId,
  type ProviderInstanceId,
  type ServerProvider,
  type ServerSettings,
} from "@hobotnica/contracts";
import type { ProviderAdapterV2RuntimePolicy } from "@hobotnica/provider-core/server/ProviderAdapter";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import { modelSelectionsEqual, withLegacyUltracodeEffort } from "@hobotnica/shared/model";
import {
  collectLimitAccounts,
  collectLimitPools,
  resolveProviderQuotaBuckets,
  usageHeadroom,
} from "@hobotnica/shared/usageLimits";
import {
  advertisedModel,
  invalidOptionSelections,
  isAgentModePick,
  withWorkspaceModels,
} from "../provider/modelSupport.ts";

function hasNativeModePick(
  provider: ServerProvider,
  selection: ModelSelection,
  cwd: string | null,
) {
  const descriptors = [
    ...provider.models.flatMap((model) => model.capabilities?.optionDescriptors ?? []),
    ...(provider.workspaceSnapshots?.find((snapshot) => snapshot.cwd === cwd)?.optionDescriptors ??
      []),
  ];
  return selection.options?.some((option) => isAgentModePick(option, descriptors)) ?? false;
}

export const QUOTA_SWITCH_COOLDOWN_MS = 30_000;

export function effectiveQuotaPolicy(policy: ProviderAdapterV2RuntimePolicy): string | undefined {
  if (
    policy.approvalPolicy !== undefined ||
    policy.sandboxPolicy !== undefined ||
    policy.cwd === null
  )
    return undefined;
  return JSON.stringify([
    policy.runtimeMode,
    policy.interactionMode,
    policy.cwd,
    policy.maxRuntimeMode,
    policy.workspace?.folders,
    policy.workspace?.extraRoots,
  ]);
}

export const resolveQuotaBucketKeys = Effect.fn("QuotaRoutingService.resolveBucketKeys")(function* (
  providers: readonly ServerProvider[],
) {
  return new Map(
    yield* Effect.forEach(
      resolveProviderQuotaBuckets(providers),
      ([id, bucket]) =>
        Effect.promise(
          async () =>
            [
              id,
              Hex.encode(
                new Uint8Array(
                  await globalThis.crypto.subtle.digest(
                    "SHA-256",
                    new TextEncoder().encode(bucket),
                  ),
                ),
              ),
            ] as const,
        ),
      { concurrency: "unbounded" },
    ),
  );
});

export const selectQuotaFailoverCandidates = Effect.fn("QuotaRoutingService.selectCandidates")(
  function* (input: {
    readonly sourceSelection: ModelSelection;
    readonly effectivePolicy: ProviderAdapterV2RuntimePolicy;
    readonly settings: ServerSettings;
    readonly providers: readonly ServerProvider[];
    readonly projectId: ProjectId;
    readonly purpose: "implicit-launch" | "automatic" | "manual";
    readonly visitedBuckets?: ReadonlySet<string>;
    readonly visitedSelections?: ReadonlyArray<ModelSelection>;
    readonly now: number;
    readonly runtimeModeAvailable?: (instanceId: ProviderInstanceId) => Effect.Effect<boolean>;
  }) {
    const { sourceSelection, effectivePolicy, settings, projectId, purpose, now } = input;
    const { runtimeMode, interactionMode, cwd, maxRuntimeMode } = effectivePolicy;
    const providers = withWorkspaceModels(input.providers, cwd ?? undefined);
    const byInstance = new Map(providers.map((provider) => [provider.instanceId, provider]));
    const source = byInstance.get(sourceSelection.instanceId);
    if (
      source === undefined ||
      isRuntimeModeAbove(runtimeMode, maxRuntimeMode) ||
      (purpose !== "manual" &&
        (effectivePolicy.approvalPolicy !== undefined ||
          effectivePolicy.sandboxPolicy !== undefined ||
          hasNativeModePick(source, sourceSelection, cwd)))
    )
      return [];

    const sourceModel =
      advertisedModel(source, sourceSelection.model)?.slug ?? sourceSelection.model;
    if (purpose === "implicit-launch" && usageHeadroom(source, now, sourceModel) !== "exhausted") {
      return [];
    }

    const configured = Object.hasOwn(settings.quotaFailoverChains, source.instanceId)
      ? settings.quotaFailoverChains[source.instanceId]
      : undefined;
    const legacy =
      purpose === "implicit-launch" && configured === undefined
        ? settings.fallbackModelSelection
        : null;
    if (purpose !== "manual" && settings.quotaFailoverMode === "manual" && legacy === null) {
      return [];
    }
    const chain = configured ?? (legacy === null ? [] : [legacy]);
    if (
      chain.length === 0 ||
      (input.runtimeModeAvailable && !(yield* input.runtimeModeAvailable(source.instanceId)))
    )
      return [];
    const buckets = yield* resolveQuotaBucketKeys(providers);
    const seen = new Set(input.visitedBuckets);
    const sourceBucket = buckets.get(source.instanceId);
    if (sourceBucket !== undefined) seen.add(sourceBucket);
    for (const selection of input.visitedSelections ?? []) {
      const bucket = buckets.get(selection.instanceId);
      if (bucket !== undefined) seen.add(bucket);
    }
    const candidates: Array<{
      selection: ModelSelection;
      bucket: string;
      sourceBucket: string | undefined;
      quota: "available" | "unknown";
    }> = [];

    const configuredDriver = (instanceId: ProviderInstanceId) =>
      Object.hasOwn(settings.providerInstances, instanceId)
        ? settings.providerInstances[instanceId]?.driver
        : unconfiguredDefaultInstanceDriver(instanceId);

    for (const candidate of chain) {
      const { model, options } = candidate;
      const members =
        "poolId" in candidate
          ? Object.hasOwn(settings.quotaAccountPools, candidate.poolId)
            ? settings.quotaAccountPools[candidate.poolId]
            : undefined
          : [candidate.instanceId];
      if (members === undefined) continue;
      const drivers = new Set(
        members.flatMap((id) => {
          const provider = byInstance.get(id);
          return provider === undefined ? [] : [provider.driver];
        }),
      );
      if (drivers.size !== 1) continue;
      for (const instanceId of members) {
        const provider = byInstance.get(instanceId);
        const bucket = buckets.get(instanceId);
        const driver = configuredDriver(instanceId);
        if (
          provider === undefined ||
          (driver !== undefined && driver !== provider.driver) ||
          bucket === undefined ||
          seen.has(bucket) ||
          (settings.quotaFailoverMode === "same-driver" && provider.driver !== source.driver) ||
          !resolveProjectProviderInstanceEnabled(settings, projectId, instanceId) ||
          !isProviderAvailable(provider) ||
          !provider.installed ||
          (provider.status !== "ready" && provider.status !== "warning") ||
          provider.auth.status !== "authenticated" ||
          !provider.supportedRuntimeModes?.includes(runtimeMode) ||
          (interactionMode === "plan" && provider.showInteractionModeToggle !== true)
        )
          continue;

        const workspace = provider.workspaceSnapshots?.find((snapshot) => snapshot.cwd === cwd);
        if (workspace?.modelsPending) continue;
        const targetModel = advertisedModel(provider, model);
        if (targetModel === undefined) continue;
        const descriptors = targetModel.capabilities?.optionDescriptors?.length
          ? targetModel.capabilities.optionDescriptors
          : (workspace?.optionDescriptors ?? []);
        const normalized = withLegacyUltracodeEffort(descriptors, options);
        if (normalized && invalidOptionSelections(normalized, descriptors).length > 0) continue;
        const selection = {
          instanceId,
          model,
          ...(normalized === undefined ? {} : { options: normalized }),
        };
        if (
          hasNativeModePick(provider, selection, cwd) ||
          input.visitedSelections?.some((previous) => modelSelectionsEqual(previous, selection))
        )
          continue;

        const quota = usageHeadroom(provider, now, targetModel.slug);
        if (quota === "exhausted" || (quota === "unknown" && purpose !== "manual")) continue;
        if (input.runtimeModeAvailable && !(yield* input.runtimeModeAvailable(instanceId)))
          continue;
        candidates.push({ selection, bucket, sourceBucket, quota });
        seen.add(bucket);
      }
    }
    return candidates;
  },
);

export const getQuotaPoolAggregates = Effect.fn("QuotaRoutingService.getPoolAggregates")(function* (
  providers: Effect.Effect<readonly ServerProvider[]>,
  environmentId: Effect.Effect<EnvironmentId>,
) {
  const accounts = collectLimitAccounts(
    new Map([
      [
        yield* environmentId,
        {
          entry: { target: { label: "This server" } },
          serverConfig: { providers: yield* providers },
        },
      ],
    ]),
  );
  return collectLimitPools(accounts, yield* Clock.currentTimeMillis).map(
    ({ driver, accounts, windows }) => ({
      driver,
      reportingAccounts: accounts.map(
        (account) => account.displayName ?? account.email ?? account.key,
      ),
      windows: windows.map(({ id, label, remainingPercent, resets }) => ({
        id,
        label,
        remainingPercent,
        nextResetAt: resets[0]?.at ?? null,
      })),
    }),
  );
});
