import type {
  WireProviderAuthState,
  WireProviderStatus,
  WireServerRefreshProvidersInput,
  WireServerSettings,
  WireServerTheme,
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

interface PendingFavorite {
  readonly provider: string;
  readonly model: string;
  favorite: boolean;
  baselineFavorite: boolean;
  inFlightCount: number;
}

const isFavorite = (settings: WireServerSettings | null, provider: string, model: string) =>
  settings?.favorites?.some((item) => item.provider === provider && item.model === model);

/** Server config stream, settings and model favorites, and per-instance provider auth. */
export function createServerSettingsSlice(ctx: StoreContext) {
  const { set, get, storage } = ctx;
  const serverConfigStream = new ManagedRpcStream("subscribeServerConfig");
  const pendingFavoritesByKey = new Map<string, PendingFavorite>();
  const pendingFavoriteChains = new Map<string, Promise<unknown>>();
  const providerAuthWriteSeq = new Map<string, number>();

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

  const writeSettings = (settings: WireServerSettings) => {
    set((state) => {
      const serverConfig = applyServerSettings(state.serverConfig, settings);
      return { serverConfig, settings: serverConfig.settings };
    });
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
            if (pendingFavoritesByKey.size > 0 && serverConfig.settings !== null) {
              const merged = applyPendingModelFavorites(serverConfig.settings);
              if (merged !== null && merged !== serverConfig.settings) {
                serverConfig = applyServerSettings(serverConfig, merged);
              }
            }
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
    const response = await ctx.call("server.refreshProviders", input);
    if (epoch !== ctx.runtime.epoch) return get().providers;
    set((state) => {
      const serverConfig = applyRefreshedProviders(state.serverConfig, response.providers);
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
      const settings = await ctx.call("server.updateSettings", input);
      writeSettings(applyPendingModelFavorites(settings) ?? settings);
      return settings;
    },

    toggleModelFavorite: async (provider, model, favorite) => {
      const key = `${provider}\0${model}`;
      const epoch = ctx.runtime.epoch;
      let entry = pendingFavoritesByKey.get(key);
      if (entry === undefined) {
        entry = {
          provider,
          model,
          favorite,
          baselineFavorite: isFavorite(get().settings, provider, model) ?? false,
          inFlightCount: 1,
        };
        pendingFavoritesByKey.set(key, entry);
      } else {
        entry.favorite = favorite;
        entry.inFlightCount += 1;
      }
      const optimistic = applyPendingModelFavorites(get().settings);
      if (optimistic !== null) writeSettings(optimistic);

      const dispatchRpc = async () => {
        if (epoch !== ctx.runtime.epoch) throw new Error("Store reset");
        return await ctx.call("server.updateSettings", {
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
        const serverSettings = await run;
        if (epoch === ctx.runtime.epoch) {
          entry.inFlightCount -= 1;
          entry.baselineFavorite = isFavorite(serverSettings, provider, model) ?? favorite;
          if (entry.inFlightCount <= 0) pendingFavoritesByKey.delete(key);
          writeSettings(applyPendingModelFavorites(serverSettings) ?? serverSettings);
        }
        return serverSettings;
      } catch (error) {
        if (epoch === ctx.runtime.epoch) {
          entry.inFlightCount -= 1;
          if (entry.inFlightCount <= 0) {
            pendingFavoritesByKey.delete(key);
            const settings = get().settings;
            if (settings !== null) {
              writeSettings({
                ...settings,
                favorites: applyOptimisticModelFavorite(
                  settings.favorites,
                  provider,
                  model,
                  entry.baselineFavorite,
                ),
              });
            }
          }
        }
        throw error;
      } finally {
        if (pendingFavoriteChains.get(key) === run) pendingFavoriteChains.delete(key);
      }
    },

    subscribeProviderAuth: (instanceId) => providerAuthPool.retain(instanceId),
    unsubscribeProviderAuth: (instanceId) => providerAuthPool.release(instanceId),

    startProviderAuth: async (input) => {
      const { authState, applied } = await runProviderAuth(input.instanceId, () =>
        ctx.call("provider.auth.start", input),
      );
      if (applied && isActiveProviderAuthPhase(authState.phase)) {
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
    applyPendingModelFavorites,
    resetSession: () => {
      providerAuthWriteSeq.clear();
      pendingFavoritesByKey.clear();
      pendingFavoriteChains.clear();
      pendingWorkspaceScans.clear();
    },
  };
}
