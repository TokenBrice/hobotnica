import {
  isProviderAvailable,
  isRuntimeModeAbove,
  resolveProjectProviderInstanceEnabled,
  unconfiguredDefaultInstanceDriver,
  type ModelSelection,
  type ProjectId,
  type ProviderInstanceId,
  type ServerProvider,
  type ServerSettings,
} from "@hobotnica/contracts";
import type { ProviderAdapterV2RuntimePolicy } from "@hobotnica/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import { withLegacyUltracodeEffort } from "@hobotnica/shared/model";
import { resolveProviderQuotaBuckets, usageHeadroom } from "@hobotnica/shared/usageLimits";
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

export const selectQuotaFailoverCandidates = Effect.fn("QuotaRoutingService.selectCandidates")(
  function* (input: {
    readonly sourceSelection: ModelSelection;
    readonly effectivePolicy: ProviderAdapterV2RuntimePolicy;
    readonly settings: ServerSettings;
    readonly providers: readonly ServerProvider[];
    readonly projectId: ProjectId;
    readonly purpose: "implicit-launch" | "automatic" | "manual";
    readonly visitedBuckets?: ReadonlySet<string>;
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
      effectivePolicy.approvalPolicy !== undefined ||
      effectivePolicy.sandboxPolicy !== undefined ||
      hasNativeModePick(source, sourceSelection, cwd)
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
    const buckets = resolveProviderQuotaBuckets(providers);
    const seen = new Set(input.visitedBuckets);
    const sourceBucket = buckets.get(source.instanceId);
    if (sourceBucket !== undefined) seen.add(sourceBucket);
    const candidates: Array<{
      selection: ModelSelection;
      bucket: string;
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
        if (hasNativeModePick(provider, selection, cwd)) continue;

        const quota = usageHeadroom(provider, now, targetModel.slug);
        if (quota === "exhausted" || (quota === "unknown" && purpose !== "manual")) continue;
        if (input.runtimeModeAvailable && !(yield* input.runtimeModeAvailable(instanceId)))
          continue;
        candidates.push({ selection, bucket, quota });
        seen.add(bucket);
      }
    }
    return candidates;
  },
);
