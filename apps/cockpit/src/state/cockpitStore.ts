import type {
  WireLocalAuthSessionState,
  WireOrchestrationV2OlderSettledCursor,
  WireOrchestrationV2ShellStreamItem,
  WireOrchestrationV2ThreadBoundedSnapshot,
  WireSubagentTelemetryEntry,
} from "@hobotnica/contracts/cockpitWireTypes";
import {
  CLIENT_SHELL_OPT_INS,
  CLIENT_SHELL_SUBSCRIPTION,
} from "@hobotnica/shared/orchestrationV2Transfer";
import { create } from "zustand";
import { shallow } from "zustand/shallow";

import {
  CockpitHttpError,
  bootstrapLocalAuth as defaultBootstrapLocalAuth,
  fetchAuthSession as defaultFetchAuthSession,
  fetchBoundedThreadSnapshot,
  fetchShellSnapshot as defaultFetchShellSnapshot,
  fetchThreadHistory as defaultFetchThreadHistory,
  signInWithToken as defaultSignInWithToken,
  uploadAttachmentFile as defaultUploadAttachmentFile,
} from "../wire/httpClient.ts";
import { CockpitRpcClient } from "../wire/rpcClient.ts";
import { deriveAttentionInbox } from "./attentionInbox.ts";
import { refreshClaudeVillePortraitStatus } from "./claudevillePortraitCache.ts";
import { newClientId } from "./cockpitHelpers.ts";
import { selectThreadFleet } from "./fleetReducer.ts";
import {
  MAX_PENDING_GITHOBOTNICA_DRAFTS,
  type PendingGitHobotnicaDraft,
} from "./gitHobotnicaDraft.ts";
import {
  DEFAULT_PERSISTED_UI_PREFS,
  readPersistedBoardOperatorNotes,
  readPersistedBoardSelections,
  readPersistedDrafts,
  readPersistedNavigation,
  readPersistedScrollPositions,
  readPersistedUiPrefs,
  writePersistedBoardSelections,
  writePersistedNavigation,
} from "./localPersistence.ts";
import { ManagedRpcStream } from "./managedRpcStream.ts";
import { createInitialServerConfigState } from "./serverConfigReducer.ts";
import {
  applyOlderSettledThreadsPage,
  applyShellHttpSnapshot,
  applyShellStreamItem,
  createInitialShellState,
  formatCockpitDocumentTitle,
  indexChildNeedsYouCounts,
  selectGlobalNeedsYouCount,
  selectOlderSettledCursorForScope,
  type ShellState,
} from "./shellReducer.ts";
import { createAttentionSlice } from "./store/attentionSlice.ts";
import type { StoreContext, StoreRuntime } from "./store/context.ts";
import { createDraftsSlice } from "./store/draftsSlice.ts";
import { createLaunchSlice } from "./store/launchSlice.ts";
import { createProjectsSlice } from "./store/projectsSlice.ts";
import { createRpcActions } from "./store/rpcActions.ts";
import { createServerSettingsSlice } from "./store/serverSettingsSlice.ts";
import {
  INITIAL_ATTENTION_STATE,
  INITIAL_FOCUS_NEEDS_YOU_TARGET,
  applyAutoOpenFleet,
  createInitialInspectedChildState,
  defaultGetViewportWidth,
  defaultReloadPage,
  defaultSetDocumentTitle,
  isSupportedImageMimeType,
  omitKey,
  validateCockpitUiCommand,
} from "./store/storeHelpers.ts";
import { createSubagentsSlice, resolveFocusTarget } from "./store/subagentsSlice.ts";
import { createThreadOutputsSlice } from "./store/threadOutputsSlice.ts";
import { createThreadStreamController } from "./store/threadStreamController.ts";
import type {
  CockpitStoreDependencies,
  CockpitStoreState,
  InspectedChildState,
  InspectedChildTarget,
} from "./store/types.ts";
import { createUiSlice } from "./store/uiSlice.ts";
import { applyNeuralTapeFrame } from "./neuralTape.ts";
import { applyHudIntensity, clearRootThemeTokens, syncServerTheme } from "./themeSync.ts";
import {
  applyFetchedTurnItem,
  createInitialActiveThreadState,
  selectActiveThreadState,
  type ActiveThreadState,
} from "./threadSync.ts";
import { errorMessageOf } from "./valueHelpers.ts";
import { HALF_TILE_BREAKPOINT_PX, SYNAPSE_STAGE_WITH_NAV_MIN_PX } from "./workspaceLayout.ts";

export type {
  AttentionScrollRestore,
  ChunkReloadState,
  CockpitStoreState,
  FocusNeedsYouInput,
  InspectedChildTarget,
  PendingDraftUpload,
  SelectThreadOptions,
  SettingsModalTab,
  StopWaveResult,
  SynapticLens,
} from "./store/types.ts";

/** State shared by initialization and reset. */
function createSessionResetState() {
  return {
    serverConfig: createInitialServerConfigState(),
    serverTheme: null,
    environment: null,
    providers: [],
    modelRefreshErrors: {},
    settings: null,
    commandOutputsByItemId: {},
    worktreeSetupByThreadId: {},
    subagentTelemetryByKey: {},
    neuralTapeBySeatKey: {},
    threadSubagentsByThreadId: {},
    fleetOpenByThreadId: {},
    fleetViewByThreadId: {},
    highlightedWaveId: null,
    pinnedCompareKeysByThreadId: {},
    compareSeatKeysByThreadId: {},
    compareOpen: false,
    activeLens: "synapse" as const,
    synapseNarrativeFocus: true,
    selectedWaveIdByThreadId: {},
    councilTopicKeyByThreadId: {},
    councilPicksByThreadId: {},
    runControlBarExpandedByThreadId: {},
    dismissedCompletedPlanKeyByThreadId: {},
    waveExpandedOverrideByKey: {},
    halfTileMode: "orchestrate",
    navOverlayOpen: false,
    commandPaletteOpen: false,
    runtimePopoverOpen: false,
    selectedProjectFilterId: null,
    addProjectModalOpen: false,
    settingsModalOpen: false,
    settingsModalTab: "providers",
    settingsDirty: false,
    settingsDiscardPrompt: null,
    settingsProjectRemoval: null,
    saveRosterTarget: null,
    providerAuthByInstanceId: {},
    projectClonesById: {},
    lastVisitedAtByThreadId: {},
    ...INITIAL_ATTENTION_STATE,
    focusNeedsYouNonce: 0,
    consumedFocusNeedsYouNonce: 0,
    focusNeedsYouTarget: INITIAL_FOCUS_NEEDS_YOU_TARGET,
    consumedModelPickerOpenNonce: 0,
    inspectorSteerDraftsByChildKey: {},
    prRefreshGeneration: 0,
    pendingGitHobotnicaDrafts: [],
    freshContextByThreadId: new Map(),
    draftsByThreadId: {},
    pendingUploadsByDraftKey: {},
    pendingStops: new Map(),
    stopReceipt: null,
    lastError: null,
  } satisfies Partial<CockpitStoreState>;
}

