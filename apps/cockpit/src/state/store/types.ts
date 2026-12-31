import type {
  WireChatAttachment,
  WireExecutionEnvironmentDescriptor,
  WireFilesystemBrowseResult,
  WireLocalAuthSessionState,
  WireModelSelection,
  WireOrchestrationV2AppThread,
  WireOrchestrationV2ChiefOfStaffScope,
  WireOrchestrationV2DispatchCommandResult,
  WireOrchestrationV2ForceStopThreadResult,
  WireOrchestrationV2GetTurnItemResult,
  WireOrchestrationV2NativeChildWork,
  WireOrchestrationV2SubagentSummary,
  WireOrchestrationV2ThreadLaunchInput,
  WireOrchestrationV2ThreadLaunchResult,
  WireOrchestrationV2ThreadShell,
  WirePastedTextAttachmentSource,
  WireProjectCloneSnapshot,
  WireProjectCloneStartInput,
  WireProjectCloneStartResult,
  WireProviderAuthCancelInput,
  WireProviderAuthRespondInput,
  WireProviderAuthStartInput,
  WireProviderAuthState,
  WireProviderStatus,
  WirePublicOrchestrationV2Command,
  WireServerBuildInfo,
  WireServerDrainState,
  WireServerRefreshProvidersInput,
  WireServerSettings,
  WireServerTheme,
  WireServerUpdateSettingsInput,
  WireSubagentTelemetryEntry,
  WireVcsListRefsInput,
  WireVcsListRefsResult,
  WireWorktreeSetupSnapshot,
  WireWsUnaryRpcMap,
  WireWsUnaryRpcTag,
} from "@hobotnica/contracts/cockpitWireTypes";

import type {
  bootstrapLocalAuth,
  fetchAuthSession,
  fetchShellSnapshot,
  fetchThreadHistory,
  signInWithToken,
  uploadAttachmentFile,
} from "../../wire/httpClient.ts";
import type {
  CockpitRpcClient,
  CockpitRpcClientOptions,
  CockpitRpcConnectionState,
} from "../../wire/rpcClient.ts";
import type { PendingGitHobotnicaDraft } from "../gitHobotnicaDraft.ts";
import type { BoardSelectionItem } from "../htmlRenderBridge.ts";
import type {
  BoardOperatorNoteEntry,
  BoardSelectionEntry,
  CockpitStreamWidth,
  CockpitUiPrefs,
  ComposerDraft,
  HudIntensity,
  StorageLike,
  ThreadScrollPosition,
  ToolGroupingMode,
} from "../localPersistence.ts";
import type { NeuralTapeBySeatKey } from "../neuralTape.ts";
import type { ServerConfigState } from "../serverConfigReducer.ts";
import type { ShellState } from "../shellReducer.ts";
import type { ThreadReading } from "../threadReading.ts";
import type { ActiveThreadState } from "../threadSync.ts";
import type {
  ChatWorkspace,
  FleetFilterMode,
  HalfTileMode,
  InspectedChildTarget,
  PaneCount,
  PaneId,
  RosterSourceAgent,
  SynapticLens,
} from "../workspaceTypes.ts";

export type { InspectedChildTarget, SynapticLens };

export type UnaryRpcResponse<Tag extends WireWsUnaryRpcTag> = WireWsUnaryRpcMap[Tag]["response"];

/** A store action that forwards its payload verbatim to one unary RPC. */
export type UnaryRpc<Tag extends WireWsUnaryRpcTag> = (
  payload: WireWsUnaryRpcMap[Tag]["payload"],
) => Promise<UnaryRpcResponse<Tag>>;

export type CockpitAuthStatus = "unknown" | "authenticated" | "unauthenticated";

export type SettingsModalTab =
  | "providers"
  | "general"
  | "teams"
  | "voice"
  | "keybindings"
  | "bridge";

export interface SelectThreadOptions {
  readonly keepLens?: boolean | undefined;
}

export interface ChunkReloadState {
  readonly reloadedRecently: boolean;
}

