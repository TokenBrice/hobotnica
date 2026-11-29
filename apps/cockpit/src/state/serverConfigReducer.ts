import type {
  WireEnvironmentTheme,
  WireExecutionEnvironmentDescriptor,
  WireProviderStatus,
  WireProviderStatusDelta,
  WireResolvedKeybindingRule,
  WireServerAuthDescriptor,
  WireServerConfig,
  WireServerConfigIssue,
  WireServerConfigStreamEvent,
  WireServerSettings,
  WireUsageLimitSourceSnapshot,
} from "@hobotnica/contracts/cockpitWireTypes";

export interface ServerConfigState {
  readonly config: WireServerConfig | null;
  readonly environment: WireExecutionEnvironmentDescriptor | null;
  readonly auth: WireServerAuthDescriptor | null;
  readonly providers: ReadonlyArray<WireProviderStatus>;
  readonly settings: WireServerSettings | null;
  readonly keybindings: ReadonlyArray<WireResolvedKeybindingRule>;
  readonly issues: ReadonlyArray<WireServerConfigIssue>;
  readonly environmentThemes: ReadonlyArray<WireEnvironmentTheme>;
  readonly usageLimitSources: ReadonlyArray<WireUsageLimitSourceSnapshot>;
}

export function createInitialServerConfigState(): ServerConfigState {
  return {
    config: null,
    environment: null,
    auth: null,
    providers: [],
    settings: null,
    keybindings: [],
    issues: [],
    environmentThemes: [],
    usageLimitSources: [],
  };
}

function mergeWorkspaceSnapshots(
  base: WireProviderStatus | undefined,
  incoming: Pick<WireProviderStatusDelta, "workspaceSnapshots">,
): Pick<WireProviderStatus, "workspaceSnapshots"> | Record<string, never> {
  if (incoming.workspaceSnapshots !== undefined) {
    return { workspaceSnapshots: incoming.workspaceSnapshots };
  }
  if (base?.workspaceSnapshots !== undefined) {
    return { workspaceSnapshots: base.workspaceSnapshots };
  }
  return {};
}

export function applyProviderStatusDeltas(
  previous: ReadonlyArray<WireProviderStatus>,
  deltas: ReadonlyArray<WireProviderStatusDelta>,
): ReadonlyArray<WireProviderStatus> {
  const heldByInstance = new Map<string, WireProviderStatus>();
  for (const provider of previous) {
    heldByInstance.set(provider.instanceId, provider);
  }

  return deltas.flatMap((delta) => {
    const base = heldByInstance.get(delta.instanceId);
    const models = delta.models ?? base?.models;
    const slashCommands = delta.slashCommands ?? base?.slashCommands;
    const skills = delta.skills ?? base?.skills;
    if (models === undefined || slashCommands === undefined || skills === undefined) {
      return [];
    }
    const merged: WireProviderStatus = {
      ...delta,
      models,
      slashCommands,
      skills,
      ...mergeWorkspaceSnapshots(base, delta),
    };
    return [merged];
  });
}

function mergeProviderStatusLists(
  previous: ReadonlyArray<WireProviderStatus>,
  incoming: ReadonlyArray<WireProviderStatus>,
): ReadonlyArray<WireProviderStatus> {
  const previousById = new Map(previous.map((provider) => [provider.instanceId, provider]));
  return incoming.map((provider) => {
    const base = previousById.get(provider.instanceId);
    if (base === undefined) return provider;
    return {
      ...provider,
      ...mergeWorkspaceSnapshots(base, provider),
    };
  });
}

