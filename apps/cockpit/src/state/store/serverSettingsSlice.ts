import type {
  WireProviderAuthState,
  WireProviderStatus,
  WireServerRefreshProvidersInput,
  WireServerSettings,
  WireServerTheme,
  WireWsUnaryRpcMap,
} from "@hobotnica/contracts/cockpitWireTypes";

import { ManagedRpcStream } from "../managedRpcStream.ts";
import {
  applyRefreshedProviders,
  applyServerConfigEvent,
  applyServerSettings,
  clearRecoveredModelRefreshErrors,
  type ServerConfigState,
} from "../serverConfigReducer.ts";
import { syncServerTheme } from "../themeSync.ts";
import type { StoreContext } from "./context.ts";
import { KeyedRpcStreamPool } from "./keyedRpcStreamPool.ts";
import { applyOptimisticModelFavorite, isActiveProviderAuthPhase } from "./storeHelpers.ts";
import type { CockpitStoreState } from "./types.ts";

type ServerSettingsActionKeys =
  | "refreshProviders"
  | "updateSettings"
  | "toggleModelFavorite"
  | "subscribeProviderAuth"
  | "unsubscribeProviderAuth"
  | "startProviderAuth"
  | "respondProviderAuth"
  | "cancelProviderAuth"
  | "logoutProviderAuth";

type SettingsUpdateInput = WireWsUnaryRpcMap["server.updateSettings"]["payload"];

interface PendingFavorite {
  readonly provider: string;
  readonly model: string;
  favorite: boolean;
  inFlightCount: number;
}

const isFavorite = (settings: WireServerSettings, provider: string, model: string) =>
  settings.favorites?.some((item) => item.provider === provider && item.model === model);

/** Holds a NUL, so a favorite never collides with a settings key. */
const favoriteKey = (provider: string, model: string) => `${provider}\0${model}`;

/** Settings keys and favorites whose value differs between two server states. */
function changedSettings(
  before: WireServerSettings | null,
  after: WireServerSettings,
): ReadonlyArray<string> {
  const previous = (before ?? {}) as Readonly<Record<string, unknown>>;
  const next = after as unknown as Readonly<Record<string, unknown>>;
  const keys = [...new Set([...Object.keys(previous), ...Object.keys(next)])].filter(
    (key) => key !== "favorites" && JSON.stringify(previous[key]) !== JSON.stringify(next[key]),
  );
  const favoritesOf = (settings: WireServerSettings | null) =>
    new Set(settings?.favorites?.map((item) => favoriteKey(item.provider, item.model)));
  const held = favoritesOf(before);
  const reported = favoritesOf(after);
  return [
    ...keys,
    ...[...held].filter((key) => !reported.has(key)),
    ...[...reported].filter((key) => !held.has(key)),
  ];
}