export interface SaveRosterTarget {
  readonly agents: ReadonlyArray<RosterSourceAgent>;
  readonly defaultName: string;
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

export type InspectorTab = "all" | "tools" | "final";

export interface CouncilOrigin {
  readonly threadId: string;
  readonly tasks: Readonly<Record<string, string>>;
  readonly waveId?: string | null;
}
export interface AttentionReturnPoint {
  readonly detour?: "triage" | "council-inspector";
  readonly seatOrigins?: CouncilOrigin;
  readonly workspace?: ChatWorkspace;
  readonly threadId: string | null;
  readonly draftKey: string;
  readonly scroll: ThreadScrollPosition | null;
  readonly inspector: {
    readonly target: InspectedChildTarget;
    readonly tab: InspectorTab;
    readonly scroll: ThreadScrollPosition | null;
  } | null;
  readonly compare: { readonly kind: "fleet"; readonly seatKeys: readonly string[] } | null;
  readonly halfTileMode: CockpitStoreState["halfTileMode"];
  readonly fleetOpen: boolean | undefined;
  readonly activeLens?: SynapticLens | undefined;
}

export type AttentionPane = "timeline" | "inspector";

// Each restore object is a fresh generation, consumed once by its mounted scroller.
export interface AttentionScrollRestore {
  readonly key: string;
  readonly position: ThreadScrollPosition;
}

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
  readonly existingOnly?: boolean;
  readonly ignoreTerminalBefore?: string | null;
}

export interface ClearSubmittedDraftExpected {
  readonly text: string;
  readonly attachmentIds: ReadonlyArray<string>;
  readonly nextModelSelection?: WireModelSelection | null;
}

export interface LastDictationUndo {
  readonly draftKey: string;
  readonly previousText: string;
  readonly insertedText: string;
  /** The whole draft with the raw and with the cleaned transcript; `cleaned` tells which one it shows. */
  readonly rawDraftText?: string | undefined;
  readonly cleanedDraftText?: string | undefined;
  readonly cleaned?: boolean;
}

