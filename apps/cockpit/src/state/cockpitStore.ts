import type {
  WireAssetCreateMarkdownMediaUrlsInput,
  WireAssetCreateMarkdownMediaUrlsResult,
  WireAssetCreateUrlInput,
  WireAssetCreateUrlResult,
  WireChatAttachment,
  WireClaudeVilleFocusInput,
  WireClaudeVilleFocusResult,
  WireCockpitUiCommandEvent,
  WireCommandOutputFrame,
  WireExecutionEnvironmentDescriptor,
  WireFilesystemBrowseResult,
  WireLaunchEditorInput,
  WireLocalAuthSessionState,
  WireModelFavorite,
  WireModelSelection,
  WireOrchestrationV2DispatchCommandResult,
  WireOrchestrationV2ForceStopThreadResult,
  WireOrchestrationV2GetTurnItemResult,
  WireOrchestrationV2NativeChildWork,
  WireOrchestrationV2OlderSettledCursor,
  WireOrchestrationV2RawThreadStreamItem,
  WireOrchestrationV2SearchThreadsInput,
  WireOrchestrationV2SearchThreadsResult,
  WireOrchestrationV2ShellStreamItem,
  WireOrchestrationV2SubagentSummary,
  WireOrchestrationV2ThreadBoundedSnapshot,
  WireOrchestrationV2ThreadLaunchInput,
  WireOrchestrationV2ThreadLaunchResult,
  WireOrchestrationV2ThreadShell,
  WireProject,
  WireProjectCloneCancelResult,
  WireProjectCloneSnapshot,
  WireProjectCloneStartInput,
  WireServerBuildInfo,
  WireServerDrainState,
  WireTurnDiffInput,
  WireTurnDiffResult,
  WireVerifyGateDiffInput,
  WireVerifyGateDiffResult,
  WireVerifyGateStatusResult,
  WireProjectCloneStartResult,
  WireProjectCreateNewInput,
  WireProjectCreateNewResult,
  WireProjectEnsureScratchResult,
  WireProjectMutation,
  WireProviderAuthCancelInput,
  WireProviderAuthRespondInput,
  WireProviderAuthStartInput,
  WireProviderAuthState,
  WireProviderStatus,
  WirePublicOrchestrationV2Command,
  WirePullRequestActionInput,
  WirePullRequestChecks,
  WirePullRequestRef,
  WirePullRequestSummary,
  WireSecretRequestAnswerInput,
  WireServerRefreshProvidersInput,
  WireServerSettings,
  WireServerTheme,
  WireWsUnaryRpcMap,
  WireServerUpdateSettingsInput,
  WireSourceControlLookupRepositoryInput,
  WireSourceControlLookupRepositoryResult,
  WireSubagentTelemetryEntry,
  WireSupportedImageMimeType,
  WireVcsListRefsInput,
  WireVcsListRefsResult,
  WireWorktreeSetupCancelResult,
  WireWorktreeSetupSnapshot,
} from "@hobotnica/contracts/cockpitWireTypes";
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
  signOutSession as defaultSignOutSession,
  uploadAttachmentFile as defaultUploadAttachmentFile,
} from "../wire/httpClient.ts";
import {
  CockpitRpcClient,
  type CockpitRpcClientOptions,
  type CockpitRpcConnectionState,
  CockpitRpcError,
  type RpcSubscriptionHandle,
} from "../wire/rpcClient.ts";
import { deriveAttentionInbox } from "./attentionInbox.ts";
import { readAttentionScroll } from "./attentionScroll.ts";
import { readSessionStorage, recordChunkReloadAttempt } from "./chunkReloadGuard.ts";
import { refreshClaudeVillePortraitStatus } from "./claudevillePortraitCache.ts";
import { newClientId, type HtmlRenderMetadata, type LightboxImage } from "./cockpitHelpers.ts";
import {
  appendMarkdownToDraftText,
  formatGitHobotnicaDraftMarkdown,
  MAX_PENDING_GITHOBOTNICA_DRAFTS,
  validateGitHobotnicaInsertDraftCommand,
  type PendingGitHobotnicaDraft,
} from "./gitHobotnicaDraft.ts";
import type { BoardSelectionItem } from "./htmlRenderBridge.ts";
import { clearRootThemeTokens, syncServerTheme } from "./themeSync.ts";
import { ManagedRpcStream } from "./managedRpcStream.ts";
import {
  DEFAULT_PERSISTED_UI_PREFS,
  pruneBoardOperatorNotesLru,
  pruneBoardSelectionsLru,
  prunePersistedDrafts,
  readPersistedBoardOperatorNotes,
  readPersistedBoardSelections,
  readPersistedDrafts,
  readPersistedNavigation,
  readPersistedScrollPositions,
  readPersistedUiPrefs,
  removePersistedDraft,
  resolveCockpitUiPrefs,
  writeCockpitUiPrefs,
  writePersistedBoardOperatorNotes,
  writePersistedBoardSelections,
  writePersistedDraft,
  writePersistedNavigation,
  writePersistedScrollPositions,
  writePersistedUiPrefs,
  type BoardOperatorNoteEntry,
  type BoardSelectionEntry,
  type CockpitStreamWidth,
  type CockpitUiPrefs,
  type ComposerDraft,
  type PersistedUiPrefs,
  type StorageLike,
  type ThreadScrollPosition,
} from "./localPersistence.ts";
import {
  applyRefreshedProviders,
  applyServerConfigEvent,
  applyServerSettings,
  clearRecoveredModelRefreshErrors,
  createInitialServerConfigState,
  type ServerConfigState,
} from "./serverConfigReducer.ts";
import { resolveCompareCandidateKeys, selectThreadFleet } from "./fleetReducer.ts";
import {
  applyOlderSettledThreadsPage,
  applyShellHttpSnapshot,
  applyShellStreamItem,
  createInitialShellState,
  formatCockpitDocumentTitle,
  indexChildNeedsYouCounts,
  isLiveShellThread,
  selectGlobalNeedsYouCount,
  selectOlderSettledCursorForScope,
  type ShellState,
} from "./shellReducer.ts";
import {
  applyFetchedTurnItem,
  applyThreadStreamItem,
  createInitialActiveThreadState,
  mergeDeferredWorkPage,
  mergeOlderHistoryPage,
  selectActiveRun,
  selectActiveThreadState,
  type ActiveThreadState,
} from "./threadSync.ts";
import {
  HALF_TILE_BREAKPOINT_PX,
  RIGHT_PANEL_OVERLAY_BREAKPOINT_PX,
  type HalfTileMode,
} from "./workspaceLayout.ts";

export type CockpitAuthStatus = "unknown" | "authenticated" | "unauthenticated";

export type SettingsModalTab = "providers" | "general" | "teams" | "keybindings" | "bridge";

export interface VerifyGateDiffTarget {
  readonly threadId: string;
  readonly gate: string;
  readonly treeOid: string;
  readonly baseCommitOid?: string;
  readonly resultId?: string;
}

export interface ChunkReloadState {
  readonly reloadedRecently: boolean;
}

export interface SaveRosterTarget {
  readonly threadId: string;
  readonly waveId: string;
}

export interface FocusNeedsYouTarget {
  readonly nonce: number;
  readonly childKey: string | null;
  readonly requestId: string | null;
  readonly pausedSubagentId?: string;
  readonly sourceAction?: { readonly threadId: string; readonly kind: AttentionActionKind };
}

type AttentionActionKind = NonNullable<
  WireOrchestrationV2ThreadShell["pendingOperatorActions"]
>[number]["kind"];

export type FocusNeedsYouInput = Pick<FocusNeedsYouTarget, "sourceAction"> &
  (
    | {
        readonly childKey?: string | null;
        readonly requestId?: string | null;
        readonly pausedSubagentId?: never;
      }
    | { readonly pausedSubagentId: string; readonly childKey?: never; readonly requestId?: never }
  );

type InspectorTab = "all" | "tools" | "final";

interface AttentionReturnPoint {
  readonly threadId: string | null;
  readonly draftKey: string;
  readonly scroll: ThreadScrollPosition | null;
  readonly inspector: {
    readonly target: InspectedChildTarget;
    readonly tab: InspectorTab;
    readonly scroll: ThreadScrollPosition | null;
  } | null;
  readonly compare:
    | { readonly kind: "fleet"; readonly seatKeys: readonly string[] }
    | { readonly kind: "visual" }
    | null;
  readonly halfTileMode: CockpitStoreState["halfTileMode"];
  readonly fleetOpen: boolean | undefined;
}

type AttentionPane = "timeline" | "inspector";

// Each restore object is a fresh generation, consumed once by its mounted scroller.
export interface AttentionScrollRestore {
  readonly key: string;
  readonly position: ThreadScrollPosition;
}

const INITIAL_ATTENTION_STATE = {
  attentionInboxOpen: false,
  attentionReturnPoint: null,
  attentionScrollRestores: {},
  inspectorTab: "all",
} as const;

export interface BrowseDirectoriesOptions {
  readonly cwd?: string;
  readonly showHidden?: boolean;
}

export interface CommandOutputTail {
  readonly itemId: string;
  readonly threadId: string;
  readonly text: string;
  readonly truncated: boolean;
  readonly droppedLines?: number;
  readonly running: boolean;
}

export interface SubscribeWorktreeSetupOptions {
  readonly ignoreTerminalBefore?: string | null;
}

export interface ClearSubmittedDraftExpected {
  readonly text: string;
  readonly attachmentIds: ReadonlyArray<string>;
  readonly nextModelSelection?: WireModelSelection | null;
}

export interface PendingDraftUpload {
  readonly id: string;
  readonly name: string;
  readonly mimeType: string;
  readonly status: "uploading" | "failed";
  readonly error?: string | undefined;
  readonly file: File;
}

export type PinnedVisualRef =
  | {
      readonly kind: "html";
      readonly producingThreadId: string;
      readonly meta: HtmlRenderMetadata;
    }
  | { readonly kind: "image"; readonly image: LightboxImage };

const MAX_PINNED_VISUAL_REFS = 2;

export function visualRefKey(ref: PinnedVisualRef): string {
  return ref.kind === "html"
    ? `html:${ref.producingThreadId}::${ref.meta.attachmentId}`
    : `image:${ref.image.src}`;
}

export interface InspectedChildTarget {
  readonly key: string;
  readonly owningThreadId: string;
  readonly subagentId: string;
  readonly childThreadId: string | null;
  readonly origin: "app_owned" | "provider_native";
}

export interface InspectedChildState {
  readonly target: InspectedChildTarget | null;
  readonly activeThread: ActiveThreadState;
  readonly nativeWork: WireOrchestrationV2NativeChildWork | null;
  readonly nativeLoading: boolean;
  readonly nativeError: string | null;
  readonly nativeRefreshedAtMs: number | null;
}

export interface SettingsProjectRemoval {
  readonly projectId: string;
  readonly pending: boolean;
}

export interface ThreadSubagentsCache {
  readonly entries: ReadonlyArray<WireOrchestrationV2SubagentSummary>;
  readonly nextCursor: string | null;
  readonly loading: boolean;
  readonly loaded: boolean;
}

export interface StopSubagentTarget {
  readonly subagentId: string;
  readonly childThreadId?: string | null;
  readonly runId?: string | null;
}

export interface StopWaveResult {
  readonly stopped: ReadonlyArray<string>;
  readonly failed: ReadonlyArray<{ readonly subagentId: string; readonly error: string }>;
}

type LaunchInput = Omit<WireOrchestrationV2ThreadLaunchInput, "commandId"> & {
  readonly commandId?: string;
};

interface PendingLaunch {
  readonly input: WireOrchestrationV2ThreadLaunchInput & { readonly threadId: string };
  readonly fingerprint: string;
  readonly mayHaveCommitted: boolean;
  readonly edited?: boolean;
  readonly draft?: Pick<ClearSubmittedDraftExpected, "text" | "attachmentIds">;
}

export interface CockpitStoreDependencies {
  readonly createRpcClient?: (options: CockpitRpcClientOptions) => CockpitRpcClient;
  readonly bootstrapLocalAuth?: typeof defaultBootstrapLocalAuth;
  readonly fetchAuthSession?: typeof defaultFetchAuthSession;
  readonly signInWithToken?: typeof defaultSignInWithToken;
  readonly signOutSession?: typeof defaultSignOutSession;
  readonly fetchShellSnapshot?: typeof defaultFetchShellSnapshot;
  readonly fetchThreadHistory?: typeof defaultFetchThreadHistory;
  readonly uploadAttachmentFile?: typeof defaultUploadAttachmentFile;
  readonly storage?: StorageLike | null;
  readonly setDocumentTitle?: (title: string) => void;
  readonly getViewportWidth?: () => number;
  readonly reloadPage?: () => void;
}

export interface CockpitStoreState {
  readonly authStatus: CockpitAuthStatus;
  readonly connectionState: CockpitRpcConnectionState;
  readonly session: WireLocalAuthSessionState | null;
  readonly serverConfig: ServerConfigState;
  readonly serverTheme: WireServerTheme | null;
  readonly environment: WireExecutionEnvironmentDescriptor | null;
  readonly providers: ReadonlyArray<WireProviderStatus>;
  readonly modelRefreshErrors: Readonly<Record<string, string>>;
  readonly resumingTaskIds: Readonly<Record<string, true>>;
  readonly settings: WireServerSettings | null;
  readonly shell: ShellState;
  readonly globalNeedsYouCount: number;
  readonly activeThreadId: string | null;
  readonly activeThread: ActiveThreadState;
  readonly commandOutputsByItemId: Readonly<Record<string, CommandOutputTail>>;
  readonly worktreeSetupByThreadId: Readonly<Record<string, WireWorktreeSetupSnapshot | null>>;
  readonly subagentTelemetryByKey: Readonly<Record<string, WireSubagentTelemetryEntry>>;
  readonly threadSubagentsByThreadId: Readonly<Record<string, ThreadSubagentsCache>>;
  readonly inspectedChild: InspectedChildState;
  readonly fleetOpenByThreadId: Readonly<Record<string, boolean>>;
  readonly highlightedWaveId: string | null;
  readonly pinnedCompareKeysByThreadId: Readonly<Record<string, ReadonlyArray<string>>>;
  readonly compareSeatKeysByThreadId: Readonly<Record<string, ReadonlyArray<string>>>;
  readonly compareOpen: boolean;
  /** Keyed by `${producingThreadId}::${attachmentId}`; persisted so selections survive reloads. */
  readonly boardSelectionsByKey: Readonly<Record<string, BoardSelectionEntry>>;
  /** Host-only operator feedback notes keyed by `${producingThreadId}::${attachmentId}`; never sent to iframes. */
  readonly boardOperatorNotesByKey: Readonly<Record<string, BoardOperatorNoteEntry>>;
  readonly pinnedVisualRefsByThreadId: Readonly<Record<string, ReadonlyArray<PinnedVisualRef>>>;
  readonly visualCompareOpen: boolean;
  readonly runControlBarExpandedByThreadId: Readonly<Record<string, boolean>>;
  readonly dismissedCompletedPlanKeyByThreadId: Readonly<Record<string, string>>;
  readonly waveExpandedOverrideByKey: Readonly<Record<string, boolean>>;
  readonly halfTileMode: HalfTileMode;
  readonly navOverlayOpen: boolean;
  readonly commandPaletteOpen: boolean;
  readonly attentionInboxOpen: boolean;
  readonly attentionReturnPoint: AttentionReturnPoint | null;
  readonly attentionScrollRestores: Partial<
    Record<AttentionPane, AttentionScrollRestore | undefined>
  >;
  readonly inspectorTab: InspectorTab;
  readonly selectedProjectFilterId: string | null;
  readonly addProjectModalOpen: boolean;
  readonly settingsModalOpen: boolean;
  readonly settingsModalTab: SettingsModalTab;
  /** Unsaved edits in the settings modal; closing it first asks to discard them. */
  readonly settingsDirty: boolean;
  readonly settingsDiscardPrompt: SettingsModalTab | "close" | null;
  /** The project whose removal Settings is confirming; Escape cancels it before closing Settings. */
  readonly settingsProjectRemoval: SettingsProjectRemoval | null;
  readonly saveRosterTarget: SaveRosterTarget | null;
  readonly providerAuthByInstanceId: Readonly<Record<string, WireProviderAuthState | null>>;
  readonly projectClonesById: Readonly<Record<string, WireProjectCloneSnapshot>>;
  readonly uiPrefs: CockpitUiPrefs;
  readonly lastVisitedAtByThreadId: Readonly<Record<string, string>>;
  readonly focusNeedsYouNonce: number;
  readonly consumedFocusNeedsYouNonce: number;
  readonly focusNeedsYouTarget: FocusNeedsYouTarget;
  readonly consumedModelPickerOpenNonce: number;
  readonly inspectorSteerDraftsByChildKey: Readonly<Record<string, string>>;
  readonly prRefreshGeneration: number;
  readonly lastUiCommand: WireCockpitUiCommandEvent | null;
  readonly pendingGitHobotnicaDrafts: ReadonlyArray<PendingGitHobotnicaDraft>;
  readonly freshContextByThreadId: ReadonlyMap<string, symbol>;
  readonly draftsByThreadId: Readonly<Record<string, ComposerDraft>>;
  readonly pendingLaunch: PendingLaunch | null;
  readonly launchingThreadId: string | null;
  readonly pendingUploadsByDraftKey: Readonly<Record<string, ReadonlyArray<PendingDraftUpload>>>;
  readonly scrollByThreadId: Readonly<Record<string, ThreadScrollPosition>>;
  readonly lastError: string | null;
  /** First buildInfo seen by this page load; a later mismatch means the loaded bundle is stale. */
  readonly bundleBuildInfo: WireServerBuildInfo | null;
  readonly chunkReloadRequired: ChunkReloadState | null;
  readonly turnDiffTarget: Pick<WireTurnDiffInput, "threadId" | "runId"> | null;
  readonly verifyGateDiffTarget: VerifyGateDiffTarget | null;
  readonly verifyGateConfirming: boolean;
  readonly setVerifyGateConfirming: (confirming: boolean) => void;

