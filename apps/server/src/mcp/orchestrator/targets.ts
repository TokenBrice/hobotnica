import {
  advertisedModel,
  invalidOptionSelections,
  withWorkspaceModels,
} from "../../provider/modelSupport.ts";
import { resolveProjectScripts, setupProjectScript } from "@hobotnica/shared/projectScripts";
import { projectCommandsForAgent } from "../../workspace/TaskFolders.ts";
import { resolveRosters } from "@hobotnica/shared/rosterMatch";
import type * as ProjectFileLoader from "../../project/ProjectFileLoader.ts";
import * as NodePath from "@effect/platform-node/NodePath";
import {
  isProviderAvailable,
  type ModelSelection,
  type OrchestrationV2ThreadProjection,
  type OrchestratorMcpFailure,
  type OrchestratorMcpModelOption,
  type OrchestratorMcpTarget,
  type ProjectId,
  type ProjectScript,
  type ProviderOptionDescriptor,
  type ProviderOptionSelection,
  type RuntimeMode,
  type ServerProvider,
  type ServerProviderModel,
  type TeamRoster,
  type ThreadId,
  resolveProjectProviderInstanceEnabled,
} from "@hobotnica/contracts";
import { getProviderOptionCurrentValue, withLegacyUltracodeEffort } from "@hobotnica/shared/model";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { delegatedAdmissionLimit } from "../../orchestration-v2/DelegatedAdmission.ts";
import {
  capabilityQuotaHeadroom,
  providerQuotaBlockedUntil,
} from "../../orchestration-v2/QuotaRoutingService.ts";
import type * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import type { ProjectionUsageLimitObservation } from "../../orchestration-v2/projection/helpers.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import type * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import {
  busyCheckoutThreadsWarning,
  findBusyCheckoutThreads,
} from "../../git/sharedCheckoutGuard.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import type * as ServerSettings from "../../serverSettings.ts";
import { canActAsCaller, canWrite } from "../McpToolAccess.ts";
import { refuseAgentModePick } from "../delegatedTaskModes.ts";
import { failure } from "./access.ts";
import type { makeAccess } from "./access.ts";
import type { OrchestratorMcpServiceShape } from "../OrchestratorMcpService.ts";

interface ResolvedTarget {
  readonly modelSelection: ModelSelection;
  readonly supportedRuntimeModes: ReadonlyArray<RuntimeMode> | undefined;
}

// Providers with small official catalogs list all their current models.
const FULL_CATALOG_DRIVERS: ReadonlySet<string> = new Set([
  "codex",
  "claudeAgent",
  "grok",
  "deepseek",
]);
const LISTED_MODEL_LIMIT = 8;

function parseCapabilitySearchTerms(search: string | undefined): ReadonlyArray<string> {
  if (search === undefined) return [];
  return search
    .toLowerCase()
    .split(/[\s,;()[\]{}]+/)
    .map((token) => token.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ""))
    .filter((token) => token.length > 0);
}

function providerMatchedSearchTerms(
  providers: ReadonlyArray<{
    readonly provider: ServerProvider;
    readonly preferences:
      | { readonly hiddenModels: ReadonlyArray<string>; readonly modelOrder: ReadonlyArray<string> }
      | undefined;
  }>,
  searchTerms: ReadonlyArray<string>,
): ReadonlySet<string> {
  const matched = new Set<string>();
  for (const { provider, preferences } of providers) {
    const visible = provider.models.filter(
      (model) => model.isCustom || !preferences?.hiddenModels.includes(model.slug),
    );
    const providerText =
      `${provider.instanceId} ${provider.driver} ${provider.displayName ?? ""}`.toLowerCase();
    const providerWords = new Set([
      ...providerText.split(/\s+/),
      ...providerText.split(/[^\p{L}\p{N}]+/u),
    ]);
    for (const term of searchTerms) {
      if (
        matched.has(term) ||
        providerWords.has(term) ||
        providerText.includes(term) ||
        visible.some((model) =>
          `${model.slug} ${model.name} ${model.subProvider ?? ""}`.toLowerCase().includes(term),
        )
      ) {
        matched.add(term);
      }
    }
  }
  return matched;
}

/**
 * Lists visible models, keeping pinned models and limiting large catalogs by default.
 * Whole provider words select the provider; partial words filter models when any match.
 */