export interface PendingDraftUpload {
  readonly id: string;
  readonly name: string;
  readonly mimeType: string;
  readonly status: "uploading" | "failed";
  readonly error?: string | undefined;
  readonly file: File;
  readonly source?: WirePastedTextAttachmentSource | undefined;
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

export interface FleetRailView {
  readonly filter: FleetFilterMode;
  readonly expanded: Readonly<Record<string, boolean>>;
  readonly unwindowed: Readonly<Record<string, boolean>>;
  readonly scrollTop: number;
  readonly focusKey: string | undefined;
}

export interface StopWaveResult {
  readonly stopped: ReadonlyArray<string>;
  readonly failed: ReadonlyArray<{ readonly subagentId: string; readonly error: string }>;
}

export type LaunchInput = Omit<WireOrchestrationV2ThreadLaunchInput, "commandId"> & {
  readonly commandId?: string;
};

export interface MissionLaunchOrigin {
  readonly activeThreadId: string | null;
  readonly activeLens: SynapticLens;
}

/** A new-thread draft submit, captured before any await so later draft edits never re-route it. */
export interface DraftLaunchSource {
  readonly draft: Pick<ClearSubmittedDraftExpected, "text" | "attachmentIds">;
}

export interface PendingLaunch {
  readonly input: WireOrchestrationV2ThreadLaunchInput & { readonly threadId: string };
  readonly fingerprint: string;
  readonly mayHaveCommitted: boolean;
  readonly edited?: boolean;
  /** Set only for a launch submitted from the new-thread draft slot, which binds its result to that slot. */
  readonly draft?: DraftLaunchSource["draft"];
  /**
   * Why the server rejected a launch it may already have accepted. Automatic replay stops, and the
   * receipt keeps its IDs until the user retries or discards it.
   */
  readonly rejection?: string;
}

export interface CockpitStoreDependencies {
  readonly createRpcClient?: (options: CockpitRpcClientOptions) => CockpitRpcClient;
  readonly bootstrapLocalAuth?: typeof bootstrapLocalAuth;
  readonly fetchAuthSession?: typeof fetchAuthSession;
  readonly signInWithToken?: typeof signInWithToken;
  readonly fetchShellSnapshot?: typeof fetchShellSnapshot;
  readonly fetchThreadHistory?: typeof fetchThreadHistory;
  readonly uploadAttachmentFile?: typeof uploadAttachmentFile;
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
  readonly rootThreadsById: Readonly<Record<string, ActiveThreadState>>;
  readonly workspace: ChatWorkspace;
  readonly openThreadBeside: (threadId: PaneId) => void;
  readonly addBackgroundThread: (threadId: string) => void;
  readonly completeDraftLaunch: (threadId: string) => void;
  readonly closePane: (threadId: PaneId) => void;
  readonly replacePane: (target: PaneId) => void;
  readonly dismissReplacement: () => void;
  readonly setPaneCount: (count: PaneCount) => void;
  readonly toggleFocus: () => void;
  /** Live tails keyed by commandOutputKey(sourceThreadId, itemId). */
  readonly commandOutputsByItemId: Readonly<Record<string, CommandOutputTail>>;
  readonly worktreeSetupByThreadId: Readonly<Record<string, WireWorktreeSetupSnapshot | null>>;
  readonly subagentTelemetryByKey: Readonly<Record<string, WireSubagentTelemetryEntry>>;
  /** Bounded per-seat activity ring buffers fed by every telemetry frame. */
  readonly neuralTapeBySeatKey: NeuralTapeBySeatKey;
  readonly threadSubagentsByThreadId: Readonly<Record<string, ThreadSubagentsCache>>;
  readonly inspectedChild: InspectedChildState;
  readonly fleetOpenByThreadId: Readonly<Record<string, boolean>>;
  readonly fleetViewByThreadId: Readonly<Record<string, FleetRailView>>;
  readonly highlightedWaveId: string | null;
  readonly pinnedCompareKeysByThreadId: Readonly<Record<string, ReadonlyArray<string>>>;
  readonly compareSeatKeysByThreadId: Readonly<Record<string, ReadonlyArray<string>>>;
  readonly compareOpen: boolean;
  readonly compareOrigin: CouncilOrigin | null;
  readonly pinnedTaskIds: Readonly<Record<string, Readonly<Record<string, string>>>>;
  readonly activeLens: SynapticLens;
  readonly toolGroupingMode: ToolGroupingMode;
  /** Mission continuity, keyed by thread id and bounded; cleared on session reset. */
  readonly selectedWaveIdByThreadId: Readonly<Record<string, string>>;
  readonly councilTopicKeyByThreadId: Readonly<Record<string, string>>;
  /** Keyed by `${producingThreadId}::${attachmentId}`; persisted so selections survive reloads. */
  readonly boardSelectionsByKey: Readonly<Record<string, BoardSelectionEntry>>;
  /** Host-only operator feedback notes keyed by `${producingThreadId}::${attachmentId}`; never sent to iframes. */
  readonly boardOperatorNotesByKey: Readonly<Record<string, BoardOperatorNoteEntry>>;
  readonly runControlBarExpandedByThreadId: Readonly<Record<string, boolean>>;
  readonly dismissedCompletedPlanKeyByThreadId: Readonly<Record<string, string>>;
  readonly waveExpandedOverrideByKey: Readonly<Record<string, boolean>>;
  readonly halfTileMode: HalfTileMode;
  readonly navOverlayOpen: boolean;
  readonly commandPaletteOpen: boolean;
  /** Topbar runtime status popover; Escape closes it through the App arbiter. */
  readonly runtimePopoverOpen: boolean;
  readonly attentionReturnPoint: AttentionReturnPoint | null;
  readonly attentionReturnSerial: number;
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
  /** A roster save is in flight; its dialog stays open so a failure can be shown. */
  readonly saveRosterSaving: boolean;
  readonly providerAuthByInstanceId: Readonly<Record<string, WireProviderAuthState | null>>;
  readonly projectClonesById: Readonly<Record<string, WireProjectCloneSnapshot>>;
  readonly uiPrefs: CockpitUiPrefs;
  readonly hudIntensity: HudIntensity;
  readonly lastVisitedAtByThreadId: Readonly<Record<string, string>>;
  readonly focusNeedsYouNonce: number;
  readonly consumedFocusNeedsYouNonce: number;
  readonly focusNeedsYouTarget: FocusNeedsYouTarget;
  readonly consumedModelPickerOpenNonce: number;
  readonly inspectorSteerDraftsByChildKey: Readonly<Record<string, string>>;
  readonly prRefreshGeneration: number;
  readonly voiceBusyDraftKey: string | null;
  readonly lastDictationUndo: LastDictationUndo | null;
  readonly pendingGitHobotnicaDrafts: ReadonlyArray<PendingGitHobotnicaDraft>;
  readonly freshContextByThreadId: ReadonlyMap<string, symbol>;
  readonly draftsByThreadId: Readonly<Record<string, ComposerDraft>>;
  readonly pendingLaunch: PendingLaunch | null;
  /** Rejected launches awaiting a retry or discard, oldest first. */
  readonly failedLaunches: ReadonlyArray<PendingLaunch>;
  readonly launchingThreadId: string | null;
  readonly pendingUploadsByDraftKey: Readonly<Record<string, ReadonlyArray<PendingDraftUpload>>>;
  readonly readingByThreadId: Readonly<Record<string, ThreadReading>>;
  readonly setThreadReading: (id: string, patch: Partial<ThreadReading>) => void;
  readonly scrollByThreadId: Readonly<Record<string, ThreadScrollPosition>>;
  readonly resumingThreads: ReadonlySet<string>;
  readonly pendingStops: ReadonlyMap<string, "stop" | "force">;
  readonly stopReceipt: {
    readonly threadId: string;
    readonly runId: string;
    readonly outcome: "requested" | WireOrchestrationV2ForceStopThreadResult["outcome"];
  } | null;
  readonly lastError: string | null;
  /** First buildInfo seen by this page load; a later mismatch means the loaded bundle is stale. */
  readonly bundleBuildInfo: WireServerBuildInfo | null;
  readonly chunkReloadRequired: ChunkReloadState | null;