  readonly markWindowPresence: () => void;
  readonly openThreadLink: (threadId: string) => void;
  readonly initialize: () => Promise<WireLocalAuthSessionState>;
  readonly flushUnsavedWork: () => void;
  readonly reloadUi: () => void;
  readonly markChunkReloadRequired: (state: ChunkReloadState) => void;
  readonly requestDrainAndRestart: (input: {
    readonly deadlineMs?: number;
    readonly stagedRelease?: string;
  }) => Promise<WireServerDrainState>;
  readonly cancelDrain: () => Promise<WireServerDrainState>;
  readonly getQuotaSwitchOffer: (
    threadId: string,
  ) => Promise<WireWsUnaryRpcMap["orchestration.getQuotaSwitchOffer"]["response"]>;
  readonly switchQuotaAndContinue: (
    input: WireWsUnaryRpcMap["orchestration.switchQuotaAndContinue"]["payload"],
  ) => Promise<WireWsUnaryRpcMap["orchestration.switchQuotaAndContinue"]["response"]>;
  readonly getQuotaPools: () => Promise<
    WireWsUnaryRpcMap["orchestration.getQuotaPools"]["response"]
  >;
  readonly fetchVerifyGateStatus: (threadId: string) => Promise<WireVerifyGateStatusResult>;
  readonly runVerifyGate: (threadId: string, gate: string) => Promise<void>;
  readonly fetchVerifyGateHistory: (
    threadIds: ReadonlyArray<string>,
  ) => Promise<Readonly<Record<string, boolean>>>;
  readonly applyCheckpoint: (
    input: WireWsUnaryRpcMap["threads.applyCheckpoint"]["payload"],
  ) => Promise<WireWsUnaryRpcMap["threads.applyCheckpoint"]["response"]>;
  readonly fetchTurnDiff: (input: WireTurnDiffInput) => Promise<WireTurnDiffResult>;
  readonly openTurnDiff: (target: Pick<WireTurnDiffInput, "threadId" | "runId"> | null) => void;
  readonly fetchVerifyGateDiff: (
    input: WireVerifyGateDiffInput,
  ) => Promise<WireVerifyGateDiffResult>;
  readonly openVerifyGateDiff: (target: VerifyGateDiffTarget | null) => void;
  readonly signInWithToken: (token: string) => Promise<void>;
  readonly signOut: () => Promise<void>;
  readonly selectThread: (threadId: string | null) => void;
  readonly loadOlderHistory: () => Promise<void>;
  readonly expandDeferredWork: (anchorCursor: string, anchorItemId?: string) => Promise<void>;
  readonly loadOlderSettledThreads: (
    projectIds?: ReadonlyArray<string>,
    limit?: number,
  ) => Promise<void>;
  readonly loadThreadSubagents: (
    threadId: string,
    options?: { readonly reset?: boolean; readonly limit?: number },
  ) => Promise<void>;
  readonly inspectSubagent: (target: InspectedChildTarget | null) => void;
  readonly refreshNativeChildWork: () => Promise<void>;
  readonly loadInspectedChildOlderHistory: () => Promise<void>;
  readonly expandInspectedChildDeferredWork: (
    anchorCursor: string,
    anchorItemId?: string,
  ) => Promise<void>;
  readonly toggleFleetRail: (threadId: string) => void;
  readonly setFleetRailOpen: (threadId: string, open: boolean) => void;
  readonly highlightWave: (waveId: string | null) => void;
  readonly togglePinForCompare: (threadId: string, key: string) => void;
  readonly setPinnedCompareKeys: (threadId: string, keys: ReadonlyArray<string>) => void;
  readonly setCompareOpen: (open: boolean) => void;
  readonly openCompareWithKeys: (threadId: string, keys: ReadonlyArray<string>) => void;
  readonly setBoardSelection: (key: string, items: ReadonlyArray<BoardSelectionItem>) => void;
  readonly setBoardOperatorNote: (key: string, note: string) => void;
  readonly clearBoardOperatorNote: (key: string, expectedNote: string) => void;
  readonly setFreshContext: (threadId: string, pending: symbol | null, expected?: symbol) => void;
  readonly pinVisualReference: (threadId: string, ref: PinnedVisualRef) => void;
  readonly unpinVisualReference: (threadId: string, refKey: string) => void;
  readonly swapVisualReferences: (threadId: string) => void;
  readonly openVisualCompare: () => void;
  readonly closeVisualCompare: () => void;
  readonly toggleRunControlBar: (threadId: string) => void;
  readonly setRunControlBarExpanded: (threadId: string, expanded: boolean) => void;
  readonly dismissCompletedPlan: (threadId: string, planId: string) => void;
  readonly setWaveExpandedOverride: (key: string, expanded: boolean) => void;
  readonly setHalfTileMode: (mode: HalfTileMode) => void;
  readonly toggleHalfTileMode: () => void;
  readonly setNavOverlayOpen: (open: boolean) => void;
  readonly setCommandPaletteOpen: (open: boolean) => void;
  readonly setSelectedProjectFilterId: (projectId: string | null) => void;
  readonly openAddProjectModal: () => void;
  readonly closeAddProjectModal: () => void;
  readonly openSettingsModal: (tab?: SettingsModalTab) => void;
  readonly closeSettingsModal: () => void;
  readonly setSettingsModalTab: (tab: SettingsModalTab) => void;
  readonly setSettingsDirty: (dirty: boolean) => void;
  readonly setSettingsDiscardPrompt: (prompt: SettingsModalTab | "close" | null) => void;
  readonly setSettingsProjectRemoval: (removal: SettingsProjectRemoval | null) => void;
  readonly openSaveRosterDialog: (target: SaveRosterTarget | null) => void;
  readonly setShowRawDelegationTools: (show: boolean) => void;
  readonly setStreamWidth: (width: CockpitStreamWidth) => void;
  readonly setSidebarCollapsed: (collapsed: boolean) => void;
  readonly toggleSidebarCollapsed: () => void;
  readonly setSettledShelfExpanded: (expanded: boolean) => void;
  readonly setShowClaudeVillePortraits: (enabled: boolean) => void;
  readonly setInspectorSteerDraft: (childKey: string, text: string) => void;
  readonly setAttentionInboxOpen: (open: boolean) => void;
  readonly jumpToAttention: (threadId: string, target?: FocusNeedsYouInput) => void;
  readonly returnToInterruptedWork: () => void;
  readonly dismissAttentionReturnPoint: () => void;
  readonly setInspectorTab: (tab: InspectorTab) => void;
  readonly consumeAttentionScrollRestore: (
    pane: AttentionPane,
    restore: AttentionScrollRestore,
  ) => void;
  readonly requestFocusNeedsYou: {
    (): void;
    (target?: FocusNeedsYouInput): void;
  };
  readonly consumeFocusNeedsYou: (nonce: number) => void;
  readonly clearFocusNeedsYou: () => void;
  readonly consumeModelPickerOpenNonce: (nonce: number) => void;
  readonly stopSubagent: (threadId: string, target: StopSubagentTarget) => Promise<void>;
  readonly resumeDelegatedTask: (
    parentThreadId: string,
    taskId: string,
    expectedSourceRunId: string,
    prompt?: string,
  ) => Promise<void>;
  readonly stopSubagentWave: (
    threadId: string,
    subagentIds: ReadonlyArray<string>,
    waveId?: string,
  ) => Promise<StopWaveResult>;
  readonly focusInClaudeVille: (
    input: WireClaudeVilleFocusInput,
  ) => Promise<WireClaudeVilleFocusResult>;
  readonly searchThreads: (
    input: WireOrchestrationV2SearchThreadsInput,
  ) => Promise<WireOrchestrationV2SearchThreadsResult>;
  readonly getPullRequestSummary: (ref: WirePullRequestRef) => Promise<WirePullRequestSummary>;
  readonly getPullRequestChecks: (ref: WirePullRequestRef) => Promise<WirePullRequestChecks | null>;
  readonly runPullRequestAction: (
    input: WirePullRequestActionInput,
  ) => Promise<WirePullRequestSummary | null>;
  readonly dispatchCommand: (
    command: WirePublicOrchestrationV2Command,
  ) => Promise<WireOrchestrationV2DispatchCommandResult>;
  readonly launchThread: (input: LaunchInput) => Promise<WireOrchestrationV2ThreadLaunchResult>;
  readonly subscribeWorktreeSetup: (
    threadId: string,
    options?: SubscribeWorktreeSetupOptions,
  ) => void;
  readonly cancelWorktreeSetup: (threadId: string) => Promise<WireWorktreeSetupCancelResult>;
  readonly subscribeCommandOutput: (threadId: string, itemId: string) => void;
  readonly unsubscribeCommandOutput: (itemId: string) => void;
  readonly answerSecretRequest: (input: WireSecretRequestAnswerInput) => Promise<void>;
  readonly deletePendingAttachment: (attachmentId: string) => Promise<void>;
  readonly uploadAttachment: (threadId: string, file: File) => Promise<WireChatAttachment>;
  readonly mintMarkdownMediaUrls: (
    input: WireAssetCreateMarkdownMediaUrlsInput,
  ) => Promise<WireAssetCreateMarkdownMediaUrlsResult>;
  readonly mintAssetUrl: (input: WireAssetCreateUrlInput) => Promise<WireAssetCreateUrlResult>;
  readonly refreshProviders: (
    input?: WireServerRefreshProvidersInput,
  ) => Promise<ReadonlyArray<WireProviderStatus>>;
  readonly updateSettings: (input: WireServerUpdateSettingsInput) => Promise<WireServerSettings>;
  readonly toggleModelFavorite: (
    provider: string,
    model: string,
    favorite: boolean,
  ) => Promise<WireServerSettings>;
  readonly openInEditor: (input: WireLaunchEditorInput) => Promise<void>;
  readonly openExternal: (url: string) => Promise<void>;
  readonly mutateProject: (mutation: WireProjectMutation) => Promise<WireProject>;
  /** Unregisters a project; the folder on disk is kept. `force` also deletes its threads. */
  readonly deleteProject: (
    projectId: string,
    options?: { readonly force?: boolean },
  ) => Promise<void>;
  readonly ensureScratchProject: () => Promise<WireProjectEnsureScratchResult>;
  readonly createNewProject: (
    input: WireProjectCreateNewInput,
  ) => Promise<WireProjectCreateNewResult>;
  readonly lookupRepository: (
    input: WireSourceControlLookupRepositoryInput,
  ) => Promise<WireSourceControlLookupRepositoryResult>;
  readonly subscribeProjectClones: () => void;
  readonly unsubscribeProjectClones: () => void;
  readonly startProjectClone: (
    input: WireProjectCloneStartInput,
  ) => Promise<WireProjectCloneStartResult>;
  readonly cancelProjectClone: (projectId: string) => Promise<WireProjectCloneCancelResult>;
  readonly subscribeProviderAuth: (instanceId: string) => void;
  readonly unsubscribeProviderAuth: (instanceId: string) => void;
  readonly startProviderAuth: (input: WireProviderAuthStartInput) => Promise<WireProviderAuthState>;
  readonly respondProviderAuth: (
    input: WireProviderAuthRespondInput,
  ) => Promise<WireProviderAuthState>;
  readonly cancelProviderAuth: (
    input: WireProviderAuthCancelInput,
  ) => Promise<WireProviderAuthState>;
  readonly logoutProviderAuth: (instanceId: string) => Promise<WireProviderAuthState>;
  readonly listVcsRefs: (
    cwd: string,
    options?: Omit<WireVcsListRefsInput, "cwd">,
  ) => Promise<WireVcsListRefsResult>;
  readonly browseDirectories: (
    partialPath: string,
    cwdOrOptions?: string | BrowseDirectoriesOptions,
  ) => Promise<WireFilesystemBrowseResult>;
  readonly getTurnItem: (
    threadId: string,
    itemId: string,
    revision?: string,
  ) => Promise<WireOrchestrationV2GetTurnItemResult>;
  readonly forceStopThread: (
    threadId: string,
    runId?: string,
  ) => Promise<WireOrchestrationV2ForceStopThreadResult>;
  readonly setThreadDraft: (threadId: string, draft: ComposerDraft) => void;
  readonly updateThreadDraft: (
    threadId: string,
    updater: (current: ComposerDraft) => ComposerDraft,
  ) => void;
  readonly clearSubmittedDraft: (threadId: string, expected: ClearSubmittedDraftExpected) => void;
  readonly setNewThreadDraftProjectId: (projectId: string | null) => void;
  readonly clearThreadDraft: (threadId: string) => void;
  readonly assignGitHobotnicaDraftThread: (draftId: string, threadId: string) => void;
  readonly insertGitHobotnicaDraft: (draftId: string, threadId: string) => boolean;
  readonly dismissGitHobotnicaDraft: (draftId: string) => void;
  readonly startDraftImageUploads: (
    draftKey: string,
    threadId: string,
    files: ReadonlyArray<File>,
  ) => void;
  readonly retryDraftImageUpload: (draftKey: string, threadId: string, uploadId: string) => void;
  readonly removeDraftImageUpload: (draftKey: string, uploadId: string) => void;
  readonly clearDraftUploads: (draftKey: string) => void;
  readonly setThreadScrollPosition: (threadId: string, position: ThreadScrollPosition) => void;
  readonly setLastError: (error: string | null) => void;
  readonly reset: () => void;
}

const SUPPORTED_IMAGE_MIME_TYPES = new Set<WireSupportedImageMimeType>([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
]);

function isSupportedImageMimeType(mimeType: string): mimeType is WireSupportedImageMimeType {
  return SUPPORTED_IMAGE_MIME_TYPES.has(mimeType as WireSupportedImageMimeType);
}

function defaultSetDocumentTitle(title: string): void {
  if (globalThis.document && globalThis.document.title !== title) {
    globalThis.document.title = title;
  }
}

function defaultReloadPage(): void {
  recordChunkReloadAttempt(readSessionStorage(), Date.now);
  globalThis.window?.location.reload();
}

function withDrainState(
  serverConfig: ServerConfigState,
  drainState: WireServerDrainState,
): ServerConfigState {
  if (serverConfig.config === null) return serverConfig;
  return { ...serverConfig, config: { ...serverConfig.config, drainState } };
}

function defaultGetViewportWidth(): number {
  return typeof globalThis.window?.innerWidth === "number" ? globalThis.window.innerWidth : 1920;
}

function createInitialInspectedChildState(): InspectedChildState {
  return {
    target: null,
    activeThread: createInitialActiveThreadState(),
    nativeWork: null,
    nativeLoading: false,
    nativeError: null,
    nativeRefreshedAtMs: null,
  };
}

function applyAutoOpenFleet(
  fleetOpenByThreadId: Readonly<Record<string, boolean>>,
  threadIds: ReadonlyArray<string>,
): Readonly<Record<string, boolean>> {
  let next: Record<string, boolean> | null = null;
  for (const threadId of threadIds) {
    if (threadId.length === 0) continue;
    if (fleetOpenByThreadId[threadId] === undefined) {
      if (next === null) next = { ...fleetOpenByThreadId };
      next[threadId] = true;
    }
  }
  return next ?? fleetOpenByThreadId;
}

const FORBIDDEN_RECORD_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function nonEmptyString(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function sanitizeOptionalFocusId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || FORBIDDEN_RECORD_KEYS.has(trimmed)) return null;
  return trimmed;
}

function validateCockpitUiCommand(raw: unknown): WireCockpitUiCommandEvent | null {
  if (typeof raw !== "object" || raw === null) return null;
  const record = raw as Readonly<Record<string, unknown>>;
  if (record.type === "insertDraft") {
    return validateGitHobotnicaInsertDraftCommand(record);
  }
  if (record.type !== "focus") return null;
  if (typeof record.threadId !== "string") return null;
  const threadId = record.threadId.trim();
  if (threadId.length === 0 || FORBIDDEN_RECORD_KEYS.has(threadId)) return null;
  const subagentId = sanitizeOptionalFocusId(record.subagentId);
  const childThreadId = sanitizeOptionalFocusId(record.childThreadId);
  const issuedAtMs =
    typeof record.issuedAtMs === "number" && Number.isFinite(record.issuedAtMs)
      ? record.issuedAtMs
      : Date.now();
  return {
    type: "focus",
    ...(record.mode === "follow" ? { mode: "follow" as const } : {}),
    threadId,
    subagentId,
    childThreadId,
    issuedAtMs,
  };
}

function extractRunIdFromWaveId(waveId: string | null | undefined): string | null {
  if (!waveId) return null;
  const marker = waveId.indexOf(":wave-");
  if (marker <= 0) return null;
  return waveId.slice(0, marker);
}

const MAX_THREAD_SUBAGENT_CACHES = 64;
// Matches the server's page ceiling so one 100-seat wave arrives in a single page.
const THREAD_SUBAGENTS_PAGE_LIMIT = 100;
const EMPTY_SUBAGENT_SUMMARIES: ReadonlyArray<WireOrchestrationV2SubagentSummary> = [];

function mergeSubagentSummaryPages(
  existing: ReadonlyArray<WireOrchestrationV2SubagentSummary>,
  incoming: ReadonlyArray<WireOrchestrationV2SubagentSummary>,
): ReadonlyArray<WireOrchestrationV2SubagentSummary> {
  const byKey = new Map<string, WireOrchestrationV2SubagentSummary>();
  for (const entry of existing) {
    byKey.set(entry.childThreadId ?? entry.subagentId, entry);
  }
  for (const entry of incoming) {
    byKey.set(entry.childThreadId ?? entry.subagentId, entry);
  }
  return [...byKey.values()];
}

function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const TERMINAL_OUTPUT_TAIL_CHARS = 64 * 1024;
const DRAFT_PERSIST_DEBOUNCE_MS = 250;
const HIGHLIGHT_WAVE_AUTO_CLEAR_MS = 2_200;
const EMPTY_COMPOSER_DRAFT: ComposerDraft = {
  text: "",
  attachments: [],
};
const INITIAL_FOCUS_NEEDS_YOU_TARGET: FocusNeedsYouTarget = {
  nonce: 0,
  childKey: null,
  requestId: null,
};

function isActiveProviderAuthPhase(phase: WireProviderAuthState["phase"]): boolean {
  return phase === "starting" || phase === "waiting" || phase === "verifying";
}

function applyOptimisticModelFavorite(
  currentFavorites: ReadonlyArray<WireModelFavorite> | null,
  provider: string,
  model: string,
  favorite: boolean,
): ReadonlyArray<WireModelFavorite> {
  const list = currentFavorites ?? [];
  const exists = list.some((entry) => entry.provider === provider && entry.model === model);
  if (favorite) {
    return exists ? list : [...list, { provider, model }];
  }
  return exists
    ? list.filter((entry) => !(entry.provider === provider && entry.model === model))
    : list;
}

function foldCarriageReturnLine(line: string): string {
  if (!line.includes("\r")) return line;
  const frames = line.split("\r");
  let row = "";
  for (let index = frames.length - 1; index >= 0; index -= 1) {
    let frame = frames[index]!;
    const clearMatch = /^\u001b\[(?:0|2)?K/u.exec(frame);
    if (clearMatch !== null) {
      frame = frame.slice(clearMatch[0].length);
      if (frame.length > row.length) {
        row += frame.slice(row.length).replace(/^[\udc00-\udfff]/u, " ");
      }
      break;
    }
    if (frame.length > row.length) {
      row += frame.slice(row.length).replace(/^[\udc00-\udfff]/u, " ");
    }
  }
  return row;
}

function tailCommandOutput(
  text: string,
  maxChars: number,
): { readonly text: string; readonly truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false };
  let start = text.length - maxChars;
  const newline = text.indexOf("\n", start);
  // Drop the partial first line unless that would discard most of the tail.
  if (newline !== -1 && newline - start < maxChars / 4) {
    return { text: text.slice(newline + 1), truncated: true };
  }
  const first = text.charCodeAt(start);
  if (first >= 0xdc00 && first <= 0xdfff) start += 1;
  return { text: text.slice(start), truncated: true };
}

function foldCommandOutputChunk(
  existingText: string,
  previousTrailingCr: boolean,
  chunk: string,
  maxChars = TERMINAL_OUTPUT_TAIL_CHARS,
): {
  readonly text: string;
  readonly trailingCr: boolean;
  readonly truncated: boolean;
} {
  let raw = previousTrailingCr ? `\r${chunk}` : chunk;
  let trailingCr = false;
  if (raw.endsWith("\r")) {
    trailingCr = true;
    raw = raw.slice(0, -1);
  }
  const normalized = raw.replaceAll("\r\n", "\n");
  const lastNewline = existingText.lastIndexOf("\n");
  const prefix = lastNewline === -1 ? "" : existingText.slice(0, lastNewline + 1);
  const currentLine = lastNewline === -1 ? existingText : existingText.slice(lastNewline + 1);
  const mergedLines = (currentLine + normalized).split("\n").map(foldCarriageReturnLine).join("\n");
  const tailed = tailCommandOutput(prefix + mergedLines, maxChars);
  return {
    text: tailed.text,
    trailingCr,
    truncated: tailed.truncated,
  };
}

function isTerminalWorktreePhase(phase: WireWorktreeSetupSnapshot["phase"]): boolean {
  return phase === "done" || phase === "failed" || phase === "cancelled";
}

function compareIsoTimestamps(left: string, right: string): number {
  const leftMs = Date.parse(left);
  const rightMs = Date.parse(right);
  if (Number.isFinite(leftMs) && Number.isFinite(rightMs) && leftMs !== rightMs) {
    return leftMs - rightMs;
  }
  return left.localeCompare(right);
}

function isThreadNotFoundRpcError(error: CockpitRpcError): boolean {
  return (
    error.kind === "fail" &&
    error.tag === "OrchestrationV2GetThreadProjectionError" &&
    typeof error.rawError === "object" &&
    error.rawError !== null &&
    (error.rawError as { reason?: unknown }).reason === "not_found"
  );
}

const PENDING_LAUNCH_KEY = "hobotnica.cockpit.v1.pendingLaunch";
const NEW_THREAD_DRAFT_KEY = "__draft__";
const EARLIER_LAUNCH_NOTICE = "An earlier launch of this draft already started.";

function sameDraftAttachments(draft: ComposerDraft, sortedIds: ReadonlyArray<string>): boolean {
  return (
    draft.attachments.length === sortedIds.length &&
    draft.attachments
      .map(({ id }) => id)
      .toSorted()
      .every((id, index) => id === sortedIds[index])
  );
}

function launchFingerprint(input: LaunchInput): string {
  const message = input.initialMessage;
  return JSON.stringify(
    [
      input.projectId,
      input.title,
      input.reuseExistingThread,
      message?.text,
      message?.attachments.map((attachment) => attachment.id).toSorted(),
      message?.suppressedRosterIds?.toSorted() ?? [],
      message?.context,
      input.modelSelection,
      input.workspaceStrategy,
      input.runtimeMode,
      input.interactionMode,
      ...(input.selectionSource === undefined ? [] : [input.selectionSource]),
    ],
    (_key, value: unknown) =>
      value !== null && typeof value === "object" && !Array.isArray(value)
        ? Object.fromEntries(
            Object.entries(value).toSorted(([left], [right]) =>
              left < right ? -1 : Number(left > right),
            ),
          )
        : value,
  );
}

function readPendingLaunches(): Map<string, PendingLaunch> {
  const launches = new Map<string, PendingLaunch>();
  try {
    const raw = readSessionStorage()?.getItem(PENDING_LAUNCH_KEY);
    if (!raw) return launches;
    const stored = JSON.parse(raw) as PendingLaunch | PendingLaunch[];
    for (const pending of Array.isArray(stored) ? stored : [stored]) {
      const { input, fingerprint } = pending;
      if (
        typeof input.commandId === "string" &&
        typeof input.threadId === "string" &&
        typeof input.projectId === "string" &&
        (input.initialMessage === undefined ||
          typeof input.initialMessage.messageId === "string") &&
        fingerprint === launchFingerprint(input)
      ) {
        launches.set(input.projectId, { ...pending, mayHaveCommitted: true });
      }
    }
  } catch {
    // A malformed or unavailable tab session has no launch to replay.
  }
  return launches;
}

function persistPendingLaunches(launches: ReadonlyMap<string, PendingLaunch>): void {
  try {
    const session = readSessionStorage();
    if (launches.size === 0) session?.removeItem(PENDING_LAUNCH_KEY);
    else session?.setItem(PENDING_LAUNCH_KEY, JSON.stringify([...launches.values()]));
  } catch {
    // Keep the receipt identity in memory when session storage is unavailable.
  }
}

function isPreAcceptanceLaunchError(error: unknown): boolean {
  if (!(error instanceof CockpitRpcError) || error.kind !== "fail") return false;
  const raw = error.rawError as
    | {
        readonly operation?: string;
        readonly cause?: {
          readonly name?: string;
          readonly _tag?: string;
          readonly operation?: string;
        };
      }
    | undefined;
  switch (raw?.operation ?? raw?.cause?.operation) {
    case "resolve-project":
    case "read-receipt":
    case "generate-metadata":
    case "provision-worktree":
    case "run-setup-script":
    case "validate-provider":
    case "claim-attachments":
    case "validate-branch":
      return true;
  }
  return /^ThreadLaunch(?:BaseRef|BranchExists|BranchConflict|NotRepository)Error$/.test(
    raw?.cause?.name ?? raw?.cause?._tag ?? error.tag ?? "",
  );
}

