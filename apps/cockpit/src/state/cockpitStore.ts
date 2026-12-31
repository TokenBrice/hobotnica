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
import {
  deliverRemoteDictation,
  notifyVoiceRuntimeReset,
  notifyRemoteVoiceLevel,
  notifyRemoteVoiceState,
  notifyVoiceDisconnect,
  remoteVoiceDraftKey,
} from "./voiceBridge.ts";
import { getT } from "../i18n/index.ts";
import { checkpoint } from "./threadReading.ts";
import { CockpitRpcClient } from "../wire/rpcClient.ts";
import { deriveAttentionInbox } from "./attentionInbox.ts";
import { triggerClaudeVillePortraitRefresh } from "./claudevillePortraitRefresh.ts";
import { buildMessageDispatch, newClientId } from "./cockpitHelpers.ts";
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
  writePersistedNavigation,
} from "./localPersistence.ts";
import {
  choosePane,
  enterFocus,
  filterPanes,
  leaveFocus,
  persistChatWorkspace,
  readChatWorkspace,
  removePane,
  rootSession,
  soloWorkspace,
} from "./chatWorkspace.ts";
import type { ChatWorkspace, PaneId } from "./workspaceTypes.ts";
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
import {
  createAttentionSlice,
  isCouncilInspection,
  restoreSeatKeys,
  restorableInspection,
} from "./store/attentionSlice.ts";
import type { StoreContext, StoreRuntime } from "./store/context.ts";
import { createDraftsSlice } from "./store/draftsSlice.ts";
import { createLaunchSlice } from "./store/launchSlice.ts";
import { NEW_THREAD_DRAFT_KEY } from "./store/pendingLaunch.ts";
import { createProjectsSlice } from "./store/projectsSlice.ts";
import { createRpcActions } from "./store/rpcActions.ts";
import { createServerSettingsSlice } from "./store/serverSettingsSlice.ts";
import { runSessionTeardown } from "./store/sessionTeardown.ts";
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
import {
  createThreadStreamController,
  type ThreadStreamController,
} from "./store/threadStreamController.ts";
import type {
  CockpitStoreDependencies,
  CockpitStoreState,
  InspectedChildState,
  InspectedChildTarget,
} from "./store/types.ts";
import { createUiSlice } from "./store/uiSlice.ts";
import { assertRequestsSynchronized, createWarmRootCache } from "./store/warmRootCache.ts";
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

export { registerSessionTeardown } from "./store/sessionTeardown.ts";

