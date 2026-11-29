import type {
  WireAssetCreateUrlInput,
  WireAssetCreateUrlResult,
  WireChatAttachment,
  WireClaudeVilleFocusInput,
  WireClaudeVilleFocusResult,
  WireCockpitUiCommand,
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
  WireOrchestrationV2ThreadLaunchInput,
  WireOrchestrationV2ThreadLaunchResult,
  WireProject,
  WireProjectCloneCancelResult,
  WireProjectCloneSnapshot,
  WireProjectCloneStartInput,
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
  fetchShellSnapshot as defaultFetchShellSnapshot,
  fetchThreadHistory as defaultFetchThreadHistory,
  signInWithToken as defaultSignInWithToken,
  signOutSession as defaultSignOutSession,
  uploadAttachmentFile as defaultUploadAttachmentFile,
} from "../wire/httpClient.ts";
import {
  CockpitRpcClient,
  computeReconnectDelayMs,
  type CockpitRpcClientOptions,
  type CockpitRpcConnectionState,
  type CockpitRpcError,
  type RpcSubscriptionHandle,
} from "../wire/rpcClient.ts";
import { refreshClaudeVillePortraitStatus } from "./claudevillePortraitCache.ts";
import { newClientId } from "./cockpitHelpers.ts";
import {
  DEFAULT_PERSISTED_UI_PREFS,
  readPersistedDrafts,
  readPersistedNavigation,
  readPersistedScrollPositions,
  readPersistedUiPrefs,
  resolveCockpitUiPrefs,
  writeCockpitUiPrefs,
  writePersistedDrafts,
  writePersistedNavigation,
  writePersistedScrollPositions,
  writePersistedUiPrefs,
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
  createInitialServerConfigState,
  type ServerConfigState,
} from "./serverConfigReducer.ts";
import {
  applyOlderSettledThreadsPage,
  applyShellHttpSnapshot,
  applyShellStreamItem,
  createInitialShellState,
  formatCockpitDocumentTitle,
  indexChildNeedsYouCounts,
  selectGlobalNeedsYouCount,
  selectOlderSettledCursorForScope,
  type NavTab,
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

export type SettingsModalTab = "providers" | "general" | "keybindings" | "bridge";

export interface FocusNeedsYouTarget {
  readonly nonce: number;
  readonly childKey: string | null;
  readonly requestId: string | null;
}

export interface FocusNeedsYouInput {
  readonly childKey?: string | null;
  readonly requestId?: string | null;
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
}

export interface CockpitStoreState {
  readonly authStatus: CockpitAuthStatus;
  readonly connectionState: CockpitRpcConnectionState;
  readonly session: WireLocalAuthSessionState | null;
  readonly serverConfig: ServerConfigState;
  readonly environment: WireExecutionEnvironmentDescriptor | null;
  readonly providers: ReadonlyArray<WireProviderStatus>;
  readonly settings: WireServerSettings | null;
  readonly shell: ShellState;
  readonly globalNeedsYouCount: number;
  readonly activeNavTab: NavTab;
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
  readonly runControlBarExpandedByThreadId: Readonly<Record<string, boolean>>;
  readonly dismissedCompletedPlanKeyByThreadId: Readonly<Record<string, string>>;
  readonly waveExpandedOverrideByKey: Readonly<Record<string, boolean>>;
  readonly halfTileMode: HalfTileMode;
  readonly navOverlayOpen: boolean;
  readonly commandPaletteOpen: boolean;
  readonly selectedProjectFilterId: string | null;
  readonly addProjectModalOpen: boolean;
  readonly settingsModalOpen: boolean;
  readonly settingsModalTab: SettingsModalTab;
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
  readonly lastUiCommand: WireCockpitUiCommand | null;
  readonly draftsByThreadId: Readonly<Record<string, ComposerDraft>>;
  readonly pendingUploadsByDraftKey: Readonly<Record<string, ReadonlyArray<PendingDraftUpload>>>;
  readonly scrollByThreadId: Readonly<Record<string, ThreadScrollPosition>>;
  readonly lastError: string | null;

  readonly initialize: () => Promise<WireLocalAuthSessionState>;
  readonly signInWithToken: (token: string) => Promise<void>;
  readonly signOut: () => Promise<void>;
  readonly setActiveNavTab: (tab: NavTab) => void;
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
  readonly setShowRawDelegationTools: (show: boolean) => void;
  readonly setStreamWidth: (width: CockpitStreamWidth) => void;
  readonly setSidebarCollapsed: (collapsed: boolean) => void;
  readonly toggleSidebarCollapsed: () => void;
  readonly setSettledShelfExpanded: (expanded: boolean) => void;
  readonly setShowClaudeVillePortraits: (enabled: boolean) => void;
  readonly setInspectorSteerDraft: (childKey: string, text: string) => void;
  readonly requestFocusNeedsYou: {
    (): void;
    (target?: FocusNeedsYouInput): void;
  };
  readonly consumeFocusNeedsYou: (nonce: number) => void;
  readonly clearFocusNeedsYou: () => void;
  readonly consumeModelPickerOpenNonce: (nonce: number) => void;
  readonly stopSubagent: (threadId: string, target: StopSubagentTarget) => Promise<void>;
  readonly stopSubagentWave: (
    threadId: string,
    subagentIds: ReadonlyArray<string>,
  ) => Promise<StopWaveResult>;
  readonly focusInClaudeVille: (
    input: WireClaudeVilleFocusInput,
  ) => Promise<WireClaudeVilleFocusResult>;
  readonly searchThreads: (
    input: WireOrchestrationV2SearchThreadsInput,
  ) => Promise<WireOrchestrationV2SearchThreadsResult>;
  readonly getPullRequestSummary: (ref: WirePullRequestRef) => Promise<WirePullRequestSummary>;
  readonly getPullRequestChecks: (ref: WirePullRequestRef) => Promise<WirePullRequestChecks>;
  readonly runPullRequestAction: (
    input: WirePullRequestActionInput,
  ) => Promise<WirePullRequestSummary | null>;
  readonly dispatchCommand: (
    command: WirePublicOrchestrationV2Command,
  ) => Promise<WireOrchestrationV2DispatchCommandResult>;
  readonly launchThread: (
    input: WireOrchestrationV2ThreadLaunchInput,
  ) => Promise<WireOrchestrationV2ThreadLaunchResult>;
  readonly subscribeWorktreeSetup: (
    threadId: string,
    options?: SubscribeWorktreeSetupOptions,
  ) => void;
  readonly cancelWorktreeSetup: (threadId: string) => Promise<WireWorktreeSetupCancelResult>;
  readonly subscribeCommandOutput: (threadId: string, itemId: string) => void;
  readonly unsubscribeCommandOutput: (itemId: string) => void;
  readonly answerSecretRequest: (input: WireSecretRequestAnswerInput) => Promise<void>;
  readonly uploadAttachment: (threadId: string, file: File) => Promise<WireChatAttachment>;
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
  readonly clearThreadDraft: (threadId: string) => void;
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

function validateCockpitUiCommand(raw: unknown): WireCockpitUiCommand | null {
  if (typeof raw !== "object" || raw === null) return null;
  const record = raw as Readonly<Record<string, unknown>>;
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
const CORE_STREAM_INITIAL_RETRY_MS = 500;
const CORE_STREAM_MAX_RETRY_MS = 5_000;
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
  const uiCommandsWindowId = newClientId("cockpit-win");

  let rpcClient: CockpitRpcClient | null = null;
  let serverConfigSub: RpcSubscriptionHandle | null = null;
  let shellSub: RpcSubscriptionHandle | null = null;
  let threadSub: RpcSubscriptionHandle | null = null;
  let inspectedChildSub: RpcSubscriptionHandle | null = null;
  let telemetrySub: RpcSubscriptionHandle | null = null;
  let uiCommandsSub: RpcSubscriptionHandle | null = null;
  let pullRequestsRefreshSub: RpcSubscriptionHandle | null = null;
  let shellResyncInFlight = false;
  let knownProjectIdentitiesSequence: number | null = null;
  let serverConfigRetryTimer: ReturnType<typeof setTimeout> | null = null;
  let serverConfigRetryAttempt = 0;
  let shellRetryTimer: ReturnType<typeof setTimeout> | null = null;
  let shellRetryAttempt = 0;
  let threadRetryTimer: ReturnType<typeof setTimeout> | null = null;
  let threadRetryAttempt = 0;
  let unavailableThreadId: string | null = null;
  let historyCursorRefreshAttempted = false;
  let inspectedChildRetryTimer: ReturnType<typeof setTimeout> | null = null;
  let inspectedChildRetryAttempt = 0;
  let telemetryRetryTimer: ReturnType<typeof setTimeout> | null = null;
  let telemetryRetryAttempt = 0;
  let uiCommandsRetryTimer: ReturnType<typeof setTimeout> | null = null;
  let uiCommandsRetryAttempt = 0;
  let pullRequestsRefreshRetryTimer: ReturnType<typeof setTimeout> | null = null;
  let pullRequestsRefreshRetryAttempt = 0;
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
  let draftPersistDirty = false;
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

  function clearInspectedChildRetryTimer() {
    if (inspectedChildRetryTimer !== null) {
      clearTimeout(inspectedChildRetryTimer);
      inspectedChildRetryTimer = null;
    }
    inspectedChildRetryAttempt = 0;
  }

  function clearCoreResubscribeTimers() {
    if (serverConfigRetryTimer !== null) {
      clearTimeout(serverConfigRetryTimer);
      serverConfigRetryTimer = null;
    }
    if (shellRetryTimer !== null) {
      clearTimeout(shellRetryTimer);
      shellRetryTimer = null;
    }
    if (threadRetryTimer !== null) {
      clearTimeout(threadRetryTimer);
      threadRetryTimer = null;
    }
    if (telemetryRetryTimer !== null) {
      clearTimeout(telemetryRetryTimer);
      telemetryRetryTimer = null;
    }
    if (uiCommandsRetryTimer !== null) {
      clearTimeout(uiCommandsRetryTimer);
      uiCommandsRetryTimer = null;
    }
    if (pullRequestsRefreshRetryTimer !== null) {
      clearTimeout(pullRequestsRefreshRetryTimer);
      pullRequestsRefreshRetryTimer = null;
    }
    clearInspectedChildRetryTimer();
    serverConfigRetryAttempt = 0;
    shellRetryAttempt = 0;
    threadRetryAttempt = 0;
    telemetryRetryAttempt = 0;
    uiCommandsRetryAttempt = 0;
    pullRequestsRefreshRetryAttempt = 0;
  }

  function clearThreadRetryTimer() {
    if (threadRetryTimer !== null) {
      clearTimeout(threadRetryTimer);
      threadRetryTimer = null;
    }
    threadRetryAttempt = 0;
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
    clearCoreResubscribeTimers();
    serverConfigSub?.unsubscribe();
    serverConfigSub = null;
    shellSub?.unsubscribe();
    shellSub = null;
    threadSub?.unsubscribe();
    threadSub = null;
    inspectedChildSub?.unsubscribe();
    inspectedChildSub = null;
    telemetrySub?.unsubscribe();
    telemetrySub = null;
    uiCommandsSub?.unsubscribe();
    uiCommandsSub = null;
    pullRequestsRefreshSub?.unsubscribe();
    pullRequestsRefreshSub = null;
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
      draftPersistDirty = false;
    };

    const flushPersistedDrafts = () => {
      if (draftPersistTimer !== null) {
        clearTimeout(draftPersistTimer);
        draftPersistTimer = null;
      }
      if (!draftPersistDirty) return;
      draftPersistDirty = false;
      writePersistedDrafts(get().draftsByThreadId, storage);
    };

    const schedulePersistedDraftsWrite = () => {
      draftPersistDirty = true;
      if (draftPersistTimer !== null) {
        clearTimeout(draftPersistTimer);
      }
      draftPersistTimer = setTimeout(() => {
        draftPersistTimer = null;
        if (!draftPersistDirty) return;
        draftPersistDirty = false;
        writePersistedDrafts(get().draftsByThreadId, storage);
      }, DRAFT_PERSIST_DEBOUNCE_MS);
    };

    if (typeof globalThis.window?.addEventListener === "function") {
      globalThis.window.addEventListener("pagehide", flushPersistedDrafts);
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
        set({ authStatus: "unauthenticated", connectionState: "unauthenticated" });
      }
      return true;
    };

    const ensureRpcClient = (): CockpitRpcClient => {
      if (rpcClient !== null) return rpcClient;
      rpcClient = createRpcClient({
        checkSession: async () => {
          try {
            return (await fetchAuthSessionHttp()).authenticated;
          } catch (error) {
            if (error instanceof CockpitHttpError && error.status === 401) return false;
            throw error;
          }
        },
        onStateChange: (connectionState, previousState) => {
          if (connectionState === "unauthenticated") {
            teardownStreams(false);
            rpcClient = null;
            set({
              connectionState: "unauthenticated",
              authStatus: "unauthenticated",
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
          // Stream subscriptions die with the socket; clear live handles while keeping desired ones for reconnect.
          clearCoreResubscribeTimers();
          knownProjectIdentitiesSequence = null;
          serverConfigSub = null;
          shellSub = null;
          threadSub = null;
          inspectedChildSub = null;
          telemetrySub = null;
          uiCommandsSub = null;
          pullRequestsRefreshSub = null;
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
              const snapshotTs =
                (snapshot as { readonly updatedAt?: string | null }).updatedAt ??
                snapshot.endedAt ??
                snapshot.startedAt;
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
            schedulePersistedDraftsWrite();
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

    const scheduleServerConfigResubscribe = () => {
      if (rpcClient === null || rpcClient.connectionState !== "connected") return;
      if (serverConfigRetryTimer !== null) return;
      serverConfigRetryAttempt += 1;
      const delayMs = computeReconnectDelayMs(serverConfigRetryAttempt, {
        initialDelayMs: CORE_STREAM_INITIAL_RETRY_MS,
        maxDelayMs: CORE_STREAM_MAX_RETRY_MS,
        jitterRatio: 0,
      });
      serverConfigRetryTimer = setTimeout(() => {
        serverConfigRetryTimer = null;
        startServerConfigSubscription();
      }, delayMs);
    };

    const startServerConfigSubscription = () => {
      const client = rpcClient;
      if (client === null || client.connectionState !== "connected") return;
      serverConfigSub?.unsubscribe();
      const handle = client.subscribe(
        "subscribeServerConfig",
        { providerStatusDeltas: true },
        {
          onValue: (event) => {
            serverConfigRetryAttempt = 0;
            set((state) => {
              let serverConfig = applyServerConfigEvent(state.serverConfig, event);
              if (pendingFavoritesByKey.size > 0 && serverConfig.settings !== null) {
                const merged = applyPendingModelFavorites(serverConfig.settings);
                if (merged !== null && merged !== serverConfig.settings) {
                  serverConfig = applyServerSettings(serverConfig, merged);
                }
              }
              return {
                serverConfig,
                environment: serverConfig.environment,
                providers: serverConfig.providers,
                settings: serverConfig.settings,
              };
            });
          },
          onEnd: () => {
            if (serverConfigSub !== handle) return;
            serverConfigSub = null;
            scheduleServerConfigResubscribe();
          },
          onError: (error) => {
            if (serverConfigSub !== handle) return;
            serverConfigSub = null;
            set({ lastError: error.message });
            scheduleServerConfigResubscribe();
          },
        },
      );
      serverConfigSub = handle;
    };

    const scheduleThreadResubscribe = (threadId: string) => {
      if (rpcClient === null || rpcClient.connectionState !== "connected") return;
      if (get().activeThreadId !== threadId || unavailableThreadId === threadId) return;
      if (threadRetryTimer !== null) return;
      threadRetryAttempt += 1;
      const delayMs = computeReconnectDelayMs(threadRetryAttempt, {
        initialDelayMs: CORE_STREAM_INITIAL_RETRY_MS,
        maxDelayMs: CORE_STREAM_MAX_RETRY_MS,
        jitterRatio: 0,
      });
      threadRetryTimer = setTimeout(() => {
        threadRetryTimer = null;
        if (get().activeThreadId === threadId) {
          subscribeToActiveThread(threadId, true);
        }
      }, delayMs);
    };

    const subscribeToActiveThread = (threadId: string, allowResume: boolean) => {
      const client = rpcClient;
      threadSub?.unsubscribe();
      threadSub = null;
      if (client === null || client.connectionState !== "connected") return;

      const currentActive = get().activeThread;
      const cursor = readThreadCursor("active", currentActive);
      const canResume =
        allowResume &&
        currentActive.threadId === threadId &&
        currentActive.projection !== null &&
        cursor !== null;

      const applyFrames = (frames: ReadonlyArray<WireOrchestrationV2RawThreadStreamItem>) => {
        threadRetryAttempt = 0;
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
          if (
            activeThread === state.activeThread &&
            threadSubagentsByThreadId === state.threadSubagentsByThreadId &&
            fleetOpenByThreadId === state.fleetOpenByThreadId &&
            lastError === state.lastError
          ) {
            return state;
          }
          return { activeThread, fleetOpenByThreadId, lastError, threadSubagentsByThreadId };
        });
        reconcilePendingFocus();
      };

      const handle = client.subscribe(
        "orchestration.subscribeThread",
        {
          threadId,
          requestCompletionMarker: true,
          acceptBoundedSnapshot: true,
          acceptDeferredWork: true,
          ...(canResume ? { afterSequence: cursor } : {}),
        },
        {
          onValue: (frame) => applyFrames([frame]),
          onChunkBatch: applyFrames,
          onEnd: () => {
            if (threadSub !== handle) return;
            threadSub = null;
            scheduleThreadResubscribe(threadId);
          },
          onError: (error) => {
            if (threadSub !== handle) return;
            threadSub = null;
            const unavailable = isThreadNotFoundRpcError(error);
            if (unavailable) {
              unavailableThreadId = threadId;
              clearThreadRetryTimer();
              writePersistedNavigation(
                { activeThreadId: null, activeNavTab: get().activeNavTab },
                storage,
              );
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
            if (!unavailable) scheduleThreadResubscribe(threadId);
          },
        },
      );
      threadSub = handle;
    };

    const scheduleInspectedChildResubscribe = (childThreadId: string) => {
      if (rpcClient === null || rpcClient.connectionState !== "connected") return;
      const { target, activeThread } = get().inspectedChild;
      if (target?.childThreadId !== childThreadId || activeThread.unavailable) {
        return;
      }
      if (inspectedChildRetryTimer !== null) return;
      inspectedChildRetryAttempt += 1;
      const delayMs = computeReconnectDelayMs(inspectedChildRetryAttempt, {
        initialDelayMs: CORE_STREAM_INITIAL_RETRY_MS,
        maxDelayMs: CORE_STREAM_MAX_RETRY_MS,
        jitterRatio: 0,
      });
      inspectedChildRetryTimer = setTimeout(() => {
        inspectedChildRetryTimer = null;
        const current = get().inspectedChild.target;
        if (current !== null && current.childThreadId === childThreadId) {
          subscribeToInspectedChild(childThreadId, true);
        }
      }, delayMs);
    };

    const subscribeToInspectedChild = (childThreadId: string, allowResume: boolean) => {
      const client = rpcClient;
      inspectedChildSub?.unsubscribe();
      inspectedChildSub = null;
      if (client === null || client.connectionState !== "connected") return;

      const currentChild = get().inspectedChild.activeThread;
      const cursor = readThreadCursor("inspected", currentChild);
      const canResume =
        allowResume &&
        currentChild.threadId === childThreadId &&
        currentChild.projection !== null &&
        cursor !== null;

      const applyFrames = (frames: ReadonlyArray<WireOrchestrationV2RawThreadStreamItem>) => {
        inspectedChildRetryAttempt = 0;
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

      const handle = client.subscribe(
        "orchestration.subscribeThread",
        {
          threadId: childThreadId,
          requestCompletionMarker: true,
          acceptBoundedSnapshot: true,
          acceptDeferredWork: true,
          ...(canResume ? { afterSequence: cursor } : {}),
        },
        {
          onValue: (frame) => applyFrames([frame]),
          onChunkBatch: applyFrames,
          onEnd: () => {
            if (inspectedChildSub !== handle) return;
            inspectedChildSub = null;
            scheduleInspectedChildResubscribe(childThreadId);
          },
          onError: (error) => {
            if (inspectedChildSub !== handle) return;
            inspectedChildSub = null;
            const unavailable = isThreadNotFoundRpcError(error);
            if (unavailable) clearInspectedChildRetryTimer();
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
            if (!unavailable) scheduleInspectedChildResubscribe(childThreadId);
          },
        },
      );
      inspectedChildSub = handle;
    };

    const resyncShellViaHttpAndResubscribe = async () => {
      if (shellResyncInFlight) return;
      shellResyncInFlight = true;
      try {
        const response = await fetchShellSnapshotHttp({
          omitIdleSubagents: "1",
          omitOlderSettled: "1",
        });
        if (!("resumable" in response)) {
          knownProjectIdentitiesSequence =
            response.projectIdentities != null ? response.snapshotSequence : null;
          shellCursor = null;
          set((state) => syncShellDerived(applyShellHttpSnapshot(state.shell, response)));
        }
        if (rpcClient !== null && rpcClient.connectionState === "connected") {
          startShellSubscription();
        }
      } catch (error) {
        handleHttpAuthError(error);
        set({ lastError: errorMessageOf(error) });
      } finally {
        shellResyncInFlight = false;
      }
    };

    const scheduleShellResubscribe = () => {
      if (rpcClient === null || rpcClient.connectionState !== "connected") return;
      if (shellRetryTimer !== null) return;
      shellRetryAttempt += 1;
      const delayMs = computeReconnectDelayMs(shellRetryAttempt, {
        initialDelayMs: CORE_STREAM_INITIAL_RETRY_MS,
        maxDelayMs: CORE_STREAM_MAX_RETRY_MS,
        jitterRatio: 0,
      });
      shellRetryTimer = setTimeout(() => {
        shellRetryTimer = null;
        startShellSubscription();
      }, delayMs);
    };

    const startShellSubscription = () => {
      const client = rpcClient;
      if (client === null || client.connectionState !== "connected") return;
      shellSub?.unsubscribe();
      const { shell } = get();
      const cursor = readShellCursor(shell);
      const canSendKnownProjectIdentities =
        cursor !== null &&
        shell.projectIdentities !== null &&
        cursor === knownProjectIdentitiesSequence;

      const applyFrames = (frames: ReadonlyArray<WireOrchestrationV2ShellStreamItem>) => {
        shellRetryAttempt = 0;
        set((state) => {
          const current = state.shell;
          const cursor = readShellCursor(current);
          let shell = cursor === current.cursor ? current : { ...current, cursor };
          let threadSubagents = state.threadSubagentsByThreadId;
          for (const item of frames) {
            if (
              item.kind === "project.updated" ||
              item.kind === "project.removed" ||
              item.kind === "snapshot"
            ) {
              knownProjectIdentitiesSequence = null;
            }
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
            return threadSubagents === state.threadSubagentsByThreadId
              ? state
              : { threadSubagentsByThreadId: threadSubagents };
          }
          shellCursor = null;
          return { ...syncShellDerived(shell), threadSubagentsByThreadId: threadSubagents };
        });
        if (frames.some((item) => item.kind === "snapshot-required")) {
          void resyncShellViaHttpAndResubscribe();
        }
      };

      const handle = client.subscribe(
        "orchestration.subscribeShell",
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
          onEnd: () => {
            if (shellSub !== handle) return;
            shellSub = null;
            scheduleShellResubscribe();
          },
          onError: (error) => {
            if (shellSub !== handle) return;
            shellSub = null;
            set({ lastError: error.message });
            scheduleShellResubscribe();
          },
        },
      );
      shellSub = handle;
    };

    const scheduleTelemetryResubscribe = () => {
      if (rpcClient === null || rpcClient.connectionState !== "connected") return;
      if (telemetryRetryTimer !== null) return;
      telemetryRetryAttempt += 1;
      const delayMs = computeReconnectDelayMs(telemetryRetryAttempt, {
        initialDelayMs: CORE_STREAM_INITIAL_RETRY_MS,
        maxDelayMs: CORE_STREAM_MAX_RETRY_MS,
        jitterRatio: 0,
      });
      telemetryRetryTimer = setTimeout(() => {
        telemetryRetryTimer = null;
        startTelemetrySubscription();
      }, delayMs);
    };

    const startTelemetrySubscription = () => {
      const client = rpcClient;
      if (client === null || client.connectionState !== "connected") return;
      telemetrySub?.unsubscribe();
      const handle = client.subscribe(
        "orchestration.subscribeSubagentTelemetry",
        {},
        {
          onValue: (frame) => {
            telemetryRetryAttempt = 0;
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
          onEnd: () => {
            if (telemetrySub !== handle) return;
            telemetrySub = null;
            scheduleTelemetryResubscribe();
          },
          onError: () => {
            if (telemetrySub !== handle) return;
            telemetrySub = null;
            scheduleTelemetryResubscribe();
          },
        },
      );
      telemetrySub = handle;
    };

    const inspectSubagentInternal = (target: InspectedChildTarget | null, clearPending = true) => {
      if (clearPending) {
        pendingFocus = null;
      }
      clearHighlightWaveTimer();
      clearInspectedChildRetryTimer();
      inspectedChildSub?.unsubscribe();
      inspectedChildSub = null;
      nativeWorkRequestId += 1;

      if (target === null) {
        set((state) => ({
          inspectedChild: createClearedInspectedChildState(),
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

    const scheduleUiCommandsResubscribe = () => {
      if (rpcClient === null || rpcClient.connectionState !== "connected") return;
      if (uiCommandsRetryTimer !== null) return;
      uiCommandsRetryAttempt += 1;
      const delayMs = computeReconnectDelayMs(uiCommandsRetryAttempt, {
        initialDelayMs: CORE_STREAM_INITIAL_RETRY_MS,
        maxDelayMs: CORE_STREAM_MAX_RETRY_MS,
        jitterRatio: 0,
      });
      uiCommandsRetryTimer = setTimeout(() => {
        uiCommandsRetryTimer = null;
        startUiCommandsSubscription();
      }, delayMs);
    };

    const applyCockpitUiCommand = (rawCommand: unknown) => {
      const command = validateCockpitUiCommand(rawCommand);
      if (command === null) return;
      set({ lastUiCommand: command });
      get().selectThread(command.threadId);
      const isRootFocus =
        command.childThreadId === null &&
        (command.subagentId === null || command.subagentId === command.threadId);
      if (isRootFocus) {
        pendingFocus = null;
        if (get().inspectedChild.target !== null) {
          inspectSubagentInternal(null, true);
        }
        set((state) => ({
          compareOpen: false,
          compareSeatKeysByThreadId: {},
          navOverlayOpen: false,
          ...(state.halfTileMode === "inspect" ? { halfTileMode: "orchestrate" as const } : {}),
        }));
        return;
      }
      set((state) => ({
        fleetOpenByThreadId: {
          ...state.fleetOpenByThreadId,
          [command.threadId]: true,
        },
        compareOpen: false,
        compareSeatKeysByThreadId: {},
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
      uiCommandsSub?.unsubscribe();
      const handle = client.subscribe(
        "cockpit.subscribeUiCommands",
        { windowId: uiCommandsWindowId },
        {
          onValue: (rawCommand) => {
            uiCommandsRetryAttempt = 0;
            applyCockpitUiCommand(rawCommand);
          },
          onEnd: () => {
            if (uiCommandsSub !== handle) return;
            uiCommandsSub = null;
            scheduleUiCommandsResubscribe();
          },
          onError: () => {
            if (uiCommandsSub !== handle) return;
            uiCommandsSub = null;
            scheduleUiCommandsResubscribe();
          },
        },
      );
      uiCommandsSub = handle;
    };

    const schedulePullRequestsRefreshResubscribe = () => {
      if (rpcClient === null || rpcClient.connectionState !== "connected") return;
      if (pullRequestsRefreshRetryTimer !== null) return;
      pullRequestsRefreshRetryAttempt += 1;
      const delayMs = computeReconnectDelayMs(pullRequestsRefreshRetryAttempt, {
        initialDelayMs: CORE_STREAM_INITIAL_RETRY_MS,
        maxDelayMs: CORE_STREAM_MAX_RETRY_MS,
        jitterRatio: 0,
      });
      pullRequestsRefreshRetryTimer = setTimeout(() => {
        pullRequestsRefreshRetryTimer = null;
        startPullRequestsRefreshSubscription();
      }, delayMs);
    };

    const startPullRequestsRefreshSubscription = () => {
      const client = rpcClient;
      if (client === null || client.connectionState !== "connected") return;
      pullRequestsRefreshSub?.unsubscribe();
      const handle = client.subscribe(
        "pullRequests.subscribeLinkedThreadRefreshes",
        {},
        {
          onValue: () => {
            pullRequestsRefreshRetryAttempt = 0;
            set((state) => ({ prRefreshGeneration: state.prRefreshGeneration + 1 }));
          },
          onEnd: () => {
            if (pullRequestsRefreshSub !== handle) return;
            pullRequestsRefreshSub = null;
            schedulePullRequestsRefreshResubscribe();
          },
          onError: () => {
            if (pullRequestsRefreshSub !== handle) return;
            pullRequestsRefreshSub = null;
            schedulePullRequestsRefreshResubscribe();
          },
        },
      );
      pullRequestsRefreshSub = handle;
    };

    const startCoreSubscriptions = () => {
      const client = rpcClient;
      if (client === null || client.connectionState !== "connected") return;
      clearCoreResubscribeTimers();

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
      environment: null,
      providers: [],
      settings: null,
      shell: initialShell,
      globalNeedsYouCount: 0,
      activeNavTab: persistedNav.activeNavTab,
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
      providerAuthByInstanceId: {},
      projectClonesById: {},
      uiPrefs: persistedUiPrefs,
      lastVisitedAtByThreadId:
        persistedNav.activeThreadId !== null
          ? { [persistedNav.activeThreadId]: new Date().toISOString() }
          : {},
      focusNeedsYouNonce: 0,
      consumedFocusNeedsYouNonce: 0,
      focusNeedsYouTarget: INITIAL_FOCUS_NEEDS_YOU_TARGET,
      consumedModelPickerOpenNonce: 0,
      inspectorSteerDraftsByChildKey: {},
      prRefreshGeneration: 0,
      lastUiCommand: null,
      draftsByThreadId: persistedDrafts,
      pendingUploadsByDraftKey: {},
      scrollByThreadId: persistedScroll,
      lastError: null,

      initialize: async () => {
        try {
          const session = await bootstrapLocalAuth();
          set({
            session,
            authStatus: session.authenticated ? "authenticated" : "unauthenticated",
            lastError: null,
          });
          if (session.authenticated) {
            const client = ensureRpcClient();
            client.connect();
          }
          return session;
        } catch (error) {
          handleHttpAuthError(error);
          set({
            authStatus: "unauthenticated",
            lastError: errorMessageOf(error),
          });
          throw error;
        }
      },

      signInWithToken: async (token) => {
        const result = await signInWithTokenHttp(token);
        set({
          session: result,
          authStatus: "authenticated",
          lastError: null,
        });
        const client = ensureRpcClient();
        client.connect();
      },

      signOut: async () => {
        storeEpoch += 1;
        historyCursorRefreshAttempted = false;
        nativeWorkRequestId += 1;
        pendingFocus = null;
        clearHighlightWaveTimer();
        threadCursors.clear();
        shellCursor = null;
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
          const resetShell = createInitialShellState();
          const { activeThread, activeThreadId } = get();
          set({
            session: result,
            authStatus: "unauthenticated",
            connectionState: "closed",
            serverConfig: createInitialServerConfigState(),
            environment: null,
            providers: [],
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
            providerAuthByInstanceId: {},
            projectClonesById: {},
            lastVisitedAtByThreadId: {},
            focusNeedsYouNonce: 0,
            consumedFocusNeedsYouNonce: 0,
            focusNeedsYouTarget: INITIAL_FOCUS_NEEDS_YOU_TARGET,
            consumedModelPickerOpenNonce: 0,
            inspectorSteerDraftsByChildKey: {},
            prRefreshGeneration: 0,
            lastUiCommand: null,
            pendingUploadsByDraftKey: {},
            lastError: null,
          });
        } catch (error) {
          handleHttpAuthError(error);
          set({ lastError: errorMessageOf(error) });
          throw error;
        }
      },

      setActiveNavTab: (tab) => {
        set({ activeNavTab: tab });
        const { activeThreadId } = get();
        writePersistedNavigation(
          {
            activeThreadId: activeThreadId === unavailableThreadId ? null : activeThreadId,
            activeNavTab: tab,
          },
          storage,
        );
      },

      selectThread: (threadId) => {
        const { activeThreadId: previousThreadId, activeThread } = get();
        if (
          previousThreadId === threadId &&
          threadSub !== null &&
          (activeThread.projection !== null || activeThread.error === null)
        )
          return;
        unavailableThreadId = null;
        historyCursorRefreshAttempted = false;
        const switchingRootThread = previousThreadId !== threadId;
        clearThreadRetryTimer();
        threadSub?.unsubscribe();
        threadSub = null;
        unsubscribeAllCommandOutputs(true);
        if (switchingRootThread) {
          pendingFocus = null;
          clearHighlightWaveTimer();
          clearInspectedChildRetryTimer();
          inspectedChildSub?.unsubscribe();
          inspectedChildSub = null;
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
          return {
            activeThreadId: threadId,
            activeThread: selectActiveThreadState(state.activeThread, threadId),
            commandOutputsByItemId: {},
            lastVisitedAtByThreadId: nextLastVisited,
            ...(switchingRootThread
              ? {
                  inspectedChild: createClearedInspectedChildState(),
                  compareOpen: false,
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
        writePersistedNavigation(
          { activeThreadId: threadId, activeNavTab: get().activeNavTab },
          storage,
        );
        if (threadId !== null && rpcClient !== null && rpcClient.connectionState === "connected") {
          subscribeToActiveThread(threadId, false);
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
            historyCursorRefreshAttempted = false;
            return { activeThread: next };
          });
        } catch (error) {
          handleHttpAuthError(error);
          if (
            epoch !== storeEpoch ||
            get().activeThread.snapshotGeneration !== expectedGeneration
          ) {
            throw error;
          }
          const invalidCursor =
            error instanceof CockpitHttpError &&
            error.status === 400 &&
            (error.reason === "invalid_history_cursor" || error.code === "invalid_history_cursor");
          const refresh = invalidCursor && !historyCursorRefreshAttempted;
          if (refresh) historyCursorRefreshAttempted = true;
          const message = errorMessageOf(error);
          // Clear the resume point so a reconnect also fetches a fresh history cursor.
          set((state) => ({
            activeThread: {
              ...state.activeThread,
              loadingOlderHistory: false,
              ...(invalidCursor ? { historyCursor: null, hasMoreHistory: false } : {}),
              ...(refresh ? { lastSequence: null, synchronized: false } : { error: message }),
            },
            ...(refresh ? {} : { lastError: message }),
          }));
          if (refresh) {
            clearThreadRetryTimer();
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
            ...(options?.limit === undefined ? {} : { limit: options.limit }),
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
              state.inspectedChild.activeThread.threadId !== targetThreadId ||
              state.inspectedChild.activeThread.snapshotGeneration !== expectedGeneration
            ) {
              return state;
            }
            return {
              inspectedChild: {
                ...state.inspectedChild,
                activeThread: mergeOlderHistoryPage(
                  state.inspectedChild.activeThread,
                  expectedGeneration,
                  page,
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
            return {
              inspectedChild: {
                ...state.inspectedChild,
                activeThread: {
                  ...state.inspectedChild.activeThread,
                  loadingOlderHistory: false,
                  error: errorMessageOf(error),
                },
              },
              lastError: errorMessageOf(error),
            };
          });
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
        set((state) => ({
          fleetOpenByThreadId: {
            ...state.fleetOpenByThreadId,
            [threadId]: !(state.fleetOpenByThreadId[threadId] ?? false),
          },
        }));
      },

      setFleetRailOpen: (threadId, open) => {
        set((state) => ({
          fleetOpenByThreadId: {
            ...state.fleetOpenByThreadId,
            [threadId]: open,
          },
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
        });
      },

      openCompareWithKeys: (threadId, keys) => {
        set((state) => ({
          compareSeatKeysByThreadId: {
            ...state.compareSeatKeysByThreadId,
            [threadId]: Array.from(new Set(keys)),
          },
          compareOpen: true,
        }));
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
        }));
      },

      closeSettingsModal: () => {
        set({ settingsModalOpen: false });
      },

      setSettingsModalTab: (settingsModalTab) => {
        set({ settingsModalTab });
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
            },
            compareOpen: false,
            compareSeatKeysByThreadId: {},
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

        const [parentResult, childResult] = await Promise.allSettled([
          runParentStop(),
          runChildStop(),
        ]);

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

      stopSubagentWave: async (threadId, subagentIds) => {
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
        const checks = await client.callUnary("pullRequests.checks", ref);
        return checks ?? { state: "open", checks: [] };
      },

      runPullRequestAction: async (input) => {
        const client = requireConnectedClient();
        const summary = await client.callUnary("pullRequests.runAction", input);
        return summary ?? null;
      },

      dispatchCommand: async (command) => {
        const client = requireConnectedClient();
        const epoch = storeEpoch;
        const result = await client.dispatchCommandWithRetry(command);
        if (command.type === "thread.delete" && !command.onlyIfUnused && epoch === storeEpoch) {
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
        const client = requireConnectedClient();
        const result = await client.callUnary("orchestration.launchThread", input);
        get().selectThread(result.threadId);
        if (input.workspaceStrategy.type === "worktree") {
          subscribeToWorktreeSetup(result.threadId);
        }
        return result;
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

      mintAssetUrl: async (input) => {
        const client = requireConnectedClient();
        return await client.callUnary("assets.createUrl", input);
      },

      refreshProviders: async (input = {}) => {
        const client = requireConnectedClient();
        const response = await client.callUnary("server.refreshProviders", input);
        set((state) => {
          const serverConfig = applyRefreshedProviders(state.serverConfig, response.providers);
          return {
            serverConfig,
            providers: serverConfig.providers,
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
        schedulePersistedDraftsWrite();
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
        schedulePersistedDraftsWrite();
      },

      clearSubmittedDraft: (threadId, expected) => {
        const submittedAttachmentIds = new Set(expected.attachmentIds);
        set((state) => {
          const latest = state.draftsByThreadId[threadId];
          if (latest === undefined && expected.nextModelSelection === undefined) {
            return state;
          }
          const base = latest ?? EMPTY_COMPOSER_DRAFT;
          const remainingAttachments = base.attachments.filter(
            (attachment) => !submittedAttachmentIds.has(attachment.id),
          );
          const nextDraft: ComposerDraft = {
            ...base,
            text: base.text === expected.text ? "" : base.text,
            attachments: remainingAttachments,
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
        draftPersistDirty = true;
        flushPersistedDrafts();
      },

      clearThreadDraft: (threadId) => {
        set((state) => {
          if (!(threadId in state.draftsByThreadId)) return state;
          const { [threadId]: _removed, ...draftsByThreadId } = state.draftsByThreadId;
          return { draftsByThreadId };
        });
        draftPersistDirty = true;
        flushPersistedDrafts();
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
        unavailableThreadId = null;
        historyCursorRefreshAttempted = false;
        storeEpoch += 1;
        nativeWorkRequestId += 1;
        pendingFocus = null;
        clearHighlightWaveTimer();
        threadCursors.clear();
        shellCursor = null;
        threadSubagentsRequests.clear();
        providerAuthWriteSeq.clear();
        pendingFavoritesByKey.clear();
        pendingFavoriteChains.clear();
        draftUploadRunToken.clear();
        cancelDraftPersistTimer();
        if (typeof globalThis.window?.removeEventListener === "function") {
          globalThis.window.removeEventListener("pagehide", flushPersistedDrafts);
        }
        teardownStreams(true);
        rpcClient?.close();
        rpcClient = null;
        shellResyncInFlight = false;
        knownProjectIdentitiesSequence = null;
        const resetShell = createInitialShellState();
        set({
          authStatus: "unknown",
          connectionState: "idle",
          session: null,
          serverConfig: createInitialServerConfigState(),
          environment: null,
          providers: [],
          settings: null,
          ...syncShellDerived(resetShell),
          activeNavTab: "active",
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
          providerAuthByInstanceId: {},
          projectClonesById: {},
          uiPrefs: DEFAULT_PERSISTED_UI_PREFS,
          lastVisitedAtByThreadId: {},
          focusNeedsYouNonce: 0,
          consumedFocusNeedsYouNonce: 0,
          focusNeedsYouTarget: INITIAL_FOCUS_NEEDS_YOU_TARGET,
          consumedModelPickerOpenNonce: 0,
          inspectorSteerDraftsByChildKey: {},
          prRefreshGeneration: 0,
          lastUiCommand: null,
          draftsByThreadId: {},
          pendingUploadsByDraftKey: {},
          scrollByThreadId: {},
          lastError: null,
        });
      },
    };
  });
}

export const useCockpitStore = createCockpitStore();