function listCapabilityModels(input: {
  readonly provider: ServerProvider;
  readonly preferences:
    | { readonly hiddenModels: ReadonlyArray<string>; readonly modelOrder: ReadonlyArray<string> }
    | undefined;
  readonly isPinned: (model: ServerProviderModel) => boolean;
  readonly searchTerms: ReadonlyArray<string>;
  readonly matchMode?: "all" | "any";
  readonly matchedTermsElsewhere?: ReadonlySet<string>;
}) {
  const rank = new Map(input.preferences?.modelOrder.map((slug, index) => [slug, index]));
  const visible = input.provider.models
    .filter((model) => model.isCustom || !input.preferences?.hiddenModels.includes(model.slug))
    .toSorted((a, b) => (rank.get(a.slug) ?? rank.size) - (rank.get(b.slug) ?? rank.size));
  const { instanceId, driver, displayName } = input.provider;
  const providerText = `${instanceId} ${driver} ${displayName ?? ""}`.toLowerCase();
  // Whole ids like "codex-work" and their parts both name the provider.
  const providerWords = new Set([
    ...providerText.split(/\s+/),
    ...providerText.split(/[^\p{L}\p{N}]+/u),
  ]);
  const modelText = (model: ServerProviderModel) =>
    `${model.slug} ${model.name} ${model.subProvider ?? ""}`.toLowerCase();
  // Part of a provider word ("agent" in "claudeAgent") names the provider unless a model matches it.
  const modelTerms = input.searchTerms.filter(
    (term) =>
      !providerWords.has(term) &&
      (!providerText.includes(term) || visible.some((model) => modelText(model).includes(term))),
  );
  const matchMode = input.matchMode ?? "all";
  if (modelTerms.length > 0) {
    const matches = visible.filter((model) => {
      const text = modelText(model);
      return matchMode === "any"
        ? modelTerms.some((term) => text.includes(term))
        : modelTerms.every((term) => text.includes(term));
    });
    if (
      matches.length > 0 ||
      matchMode !== "any" ||
      modelTerms.length === input.searchTerms.length ||
      !modelTerms.every((term) => input.matchedTermsElsewhere?.has(term) === true)
    ) {
      const listed = matches.slice(0, LISTED_MODEL_LIMIT);
      return { listed, omitted: matches.length - listed.length };
    }
  }
  const current = visible.filter((model) => !model.isLegacy);
  const shown = new Set(
    FULL_CATALOG_DRIVERS.has(input.provider.driver)
      ? current
      : current.slice(0, LISTED_MODEL_LIMIT),
  );
  const listed = visible.filter((model) => input.isPinned(model) || shown.has(model));
  return { listed, omitted: visible.length - listed.length };
}

/** Names advertised slugs to retry with: same last `/` segment first, else a short list. */
function advertisedModelsHint(models: ReadonlyArray<ServerProviderModel>, requested: string) {
  const lastSegment = (slug: string) => slug.slice(slug.lastIndexOf("/") + 1).toLowerCase();
  const wanted = lastSegment(requested);
  const close = models.filter((model) => lastSegment(model.slug) === wanted);
  if (close.length > 0) {
    return `Did you mean ${close
      .slice(0, LISTED_MODEL_LIMIT)
      .map((model) => model.slug)
      .join(", ")}?`;
  }
  const listed = models
    .toSorted((a, b) => Number(a.isLegacy ?? false) - Number(b.isLegacy ?? false))
    .slice(0, LISTED_MODEL_LIMIT);
  if (listed.length === 0) return "No visible models are advertised.";
  const omitted = models.length - listed.length;
  return `Advertised models: ${listed.map((model) => model.slug).join(", ")}${
    omitted > 0 ? ` and ${omitted} more; orchestrator_capabilities with search finds them` : ""
  }.`;
}

interface ProviderModelOffer {
  readonly provider: ServerProvider;
  readonly hiddenModels?: ReadonlyArray<string> | undefined;
}

function isHiddenProviderModel(
  model: ServerProviderModel,
  hiddenModels: ReadonlyArray<string> | undefined,
): boolean {
  return !model.isCustom && hiddenModels?.includes(model.slug) === true;
}

function otherProviderModelHint(
  otherProviders: ReadonlyArray<ProviderModelOffer>,
  requested: string,
): string | undefined {
  const matches = otherProviders.flatMap(({ provider, hiddenModels }) => {
    const match = advertisedModel(provider, requested);
    if (match === undefined || isHiddenProviderModel(match, hiddenModels)) return [];
    return [{ provider, model: match }];
  });
  if (matches.length === 0) return undefined;
  const [only] = matches;
  if (matches.length === 1 && only !== undefined) {
    const asSlug = only.model.slug === requested ? "" : ` as ${only.model.slug}`;
    return `Provider ${only.provider.instanceId} offers it${asSlug}; pass target.providerInstanceId: "${only.provider.instanceId}".`;
  }
  const list = matches
    .slice(0, LISTED_MODEL_LIMIT)
    .map(({ provider, model }) =>
      model.slug === requested ? provider.instanceId : `${provider.instanceId} (${model.slug})`,
    )
    .join(", ");
  return `Offered by providers ${list}; pass target.providerInstanceId.`;
}

/** Option ids and allowed values are all a delegating agent needs; labels are UI copy. */
function capabilityModelOption(descriptor: ProviderOptionDescriptor): OrchestratorMcpModelOption {
  const defaultValue = getProviderOptionCurrentValue(descriptor);
  return {
    id: descriptor.id,
    values:
      descriptor.type === "boolean" ? [false, true] : descriptor.options.map((choice) => choice.id),
    ...(defaultValue === undefined ? {} : { default: defaultValue }),
  };
}

