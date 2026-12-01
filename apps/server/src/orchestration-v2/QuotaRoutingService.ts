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
import * as Schema from "effect/Schema";
import { modelSelectionsEqual, withLegacyUltracodeEffort } from "@hobotnica/shared/model";
import {
  applicableUsageWindows,
  collectLimitAccounts,
  collectLimitPools,
  cursorProviderBlockedUntil,
  exhaustedUsageWindow,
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

export function capabilityQuotaHeadroom(
  provider: ServerProvider,
  models: ReadonlyArray<string>,
  settings: Pick<ServerSettings, "quotaAccountPools">,
  now: number,
) {
  const poolId = Object.entries(settings.quotaAccountPools).find(([, members]) =>
    members.includes(provider.instanceId),
  )?.[0];
  const limits = provider.usageLimits;
  const currentWindows = (model?: string) =>
    limits === undefined || limits.unavailable || limits.lastProbeFailed
      ? []
      : applicableUsageWindows(provider, model).filter(
          (window) => window.resetsAt === undefined || Date.parse(window.resetsAt) > now,
        );
  const general = currentWindows();
  const cursorSplit =
    provider.driver === "cursor"
      ? general.filter(({ id }) => id === "autoPercentUsed" || id === "apiPercentUsed")
      : [];
  const remainingPercent = limits?.zeroSpendCap
    ? 0
    : cursorSplit.length > 0
      ? Math.max(...cursorSplit.map(({ usedPercent }) => 100 - usedPercent))
      : general.length === 0
        ? undefined
        : Math.min(...general.map(({ usedPercent }) => 100 - usedPercent));
  const providerBlocked = providerQuotaBlockedUntil(provider, now) !== undefined;
  const modelBlocks =
    limits === undefined || limits.unavailable || limits.lastProbeFailed || limits.zeroSpendCap
      ? []
      : provider.driver === "cursor"
        ? providerBlocked
          ? []
          : models.flatMap((model) => {
              const blocked = exhaustedUsageWindow(provider, now, model);
              if (blocked === undefined) return [];
              const blockedUntil =
                blocked.resetsAt === undefined
                  ? null
                  : DateTime.formatIso(DateTime.makeUnsafe(Date.parse(blocked.resetsAt)));
              return [{ model, blockedUntil }];
            })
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
  return {
    ...(poolId === undefined ? {} : { poolId }),
    ...(remainingPercent === undefined ? {} : { remainingPercent }),
    ...(modelBlocks.length === 0 ? {} : { modelBlocks }),
  };
}

export function providerQuotaBlockedUntil(provider: ServerProvider, now: number) {
  const limits = provider.usageLimits;
  if (!limits || limits.unavailable || limits.lastProbeFailed) return undefined;
  if (limits.zeroSpendCap) return null;
  if (provider.driver === "cursor") return cursorProviderBlockedUntil(limits.windows, now);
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

type WavePoolContext = {
  readonly settings: ServerSettings;
  readonly providers: readonly ServerProvider[];
  readonly projectId: ProjectId;
  readonly now: number;
  readonly policyFor: (
    selection: ModelSelection,
  ) => Effect.Effect<ProviderAdapterV2RuntimePolicy | undefined>;
  readonly runtimeModeAvailable: (
    instanceId: ProviderInstanceId,
    policy: ProviderAdapterV2RuntimePolicy,
  ) => Effect.Effect<boolean>;
};

const samePolicy = Schema.toEquivalence(ProviderAdapterV2RuntimePolicy);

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

export const selectWavePoolCandidates = Effect.fn("QuotaRoutingService.selectWavePoolCandidates")(
  function* (
    input: WavePoolContext & {
      readonly sourceSelection: ModelSelection;
      readonly sameDriver: boolean;
      readonly preserveSelection: boolean;
      readonly allowCrossPoolFailover?: boolean;
    },
  ) {
    const { sourceSelection, settings, projectId, now } = input;
    const routes = Object.values(settings.quotaAccountPools)
      .filter((members) => members.includes(sourceSelection.instanceId))
      .map((members) => ({ members, selection: sourceSelection, failover: false }));
    const chain = Object.hasOwn(settings.quotaFailoverChains, sourceSelection.instanceId)
      ? settings.quotaFailoverChains[sourceSelection.instanceId]
      : undefined;
    if (input.allowCrossPoolFailover !== false && settings.quotaFailoverMode !== "manual") {
      for (const entry of chain ?? []) {
        if (!("poolId" in entry) || !Object.hasOwn(settings.quotaAccountPools, entry.poolId))
          continue;
        const members = settings.quotaAccountPools[entry.poolId];
        if (members === undefined) continue;
        const selection = {
          instanceId: sourceSelection.instanceId,
          model: entry.model,
          ...(entry.options === undefined ? {} : { options: entry.options }),
        };
        if (!input.preserveSelection || modelSelectionsEqual(selection, sourceSelection))
          routes.push({ members, selection, failover: true });
      }
    }
    if (routes.length === 0) return undefined;

    const policy = yield* input.policyFor(sourceSelection);
    if (policy === undefined || !allowsQuotaRouting(policy)) return undefined;
    const providers = withWorkspaceModels(input.providers, policy.cwd ?? undefined);
    const byInstance = new Map(providers.map((provider) => [provider.instanceId, provider]));
    const source = byInstance.get(sourceSelection.instanceId);
    if (
      source === undefined ||
      !source.supportedRuntimeModes?.includes(policy.runtimeMode) ||
      hasNativeModePick(source, sourceSelection, policy.cwd) ||
      !(yield* input.runtimeModeAvailable(source.instanceId, policy))
    )
      return undefined;

    const sourceModel =
      advertisedModel(source, sourceSelection.model)?.slug ?? sourceSelection.model;
    const sourceQuota = usageHeadroom(source, now, sourceModel);
    const buckets = resolveProviderQuotaBuckets(providers);
    const spentBucket = sourceQuota === "exhausted" ? buckets.get(source.instanceId) : undefined;
    let matchedPool = false;
    for (const { members, selection, failover } of routes) {
      if (failover && sourceQuota !== "exhausted") continue;
      const drivers = new Set(members.flatMap((id) => byInstance.get(id)?.driver ?? []));
      const [driver] = drivers;
      if (
        drivers.size !== 1 ||
        driver === undefined ||
        ((input.sameDriver || settings.quotaFailoverMode !== "cross-provider") &&
          driver !== source.driver)
      )
        continue;
      matchedPool = true;
      if (!equivalentQuotaDrivers(source.driver, driver, policy)) continue;
      const seen = new Set<string>();
      const candidates: ModelSelection[] = [];
      for (const instanceId of members) {
        const provider = byInstance.get(instanceId);
        const bucket = buckets.get(instanceId);
        if (
          provider === undefined ||
          bucket === undefined ||
          seen.has(bucket) ||
          bucket === spentBucket
        )
          continue;
        const candidate = quotaCandidate(
          provider,
          { ...selection, instanceId },
          policy,
          settings,
          projectId,
          now,
        );
        if (candidate?.quota !== "available") continue;
        const targetPolicy =
          instanceId === source.instanceId ? policy : yield* input.policyFor(candidate.selection);
        if (
          targetPolicy === undefined ||
          !samePolicy(policy, targetPolicy) ||
          (instanceId !== source.instanceId &&
            !(yield* input.runtimeModeAvailable(instanceId, policy)))
        )
          continue;
        seen.add(bucket);
        candidates.push(candidate.selection);
      }
      if (candidates.length > 0) return { candidates, driver };
    }
    return matchedPool && sourceQuota === "exhausted"
      ? { candidates: [], driver: source.driver }
      : undefined;
  },
);

export const recheckWavePoolSelection = Effect.fn("QuotaRoutingService.recheckWavePoolSelection")(
  function* (
    input: WavePoolContext & {
      readonly primary: ModelSelection;
      readonly sourceSelection: ModelSelection;
      readonly alternates: readonly ModelSelection[];
      readonly driver: ProviderDriverKind | undefined;
      readonly allowCrossPoolFailover?: boolean;
    },
  ) {
    const { primary, sourceSelection, alternates, settings, projectId, now } = input;
    const sourceOnly = input.allowCrossPoolFailover === false;
    const pools = Object.values(settings.quotaAccountPools).filter((members) =>
      members.includes(sourceOnly ? sourceSelection.instanceId : primary.instanceId),
    );
    const sourcePolicy = yield* input.policyFor(sourceSelection);
    if (sourcePolicy === undefined || !allowsQuotaRouting(sourcePolicy)) return;
    const providers = withWorkspaceModels(input.providers, sourcePolicy.cwd ?? undefined);
    const source = providers.find(({ instanceId }) => instanceId === sourceSelection.instanceId);
    if (
      source === undefined ||
      !source.supportedRuntimeModes?.includes(sourcePolicy.runtimeMode) ||
      hasNativeModePick(source, sourceSelection, sourcePolicy.cwd) ||
      !(yield* input.runtimeModeAvailable(sourceSelection.instanceId, sourcePolicy))
    )
      return;
    const primaryPolicy =
      sourceOnly || modelSelectionsEqual(primary, sourceSelection)
        ? sourcePolicy
        : yield* input.policyFor(primary);
    if (primaryPolicy === undefined || !samePolicy(sourcePolicy, primaryPolicy)) return;
    for (const selection of [
      primary,
      ...alternates,
      ...(sourceOnly && pools.length > 0 ? [sourceSelection] : []),
    ]) {
      if (
        (sourceOnly || selection !== primary) &&
        !pools.some((members) => members.includes(selection.instanceId))
      )
        continue;
      const policy = modelSelectionsEqual(selection, sourceSelection)
        ? sourcePolicy
        : selection === primary && !sourceOnly
          ? primaryPolicy
          : yield* input.policyFor(selection);
      if (policy === undefined || !samePolicy(sourcePolicy, policy)) continue;
      const provider = providers.find(({ instanceId }) => instanceId === selection.instanceId);
      if (
        provider === undefined ||
        (input.driver !== undefined && provider.driver !== input.driver) ||
        !equivalentQuotaDrivers(source.driver, provider.driver, policy)
      )
        continue;
      const candidate = quotaCandidate(provider, selection, policy, settings, projectId, now);
      if (
        candidate?.quota === "available" &&
        modelSelectionsEqual(candidate.selection, selection) &&
        (yield* input.runtimeModeAvailable(selection.instanceId, policy))
      )
        return selection;
    }
  },
);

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
    if (purpose === "implicit-launch" && usageHeadroom(source, now, sourceModel) !== "exhausted") {
      return [];
    }

    const configured = Object.hasOwn(settings.quotaFailoverChains, source.instanceId)
      ? settings.quotaFailoverChains[source.instanceId]
      : settings.quotaFailoverChain.length > 0
        ? settings.quotaFailoverChain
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
        const sameInstanceOtherModel =
          provider !== undefined &&
          instanceId === source.instanceId &&
          (advertisedModel(provider, model)?.slug ?? model) !== sourceModel &&
          (provider.usageLimits?.windows.some((window) => window.modelIds !== undefined) ?? false);
        if (
          provider === undefined ||
          bucket === undefined ||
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
          candidates.some((existing) =>
            modelSelectionsEqual(existing.selection, resolved.selection),
          )
        )
          continue;
        const { selection, quota } = resolved;
        if (
          quota === "exhausted" ||
          (quota === "unknown" && (purpose !== "manual" || sameInstanceOtherModel))
        )
          continue;
        if (input.runtimeModeAvailable && !(yield* input.runtimeModeAvailable(instanceId)))
          continue;
        candidates.push({ selection, bucket, sourceBucket, quota });
        if (!sameInstanceOtherModel) seen.add(bucket);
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
