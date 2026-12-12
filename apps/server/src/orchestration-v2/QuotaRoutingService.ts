import {
  isProviderAvailable,
  isRuntimeModeAbove,
  resolveProjectProviderInstanceEnabled,
  unconfiguredDefaultInstanceDriver,
  type EnvironmentId,
  type ModelSelection,
  type ProjectId,
  type ProviderDriverKind,
  type ProviderInstanceId,
  type ServerProvider,
  type ServerSettings,
} from "@hobotnica/contracts";
import { ProviderAdapterV2RuntimePolicy } from "@hobotnica/provider-core/server/ProviderAdapter";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import { modelSelectionsEqual, withLegacyUltracodeEffort } from "@hobotnica/shared/model";
import {
  applicableUsageWindows,
  collectLimitAccounts,
  collectLimitPools,
  resolveProviderQuotaBuckets,
  usageHeadroom,
} from "../lib/usageLimits.ts";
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

const laterIso = (left: string, right: string) =>
  Date.parse(left) >= Date.parse(right) ? left : right;

/**
 * `observed` are resets derived from failed runs (`getUsageLimitObservations`). They block a model
 * whether or not a quota snapshot lists it; a snapshot's `null` (reset unknown) still wins.
 */
export function capabilityQuotaHeadroom(
  provider: ServerProvider,
  models: ReadonlyArray<string>,
  now: number,
  observed: ReadonlyArray<{ readonly model: string; readonly limitedUntil: string }>,
) {
  const limits = provider.usageLimits;
  const currentWindows = (model?: string) =>
    limits === undefined || limits.unavailable || limits.lastProbeFailed
      ? []
      : applicableUsageWindows(provider, model).filter(
          (window) => window.resetsAt === undefined || Date.parse(window.resetsAt) > now,
        );
  const general = currentWindows();
  const remainingPercent = limits?.zeroSpendCap
    ? 0
    : general.length === 0
      ? undefined
      : Math.min(...general.map(({ usedPercent }) => 100 - usedPercent));
  const observedByModel = new Map(
    observed.map(({ model, limitedUntil }) => [model, limitedUntil] as const),
  );
  const snapshotBlocks =
    limits === undefined || limits.unavailable || limits.lastProbeFailed || limits.zeroSpendCap
      ? []
      : models.flatMap((model) => {
          const blocks = currentWindows(model).filter(
            (window) => window.usedPercent >= 100 && !general.includes(window),
          );
          if (blocks.length === 0) return [];
          const blockedUntil = blocks.some(({ resetsAt }) => resetsAt === undefined)
            ? null
            : DateTime.formatIso(
                DateTime.makeUnsafe(
                  Math.max(...blocks.map(({ resetsAt }) => Date.parse(resetsAt!))),
                ),
              );
          return [{ model, blockedUntil }];
        });
  const modelBlocks = [
    ...snapshotBlocks.map((block) => {
      const limitedUntil = observedByModel.get(block.model);
      if (limitedUntil === undefined) return block;
      observedByModel.delete(block.model);
      return {
        model: block.model,
        blockedUntil:
          block.blockedUntil === null ? null : laterIso(block.blockedUntil, limitedUntil),
      };
    }),
    ...[...observedByModel].map(([model, limitedUntil]) => ({ model, blockedUntil: limitedUntil })),
  ];
  return {
    ...(remainingPercent === undefined ? {} : { remainingPercent }),
    ...(modelBlocks.length === 0 ? {} : { modelBlocks }),
  };
}

export function providerQuotaBlockedUntil(provider: ServerProvider, now: number) {
  const limits = provider.usageLimits;
  if (!limits || limits.unavailable || limits.lastProbeFailed) return undefined;
  if (limits.zeroSpendCap) return null;
  let latestReset: number | undefined;
  for (const window of applicableUsageWindows(provider)) {
    if (window.usedPercent < 100) continue;
    if (window.resetsAt === undefined) return null;
    const reset = Date.parse(window.resetsAt);
    if (reset > now) latestReset = Math.max(reset, latestReset ?? reset);
  }
  return latestReset === undefined
    ? undefined
    : DateTime.formatIso(DateTime.makeUnsafe(latestReset));
}

function allowsQuotaRouting(policy: ProviderAdapterV2RuntimePolicy) {
  return (
    !isRuntimeModeAbove(policy.runtimeMode, policy.maxRuntimeMode) &&
    policy.approvalPolicy === undefined &&
    policy.sandboxPolicy === undefined
  );
}