export function createCockpitStore(deps: CockpitStoreDependencies = {}) {
  const createRpcClient = deps.createRpcClient ?? ((options) => new CockpitRpcClient(options));
  const bootstrapLocalAuth = deps.bootstrapLocalAuth ?? defaultBootstrapLocalAuth;
  const fetchAuthSessionHttp = deps.fetchAuthSession ?? defaultFetchAuthSession;
  const signInWithTokenHttp = deps.signInWithToken ?? defaultSignInWithToken;
  const fetchShellSnapshotHttp = deps.fetchShellSnapshot ?? defaultFetchShellSnapshot;
  const uploadAttachmentFileHttp = deps.uploadAttachmentFile ?? defaultUploadAttachmentFile;
  const storage = deps.storage;
  const setDocumentTitle = deps.setDocumentTitle ?? defaultSetDocumentTitle;
  const getViewportWidth = deps.getViewportWidth ?? defaultGetViewportWidth;
  const reloadPage = deps.reloadPage ?? defaultReloadPage;
  const uiCommandsWindowId = newClientId("cockpit-win");

  const runtime: StoreRuntime = { epoch: 0, rpcClient: null };
  const shellStream = new ManagedRpcStream("orchestration.subscribeShell");
  const telemetryStream = new ManagedRpcStream("orchestration.subscribeSubagentTelemetry");
  const uiCommandsStream = new ManagedRpcStream("cockpit.subscribeUiCommands");
  const pullRequestsRefreshStream = new ManagedRpcStream(
    "pullRequests.subscribeLinkedThreadRefreshes",
  );
  let shellResyncInFlight: symbol | null = null;
  let knownProjectIdentitiesSequence: number | null = null;
  let unavailableThreadId: string | null = null;
  let initializeInFlight: Promise<WireLocalAuthSessionState> | null = null;
  let inspectedChildGenerationCounter = 0;
  let pendingFocus: { readonly threadId: string; readonly subagentId: string } | null = null;
  const threadSubagentsRequests = new Map<string, symbol>();

  const persistedNav = readPersistedNavigation(storage);

  return create<CockpitStoreState>((set, get) => {
    const ctx: StoreContext = {
      set,
      get,
      storage,
      runtime,
      client: () => ensureRpcClient(),
      connectedClient: () =>
        runtime.rpcClient?.connectionState === "connected" ? runtime.rpcClient : null,
      call: (tag, payload) => ensureRpcClient().callUnary(tag, payload),
      handleHttpAuthError: (error) => handleHttpAuthError(error),
      reportError: (lastError) => set({ lastError }),
      fetchThreadHistory: deps.fetchThreadHistory ?? defaultFetchThreadHistory,
      evictThreadSubagents: (cache, threadId) => {
        threadSubagentsRequests.delete(threadId);
        return omitKey(cache, threadId);
      },
    };

    // Below the inline Stage width an auto-opened Fleet pops a modal drawer, so hydration leaves
    // the thread unset and the width default keeps the compact live monitor instead.
    const autoOpenFleet = (
      fleetOpenByThreadId: CockpitStoreState["fleetOpenByThreadId"],
      threadIds: ReadonlyArray<string>,
    ) =>
      getViewportWidth() < SYNAPSE_STAGE_WITH_NAV_MIN_PX
        ? fleetOpenByThreadId
        : applyAutoOpenFleet(fleetOpenByThreadId, threadIds);
    // Subagent page loads auto-open Fleet inside their slice; its only Fleet write is that
    // auto-open, so the same width gate drops it there.
    const subagentsSet = ((
      update:
        | Partial<CockpitStoreState>
        | ((state: CockpitStoreState) => Partial<CockpitStoreState>),
    ) =>
      set((state) => {
        const next = typeof update === "function" ? update(state) : update;
        if (
          next.fleetOpenByThreadId === undefined ||
          getViewportWidth() >= SYNAPSE_STAGE_WITH_NAV_MIN_PX
        ) {
          return next;
        }
        const gated = { ...next };
        delete gated.fleetOpenByThreadId;
        return gated;
      })) as StoreContext["set"];

    const ui = createUiSlice(ctx);
    const drafts = createDraftsSlice(ctx);
    const serverSettings = createServerSettingsSlice(ctx);
    const outputs = createThreadOutputsSlice(ctx);
    const projects = createProjectsSlice(ctx, (before, ids) => forgetRemovedProjects(before, ids));
    const subagents = createSubagentsSlice(
      { ...ctx, set: subagentsSet },
      {
        requests: threadSubagentsRequests,
        reconcilePendingFocus: () => reconcilePendingFocus(),
      },
    );
    let shellReadyForLaunch = false;
    const launches = createLaunchSlice(ctx, {
      isShellReady: () => shellReadyForLaunch,
      subscribeWorktreeSetup: (threadId) => outputs.subscribeWorktreeSetup(threadId),
    });
    const attention = createAttentionSlice(ctx, {
      selectThread: (threadId) => selectThreadInternal(threadId),
      inspect: (target, clearPending) => inspectSubagentInternal(target, clearPending),
      clearPendingFocus: () => {
        pendingFocus = null;
      },
      getViewportWidth,
    });
    const { captureAttentionReturnPoint, focusRootThreadView } = attention;
    const streamPools = [
      outputs.commandOutputs,
      outputs.worktreeSetups,
      projects.projectClones,
      serverSettings.providerAuthPool,
    ];

    const allocateInspectedChildGeneration = (currentGeneration = 0): number => {
      inspectedChildGenerationCounter =
        Math.max(inspectedChildGenerationCounter, currentGeneration) + 1;
      return inspectedChildGenerationCounter;
    };

    const resetInspectedThread = (current: ActiveThreadState, threadId: string | null) => ({
      ...selectActiveThreadState(current, threadId),
      snapshotGeneration: allocateInspectedChildGeneration(current.snapshotGeneration),
    });

    const createClearedInspectedChildState = (): InspectedChildState => ({
      ...createInitialInspectedChildState(),
      activeThread: {
        ...createInitialActiveThreadState(),
        snapshotGeneration: allocateInspectedChildGeneration(
          get().inspectedChild.activeThread.snapshotGeneration,
        ),
      },
    });

    const activeThreadStream = createThreadStreamController(ctx, {
      read: (state) => state.activeThread,
      write: (_state, activeThread) => ({ activeThread }),
      owns: (state, threadId) => state.activeThread.threadId === threadId,
      reset: selectActiveThreadState,
      regenerate: (applied) => applied.snapshotGeneration,
      shouldResume: (state, threadId) =>
        state.activeThreadId === threadId && unavailableThreadId !== threadId,
      onFrames: (state, activeThread, threadId, frames) => {
        const pendingCompareKeys =
          !state.compareOpen &&
          state.activeThread.projection === null &&
          activeThread.projection !== null
            ? state.compareSeatKeysByThreadId[threadId]
            : undefined;
        const compareKeys = pendingCompareKeys?.filter((key) =>
          selectThreadFleet({ ...state, activeThread }, threadId).some(
            (agent) => agent.key === key,
          ),
        );
        return {
          fleetOpenByThreadId:
            activeThread.projection !== null && activeThread.projection.subagents.length > 0
              ? autoOpenFleet(state.fleetOpenByThreadId, [threadId])
              : state.fleetOpenByThreadId,
          lastError: frames.some(
            (frame) => frame.kind === "snapshot" || frame.kind === "synchronized",
          )
            ? null
            : state.lastError,
          ...(compareKeys === undefined
            ? {}
            : {
                compareOpen: compareKeys.length >= 2,
                compareSeatKeysByThreadId:
                  compareKeys.length >= 2 ? { [threadId]: compareKeys } : {},
                ...(compareKeys.length >= 2 ? { activeLens: "council" as const } : {}),
              }),
        };
      },
      afterFrames: () => reconcilePendingFocus(),
      onStreamError: (threadId, error, unavailable) => {
        if (!unavailable) return { lastError: error.message };
        unavailableThreadId = threadId;
        writePersistedNavigation({ activeThreadId: null }, storage);
        return {};
      },
    });

    const inspectedThreadStream = createThreadStreamController(ctx, {
      read: (state) => state.inspectedChild.activeThread,
      write: (state, activeThread) => ({
        inspectedChild: { ...state.inspectedChild, activeThread },
      }),
      owns: (state, threadId) => state.inspectedChild.target?.childThreadId === threadId,
      reset: resetInspectedThread,
      regenerate: (applied) => allocateInspectedChildGeneration(applied.snapshotGeneration),
      shouldResume: (state, threadId) =>
        state.inspectedChild.target?.childThreadId === threadId &&
        !state.inspectedChild.activeThread.unavailable,
    });

    if (typeof globalThis.window?.addEventListener === "function") {
      globalThis.window.addEventListener("pagehide", flushPersistedWorkOnPageHide);
    }

    function flushPersistedWorkOnPageHide() {
      drafts.flushPersistedDrafts();
      ui.flushPersistedBoardNotes();
    }

    function disposeCoreStreams() {
      serverSettings.serverConfigStream.dispose();
      shellStream.dispose();
      activeThreadStream.stream.dispose();
      inspectedThreadStream.stream.dispose();
      telemetryStream.dispose();
      uiCommandsStream.dispose();
      pullRequestsRefreshStream.dispose();
    }

    function teardownStreams(clearDesired: boolean) {
      disposeCoreStreams();
      shellResyncInFlight = null;
      outputs.unsubscribeAllCommandOutputs(clearDesired);
      outputs.worktreeSetups.clear(clearDesired);
      projects.projectClones.clear(clearDesired);
      serverSettings.providerAuthPool.clear(clearDesired);
    }

    let shellCursor: { base: ShellState["cursor"]; sequence: number } | null = null;
    let shellStreamError: string | null = null;
    type ThreadLink = { readonly threadId: string; readonly warm: boolean };
    let pendingThreadLink: ThreadLink | "oldest" | null = null;
    let resolvingThreadLink: ThreadLink | null = null;

    const readShellCursor = (shell: ShellState) =>
      shellCursor?.base === shell.cursor ? shellCursor.sequence : shell.cursor;

    const syncShellDerived = (shell: ShellState) => {
      indexChildNeedsYouCounts(shell.threadsById);
      const globalNeedsYouCount = selectGlobalNeedsYouCount(shell);
      setDocumentTitle(formatCockpitDocumentTitle(globalNeedsYouCount));
      return { shell, globalNeedsYouCount };
    };

    const markUnauthenticated = () => {
      syncServerTheme(null, { storage });
      set({
        ...INITIAL_ATTENTION_STATE,
        authStatus: "unauthenticated",
        connectionState: "unauthenticated",
        serverTheme: null,
      });
    };

    function handleHttpAuthError(error: unknown): boolean {
      if (!(error instanceof CockpitHttpError) || error.status !== 401) return false;
      if (runtime.rpcClient !== null) runtime.rpcClient.markUnauthenticated();
      else markUnauthenticated();
      return true;
    }

    function ensureRpcClient(): CockpitRpcClient {
      if (runtime.rpcClient !== null) return runtime.rpcClient;
      runtime.rpcClient = createRpcClient({
        checkSession: async (signal) => {
          try {
            return (await fetchAuthSessionHttp({ signal })).authenticated;
          } catch (error) {
            if (error instanceof CockpitHttpError && error.status === 401) return false;
            throw error;
          }
        },
        onStateChange: (connectionState, previousState) => {
          if (connectionState === "unauthenticated") {
            teardownStreams(false);
            runtime.rpcClient = null;
            markUnauthenticated();
            return;
          }
          set({
            connectionState,
            ...(connectionState === "connected" ? { lastError: null } : {}),
          });
          if (connectionState === "connected") {
            startCoreSubscriptions();
            if (
              previousState === "reconnecting" &&
              get().uiPrefs.showClaudeVillePortraits !== false
            ) {
              void refreshClaudeVillePortraitStatus({ force: true });
            }
          }
        },
        onDisconnect: () => {
          shellReadyForLaunch = false;
          disposeCoreStreams();
          shellResyncInFlight = null;
          knownProjectIdentitiesSequence = null;
          for (const pool of streamPools) pool.forgetHandles();
        },
        onDefect: (error) => {
          set({ lastError: error.message });
        },
      });
      return runtime.rpcClient;
    }

    const resyncShellViaHttpAndResubscribe = async () => {
      if (shellResyncInFlight !== null) return;
      const request = Symbol();
      const client = runtime.rpcClient;
      shellResyncInFlight = request;
      try {
        const response = await fetchShellSnapshotHttp(CLIENT_SHELL_OPT_INS);
        if (shellResyncInFlight !== request || runtime.rpcClient !== client) return;
        if (!("resumable" in response)) {
          knownProjectIdentitiesSequence =
            response.projectIdentities != null ? response.snapshotSequence : null;
          shellCursor = null;
          const before = get().shell;
          set((state) => syncShellDerived(applyShellHttpSnapshot(state.shell, response)));
          const { projectsById } = get().shell;
          forgetRemovedProjects(
            before,
            new Set(
              Object.keys(before.projectsById).filter((id) => !Object.hasOwn(projectsById, id)),
            ),
          );
        }
        startShellSubscription();
      } catch (error) {
        if (shellResyncInFlight !== request || runtime.rpcClient !== client) return;
        handleHttpAuthError(error);
        set({ lastError: errorMessageOf(error) });
      } finally {
        if (shellResyncInFlight === request) shellResyncInFlight = null;
      }
    };

    const startShellSubscription = () => {
      const client = ctx.connectedClient();
      if (client === null) return;
      shellReadyForLaunch = false;
      const { shell } = get();
      const cursor = readShellCursor(shell);
      const canSendKnownProjectIdentities =
        cursor !== null &&
        shell.projectIdentities !== null &&
        cursor === knownProjectIdentitiesSequence;

      const applyFrames = (frames: ReadonlyArray<WireOrchestrationV2ShellStreamItem>) => {
        const removedProjectIds = new Set<string>();
        let shellBeforeFrames = get().shell;
        set((state) => {
          const recovered = shellStreamError !== null && state.lastError === shellStreamError;
          shellStreamError = null;
          const current = state.shell;
          const currentCursor = readShellCursor(current);
          let shell =
            currentCursor === current.cursor ? current : { ...current, cursor: currentCursor };
          let threadSubagents = state.threadSubagentsByThreadId;
          shellBeforeFrames = current;
          for (const item of frames) {
            if (
              item.kind === "project.updated" ||
              item.kind === "project.removed" ||
              item.kind === "snapshot"
            ) {
              knownProjectIdentitiesSequence = null;
            }
            if (item.kind === "project.removed") removedProjectIds.add(item.projectId);
            shell = applyShellStreamItem(shell, item);
            const removedId =
              item.kind === "thread.removed" &&
              item.threadId !== state.activeThreadId &&
              item.threadId !== state.inspectedChild.target?.owningThreadId &&
              item.threadId !== state.inspectedChild.target?.childThreadId
                ? item.threadId
                : item.kind === "thread.updated" && item.thread.deletedAt !== null
                  ? item.thread.id
                  : null;
            if (removedId !== null) {
              threadSubagents = ctx.evictThreadSubagents(threadSubagents, removedId);
            }
          }
          const recoveredPatch = recovered ? { lastError: null } : {};
          if (shell === current || shallow(current, { ...shell, cursor: current.cursor })) {
            shellCursor =
              shell.cursor === null || shell.cursor === current.cursor
                ? null
                : { base: current.cursor, sequence: shell.cursor };
            return threadSubagents === state.threadSubagentsByThreadId && !recovered
              ? state
              : { threadSubagentsByThreadId: threadSubagents, ...recoveredPatch };
          }
          shellCursor = null;
          for (const projectId of Object.keys(current.projectsById)) {
            if (!Object.hasOwn(shell.projectsById, projectId)) removedProjectIds.add(projectId);
          }
          return {
            ...syncShellDerived(shell),
            threadSubagentsByThreadId: threadSubagents,
            ...recoveredPatch,
          };
        });
        forgetRemovedProjects(shellBeforeFrames, removedProjectIds);
        if (frames.some((item) => item.kind === "snapshot-required")) {
          shellReadyForLaunch = false;
          void resyncShellViaHttpAndResubscribe();
        } else if (!shellReadyForLaunch && frames.some((item) => item.kind === "synchronized")) {
          shellReadyForLaunch = true;
          void launches.replayPendingLaunches();
          void applyPendingThreadLink();
        }
      };

      shellStream.start(
        client,
        {
          ...CLIENT_SHELL_SUBSCRIPTION,
          ...(cursor !== null
            ? { afterSequence: cursor, httpSnapshotFallback: true as const }
            : {}),
          ...(canSendKnownProjectIdentities
            ? { knownProjectIdentities: shell.projectIdentities! }
            : {}),
        },
        {
          onValue: (item) => applyFrames([item]),
          onChunkBatch: applyFrames,
          onError: (error) => {
            shellReadyForLaunch = false;
            shellStreamError = error.message;
            set({ lastError: error.message });
          },
        },
        startShellSubscription,
      );
    };

    const startTelemetrySubscription = () => {
      const client = ctx.connectedClient();
      if (client === null) return;
      telemetryStream.start(
        client,
        {},
        {
          onValue: (frame) => {
            let boundChild: InspectedChildTarget | null = null;
            set((state) => {
              const neuralTapeBySeatKey = applyNeuralTapeFrame(state.neuralTapeBySeatKey, frame);
              if (frame.type === "remove") {
                const next = { ...state.subagentTelemetryByKey };
                for (const key of frame.keys) delete next[key];
                return { subagentTelemetryByKey: next, neuralTapeBySeatKey };
              }
              const nextMap: Record<string, WireSubagentTelemetryEntry> =
                frame.type === "snapshot" ? {} : { ...state.subagentTelemetryByKey };
              const autoOpenThreadIds: string[] = [];
              const currentTarget = state.inspectedChild.target;
              for (const entry of frame.entries) {
                nextMap[entry.key] = entry;
                if (entry.origin === "root") continue;
                autoOpenThreadIds.push(entry.owningThreadId);
                if (entry.parentThreadId !== null) autoOpenThreadIds.push(entry.parentThreadId);
                if (
                  currentTarget !== null &&
                  currentTarget.childThreadId === null &&
                  entry.childThreadId !== null &&
                  entry.subagentId === currentTarget.subagentId &&
                  (entry.owningThreadId === currentTarget.owningThreadId ||
                    entry.parentThreadId === currentTarget.owningThreadId)
                ) {
                  boundChild = {
                    ...currentTarget,
                    key: entry.childThreadId,
                    childThreadId: entry.childThreadId,
                    origin: entry.origin,
                  };
                }
              }
              const fleetOpenByThreadId = autoOpenFleet(
                state.fleetOpenByThreadId,
                autoOpenThreadIds,
              );
              return {
                subagentTelemetryByKey: nextMap,
                neuralTapeBySeatKey,
                ...(fleetOpenByThreadId !== state.fleetOpenByThreadId
                  ? { fleetOpenByThreadId }
                  : {}),
              };
            });
            reconcilePendingFocus();
            const bound = boundChild as InspectedChildTarget | null;
            const target = get().inspectedChild.target;
            if (
              bound !== null &&
              target?.childThreadId === null &&
              target.subagentId === bound.subagentId
            ) {
              inspectSubagentInternal(bound, false);
            }
          },
        },
        startTelemetrySubscription,
      );
    };

    const leaveInspectedChild = () => {
      ui.clearHighlightWaveTimer();
      inspectedThreadStream.stream.dispose();
      inspectedThreadStream.resetHistoryRefresh();
      subagents.invalidateNativeWork();
    };

    const refreshNativeChildWorkQuietly = () => {
      void get()
        .refreshNativeChildWork()
        .catch(() => undefined);
    };

    function inspectSubagentInternal(target: InspectedChildTarget | null, clearPending = true) {
      if (clearPending) pendingFocus = null;
      leaveInspectedChild();

      if (target === null) {
        set((state) => ({
          inspectedChild: createClearedInspectedChildState(),
          inspectorTab: "all",
          attentionScrollRestores: { timeline: state.attentionScrollRestores.timeline },
          highlightedWaveId: null,
          ...(state.halfTileMode === "inspect" ? { halfTileMode: "orchestrate" as const } : {}),
        }));
        return;
      }

      const current = get();
      const nextGeneration = allocateInspectedChildGeneration(
        current.inspectedChild.activeThread.snapshotGeneration,
      );
      const nextActiveThread: ActiveThreadState = {
        ...(target.childThreadId !== null
          ? selectActiveThreadState(current.inspectedChild.activeThread, target.childThreadId)
          : createInitialActiveThreadState()),
        snapshotGeneration: nextGeneration,
      };

      set({
        ...(current.inspectedChild.target?.subagentId !== target.subagentId
          ? {
              inspectorTab: "all" as const,
              attentionScrollRestores: { timeline: current.attentionScrollRestores.timeline },
            }
          : {}),
        inspectedChild: {
          ...createInitialInspectedChildState(),
          target,
          activeThread: nextActiveThread,
        },
        highlightedWaveId: null,
        ...(clearPending && getViewportWidth() <= HALF_TILE_BREAKPOINT_PX
          ? { halfTileMode: "inspect" as const }
          : {}),
      });

      if (target.childThreadId !== null) {
        inspectedThreadStream.subscribe(target.childThreadId, false);
      } else if (target.origin === "provider_native") {
        refreshNativeChildWorkQuietly();
      }
    }

    function reconcilePendingFocus() {
      const pending = pendingFocus;
      if (pending === null) return;
      const currentTarget = get().inspectedChild.target;
      if (
        currentTarget === null ||
        currentTarget.owningThreadId !== pending.threadId ||
        currentTarget.subagentId !== pending.subagentId
      ) {
        pendingFocus = null;
        return;
      }
      const { target, resolved } = resolveFocusTarget(
        get(),
        pending.threadId,
        pending.subagentId,
        null,
      );
      if (!resolved) return;
      pendingFocus = null;
      const changed =
        target.origin !== currentTarget.origin ||
        target.childThreadId !== currentTarget.childThreadId ||
        target.key !== currentTarget.key;
      if (changed) {
        inspectSubagentInternal(target, false);
      } else if (
        target.origin === "provider_native" &&
        target.childThreadId === null &&
        get().inspectedChild.nativeWork === null
      ) {
        refreshNativeChildWorkQuietly();
      }
    }

    /** A removed project takes its threads: drop the filter, selection, drafts and subagent caches naming them. */
    function forgetRemovedProjects(before: ShellState, projectIds: ReadonlySet<string>): void {
      if (projectIds.size === 0) return;
      const state = get();
      if (state.selectedProjectFilterId !== null && projectIds.has(state.selectedProjectFilterId)) {
        set({ selectedProjectFilterId: null });
      }
      const threadIds = new Set<string>();
      for (const threads of [before.threadsById, before.archivedThreadsById]) {
        for (const thread of Object.values(threads)) {
          if (projectIds.has(thread.projectId)) threadIds.add(thread.id);
        }
      }
      const { activeThreadId, activeThread } = state;
      // The project's threads are usually removed in earlier frames; the open projection still names it.
      const activeProjectId =
        activeThreadId === null
          ? undefined
          : (before.threadsById[activeThreadId]?.projectId ??
            before.archivedThreadsById[activeThreadId]?.projectId ??
            (activeThread.threadId === activeThreadId
              ? activeThread.projection?.thread.projectId
              : undefined));
      if (
        activeThreadId !== null &&
        activeProjectId !== undefined &&
        projectIds.has(activeProjectId)
      ) {
        threadIds.add(activeThreadId);
      }
      if (threadIds.size === 0) return;
      if (activeThreadId !== null && threadIds.has(activeThreadId)) selectThreadInternal(null);
      for (const threadId of threadIds) {
        if (Object.hasOwn(get().draftsByThreadId, threadId)) get().clearThreadDraft(threadId);
      }
      evictThreadSubagentsFor(threadIds);
    }

    function evictThreadSubagentsFor(threadIds: Iterable<string>) {
      set((current) => {
        let threadSubagentsByThreadId = current.threadSubagentsByThreadId;
        for (const threadId of threadIds) {
          threadSubagentsByThreadId = ctx.evictThreadSubagents(threadSubagentsByThreadId, threadId);
        }
        return threadSubagentsByThreadId === current.threadSubagentsByThreadId
          ? current
          : { threadSubagentsByThreadId };
      });
    }

    function selectThreadInternal(
      threadId: string | null,
      snapshot?: WireOrchestrationV2ThreadBoundedSnapshot,
      options?: { readonly keepLens?: boolean | undefined },
    ): void {
      const keepLens = options?.keepLens === true;
      const { activeThreadId: previousThreadId, activeThread } = get();
      if (
        previousThreadId === threadId &&
        activeThreadStream.stream.active &&
        (activeThread.projection !== null || activeThread.error === null)
      ) {
        if (!keepLens && get().activeLens !== "synapse") {
          set({ activeLens: "synapse", compareOpen: false, compareSeatKeysByThreadId: {} });
        } else if (keepLens) {
          const compareOpen = get().activeLens === "council" && threadId !== null;
          if (get().compareOpen !== compareOpen) set({ compareOpen });
        }
        return;
      }
      if (
        keepLens &&
        previousThreadId !== null &&
        previousThreadId !== threadId &&
        get().activeLens === "triage" &&
        get().attentionReturnPoint === null
      ) {
        // Browsing from Triage keeps a way back to the thread the user was working in.
        captureAttentionReturnPoint("synapse");
      }
      unavailableThreadId = null;
      activeThreadStream.resetHistoryRefresh();
      const switchingRootThread = previousThreadId !== threadId;
      activeThreadStream.stream.dispose();
      outputs.unsubscribeAllCommandOutputs(true);
      if (switchingRootThread) {
        pendingFocus = null;
        leaveInspectedChild();
      }
      const visitedAtIso = new Date().toISOString();
      set((state) => {
        const nextThread = selectActiveThreadState(state.activeThread, threadId);
        return {
          activeThreadId: threadId,
          ...(!keepLens
            ? { activeLens: "synapse" as const, compareOpen: false, compareSeatKeysByThreadId: {} }
            : { compareOpen: state.activeLens === "council" && threadId !== null }),
          activeThread:
            snapshot && threadId
              ? activeThreadStream.fold(nextThread, threadId, [{ kind: "snapshot", ...snapshot }])
              : nextThread,
          commandOutputsByItemId: {},
          lastVisitedAtByThreadId:
            previousThreadId === null && threadId === null
              ? state.lastVisitedAtByThreadId
              : {
                  ...state.lastVisitedAtByThreadId,
                  ...(previousThreadId === null ? {} : { [previousThreadId]: visitedAtIso }),
                  ...(threadId === null ? {} : { [threadId]: visitedAtIso }),
                },
          ...(switchingRootThread
            ? {
                inspectedChild: createClearedInspectedChildState(),
                inspectorTab: "all",
                attentionScrollRestores: {},
                compareOpen: keepLens && state.activeLens === "council" && threadId !== null,
                compareSeatKeysByThreadId: {},
                highlightedWaveId: null,
                consumedFocusNeedsYouNonce: Math.max(
                  state.consumedFocusNeedsYouNonce,
                  state.focusNeedsYouNonce,
                  state.focusNeedsYouTarget.nonce,
                ),
                focusNeedsYouTarget: INITIAL_FOCUS_NEEDS_YOU_TARGET,
                ...(state.halfTileMode === "inspect"
                  ? { halfTileMode: "orchestrate" as const }
                  : {}),
              }
            : {}),
        };
      });
      writePersistedNavigation({ activeThreadId: threadId }, storage);
      if (threadId !== null && ctx.connectedClient() !== null) {
        activeThreadStream.subscribe(threadId, snapshot !== undefined);
        if (get().shell.threadsById[threadId]?.status === "preparing") {
          outputs.subscribeWorktreeSetup(threadId);
        }
        const subagentsCache = get().threadSubagentsByThreadId[threadId];
        if (!subagentsCache?.loaded && !subagentsCache?.loading) {
          void get()
            .loadThreadSubagents(threadId, { reset: true })
            .catch(() => undefined);
        }
      }
    }

    async function applyPendingThreadLink() {
      const link = pendingThreadLink;
      if (
        link === null ||
        link === resolvingThreadLink ||
        !shellReadyForLaunch ||
        get().authStatus !== "authenticated"
      ) {
        return;
      }

      if (link === "oldest") {
        pendingThreadLink = null;
        const oldest = deriveAttentionInbox(get().shell)[0];
        if (oldest) get().jumpToAttention(oldest.destination, oldest.focus);
        return;
      }

      let snapshot: WireOrchestrationV2ThreadBoundedSnapshot | undefined;
      if (!get().shell.threadsById[link.threadId]) {
        resolvingThreadLink = link;
        try {
          snapshot = await fetchBoundedThreadSnapshot(link.threadId);
        } catch (error) {
          if (pendingThreadLink === link && handleHttpAuthError(error)) return;
        } finally {
          if (resolvingThreadLink === link) resolvingThreadLink = null;
        }
        if (pendingThreadLink !== link || !shellReadyForLaunch) return;
      }

      pendingThreadLink = null;
      const attention = deriveAttentionInbox(get().shell).find(
        (row) => row.thread.id === link.threadId && row.focus !== undefined,
      );
      const destination = attention?.destination ?? link.threadId;
      const { activeThreadId, inspectedChild, compareOpen } = get();
      if (
        link.warm &&
        (destination !== activeThreadId ||
          attention ||
          inspectedChild.target !== null ||
          compareOpen)
      ) {
        captureAttentionReturnPoint();
      }
      selectThreadInternal(destination, destination === link.threadId ? snapshot : undefined);
      set({ attentionInboxOpen: false });
      if (attention) get().requestFocusNeedsYou(attention.focus);
      else focusRootThreadView();
    }

    const applyCockpitUiCommand = (rawCommand: unknown) => {
      const command = validateCockpitUiCommand(rawCommand);
      if (command === null) return;
      if (command.type === "insertDraft") {
        const entry: PendingGitHobotnicaDraft = { ...command, id: newClientId("ghdraft") };
        set((state) => ({
          pendingGitHobotnicaDrafts: [...state.pendingGitHobotnicaDrafts, entry].slice(
            -MAX_PENDING_GITHOBOTNICA_DRAFTS,
          ),
        }));
        return;
      }
      selectThreadInternal(command.threadId);
      if (
        command.childThreadId === null &&
        (command.subagentId === null || command.subagentId === command.threadId)
      ) {
        focusRootThreadView();
        return;
      }
      set((state) => ({
        fleetOpenByThreadId: { ...state.fleetOpenByThreadId, [command.threadId]: true },
        compareOpen: false,
        compareSeatKeysByThreadId: {},
        navOverlayOpen: false,
      }));
      const { target, resolved } = resolveFocusTarget(
        get(),
        command.threadId,
        command.subagentId,
        command.childThreadId,
      );
      inspectSubagentInternal(target, true);
      if (!resolved && command.subagentId != null && command.childThreadId == null) {
        pendingFocus = { threadId: command.threadId, subagentId: command.subagentId };
      }
    };

    const windowPresence = () => ({
      windowId: uiCommandsWindowId,
      visible: globalThis.document?.visibilityState !== "hidden",
      focused: globalThis.document?.hasFocus() ?? false,
    });

    const startUiCommandsSubscription = () => {
      const client = ctx.connectedClient();
      if (client === null) return;
      uiCommandsStream.start(
        client,
        windowPresence(),
        { onValue: applyCockpitUiCommand },
        startUiCommandsSubscription,
      );
    };

    const startPullRequestsRefreshSubscription = () => {
      const client = ctx.connectedClient();
      if (client === null) return;
      pullRequestsRefreshStream.start(
        client,
        {},
        {
          onValue: () => {
            set((state) => ({ prRefreshGeneration: state.prRefreshGeneration + 1 }));
          },
        },
        startPullRequestsRefreshSubscription,
      );
    };

    function startCoreSubscriptions() {
      if (ctx.connectedClient() === null) return;

      serverSettings.startServerConfigSubscription();
      startShellSubscription();
      startTelemetrySubscription();
      startUiCommandsSubscription();
      startPullRequestsRefreshSubscription();

      const { activeThreadId, inspectedChild } = get();
      if (activeThreadId !== null && activeThreadId !== unavailableThreadId) {
        activeThreadStream.subscribe(activeThreadId, true);
        void get()
          .loadThreadSubagents(activeThreadId, { reset: true })
          .catch(() => undefined);
      }

      const inspectedTarget = inspectedChild.target;
      if (inspectedTarget !== null && !inspectedChild.activeThread.unavailable) {
        if (inspectedTarget.childThreadId !== null) {
          inspectedThreadStream.subscribe(inspectedTarget.childThreadId, true);
        } else if (inspectedTarget.origin === "provider_native") {
          refreshNativeChildWorkQuietly();
        }
      }

      for (const pool of streamPools) pool.reattachAll();
    }

    const initialActiveThreadId = persistedNav.activeThreadId;
    const pendingLaunch = launches.latestPendingLaunch();
    const persistedUiPrefs = readPersistedUiPrefs(storage);

    return {
      authStatus: "unknown",
      connectionState: "idle",
      session: null,
      ...createSessionResetState(),
      resumingTaskIds: {},
      shell: createInitialShellState(),
      globalNeedsYouCount: 0,
      activeThreadId: initialActiveThreadId,
      activeThread:
        initialActiveThreadId !== null
          ? selectActiveThreadState(createInitialActiveThreadState(), initialActiveThreadId)
          : createInitialActiveThreadState(),
      inspectedChild: createInitialInspectedChildState(),
      boardSelectionsByKey: readPersistedBoardSelections(storage),
      boardOperatorNotesByKey: readPersistedBoardOperatorNotes(storage),
      uiPrefs: persistedUiPrefs,
      hudIntensity: persistedUiPrefs.hudIntensity,
      lastVisitedAtByThreadId:
        initialActiveThreadId !== null ? { [initialActiveThreadId]: new Date().toISOString() } : {},
      draftsByThreadId: readPersistedDrafts(storage),
      pendingLaunch,
      launchingThreadId: null,
      scrollByThreadId: readPersistedScrollPositions(storage),
      bundleBuildInfo: null,
      chunkReloadRequired: null,

      ...ui.actions,
      ...drafts.actions,
      ...serverSettings.actions,
      ...outputs.actions,
      ...projects.actions,
      ...subagents.actions,
      ...launches.actions,
      ...createRpcActions(ctx),

      flushUnsavedWork: () => {
        drafts.flushPersistedDrafts();
        ui.flushPersistedBoardNotes(true);
        const boards = get().boardSelectionsByKey;
        if (Object.keys(boards).length > 0) writePersistedBoardSelections(boards, storage);
      },

      reloadUi: () => {
        get().flushUnsavedWork();
        reloadPage();
      },

      markWindowPresence: () => {
        const client = ctx.connectedClient();
        if (client === null) return;
        void client
          .callUnary("cockpit.markWindowPresence", windowPresence())
          .catch(() => undefined);
      },

      openOldestAttention: () => {
        pendingThreadLink = "oldest";
        void applyPendingThreadLink();
      },

      openThreadLink: (threadId) => {
        pendingThreadLink = { threadId, warm: true };
        void applyPendingThreadLink();
      },

      initialize: () => {
        if (initializeInFlight !== null) return initializeInFlight;
        const epoch = runtime.epoch;
        const initialize = (async () => {
          try {
            const session = await bootstrapLocalAuth();
            if (epoch !== runtime.epoch) return session;
            if (session.pendingThreadId) {
              pendingThreadLink ??= { threadId: session.pendingThreadId, warm: false };
            } else if (session.pendingAttention) {
              pendingThreadLink ??= "oldest";
            }
            set({
              session,
              authStatus: session.authenticated ? "authenticated" : "unauthenticated",
              ...(session.authenticated ? {} : { serverTheme: null }),
              lastError: null,
            });
            if (epoch !== runtime.epoch) return session;
            if (session.authenticated) ensureRpcClient().connect();
            else syncServerTheme(null, { storage });
            return session;
          } catch (error) {
            if (epoch === runtime.epoch) {
              handleHttpAuthError(error);
              set({ authStatus: "unauthenticated", lastError: errorMessageOf(error) });
            }
            throw error;
          }
        })().finally(() => {
          if (initializeInFlight === initialize) initializeInFlight = null;
        });
        initializeInFlight = initialize;
        return initialize;
      },

      signInWithToken: async (token) => {
        const result = await signInWithTokenHttp(token);
        set({
          session: result,
          authStatus: "authenticated",
          ...(Object.keys(get().draftsByThreadId).length === 0
            ? { draftsByThreadId: readPersistedDrafts(storage) }
            : {}),
          lastError: null,
        });
        ensureRpcClient().connect();
      },

      selectThread: (threadId, options) => selectThreadInternal(threadId, undefined, options),

      loadOlderHistory: activeThreadStream.loadOlderHistory,
      expandDeferredWork: activeThreadStream.expandDeferredWork,
      loadInspectedChildOlderHistory: inspectedThreadStream.loadOlderHistory,
      expandInspectedChildDeferredWork: inspectedThreadStream.expandDeferredWork,

      loadOlderSettledThreads: async (projectIds, limit = 25) => {
        const { shell } = get();
        let cursor = selectOlderSettledCursorForScope(shell, projectIds);
        if (cursor === null || shell.olderSettledLoading) return;
        const client = ensureRpcClient();
        const epoch = runtime.epoch;
        const startGeneration = shell.olderSettledGeneration;
        set((state) => ({ shell: { ...state.shell, olderSettledLoading: true } }));
        const MAX_DEDUP_SKIP_PAGES = 4;
        try {
          for (let attempt = 0; attempt < MAX_DEDUP_SKIP_PAGES; attempt += 1) {
            const page = await client.callUnary("orchestration.getOlderSettledThreads", {
              before: cursor,
              limit,
              ...(projectIds === undefined ? {} : { projectIds }),
            });
            if (epoch !== runtime.epoch) return;
            let nextCursor: WireOrchestrationV2OlderSettledCursor | null = null;
            let willContinue = false;
            set((state) => {
              if (state.shell.olderSettledGeneration !== startGeneration) {
                willContinue = false;
                return {};
              }
              const addedNew = page.threads.some(
                (thread) => !(thread.id in state.shell.threadsById),
              );
              const applied = applyOlderSettledThreadsPage(state.shell, page, limit, projectIds);
              nextCursor = selectOlderSettledCursorForScope(applied, projectIds);
              willContinue =
                !addedNew &&
                limit > 0 &&
                attempt + 1 < MAX_DEDUP_SKIP_PAGES &&
                nextCursor !== null &&
                (nextCursor.settledAt !== cursor!.settledAt ||
                  nextCursor.threadId !== cursor!.threadId);
              return syncShellDerived(
                willContinue ? { ...applied, olderSettledLoading: true } : applied,
              );
            });
            if (!willContinue || nextCursor === null) break;
            cursor = nextCursor;
          }
        } catch (error) {
          if (epoch === runtime.epoch) {
            set((state) =>
              state.shell.olderSettledGeneration === startGeneration
                ? {
                    shell: { ...state.shell, olderSettledLoading: false },
                    lastError: errorMessageOf(error),
                  }
                : {},
            );
          }
          throw error;
        }
      },

      inspectSubagent: (target) => {
        inspectSubagentInternal(target, true);
        // Inspecting a seat from any lens (Triage, Council, Constellation) lands in Synapse.
        if (target !== null && (get().activeLens !== "synapse" || get().compareOpen)) {
          set({ activeLens: "synapse", compareOpen: false, compareSeatKeysByThreadId: {} });
        }
        // The Inspector opens as a drawer at narrow widths: it never stacks over the nav overlay
        // and covers the runtime popover.
        if (target !== null && (get().navOverlayOpen || get().runtimePopoverOpen)) {
          set({ navOverlayOpen: false, runtimePopoverOpen: false });
        }
      },

      setNavOverlayOpen: (open) => {
        if (!open) {
          set({ navOverlayOpen: false });
          return;
        }
        // At half-tile widths Fleet and the Inspector are drawers, so the nav overlay hides them
        // instead of stacking a second modal: the inspection survives for Alt+4 and Fleet falls
        // back to its width default. The overlay's scrim also covers the runtime popover.
        const halfTile = getViewportWidth() <= HALF_TILE_BREAKPOINT_PX;
        set((state) => {
          const threadId = state.activeThreadId;
          return {
            navOverlayOpen: true,
            runtimePopoverOpen: false,
            ...(halfTile && state.halfTileMode === "inspect"
              ? { halfTileMode: "orchestrate" as const }
              : {}),
            ...(halfTile && threadId !== null && state.fleetOpenByThreadId[threadId] === true
              ? { fleetOpenByThreadId: omitKey(state.fleetOpenByThreadId, threadId) }
              : {}),
          };
        });
      },

      ...attention.actions,

      stopRun: async (threadId, runId, mode = "stop") => {
        const pending = get().pendingStops.get(runId);
        if (pending === "force" || pending === mode) return;
        const epoch = runtime.epoch;
        set({ pendingStops: new Map(get().pendingStops).set(runId, mode) });
        let result: Partial<CockpitStoreState>;
        try {
          if (mode === "force") {
            const { outcome } = await get().forceStopThread(threadId, runId);
            result = { stopReceipt: { threadId, runId, outcome } };
          } else {
            await get().dispatchCommand({
              type: "run.interrupt",
              commandId: newClientId("cmd"),
              threadId,
              runId,
            });
            result = { stopReceipt: { threadId, runId, outcome: "requested" } };
          }
        } catch (error) {
          result = {
            lastError: `Could not ${mode === "force" ? "force stop" : "stop"} run. ${errorMessageOf(error)}`,
          };
        }
        // A force stop can supersede an outstanding interrupt.
        if (epoch !== runtime.epoch || get().pendingStops.get(runId) !== mode) return;
        const pendingStops = new Map(get().pendingStops);
        pendingStops.delete(runId);
        set({ pendingStops, ...result });
      },

      dispatchCommand: async (command) => {
        const epoch = runtime.epoch;
        const result = await ensureRpcClient().dispatchCommandWithRetry(command);
        if (command.type === "thread.delete" && !command.onlyIfUnused && epoch === runtime.epoch) {
          get().clearThreadDraft(command.threadId);
          evictThreadSubagentsFor([command.threadId]);
        }
        return result;
      },

      uploadAttachment: async (_threadId, file) => {
        const client = ensureRpcClient();
        const mimeType = file.type || "application/octet-stream";
        const meta = { name: file.name, mimeType, sizeBytes: file.size };
        const isImage = isSupportedImageMimeType(mimeType);
        const signed = await client.callUnary(
          "attachments.createUploadUrl",
          isImage ? { type: "image", ...meta, mimeType } : { type: "file", ...meta },
        );
        try {
          await uploadAttachmentFileHttp(signed.relativeUrl, file, { contentType: mimeType });
        } catch (error) {
          if (!handleHttpAuthError(error)) {
            await client
              .callUnary("attachments.delete", { attachmentId: signed.attachmentId })
              .catch(() => undefined);
          }
          throw error;
        }
        return isImage
          ? { type: "image", id: signed.attachmentId, ...meta, mimeType }
          : { type: "file", id: signed.attachmentId, ...meta };
      },

      getTurnItem: async (threadId, itemId, revision) => {
        const client = ensureRpcClient();
        const findItem = (thread: ActiveThreadState) =>
          thread.projection?.turnItems.find((item) => item.id === itemId) ??
          thread.projection?.visibleTurnItems.find((row) => row.sourceItemId === itemId)?.item;
        const showsItem = (thread: ActiveThreadState) =>
          thread.threadId === threadId ||
          thread.projection?.visibleTurnItems.some(
            (row) =>
              row.sourceItemId === itemId &&
              (row.sourceThreadId === threadId || row.item.threadId === threadId),
          ) === true;
        const expectation = (thread: ActiveThreadState) => {
          const updatedAt = findItem(thread)?.updatedAt;
          return {
            generation: thread.snapshotGeneration,
            expected: updatedAt == null ? undefined : { updatedAt },
          };
        };
        const before = get();
        const activeExpectation = expectation(before.activeThread);
        const childExpectation = expectation(before.inspectedChild.activeThread);

        const result = await client.callUnary("orchestration.getTurnItem", {
          threadId,
          itemId,
          ...(revision === undefined ? {} : { revision }),
        });
        const item = result.item;
        if (item === null) return result;
        const current = get();
        const matchesActive = showsItem(current.activeThread);
        const matchesChild = showsItem(current.inspectedChild.activeThread);
        if (matchesActive || matchesChild) {
          set((state) => ({
            ...(matchesActive
              ? {
                  activeThread: applyFetchedTurnItem(
                    state.activeThread,
                    activeExpectation.generation,
                    item,
                    activeExpectation.expected,
                  ),
                }
              : {}),
            ...(matchesChild
              ? {
                  inspectedChild: {
                    ...state.inspectedChild,
                    activeThread: applyFetchedTurnItem(
                      state.inspectedChild.activeThread,
                      childExpectation.generation,
                      item,
                      childExpectation.expected,
                    ),
                  },
                }
              : {}),
          }));
        }
        return result;
      },

      reset: () => {
        runtime.epoch += 1;
        drafts.cancelPersistTimer();
        drafts.forgetUploads();
        shellReadyForLaunch = false;
        pendingThreadLink = null;
        subagents.invalidateNativeWork();
        pendingFocus = null;
        ui.clearHighlightWaveTimer();
        activeThreadStream.resetCursor();
        inspectedThreadStream.resetCursor();
        shellCursor = null;
        shellStreamError = null;
        threadSubagentsRequests.clear();
        serverSettings.resetSession();
        launches.clear();
        unavailableThreadId = null;
        initializeInFlight = null;
        clearRootThemeTokens();
        applyHudIntensity(DEFAULT_PERSISTED_UI_PREFS.hudIntensity);
        ui.cancelBoardNotesPersistTimer();
        if (typeof globalThis.window?.removeEventListener === "function") {
          globalThis.window.removeEventListener("pagehide", flushPersistedWorkOnPageHide);
        }
        teardownStreams(true);
        runtime.rpcClient?.close();
        runtime.rpcClient = null;
        knownProjectIdentitiesSequence = null;
        set({
          authStatus: "unknown",
          connectionState: "idle",
          session: null,
          ...createSessionResetState(),
          ...syncShellDerived(createInitialShellState()),
          activeThreadId: null,
          activeThread: createInitialActiveThreadState(),
          inspectedChild: createClearedInspectedChildState(),
          boardSelectionsByKey: {},
          boardOperatorNotesByKey: {},
          uiPrefs: DEFAULT_PERSISTED_UI_PREFS,
          hudIntensity: DEFAULT_PERSISTED_UI_PREFS.hudIntensity,
          pendingLaunch: null,
          launchingThreadId: null,
          scrollByThreadId: {},
        });
      },
    };
  });
}

export const useCockpitStore = createCockpitStore();