/** Server config stream, settings and model favorites, and per-instance provider auth. */
export function createServerSettingsSlice(ctx: StoreContext) {
  const { set, get, storage } = ctx;
  const serverConfigStream = new ManagedRpcStream("subscribeServerConfig");
  const pendingFavoritesByKey = new Map<string, PendingFavorite>();
  const pendingFavoriteChains = new Map<string, Promise<unknown>>();
  /** What the server last reported, without the optimistic favorites shown in `settings`. */
  let serverSettings: WireServerSettings | null = null;
  // One clock orders requests by when they left and stream frames by when they arrived.
  let settingsClock = 0;
  let settingsSyncedAt = 0;
  const settingChangedAt = new Map<string, number>();
  const providerAuthWriteSeq = new Map<string, number>();
  let streamedProvidersRevision = 0;

  const pendingWorkspaceScans = new Map<string, Promise<ReadonlyArray<WireProviderStatus>>>();

  const writeProviderAuth = (instanceId: string, authState: WireProviderAuthState) => {
    set((state) => ({
      providerAuthByInstanceId: { ...state.providerAuthByInstanceId, [instanceId]: authState },
    }));
  };

  const nextProviderAuthSeq = (instanceId: string): number => {
    const next = (providerAuthWriteSeq.get(instanceId) ?? 0) + 1;
    providerAuthWriteSeq.set(instanceId, next);
    return next;
  };

  const providerAuthPool = new KeyedRpcStreamPool<"provider.auth.subscribe", number>({
    tag: "provider.auth.subscribe",
    getClient: () => ctx.runtime.rpcClient,
    payload: (instanceId) => ({ instanceId }),
    replaceLive: false,
    keepDesiredOnError: true,
    dropDesiredOnEnd: false,
    onReportableError: (error) => ctx.reportError(error.message),
    handlers: (instanceId) => ({
      onValue: (authState) => {
        nextProviderAuthSeq(instanceId);
        writeProviderAuth(instanceId, authState);
      },
    }),
  });

  const applyPendingModelFavorites = (
    settings: WireServerSettings | null,
  ): WireServerSettings | null => {
    if (settings === null || pendingFavoritesByKey.size === 0) return settings;
    let favorites = settings.favorites;
    for (const entry of pendingFavoritesByKey.values()) {
      favorites = applyOptimisticModelFavorite(
        favorites,
        entry.provider,
        entry.model,
        entry.favorite,
      );
    }
    return favorites === settings.favorites ? settings : { ...settings, favorites };
  };

  /** Shows the server's settings with the favorites still being saved on top. */
  const showSettings = () => {
    const settings = applyPendingModelFavorites(serverSettings);
    if (settings === null || settings === get().settings) return;
    set((state) => {
      const serverConfig = applyServerSettings(state.serverConfig, settings);
      return { serverConfig, settings: serverConfig.settings };
    });
  };

  const acceptServerSettings = (settings: WireServerSettings | null, at: number) => {
    if (settings !== null) {
      for (const key of changedSettings(serverSettings, settings)) settingChangedAt.set(key, at);
    }
    serverSettings = settings;
    settingsSyncedAt = at;
  };

  /**
   * A reply that a stream frame or a later request's reply overtook may predate what is shown. It
   * still settles what its own patch named, unless that key or favorite has changed since it left.
   */
  const acceptSettingsReply = (
    reply: WireServerSettings,
    patch: SettingsUpdateInput["patch"],
    sentAt: number,
  ) => {
    const isUnchangedSince = (key: string) => (settingChangedAt.get(key) ?? 0) <= sentAt;
    const favoritePatches = (patch.setModelFavorites ?? []).filter(({ provider, model }) =>
      isUnchangedSince(favoriteKey(provider, model)),
    );
    const patchedKeys = Object.keys(patch).filter(
      (key) => key !== "favorites" && isUnchangedSince(key),
    );
    if (serverSettings === null || sentAt > settingsSyncedAt) {
      acceptServerSettings(reply, sentAt);
    } else {
      let favorites = serverSettings.favorites;
      for (const { provider, model, favorite } of favoritePatches) {
        const settled = isFavorite(reply, provider, model) ?? favorite;
        favorites = applyOptimisticModelFavorite(favorites, provider, model, settled);
      }
      const settled = Object.entries(reply).filter(([key]) => patchedKeys.includes(key));
      serverSettings = { ...serverSettings, ...Object.fromEntries(settled), favorites };
    }
    // A saved value equal to the previous one still outranks replies to earlier requests.
    for (const key of patchedKeys) settingChangedAt.set(key, sentAt);
    for (const { provider, model } of favoritePatches) {
      settingChangedAt.set(favoriteKey(provider, model), sentAt);
    }
  };

  const requestSettings = async (input: SettingsUpdateInput) => {
    const epoch = ctx.runtime.epoch;
    const sentAt = ++settingsClock;
    const settings = await ctx.call("server.updateSettings", input);
    // Written before returning: the caller resumes in a later microtask, maybe after a reset.
    if (epoch === ctx.runtime.epoch) {
      acceptSettingsReply(settings, input.patch, sentAt);
      showSettings();
    }
    return settings;
  };

  /** A unary auth reply lands only if no newer reply or stream frame has written since. */
  const runProviderAuth = async (
    instanceId: string,
    request: () => Promise<WireProviderAuthState>,
  ): Promise<{ readonly authState: WireProviderAuthState; readonly applied: boolean }> => {
    const epoch = ctx.runtime.epoch;
    const requestSeq = nextProviderAuthSeq(instanceId);
    const authState = await request();
    const applied =
      epoch === ctx.runtime.epoch && providerAuthWriteSeq.get(instanceId) === requestSeq;
    if (applied) writeProviderAuth(instanceId, authState);
    return { authState, applied };
  };

  const startServerConfigSubscription = () => {
    const client = ctx.connectedClient();
    if (client === null) return;
    serverConfigStream.start(
      client,
      { providerStatusDeltas: true },
      {
        onValue: (event) => {
          let nextServerTheme: WireServerTheme | undefined;
          set((state) => {
            let serverConfig: ServerConfigState = applyServerConfigEvent(state.serverConfig, event);
            if (event.type === "snapshot" || event.type === "settingsUpdated") {
              acceptServerSettings(serverConfig.settings, ++settingsClock);
              const shown = applyPendingModelFavorites(serverSettings);
              if (shown !== null && shown !== serverConfig.settings) {
                serverConfig = applyServerSettings(serverConfig, shown);
              }
            }
            if (event.type !== "settingsUpdated") streamedProvidersRevision += 1;
            const resolvedTheme =
              event.type === "snapshot" ? serverConfig.config?.theme : undefined;
            if (resolvedTheme !== undefined) nextServerTheme = resolvedTheme;
            return {
              serverConfig,
              ...(resolvedTheme !== undefined ? { serverTheme: resolvedTheme } : {}),
              ...(state.bundleBuildInfo === null && serverConfig.config?.buildInfo !== undefined
                ? { bundleBuildInfo: serverConfig.config.buildInfo }
                : {}),
              environment: serverConfig.environment,
              providers: serverConfig.providers,
              settings: serverConfig.settings,
              modelRefreshErrors: clearRecoveredModelRefreshErrors(state.modelRefreshErrors, event),
            };
          });
          if (nextServerTheme !== undefined) syncServerTheme(nextServerTheme, { storage });
        },
        onError: (error) => ctx.reportError(error.message),
      },
      startServerConfigSubscription,
    );
  };

  const refreshProviders = async (input: WireServerRefreshProvidersInput) => {
    const epoch = ctx.runtime.epoch;
    const revision = streamedProvidersRevision;
    const response = await ctx.call("server.refreshProviders", input);
    if (epoch !== ctx.runtime.epoch) return get().providers;
    set((state) => {
      const serverConfig = applyRefreshedProviders(
        state.serverConfig,
        response.providers,
        revision !== streamedProvidersRevision,
      );
      if (input.refreshModels !== true) {
        return { serverConfig, providers: serverConfig.providers };
      }
      const modelRefreshErrors: Record<string, string> =
        input.instanceId === undefined ? {} : { ...state.modelRefreshErrors };
      if (input.instanceId !== undefined) delete modelRefreshErrors[input.instanceId];
      return {
        serverConfig,
        providers: serverConfig.providers,
        modelRefreshErrors: { ...modelRefreshErrors, ...response.modelRefreshErrors },
      };
    });
    return get().providers;
  };

  const actions: Pick<CockpitStoreState, ServerSettingsActionKeys> = {
    refreshProviders: (input = {}) => {
      const { instanceId, cwd } = input;
      if (!instanceId || !cwd || input.fresh || input.refreshModels) return refreshProviders(input);
      // Several panes can ask for the same workspace before the first scan answers.
      const key = `${instanceId}\0${cwd}`;
      const pending = pendingWorkspaceScans.get(key);
      if (pending !== undefined) return pending;
      const scan = refreshProviders(input).finally(() => {
        if (pendingWorkspaceScans.get(key) === scan) pendingWorkspaceScans.delete(key);
      });
      pendingWorkspaceScans.set(key, scan);
      return scan;
    },

    updateSettings: async (input) => {
      const epoch = ctx.runtime.epoch;
      const savesRoster = input.patch.teamRosters !== undefined && get().saveRosterTarget !== null;
      if (savesRoster) set({ saveRosterSaving: true });
      try {
        return await requestSettings(input);
      } finally {
        if (savesRoster && epoch === ctx.runtime.epoch) set({ saveRosterSaving: false });
      }
    },

    toggleModelFavorite: async (provider, model, favorite) => {
      const key = favoriteKey(provider, model);
      const epoch = ctx.runtime.epoch;
      const entry = pendingFavoritesByKey.get(key) ?? {
        provider,
        model,
        favorite,
        inFlightCount: 0,
      };
      entry.favorite = favorite;
      entry.inFlightCount += 1;
      pendingFavoritesByKey.set(key, entry);
      showSettings();

      const dispatchRpc = async () => {
        if (epoch !== ctx.runtime.epoch) throw new Error("Store reset");
        return await requestSettings({
          patch: { setModelFavorites: [{ provider, model, favorite }] },
        });
      };
      const existingChain = pendingFavoriteChains.get(key);
      const run =
        existingChain === undefined
          ? dispatchRpc()
          : existingChain.catch(() => undefined).then(dispatchRpc);
      pendingFavoriteChains.set(key, run);

      try {
        return await run;
      } finally {
        if (epoch === ctx.runtime.epoch) {
          entry.inFlightCount -= 1;
          if (entry.inFlightCount <= 0) {
            pendingFavoritesByKey.delete(key);
            showSettings();
          }
        }
        if (pendingFavoriteChains.get(key) === run) pendingFavoriteChains.delete(key);
      }
    },

    subscribeProviderAuth: (instanceId) => providerAuthPool.retain(instanceId),
    unsubscribeProviderAuth: (instanceId) => providerAuthPool.release(instanceId),

    startProviderAuth: async (input) => {
      const epoch = ctx.runtime.epoch;
      const { authState, applied } = await runProviderAuth(input.instanceId, () =>
        ctx.call("provider.auth.start", input),
      );
      if (applied && epoch === ctx.runtime.epoch && isActiveProviderAuthPhase(authState.phase)) {
        providerAuthPool.attach(input.instanceId);
      }
      return authState;
    },

    respondProviderAuth: async (input) =>
      (await runProviderAuth(input.instanceId, () => ctx.call("provider.auth.respond", input)))
        .authState,

    cancelProviderAuth: async (input) =>
      (await runProviderAuth(input.instanceId, () => ctx.call("provider.auth.cancel", input)))
        .authState,

    logoutProviderAuth: async (instanceId) =>
      (await runProviderAuth(instanceId, () => ctx.call("provider.auth.logout", { instanceId })))
        .authState,
  };

  return {
    actions,
    serverConfigStream,
    providerAuthPool,
    startServerConfigSubscription,
    resetSession: () => {
      serverSettings = null;
      settingsSyncedAt = 0;
      settingChangedAt.clear();
      providerAuthWriteSeq.clear();
      pendingFavoritesByKey.clear();
      pendingFavoriteChains.clear();
      pendingWorkspaceScans.clear();
    },
  };
}