function quotaCandidate(
  provider: ServerProvider,
  requested: ModelSelection,
  { runtimeMode, interactionMode, cwd }: ProviderAdapterV2RuntimePolicy,
  settings: ServerSettings,
  projectId: ProjectId,
  now: number,
) {
  const { instanceId, model, options } = requested;
  const driver = Object.hasOwn(settings.providerInstances, instanceId)
    ? settings.providerInstances[instanceId]?.driver
    : unconfiguredDefaultInstanceDriver(instanceId);
  if (
    (driver !== undefined && driver !== provider.driver) ||
    !resolveProjectProviderInstanceEnabled(settings, projectId, instanceId) ||
    !isProviderAvailable(provider) ||
    !provider.installed ||
    (provider.status !== "ready" && provider.status !== "warning") ||
    provider.auth.status !== "authenticated" ||
    !provider.supportedRuntimeModes?.includes(runtimeMode) ||
    (interactionMode === "plan" && provider.showInteractionModeToggle !== true)
  )
    return undefined;

  const workspace = provider.workspaceSnapshots?.find((snapshot) => snapshot.cwd === cwd);
  const targetModel = advertisedModel(provider, model);
  if (workspace?.modelsPending || targetModel === undefined) return undefined;
  const descriptors = targetModel.capabilities?.optionDescriptors?.length
    ? targetModel.capabilities.optionDescriptors
    : (workspace?.optionDescriptors ?? []);
  const normalized = withLegacyUltracodeEffort(descriptors, options);
  if (normalized && invalidOptionSelections(normalized, descriptors).length > 0) return undefined;
  const selection = {
    instanceId,
    model,
    ...(normalized === undefined ? {} : { options: normalized }),
  };
  if (hasNativeModePick(provider, selection, cwd)) return undefined;
  return { selection, quota: usageHeadroom(provider, now, targetModel.slug) } as const;
}

export function equivalentQuotaDrivers(
  source: ProviderDriverKind | undefined,
  target: ProviderDriverKind | undefined,
  policy: ProviderAdapterV2RuntimePolicy,
) {
  if (
    (source !== "codex" && source !== "claudeAgent") ||
    (target !== "codex" && target !== "claudeAgent")
  )
    return false;
  // Restricted modes are implemented differently across drivers.
  return (
    source === target ||
    (policy.runtimeMode === "full-access" &&
      policy.interactionMode === "default" &&
      policy.workspace === undefined)
  );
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
    readonly visitedSelections?: ReadonlyArray<ModelSelection>;
    readonly now: number;
    readonly runtimeModeAvailable?: (instanceId: ProviderInstanceId) => Effect.Effect<boolean>;
  }) {
    const { sourceSelection, effectivePolicy, settings, projectId, purpose, now } = input;
    const { cwd } = effectivePolicy;
    const providers = withWorkspaceModels(input.providers, cwd ?? undefined);
    const byInstance = new Map(providers.map((provider) => [provider.instanceId, provider]));
    const source = byInstance.get(sourceSelection.instanceId);
    if (
      source === undefined ||
      isRuntimeModeAbove(effectivePolicy.runtimeMode, effectivePolicy.maxRuntimeMode) ||
      (purpose !== "manual" &&
        (!allowsQuotaRouting(effectivePolicy) || hasNativeModePick(source, sourceSelection, cwd)))
    )
      return [];

    const sourceModel =
      advertisedModel(source, sourceSelection.model)?.slug ?? sourceSelection.model;
    const sourceWindows = applicableUsageWindows(source, sourceModel);
    if (purpose === "implicit-launch" && usageHeadroom(source, now, sourceModel) !== "exhausted") {
      return [];
    }

    // Two layers: the global chain, then the legacy fallback for implicit launches only.
    const legacy =
      purpose === "implicit-launch" && settings.quotaFailoverChain.length === 0
        ? settings.fallbackModelSelection
        : null;
    if (purpose !== "manual" && settings.quotaFailoverMode === "manual" && legacy === null) {
      return [];
    }
    const chain =
      settings.quotaFailoverChain.length > 0
        ? settings.quotaFailoverChain
        : legacy === null
          ? []
          : [legacy];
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

    for (const { instanceId, model, options } of chain) {
      const provider = byInstance.get(instanceId);
      const bucket = buckets.get(instanceId);
      if (provider === undefined || bucket === undefined) continue;
      const targetModel = advertisedModel(provider, model)?.slug ?? model;
      // A refusal can precede updated usage. A sibling sharing the same allowance
      // can still look available until the next probe.
      const sameInstanceOtherModel =
        instanceId === source.instanceId &&
        sourceWindows.some(
          (window) =>
            window.modelIds !== undefined &&
            !window.modelIds.includes(targetModel) &&
            (window.resetsAt === undefined || Date.parse(window.resetsAt) > now),
        );
      if (
        (seen.has(bucket) && !sameInstanceOtherModel) ||
        (settings.quotaFailoverMode === "same-driver" && provider.driver !== source.driver)
      )
        continue;

      const resolved = quotaCandidate(
        provider,
        { instanceId, model, ...(options === undefined ? {} : { options }) },
        effectivePolicy,
        settings,
        projectId,
        now,
      );
      if (
        resolved === undefined ||
        input.visitedSelections?.some((previous) =>
          modelSelectionsEqual(previous, resolved.selection),
        ) ||
        candidates.some((existing) => modelSelectionsEqual(existing.selection, resolved.selection))
      )
        continue;
      const { selection, quota } = resolved;
      if (
        quota === "exhausted" ||
        (quota === "unknown" && (purpose !== "manual" || sameInstanceOtherModel))
      )
        continue;
      if (input.runtimeModeAvailable && !(yield* input.runtimeModeAvailable(instanceId))) continue;
      candidates.push({ selection, bucket, sourceBucket, quota });
      if (!sameInstanceOtherModel) seen.add(bucket);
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