/** Antigravity 1.3 IDs append the thinking level (`gemini-3.8-flash-high`); the agent still accepts them. */
function antigravitySuffixedModel(provider: ServerProvider, model: string) {
  if (provider.driver !== "antigravity" || advertisedModel(provider, model)) return;
  const separator = model.lastIndexOf("-");
  if (separator === -1) return;
  const family = model.slice(0, separator);
  const value = model.slice(separator + 1);
  const thinking = provider.models
    .find((candidate) => candidate.slug === family)
    ?.capabilities?.optionDescriptors?.find(
      (descriptor) => descriptor.type === "select" && descriptor.role === "reasoning",
    );
  if (thinking?.type === "select" && thinking.options.some((choice) => choice.id === value)) {
    return { model: family, thinking: { id: thinking.id, value } };
  }
}

const withV = (version: string) => (version.startsWith("v") ? version : `v${version}`);

/** A provider that lists no models accepts any slug. */
export const requireAdvertisedModel = Effect.fn("requireAdvertisedModel")(function* (
  provider: ServerProvider,
  model: string,
  options?: {
    readonly hiddenModels?: ReadonlyArray<string> | undefined;
    readonly otherProviders?: ReadonlyArray<ProviderModelOffer> | undefined;
  },
) {
  if (provider.models.length === 0 || advertisedModel(provider, model) !== undefined) {
    return;
  }
  const updateRequired = provider.updateRequiredModels?.find(
    (candidate) => candidate.slug === model,
  );
  const detectedVersion = provider.installedVersion ?? provider.version;
  const visibleModels =
    options?.hiddenModels === undefined || options.hiddenModels.length === 0
      ? provider.models
      : provider.models.filter(
          (candidate) => !isHiddenProviderModel(candidate, options.hiddenModels),
        );
  const otherHint =
    updateRequired !== undefined || options?.otherProviders === undefined
      ? undefined
      : otherProviderModelHint(options.otherProviders, model);
  return yield* failure(
    "model_unavailable",
    updateRequired === undefined
      ? `Model ${model} is not advertised by provider ${provider.instanceId}.${otherHint === undefined ? "" : ` ${otherHint}`} ${advertisedModelsHint(visibleModels, model)}`
      : `Model ${model} needs provider ${provider.instanceId} at ${withV(updateRequired.minVersion)} or newer, but the detected CLI is ${detectedVersion === null ? "an unknown version" : withV(detectedVersion)}. Ask the user to update it or point the provider's binary path at a newer install.`,
  );
});

function providerConstraints(
  provider: ServerProvider | undefined,
  supportsOrchestrationV2: boolean,
): ReadonlyArray<string> {
  const constraints: Array<string> = [];
  if (!supportsOrchestrationV2) {
    constraints.push("No V2 provider adapter is registered.");
  }
  if (provider === undefined) return constraints;
  if (!isProviderAvailable(provider)) {
    constraints.push(provider.unavailableReason ?? "Provider driver is unavailable.");
  }
  if (!provider.enabled) {
    constraints.push("Provider instance is disabled.");
    // Disabled snapshots contain placeholders for installation, health, and auth.
    return constraints;
  }
  if (!provider.installed) constraints.push("Provider executable is not installed.");
  if (provider.status === "error" || provider.status === "disabled") {
    constraints.push(provider.message ?? `Provider status is ${provider.status}.`);
  }
  if (provider.auth.status === "unauthenticated") {
    constraints.push("Provider is not authenticated.");
  }
  return constraints;
}

/** Older persisted selections or providers without descriptors can still hold options a model does not declare. */
function knownOptions(
  options: ReadonlyArray<ProviderOptionSelection> | undefined,
  descriptors: ReadonlyArray<ProviderOptionDescriptor> | undefined,
): ReadonlyArray<ProviderOptionSelection> | undefined {
  if (options === undefined || descriptors === undefined) return options;
  return options.filter((option) => descriptors.some((descriptor) => descriptor.id === option.id));
}

/** Validate and normalize requested options against the model's advertised option descriptors. */
export const validateModelOptions = (
  provider: ServerProvider,
  model: string,
  options: ReadonlyArray<ProviderOptionSelection> | undefined,
): Effect.Effect<ReadonlyArray<ProviderOptionSelection> | undefined, OrchestratorMcpFailure> => {
  const descriptors = advertisedModel(provider, model)?.capabilities?.optionDescriptors;
  const normalized = withLegacyUltracodeEffort(descriptors, options);
  if (normalized === undefined) return Effect.undefined;
  const invalid = invalidOptionSelections(normalized, descriptors);
  return invalid.length > 0
    ? Effect.fail(
        failure(
          "invalid_request",
          `Model ${model} on provider ${provider.instanceId} rejected options: ${invalid.join(" ")}`,
        ),
      )
    : Effect.succeed(normalized);
};