  readonly markWindowPresence: () => void;
  readonly openOldestAttention: () => void;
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
  ) => Promise<UnaryRpcResponse<"orchestration.getQuotaSwitchOffer">>;
  readonly switchQuotaAndContinue: UnaryRpc<"orchestration.switchQuotaAndContinue">;
  readonly getQuotaPools: () => Promise<UnaryRpcResponse<"orchestration.getQuotaPools">>;
  readonly signInWithToken: (token: string) => Promise<void>;
  readonly selectThread: (threadId: string | null, options?: SelectThreadOptions) => void;
  readonly loadOlderHistory: (signal?: AbortSignal, threadId?: string) => Promise<void>;
  readonly expandDeferredWork: (
    anchorCursor: string,
    anchorItemId?: string,
    threadId?: string,
  ) => Promise<void>;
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
  readonly saveFleetView: (threadId: string, view: FleetRailView) => void;
  readonly setFleetRailOpen: (threadId: string, open: boolean) => void;
  readonly highlightWave: (waveId: string | null) => void;
  readonly togglePinForCompare: (threadId: string, key: string) => void;
  readonly setCompareOpen: (open: boolean) => void;
  readonly openCompareWithKeys: (threadId: string, keys: ReadonlyArray<string>) => void;
  readonly setActiveLens: (lens: SynapticLens) => void;
  readonly setToolGroupingMode: (mode: ToolGroupingMode) => void;
  readonly setSelectedWaveIdForThread: (threadId: string, waveId: string | null) => void;
  readonly setCouncilTopicKeyForThread: (threadId: string, topicKey: string | null) => void;
  readonly setBoardSelection: (key: string, items: ReadonlyArray<BoardSelectionItem>) => void;
  readonly setBoardOperatorNote: (key: string, note: string) => void;
  readonly clearBoardOperatorNote: (key: string, expectedNote: string) => void;
  readonly setFreshContext: (threadId: string, pending: symbol | null, expected?: symbol) => void;
  readonly toggleRunControlBar: (threadId: string) => void;
  readonly setRunControlBarExpanded: (threadId: string, expanded: boolean) => void;
  readonly dismissCompletedPlan: (threadId: string, planId: string) => void;
  readonly setWaveExpandedOverride: (key: string, expanded: boolean) => void;
  readonly setHalfTileMode: (mode: HalfTileMode) => void;
  /** Shows the inspection Focus is holding without marking Fleet as asked for. */
  readonly revealFocusInspector: () => void;
  readonly setNavOverlayOpen: (open: boolean) => void;
  readonly setCommandPaletteOpen: (open: boolean) => void;
  readonly setRuntimePopoverOpen: (open: boolean) => void;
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
  readonly setHudIntensity: (intensity: HudIntensity) => void;
  readonly setSidebarCollapsed: (collapsed: boolean) => void;
  readonly toggleSidebarCollapsed: () => void;
  readonly setSettledShelfExpanded: (expanded: boolean) => void;
  readonly setShowClaudeVillePortraits: (enabled: boolean) => void;
  readonly setInspectorSteerDraft: (childKey: string, text: string) => void;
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
  readonly getVoiceRuntime: () => {
    readonly epoch: number;
    readonly client: CockpitRpcClient | null;
  };
  readonly getVoiceStatus: UnaryRpc<"voice.getStatus">;
  readonly testVoiceEndpoint: UnaryRpc<"voice.testEndpoint">;
  readonly skipVoiceCleanup: UnaryRpc<"voice.skipCleanup">;
  readonly stopVoiceCapture: UnaryRpc<"voice.stopCapture">;
  readonly cancelVoiceCapture: UnaryRpc<"voice.cancelCapture">;
  readonly focusInClaudeVille: UnaryRpc<"claudeville.focus">;
  readonly searchThreads: UnaryRpc<"orchestration.searchThreads">;
  readonly getPullRequestSummary: UnaryRpc<"pullRequests.summary">;
  readonly getPullRequestChecks: UnaryRpc<"pullRequests.checks">;
  readonly runPullRequestAction: UnaryRpc<"pullRequests.runAction">;
  readonly stopRun: (threadId: string, runId: string, mode?: "stop" | "force") => Promise<void>;
  readonly resumeStoppedRun: (
    input: Pick<
      WireOrchestrationV2AppThread,
      "modelSelection" | "runtimeMode" | "interactionMode"
    > & {
      readonly threadId: string;
      readonly sourceRunId: string;
    },
  ) => Promise<void>;
  readonly dispatchCommand: (
    command: WirePublicOrchestrationV2Command,
  ) => Promise<WireOrchestrationV2DispatchCommandResult>;
  /** Gives the thread the role, taking it from any other holder; null removes it. Failures land in `lastError`. */
  readonly setThreadChiefOfStaff: (
    threadId: string,
    scope: WireOrchestrationV2ChiefOfStaffScope | null,
  ) => Promise<void>;
  /** Resends a rejected launch under its original IDs. */
  readonly retryFailedLaunch: (projectId: string) => Promise<void>;
  readonly discardFailedLaunch: (projectId: string) => void;
  readonly launchThread: (
    input: LaunchInput,
    source?: MissionLaunchOrigin | DraftLaunchSource,
  ) => Promise<WireOrchestrationV2ThreadLaunchResult>;
  readonly subscribeWorktreeSetup: (
    threadId: string,
    options?: SubscribeWorktreeSetupOptions,
  ) => void;
  readonly cancelWorktreeSetup: (
    threadId: string,
  ) => Promise<UnaryRpcResponse<"orchestration.worktreeSetup.cancel">>;
  /** Reference counted per (source thread, item): each expanded surface subscribes once. */
  readonly subscribeCommandOutput: (threadId: string, itemId: string) => void;
  readonly unsubscribeCommandOutput: (threadId: string, itemId: string) => void;
  readonly answerSecretRequest: UnaryRpc<"secrets.answerRequest">;
  readonly deletePendingAttachment: (attachmentId: string) => Promise<void>;
  readonly uploadAttachment: (
    threadId: string,
    file: File,
    options?: { readonly source?: WirePastedTextAttachmentSource },
  ) => Promise<WireChatAttachment>;
  readonly mintMarkdownMediaUrls: UnaryRpc<"assets.createMarkdownMediaUrls">;
  readonly mintAssetUrl: UnaryRpc<"assets.createUrl">;
  readonly refreshProviders: (
    input?: WireServerRefreshProvidersInput,
  ) => Promise<ReadonlyArray<WireProviderStatus>>;
  readonly updateSettings: (input: WireServerUpdateSettingsInput) => Promise<WireServerSettings>;
  readonly toggleModelFavorite: (
    provider: string,
    model: string,
    favorite: boolean,
  ) => Promise<WireServerSettings>;
  readonly openInEditor: UnaryRpc<"shell.openInEditor">;
  readonly openExternal: (url: string) => Promise<void>;
  readonly mutateProject: UnaryRpc<"projects.mutate">;
  /** Unregisters a project; the folder on disk is kept. `force` also deletes its threads. */
  readonly deleteProject: (
    projectId: string,
    options?: { readonly force?: boolean },
  ) => Promise<void>;
  readonly ensureScratchProject: () => Promise<UnaryRpcResponse<"projects.ensureScratch">>;
  readonly createNewProject: UnaryRpc<"projects.createNew">;
  readonly lookupRepository: UnaryRpc<"sourceControl.lookupRepository">;
  readonly subscribeProjectClones: () => void;
  readonly unsubscribeProjectClones: () => void;
  readonly startProjectClone: (
    input: WireProjectCloneStartInput,
  ) => Promise<WireProjectCloneStartResult>;
  readonly cancelProjectClone: (
    projectId: string,
  ) => Promise<UnaryRpcResponse<"projectClone.cancel">>;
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
  ) => Promise<WireOrchestrationV2GetTurnItemResult>;
  readonly forceStopThread: (
    threadId: string,
    runId?: string,
  ) => Promise<WireOrchestrationV2ForceStopThreadResult>;
  readonly applyExternalDictation: (input: {
    readonly draftKey: string;
    readonly text: string;
    readonly mode: "append" | "replace";
    readonly previousText?: string | undefined;
    readonly insertedText?: string;
    readonly rawText?: string | undefined;
    readonly rawDraftText?: string | undefined;
    /** Offers the cleaned draft instead of `text`, for a draft the user has already edited. */
    readonly cleanedDraftText?: string | undefined;
    readonly cleaned?: boolean | undefined;
  }) => void;
  /** Streams live dictation into a draft without dropping the Undo of an earlier dictation. */
  readonly writeLiveDictationDraft: (draftKey: string, text: string) => void;
  readonly useRawDictationTranscript: (draftKey: string) => boolean;
  readonly useCleanedDictationTranscript: (draftKey: string) => boolean;
  readonly undoLastDictation: (draftKey: string) => boolean;
  readonly updateThreadDraft: (
    threadId: string,
    updater: (current: ComposerDraft) => ComposerDraft,
  ) => void;
  readonly clearSubmittedDraft: (threadId: string, expected: ClearSubmittedDraftExpected) => void;
  /** `null` registers a draft on a Scratch workspace that does not exist yet. */
  readonly setNewThreadDraftProjectId: (projectId: string | null) => void;
  readonly clearThreadDraft: (threadId: string) => void;
  readonly assignGitHobotnicaDraftThread: (draftId: string, threadId: string) => void;
  readonly insertGitHobotnicaDraft: (draftId: string, threadId: string) => boolean;
  readonly dismissGitHobotnicaDraft: (draftId: string) => void;
  readonly startDraftImageUploads: (
    draftKey: string,
    threadId: string,
    files: ReadonlyArray<File>,
    options?: { readonly source?: WirePastedTextAttachmentSource },
  ) => void;
  readonly retryDraftImageUpload: (draftKey: string, threadId: string, uploadId: string) => void;
  readonly removeDraftImageUpload: (draftKey: string, uploadId: string) => void;
  readonly setThreadScrollPosition: (threadId: string, position: ThreadScrollPosition) => void;
  readonly setLastError: (error: string | null) => void;
  readonly reset: () => void;
}