export function createCockpitStore(deps: CockpitStoreDependencies = {}) {
  const createRpcClient = deps.createRpcClient ?? ((options) => new CockpitRpcClient(options));
  const bootstrapLocalAuth = deps.bootstrapLocalAuth ?? defaultBootstrapLocalAuth;
  const fetchAuthSessionHttp = deps.fetchAuthSession ?? defaultFetchAuthSession;
  const signInWithTokenHttp = deps.signInWithToken ?? defaultSignInWithToken;
  const signOutSessionHttp = deps.signOutSession ?? defaultSignOutSession;
  const fetchShellSnapshotHttp = deps.fetchShellSnapshot ?? defaultFetchShellSnapshot;
  const fetchThreadHistoryHttp = deps.fetchThreadHistory ?? defaultFetchThreadHistory;
  const uploadAttachmentFileHttp = deps.uploadAttachmentFile ?? defaultUploadAttachmentFile;
  const storage = deps.storage;
  const setDocumentTitle = deps.setDocumentTitle ?? defaultSetDocumentTitle;
  const getViewportWidth = deps.getViewportWidth ?? defaultGetViewportWidth;
  const reloadPage = deps.reloadPage ?? defaultReloadPage;
  const uiCommandsWindowId = newClientId("cockpit-win");

  let rpcClient: CockpitRpcClient | null = null;
  const serverConfigStream = new ManagedRpcStream("subscribeServerConfig");
  const shellStream = new ManagedRpcStream("orchestration.subscribeShell");
  const threadStream = new ManagedRpcStream("orchestration.subscribeThread");
  const inspectedChildStream = new ManagedRpcStream("orchestration.subscribeThread");
  const telemetryStream = new ManagedRpcStream("orchestration.subscribeSubagentTelemetry");
  const uiCommandsStream = new ManagedRpcStream("cockpit.subscribeUiCommands");
  const pullRequestsRefreshStream = new ManagedRpcStream(
    "pullRequests.subscribeLinkedThreadRefreshes",
  );
  let shellResyncInFlight: symbol | null = null;
  let knownProjectIdentitiesSequence: number | null = null;
  let unavailableThreadId: string | null = null;
  const historyCursorRefreshAttempted = { active: false, inspected: false };
  let initializeInFlight: Promise<WireLocalAuthSessionState> | null = null;
  let storeEpoch = 0;
  let nativeWorkRequestId = 0;
  let inspectedChildGenerationCounter = 0;
  let pendingFocus: { readonly threadId: string; readonly subagentId: string } | null = null;
  const threadSubagentsRequests = new Map<string, symbol>();
  const evictThreadSubagents = (
    cache: CockpitStoreState["threadSubagentsByThreadId"],
    threadId: string,
  ) => {
    threadSubagentsRequests.delete(threadId);
    if (!Object.hasOwn(cache, threadId)) return cache;
    const { [threadId]: _removed, ...remaining } = cache;
    return remaining;
  };
  let draftPersistTimer: ReturnType<typeof setTimeout> | null = null;
  const dirtyDraftKeys = new Set<string>();
  let boardNotesPersistTimer: ReturnType<typeof setTimeout> | null = null;
  let boardNotesPersistDirty = false;
  let highlightWaveTimer: ReturnType<typeof setTimeout> | null = null;
  const commandOutputSubs = new Map<string, RpcSubscriptionHandle>();
  const commandOutputTrailingCr = new Map<string, boolean>();
  const desiredCommandOutputs = new Map<
    string,
    { readonly threadId: string; readonly itemId: string }
  >();
  const worktreeSetupSubs = new Map<string, RpcSubscriptionHandle>();
  const desiredWorktreeSetups = new Map<
    string,
    { readonly ignoreTerminalBefore?: string | null; seenNonNull: boolean }
  >();
  let projectClonesSub: RpcSubscriptionHandle | null = null;
  let projectClonesRefCount = 0;
  const providerAuthSubs = new Map<string, RpcSubscriptionHandle>();
  const providerAuthRefCounts = new Map<string, number>();
  const providerAuthWriteSeq = new Map<string, number>();
  const pendingFavoritesByKey = new Map<
    string,
    {
      readonly provider: string;
      readonly model: string;
      favorite: boolean;
      baselineFavorite: boolean;
      inFlightCount: number;
    }
  >();
  const pendingFavoriteChains = new Map<string, Promise<unknown>>();
  let draftUploadRunSeq = 0;
  const draftUploadRunToken = new Map<string, number>();

  const persistedNav = readPersistedNavigation(storage);
  const persistedDrafts = readPersistedDrafts(storage);
  const persistedScroll = readPersistedScrollPositions(storage);
  const persistedUiPrefs = readPersistedUiPrefs(storage);

  const initialServerConfig = createInitialServerConfigState();
  const initialShell = createInitialShellState();
  const initialActiveThread =
    persistedNav.activeThreadId !== null
      ? selectActiveThreadState(createInitialActiveThreadState(), persistedNav.activeThreadId)
      : createInitialActiveThreadState();

  function disposeCoreStreams() {
    serverConfigStream.dispose();
    shellStream.dispose();
    threadStream.dispose();
    inspectedChildStream.dispose();
    telemetryStream.dispose();
    uiCommandsStream.dispose();
    pullRequestsRefreshStream.dispose();
  }

  function unsubscribeAllCommandOutputs(clearDesired = true) {
    for (const handle of commandOutputSubs.values()) {
      handle.unsubscribe();
    }
    commandOutputSubs.clear();
    commandOutputTrailingCr.clear();
    if (clearDesired) {
      desiredCommandOutputs.clear();
    }
  }

  function unsubscribeAllWorktreeSetups(clearDesired = true) {
    for (const handle of worktreeSetupSubs.values()) {
      handle.unsubscribe();
    }
    worktreeSetupSubs.clear();
    if (clearDesired) {
      desiredWorktreeSetups.clear();
    }
  }

  function unsubscribeProjectClonesInternal(clearDesired = true) {
    projectClonesSub?.unsubscribe();
    projectClonesSub = null;
    if (clearDesired) {
      projectClonesRefCount = 0;
    }
  }

  function unsubscribeAllProviderAuths(clearDesired = true) {
    for (const handle of providerAuthSubs.values()) {
      handle.unsubscribe();
    }
    providerAuthSubs.clear();
    if (clearDesired) {
      providerAuthRefCounts.clear();
    }
  }

  function teardownStreams(clearDesired = true) {
    disposeCoreStreams();
    shellResyncInFlight = null;
    unsubscribeAllCommandOutputs(clearDesired);
    unsubscribeAllWorktreeSetups(clearDesired);
    unsubscribeProjectClonesInternal(clearDesired);
    unsubscribeAllProviderAuths(clearDesired);
  }

  function clearHighlightWaveTimer() {
    if (highlightWaveTimer !== null) {
      clearTimeout(highlightWaveTimer);
      highlightWaveTimer = null;
    }
  }

  function applyCommandOutputFrame(
    existing: CommandOutputTail | undefined,
    threadId: string,
    itemId: string,
    frame: WireCommandOutputFrame,
  ): CommandOutputTail {
    const baseText = frame.kind === "replace" ? "" : (existing?.text ?? "");
    const baseTrailingCr =
      frame.kind === "replace" ? false : (commandOutputTrailingCr.get(itemId) ?? false);
    const baseTruncated =
      frame.kind === "replace" ? frame.truncated : (existing?.truncated ?? false);
    const folded = foldCommandOutputChunk(baseText, baseTrailingCr, frame.text);
    commandOutputTrailingCr.set(itemId, folded.trailingCr);
    const frameDroppedLines =
      typeof frame.droppedLines === "number" &&
      Number.isFinite(frame.droppedLines) &&
      frame.droppedLines > 0
        ? Math.floor(frame.droppedLines)
        : undefined;
    const droppedLines =
      frame.kind === "replace"
        ? frameDroppedLines
        : frameDroppedLines !== undefined
          ? Math.max(existing?.droppedLines ?? 0, frameDroppedLines)
          : existing?.droppedLines;
    return {
      itemId,
      threadId,
      text: folded.text,
      truncated: baseTruncated || frame.truncated || folded.truncated,
      ...(droppedLines === undefined ? {} : { droppedLines }),
      running: frame.running,
    };
  }

  return create<CockpitStoreState>((set, get) => {
    const cancelDraftPersistTimer = () => {
      if (draftPersistTimer !== null) {
        clearTimeout(draftPersistTimer);
        draftPersistTimer = null;
      }
      dirtyDraftKeys.clear();
    };

    const cancelBoardNotesPersistTimer = () => {
      if (boardNotesPersistTimer !== null) {
        clearTimeout(boardNotesPersistTimer);
        boardNotesPersistTimer = null;
      }
      boardNotesPersistDirty = false;
    };

    const flushPersistedDrafts = () => {
      if (draftPersistTimer !== null) {
        clearTimeout(draftPersistTimer);
        draftPersistTimer = null;
      }
      if (dirtyDraftKeys.size === 0) return;
      const { draftsByThreadId } = get();
      for (const threadId of dirtyDraftKeys) {
        const draft = Object.hasOwn(draftsByThreadId, threadId)
          ? draftsByThreadId[threadId]
          : undefined;
        const saved =
          draft === undefined
            ? removePersistedDraft(threadId, storage)
            : writePersistedDraft(threadId, draft, storage);
        if (saved) dirtyDraftKeys.delete(threadId);
      }
      prunePersistedDrafts(storage);
    };

    const flushPersistedBoardNotes = (forceIfNonEmpty = false) => {
      if (boardNotesPersistTimer !== null) {
        clearTimeout(boardNotesPersistTimer);
        boardNotesPersistTimer = null;
      }
      const dirty = boardNotesPersistDirty;
      boardNotesPersistDirty = false;
      const notes = get().boardOperatorNotesByKey;
      if (!dirty && !(forceIfNonEmpty && Object.keys(notes).length > 0)) return;
      writePersistedBoardOperatorNotes(notes, storage);
    };

    const schedulePersistedDraftsWrite = (threadId: string) => {
      dirtyDraftKeys.add(threadId);
      if (draftPersistTimer !== null) clearTimeout(draftPersistTimer);
      draftPersistTimer = setTimeout(flushPersistedDrafts, DRAFT_PERSIST_DEBOUNCE_MS);
    };

    const schedulePersistedBoardNotesWrite = () => {
      boardNotesPersistDirty = true;
      if (boardNotesPersistTimer !== null) {
        clearTimeout(boardNotesPersistTimer);
      }
      boardNotesPersistTimer = setTimeout(() => {
        boardNotesPersistTimer = null;
        if (!boardNotesPersistDirty) return;
        boardNotesPersistDirty = false;
        writePersistedBoardOperatorNotes(get().boardOperatorNotesByKey, storage);
      }, DRAFT_PERSIST_DEBOUNCE_MS);
    };

    const flushPersistedWorkOnPageHide = () => {
      flushPersistedDrafts();
      flushPersistedBoardNotes();
    };

    if (typeof globalThis.window?.addEventListener === "function") {
      globalThis.window.addEventListener("pagehide", flushPersistedWorkOnPageHide);
    }

    const allocateInspectedChildGeneration = (currentGeneration = 0): number => {
      inspectedChildGenerationCounter =
        Math.max(inspectedChildGenerationCounter, currentGeneration) + 1;
      return inspectedChildGenerationCounter;
    };

    const createClearedInspectedChildState = (): InspectedChildState => ({
      ...createInitialInspectedChildState(),
      activeThread: {
        ...createInitialActiveThreadState(),
        snapshotGeneration: allocateInspectedChildGeneration(
          get().inspectedChild.activeThread.snapshotGeneration,
        ),
      },
    });

    // Cursor-only frames update these resume points without publishing new UI snapshots.
    const threadCursors = new Map<
      "active" | "inspected",
      Pick<ActiveThreadState, "threadId" | "snapshotGeneration" | "lastSequence"> & {
        sequence: number;
      }
    >();
    let shellCursor: { base: ShellState["cursor"]; sequence: number } | null = null;
    let shellStreamError: string | null = null;
    let shellReadyForLaunch = false;
    type ThreadLink = { readonly threadId: string; readonly warm: boolean };
    let pendingThreadLink: ThreadLink | null = null;
    let resolvingThreadLink: ThreadLink | null = null;
    const pendingLaunches = readPendingLaunches();
    let newThreadDraftProjectId: string | null = null;

    const recoverHistoryCursor = (stream: "active" | "inspected", error: unknown) => {
      const invalidCursor =
        error instanceof CockpitHttpError &&
        error.status === 400 &&
        (error.reason === "invalid_history_cursor" || error.code === "invalid_history_cursor");
      const refresh = invalidCursor && !historyCursorRefreshAttempted[stream];
      if (refresh) {
        historyCursorRefreshAttempted[stream] = true;
        threadCursors.delete(stream);
      }
      const message = errorMessageOf(error);
      return {
        refresh,
        message,
        patch: {
          loadingOlderHistory: false,
          ...(invalidCursor ? { historyCursor: null, hasMoreHistory: false } : {}),
          ...(refresh ? { lastSequence: null, synchronized: false } : { error: message }),
        },
      };
    };

    const readThreadCursor = (stream: "active" | "inspected", state: ActiveThreadState) => {
      const cursor = threadCursors.get(stream);
      return cursor?.threadId === state.threadId &&
        cursor.snapshotGeneration === state.snapshotGeneration &&
        cursor.lastSequence === state.lastSequence
        ? cursor.sequence
        : state.lastSequence;
    };

    const foldThreadFrames = (
      stream: "active" | "inspected",
      current: ActiveThreadState,
      threadId: string,
      frames: ReadonlyArray<WireOrchestrationV2RawThreadStreamItem>,
    ) => {
      if (current.threadId !== threadId) return current;
      const cursor = readThreadCursor(stream, current);
      let next = cursor === current.lastSequence ? current : { ...current, lastSequence: cursor };
      for (const frame of frames) {
        const applied = applyThreadStreamItem(next, threadId, frame);
        next =
          stream === "inspected" && applied.snapshotGeneration !== next.snapshotGeneration
            ? {
                ...applied,
                snapshotGeneration: allocateInspectedChildGeneration(applied.snapshotGeneration),
              }
            : applied;
      }
      if (next === current) return current;
      if (
        next.projection === current.projection &&
        shallow(current, { ...next, lastSequence: current.lastSequence })
      ) {
        if (next.lastSequence !== null && next.lastSequence !== current.lastSequence) {
          threadCursors.set(stream, {
            threadId: current.threadId,
            snapshotGeneration: current.snapshotGeneration,
            lastSequence: current.lastSequence,
            sequence: next.lastSequence,
          });
        }
        return current;
      }
      threadCursors.delete(stream);
      return next;
    };

    const readShellCursor = (shell: ShellState) =>
      shellCursor?.base === shell.cursor ? shellCursor.sequence : shell.cursor;

    const syncShellDerived = (shell: ShellState) => {
      indexChildNeedsYouCounts(shell.threadsById);
      const globalNeedsYouCount = selectGlobalNeedsYouCount(shell);
      setDocumentTitle(formatCockpitDocumentTitle(globalNeedsYouCount));
      return { shell, globalNeedsYouCount };
    };

    const handleHttpAuthError = (error: unknown): boolean => {
      if (!(error instanceof CockpitHttpError) || error.status !== 401) return false;
      if (rpcClient !== null) {
        rpcClient.markUnauthenticated();
      } else {
        syncServerTheme(null, { storage });
        set({
          ...INITIAL_ATTENTION_STATE,
          authStatus: "unauthenticated",
          connectionState: "unauthenticated",
          serverTheme: null,
        });
      }
      return true;
    };

    const ensureRpcClient = (): CockpitRpcClient => {
      if (rpcClient !== null) return rpcClient;
      rpcClient = createRpcClient({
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
            rpcClient = null;
            syncServerTheme(null, { storage });
            set({
              ...INITIAL_ATTENTION_STATE,
              connectionState: "unauthenticated",
              authStatus: "unauthenticated",
              serverTheme: null,
            });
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
          commandOutputSubs.clear();
          worktreeSetupSubs.clear();
          projectClonesSub = null;
          providerAuthSubs.clear();
        },
        onDefect: (error) => {
          set({ lastError: error.message });
        },
      });
      return rpcClient;
    };

    const requireConnectedClient = (): CockpitRpcClient => {
      const client = ensureRpcClient();
      return client;
    };

    const attachCommandOutputSubscription = (threadId: string, itemId: string) => {
      const client = rpcClient;
      if (client === null || client.connectionState !== "connected") return;
      commandOutputSubs.get(itemId)?.unsubscribe();
      const handle = client.subscribe(
        "orchestration.subscribeCommandOutput",
        { threadId, itemId },
        {
          onValue: (frame) => {
            set((state) => ({
              commandOutputsByItemId: {
                ...state.commandOutputsByItemId,
                [itemId]: applyCommandOutputFrame(
                  state.commandOutputsByItemId[itemId],
                  threadId,
                  itemId,
                  frame,
                ),
              },
            }));
            if (!frame.running) {
              desiredCommandOutputs.delete(itemId);
            }
          },
          onEnd: () => {
            commandOutputSubs.delete(itemId);
            desiredCommandOutputs.delete(itemId);
            commandOutputTrailingCr.delete(itemId);
            set((state) => {
              const current = state.commandOutputsByItemId[itemId];
              if (current === undefined || !current.running) return state;
              return {
                commandOutputsByItemId: {
                  ...state.commandOutputsByItemId,
                  [itemId]: { ...current, running: false },
                },
              };
            });
          },
          onError: (error) => {
            commandOutputSubs.delete(itemId);
            if (
              error.kind !== "disconnected" &&
              rpcClient !== null &&
              rpcClient.connectionState === "connected"
            ) {
              desiredCommandOutputs.delete(itemId);
              set({ lastError: error.message });
            }
          },
        },
      );
      commandOutputSubs.set(itemId, handle);
    };

    const attachWorktreeSetupSubscription = (threadId: string) => {
      const client = rpcClient;
      if (client === null || client.connectionState !== "connected") return;
      worktreeSetupSubs.get(threadId)?.unsubscribe();
      const handle = client.subscribe(
        "orchestration.subscribeWorktreeSetup",
        { threadId },
        {
          onValue: (snapshot) => {
            const desired = desiredWorktreeSetups.get(threadId);
            if (snapshot === null) {
              // Server's forkIn calls setupTracker.begin asynchronously; do not drop before a real snapshot arrives.
              if (desired !== undefined && !desired.seenNonNull) {
                return;
              }
              set((state) => ({
                worktreeSetupByThreadId: {
                  ...state.worktreeSetupByThreadId,
                  [threadId]: null,
                },
              }));
              desiredWorktreeSetups.delete(threadId);
              worktreeSetupSubs.get(threadId)?.unsubscribe();
              worktreeSetupSubs.delete(threadId);
              return;
            }

            const isTerminal = isTerminalWorktreePhase(snapshot.phase);
            if (isTerminal && desired?.ignoreTerminalBefore != null) {
              const snapshotTs = snapshot.endedAt ?? snapshot.startedAt;
              if (
                compareIsoTimestamps(snapshotTs, desired.ignoreTerminalBefore) <= 0 ||
                compareIsoTimestamps(snapshot.startedAt, desired.ignoreTerminalBefore) <= 0
              ) {
                return;
              }
            }

            if (desired !== undefined) {
              desired.seenNonNull = true;
            }
            set((state) => ({
              worktreeSetupByThreadId: {
                ...state.worktreeSetupByThreadId,
                [threadId]: snapshot,
              },
            }));
            if (isTerminal) {
              desiredWorktreeSetups.delete(threadId);
              worktreeSetupSubs.get(threadId)?.unsubscribe();
              worktreeSetupSubs.delete(threadId);
            }
          },
          onEnd: () => {
            worktreeSetupSubs.delete(threadId);
            desiredWorktreeSetups.delete(threadId);
          },
          onError: (error) => {
            worktreeSetupSubs.delete(threadId);
            if (
              error.kind !== "disconnected" &&
              rpcClient !== null &&
              rpcClient.connectionState === "connected"
            ) {
              desiredWorktreeSetups.delete(threadId);
              set({ lastError: error.message });
            }
          },
        },
      );
      worktreeSetupSubs.set(threadId, handle);
    };

    const subscribeToWorktreeSetup = (
      threadId: string,
      options?: SubscribeWorktreeSetupOptions,
    ) => {
      desiredWorktreeSetups.set(threadId, {
        ...(options?.ignoreTerminalBefore === undefined
          ? {}
          : { ignoreTerminalBefore: options.ignoreTerminalBefore }),
        seenNonNull: false,
      });
      attachWorktreeSetupSubscription(threadId);
    };

    const nextProviderAuthSeq = (instanceId: string): number => {
      const next = (providerAuthWriteSeq.get(instanceId) ?? 0) + 1;
      providerAuthWriteSeq.set(instanceId, next);
      return next;
    };

    const applyUnaryProviderAuth = (
      instanceId: string,
      epoch: number,
      requestSeq: number,
      authState: WireProviderAuthState,
    ): boolean => {
      if (epoch !== storeEpoch || providerAuthWriteSeq.get(instanceId) !== requestSeq) {
        return false;
      }
      set((state) => ({
        providerAuthByInstanceId: {
          ...state.providerAuthByInstanceId,
          [instanceId]: authState,
        },
      }));
      return true;
    };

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

    const removePendingUploadEntry = (
      map: Readonly<Record<string, ReadonlyArray<PendingDraftUpload>>>,
      draftKey: string,
      uploadId: string,
    ): Readonly<Record<string, ReadonlyArray<PendingDraftUpload>>> => {
      const current = map[draftKey];
      if (!current) return map;
      const nextList = current.filter((entry) => entry.id !== uploadId);
      if (nextList.length === current.length) return map;
      if (nextList.length === 0) {
        const { [draftKey]: _removed, ...rest } = map;
        return rest;
      }
      return { ...map, [draftKey]: nextList };
    };

    const runDraftUpload = (draftKey: string, threadId: string, entry: PendingDraftUpload) => {
      const epoch = storeEpoch;
      draftUploadRunSeq += 1;
      const runToken = draftUploadRunSeq;
      draftUploadRunToken.set(entry.id, runToken);
      void get()
        .uploadAttachment(threadId, entry.file)
        .then((attachment) => {
          if (epoch !== storeEpoch || draftUploadRunToken.get(entry.id) !== runToken) return;
          draftUploadRunToken.delete(entry.id);
          let committed = false;
          set((state) => {
            const existing = state.pendingUploadsByDraftKey[draftKey];
            if (!existing?.some((item) => item.id === entry.id && item.status === "uploading")) {
              return state;
            }
            committed = true;
            const currentDraft = state.draftsByThreadId[draftKey] ?? EMPTY_COMPOSER_DRAFT;
            return {
              pendingUploadsByDraftKey: removePendingUploadEntry(
                state.pendingUploadsByDraftKey,
                draftKey,
                entry.id,
              ),
              draftsByThreadId: {
                ...state.draftsByThreadId,
                [draftKey]: {
                  ...currentDraft,
                  attachments: [...currentDraft.attachments, attachment],
                  updatedAtMs: Date.now(),
                },
              },
            };
          });
          if (committed) {
            schedulePersistedDraftsWrite(draftKey);
          }
        })
        .catch((error: unknown) => {
          if (epoch !== storeEpoch || draftUploadRunToken.get(entry.id) !== runToken) return;
          draftUploadRunToken.delete(entry.id);
          const message = errorMessageOf(error);
          set((state) => {
            const existing = state.pendingUploadsByDraftKey[draftKey];
            if (!existing?.some((item) => item.id === entry.id && item.status === "uploading")) {
              return state;
            }
            return {
              pendingUploadsByDraftKey: {
                ...state.pendingUploadsByDraftKey,
                [draftKey]: existing.map((item) =>
                  item.id === entry.id
                    ? { ...item, status: "failed" as const, error: message }
                    : item,
                ),
              },
            };
          });
        });
    };

    const attachProjectClonesSubscription = () => {
      const client = rpcClient;
      if (client === null || client.connectionState !== "connected") return;
      if (projectClonesSub !== null) return;
      const handle = client.subscribe(
        "subscribeProjectClones",
        {},
        {
          onValue: (snapshots) => {
            const next: Record<string, WireProjectCloneSnapshot> = {};
            for (const snapshot of snapshots) {
              next[snapshot.projectId] = snapshot;
            }
            set({ projectClonesById: next });
          },
          onEnd: () => {
            if (projectClonesSub !== handle) return;
            projectClonesSub = null;
          },
          onError: (error) => {
            if (projectClonesSub !== handle) return;
            projectClonesSub = null;
            if (
              error.kind !== "disconnected" &&
              rpcClient !== null &&
              rpcClient.connectionState === "connected"
            ) {
              set({ lastError: error.message });
            }
          },
        },
      );
      projectClonesSub = handle;
    };

    const attachProviderAuthSubscription = (instanceId: string) => {
      const client = rpcClient;
      if (client === null || client.connectionState !== "connected") return;
      if (providerAuthSubs.has(instanceId)) return;
      const handle = client.subscribe(
        "provider.auth.subscribe",
        { instanceId },
        {
          onValue: (authState) => {
            nextProviderAuthSeq(instanceId);
            set((state) => ({
              providerAuthByInstanceId: {
                ...state.providerAuthByInstanceId,
                [instanceId]: authState,
              },
            }));
          },
          onEnd: () => {
            if (providerAuthSubs.get(instanceId) !== handle) return;
            providerAuthSubs.delete(instanceId);
          },
          onError: (error) => {
            if (providerAuthSubs.get(instanceId) !== handle) return;
            providerAuthSubs.delete(instanceId);
            if (
              error.kind !== "disconnected" &&
              rpcClient !== null &&
              rpcClient.connectionState === "connected"
            ) {
              set({ lastError: error.message });
            }
          },
        },
      );
      providerAuthSubs.set(instanceId, handle);
    };

    const startServerConfigSubscription = () => {
      const client = rpcClient;
      if (client === null || client.connectionState !== "connected") return;
      serverConfigStream.start(
        client,
        { providerStatusDeltas: true },
        {
          onValue: (event) => {
            let nextServerTheme: WireServerTheme | undefined;
            set((state) => {
              let serverConfig = applyServerConfigEvent(state.serverConfig, event);
              if (pendingFavoritesByKey.size > 0 && serverConfig.settings !== null) {
                const merged = applyPendingModelFavorites(serverConfig.settings);
                if (merged !== null && merged !== serverConfig.settings) {
                  serverConfig = applyServerSettings(serverConfig, merged);
                }
              }
              const resolvedTheme =
                event.type === "snapshot" ? serverConfig.config?.theme : undefined;
              if (resolvedTheme !== undefined) {
                nextServerTheme = resolvedTheme;
              }
              return {
                serverConfig,
                ...(resolvedTheme !== undefined ? { serverTheme: resolvedTheme } : {}),
                ...(state.bundleBuildInfo === null && serverConfig.config?.buildInfo !== undefined
                  ? { bundleBuildInfo: serverConfig.config.buildInfo }
                  : {}),
                environment: serverConfig.environment,
                providers: serverConfig.providers,
                settings: serverConfig.settings,
                modelRefreshErrors: clearRecoveredModelRefreshErrors(
                  state.modelRefreshErrors,
                  event,
                ),
              };
            });
            if (nextServerTheme !== undefined) {
              syncServerTheme(nextServerTheme, { storage });
            }
          },
          onError: (error) => {
            set({ lastError: error.message });
          },
        },
        startServerConfigSubscription,
      );
    };

    const subscribeToActiveThread = (threadId: string, allowResume: boolean) => {
      const client = rpcClient;
      if (client === null || client.connectionState !== "connected") return;

      const currentActive = get().activeThread;
      const cursor = readThreadCursor("active", currentActive);
      const canResume =
        allowResume &&
        currentActive.threadId === threadId &&
        currentActive.projection !== null &&
        cursor !== null;

      const applyFrames = (frames: ReadonlyArray<WireOrchestrationV2RawThreadStreamItem>) => {
        set((state) => {
          const activeThread = foldThreadFrames("active", state.activeThread, threadId, frames);
          const threadSubagentsByThreadId =
            activeThread.projection?.thread.deletedAt != null
              ? evictThreadSubagents(state.threadSubagentsByThreadId, threadId)
              : state.threadSubagentsByThreadId;
          const fleetOpenByThreadId =
            activeThread.projection !== null && activeThread.projection.subagents.length > 0
              ? applyAutoOpenFleet(state.fleetOpenByThreadId, [threadId])
              : state.fleetOpenByThreadId;
          const lastError = frames.some(
            (frame) => frame.kind === "snapshot" || frame.kind === "synchronized",
          )
            ? null
            : state.lastError;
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
          if (
            activeThread === state.activeThread &&
            threadSubagentsByThreadId === state.threadSubagentsByThreadId &&
            fleetOpenByThreadId === state.fleetOpenByThreadId &&
            lastError === state.lastError
          ) {
            return state;
          }
          return {
            activeThread,
            fleetOpenByThreadId,
            lastError,
            threadSubagentsByThreadId,
            ...(compareKeys === undefined
              ? {}
              : {
                  compareOpen: compareKeys.length >= 2,
                  compareSeatKeysByThreadId:
                    compareKeys.length >= 2 ? { [threadId]: compareKeys } : {},
                }),
          };
        });
        reconcilePendingFocus();
      };

      threadStream.start(
        client,
        {
          threadId,
          requestCompletionMarker: true,
          acceptBoundedSnapshot: true,
          acceptDeferredWork: true,
          acceptRunLedgerUpdates: true,
          ...(canResume ? { afterSequence: cursor } : {}),
        },
        {
          onValue: (frame) => applyFrames([frame]),
          onChunkBatch: applyFrames,
          isTerminal: isThreadNotFoundRpcError,
          onError: (error) => {
            const unavailable = isThreadNotFoundRpcError(error);
            if (unavailable) {
              unavailableThreadId = threadId;
              writePersistedNavigation({ activeThreadId: null }, storage);
            }
            set((state) => ({
              activeThread:
                state.activeThread.threadId === threadId
                  ? {
                      ...(unavailable
                        ? selectActiveThreadState(state.activeThread, threadId)
                        : state.activeThread),
                      synchronized: false,
                      error: error.message,
                      unavailable,
                    }
                  : state.activeThread,
              ...(unavailable ? {} : { lastError: error.message }),
            }));
          },
        },
        () => {
          if (get().activeThreadId === threadId && unavailableThreadId !== threadId) {
            subscribeToActiveThread(threadId, true);
          }
        },
      );
    };

    const subscribeToInspectedChild = (childThreadId: string, allowResume: boolean) => {
      const client = rpcClient;
      if (client === null || client.connectionState !== "connected") return;

      const currentChild = get().inspectedChild.activeThread;
      const cursor = readThreadCursor("inspected", currentChild);
      const canResume =
        allowResume &&
        currentChild.threadId === childThreadId &&
        currentChild.projection !== null &&
        cursor !== null;

      const applyFrames = (frames: ReadonlyArray<WireOrchestrationV2RawThreadStreamItem>) => {
        set((state) => {
          if (state.inspectedChild.target?.childThreadId !== childThreadId) return state;
          const current = state.inspectedChild.activeThread;
          const activeThread = foldThreadFrames("inspected", current, childThreadId, frames);
          const threadSubagentsByThreadId =
            activeThread.projection?.thread.deletedAt != null
              ? evictThreadSubagents(state.threadSubagentsByThreadId, childThreadId)
              : state.threadSubagentsByThreadId;
          return activeThread === current &&
            threadSubagentsByThreadId === state.threadSubagentsByThreadId
            ? state
            : {
                inspectedChild: { ...state.inspectedChild, activeThread },
                threadSubagentsByThreadId,
              };
        });
      };

      inspectedChildStream.start(
        client,
        {
          threadId: childThreadId,
          requestCompletionMarker: true,
          acceptBoundedSnapshot: true,
          acceptDeferredWork: true,
          acceptRunLedgerUpdates: true,
          ...(canResume ? { afterSequence: cursor } : {}),
        },
        {
          onValue: (frame) => applyFrames([frame]),
          onChunkBatch: applyFrames,
          isTerminal: isThreadNotFoundRpcError,
          onError: (error) => {
            const unavailable = isThreadNotFoundRpcError(error);
            set((state) => {
              if (state.inspectedChild.target?.childThreadId !== childThreadId) {
                return state;
              }
              const current = state.inspectedChild.activeThread;
              const activeThread = unavailable
                ? {
                    ...selectActiveThreadState(current, childThreadId),
                    snapshotGeneration: allocateInspectedChildGeneration(
                      current.snapshotGeneration,
                    ),
                  }
                : current;
              return {
                inspectedChild: {
                  ...state.inspectedChild,
                  activeThread: {
                    ...activeThread,
                    synchronized: false,
                    error: error.message,
                    unavailable,
                  },
                },
              };
            });
          },
        },
        () => {
          const { target, activeThread } = get().inspectedChild;
          if (target?.childThreadId === childThreadId && !activeThread.unavailable) {
            subscribeToInspectedChild(childThreadId, true);
          }
        },
      );
    };

    const resyncShellViaHttpAndResubscribe = async () => {
      if (shellResyncInFlight !== null) return;
      const request = Symbol();
      const client = rpcClient;
      shellResyncInFlight = request;
      try {
        const response = await fetchShellSnapshotHttp({
          omitIdleSubagents: "1",
          omitOlderSettled: "1",
        });
        if (shellResyncInFlight !== request || rpcClient !== client) return;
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
        if (shellResyncInFlight !== request || rpcClient !== client) return;
        handleHttpAuthError(error);
        set({ lastError: errorMessageOf(error) });
      } finally {
        if (shellResyncInFlight === request) shellResyncInFlight = null;
      }
    };

    const rememberPendingLaunch = (projectId: string, pending: PendingLaunch | null) => {
      pendingLaunches.delete(projectId);
      if (pending !== null) pendingLaunches.set(projectId, pending);
      persistPendingLaunches(pendingLaunches);
      set({ pendingLaunch: pending ?? [...pendingLaunches.values()].at(-1) ?? null });
    };

    const executePendingLaunch = async (pending: PendingLaunch, replay = false) => {
      const { input } = pending;
      const epoch = storeEpoch;
      let current = pending;
      const markMayHaveCommitted = () => {
        if (epoch !== storeEpoch || current.mayHaveCommitted) return;
        current = { ...current, mayHaveCommitted: true };
        rememberPendingLaunch(input.projectId, current);
      };
      set({ launchingThreadId: input.threadId });
      rememberPendingLaunch(input.projectId, pending);
      try {
        let result;
        try {
          result = await requireConnectedClient().callUnaryWithRetry(
            "orchestration.launchThread",
            input,
            { onRetry: markMayHaveCommitted },
          );
        } catch (error) {
          if (epoch === storeEpoch) {
            if (!current.mayHaveCommitted && isPreAcceptanceLaunchError(error)) {
              rememberPendingLaunch(input.projectId, null);
            } else {
              markMayHaveCommitted();
            }
            if (replay) set({ lastError: errorMessageOf(error) });
          }
          throw error;
        }
        if (epoch !== storeEpoch) return result;
        rememberPendingLaunch(input.projectId, null);
        if (pending.edited && result.resumed) {
          get().selectThread(result.threadId);
          set({ lastError: EARLIER_LAUNCH_NOTICE });
          throw new Error(EARLIER_LAUNCH_NOTICE);
        }
        const draft = get().draftsByThreadId[NEW_THREAD_DRAFT_KEY];
        if (
          pending.draft !== undefined &&
          newThreadDraftProjectId === input.projectId &&
          draft?.text === pending.draft.text &&
          sameDraftAttachments(draft, pending.draft.attachmentIds) &&
          !get().pendingUploadsByDraftKey[NEW_THREAD_DRAFT_KEY]?.length
        ) {
          get().clearSubmittedDraft(NEW_THREAD_DRAFT_KEY, pending.draft);
        }
        if (replay) set({ lastError: null });
        get().selectThread(result.threadId);
        if (input.workspaceStrategy.type === "worktree") {
          subscribeToWorktreeSetup(result.threadId);
        }
        return result;
      } finally {
        if (epoch === storeEpoch) set({ launchingThreadId: null });
      }
    };

    const replayPendingLaunches = async () => {
      const epoch = storeEpoch;
      const queued = [...pendingLaunches.values()];
      for (const pending of queued) {
        if (epoch !== storeEpoch || !shellReadyForLaunch || get().launchingThreadId !== null)
          return;
        if (pendingLaunches.get(pending.input.projectId) === pending) {
          await executePendingLaunch(pending, true).catch(() => undefined);
        }
      }
    };

    const startShellSubscription = () => {
      const client = rpcClient;
      if (client === null || client.connectionState !== "connected") return;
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
          const cursor = readShellCursor(current);
          let shell = cursor === current.cursor ? current : { ...current, cursor };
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
              threadSubagents = evictThreadSubagents(threadSubagents, removedId);
            }
          }
          if (shell === current || shallow(current, { ...shell, cursor: current.cursor })) {
            shellCursor =
              shell.cursor === null || shell.cursor === current.cursor
                ? null
                : { base: current.cursor, sequence: shell.cursor };
            return threadSubagents === state.threadSubagentsByThreadId && !recovered
              ? state
              : {
                  threadSubagentsByThreadId: threadSubagents,
                  ...(recovered ? { lastError: null } : {}),
                };
          }
          shellCursor = null;
          for (const projectId of Object.keys(current.projectsById)) {
            if (!Object.hasOwn(shell.projectsById, projectId)) removedProjectIds.add(projectId);
          }
          return {
            ...syncShellDerived(shell),
            threadSubagentsByThreadId: threadSubagents,
            ...(recovered ? { lastError: null } : {}),
          };
        });
        forgetRemovedProjects(shellBeforeFrames, removedProjectIds);
        if (frames.some((item) => item.kind === "snapshot-required")) {
          shellReadyForLaunch = false;
          void resyncShellViaHttpAndResubscribe();
        } else if (!shellReadyForLaunch && frames.some((item) => item.kind === "synchronized")) {
          shellReadyForLaunch = true;
          void replayPendingLaunches();
          void applyPendingThreadLink();
        }
      };

      shellStream.start(
        client,
        {
          requestCompletionMarker: true,
          omitIdleSubagents: true,
          omitOlderSettled: true,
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
      const client = rpcClient;
      if (client === null || client.connectionState !== "connected") return;
      telemetryStream.start(
        client,
        {},
        {
          onValue: (frame) => {
            const boundChild: { target: InspectedChildTarget | null } = { target: null };
            set((state) => {
              if (frame.type === "remove") {
                const next = { ...state.subagentTelemetryByKey };
                for (const key of frame.keys) {
                  delete next[key];
                }
                return { subagentTelemetryByKey: next };
              }

              const nextMap =
                frame.type === "snapshot"
                  ? ({} as Record<string, WireSubagentTelemetryEntry>)
                  : { ...state.subagentTelemetryByKey };
              const autoOpenThreadIds: string[] = [];
              const currentTarget = state.inspectedChild.target;

              for (const entry of frame.entries) {
                nextMap[entry.key] = entry;
                if (entry.origin !== "root") {
                  autoOpenThreadIds.push(entry.owningThreadId);
                  if (entry.parentThreadId !== null) {
                    autoOpenThreadIds.push(entry.parentThreadId);
                  }
                  if (
                    currentTarget !== null &&
                    currentTarget.childThreadId === null &&
                    entry.childThreadId !== null &&
                    entry.subagentId === currentTarget.subagentId &&
                    (entry.owningThreadId === currentTarget.owningThreadId ||
                      entry.parentThreadId === currentTarget.owningThreadId)
                  ) {
                    boundChild.target = {
                      ...currentTarget,
                      key: entry.childThreadId,
                      childThreadId: entry.childThreadId,
                      origin: entry.origin,
                    };
                  }
                }
              }

              const fleetOpenByThreadId = applyAutoOpenFleet(
                state.fleetOpenByThreadId,
                autoOpenThreadIds,
              );
              return {
                subagentTelemetryByKey: nextMap,
                ...(fleetOpenByThreadId !== state.fleetOpenByThreadId
                  ? { fleetOpenByThreadId }
                  : {}),
              };
            });
            reconcilePendingFocus();
            if (
              boundChild.target !== null &&
              get().inspectedChild.target?.childThreadId === null &&
              get().inspectedChild.target?.subagentId === boundChild.target.subagentId
            ) {
              inspectSubagentInternal(boundChild.target, false);
            }
          },
        },
        startTelemetrySubscription,
      );
    };

    const inspectSubagentInternal = (target: InspectedChildTarget | null, clearPending = true) => {
      if (clearPending) {
        pendingFocus = null;
      }
      clearHighlightWaveTimer();
      inspectedChildStream.dispose();
      historyCursorRefreshAttempted.inspected = false;
      nativeWorkRequestId += 1;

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

      const nextGeneration = allocateInspectedChildGeneration(
        get().inspectedChild.activeThread.snapshotGeneration,
      );
      const nextActiveThread: ActiveThreadState =
        target.childThreadId !== null
          ? {
              ...selectActiveThreadState(get().inspectedChild.activeThread, target.childThreadId),
              snapshotGeneration: nextGeneration,
            }
          : {
              ...createInitialActiveThreadState(),
              snapshotGeneration: nextGeneration,
            };

      set({
        ...(get().inspectedChild.target?.subagentId !== target.subagentId
          ? {
              inspectorTab: "all" as const,
              attentionScrollRestores: { timeline: get().attentionScrollRestores.timeline },
            }
          : {}),
        inspectedChild: {
          target,
          activeThread: nextActiveThread,
          nativeWork: null,
          nativeLoading: false,
          nativeError: null,
          nativeRefreshedAtMs: null,
        },
        highlightedWaveId: null,
        ...(clearPending && getViewportWidth() <= HALF_TILE_BREAKPOINT_PX
          ? { halfTileMode: "inspect" as const }
          : {}),
      });

      if (target.childThreadId !== null) {
        subscribeToInspectedChild(target.childThreadId, false);
      } else if (target.origin === "provider_native") {
        void get()
          .refreshNativeChildWork()
          .catch(() => undefined);
      }
    };

    const resolveFocusTarget = (
      threadId: string,
      subagentId: string | null | undefined,
      childThreadId: string | null | undefined,
    ): { readonly target: InspectedChildTarget; readonly resolved: boolean } => {
      const state = get();
      for (const entry of Object.values(state.subagentTelemetryByKey)) {
        if (entry.origin === "root") continue;
        if (entry.owningThreadId !== threadId && entry.parentThreadId !== threadId) continue;
        const matchesChild = childThreadId != null && entry.childThreadId === childThreadId;
        const matchesSub = subagentId != null && entry.subagentId === subagentId;
        if (matchesChild || matchesSub) {
          const resolvedChildId = entry.childThreadId ?? childThreadId ?? null;
          return {
            resolved: true,
            target: {
              key: resolvedChildId ?? entry.subagentId,
              owningThreadId: threadId,
              subagentId: entry.subagentId,
              childThreadId: resolvedChildId,
              origin: entry.origin,
            },
          };
        }
      }

      const cached = state.threadSubagentsByThreadId[threadId]?.entries ?? [];
      for (const summary of cached) {
        const matchesChild = childThreadId != null && summary.childThreadId === childThreadId;
        const matchesSub = subagentId != null && summary.subagentId === subagentId;
        if (matchesChild || matchesSub) {
          const resolvedChildId = summary.childThreadId ?? childThreadId ?? null;
          return {
            resolved: true,
            target: {
              key: resolvedChildId ?? summary.subagentId,
              owningThreadId: threadId,
              subagentId: summary.subagentId,
              childThreadId: resolvedChildId,
              origin: summary.origin,
            },
          };
        }
      }

      const projSubagents =
        state.activeThread.threadId === threadId
          ? (state.activeThread.projection?.subagents ?? [])
          : [];
      for (const subagent of projSubagents) {
        const matchesChild = childThreadId != null && subagent.childThreadId === childThreadId;
        const matchesSub = subagentId != null && subagent.id === subagentId;
        if (matchesChild || matchesSub) {
          const resolvedChildId = subagent.childThreadId ?? childThreadId ?? null;
          return {
            resolved: true,
            target: {
              key: resolvedChildId ?? subagent.id,
              owningThreadId: threadId,
              subagentId: subagent.id,
              childThreadId: resolvedChildId,
              origin: subagent.origin,
            },
          };
        }
      }

      const resolvedChildId = childThreadId ?? null;
      const resolvedSubagentId = subagentId ?? resolvedChildId!;
      return {
        resolved: false,
        target: {
          key: resolvedChildId ?? resolvedSubagentId,
          owningThreadId: threadId,
          subagentId: resolvedSubagentId,
          childThreadId: resolvedChildId,
          origin: resolvedChildId !== null ? "app_owned" : "provider_native",
        },
      };
    };

    const reconcilePendingFocus = () => {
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
      const { target, resolved } = resolveFocusTarget(pending.threadId, pending.subagentId, null);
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
        void get()
          .refreshNativeChildWork()
          .catch(() => undefined);
      }
    };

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
      set((current) => {
        let threadSubagentsByThreadId = current.threadSubagentsByThreadId;
        for (const threadId of threadIds) {
          threadSubagentsByThreadId = evictThreadSubagents(threadSubagentsByThreadId, threadId);
        }
        return threadSubagentsByThreadId === current.threadSubagentsByThreadId
          ? current
          : { threadSubagentsByThreadId };
      });
    }

    function selectThreadInternal(
      threadId: string | null,
      snapshot?: WireOrchestrationV2ThreadBoundedSnapshot,
    ): void {
      const { activeThreadId: previousThreadId, activeThread } = get();
      if (
        previousThreadId === threadId &&
        threadStream.active &&
        (activeThread.projection !== null || activeThread.error === null)
      ) {
        return;
      }
      unavailableThreadId = null;
      historyCursorRefreshAttempted.active = false;
      const switchingRootThread = previousThreadId !== threadId;
      threadStream.dispose();
      unsubscribeAllCommandOutputs(true);
      if (switchingRootThread) {
        historyCursorRefreshAttempted.inspected = false;
        pendingFocus = null;
        clearHighlightWaveTimer();
        inspectedChildStream.dispose();
        nativeWorkRequestId += 1;
      }
      const visitedAtIso = new Date().toISOString();
      set((state) => {
        let nextLastVisited = state.lastVisitedAtByThreadId;
        if (previousThreadId !== null || threadId !== null) {
          const updated: Record<string, string> = { ...state.lastVisitedAtByThreadId };
          if (previousThreadId !== null) {
            updated[previousThreadId] = visitedAtIso;
          }
          if (threadId !== null) {
            updated[threadId] = visitedAtIso;
          }
          nextLastVisited = updated;
        }
        const nextThread = selectActiveThreadState(state.activeThread, threadId);
        return {
          activeThreadId: threadId,
          activeThread:
            snapshot && threadId
              ? foldThreadFrames("active", nextThread, threadId, [
                  { kind: "snapshot", ...snapshot },
                ])
              : nextThread,
          commandOutputsByItemId: {},
          lastVisitedAtByThreadId: nextLastVisited,
          ...(switchingRootThread
            ? {
                inspectedChild: createClearedInspectedChildState(),
                inspectorTab: "all",
                attentionScrollRestores: {},
                compareOpen: false,
                compareSeatKeysByThreadId: {},
                visualCompareOpen: false,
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
      if (threadId !== null && rpcClient !== null && rpcClient.connectionState === "connected") {
        subscribeToActiveThread(threadId, snapshot !== undefined);
        const shellThread = get().shell.threadsById[threadId];
        if (shellThread?.status === "preparing") {
          subscribeToWorktreeSetup(threadId);
        }
        const subagentsCache = get().threadSubagentsByThreadId[threadId];
        if (!subagentsCache?.loaded && !subagentsCache?.loading) {
          void get()
            .loadThreadSubagents(threadId, { reset: true })
            .catch(() => undefined);
        }
      }
    }

    function captureAttentionReturnPoint() {
      const state = get();
      if (!state.attentionReturnPoint) {
        const origin = state.activeThreadId;
        const inspected = state.inspectedChild.target;
        const tab = state.inspectorTab;
        let compare: AttentionReturnPoint["compare"] = null;
        if (origin !== null && state.visualCompareOpen) {
          compare = { kind: "visual" };
        } else if (origin !== null && state.compareOpen) {
          compare = {
            kind: "fleet",
            seatKeys:
              state.compareSeatKeysByThreadId[origin] ??
              resolveCompareCandidateKeys(
                selectThreadFleet(state, origin),
                state.pinnedCompareKeysByThreadId[origin] ?? [],
              ),
          };
        }
        set({
          attentionReturnPoint: {
            threadId: origin,
            draftKey: origin ?? NEW_THREAD_DRAFT_KEY,
            scroll:
              origin === null
                ? null
                : (readAttentionScroll(`timeline:${origin}`) ??
                  state.attentionScrollRestores.timeline?.position ??
                  state.scrollByThreadId[origin] ??
                  null),
            inspector:
              inspected === null
                ? null
                : {
                    target: inspected,
                    tab,
                    scroll:
                      readAttentionScroll(`inspector:${inspected.key}:${tab}`) ??
                      state.attentionScrollRestores.inspector?.position ??
                      null,
                  },
            compare,
            halfTileMode: state.halfTileMode,
            fleetOpen: origin === null ? undefined : state.fleetOpenByThreadId[origin],
          },
        });
      }
    }

    function focusRootThreadView() {
      pendingFocus = null;
      if (get().inspectedChild.target !== null) {
        inspectSubagentInternal(null, true);
      }
      set((state) => ({
        compareOpen: false,
        compareSeatKeysByThreadId: {},
        visualCompareOpen: false,
        navOverlayOpen: false,
        ...(state.halfTileMode === "inspect" ? { halfTileMode: "orchestrate" as const } : {}),
      }));
    }

    async function applyPendingThreadLink() {
      const link = pendingThreadLink;
      if (
        link === null ||
        link === resolvingThreadLink ||
        !shellReadyForLaunch ||
        get().authStatus !== "authenticated"
      )
        return;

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
      const { activeThreadId, inspectedChild, compareOpen, visualCompareOpen } = get();
      if (
        link.warm &&
        (destination !== activeThreadId ||
          attention ||
          inspectedChild.target !== null ||
          compareOpen ||
          visualCompareOpen)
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
        const entry: PendingGitHobotnicaDraft = {
          ...command,
          id: newClientId("ghdraft"),
        };
        set((state) => {
          const next = [...state.pendingGitHobotnicaDrafts, entry];
          return {
            lastUiCommand: command,
            pendingGitHobotnicaDrafts:
              next.length > MAX_PENDING_GITHOBOTNICA_DRAFTS
                ? next.slice(next.length - MAX_PENDING_GITHOBOTNICA_DRAFTS)
                : next,
          };
        });
        return;
      }
      set({ lastUiCommand: command });
      selectThreadInternal(command.threadId);
      const isRootFocus =
        command.childThreadId === null &&
        (command.subagentId === null || command.subagentId === command.threadId);
      if (isRootFocus) {
        focusRootThreadView();
        return;
      }
      set((state) => ({
        fleetOpenByThreadId: {
          ...state.fleetOpenByThreadId,
          [command.threadId]: true,
        },
        compareOpen: false,
        compareSeatKeysByThreadId: {},
        visualCompareOpen: false,
        navOverlayOpen: false,
      }));
      const { target, resolved } = resolveFocusTarget(
        command.threadId,
        command.subagentId,
        command.childThreadId,
      );
      inspectSubagentInternal(target, true);
      if (!resolved && command.subagentId != null && command.childThreadId == null) {
        pendingFocus = { threadId: command.threadId, subagentId: command.subagentId };
      }
    };

    const startUiCommandsSubscription = () => {
      const client = rpcClient;
      if (client === null || client.connectionState !== "connected") return;
      uiCommandsStream.start(
        client,
        {
          windowId: uiCommandsWindowId,
          visible: globalThis.document?.visibilityState !== "hidden",
        },
        {
          onValue: (rawCommand) => {
            applyCockpitUiCommand(rawCommand);
          },
        },
        startUiCommandsSubscription,
      );
    };

    const startPullRequestsRefreshSubscription = () => {
      const client = rpcClient;
      if (client === null || client.connectionState !== "connected") return;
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

    const startCoreSubscriptions = () => {
      const client = rpcClient;
      if (client === null || client.connectionState !== "connected") return;

      startServerConfigSubscription();
      startShellSubscription();
      startTelemetrySubscription();
      startUiCommandsSubscription();
      startPullRequestsRefreshSubscription();

      const { activeThreadId, inspectedChild } = get();
      if (activeThreadId !== null && activeThreadId !== unavailableThreadId) {
        subscribeToActiveThread(activeThreadId, true);
        void get()
          .loadThreadSubagents(activeThreadId, { reset: true })
          .catch(() => undefined);
      }

      const inspectedTarget = inspectedChild.target;
      if (inspectedTarget !== null && !inspectedChild.activeThread.unavailable) {
        if (inspectedTarget.childThreadId !== null) {
          subscribeToInspectedChild(inspectedTarget.childThreadId, true);
        } else if (inspectedTarget.origin === "provider_native") {
          void get()
            .refreshNativeChildWork()
            .catch(() => undefined);
        }
      }

      for (const entry of desiredCommandOutputs.values()) {
        attachCommandOutputSubscription(entry.threadId, entry.itemId);
      }
      for (const threadId of desiredWorktreeSetups.keys()) {
        attachWorktreeSetupSubscription(threadId);
      }
      if (projectClonesRefCount > 0) {
        attachProjectClonesSubscription();
      }
      for (const [instanceId, count] of providerAuthRefCounts) {
        if (count > 0) {
          attachProviderAuthSubscription(instanceId);
        }
      }
    };

    return {
      authStatus: "unknown",
      connectionState: "idle",
      session: null,
      serverConfig: initialServerConfig,
      serverTheme: null,
      environment: null,
      providers: [],
      modelRefreshErrors: {},
      resumingTaskIds: {},
      settings: null,
      shell: initialShell,
      globalNeedsYouCount: 0,
      activeThreadId: persistedNav.activeThreadId,
      activeThread: initialActiveThread,
      commandOutputsByItemId: {},
      worktreeSetupByThreadId: {},
      subagentTelemetryByKey: {},
      threadSubagentsByThreadId: {},
      inspectedChild: createInitialInspectedChildState(),
      fleetOpenByThreadId: {},
      highlightedWaveId: null,
      pinnedCompareKeysByThreadId: {},
      compareSeatKeysByThreadId: {},
      compareOpen: false,
      boardSelectionsByKey: readPersistedBoardSelections(storage),
      boardOperatorNotesByKey: readPersistedBoardOperatorNotes(storage),
      pinnedVisualRefsByThreadId: {},
      visualCompareOpen: false,
      runControlBarExpandedByThreadId: {},
      dismissedCompletedPlanKeyByThreadId: {},
      waveExpandedOverrideByKey: {},
      halfTileMode: "orchestrate",
      navOverlayOpen: false,
      commandPaletteOpen: false,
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
      uiPrefs: persistedUiPrefs,
      lastVisitedAtByThreadId:
        persistedNav.activeThreadId !== null
          ? { [persistedNav.activeThreadId]: new Date().toISOString() }
          : {},
      ...INITIAL_ATTENTION_STATE,
      focusNeedsYouNonce: 0,
      consumedFocusNeedsYouNonce: 0,
      focusNeedsYouTarget: INITIAL_FOCUS_NEEDS_YOU_TARGET,
      consumedModelPickerOpenNonce: 0,
      inspectorSteerDraftsByChildKey: {},
      prRefreshGeneration: 0,
      lastUiCommand: null,
      pendingGitHobotnicaDrafts: [],
      freshContextByThreadId: new Map(),
      draftsByThreadId: persistedDrafts,
      pendingLaunch: [...pendingLaunches.values()].at(-1) ?? null,
      launchingThreadId: null,
      pendingUploadsByDraftKey: {},
      scrollByThreadId: persistedScroll,
      lastError: null,
      bundleBuildInfo: null,
      chunkReloadRequired: null,
      turnDiffTarget: null,
      verifyGateDiffTarget: null,
      verifyGateConfirming: false,

      flushUnsavedWork: () => {
        flushPersistedDrafts();
        flushPersistedBoardNotes(true);
        const boards = get().boardSelectionsByKey;
        if (Object.keys(boards).length > 0) writePersistedBoardSelections(boards, storage);
      },

      reloadUi: () => {
        get().flushUnsavedWork();
        reloadPage();
      },

      markChunkReloadRequired: (chunkReloadRequired) => {
        set({ chunkReloadRequired });
      },

      requestDrainAndRestart: async (input) => {
        const drainState = await requireConnectedClient().callUnary(
          "system.requestDrainAndRestart",
          input,
        );
        set((state) => ({ serverConfig: withDrainState(state.serverConfig, drainState) }));
        return drainState;
      },

      cancelDrain: async () => {
        const drainState = await requireConnectedClient().callUnary("system.cancelDrain", {});
        set((state) => ({ serverConfig: withDrainState(state.serverConfig, drainState) }));
        return drainState;
      },

      getQuotaSwitchOffer: (threadId) =>
        requireConnectedClient().callUnary("orchestration.getQuotaSwitchOffer", { threadId }),
      switchQuotaAndContinue: (input) =>
        requireConnectedClient().callUnaryWithRetry("orchestration.switchQuotaAndContinue", input),
      getQuotaPools: () => requireConnectedClient().callUnary("orchestration.getQuotaPools", {}),
      fetchVerifyGateStatus: (threadId) =>
        requireConnectedClient().callUnary("threads.verifyGateStatus", { threadId }),
      runVerifyGate: async (threadId, gate) => {
        await requireConnectedClient().callUnary("threads.runVerifyGate", { threadId, gate });
      },
      fetchVerifyGateHistory: async (threadIds) => {
        const client = requireConnectedClient();
        const batches = [];
        for (let offset = 0; offset < threadIds.length; offset += 64) {
          batches.push(
            client.callUnary("threads.verifyGateHistory", {
              threadIds: threadIds.slice(offset, offset + 64),
            }),
          );
        }
        return Object.fromEntries(
          (await Promise.all(batches)).flat().map(({ threadId, green }) => [threadId, green]),
        );
      },
      applyCheckpoint: (input) =>
        requireConnectedClient().callUnary("threads.applyCheckpoint", input),
      fetchTurnDiff: (input) => requireConnectedClient().callUnary("threads.turnDiff", input),
      openTurnDiff: (turnDiffTarget) => set({ turnDiffTarget }),
      fetchVerifyGateDiff: (input) =>
        requireConnectedClient().callUnary("threads.verifyGateDiff", input),

      openVerifyGateDiff: (verifyGateDiffTarget) =>
        set({ verifyGateDiffTarget, verifyGateConfirming: false }),
      setVerifyGateConfirming: (verifyGateConfirming) => set({ verifyGateConfirming }),

      markWindowPresence: () => {
        if (rpcClient?.connectionState !== "connected") return;
        const doc = globalThis.document;
        void rpcClient
          .callUnary("cockpit.markWindowPresence", {
            windowId: uiCommandsWindowId,
            visible: doc?.visibilityState !== "hidden",
            focused: doc?.hasFocus() ?? false,
          })
          .catch(() => undefined);
      },

      openThreadLink: (threadId) => {
        pendingThreadLink = { threadId, warm: true };
        void applyPendingThreadLink();
      },

      initialize: () => {
        if (initializeInFlight !== null) return initializeInFlight;
        const epoch = storeEpoch;
        const initialize = (async () => {
          try {
            const session = await bootstrapLocalAuth();
            if (epoch !== storeEpoch) return session;
            if (session.pendingThreadId) {
              pendingThreadLink ??= { threadId: session.pendingThreadId, warm: false };
            }
            set({
              session,
              authStatus: session.authenticated ? "authenticated" : "unauthenticated",
              ...(session.authenticated ? {} : { serverTheme: null }),
              lastError: null,
            });
            if (epoch !== storeEpoch) return session;
            if (session.authenticated) {
              ensureRpcClient().connect();
            } else {
              syncServerTheme(null, { storage });
            }
            return session;
          } catch (error) {
            if (epoch === storeEpoch) {
              handleHttpAuthError(error);
              set({
                authStatus: "unauthenticated",
                lastError: errorMessageOf(error),
              });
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
        const client = ensureRpcClient();
        client.connect();
      },

      signOut: async () => {
        storeEpoch += 1;
        cancelDraftPersistTimer();
        pendingLaunches.clear();
        persistPendingLaunches(pendingLaunches);
        newThreadDraftProjectId = null;
        shellReadyForLaunch = false;
        pendingThreadLink = null;
        set({ pendingLaunch: null, launchingThreadId: null, freshContextByThreadId: new Map() });
        historyCursorRefreshAttempted.active = false;
        historyCursorRefreshAttempted.inspected = false;
        nativeWorkRequestId += 1;
        pendingFocus = null;
        clearHighlightWaveTimer();
        syncServerTheme(null, { storage });
        threadCursors.clear();
        shellCursor = null;
        shellStreamError = null;
        threadSubagentsRequests.clear();
        providerAuthWriteSeq.clear();
        pendingFavoritesByKey.clear();
        pendingFavoriteChains.clear();
        draftUploadRunToken.clear();
        teardownStreams();
        rpcClient?.close();
        rpcClient = null;
        try {
          const result = await signOutSessionHttp();
          cancelDraftPersistTimer();
          const resetShell = createInitialShellState();
          const { activeThread, activeThreadId } = get();
          set({
            session: result,
            authStatus: "unauthenticated",
            connectionState: "closed",
            serverConfig: createInitialServerConfigState(),
            environment: null,
            providers: [],
            modelRefreshErrors: {},
            settings: null,
            ...syncShellDerived(resetShell),
            activeThread: {
              ...selectActiveThreadState(activeThread, activeThreadId),
              error: activeThread.unavailable ? activeThread.error : null,
              unavailable: activeThread.unavailable,
            },
            commandOutputsByItemId: {},
            worktreeSetupByThreadId: {},
            subagentTelemetryByKey: {},
            threadSubagentsByThreadId: {},
            inspectedChild: createClearedInspectedChildState(),
            fleetOpenByThreadId: {},
            highlightedWaveId: null,
            pinnedCompareKeysByThreadId: {},
            compareSeatKeysByThreadId: {},
            compareOpen: false,
            pinnedVisualRefsByThreadId: {},
            visualCompareOpen: false,
            runControlBarExpandedByThreadId: {},
            dismissedCompletedPlanKeyByThreadId: {},
            waveExpandedOverrideByKey: {},
            halfTileMode: "orchestrate",
            navOverlayOpen: false,
            commandPaletteOpen: false,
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
            lastUiCommand: null,
            pendingGitHobotnicaDrafts: [],
            serverTheme: null,
            freshContextByThreadId: new Map(),
            draftsByThreadId: {},
            pendingUploadsByDraftKey: {},
            lastError: null,
          });
        } catch (error) {
          handleHttpAuthError(error);
          set({ lastError: errorMessageOf(error) });
          throw error;
        }
      },

      selectThread: (threadId) => {
        selectThreadInternal(threadId);
      },

      loadOlderHistory: async () => {
        const { activeThread } = get();
        if (
          activeThread.threadId === null ||
          !activeThread.hasMoreHistory ||
          activeThread.historyCursor === null ||
          activeThread.loadingOlderHistory
        ) {
          return;
        }
        const targetThreadId = activeThread.threadId;
        const expectedGeneration = activeThread.snapshotGeneration;
        const cursor = activeThread.historyCursor;
        const epoch = storeEpoch;

        set((state) => ({
          activeThread:
            state.activeThread.snapshotGeneration === expectedGeneration
              ? { ...state.activeThread, loadingOlderHistory: true }
              : state.activeThread,
        }));

        try {
          const page = await fetchThreadHistoryHttp(targetThreadId, {
            cursor,
            deferWork: "1",
          });
          set((state) => {
            if (epoch !== storeEpoch) return state;
            const next = mergeOlderHistoryPage(state.activeThread, expectedGeneration, page);
            if (next === state.activeThread) return state;
            historyCursorRefreshAttempted.active = false;
            return { activeThread: next };
          });
        } catch (error) {
          if (epoch !== storeEpoch) throw error;
          handleHttpAuthError(error);
          if (get().activeThread.snapshotGeneration !== expectedGeneration) throw error;
          const { refresh, message, patch } = recoverHistoryCursor("active", error);
          set((state) => ({
            activeThread: { ...state.activeThread, ...patch },
            ...(refresh ? {} : { lastError: message }),
          }));
          if (refresh) {
            threadStream.dispose();
            subscribeToActiveThread(targetThreadId, false);
            return;
          }
          throw error;
        }
      },

      expandDeferredWork: async (anchorCursor, anchorItemId) => {
        const { activeThread } = get();
        if (activeThread.threadId === null || activeThread.projection === null) return;
        if (activeThread.loadingDeferredWorkCursors[anchorCursor]) return;

        const anchorRow =
          anchorItemId !== undefined
            ? activeThread.projection.visibleTurnItems.find(
                (row) => row.sourceItemId === anchorItemId,
              )
            : activeThread.projection.visibleTurnItems.find(
                (row) => row.item.deferredWork?.cursor === anchorCursor,
              );
        const resolvedAnchorItemId = anchorItemId ?? anchorRow?.sourceItemId;
        if (resolvedAnchorItemId === undefined) return;

        const targetThreadId = activeThread.threadId;
        const expectedGeneration = activeThread.snapshotGeneration;

        set((state) => ({
          activeThread:
            state.activeThread.snapshotGeneration === expectedGeneration
              ? {
                  ...state.activeThread,
                  loadingDeferredWorkCursors: {
                    ...state.activeThread.loadingDeferredWorkCursors,
                    [anchorCursor]: true,
                  },
                }
              : state.activeThread,
        }));

        try {
          const page = await fetchThreadHistoryHttp(targetThreadId, {
            cursor: anchorCursor,
            throughEntryId: resolvedAnchorItemId,
            view: "work",
          });
          set((state) => ({
            activeThread: mergeDeferredWorkPage(
              state.activeThread,
              expectedGeneration,
              resolvedAnchorItemId,
              page,
              anchorCursor,
            ),
          }));
        } catch (error) {
          handleHttpAuthError(error);
          set((state) => {
            if (state.activeThread.snapshotGeneration !== expectedGeneration) {
              return { lastError: errorMessageOf(error) };
            }
            const { [anchorCursor]: _removed, ...restLoading } =
              state.activeThread.loadingDeferredWorkCursors;
            return {
              activeThread: {
                ...state.activeThread,
                loadingDeferredWorkCursors: restLoading,
              },
              lastError: errorMessageOf(error),
            };
          });
          throw error;
        }
      },

      loadOlderSettledThreads: async (projectIds, limit = 25) => {
        const { shell } = get();
        let cursor = selectOlderSettledCursorForScope(shell, projectIds);
        if (cursor === null || shell.olderSettledLoading) return;
        const client = requireConnectedClient();
        const epoch = storeEpoch;
        const startGeneration = shell.olderSettledGeneration;
        set((state) => ({
          shell: { ...state.shell, olderSettledLoading: true },
        }));
        const MAX_DEDUP_SKIP_PAGES = 4;
        try {
          for (let attempt = 0; attempt < MAX_DEDUP_SKIP_PAGES; attempt += 1) {
            const page = await client.callUnary("orchestration.getOlderSettledThreads", {
              before: cursor,
              limit,
              ...(projectIds === undefined ? {} : { projectIds }),
            });
            if (epoch !== storeEpoch) return;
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
          if (epoch === storeEpoch) {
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

      loadThreadSubagents: async (threadId, options) => {
        const client = rpcClient;
        if (client === null || client.connectionState !== "connected") return;
        const reset = options?.reset === true;
        const existing = get().threadSubagentsByThreadId[threadId];
        if (!reset) {
          if (existing?.loading) return;
          if (existing?.loaded && existing.nextCursor === null) return;
        }
        const cursor = reset ? undefined : (existing?.nextCursor ?? undefined);
        const epoch = storeEpoch;
        const request = Symbol();
        threadSubagentsRequests.set(threadId, request);

        set((state) => {
          const { [threadId]: current, ...remaining } = state.threadSubagentsByThreadId;
          const cache = {
            ...remaining,
            [threadId]: {
              entries: current?.entries ?? EMPTY_SUBAGENT_SUMMARIES,
              nextCursor: current?.nextCursor ?? null,
              loading: true,
              loaded: current?.loaded ?? false,
            },
          };
          const ids = Object.keys(cache);
          if (ids.length > MAX_THREAD_SUBAGENT_CACHES) {
            const evictId = ids.find(
              (id) =>
                id !== threadId &&
                id !== state.activeThreadId &&
                id !== state.inspectedChild.target?.owningThreadId &&
                id !== state.inspectedChild.target?.childThreadId,
            );
            if (evictId !== undefined) {
              delete cache[evictId];
              threadSubagentsRequests.delete(evictId);
            }
          }
          return { threadSubagentsByThreadId: cache };
        });

        try {
          const result = await client.callUnary("orchestration.getThreadSubagents", {
            threadId,
            ...(cursor === undefined ? {} : { cursor }),
            limit: options?.limit ?? THREAD_SUBAGENTS_PAGE_LIMIT,
          });
          if (epoch !== storeEpoch || threadSubagentsRequests.get(threadId) !== request) {
            return;
          }
          threadSubagentsRequests.delete(threadId);
          set((state) => {
            const current = state.threadSubagentsByThreadId[threadId];
            const entries = reset
              ? result.entries
              : mergeSubagentSummaryPages(
                  current?.entries ?? EMPTY_SUBAGENT_SUMMARIES,
                  result.entries,
                );
            const fleetOpenByThreadId =
              entries.length > 0
                ? applyAutoOpenFleet(state.fleetOpenByThreadId, [threadId])
                : state.fleetOpenByThreadId;
            return {
              threadSubagentsByThreadId: {
                ...state.threadSubagentsByThreadId,
                [threadId]: {
                  entries,
                  nextCursor: result.nextCursor,
                  loading: false,
                  loaded: true,
                },
              },
              ...(fleetOpenByThreadId !== state.fleetOpenByThreadId ? { fleetOpenByThreadId } : {}),
            };
          });
          reconcilePendingFocus();
        } catch (error) {
          if (epoch !== storeEpoch || threadSubagentsRequests.get(threadId) !== request) {
            return;
          }
          threadSubagentsRequests.delete(threadId);
          set((state) => {
            const current = state.threadSubagentsByThreadId[threadId];
            return {
              threadSubagentsByThreadId: {
                ...state.threadSubagentsByThreadId,
                [threadId]: {
                  entries: current?.entries ?? EMPTY_SUBAGENT_SUMMARIES,
                  nextCursor: current?.nextCursor ?? null,
                  loading: false,
                  loaded: current?.loaded ?? false,
                },
              },
            };
          });
          throw error;
        }
      },

      inspectSubagent: (target) => {
        if (target !== null && get().visualCompareOpen) set({ visualCompareOpen: false });
        inspectSubagentInternal(target, true);
      },

      refreshNativeChildWork: async () => {
        const target = get().inspectedChild.target;
        if (
          target === null ||
          target.origin !== "provider_native" ||
          target.childThreadId !== null
        ) {
          return;
        }
        const client = rpcClient;
        if (client === null || client.connectionState !== "connected") return;

        const epoch = storeEpoch;
        nativeWorkRequestId += 1;
        const reqId = nativeWorkRequestId;

        set((state) => ({
          inspectedChild:
            state.inspectedChild.target?.key === target.key
              ? { ...state.inspectedChild, nativeLoading: true, nativeError: null }
              : state.inspectedChild,
        }));

        try {
          const result = await client.callUnary("orchestration.getNativeChildWork", {
            threadId: target.owningThreadId,
          });
          if (
            epoch !== storeEpoch ||
            reqId !== nativeWorkRequestId ||
            get().inspectedChild.target?.key !== target.key
          ) {
            return;
          }
          const latestState = get();
          const telemetry = Object.values(latestState.subagentTelemetryByKey).find(
            (entry) =>
              entry.origin !== "root" &&
              (entry.owningThreadId === target.owningThreadId ||
                entry.parentThreadId === target.owningThreadId) &&
              entry.subagentId === target.subagentId,
          );
          const projSub =
            latestState.activeThread.threadId === target.owningThreadId
              ? latestState.activeThread.projection?.subagents.find(
                  (candidate) => candidate.id === target.subagentId,
                )
              : undefined;
          const nativeSessionId =
            nonEmptyString(telemetry?.nativeSessionId) ??
            nonEmptyString(projSub?.nativeTaskRef?.nativeId) ??
            null;
          const matched =
            result.children.find(
              (child) =>
                (nativeSessionId !== null && child.conversationId === nativeSessionId) ||
                child.conversationId === target.subagentId,
            ) ?? null;
          set((state) => ({
            inspectedChild:
              state.inspectedChild.target?.key === target.key
                ? {
                    ...state.inspectedChild,
                    nativeWork: matched,
                    nativeLoading: false,
                    nativeError: null,
                    nativeRefreshedAtMs: Date.now(),
                  }
                : state.inspectedChild,
          }));
        } catch (error) {
          if (
            epoch !== storeEpoch ||
            reqId !== nativeWorkRequestId ||
            get().inspectedChild.target?.key !== target.key
          ) {
            return;
          }
          set((state) => ({
            inspectedChild:
              state.inspectedChild.target?.key === target.key
                ? {
                    ...state.inspectedChild,
                    nativeLoading: false,
                    nativeError: errorMessageOf(error),
                  }
                : state.inspectedChild,
          }));
          throw error;
        }
      },

      loadInspectedChildOlderHistory: async () => {
        const { activeThread } = get().inspectedChild;
        if (
          activeThread.threadId === null ||
          !activeThread.hasMoreHistory ||
          activeThread.historyCursor === null ||
          activeThread.loadingOlderHistory
        ) {
          return;
        }
        const targetThreadId = activeThread.threadId;
        const expectedGeneration = activeThread.snapshotGeneration;
        const cursor = activeThread.historyCursor;
        const epoch = storeEpoch;

        set((state) => ({
          inspectedChild:
            state.inspectedChild.activeThread.threadId === targetThreadId &&
            state.inspectedChild.activeThread.snapshotGeneration === expectedGeneration
              ? {
                  ...state.inspectedChild,
                  activeThread: {
                    ...state.inspectedChild.activeThread,
                    loadingOlderHistory: true,
                  },
                }
              : state.inspectedChild,
        }));

        try {
          const page = await fetchThreadHistoryHttp(targetThreadId, {
            cursor,
            deferWork: "1",
          });
          set((state) => {
            if (
              epoch !== storeEpoch ||
              state.inspectedChild.activeThread.threadId !== targetThreadId ||
              state.inspectedChild.activeThread.snapshotGeneration !== expectedGeneration
            ) {
              return state;
            }
            const current = state.inspectedChild.activeThread;
            const next = mergeOlderHistoryPage(current, expectedGeneration, page);
            if (next === current) return state;
            historyCursorRefreshAttempted.inspected = false;
            return { inspectedChild: { ...state.inspectedChild, activeThread: next } };
          });
        } catch (error) {
          if (epoch !== storeEpoch) throw error;
          handleHttpAuthError(error);
          const latest = get().inspectedChild.activeThread;
          if (
            latest.threadId !== targetThreadId ||
            latest.snapshotGeneration !== expectedGeneration
          ) {
            throw error;
          }
          const { refresh, message, patch } = recoverHistoryCursor("inspected", error);
          set((state) => ({
            inspectedChild: {
              ...state.inspectedChild,
              activeThread: { ...state.inspectedChild.activeThread, ...patch },
            },
            ...(refresh ? {} : { lastError: message }),
          }));
          if (refresh) {
            inspectedChildStream.dispose();
            subscribeToInspectedChild(targetThreadId, false);
            return;
          }
          throw error;
        }
      },

      expandInspectedChildDeferredWork: async (anchorCursor, anchorItemId) => {
        const { activeThread } = get().inspectedChild;
        if (activeThread.threadId === null || activeThread.projection === null) return;
        if (activeThread.loadingDeferredWorkCursors[anchorCursor]) return;

        const anchorRow =
          anchorItemId !== undefined
            ? activeThread.projection.visibleTurnItems.find(
                (row) => row.sourceItemId === anchorItemId,
              )
            : activeThread.projection.visibleTurnItems.find(
                (row) => row.item.deferredWork?.cursor === anchorCursor,
              );
        const resolvedAnchorItemId = anchorItemId ?? anchorRow?.sourceItemId;
        if (resolvedAnchorItemId === undefined) return;

        const targetThreadId = activeThread.threadId;
        const expectedGeneration = activeThread.snapshotGeneration;

        set((state) => ({
          inspectedChild:
            state.inspectedChild.activeThread.threadId === targetThreadId &&
            state.inspectedChild.activeThread.snapshotGeneration === expectedGeneration
              ? {
                  ...state.inspectedChild,
                  activeThread: {
                    ...state.inspectedChild.activeThread,
                    loadingDeferredWorkCursors: {
                      ...state.inspectedChild.activeThread.loadingDeferredWorkCursors,
                      [anchorCursor]: true,
                    },
                  },
                }
              : state.inspectedChild,
        }));

        try {
          const page = await fetchThreadHistoryHttp(targetThreadId, {
            cursor: anchorCursor,
            throughEntryId: resolvedAnchorItemId,
            view: "work",
          });
          set((state) => {
            if (
              state.inspectedChild.activeThread.threadId !== targetThreadId ||
              state.inspectedChild.activeThread.snapshotGeneration !== expectedGeneration
            ) {
              return state;
            }
            return {
              inspectedChild: {
                ...state.inspectedChild,
                activeThread: mergeDeferredWorkPage(
                  state.inspectedChild.activeThread,
                  expectedGeneration,
                  resolvedAnchorItemId,
                  page,
                  anchorCursor,
                ),
              },
            };
          });
        } catch (error) {
          handleHttpAuthError(error);
          const latest = get().inspectedChild.activeThread;
          if (
            latest.threadId !== targetThreadId ||
            latest.snapshotGeneration !== expectedGeneration
          ) {
            return;
          }
          set((state) => {
            if (
              state.inspectedChild.activeThread.threadId !== targetThreadId ||
              state.inspectedChild.activeThread.snapshotGeneration !== expectedGeneration
            ) {
              return state;
            }
            const { [anchorCursor]: _removed, ...restLoading } =
              state.inspectedChild.activeThread.loadingDeferredWorkCursors;
            return {
              inspectedChild: {
                ...state.inspectedChild,
                activeThread: {
                  ...state.inspectedChild.activeThread,
                  loadingDeferredWorkCursors: restLoading,
                },
              },
              lastError: errorMessageOf(error),
            };
          });
          throw error;
        }
      },

      toggleFleetRail: (threadId) => {
        set((state) => {
          const open = !(state.fleetOpenByThreadId[threadId] ?? false);
          return {
            fleetOpenByThreadId: { ...state.fleetOpenByThreadId, [threadId]: open },
            ...(open ? { visualCompareOpen: false } : {}),
          };
        });
      },

      setFleetRailOpen: (threadId, open) => {
        set((state) => ({
          fleetOpenByThreadId: {
            ...state.fleetOpenByThreadId,
            [threadId]: open,
          },
          ...(open ? { visualCompareOpen: false } : {}),
        }));
      },

      highlightWave: (waveId) => {
        clearHighlightWaveTimer();
        set({ highlightedWaveId: waveId });
        if (waveId !== null) {
          highlightWaveTimer = setTimeout(() => {
            highlightWaveTimer = null;
            set((state) =>
              state.highlightedWaveId === waveId ? { highlightedWaveId: null } : state,
            );
          }, HIGHLIGHT_WAVE_AUTO_CLEAR_MS);
        }
      },

      togglePinForCompare: (threadId, key) => {
        set((state) => {
          const current = state.pinnedCompareKeysByThreadId[threadId] ?? [];
          const next = current.includes(key)
            ? current.filter((existing) => existing !== key)
            : [...current, key];
          return {
            pinnedCompareKeysByThreadId: {
              ...state.pinnedCompareKeysByThreadId,
              [threadId]: next,
            },
          };
        });
      },

      setPinnedCompareKeys: (threadId, keys) => {
        set((state) => ({
          pinnedCompareKeysByThreadId: {
            ...state.pinnedCompareKeysByThreadId,
            [threadId]: Array.from(new Set(keys)),
          },
        }));
      },

      setCompareOpen: (open) => {
        set({
          compareOpen: open,
          compareSeatKeysByThreadId: {},
          ...(open ? { visualCompareOpen: false } : {}),
        });
      },

      openCompareWithKeys: (threadId, keys) => {
        set((state) => ({
          compareSeatKeysByThreadId: {
            ...state.compareSeatKeysByThreadId,
            [threadId]: Array.from(new Set(keys)),
          },
          compareOpen: true,
          visualCompareOpen: false,
        }));
      },

      setBoardSelection: (key, items) => {
        // A cleared board keeps an explicit [] entry so reload replays the clear over page defaults.
        if (items.length === 0 && !(key in get().boardSelectionsByKey)) return;
        set((state) => {
          const rest = Object.fromEntries(
            Object.entries(state.boardSelectionsByKey).filter(([existing]) => existing !== key),
          );
          return {
            boardSelectionsByKey: pruneBoardSelectionsLru({
              ...rest,
              [key]: { items, updatedAtMs: Date.now() },
            }),
          };
        });
        writePersistedBoardSelections(get().boardSelectionsByKey, storage);
      },

      setBoardOperatorNote: (key, note) => {
        const current = get().boardOperatorNotesByKey[key]?.note ?? "";
        if (current === note) return;
        set((state) => {
          const rest = Object.fromEntries(
            Object.entries(state.boardOperatorNotesByKey).filter(([existing]) => existing !== key),
          );
          if (note.length === 0) {
            return { boardOperatorNotesByKey: rest };
          }
          return {
            boardOperatorNotesByKey: pruneBoardOperatorNotesLru({
              ...rest,
              [key]: { note, updatedAtMs: Date.now() },
            }),
          };
        });
        schedulePersistedBoardNotesWrite();
      },

      clearBoardOperatorNote: (key, expectedNote) => {
        let cleared = false;
        set((state) => {
          if (state.boardOperatorNotesByKey[key]?.note !== expectedNote) return state;
          const { [key]: _removed, ...boardOperatorNotesByKey } = state.boardOperatorNotesByKey;
          cleared = true;
          return { boardOperatorNotesByKey };
        });
        if (cleared) schedulePersistedBoardNotesWrite();
      },

      pinVisualReference: (threadId, ref) => {
        set((state) => {
          const refKey = visualRefKey(ref);
          const current = (state.pinnedVisualRefsByThreadId[threadId] ?? []).filter(
            (existing) => visualRefKey(existing) !== refKey,
          );
          return {
            pinnedVisualRefsByThreadId: {
              ...state.pinnedVisualRefsByThreadId,
              [threadId]: [...current, ref].slice(-MAX_PINNED_VISUAL_REFS),
            },
          };
        });
      },

      unpinVisualReference: (threadId, refKey) => {
        set((state) => {
          const next = (state.pinnedVisualRefsByThreadId[threadId] ?? []).filter(
            (existing) => visualRefKey(existing) !== refKey,
          );
          return {
            pinnedVisualRefsByThreadId: { ...state.pinnedVisualRefsByThreadId, [threadId]: next },
            ...(next.length === 0 ? { visualCompareOpen: false } : {}),
          };
        });
      },

      swapVisualReferences: (threadId) => {
        set((state) => ({
          pinnedVisualRefsByThreadId: {
            ...state.pinnedVisualRefsByThreadId,
            [threadId]: (state.pinnedVisualRefsByThreadId[threadId] ?? []).toReversed(),
          },
        }));
      },

      openVisualCompare: () => {
        set({ visualCompareOpen: true, compareOpen: false, compareSeatKeysByThreadId: {} });
      },

      closeVisualCompare: () => {
        set({ visualCompareOpen: false });
      },

      toggleRunControlBar: (threadId) => {
        set((state) => ({
          runControlBarExpandedByThreadId: {
            ...state.runControlBarExpandedByThreadId,
            [threadId]: !(state.runControlBarExpandedByThreadId[threadId] ?? false),
          },
        }));
      },

      setRunControlBarExpanded: (threadId, expanded) => {
        set((state) => ({
          runControlBarExpandedByThreadId: {
            ...state.runControlBarExpandedByThreadId,
            [threadId]: expanded,
          },
        }));
      },

      dismissCompletedPlan: (threadId, planId) => {
        set((state) => ({
          dismissedCompletedPlanKeyByThreadId: {
            ...state.dismissedCompletedPlanKeyByThreadId,
            [threadId]: planId,
          },
        }));
      },

      setWaveExpandedOverride: (key, expanded) => {
        set((state) => ({
          waveExpandedOverrideByKey: {
            ...state.waveExpandedOverrideByKey,
            [key]: expanded,
          },
        }));
      },

      setHalfTileMode: (mode) => {
        set({ halfTileMode: mode });
      },

      toggleHalfTileMode: () => {
        set((state) => ({
          halfTileMode: state.halfTileMode === "inspect" ? "orchestrate" : "inspect",
        }));
      },

      setNavOverlayOpen: (open) => {
        set({ navOverlayOpen: open });
      },

      setCommandPaletteOpen: (open) => {
        set({ commandPaletteOpen: open });
      },

      setSelectedProjectFilterId: (selectedProjectFilterId) => {
        set({ selectedProjectFilterId });
      },

      openAddProjectModal: () => {
        set({ addProjectModalOpen: true });
      },

      closeAddProjectModal: () => {
        set({ addProjectModalOpen: false });
      },

      openSettingsModal: (tab) => {
        set((state) => ({
          settingsModalOpen: true,
          settingsModalTab: tab ?? state.settingsModalTab,
          ...(state.settingsModalOpen && (tab === undefined || tab === state.settingsModalTab)
            ? {}
            : { settingsDirty: false, settingsDiscardPrompt: null, settingsProjectRemoval: null }),
        }));
      },

      closeSettingsModal: () => {
        set((state) => {
          // An open removal confirmation takes Escape first; one in flight keeps Settings open.
          if (state.settingsProjectRemoval !== null) {
            return state.settingsProjectRemoval.pending ? state : { settingsProjectRemoval: null };
          }
          return state.settingsDirty
            ? { settingsDiscardPrompt: state.settingsDiscardPrompt === null ? "close" : null }
            : { settingsModalOpen: false, settingsDiscardPrompt: null };
        });
      },

      setSettingsModalTab: (settingsModalTab) => {
        set({ settingsModalTab });
      },

      setSettingsDirty: (settingsDirty) => {
        set(settingsDirty ? { settingsDirty } : { settingsDirty, settingsDiscardPrompt: null });
      },

      setSettingsDiscardPrompt: (settingsDiscardPrompt) => {
        set({ settingsDiscardPrompt });
      },

      setSettingsProjectRemoval: (settingsProjectRemoval) => {
        set({ settingsProjectRemoval });
      },

      openSaveRosterDialog: (saveRosterTarget) => {
        set({ saveRosterTarget });
      },

      setShowRawDelegationTools: (show) => {
        const next: PersistedUiPrefs = {
          ...resolveCockpitUiPrefs(get().uiPrefs),
          showRawDelegationTools: show,
        };
        writeCockpitUiPrefs(next, storage);
        set({ uiPrefs: next });
      },

      setStreamWidth: (streamWidth) => {
        const next: PersistedUiPrefs = {
          ...resolveCockpitUiPrefs(get().uiPrefs),
          streamWidth,
        };
        writeCockpitUiPrefs(next, storage);
        set({ uiPrefs: next });
      },

      setSidebarCollapsed: (sidebarCollapsed) => {
        const next: PersistedUiPrefs = {
          ...resolveCockpitUiPrefs(get().uiPrefs),
          sidebarCollapsed,
        };
        writeCockpitUiPrefs(next, storage);
        set({ uiPrefs: next, navOverlayOpen: false });
      },

      toggleSidebarCollapsed: () => {
        const current = resolveCockpitUiPrefs(get().uiPrefs);
        const next: PersistedUiPrefs = {
          ...current,
          sidebarCollapsed: !current.sidebarCollapsed,
        };
        writeCockpitUiPrefs(next, storage);
        set({ uiPrefs: next, navOverlayOpen: false });
      },

      setSettledShelfExpanded: (settledShelfExpanded) => {
        const next: PersistedUiPrefs = {
          ...resolveCockpitUiPrefs(get().uiPrefs),
          settledShelfExpanded,
        };
        writeCockpitUiPrefs(next, storage);
        set({ uiPrefs: next });
      },

      setShowClaudeVillePortraits: (showClaudeVillePortraits) => {
        const next: PersistedUiPrefs = {
          ...resolveCockpitUiPrefs(get().uiPrefs),
          showClaudeVillePortraits,
        };
        writePersistedUiPrefs(next, storage);
        set({ uiPrefs: next });
      },

      setInspectorSteerDraft: (childKey, text) => {
        set((state) => {
          if (text === "") {
            if (!(childKey in state.inspectorSteerDraftsByChildKey)) return state;
            const { [childKey]: _removed, ...rest } = state.inspectorSteerDraftsByChildKey;
            return { inspectorSteerDraftsByChildKey: rest };
          }
          if (state.inspectorSteerDraftsByChildKey[childKey] === text) return state;
          return {
            inspectorSteerDraftsByChildKey: {
              ...state.inspectorSteerDraftsByChildKey,
              [childKey]: text,
            },
          };
        });
      },

      setAttentionInboxOpen: (attentionInboxOpen) => set({ attentionInboxOpen }),

      jumpToAttention: (threadId, target) => {
        const state = get();
        captureAttentionReturnPoint();
        if (threadId !== state.activeThreadId) selectThreadInternal(threadId);
        set({ attentionInboxOpen: false, attentionScrollRestores: {} });
        get().requestFocusNeedsYou(target);
      },

      returnToInterruptedWork: () => {
        const state = get();
        const point = state.attentionReturnPoint;
        if (point === null) return;
        const { threadId, inspector, compare } = point;
        if (threadId !== null && !isLiveShellThread(state.shell.threadsById[threadId])) {
          set({
            attentionReturnPoint: null,
            lastError: "The interrupted thread is no longer available.",
          });
          return;
        }
        get().clearFocusNeedsYou();
        if (state.activeThreadId !== threadId) selectThreadInternal(threadId);
        let inspectorTarget: InspectedChildTarget | null = null;
        if (inspector) {
          const { owningThreadId, childThreadId, subagentId } = inspector.target;
          const child = childThreadId === null ? null : state.shell.threadsById[childThreadId];
          const resolved = resolveFocusTarget(owningThreadId, subagentId, childThreadId);
          if (child ? isLiveShellThread(child) : resolved.resolved) {
            inspectorTarget = resolved.resolved ? resolved.target : inspector.target;
          }
        }
        const currentInspector = get().inspectedChild.target;
        if (
          inspectorTarget?.key !== currentInspector?.key ||
          inspectorTarget?.childThreadId !== currentInspector?.childThreadId
        ) {
          inspectSubagentInternal(inspectorTarget);
        }
        const fleetOpenByThreadId = { ...get().fleetOpenByThreadId };
        if (threadId !== null) {
          if (point.fleetOpen === undefined) delete fleetOpenByThreadId[threadId];
          else fleetOpenByThreadId[threadId] = point.fleetOpen;
        }
        const current = get();
        const awaitingSnapshot = current.activeThread.projection === null;
        // Projection-only seats can be resolved only when the origin snapshot arrives.
        const seatKeys =
          compare?.kind === "fleet" && threadId !== null
            ? awaitingSnapshot
              ? compare.seatKeys
              : compare.seatKeys.filter((key) =>
                  selectThreadFleet(current, threadId).some((agent) => agent.key === key),
                )
            : [];
        set({
          attentionReturnPoint: null,
          attentionInboxOpen: false,
          fleetOpenByThreadId,
          halfTileMode:
            inspectorTarget === null && point.halfTileMode === "inspect"
              ? "orchestrate"
              : point.halfTileMode,
          inspectorTab: inspectorTarget === null ? "all" : (inspector?.tab ?? "all"),
          compareOpen: !awaitingSnapshot && seatKeys.length >= 2,
          compareSeatKeysByThreadId:
            seatKeys.length >= 2 && threadId !== null ? { [threadId]: seatKeys } : {},
          visualCompareOpen:
            compare?.kind === "visual" &&
            threadId !== null &&
            (state.pinnedVisualRefsByThreadId[threadId]?.length ?? 0) > 0,
          attentionScrollRestores: {
            ...(point.scroll && { timeline: { key: point.draftKey, position: point.scroll } }),
            ...(inspectorTarget &&
              inspector?.scroll && {
                inspector: {
                  key: `${inspectorTarget.key}:${inspector.tab}`,
                  position: inspector.scroll,
                },
              }),
          },
        });
      },

      dismissAttentionReturnPoint: () => set({ attentionReturnPoint: null }),

      setInspectorTab: (inspectorTab) =>
        set((state) =>
          state.inspectorTab === inspectorTab
            ? state
            : {
                inspectorTab,
                attentionScrollRestores: { timeline: state.attentionScrollRestores.timeline },
              },
        ),

      consumeAttentionScrollRestore: (pane, restore) => {
        set((state) =>
          state.attentionScrollRestores[pane] === restore
            ? { attentionScrollRestores: { ...state.attentionScrollRestores, [pane]: undefined } }
            : state,
        );
      },

      requestFocusNeedsYou: (target?: FocusNeedsYouInput) => {
        const childKey =
          typeof target === "object" && target !== null && typeof target.childKey === "string"
            ? target.childKey
            : null;
        const requestId =
          typeof target === "object" && target !== null && typeof target.requestId === "string"
            ? target.requestId
            : null;
        const dismissRightOverlay = getViewportWidth() <= RIGHT_PANEL_OVERLAY_BREAKPOINT_PX;
        if (dismissRightOverlay && get().inspectedChild.target !== null) {
          inspectSubagentInternal(null, true);
        }
        set((state) => {
          const nextNonce =
            Math.max(state.focusNeedsYouNonce, state.consumedFocusNeedsYouNonce) + 1;
          return {
            focusNeedsYouNonce: nextNonce,
            focusNeedsYouTarget: {
              nonce: nextNonce,
              childKey,
              requestId,
              ...(target?.pausedSubagentId && { pausedSubagentId: target.pausedSubagentId }),
              ...(target?.sourceAction && { sourceAction: target.sourceAction }),
            },
            compareOpen: false,
            compareSeatKeysByThreadId: {},
            visualCompareOpen: false,
            navOverlayOpen: false,
            ...(state.halfTileMode === "inspect" ? { halfTileMode: "orchestrate" as const } : {}),
            ...(dismissRightOverlay && state.activeThreadId !== null
              ? {
                  fleetOpenByThreadId: {
                    ...state.fleetOpenByThreadId,
                    [state.activeThreadId]: false,
                  },
                }
              : {}),
          };
        });
      },

      consumeFocusNeedsYou: (nonce) => {
        set((state) =>
          nonce > state.consumedFocusNeedsYouNonce ? { consumedFocusNeedsYouNonce: nonce } : state,
        );
      },

      clearFocusNeedsYou: () => {
        set((state) => ({
          consumedFocusNeedsYouNonce: Math.max(
            state.consumedFocusNeedsYouNonce,
            state.focusNeedsYouNonce,
            state.focusNeedsYouTarget.nonce,
          ),
          focusNeedsYouTarget: INITIAL_FOCUS_NEEDS_YOU_TARGET,
        }));
      },

      consumeModelPickerOpenNonce: (nonce) => {
        set((state) =>
          nonce > state.consumedModelPickerOpenNonce
            ? { consumedModelPickerOpenNonce: nonce }
            : state,
        );
      },

      resumeDelegatedTask: async (parentThreadId, taskId, expectedSourceRunId, prompt) => {
        if (get().resumingTaskIds[taskId]) return;
        set((state) => ({ resumingTaskIds: { ...state.resumingTaskIds, [taskId]: true } }));
        const trimmed = prompt?.trim();
        try {
          await get().dispatchCommand({
            type: "thread.delegatedTask.resume",
            commandId: newClientId("cmd"),
            threadId: parentThreadId,
            taskId,
            expectedSourceRunId,
            ...(trimmed ? { prompt: trimmed } : {}),
          });
        } finally {
          set((state) => {
            const { [taskId]: _done, ...resumingTaskIds } = state.resumingTaskIds;
            return { resumingTaskIds };
          });
        }
      },

      stopSubagent: async (threadId, target) => {
        const client = requireConnectedClient();
        const state = get();
        const requestedId = target.subagentId;
        const explicitChildThreadId = nonEmptyString(target.childThreadId);
        const explicitRunId = nonEmptyString(target.runId);

        const projSubagents =
          state.activeThread.threadId === threadId
            ? (state.activeThread.projection?.subagents ?? [])
            : [];
        const cachedSummaries = state.threadSubagentsByThreadId[threadId]?.entries ?? [];
        const telemetryEntries = Object.values(state.subagentTelemetryByKey).filter(
          (entry) =>
            entry.origin !== "root" &&
            (entry.owningThreadId === threadId || entry.parentThreadId === threadId),
        );

        const projSub = projSubagents.find(
          (candidate) =>
            candidate.id === requestedId ||
            candidate.childThreadId === requestedId ||
            (explicitChildThreadId !== null && candidate.childThreadId === explicitChildThreadId),
        );
        const summary = cachedSummaries.find(
          (candidate) =>
            candidate.subagentId === requestedId ||
            candidate.key === requestedId ||
            candidate.childThreadId === requestedId ||
            (explicitChildThreadId !== null && candidate.childThreadId === explicitChildThreadId),
        );
        const telemetry = telemetryEntries.find(
          (candidate) =>
            candidate.subagentId === requestedId ||
            candidate.key === requestedId ||
            candidate.childThreadId === requestedId ||
            (explicitChildThreadId !== null && candidate.childThreadId === explicitChildThreadId),
        );

        const resolvedSubagentId =
          projSub?.id ?? summary?.subagentId ?? telemetry?.subagentId ?? requestedId;
        const childThreadId =
          explicitChildThreadId ??
          projSub?.childThreadId ??
          summary?.childThreadId ??
          telemetry?.childThreadId ??
          null;
        const parentRunId =
          explicitRunId ??
          projSub?.runId ??
          summary?.runId ??
          extractRunIdFromWaveId(telemetry?.waveId ?? summary?.waveId) ??
          null;

        if (childThreadId === null && parentRunId === null) {
          throw new Error(`Missing runId for subagent ${resolvedSubagentId}.`);
        }

        const runParentStop = async (): Promise<void> => {
          if (parentRunId === null) return;
          await client.dispatchCommandWithRetry({
            type: "subagent.stop",
            commandId: newClientId("cmd"),
            threadId,
            runId: parentRunId,
            subagentId: resolvedSubagentId,
          });
        };

        const runChildStop = async (): Promise<void> => {
          if (childThreadId === null) return;
          const latest = get();
          const childActiveRunId =
            (latest.inspectedChild.activeThread.threadId === childThreadId
              ? (selectActiveRun(latest.inspectedChild.activeThread.projection)?.id ?? null)
              : null) ??
            latest.shell.threadsById[childThreadId]?.activeRunId ??
            null;

          if (childActiveRunId !== null) {
            try {
              await client.dispatchCommandWithRetry({
                type: "run.interrupt",
                commandId: newClientId("cmd"),
                threadId: childThreadId,
                runId: childActiveRunId,
              });
              return;
            } catch {
              await get().forceStopThread(childThreadId);
              return;
            }
          }
          await get().forceStopThread(childThreadId);
        };

        const isPausedTask =
          projSub?.workState === "paused" ||
          summary?.workState === "paused" ||
          telemetry?.workState === "paused";
        const [parentResult, childResult] = await Promise.allSettled([
          runParentStop(),
          runChildStop(),
        ]);

        if (isPausedTask && parentResult.status === "rejected") {
          throw parentResult.reason;
        }

        if (childThreadId !== null) {
          if (childResult.status === "rejected") {
            throw childResult.reason;
          }
          return;
        }

        if (parentResult.status === "rejected") {
          throw parentResult.reason;
        }
      },

      stopSubagentWave: async (threadId, subagentIds, waveId) => {
        if (waveId !== undefined) {
          await get().dispatchCommand({
            type: "wave.stop",
            commandId: newClientId("wave-stop"),
            threadId,
            waveId,
          });
          return { stopped: [], failed: [] };
        }
        const uniqueIds = Array.from(new Set(subagentIds));
        const settled = await Promise.allSettled(
          uniqueIds.map((subagentId) => get().stopSubagent(threadId, { subagentId })),
        );

        const stopped: string[] = [];
        const failed: Array<{ readonly subagentId: string; readonly error: string }> = [];
        for (let index = 0; index < uniqueIds.length; index += 1) {
          const subagentId = uniqueIds[index]!;
          const outcome = settled[index]!;
          if (outcome.status === "fulfilled") {
            stopped.push(subagentId);
          } else {
            failed.push({ subagentId, error: errorMessageOf(outcome.reason) });
          }
        }
        return { stopped, failed };
      },

      focusInClaudeVille: async (input) => {
        const client = requireConnectedClient();
        return await client.callUnary("claudeville.focus", input);
      },

      searchThreads: async (input) => {
        const client = requireConnectedClient();
        return await client.callUnary("orchestration.searchThreads", input);
      },

      getPullRequestSummary: async (ref) => {
        const client = requireConnectedClient();
        return await client.callUnary("pullRequests.summary", ref);
      },

      getPullRequestChecks: async (ref) => {
        const client = requireConnectedClient();
        return await client.callUnary("pullRequests.checks", ref);
      },

      runPullRequestAction: async (input) => {
        const client = requireConnectedClient();
        return await client.callUnary("pullRequests.runAction", input);
      },

      dispatchCommand: async (command) => {
        const client = requireConnectedClient();
        const epoch = storeEpoch;
        const result = await client.dispatchCommandWithRetry(command);
        if (command.type === "thread.delete" && !command.onlyIfUnused && epoch === storeEpoch) {
          get().clearThreadDraft(command.threadId);
          set((state) => {
            const threadSubagentsByThreadId = evictThreadSubagents(
              state.threadSubagentsByThreadId,
              command.threadId,
            );
            return threadSubagentsByThreadId === state.threadSubagentsByThreadId
              ? state
              : { threadSubagentsByThreadId };
          });
        }
        return result;
      },

      launchThread: async (input) => {
        const { launchingThreadId, shell, draftsByThreadId } = get();
        if (launchingThreadId !== null) throw new Error("A thread launch is already in progress.");
        const pendingLaunch = pendingLaunches.get(input.projectId);
        const fingerprint = launchFingerprint(input);
        const draft = draftsByThreadId[NEW_THREAD_DRAFT_KEY];
        const message = input.initialMessage;
        const attachmentIds = message?.attachments.map(({ id }) => id).toSorted() ?? [];
        const submittedDraft =
          draft !== undefined &&
          draft.text.trim() === message?.text &&
          sameDraftAttachments(draft, attachmentIds)
            ? { text: draft.text, attachmentIds }
            : undefined;
        if (pendingLaunch !== undefined) {
          if (pendingLaunch.fingerprint === fingerprint) {
            return executePendingLaunch({
              ...pendingLaunch,
              ...(submittedDraft === undefined ? {} : { draft: submittedDraft }),
            });
          }
          const threadId = pendingLaunch.input.threadId;
          if (
            Object.hasOwn(shell.threadsById, threadId) ||
            Object.hasOwn(shell.archivedThreadsById, threadId)
          ) {
            rememberPendingLaunch(input.projectId, null);
            get().selectThread(threadId);
            set({ lastError: EARLIER_LAUNCH_NOTICE });
            throw new Error(EARLIER_LAUNCH_NOTICE);
          }
        }
        return executePendingLaunch({
          input: {
            ...input,
            commandId: pendingLaunch?.input.commandId ?? input.commandId ?? newClientId("cmd"),
            threadId: pendingLaunch?.input.threadId ?? input.threadId ?? newClientId("thread"),
            ...(message === undefined
              ? {}
              : {
                  initialMessage: {
                    ...message,
                    messageId:
                      pendingLaunch?.input.initialMessage?.messageId ??
                      message.messageId ??
                      newClientId("msg"),
                  },
                }),
          },
          fingerprint,
          mayHaveCommitted: pendingLaunch?.mayHaveCommitted ?? false,
          ...(pendingLaunch === undefined ? {} : { edited: true }),
          ...(submittedDraft === undefined ? {} : { draft: submittedDraft }),
        });
      },

      subscribeWorktreeSetup: (threadId, options) => {
        subscribeToWorktreeSetup(threadId, options);
      },

      cancelWorktreeSetup: async (threadId) => {
        const client = requireConnectedClient();
        return await client.callUnary("orchestration.worktreeSetup.cancel", { threadId });
      },

      subscribeCommandOutput: (threadId, itemId) => {
        desiredCommandOutputs.set(itemId, { threadId, itemId });
        attachCommandOutputSubscription(threadId, itemId);
      },

      unsubscribeCommandOutput: (itemId) => {
        desiredCommandOutputs.delete(itemId);
        commandOutputSubs.get(itemId)?.unsubscribe();
        commandOutputSubs.delete(itemId);
        commandOutputTrailingCr.delete(itemId);
      },

      answerSecretRequest: async (input) => {
        const client = requireConnectedClient();
        await client.callUnary("secrets.answerRequest", input);
      },

      deletePendingAttachment: async (attachmentId) => {
        await requireConnectedClient().callUnary("attachments.delete", { attachmentId });
      },

      uploadAttachment: async (_threadId, file) => {
        const client = requireConnectedClient();
        const mimeType = file.type || "application/octet-stream";
        const isImage = isSupportedImageMimeType(mimeType);
        const signed = await client.callUnary(
          "attachments.createUploadUrl",
          isImage
            ? {
                type: "image",
                name: file.name,
                mimeType,
                sizeBytes: file.size,
              }
            : {
                type: "file",
                name: file.name,
                mimeType,
                sizeBytes: file.size,
              },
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
          ? {
              type: "image",
              id: signed.attachmentId,
              name: file.name,
              mimeType,
              sizeBytes: file.size,
            }
          : {
              type: "file",
              id: signed.attachmentId,
              name: file.name,
              mimeType,
              sizeBytes: file.size,
            };
      },

      mintMarkdownMediaUrls: (input) =>
        requireConnectedClient().callUnary("assets.createMarkdownMediaUrls", input),

      mintAssetUrl: async (input) => {
        const client = requireConnectedClient();
        return await client.callUnary("assets.createUrl", input);
      },

      refreshProviders: async (input = {}) => {
        const client = requireConnectedClient();
        const response = await client.callUnary("server.refreshProviders", input);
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
      },

      updateSettings: async (input) => {
        const client = requireConnectedClient();
        const settings = await client.callUnary("server.updateSettings", input);
        set((state) => {
          const merged = applyPendingModelFavorites(settings) ?? settings;
          const serverConfig = applyServerSettings(state.serverConfig, merged);
          return {
            serverConfig,
            settings: serverConfig.settings,
          };
        });
        return settings;
      },

      toggleModelFavorite: async (provider, model, favorite) => {
        const key = `${provider}\0${model}`;
        const epoch = storeEpoch;
        let entry = pendingFavoritesByKey.get(key);
        if (entry === undefined) {
          const baselineFavorite =
            get().settings?.favorites?.some(
              (item) => item.provider === provider && item.model === model,
            ) ?? false;
          entry = {
            provider,
            model,
            favorite,
            baselineFavorite,
            inFlightCount: 1,
          };
          pendingFavoritesByKey.set(key, entry);
        } else {
          entry.favorite = favorite;
          entry.inFlightCount += 1;
        }
        set((state) => {
          if (state.settings === null) return state;
          const nextSettings = applyPendingModelFavorites(state.settings)!;
          const serverConfig = applyServerSettings(state.serverConfig, nextSettings);
          return { serverConfig, settings: serverConfig.settings };
        });

        const dispatchRpc = async () => {
          if (epoch !== storeEpoch) {
            throw new Error("Store reset");
          }
          const client = requireConnectedClient();
          return await client.callUnary("server.updateSettings", {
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
          if (epoch === storeEpoch) {
            entry.inFlightCount -= 1;
            entry.baselineFavorite =
              serverSettings.favorites?.some(
                (item) => item.provider === provider && item.model === model,
              ) ?? favorite;
            if (entry.inFlightCount <= 0) {
              pendingFavoritesByKey.delete(key);
            }
            set((state) => {
              const merged = applyPendingModelFavorites(serverSettings) ?? serverSettings;
              const serverConfig = applyServerSettings(state.serverConfig, merged);
              return { serverConfig, settings: serverConfig.settings };
            });
          }
          return serverSettings;
        } catch (error) {
          if (epoch === storeEpoch) {
            entry.inFlightCount -= 1;
            if (entry.inFlightCount <= 0) {
              const restoreTo = entry.baselineFavorite;
              pendingFavoritesByKey.delete(key);
              set((state) => {
                if (state.settings === null) return state;
                const restoredFavorites = applyOptimisticModelFavorite(
                  state.settings.favorites,
                  provider,
                  model,
                  restoreTo,
                );
                const serverConfig = applyServerSettings(state.serverConfig, {
                  ...state.settings,
                  favorites: restoredFavorites,
                });
                return { serverConfig, settings: serverConfig.settings };
              });
            }
          }
          throw error;
        } finally {
          if (pendingFavoriteChains.get(key) === run) {
            pendingFavoriteChains.delete(key);
          }
        }
      },

      openInEditor: async (input) => {
        const client = requireConnectedClient();
        await client.callUnary("shell.openInEditor", input);
      },

      openExternal: async (url) => {
        const client = requireConnectedClient();
        await client.callUnary("shell.openExternal", { url });
      },

      mutateProject: async (mutation) => {
        const client = requireConnectedClient();
        return await client.callUnary("projects.mutate", mutation);
      },

      deleteProject: async (projectId, options) => {
        const client = requireConnectedClient();
        const epoch = storeEpoch;
        const before = get().shell;
        await client.callUnary("projects.mutate", {
          type: "project.delete",
          commandId: newClientId("cmd"),
          projectId,
          ...(options?.force === true ? { force: true } : {}),
        });
        if (epoch === storeEpoch) forgetRemovedProjects(before, new Set([projectId]));
      },

      ensureScratchProject: async () => {
        const client = requireConnectedClient();
        return await client.callUnary("projects.ensureScratch", {});
      },

      createNewProject: async (input) => {
        const client = requireConnectedClient();
        return await client.callUnary("projects.createNew", input);
      },

      lookupRepository: async (input) => {
        const client = requireConnectedClient();
        return await client.callUnary("sourceControl.lookupRepository", input);
      },

      subscribeProjectClones: () => {
        projectClonesRefCount += 1;
        attachProjectClonesSubscription();
      },

      unsubscribeProjectClones: () => {
        if (projectClonesRefCount <= 1) {
          unsubscribeProjectClonesInternal(true);
          return;
        }
        projectClonesRefCount -= 1;
      },

      startProjectClone: async (input) => {
        const client = requireConnectedClient();
        const epoch = storeEpoch;
        if (projectClonesRefCount === 0) {
          projectClonesRefCount = 1;
        }
        attachProjectClonesSubscription();
        const result = await client.callUnary("projectClone.start", input);
        if (epoch === storeEpoch) {
          set((state) => {
            if (result.projectId in state.projectClonesById) return state;
            return {
              projectClonesById: {
                ...state.projectClonesById,
                [result.projectId]: {
                  projectId: result.projectId,
                  remoteUrl: result.remoteUrl,
                  destinationPath: result.cwd,
                  repository: result.repository,
                  phase: "running",
                  stage: "connecting",
                  percent: null,
                  detail: null,
                  error: null,
                  startedAt: input.createdAt,
                  endedAt: null,
                  sequence: 0,
                },
              },
            };
          });
        }
        return result;
      },

      cancelProjectClone: async (projectId) => {
        const client = requireConnectedClient();
        return await client.callUnary("projectClone.cancel", { projectId });
      },

      subscribeProviderAuth: (instanceId) => {
        providerAuthRefCounts.set(instanceId, (providerAuthRefCounts.get(instanceId) ?? 0) + 1);
        attachProviderAuthSubscription(instanceId);
      },

      unsubscribeProviderAuth: (instanceId) => {
        const current = providerAuthRefCounts.get(instanceId) ?? 0;
        if (current <= 1) {
          providerAuthRefCounts.delete(instanceId);
          providerAuthSubs.get(instanceId)?.unsubscribe();
          providerAuthSubs.delete(instanceId);
          return;
        }
        providerAuthRefCounts.set(instanceId, current - 1);
      },

      startProviderAuth: async (input) => {
        const client = requireConnectedClient();
        const epoch = storeEpoch;
        const requestSeq = nextProviderAuthSeq(input.instanceId);
        const authState = await client.callUnary("provider.auth.start", input);
        if (
          applyUnaryProviderAuth(input.instanceId, epoch, requestSeq, authState) &&
          isActiveProviderAuthPhase(authState.phase) &&
          (providerAuthRefCounts.get(input.instanceId) ?? 0) > 0
        ) {
          attachProviderAuthSubscription(input.instanceId);
        }
        return authState;
      },

      respondProviderAuth: async (input) => {
        const client = requireConnectedClient();
        const epoch = storeEpoch;
        const requestSeq = nextProviderAuthSeq(input.instanceId);
        const authState = await client.callUnary("provider.auth.respond", input);
        applyUnaryProviderAuth(input.instanceId, epoch, requestSeq, authState);
        return authState;
      },

      cancelProviderAuth: async (input) => {
        const client = requireConnectedClient();
        const epoch = storeEpoch;
        const requestSeq = nextProviderAuthSeq(input.instanceId);
        const authState = await client.callUnary("provider.auth.cancel", input);
        applyUnaryProviderAuth(input.instanceId, epoch, requestSeq, authState);
        return authState;
      },

      logoutProviderAuth: async (instanceId) => {
        const client = requireConnectedClient();
        const epoch = storeEpoch;
        const requestSeq = nextProviderAuthSeq(instanceId);
        const authState = await client.callUnary("provider.auth.logout", { instanceId });
        applyUnaryProviderAuth(instanceId, epoch, requestSeq, authState);
        return authState;
      },

      listVcsRefs: async (cwd, options = {}) => {
        const client = requireConnectedClient();
        return await client.callUnary("vcs.listRefs", { cwd, ...options });
      },

      browseDirectories: async (partialPath, cwdOrOptions) => {
        const client = requireConnectedClient();
        const options =
          typeof cwdOrOptions === "string" ? { cwd: cwdOrOptions } : (cwdOrOptions ?? {});
        return await client.callUnary("filesystem.browse", {
          partialPath,
          ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
          ...(options.showHidden === undefined ? {} : { showHidden: options.showHidden }),
        });
      },

      getTurnItem: async (threadId, itemId, revision) => {
        const client = requireConnectedClient();
        const beforeActive = get().activeThread;
        const expectedGeneration = beforeActive.snapshotGeneration;
        const existingItem =
          beforeActive.projection?.turnItems.find((item) => item.id === itemId) ??
          beforeActive.projection?.visibleTurnItems.find((row) => row.sourceItemId === itemId)
            ?.item;
        const expectedUpdatedAt = existingItem?.updatedAt ?? null;
        const beforeChild = get().inspectedChild.activeThread;
        const expectedChildGeneration = beforeChild.snapshotGeneration;
        const existingChildItem =
          beforeChild.projection?.turnItems.find((item) => item.id === itemId) ??
          beforeChild.projection?.visibleTurnItems.find((row) => row.sourceItemId === itemId)?.item;
        const expectedChildUpdatedAt = existingChildItem?.updatedAt ?? null;

        const result = await client.callUnary("orchestration.getTurnItem", {
          threadId,
          itemId,
          ...(revision === undefined ? {} : { revision }),
        });
        if (result.item !== null) {
          const currentState = get();
          const currentActive = currentState.activeThread;
          const matchesActiveThread =
            currentActive.threadId === threadId ||
            currentActive.projection?.visibleTurnItems.some(
              (row) =>
                row.sourceItemId === itemId &&
                (row.sourceThreadId === threadId || row.item.threadId === threadId),
            ) === true;
          const currentChild = currentState.inspectedChild.activeThread;
          const matchesChildThread =
            currentChild.threadId === threadId ||
            currentChild.projection?.visibleTurnItems.some(
              (row) =>
                row.sourceItemId === itemId &&
                (row.sourceThreadId === threadId || row.item.threadId === threadId),
            ) === true;
          if (matchesActiveThread || matchesChildThread) {
            set((state) => ({
              ...(matchesActiveThread
                ? {
                    activeThread: applyFetchedTurnItem(
                      state.activeThread,
                      expectedGeneration,
                      result.item!,
                      expectedUpdatedAt === null ? undefined : { updatedAt: expectedUpdatedAt },
                    ),
                  }
                : {}),
              ...(matchesChildThread
                ? {
                    inspectedChild: {
                      ...state.inspectedChild,
                      activeThread: applyFetchedTurnItem(
                        state.inspectedChild.activeThread,
                        expectedChildGeneration,
                        result.item!,
                        expectedChildUpdatedAt === null
                          ? undefined
                          : { updatedAt: expectedChildUpdatedAt },
                      ),
                    },
                  }
                : {}),
            }));
          }
        }
        return result;
      },

      forceStopThread: async (threadId, runId) => {
        const client = requireConnectedClient();
        return await client.callUnary("orchestration.forceStopThread", {
          threadId,
          ...(runId === undefined ? {} : { runId }),
        });
      },

      setThreadDraft: (threadId, draft) => {
        set((state) => {
          const stamped: ComposerDraft = {
            ...draft,
            updatedAtMs: draft.updatedAtMs ?? Date.now(),
          };
          const draftsByThreadId = {
            ...state.draftsByThreadId,
            [threadId]: stamped,
          };
          return { draftsByThreadId };
        });
        schedulePersistedDraftsWrite(threadId);
      },

      updateThreadDraft: (threadId, updater) => {
        set((state) => {
          const current = state.draftsByThreadId[threadId] ?? EMPTY_COMPOSER_DRAFT;
          const updated = updater(current);
          const stamped: ComposerDraft = {
            ...updated,
            updatedAtMs: Date.now(),
          };
          return {
            draftsByThreadId: {
              ...state.draftsByThreadId,
              [threadId]: stamped,
            },
          };
        });
        schedulePersistedDraftsWrite(threadId);
      },

      setFreshContext: (threadId, pending, expected) => {
        set((state) => {
          const current = state.freshContextByThreadId.get(threadId);
          if (expected !== undefined && current !== expected) return state;
          if (pending === null && current === undefined) return state;
          const freshContextByThreadId = new Map(state.freshContextByThreadId);
          if (pending === null) freshContextByThreadId.delete(threadId);
          else freshContextByThreadId.set(threadId, pending);
          return { freshContextByThreadId };
        });
      },

      setNewThreadDraftProjectId: (projectId) => {
        newThreadDraftProjectId = projectId;
      },

      clearSubmittedDraft: (threadId, expected) => {
        const submittedAttachmentIds = new Set(expected.attachmentIds);
        set((state) => {
          const latest = state.draftsByThreadId[threadId];
          if (latest === undefined) return state;
          dirtyDraftKeys.add(threadId);
          const { suppressedRosterIds, ...base } = latest;
          const attachments = base.attachments.filter(
            (attachment) => !submittedAttachmentIds.has(attachment.id),
          );
          const sentText = base.text === expected.text;
          const text = sentText ? "" : base.text;
          const remainingRosterIds = sentText ? undefined : suppressedRosterIds;
          if (text === "" && attachments.length === 0 && !remainingRosterIds?.length) {
            const { [threadId]: _removed, ...draftsByThreadId } = state.draftsByThreadId;
            return { draftsByThreadId };
          }
          const nextDraft: ComposerDraft = {
            ...base,
            ...(remainingRosterIds === undefined
              ? {}
              : { suppressedRosterIds: remainingRosterIds }),
            text,
            attachments,
            ultrathink: false,
            ...(expected.nextModelSelection !== undefined
              ? { modelSelection: expected.nextModelSelection }
              : {}),
            updatedAtMs: Date.now(),
          };
          return {
            draftsByThreadId: {
              ...state.draftsByThreadId,
              [threadId]: nextDraft,
            },
          };
        });
        flushPersistedDrafts();
      },

      clearThreadDraft: (threadId) => {
        get().setFreshContext(threadId, null);
        set((state) => {
          if (!Object.hasOwn(state.draftsByThreadId, threadId)) return state;
          const { [threadId]: _removed, ...draftsByThreadId } = state.draftsByThreadId;
          return { draftsByThreadId };
        });
        dirtyDraftKeys.add(threadId);
        flushPersistedDrafts();
      },

      assignGitHobotnicaDraftThread: (draftId, threadId) => {
        set((state) => {
          let changed = false;
          const next = state.pendingGitHobotnicaDrafts.map((entry) => {
            if (entry.id !== draftId) return entry;
            changed = true;
            return {
              ...entry,
              targetThreadId: threadId,
              candidateThreadIds: [],
            };
          });
          return changed ? { pendingGitHobotnicaDrafts: next } : state;
        });
      },

      insertGitHobotnicaDraft: (draftId, threadId) => {
        const entry = get().pendingGitHobotnicaDrafts.find((item) => item.id === draftId);
        if (!entry) return false;
        const snippet = formatGitHobotnicaDraftMarkdown(entry);
        get().updateThreadDraft(threadId, (current) => ({
          ...current,
          text: appendMarkdownToDraftText(current.text, snippet),
        }));
        set((state) => ({
          pendingGitHobotnicaDrafts: state.pendingGitHobotnicaDrafts.filter(
            (item) => item.id !== draftId,
          ),
        }));
        return true;
      },

      dismissGitHobotnicaDraft: (draftId) => {
        set((state) => {
          const next = state.pendingGitHobotnicaDrafts.filter((item) => item.id !== draftId);
          return next.length === state.pendingGitHobotnicaDrafts.length
            ? state
            : { pendingGitHobotnicaDrafts: next };
        });
      },

      startDraftImageUploads: (draftKey, threadId, files) => {
        if (files.length === 0) return;
        const entries: PendingDraftUpload[] = files.map((file) => ({
          id: newClientId("upload"),
          name: file.name || "image",
          mimeType: file.type || "application/octet-stream",
          status: "uploading",
          file,
        }));
        set((state) => ({
          pendingUploadsByDraftKey: {
            ...state.pendingUploadsByDraftKey,
            [draftKey]: [...(state.pendingUploadsByDraftKey[draftKey] ?? []), ...entries],
          },
        }));
        for (const entry of entries) {
          runDraftUpload(draftKey, threadId, entry);
        }
      },

      retryDraftImageUpload: (draftKey, threadId, uploadId) => {
        const existing = get().pendingUploadsByDraftKey[draftKey]?.find(
          (entry) => entry.id === uploadId && entry.status === "failed",
        );
        if (!existing) return;
        const retrying: PendingDraftUpload = {
          id: existing.id,
          name: existing.name,
          mimeType: existing.mimeType,
          status: "uploading",
          file: existing.file,
        };
        set((state) => {
          const list = state.pendingUploadsByDraftKey[draftKey];
          if (!list) return state;
          return {
            pendingUploadsByDraftKey: {
              ...state.pendingUploadsByDraftKey,
              [draftKey]: list.map((item) => (item.id === uploadId ? retrying : item)),
            },
          };
        });
        runDraftUpload(draftKey, threadId, retrying);
      },

      removeDraftImageUpload: (draftKey, uploadId) => {
        draftUploadRunToken.delete(uploadId);
        set((state) => {
          const next = removePendingUploadEntry(state.pendingUploadsByDraftKey, draftKey, uploadId);
          return next === state.pendingUploadsByDraftKey
            ? state
            : { pendingUploadsByDraftKey: next };
        });
      },

      clearDraftUploads: (draftKey) => {
        for (const entry of get().pendingUploadsByDraftKey[draftKey] ?? []) {
          draftUploadRunToken.delete(entry.id);
        }
        set((state) => {
          if (!(draftKey in state.pendingUploadsByDraftKey)) return state;
          const { [draftKey]: _removed, ...pendingUploadsByDraftKey } =
            state.pendingUploadsByDraftKey;
          return { pendingUploadsByDraftKey };
        });
      },

      setThreadScrollPosition: (threadId, position) => {
        set((state) => {
          const scrollByThreadId = {
            ...state.scrollByThreadId,
            [threadId]: position,
          };
          writePersistedScrollPositions(scrollByThreadId, storage);
          return { scrollByThreadId };
        });
      },

      setLastError: (lastError) => set({ lastError }),

      reset: () => {
        shellReadyForLaunch = false;
        pendingThreadLink = null;
        pendingLaunches.clear();
        newThreadDraftProjectId = null;
        unavailableThreadId = null;
        historyCursorRefreshAttempted.active = false;
        historyCursorRefreshAttempted.inspected = false;
        initializeInFlight = null;
        storeEpoch += 1;
        nativeWorkRequestId += 1;
        pendingFocus = null;
        clearHighlightWaveTimer();
        clearRootThemeTokens();
        threadCursors.clear();
        shellCursor = null;
        shellStreamError = null;
        threadSubagentsRequests.clear();
        providerAuthWriteSeq.clear();
        pendingFavoritesByKey.clear();
        pendingFavoriteChains.clear();
        draftUploadRunToken.clear();
        cancelDraftPersistTimer();
        cancelBoardNotesPersistTimer();
        if (typeof globalThis.window?.removeEventListener === "function") {
          globalThis.window.removeEventListener("pagehide", flushPersistedWorkOnPageHide);
        }
        teardownStreams(true);
        rpcClient?.close();
        rpcClient = null;
        knownProjectIdentitiesSequence = null;
        const resetShell = createInitialShellState();
        set({
          authStatus: "unknown",
          connectionState: "idle",
          session: null,
          serverConfig: createInitialServerConfigState(),
          serverTheme: null,
          environment: null,
          providers: [],
          modelRefreshErrors: {},
          settings: null,
          ...syncShellDerived(resetShell),
          activeThreadId: null,
          activeThread: createInitialActiveThreadState(),
          commandOutputsByItemId: {},
          worktreeSetupByThreadId: {},
          subagentTelemetryByKey: {},
          threadSubagentsByThreadId: {},
          inspectedChild: createClearedInspectedChildState(),
          fleetOpenByThreadId: {},
          highlightedWaveId: null,
          pinnedCompareKeysByThreadId: {},
          compareSeatKeysByThreadId: {},
          compareOpen: false,
          boardSelectionsByKey: {},
          boardOperatorNotesByKey: {},
          pinnedVisualRefsByThreadId: {},
          visualCompareOpen: false,
          runControlBarExpandedByThreadId: {},
          dismissedCompletedPlanKeyByThreadId: {},
          waveExpandedOverrideByKey: {},
          halfTileMode: "orchestrate",
          navOverlayOpen: false,
          commandPaletteOpen: false,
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
          uiPrefs: DEFAULT_PERSISTED_UI_PREFS,
          lastVisitedAtByThreadId: {},
          ...INITIAL_ATTENTION_STATE,
          focusNeedsYouNonce: 0,
          consumedFocusNeedsYouNonce: 0,
          focusNeedsYouTarget: INITIAL_FOCUS_NEEDS_YOU_TARGET,
          consumedModelPickerOpenNonce: 0,
          inspectorSteerDraftsByChildKey: {},
          prRefreshGeneration: 0,
          lastUiCommand: null,
          pendingGitHobotnicaDrafts: [],
          freshContextByThreadId: new Map(),
          draftsByThreadId: {},
          pendingLaunch: null,
          launchingThreadId: null,
          pendingUploadsByDraftKey: {},
          scrollByThreadId: {},
          lastError: null,
          turnDiffTarget: null,
          verifyGateDiffTarget: null,
          verifyGateConfirming: false,
        });
      },
    };
  });
}

export const useCockpitStore = createCockpitStore();