export function mergeRosterSeatTarget(
  seatTarget: TeamRoster["seats"][number]["target"],
  overrideTarget: OrchestratorMcpTarget | undefined,
  parentInstanceId: ModelSelection["instanceId"],
  providers: ReadonlyArray<ServerProvider>,
): {
  readonly target: OrchestratorMcpTarget | undefined;
  readonly inheritParentOptions: boolean;
} {
  if (overrideTarget === undefined) {
    return { target: seatTarget, inheritParentOptions: seatTarget?.options?.length !== 0 };
  }
  if (seatTarget === undefined) {
    return { target: overrideTarget, inheritParentOptions: true };
  }
  const effectiveSeatInstanceId =
    seatTarget.providerInstanceId ??
    (seatTarget.driverKind === undefined ? parentInstanceId : undefined);
  const effectiveSeatDriver =
    seatTarget.driverKind ??
    (effectiveSeatInstanceId === undefined
      ? undefined
      : providers.find((provider) => provider.instanceId === effectiveSeatInstanceId)?.driver);
  const switchedInstance =
    overrideTarget.providerInstanceId !== undefined &&
    overrideTarget.providerInstanceId !== effectiveSeatInstanceId;
  const switchedDriver =
    overrideTarget.driverKind !== undefined && overrideTarget.driverKind !== effectiveSeatDriver;
  if (switchedInstance || (switchedDriver && overrideTarget.providerInstanceId === undefined)) {
    return { target: overrideTarget, inheritParentOptions: true };
  }
  const modelChanged =
    overrideTarget.model !== undefined && overrideTarget.model !== seatTarget.model;
  const clearedBySeat =
    !modelChanged && seatTarget.options !== undefined && seatTarget.options.length === 0;
  let options: ReadonlyArray<ProviderOptionSelection> | undefined;
  if (overrideTarget.options === undefined) {
    options = modelChanged ? undefined : seatTarget.options;
  } else if (overrideTarget.options.length === 0) {
    options = [];
  } else if (!modelChanged && seatTarget.options !== undefined && seatTarget.options.length > 0) {
    const merged = new Map(seatTarget.options.map((selection) => [selection.id, selection]));
    for (const selection of overrideTarget.options) {
      merged.set(selection.id, selection);
    }
    options = [...merged.values()];
  } else {
    options = overrideTarget.options;
  }
  const providerInstanceId = overrideTarget.providerInstanceId ?? seatTarget.providerInstanceId;
  const driverKind = overrideTarget.driverKind ?? seatTarget.driverKind;
  const model = overrideTarget.model ?? seatTarget.model;
  return {
    target: {
      ...(providerInstanceId === undefined ? {} : { providerInstanceId }),
      ...(driverKind === undefined ? {} : { driverKind }),
      ...(model === undefined ? {} : { model }),
      ...(options === undefined ? {} : { options }),
    },
    inheritParentOptions: !clearedBySeat,
  };
}