/** State shared by initialization and reset. */
function createSessionResetState() {
  return {
    serverConfig: createInitialServerConfigState(),
    serverTheme: null,
    environment: null,
    providers: [],
    modelRefreshErrors: {},
    settings: null,
    rootThreadsById: {},
    workspace: soloWorkspace(null),
    commandOutputsByItemId: {},
    worktreeSetupByThreadId: {},
    subagentTelemetryByKey: {},
    neuralTapeBySeatKey: {},
    threadSubagentsByThreadId: {},
    fleetOpenByThreadId: {},
    fleetViewByThreadId: {},
    highlightedWaveId: null,
    pinnedCompareKeysByThreadId: {},
    pinnedTaskIds: {},
    compareSeatKeysByThreadId: {},
    compareOpen: false,
    activeLens: "synapse" as const,
    toolGroupingMode: DEFAULT_PERSISTED_UI_PREFS.toolGroupingMode,
    selectedWaveIdByThreadId: {},
    readingByThreadId: {},
    councilTopicKeyByThreadId: {},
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
    saveRosterSaving: false,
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
    voiceBusyDraftKey: null,
    lastDictationUndo: null,
    pendingGitHobotnicaDrafts: [],
    freshContextByThreadId: new Map(),
    draftsByThreadId: {},
    pendingUploadsByDraftKey: {},
    resumingThreads: new Set<string>(),
    pendingStops: new Map(),
    stopReceipt: null,
    resumingTaskIds: {},
    bundleBuildInfo: null,
    chunkReloadRequired: null,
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
  let cancelShellRecovery: (() => void) | null = null;
  let pageChanges: { threads: Map<string, number>; removedProjects: Map<string, number> } | null =
    null;
  let knownProjectIdentitiesSequence: number | null = null;
  let rootGeneration = 0;
  let initializeInFlight: Promise<WireLocalAuthSessionState> | null = null;
  let inspectedChildGenerationCounter = 0;
  let pendingFocus: { readonly threadId: string; readonly subagentId: string } | null = null;
  const threadSubagentsRequests = new Map<string, symbol>();

  const persistedNav = readPersistedNavigation(storage);

  return create<CockpitStoreState>((set, get, api) => {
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
      get().workspace.order.length > 1 ||
      get().workspace.focus ||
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
          (state.workspace.order.length === 1 &&
            !state.workspace.focus &&
            getViewportWidth() >= SYNAPSE_STAGE_WITH_NAV_MIN_PX)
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
      subscribeWorktreeSetup: outputs.subscribeWorktreeSetup,
    });
    const attention = createAttentionSlice(ctx, {
      selectThread: (threadId, workspace) =>
        selectThreadInternal(threadId, undefined, { workspace }),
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

    const rootStreams = new Map<string, ThreadStreamController>();
    const warmRoots = createWarmRootCache();
    const allocateRootGeneration = (generation: number) =>
      (rootGeneration = Math.max(rootGeneration + 1, generation));
    const newRoot = (id: PaneId): ActiveThreadState => ({
      ...selectActiveThreadState(createInitialActiveThreadState(), id),
      snapshotGeneration: allocateRootGeneration(1),
    });
    function streamFor(id: string) {
      const existing = rootStreams.get(id);
      if (existing) return existing;
      const stream = createThreadStreamController(ctx, {
        read: (state) => rootSession(state, id),
        write: (state, thread) =>
          state.activeThreadId === id
            ? { activeThread: thread }
            : { rootThreadsById: { ...state.rootThreadsById, [id]: thread } },
        owns: (state, threadId) => rootSession(state, id).threadId === threadId,
        reset: () => newRoot(id),
        reportsGlobalErrors: (state) => state.activeThreadId === id,
        regenerate: (applied) => allocateRootGeneration(applied.snapshotGeneration),
        shouldResume: (state, threadId) =>
          rootSession(state, id).threadId === threadId && !rootSession(state, id).unavailable,
        onFrames: (state, activeThread, threadId, frames) => {
          if (state.activeThreadId !== id) return {};
          const pendingCompareKeys =
            !state.compareOpen &&
            state.activeThread.projection === null &&
            activeThread.projection !== null
              ? state.compareSeatKeysByThreadId[threadId]
              : undefined;
          const compareKeys = pendingCompareKeys
            ? restoreSeatKeys(
                { ...state, activeThread },
                threadId,
                pendingCompareKeys,
                state.compareOrigin,
              )
            : undefined;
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
                  compareOrigin: compareKeys.length >= 2 ? state.compareOrigin : null,
                  compareOpen: compareKeys.length >= 2,
                  compareSeatKeysByThreadId:
                    compareKeys.length >= 2 ? { [threadId]: compareKeys } : {},
                  ...(compareKeys.length >= 2 ? { activeLens: "council" as const } : {}),
                }),
          };
        },
        afterFrames: () => {
          const state = get();
          if (state.activeThreadId === id) reconcilePendingFocus();
          else if (state.workspace.order.includes(id) && !state.readingByThreadId[id]?.away) {
            // Restored background panes may not mount their timeline until selected.
            const session = rootSession(state, id);
            if (session.projection)
              state.setThreadReading(id, {
                away: checkpoint(session.projection.visibleTurnItems, Date.now()),
              });
          }
        },
        onStreamError: (threadId, error, unavailable) => {
          if (unavailable) rememberWorkspace(get().workspace, get().activeThreadId, threadId);
          if (get().activeThreadId !== threadId) return {};
          if (!unavailable) return { lastError: error.message };
          writePersistedNavigation({ activeThreadId: null }, storage);
          return {};
        },
      });

      rootStreams.set(id, stream);
      return stream;
    }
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

    // Adding the same listener twice is a no-op, so this also restores it after a reset.
    function flushOnPageHide() {
      if (typeof globalThis.window?.addEventListener === "function") {
        globalThis.window.addEventListener("pagehide", flushPersistedWorkOnPageHide);
      }
    }
    flushOnPageHide();

    function flushPersistedWorkOnPageHide() {
      drafts.flushPersistedDrafts();
      ui.flushPersistedBoards();
    }

    function disposeCoreStreams() {
      reportedLocation = null;
      serverSettings.serverConfigStream.dispose();
      shellStream.dispose();
      cancelShellRecovery?.();
      for (const stream of rootStreams.values()) stream.stream.dispose();
      warmRoots.clear();
      inspectedThreadStream.stream.dispose();
      telemetryStream.dispose();
      uiCommandsStream.dispose();
      pullRequestsRefreshStream.dispose();
    }

    function teardownStreams(clearDesired: boolean) {
      disposeCoreStreams();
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

    /** Drops warm roots whose shell row was deleted or disappeared between `before` and now. */
    const evictDeletedWarmRoots = (before: ShellState) => {
      const { threadsById, archivedThreadsById } = get().shell;
      warmRoots.evict((id) => {
        const row = threadsById[id] ?? archivedThreadsById[id];
        return row === undefined
          ? id in before.threadsById || id in before.archivedThreadsById
          : row.deletedAt !== null;
      });
    };

    const syncShellDerived = (shell: ShellState) => {
      indexChildNeedsYouCounts(shell.threadsById);
      const globalNeedsYouCount = selectGlobalNeedsYouCount(shell);
      setDocumentTitle(formatCockpitDocumentTitle(globalNeedsYouCount));
      return { shell, globalNeedsYouCount };
    };

    const disconnectedSessions = (state: CockpitStoreState, authLost: boolean) => {
      const disconnected = (thread: ActiveThreadState) =>
        authLost
          ? {
              ...thread,
              synchronized: false,
              loadingOlderHistory: false,
              loadingDeferredWorkCursors: {},
            }
          : thread.synchronized
            ? { ...thread, synchronized: false }
            : thread;
      return {
        shell: {
          ...state.shell,
          synchronized: false,
          ...(authLost ? { olderSettledLoading: false } : {}),
        },
        activeThread: disconnected(state.activeThread),
        rootThreadsById: Object.fromEntries(
          Object.entries(state.rootThreadsById).map(([id, session]) => [id, disconnected(session)]),
        ),
        inspectedChild: {
          ...state.inspectedChild,
          activeThread: disconnected(state.inspectedChild.activeThread),
        },
      };
    };

    const markUnauthenticated = () => {
      runtime.epoch += 1;
      runSessionTeardown();
      initializeInFlight = null;
      pendingThreadLink = null;
      resolvingThreadLink = null;
      pageChanges = null;
      shellReadyForLaunch = false;
      serverSettings.resetSession();
      notifyVoiceRuntimeReset();
      syncServerTheme(null, { storage });
      set((state) => ({
        ...INITIAL_ATTENTION_STATE,
        ...disconnectedSessions(state, true),
        workspace: { ...state.workspace, replacement: null },
        authStatus: "unauthenticated",
        readingByThreadId: {},
        connectionState: "unauthenticated",
        serverTheme: null,
        launchingThreadId: null,
        saveRosterSaving: false,
        resumingTaskIds: {},
        resumingThreads: new Set<string>(),
        pendingStops: new Map(),
        pendingUploadsByDraftKey: Object.fromEntries(
          Object.entries(state.pendingUploadsByDraftKey).map(([key, uploads]) => [
            key,
            uploads.map((entry) => ({ ...entry, status: "failed" as const })),
          ]),
        ),
      }));
    };

    const endAuthenticatedSession = () => {
      if (runtime.rpcClient !== null) runtime.rpcClient.markUnauthenticated();
      else markUnauthenticated();
    };

    function handleHttpAuthError(error: unknown): boolean {
      if (!(error instanceof CockpitHttpError) || error.status !== 401) return false;
      endAuthenticatedSession();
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
              triggerClaudeVillePortraitRefresh({ force: true });
            }
          }
        },
        onDisconnect: () => {
          shellReadyForLaunch = false;
          disposeCoreStreams();
          // Keep the loaded windows and their resume cursors. Each subscription must independently
          // receive its new synchronization marker before it can report that it has caught up.
          set((state) => disconnectedSessions(state, false));
          knownProjectIdentitiesSequence = null;
          for (const pool of streamPools) pool.forgetHandles();
          notifyVoiceDisconnect();
        },
        onDefect: (error) => {
          set({ lastError: error.message });
        },
      });
      return runtime.rpcClient;
    }

    const recoverShell = async (client: CockpitRpcClient) => {
      if (cancelShellRecovery !== null) return;
      const controller = new AbortController();
      const cancel = () => {
        cancelShellRecovery = null;
        clearTimeout(timer);
        controller.abort();
      };
      const fail = (error: unknown) => {
        if (cancelShellRecovery !== cancel || runtime.rpcClient !== client) return;
        cancel();
        if (handleHttpAuthError(error)) return;
        shellStreamError = errorMessageOf(error);
        set({ lastError: shellStreamError });
        shellStream.retryAfterBackoff(client, startShellSubscription);
      };
      const timer = setTimeout(() => fail(new Error("Shell snapshot timed out.")), 15_000);
      cancelShellRecovery = cancel;
      try {
        const response = await fetchShellSnapshotHttp(CLIENT_SHELL_OPT_INS, {
          signal: controller.signal,
        });
        if (cancelShellRecovery !== cancel || runtime.rpcClient !== client) return;
        if ("resumable" in response) throw new Error("Missing shell snapshot.");
        knownProjectIdentitiesSequence =
          response.projectIdentities != null ? response.snapshotSequence : null;
        shellCursor = null;
        const before = get().shell;
        drafts.rememberDraftProjects(before);
        set((state) => syncShellDerived(applyShellHttpSnapshot(state.shell, response)));
        evictDeletedWarmRoots(before);
        const { projectsById } = get().shell;
        forgetRemovedProjects(
          before,
          new Set(
            Object.keys(before.projectsById).filter((id) => !Object.hasOwn(projectsById, id)),
          ),
        );
        clearTimeout(timer);
        cancelShellRecovery = null;
        startShellSubscription();
      } catch (error) {
        fail(error);
      }
    };

    const startShellSubscription = () => {
      const client = ctx.connectedClient();
      if (client === null) return;
      shellReadyForLaunch = false;
      const { shell } = get();
      if (shell.snapshotRequired) {
        void recoverShell(client);
        return;
      }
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
            if (item.kind === "project.removed") {
              removedProjectIds.add(item.projectId);
              pageChanges?.removedProjects.set(item.projectId, item.sequence);
            } else if (item.kind === "thread.removed" || item.kind === "thread.updated") {
              const threadId = item.kind === "thread.removed" ? item.threadId : item.thread.id;
              // Sequence 0 is a watch refresh: unordered against the page's snapshot, so it wins.
              pageChanges?.threads.set(
                threadId,
                Math.max(pageChanges.threads.get(threadId) ?? -1, item.sequence || Infinity),
              );
            }
            const cursorBefore = shell.cursor;
            shell = applyShellStreamItem(shell, item);
            // The replay sent no project frame, so the identities still hold at the new cursor.
            if (item.kind === "synchronized" && cursorBefore === knownProjectIdentitiesSequence) {
              knownProjectIdentitiesSequence = shell.cursor;
            }
            const removedId =
              item.kind === "thread.removed" &&
              item.threadId !== state.activeThreadId &&
              !state.workspace.order.includes(item.threadId) &&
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
        for (const item of frames) {
          if (item.kind === "thread.removed") warmRoots.evict((id) => id === item.threadId);
        }
        if (frames.some(({ kind }) => kind === "thread.removed" || kind === "snapshot")) {
          drafts.rememberDraftProjects(shellBeforeFrames);
        }
        evictDeletedWarmRoots(shellBeforeFrames);
        forgetRemovedProjects(shellBeforeFrames, removedProjectIds);
        if (frames.some((item) => item.kind === "snapshot-required")) {
          shellReadyForLaunch = false;
          shellStream.dispose();
          void recoverShell(client);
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
          onEnd: () => {
            shellReadyForLaunch = false;
            set(({ shell }) => ({ shell: { ...shell, synchronized: false } }));
          },
          onError: (error) => {
            shellReadyForLaunch = false;
            shellStreamError = error.message;
            set(({ shell }) => ({
              shell: {
                ...shell,
                synchronized: false,
                // Resuming after a frame that failed to fold would replay it.
                snapshotRequired: shell.snapshotRequired || error.kind === "handler",
              },
              lastError: error.message,
            }));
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
          // Dismissing the Inspector in Focus leaves only a Fleet that was asked for.
          ...(state.workspace.focus &&
          state.workspace.focusStageOpen === true &&
          state.workspace.focusFleetOpen !== true
            ? { workspace: { ...state.workspace, focusStageOpen: false } }
            : {}),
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
        ...(clearPending && current.workspace.focus
          ? { workspace: { ...current.workspace, focusStageOpen: true } }
          : {}),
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
      launches.forgetProjects(projectIds);
      const evictWarmRoots = () =>
        warmRoots.evict((_id, projection) => projectIds.has(projection.thread.projectId));
      evictWarmRoots();
      const state = get();
      if (state.selectedProjectFilterId !== null && projectIds.has(state.selectedProjectFilterId)) {
        set({ selectedProjectFilterId: null });
      }
      const threadIds = drafts.draftKeysForProjects(projectIds);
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
      for (const [id, root] of Object.entries(state.rootThreadsById)) {
        if (root.projection && projectIds.has(root.projection.thread.projectId)) threadIds.add(id);
      }
      if (threadIds.size === 0) return;
      const next = filterPanes(state.workspace, (id) => id === null || !threadIds.has(id));
      if (next.order.length !== state.workspace.order.length) {
        const activeRemoved = activeThreadId !== null && threadIds.has(activeThreadId);
        const nextId = activeRemoved ? (next.recent[0] ?? null) : activeThreadId;
        selectThreadInternal(nextId, undefined, {
          workspace: next.order.includes(nextId) ? next : soloWorkspace(nextId),
          keepLens: !activeRemoved,
        });
      } else if (activeThreadId !== null && threadIds.has(activeThreadId)) {
        selectThreadInternal(null);
      } else if (
        state.workspace.replacement?.threadId &&
        threadIds.has(state.workspace.replacement.threadId)
      )
        get().dismissReplacement();
      // Leaving the project's open threads above just cached them.
      evictWarmRoots();
      for (const threadId of threadIds) {
        if (
          Object.hasOwn(state.draftsByThreadId, threadId) ||
          Object.hasOwn(state.pendingUploadsByDraftKey, threadId)
        )
          get().clearThreadDraft(threadId);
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

    function rememberWorkspace(workspace: ChatWorkspace, active: PaneId, missing?: string) {
      if (storage !== undefined) return;
      const state = get();
      const available = filterPanes(
        workspace,
        (id) => id !== missing && !rootSession(state, id).unavailable,
      );
      persistChatWorkspace(available, active);
    }

    function selectThreadInternal(
      threadId: PaneId,
      snapshot?: WireOrchestrationV2ThreadBoundedSnapshot,
      options?: {
        readonly keepLens?: boolean | undefined;
        readonly workspace?: ChatWorkspace | undefined;
        readonly beside?: boolean;
      },
    ): void {
      if (!options?.workspace || threadId !== get().activeThreadId) pendingThreadLink = null;
      const keepLens = options?.keepLens === true;
      const before = get();
      const previousThreadId = before.activeThreadId;
      const workspace = options?.workspace?.order.includes(threadId)
        ? { ...options.workspace, replacement: null }
        : choosePane(before.workspace, previousThreadId, threadId, options?.beside);
      if (workspace.replacement) {
        set({ workspace, navOverlayOpen: false });
        return;
      }
      if (
        previousThreadId === threadId &&
        !options?.workspace &&
        !options?.beside &&
        threadId !== null &&
        rootStreams.get(threadId)?.stream.active &&
        (before.activeThread.projection !== null || !before.activeThread.error)
      ) {
        if (before.workspace.replacement) get().dismissReplacement();
        if (!keepLens && before.activeLens !== "synapse") {
          set({
            activeLens: "synapse",
            compareOpen: false,
            compareOrigin: null,
            compareSeatKeysByThreadId: {},
          });
        } else if (keepLens) {
          const compareOpen = before.activeLens === "council";
          if (before.compareOpen !== compareOpen) set({ compareOpen });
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
      const switchingRootThread = previousThreadId !== threadId;
      const released: ActiveThreadState[] = [];
      for (const [id, stream] of rootStreams) {
        if (!workspace.order.includes(id)) {
          released.push(stream.withResumeCursor(rootSession(before, id)));
          stream.stream.dispose();
          rootStreams.delete(id);
          outputs.releaseWorktreeSetup(id);
        }
      }
      // A fork can keep the same parent command expanded across a root switch. Each surface
      // releases its own (source thread, item) reference on collapse, hide or unmount.
      const rootThreadsById: Record<string, ActiveThreadState> = Object.create(null);
      const hydrate: string[] = [];
      let activeThread = before.activeThread;
      for (const id of workspace.order) {
        const current = rootSession(before, id);
        const retry =
          !options?.workspace &&
          id === threadId &&
          !switchingRootThread &&
          (current.unavailable || current.error !== null);
        const fresh = id === null || current.threadId !== id || retry;
        const warm =
          id !== null && current.threadId !== id
            ? warmRoots.take(id, allocateRootGeneration(1))
            : null;
        // A supplied snapshot is newer than anything cached.
        const useWarm = warm !== null && !(snapshot && id === threadId);
        let next = useWarm ? warm : fresh ? newRoot(id) : current;
        if (id !== null) {
          const stream = streamFor(id);
          if (fresh) {
            stream.stream.dispose();
            stream.resetCursor();
          }
          if (snapshot && id === threadId && fresh)
            next = stream.fold(next, id, [{ kind: "snapshot", ...snapshot }]);
          if (!stream.stream.active && !next.unavailable) hydrate.push(id);
        }
        if (id === threadId) activeThread = next;
        else if (id !== null) rootThreadsById[id] = next;
      }
      // Retained only now, so a full cache cannot evict the root being restored.
      // A disconnect clears the cache, and an offline root has no live cursor to come back to.
      if (ctx.connectedClient() !== null) {
        for (const session of released) warmRoots.retain(session);
      }
      if (switchingRootThread) {
        pendingFocus = null;
        leaveInspectedChild();
      }
      const visitedAtIso = new Date().toISOString();
      set((state) => {
        return {
          activeThreadId: threadId,
          ...(!keepLens
            ? {
                activeLens: "synapse" as const,
                compareOpen: false,
                compareOrigin: null,
                compareSeatKeysByThreadId: {},
              }
            : { compareOpen: state.activeLens === "council" && threadId !== null }),
          workspace,
          activeThread,
          rootThreadsById,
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
                compareOrigin: null,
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
      rememberWorkspace(workspace, threadId);
      writePersistedNavigation(
        { activeThreadId: activeThread.unavailable ? null : threadId },
        storage,
      );
      if (ctx.connectedClient() === null) return;
      for (const id of hydrate) {
        streamFor(id).subscribe(id, true);
        if (get().shell.threadsById[id]?.status === "preparing") outputs.subscribeWorktreeSetup(id);
        const cached = get().threadSubagentsByThreadId[id];
        if (!cached?.loaded && !cached?.loading)
          void get()
            .loadThreadSubagents(id, { reset: true })
            .catch(() => undefined);
      }
    }

    function updateWorkspace(workspace: ChatWorkspace) {
      set({ workspace });
      rememberWorkspace(workspace, get().activeThreadId);
    }

    /** Leaving Focus directly drops what Focus inspected and brings back what it hid on entry. */
    function exitFocus(workspace: ChatWorkspace) {
      updateWorkspace(leaveFocus(workspace));
      if (!workspace.focus) return;
      const saved = workspace.focusReturn;
      const state = get();
      const target =
        saved?.target && saved.target.owningThreadId === state.activeThreadId
          ? restorableInspection(state, saved.target)
          : null;
      const current = state.inspectedChild.target;
      if (current?.key !== target?.key || current?.childThreadId !== target?.childThreadId) {
        inspectSubagentInternal(target);
      }
      const halfTileMode = target !== null && saved ? saved.halfTileMode : "orchestrate";
      if (get().halfTileMode !== halfTileMode) set({ halfTileMode });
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
        const client = runtime.rpcClient;
        try {
          snapshot = await fetchBoundedThreadSnapshot(link.threadId);
        } catch (error) {
          if (
            pendingThreadLink === link &&
            runtime.rpcClient === client &&
            handleHttpAuthError(error)
          )
            return;
        } finally {
          if (resolvingThreadLink === link) resolvingThreadLink = null;
        }
        if (pendingThreadLink !== link || runtime.rpcClient !== client || !shellReadyForLaunch)
          return;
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
      if (attention) get().requestFocusNeedsYou(attention.focus);
      else focusRootThreadView();
    }

    const applyCockpitUiCommand = (rawCommand: unknown) => {
      const command = validateCockpitUiCommand(rawCommand);
      if (command === null) return;
      if (command.type === "voiceLevel") {
        notifyRemoteVoiceLevel(command);
        return;
      }
      if (command.type === "voiceStateChanged") {
        notifyRemoteVoiceState(command, get().activeThreadId);
        return;
      }
      if (command.type === "insertDictation") {
        const remote = command.source === "voice_control";
        const draftKey =
          command.targetThreadId ??
          (remote ? remoteVoiceDraftKey(command.captureId) : null) ??
          get().activeThreadId ??
          NEW_THREAD_DRAFT_KEY;
        const dictation = {
          text: command.text,
          mode: command.mode,
          rawText: command.rawText,
          cleaned: command.cleaned,
        };
        if (remote) {
          deliverRemoteDictation(
            draftKey,
            {
              ...dictation,
              captureId: command.captureId,
              cleanupPending: command.cleanupPending,
              cleanupReplacement: command.cleanupReplacement,
            },
            get().applyExternalDictation,
          );
        } else {
          get().applyExternalDictation({ draftKey, ...dictation });
        }
        return;
      }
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
        compareOrigin: null,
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

    // Registered by the new-thread pane; `undefined` until one has been shown.
    let newThreadProjectId: string | null | undefined;
    // Thread and project last sent to the server; null while no command stream is open.
    let reportedLocation: ReturnType<typeof activeLocation> | null = null;

    function activeLocation() {
      const { activeThreadId, activeThread, shell, selectedProjectFilterId } = get();
      if (activeThreadId === null) {
        return {
          activeThreadId,
          activeProjectId:
            newThreadProjectId === undefined ? selectedProjectFilterId : newThreadProjectId,
        };
      }
      return {
        activeThreadId,
        activeProjectId:
          (shell.threadsById[activeThreadId] ?? shell.archivedThreadsById[activeThreadId])
            ?.projectId ??
          (activeThread.threadId === activeThreadId
            ? activeThread.projection?.thread.projectId
            : undefined) ??
          null,
      };
    }

    const windowPresence = () => {
      reportedLocation = activeLocation();
      return {
        windowId: uiCommandsWindowId,
        visible: globalThis.document?.visibilityState !== "hidden",
        focused: globalThis.document?.hasFocus() ?? false,
        ...reportedLocation,
      };
    };

    const reportLocationChange = () => {
      if (reportedLocation === null || shallow(reportedLocation, activeLocation())) return;
      get().markWindowPresence();
    };
    api.subscribe(reportLocationChange);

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

      const { activeThreadId, inspectedChild, rootThreadsById } = get();
      for (const id of [activeThreadId, ...Object.keys(rootThreadsById)]) {
        if (id === null || rootSession(get(), id).unavailable) continue;
        streamFor(id).subscribe(id, true);
        void get()
          .loadThreadSubagents(id, { reset: true })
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

    const workspace =
      storage === undefined
        ? readChatWorkspace(persistedNav.activeThreadId)
        : soloWorkspace(persistedNav.activeThreadId);
    const initialActiveThreadId = workspace.recent[0] ?? null;
    const pendingLaunch = launches.latestPendingLaunch();
    const persistedUiPrefs = readPersistedUiPrefs(storage);

    return {
      authStatus: "unknown",
      connectionState: "idle",
      session: null,
      ...createSessionResetState(),
      shell: createInitialShellState(),
      globalNeedsYouCount: 0,
      activeThreadId: initialActiveThreadId,
      workspace,
      rootThreadsById: Object.fromEntries(
        workspace.order.flatMap((id) =>
          id !== null && id !== initialActiveThreadId ? [[id, newRoot(id)]] : [],
        ),
      ),
      activeThread:
        initialActiveThreadId !== null
          ? newRoot(initialActiveThreadId)
          : createInitialActiveThreadState(),
      inspectedChild: createInitialInspectedChildState(),
      boardSelectionsByKey: readPersistedBoardSelections(storage),
      boardOperatorNotesByKey: readPersistedBoardOperatorNotes(storage),
      uiPrefs: persistedUiPrefs,
      hudIntensity: persistedUiPrefs.hudIntensity,
      toolGroupingMode: persistedUiPrefs.toolGroupingMode,
      lastVisitedAtByThreadId:
        initialActiveThreadId !== null ? { [initialActiveThreadId]: new Date().toISOString() } : {},
      draftsByThreadId: readPersistedDrafts(storage),
      pendingLaunch,
      failedLaunches: launches.failedLaunches(),
      launchingThreadId: null,
      scrollByThreadId: readPersistedScrollPositions(storage),

      ...ui.actions,
      setActiveLens: (lens) => {
        if (lens === "council" && isCouncilInspection(get())) {
          get().returnToInterruptedWork();
          return;
        }
        if (lens === "triage" && get().activeLens !== "triage")
          captureAttentionReturnPoint(undefined, "triage");
        ui.actions.setActiveLens(lens);
      },
      ...drafts.actions,
      ...serverSettings.actions,
      ...outputs.actions,
      ...projects.actions,
      ...subagents.actions,
      ...launches.actions,
      setNewThreadDraftProjectId: (projectId) => {
        launches.actions.setNewThreadDraftProjectId(projectId);
        newThreadProjectId = projectId;
        reportLocationChange();
      },
      ...createRpcActions(ctx),
      getVoiceRuntime: () => ({ epoch: runtime.epoch, client: ctx.connectedClient() }),

      flushUnsavedWork: () => {
        drafts.flushPersistedDrafts();
        ui.flushPersistedBoards();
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
        flushOnPageHide();
        const epoch = runtime.epoch;
        const initialize = (async () => {
          try {
            const session = await bootstrapLocalAuth();
            if (epoch !== runtime.epoch) return session;
            if (!session.authenticated && get().authStatus === "authenticated") {
              endAuthenticatedSession();
            }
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
            if (session.authenticated) {
              if (epoch !== runtime.epoch) return session;
              ensureRpcClient().connect();
            } else {
              syncServerTheme(null, { storage });
            }
            return session;
          } catch (error) {
            if (epoch === runtime.epoch) {
              if (!handleHttpAuthError(error) && get().authStatus === "authenticated") {
                endAuthenticatedSession();
              }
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
        const epoch = runtime.epoch;
        const result = await signInWithTokenHttp(token);
        if (runtime.epoch !== epoch) return;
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

      openThreadBeside: (id) => selectThreadInternal(id, undefined, { beside: true }),
      addBackgroundThread: (id) => {
        const { workspace, activeThreadId } = get();
        if (workspace.order.length >= 3 || workspace.order.includes(id) || workspace.replacement)
          return;
        const order = [...workspace.order, id];
        selectThreadInternal(activeThreadId, undefined, {
          keepLens: true,
          workspace: {
            ...workspace,
            order,
            recent: [...workspace.recent, id],
            count: order.length === 3 ? 3 : 2,
          },
        });
      },
      completeDraftLaunch: (id) => {
        const { workspace, activeThreadId } = get();
        if (!workspace.order.includes(null)) {
          get().addBackgroundThread(id);
          return;
        }
        const order = workspace.order.includes(id)
          ? workspace.order.filter((item) => item !== null)
          : workspace.order.map((item) => item ?? id);
        const recent = Array.from(new Set(workspace.recent.map((item) => item ?? id)));
        const owner = activeThreadId ?? id;
        selectThreadInternal(owner, undefined, {
          workspace: { ...workspace, order, recent, replacement: null },
          keepLens: true,
        });
      },
      closePane: (id) => {
        const { workspace, activeThreadId } = get();
        if (!workspace.order.includes(id)) return;
        const next = removePane(workspace, id);
        selectThreadInternal(
          activeThreadId === id ? (next.recent[0] ?? null) : activeThreadId,
          undefined,
          { workspace: next, keepLens: activeThreadId !== id },
        );
      },
      replacePane: (target) => {
        const { workspace } = get();
        if (!workspace.replacement || !workspace.order.includes(target)) return;
        const { threadId } = workspace.replacement;
        selectThreadInternal(threadId, undefined, {
          workspace: { ...choosePane(workspace, target, threadId), count: 3, focus: false },
        });
      },
      dismissReplacement: () => updateWorkspace({ ...get().workspace, replacement: null }),
      setPaneCount: (count) => exitFocus({ ...get().workspace, count }),
      toggleFocus: () => {
        const state = get();
        if (state.activeThreadId === null) return;
        if (state.workspace.focus) exitFocus(state.workspace);
        else
          updateWorkspace(
            enterFocus(state.workspace, {
              target: state.inspectedChild.target,
              halfTileMode: state.halfTileMode,
            }),
          );
        if (state.navOverlayOpen) set({ navOverlayOpen: false });
      },
      loadOlderHistory: (signal, id = get().activeThreadId ?? undefined) =>
        id !== undefined && rootSession(get(), id).threadId === id
          ? streamFor(id).loadOlderHistory(signal)
          : Promise.resolve(),
      expandDeferredWork: (cursor, item, id = get().activeThreadId ?? undefined) =>
        id !== undefined && rootSession(get(), id).threadId === id
          ? streamFor(id).expandDeferredWork(cursor, item)
          : Promise.resolve(),
      loadInspectedChildOlderHistory: inspectedThreadStream.loadOlderHistory,
      expandInspectedChildDeferredWork: inspectedThreadStream.expandDeferredWork,

      loadOlderSettledThreads: async (projectIds, limit = 25) => {
        const { shell } = get();
        let cursor = selectOlderSettledCursorForScope(shell, projectIds);
        if (cursor === null || shell.olderSettledLoading) return;
        const client = ensureRpcClient();
        const epoch = runtime.epoch;
        const startGeneration = shell.olderSettledGeneration;
        const changes = {
          threads: new Map<string, number>(),
          removedProjects: new Map<string, number>(),
        };
        pageChanges = changes;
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
              const applied = applyOlderSettledThreadsPage(
                state.shell,
                page,
                limit,
                projectIds,
                changes,
              );
              const addedNew = page.threads.some(
                (thread) =>
                  !(thread.id in state.shell.threadsById) && thread.id in applied.threadsById,
              );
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
        } finally {
          if (pageChanges === changes) pageChanges = null;
        }
      },

      inspectSubagent: (target) => {
        if (target && get().activeLens === "council" && get().compareOpen)
          captureAttentionReturnPoint(undefined, "council-inspector");
        inspectSubagentInternal(target, true);
        // Inspecting a seat from any lens (Triage, Council, Constellation) lands in Synapse.
        if (target !== null && (get().activeLens !== "synapse" || get().compareOpen)) {
          set({
            activeLens: "synapse",
            compareOpen: false,
            compareOrigin: null,
            compareSeatKeysByThreadId: {},
          });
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
        // instead of stacking a second modal: the inspection survives for the Inspector shortcut and Fleet falls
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

      resumeStoppedRun: async ({
        threadId,
        sourceRunId,
        modelSelection,
        runtimeMode,
        interactionMode,
      }) => {
        const epoch = runtime.epoch;
        const state = get();
        if (state.resumingThreads.has(threadId)) return;
        const { projection } = rootSession(state, threadId);
        // The public dispatch command inherits both modes from the thread and releases held runs atomically.
        if (
          !projection ||
          projection.thread.id !== threadId ||
          projection.thread.runtimeMode !== runtimeMode ||
          projection.thread.interactionMode !== interactionMode ||
          projection.thread.modelSelection.instanceId !== modelSelection.instanceId
        )
          return;
        set({ resumingThreads: new Set(state.resumingThreads).add(threadId) });
        try {
          await state.dispatchCommand({
            ...buildMessageDispatch(threadId, null, {
              text: "",
              attachments: [],
              intent: "send",
              modelSelection,
              freshContext: false,
            }),
            manualContinuationOfRunId: sourceRunId,
          });
        } catch (error) {
          if (epoch === runtime.epoch) set({ lastError: errorMessageOf(error) });
        } finally {
          if (epoch === runtime.epoch) {
            const resumingThreads = new Set(get().resumingThreads);
            resumingThreads.delete(threadId);
            set({ resumingThreads });
          }
        }
      },

      setThreadChiefOfStaff: async (threadId, scope) => {
        const epoch = runtime.epoch;
        try {
          await get().dispatchCommand({
            type: "thread.chief-of-staff.set",
            commandId: newClientId("cmd"),
            threadId,
            scope,
          });
        } catch (error) {
          if (epoch !== runtime.epoch) return;
          set({
            lastError: getT("palette")("Could not update Chief of Staff role: {error}", {
              error: errorMessageOf(error),
            }),
          });
        }
      },

      dispatchCommand: async (command) => {
        if (
          command.type === "runtime-request.respond" ||
          command.type === "thread.user-input.dismiss" ||
          command.type === "thread.delegatedTask.resume"
        ) {
          assertRequestsSynchronized(get(), command.threadId);
        }
        const epoch = runtime.epoch;
        const result = await ensureRpcClient().dispatchCommandWithRetry(command);
        if (command.type === "thread.delete" && !command.onlyIfUnused && epoch === runtime.epoch) {
          // A successful command can precede the shell removal event. An immediate return must not reopen it.
          const point = get().attentionReturnPoint;
          if (
            point &&
            (point.threadId === command.threadId ||
              point.workspace?.order.includes(command.threadId))
          ) {
            set({
              attentionReturnPoint: {
                ...point,
                workspace: filterPanes(
                  point.workspace ?? soloWorkspace(point.threadId),
                  (id) => id !== command.threadId,
                ),
              },
            });
          }
          get().clearThreadDraft(command.threadId);
          get().closePane(command.threadId);
          warmRoots.evict((id) => id === command.threadId);
          evictThreadSubagentsFor([command.threadId]);
        }
        return result;
      },

      uploadAttachment: async (_threadId, file, options) => {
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
          if (runtime.rpcClient === client && !handleHttpAuthError(error)) {
            await client
              .callUnary("attachments.delete", { attachmentId: signed.attachmentId })
              .catch(() => undefined);
          }
          throw error;
        }
        return isImage
          ? { type: "image", id: signed.attachmentId, ...meta, mimeType }
          : {
              type: "file",
              id: signed.attachmentId,
              ...meta,
              ...(options?.source === undefined ? {} : { source: options.source }),
            };
      },

      getTurnItem: async (threadId, itemId) => {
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
        const epoch = runtime.epoch;
        const expectations = new Map(
          [before.activeThread, ...Object.values(before.rootThreadsById)]
            .filter(showsItem)
            .map((thread) => [thread.threadId, expectation(thread)]),
        );
        const childExpectation = expectation(before.inspectedChild.activeThread);

        const result = await client.callUnary("orchestration.getTurnItem", {
          threadId,
          itemId,
        });
        const item = result.item;
        if (item === null || runtime.epoch !== epoch) return result;
        set((state) => {
          const apply = (thread: ActiveThreadState, expected = expectations.get(thread.threadId)) =>
            expected && showsItem(thread)
              ? applyFetchedTurnItem(thread, expected.generation, item, expected.expected)
              : thread;
          const activeThread = apply(state.activeThread);
          const updated: Record<string, ActiveThreadState> = {};
          for (const [id, thread] of Object.entries(state.rootThreadsById)) {
            const next = apply(thread);
            if (next !== thread) updated[id] = next;
          }
          const rootThreadsById =
            Object.keys(updated).length === 0
              ? state.rootThreadsById
              : { ...state.rootThreadsById, ...updated };
          const child = apply(state.inspectedChild.activeThread, childExpectation);
          if (
            activeThread === state.activeThread &&
            child === state.inspectedChild.activeThread &&
            rootThreadsById === state.rootThreadsById
          )
            return state;
          return {
            activeThread,
            rootThreadsById,
            ...(child !== state.inspectedChild.activeThread
              ? { inspectedChild: { ...state.inspectedChild, activeThread: child } }
              : {}),
          };
        });
        return result;
      },

      reset: () => {
        runtime.epoch += 1;
        runSessionTeardown();
        notifyVoiceRuntimeReset();
        drafts.cancelPersistTimer();
        drafts.forgetUploads();
        shellReadyForLaunch = false;
        pendingThreadLink = null;
        resolvingThreadLink = null;
        pageChanges = null;
        projects.forgetCloneHold();
        subagents.invalidateNativeWork();
        pendingFocus = null;
        ui.clearHighlightWaveTimer();
        rememberWorkspace(soloWorkspace(null), null);
        inspectedThreadStream.resetCursor();
        shellCursor = null;
        shellStreamError = null;
        threadSubagentsRequests.clear();
        serverSettings.resetSession();
        launches.clear();
        newThreadProjectId = undefined;

        initializeInFlight = null;
        clearRootThemeTokens();
        applyHudIntensity(DEFAULT_PERSISTED_UI_PREFS.hudIntensity);
        ui.cancelBoardPersistence();
        if (typeof globalThis.window?.removeEventListener === "function") {
          globalThis.window.removeEventListener("pagehide", flushPersistedWorkOnPageHide);
        }
        teardownStreams(true);
        rootStreams.clear();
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
          toolGroupingMode: DEFAULT_PERSISTED_UI_PREFS.toolGroupingMode,
          pendingLaunch: null,
          failedLaunches: [],
          launchingThreadId: null,
          scrollByThreadId: {},
        });
      },
    };
  });
}

export const useCockpitStore = createCockpitStore();

export function resetCockpitStoreForTest(initialState: CockpitStoreState): void {
  useCockpitStore.setState(initialState, true);
  useCockpitStore.getState().reset();
  useCockpitStore.setState(initialState, true);
}