export function applyRefreshedProviders(
  state: ServerConfigState,
  refreshed: ReadonlyArray<WireProviderStatus>,
): ServerConfigState {
  if (refreshed.length === 0) return state;
  const refreshedById = new Map(refreshed.map((provider) => [provider.instanceId, provider]));
  const updated: WireProviderStatus[] = [];
  const seen = new Set<string>();

  for (const existing of state.providers) {
    const next = refreshedById.get(existing.instanceId);
    if (next === undefined) {
      updated.push(existing);
      continue;
    }
    seen.add(existing.instanceId);
    // Cwd-only on-demand refreshes return empty machine catalogs so the config stream stays authoritative.
    const isWorkspaceOnly =
      next.workspaceSnapshots !== undefined &&
      next.models.length === 0 &&
      existing.models.length > 0;
    const mergedWorkspaces =
      next.workspaceSnapshots === undefined
        ? existing.workspaceSnapshots
        : [
            ...(existing.workspaceSnapshots ?? []).filter(
              (snapshot) =>
                !next.workspaceSnapshots!.some((incoming) => incoming.cwd === snapshot.cwd),
            ),
            ...next.workspaceSnapshots,
          ];
    updated.push({
      ...next,
      models: isWorkspaceOnly ? existing.models : next.models,
      slashCommands:
        isWorkspaceOnly && next.slashCommands.length === 0
          ? existing.slashCommands
          : next.slashCommands,
      skills: isWorkspaceOnly && next.skills.length === 0 ? existing.skills : next.skills,
      ...(mergedWorkspaces === undefined ? {} : { workspaceSnapshots: mergedWorkspaces }),
    });
  }

  for (const incoming of refreshed) {
    if (!seen.has(incoming.instanceId)) {
      updated.push(incoming);
    }
  }

  return {
    ...state,
    providers: updated,
    config: state.config === null ? null : { ...state.config, providers: updated },
  };
}

export function applyServerSettings(
  state: ServerConfigState,
  settings: WireServerSettings,
): ServerConfigState {
  return {
    ...state,
    settings,
    config: state.config === null ? null : { ...state.config, settings },
  };
}

export function clearRecoveredModelRefreshErrors(
  errors: Readonly<Record<string, string>>,
  event: WireServerConfigStreamEvent,
): Readonly<Record<string, string>> {
  const pushed: ReadonlyArray<Pick<WireProviderStatus, "instanceId" | "modelRefreshError">> =
    event.type === "snapshot"
      ? event.config.providers
      : event.type === "providerStatuses" || event.type === "providerStatusDeltas"
        ? event.payload.providers
        : [];
  let next: Record<string, string> | null = null;
  for (const provider of pushed) {
    if (provider.modelRefreshError !== undefined || !(provider.instanceId in errors)) continue;
    next ??= { ...errors };
    delete next[provider.instanceId];
  }
  return next ?? errors;
}

export function applyServerConfigEvent(
  state: ServerConfigState,
  event: WireServerConfigStreamEvent,
): ServerConfigState {
  switch (event.type) {
    case "snapshot": {
      const providers = mergeProviderStatusLists(state.providers, event.config.providers);
      const config: WireServerConfig = { ...event.config, providers };
      return {
        config,
        environment: config.environment,
        auth: config.auth,
        providers,
        settings: config.settings,
        keybindings: config.keybindings,
        issues: config.issues,
        environmentThemes: config.environmentThemes ?? [],
        usageLimitSources: config.usageLimitSources ?? [],
      };
    }
    case "settingsUpdated":
      return applyServerSettings(state, event.payload.settings);
    case "providerStatuses": {
      const providers = mergeProviderStatusLists(state.providers, event.payload.providers);
      return {
        ...state,
        providers,
        config: state.config === null ? null : { ...state.config, providers },
      };
    }
    case "providerStatusDeltas": {
      const providers = applyProviderStatusDeltas(state.providers, event.payload.providers);
      return {
        ...state,
        providers,
        config: state.config === null ? null : { ...state.config, providers },
      };
    }
    case "keybindingsUpdated":
      return {
        ...state,
        keybindings: event.payload.keybindings,
        issues: event.payload.issues,
        config:
          state.config === null
            ? null
            : {
                ...state.config,
                keybindings: event.payload.keybindings,
                issues: event.payload.issues,
              },
      };
    case "environmentThemesUpdated":
      return {
        ...state,
        environmentThemes: event.payload.themes,
        config:
          state.config === null
            ? null
            : { ...state.config, environmentThemes: event.payload.themes },
      };
    case "usageLimitSourcesUpdated":
      return {
        ...state,
        usageLimitSources: event.payload.sources,
        config:
          state.config === null
            ? null
            : { ...state.config, usageLimitSources: event.payload.sources },
      };
  }
}