export const makeTargets = (
  {
    threadManagement,
    providerRegistry,
    providerAdapters,
    projects,
    gitDriver,
    serverSettings,
    projectFiles,
  }: {
    readonly threadManagement: ThreadManagementService.ThreadManagementService["Service"];
    readonly providerRegistry: ProviderRegistry.ProviderRegistry["Service"];
    readonly providerAdapters: ProviderAdapterRegistry.ProviderAdapterRegistryV2["Service"];
    readonly projects: ProjectService.ProjectService["Service"];
    readonly gitDriver: GitVcsDriver.GitVcsDriver["Service"];
    readonly serverSettings: ServerSettings.ServerSettingsService["Service"];
    readonly projectFiles: Effect.Success<typeof ProjectFileLoader.make>;
  },
  access: ReturnType<typeof makeAccess>,
) => {
  const { loadCaller } = access;

  const projectFileFor = Effect.fn("OrchestratorMcpService.projectFileFor")(function* (
    projectId: ProjectId,
  ) {
    const project = yield* projects
      .getById(projectId)
      .pipe(Effect.orElseSucceed(() => Option.none()));
    if (Option.isNone(project)) return undefined;
    const file = Option.getOrUndefined(yield* projectFiles.load(project.value.workspaceRoot));
    return { project: project.value, file };
  });

  const rostersFor = Effect.fn("OrchestratorMcpService.rostersFor")(function* (
    projectId: ProjectId,
  ) {
    const local = (yield* serverSettings.getSettings.pipe(
      Effect.mapError(() => failure("orchestration_error", "Unable to read server settings.")),
    )).teamRosters;
    const source = yield* projectFileFor(projectId);
    return resolveRosters(local, source?.file?.teamRosters ?? []);
  });

  const loadProviders = providerRegistry.getProviders;

  /** The folder the composer's model picker scans for this thread. */
  const parentWorkspaceCwd = (parent: Pick<OrchestrationV2ThreadProjection, "thread">) =>
    parent.thread.worktreePath
      ? Effect.succeed(parent.thread.worktreePath)
      : projects.getById(parent.thread.projectId).pipe(
          Effect.map((project) =>
            Option.getOrUndefined(Option.map(project, ({ workspaceRoot }) => workspaceRoot)),
          ),
          Effect.orElseSucceed(() => undefined),
        );

  const sharedCheckoutWarnings = Effect.fn("OrchestratorMcpService.sharedCheckoutWarnings")(
    function* (parentThreadId: ThreadId, cwd: string | undefined) {
      if (cwd === undefined) return [];
      const busy = yield* findBusyCheckoutThreads(cwd, (cwd) =>
        gitDriver
          .execute({
            operation: "OrchestratorMcpService.checkoutRoot",
            cwd,
            args: ["rev-parse", "--show-toplevel"],
          })
          .pipe(Effect.map(({ stdout }) => stdout.replace(/\n$/, "") || null)),
      ).pipe(
        Effect.provide(NodePath.layer),
        Effect.provideService(ProjectService.ProjectService, projects),
        Effect.provideService(ThreadManagementService.ThreadManagementService, threadManagement),
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.succeed([]),
        ),
      );
      const others = busy.filter(({ id }) => id !== parentThreadId);
      return others.length === 0 ? [] : [busyCheckoutThreadsWarning(others)];
    },
  );

  const setupExpectation = (
    thread: OrchestrationV2ThreadProjection["thread"],
    scripts: readonly ProjectScript[],
  ) => {
    const script = setupProjectScript(scripts);
    // A `stopOnSettle` setup script is a server: the child gets no notice for it, so neither does the caller.
    if (script == null || script.stopOnSettle === true) return null;
    return {
      name: script.name,
      mode:
        projectCommandsForAgent(thread.linkOrigin, thread) !== "permitted"
          ? "skipped"
          : script.async === false
            ? "blocking"
            : "parallel",
    } as const;
  };

  /** Resolved as a launch would, so a warning matches the script that runs. */
  const worktreeSetupScript = Effect.fn("OrchestratorMcpService.worktreeSetupScript")(function* ({
    thread,
  }: Pick<OrchestrationV2ThreadProjection, "thread">) {
    const project = yield* projects
      .getById(thread.projectId)
      .pipe(Effect.orElseSucceed(() => Option.none()));
    const settings = yield* serverSettings.getSettings.pipe(Effect.option);
    if (Option.isNone(project) || Option.isNone(settings)) return null;
    return setupExpectation(thread, resolveProjectScripts(settings.value, project.value));
  });

  // An unreadable observation only drops the warning or the block, never the call.
  const loadUsageLimitObservations = Effect.fnUntraced(function* () {
    return yield* threadManagement
      .getUsageLimitObservations(yield* DateTime.now)
      .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<ProjectionUsageLimitObservation>));
  });

  const scanWorkspace = (instanceId: ServerProvider["instanceId"], cwd: string) =>
    projects
      .workspaceScanDirectory(cwd)
      .pipe(
        Effect.flatMap((scanCwd) =>
          providerRegistry.refreshWorkspaceSnapshot({ instanceId, cwd, scanCwd }),
        ),
      );

  const loadOrchestrationCapableInstanceIds = () =>
    providerAdapters.list().pipe(Effect.map((instanceIds) => new Set(instanceIds)));

  const loadAdmissionLimits = Effect.fnUntraced(function* (
    instanceIds: ReadonlyArray<ServerProvider["instanceId"]>,
  ) {
    const limits = new Map<ServerProvider["instanceId"], number>();
    yield* Effect.forEach(
      instanceIds,
      (instanceId) =>
        Effect.suspend(() => providerAdapters.get(instanceId)).pipe(
          Effect.map((adapter) => {
            limits.set(instanceId, delegatedAdmissionLimit(adapter));
          }),
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.void,
          ),
        ),
      { concurrency: "unbounded", discard: true },
    );
    return limits;
  });

  const resolveTargetRechecking = (
    input: Parameters<typeof resolveTarget>[0] & { readonly cwd: string | undefined },
  ) => {
    const instanceId =
      input.target?.providerInstanceId ??
      (input.target?.driverKind === undefined
        ? input.parent.thread.modelSelection.instanceId
        : undefined);
    const resolved = resolveTarget({
      ...input,
      providers: withWorkspaceModels(input.providers, input.cwd),
    });
    if (instanceId === undefined) return resolved;
    return resolved.pipe(
      Effect.catchIf(
        (error) => error.code === "provider_unavailable" || error.code === "model_unavailable",
        () =>
          (input.cwd === undefined
            ? providerRegistry.refreshInstance(instanceId)
            : providerRegistry
                .refreshInstance(instanceId)
                .pipe(Effect.andThen(scanWorkspace(instanceId, input.cwd)))
          ).pipe(
            Effect.flatMap((providers) =>
              resolveTarget({ ...input, providers: withWorkspaceModels(providers, input.cwd) }),
            ),
          ),
      ),
    );
  };

  const resolveTarget = Effect.fn("OrchestratorMcpService.resolveTarget")(function* (input: {
    readonly parent: Pick<OrchestrationV2ThreadProjection, "thread">;
    readonly target: OrchestratorMcpTarget | undefined;
    readonly providers: ReadonlyArray<ServerProvider>;
    readonly requireAvailableModel?: boolean;
    readonly inheritParentOptions?: boolean;
    /** Receipt replays bypass current settings because they start no work. Dispatch must reuse the checked command ID. */
    readonly skipProjectEnablementFilter?: boolean;
    /** A retry replays its accepted command; refusing it here would lose that replay. */
    readonly skipAgentModeRefusal?: boolean;
  }): Effect.fn.Return<ResolvedTarget, OrchestratorMcpFailure> {
    const requestedInstanceId = input.target?.providerInstanceId;
    const requestedDriver = input.target?.driverKind;
    const orchestrationCapableInstanceIds = yield* loadOrchestrationCapableInstanceIds();
    let instanceId = requestedInstanceId;

    if (instanceId === undefined && requestedDriver !== undefined) {
      const candidates = input.providers.filter(
        (provider) =>
          provider.driver === requestedDriver &&
          orchestrationCapableInstanceIds.has(provider.instanceId),
      );
      if (candidates.length === 0) {
        return yield* failure(
          "provider_unavailable",
          `No V2 provider adapter is registered for driver ${requestedDriver}.`,
        );
      }
      const healthyCandidates = candidates.filter(
        (candidate) => providerConstraints(candidate, true).length === 0,
      );
      const inheritedCandidate = healthyCandidates.find(
        (candidate) => candidate.instanceId === input.parent.thread.modelSelection.instanceId,
      );
      const orderedCandidates = [
        ...(inheritedCandidate === undefined ? [] : [inheritedCandidate]),
        ...healthyCandidates.filter((candidate) => candidate !== inheritedCandidate),
      ];
      for (const candidate of orderedCandidates) {
        const enabledForProject =
          input.skipProjectEnablementFilter === true ||
          (yield* threadManagement.isProviderInstanceEnabledForProject({
            projectId: input.parent.thread.projectId,
            instanceId: candidate.instanceId,
          }));
        if (enabledForProject) {
          instanceId = candidate.instanceId;
          break;
        }
      }
      if (instanceId === undefined) {
        return yield* failure(
          "provider_unavailable",
          healthyCandidates.length === 0
            ? `No available V2 provider instance for driver ${requestedDriver}.`
            : `No instance of driver ${requestedDriver} is enabled for this project.`,
        );
      }
    }
    instanceId ??= input.parent.thread.modelSelection.instanceId;

    const provider = input.providers.find((candidate) => candidate.instanceId === instanceId);
    if (provider === undefined) {
      return yield* failure(
        "provider_unavailable",
        `Provider instance ${instanceId} is not registered.`,
      );
    }
    if (requestedDriver !== undefined && provider.driver !== requestedDriver) {
      return yield* failure(
        "invalid_request",
        `Provider instance ${instanceId} uses driver ${provider.driver}, not ${requestedDriver}.`,
      );
    }
    const constraints = providerConstraints(
      provider,
      orchestrationCapableInstanceIds.has(provider.instanceId),
    );
    if (constraints.length > 0) {
      return yield* failure(
        "provider_unavailable",
        `Provider ${instanceId} cannot run a child task: ${constraints.join(" ")}`,
      );
    }

    const inheritedSelection = input.parent.thread.modelSelection;
    const requestedModel = input.target?.model;
    const antigravityTarget =
      requestedModel === undefined ? undefined : antigravitySuffixedModel(provider, requestedModel);
    const model =
      antigravityTarget?.model ??
      requestedModel ??
      (instanceId === inheritedSelection.instanceId
        ? inheritedSelection.model
        : (provider.models.find((candidate) => candidate.isDefault) ?? provider.models[0])?.slug);
    if (model === undefined) {
      return yield* failure(
        "model_unavailable",
        `Provider ${instanceId} has no model available for inheritance.`,
      );
    }
    const settings = yield* serverSettings.getSettings.pipe(
      Effect.mapError(() => failure("orchestration_error", "Unable to read server settings.")),
    );
    const hiddenModels = settings.providerModelPreferences?.[provider.instanceId]?.hiddenModels;
    const otherProviders = input.providers
      .filter(
        (candidate) =>
          candidate.instanceId !== provider.instanceId &&
          orchestrationCapableInstanceIds.has(candidate.instanceId) &&
          providerConstraints(candidate, true).length === 0 &&
          (input.skipProjectEnablementFilter === true ||
            resolveProjectProviderInstanceEnabled(
              settings,
              input.parent.thread.projectId,
              candidate.instanceId,
            )),
      )
      .map((candidate) => ({
        provider: candidate,
        hiddenModels: settings.providerModelPreferences?.[candidate.instanceId]?.hiddenModels,
      }));
    if (requestedModel !== undefined || input.requireAvailableModel === true) {
      yield* requireAdvertisedModel(provider, model, { hiddenModels, otherProviders });
    }
    const advertised = advertisedModel(provider, model);
    if (
      requestedModel !== undefined &&
      advertised !== undefined &&
      isHiddenProviderModel(advertised, hiddenModels)
    ) {
      const visibleModels = provider.models.filter(
        (candidate) => !isHiddenProviderModel(candidate, hiddenModels),
      );
      const otherHint = otherProviderModelHint(otherProviders, requestedModel);
      return yield* failure(
        "model_unavailable",
        `Model ${advertised.slug} is hidden for provider ${provider.instanceId}.${otherHint === undefined ? "" : ` ${otherHint}`} ${advertisedModelsHint(visibleModels, requestedModel)}`,
      );
    }
    const descriptors = advertised?.capabilities?.optionDescriptors;
    const requestedOptions = yield* validateModelOptions(provider, model, input.target?.options);
    if (input.skipAgentModeRefusal !== true) {
      yield* refuseAgentModePick({
        callerRuntimeMode: input.parent.thread.runtimeMode,
        picked: requestedOptions,
        descriptors: descriptors ?? [],
        held:
          instanceId === input.parent.thread.modelSelection.instanceId
            ? input.parent.thread.modelSelection.options
            : undefined,
      });
    }

    const inheritsOptions =
      input.inheritParentOptions !== false &&
      instanceId === inheritedSelection.instanceId &&
      (advertised?.slug ?? model) ===
        (advertisedModel(provider, inheritedSelection.model)?.slug ?? inheritedSelection.model);
    let options = inheritsOptions
      ? knownOptions(
          withLegacyUltracodeEffort(descriptors, inheritedSelection.options),
          descriptors,
        )
      : undefined;
    if (requestedOptions !== undefined || antigravityTarget !== undefined) {
      const selections = new Map(
        (requestedOptions?.length === 0 ? [] : (options ?? [])).map((selection) => [
          selection.id,
          selection,
        ]),
      );
      if (antigravityTarget !== undefined && requestedOptions?.length !== 0) {
        selections.set(antigravityTarget.thinking.id, antigravityTarget.thinking);
      }
      for (const selection of requestedOptions ?? []) {
        selections.set(selection.id, selection);
      }
      options = [...selections.values()];
    }
    return {
      modelSelection: { instanceId, model, ...(options === undefined ? {} : { options }) },
      supportedRuntimeModes: provider.supportedRuntimeModes,
    };
  });

  const capabilities: OrchestratorMcpServiceShape["capabilities"] = Effect.fn(
    "OrchestratorMcpService.capabilities",
  )(function* (scope, input = {}) {
    const { parent, limits } = yield* loadCaller(scope, []);
    const canDelegate = canActAsCaller(scope);
    const callerConstraints = canDelegate
      ? []
      : [
          scope.thread === undefined
            ? "Delegation requires a calling thread."
            : "This run is read-only.",
        ];
    const cwd = parent === undefined ? undefined : yield* parentWorkspaceCwd(parent);
    const machineProviders = yield* loadProviders;
    const scanAt = yield* Clock.currentTimeMillis;
    const unscanned =
      cwd === undefined
        ? []
        : machineProviders.filter(
            (provider) =>
              provider.enabled &&
              !ProviderRegistry.workspaceSnapshotReady(
                provider.workspaceSnapshots?.find((snapshot) => snapshot.cwd === cwd),
                scanAt,
              ),
          );
    if (cwd !== undefined && unscanned.length > 0) {
      yield* Effect.forEach(unscanned, (provider) => scanWorkspace(provider.instanceId, cwd), {
        concurrency: "unbounded",
        discard: true,
      });
    }
    const providers = withWorkspaceModels(
      unscanned.length > 0 ? yield* loadProviders : machineProviders,
      cwd,
    );
    const orchestrationCapableInstanceIds = yield* loadOrchestrationCapableInstanceIds();
    const settings = yield* serverSettings.getSettings.pipe(
      Effect.mapError(() => failure("orchestration_error", "Unable to read server settings.")),
    );
    const source =
      parent === undefined ? undefined : yield* projectFileFor(parent.thread.projectId);
    const projectFile = source?.file;
    const projectGuidance = projectFile?.delegationGuidance ?? "";
    const worktreeSetup =
      parent && source
        ? setupExpectation(parent.thread, resolveProjectScripts(settings, source.project))
        : null;
    const inherited = parent?.thread.modelSelection;
    const now = yield* Clock.currentTimeMillis;
    // An unreadable observation never fails the listing: blocks fall back to snapshots alone.
    const usageLimitObservations = yield* loadUsageLimitObservations();
    const searchTerms = parseCapabilitySearchTerms(input.search);
    const listForProvider = (
      provider: ServerProvider,
      matchMode: "all" | "any",
      matchedTermsElsewhere?: ReadonlySet<string>,
    ) =>
      listCapabilityModels({
        provider,
        preferences: settings.providerModelPreferences?.[provider.instanceId],
        searchTerms,
        matchMode,
        ...(matchedTermsElsewhere === undefined ? {} : { matchedTermsElsewhere }),
        isPinned: (model) =>
          model.isCustom ||
          (inherited?.instanceId === provider.instanceId && inherited.model === model.slug) ||
          (settings.favorites ?? []).some(
            (favorite) =>
              favorite.provider === provider.instanceId && favorite.model === model.slug,
          ),
      });
    let searchMatchMode: "any" | undefined;
    let providerListings = providers.map((provider) => listForProvider(provider, "all"));
    if (
      searchTerms.length > 1 &&
      providerListings.every((listing) => listing.listed.length === 0)
    ) {
      searchMatchMode = "any";
      const matchedTermsElsewhere = providerMatchedSearchTerms(
        providers.map((provider) => ({
          provider,
          preferences: settings.providerModelPreferences?.[provider.instanceId],
        })),
        searchTerms,
      );
      providerListings = providers.map((provider) =>
        listForProvider(provider, "any", matchedTermsElsewhere),
      );
    }
    const providerEligibility = providers.map((provider) => {
      // Snapshots list instances any project enables; delegate_task checks the caller's project.
      const enabledForCaller =
        parent === undefined ||
        resolveProjectProviderInstanceEnabled(
          settings,
          parent.thread.projectId,
          provider.instanceId,
        );
      const constraints = providerConstraints(
        enabledForCaller ? provider : { ...provider, enabled: false },
        orchestrationCapableInstanceIds.has(provider.instanceId),
      );
      return { enabledForCaller, constraints };
    });
    const admissionLimits = yield* loadAdmissionLimits(
      providers
        .filter((_, index) => providerEligibility[index]!.constraints.length === 0)
        .map((provider) => provider.instanceId),
    );
    return {
      parentThreadId: parent?.thread.id ?? null,
      ...(worktreeSetup === null ? {} : { worktreeSetup }),
      rosters: (parent === undefined
        ? settings.teamRosters
        : resolveRosters(settings.teamRosters, projectFile?.teamRosters ?? [])
      ).map((roster) => ({
        id: roster.id,
        name: roster.name,
        keywords: roster.keywords,
        seatCount: roster.seats.reduce((count, seat) => count + (seat.count ?? 1), 0),
        seats: roster.seats.map((seat) => ({
          count: seat.count ?? 1,
          ...(seat.target?.providerInstanceId === undefined
            ? {}
            : { providerInstanceId: seat.target.providerInstanceId }),
          ...(seat.target?.model === undefined ? {} : { model: seat.target.model }),
          ...(seat.target?.options === undefined ? {} : { options: seat.target.options }),
        })),
      })),
      inheritedProviderInstanceId: inherited?.instanceId ?? null,
      inheritedModel: inherited?.model ?? null,
      inheritedOptions:
        knownOptions(
          inherited?.options,
          providers
            .find((provider) => provider.instanceId === inherited?.instanceId)
            ?.models.find((model) => model.slug === inherited?.model)?.capabilities
            ?.optionDescriptors,
        ) ?? [],
      runtimeMode: limits.runtimeMode,
      interactionMode: limits.interactionMode,
      ...(searchMatchMode === undefined ? {} : { searchMatchMode }),
      providers: providers.map((provider, index) => {
        const { enabledForCaller, constraints } = providerEligibility[index]!;
        const maxConcurrent = admissionLimits.get(provider.instanceId);
        const { listed, omitted } = providerListings[index]!;
        const quotaBlockedUntil = providerQuotaBlockedUntil(provider, now);
        return {
          providerInstanceId: provider.instanceId,
          driverKind: provider.driver,
          displayName: provider.displayName ?? null,
          ...(quotaBlockedUntil === undefined ? {} : { quotaBlockedUntil }),
          ...(enabledForCaller
            ? capabilityQuotaHeadroom(
                provider,
                listed.map(({ slug }) => slug),
                now,
                usageLimitObservations.filter(
                  (observation) => observation.providerInstanceId === provider.instanceId,
                ),
              )
            : {}),
          models: listed.map((model) => {
            const options = model.capabilities?.optionDescriptors ?? [];
            return {
              id: model.slug,
              ...(model.name.toLowerCase() === model.slug.toLowerCase()
                ? {}
                : { label: model.name }),
              ...(options.length === 0 ? {} : { options: options.map(capabilityModelOption) }),
            };
          }),
          ...(omitted === 0 ? {} : { omittedModels: omitted }),
          ...(provider.supportedRuntimeModes === undefined ||
          provider.supportedRuntimeModes.length === 0
            ? {}
            : { runtimeModes: [...provider.supportedRuntimeModes] }),
          ...(maxConcurrent === undefined ? {} : { maxConcurrent }),
          canRunChildTask: canDelegate && constraints.length === 0,
          constraints: [...callerConstraints, ...constraints],
        };
      }),
      ...(settings.delegationGuidance === ""
        ? {}
        : { operatorGuidance: settings.delegationGuidance }),
      ...(projectGuidance === "" ? {} : { projectGuidance }),
      features: {
        appOwnedSubagents: canDelegate,
        cancellation: canDelegate,
        threadManagement: canWrite(scope),
        incrementalThreadRead: true,
      },
    };
  });

  return {
    capabilities,
    loadProviders,
    loadUsageLimitObservations,
    parentWorkspaceCwd,
    resolveTargetRechecking,
    rostersFor,
    sharedCheckoutWarnings,
    worktreeSetupScript,
  };
};
