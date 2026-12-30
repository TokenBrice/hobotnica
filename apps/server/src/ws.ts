import {
  CommandId,
  OrchestrationDispatchCommandError,
  SourceControlRepositoryError,
} from "@hobotnica/contracts";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- A synchronous digest inside the pure provider mapping.
import * as NodeCrypto from "node:crypto";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import {
  decodeDelegatedTaskLifecycle,
  isDelegatedTaskLifecyclePaused,
  observeDelegatedTaskLifecycle,
} from "@hobotnica/shared/delegatedTaskLifecycle";

import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Result from "effect/Result";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Schedule from "effect/Schedule";
import * as DrainService from "./orchestration-v2/DrainService.ts";
import * as EventStore from "./orchestration-v2/EventStore.ts";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import { rpcInitialItems } from "./rpcInitialItems.ts";
import {
  AuthOrchestrationOperateScope,
  EnvironmentAuthorizationError,
  AuthProvidersManageScope,
  type EditorId,
  type FileManagerRevealKind,
  OrchestrationSearchThreadsError,
  ORCHESTRATION_V2_WS_METHODS,
  ORCHESTRATION_PROTOCOL_QUERY_PARAM,
  CLIENT_CAPABILITIES_QUERY_PARAM,
  SETTINGS_SECRET_REFERENCES_CAPABILITY,
  ORCHESTRATION_PROTOCOL_VERSION,
  OrchestrationV2DispatchCommandError,
  OrchestrationV2GetShellSnapshotError,
  OrchestrationV2GetThreadProjectionError,
  OrchestrationV2SubagentTelemetryError,
  OrchestrationV2ThreadLaunchError,
  SUBAGENT_ACTIVITY_LABEL_MAX_CHARS,
  SUBAGENT_FAILURE_SUMMARY_MAX_CHARS,
  SUBAGENT_LATEST_SNIPPET_MAX_CHARS,
  SUBAGENT_SUMMARY_PREVIEW_MAX_CHARS,
  type OrchestrationProjectShell,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ShellStreamItem,
  type OrchestrationV2Subagent,
  type OrchestrationV2SubagentSummary,
  type OrchestrationV2SubscribeShellInput,
  type OrchestrationV2SubscribeThreadInput,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadStreamItem,
  type SubagentActivityPhase,
  type SubagentTelemetryEntry,
  type ApplicationStoredEvent,
  type ProjectMutation,
  ProjectMutationError,
  ProviderSetupError,
  type ServerConfig as ClientServerConfig,
  ServerDrainError,
  type ServerConfigStreamEvent,
  type ServerProvider,
  serverProviderDeltas,
  type FilesystemBrowseFailure,
  FilesystemBrowseError,
  AssetWorkspaceContextNotFoundError,
  AssetWorkspaceContextResolutionError,
  SOURCE_CONTROL_MEDIA_ASSET,
  type PullRequestRef,
  WS_METHODS,
  WsRpcGroup,
} from "@hobotnica/contracts";
import {
  HttpRouter,
  HttpServerRequest,
  HttpServerRespondable,
  HttpServerResponse,
} from "effect/http";
import { RpcSerialization, RpcServer } from "effect/rpc";

import * as NativeChildWorkQuery from "./orchestration-v2/NativeChildWorkQuery.ts";
import * as BackgroundPolicy from "./background/BackgroundPolicy.ts";
import * as ServerConfig from "./config.ts";
import * as ExternalLauncher from "./process/externalLauncher.ts";
import * as ThreadManagementService from "./orchestration-v2/ThreadManagementService.ts";
import { PersistenceDecodeError } from "./persistence/Errors.ts";
import * as ThreadViewers from "./orchestration-v2/ThreadViewers.ts";
import * as CommandOutputHub from "./orchestration-v2/CommandOutputHub.ts";
import * as SubagentActivityHub from "./orchestration-v2/SubagentActivityHub.ts";
import { extractEffortFromModelSelection } from "./orchestration-v2/subagentDiagnostics.ts";
import * as ProjectionStore from "./orchestration-v2/ProjectionStore.ts";
import * as ThemeSyncService from "./bridge/ThemeSyncService.ts";
import * as ClaudeVilleBridge from "./bridge/ClaudeVilleBridge.ts";
import * as CockpitUiCommandHub from "./bridge/CockpitUiCommandHub.ts";
import * as ThreadLaunchService from "./orchestration-v2/ThreadLaunchService.ts";
import * as ThreadMessageIntake from "./orchestration-v2/ThreadMessageIntake.ts";
import * as DocumentText from "./provider/DocumentText.ts";
import * as SecretRequests from "./secrets/SecretRequests.ts";
import {
  bufferShellLiveStream,
  coalesceShellApplicationEvents,
  composeShellStreamWithEnrichment,
  dedupeShellEnrichment,
  loadOlderSettledThreadsPage,
  shellStreamItemFromEnrichmentRefresh,
  shellStreamItemFromThreadShell,
  shellStreamItemsFromInitialSnapshot,
  loadSubscriberShellSnapshot,
  canResumeShellFrom,
  resumeIdentityRoots,
  shellStreamItemsFromResumeSnapshot,
  shouldPublishShellApplicationEvent,
  skipUnchangedThreadShells,
  toShellApplicationEvent,
  type ShellApplicationEvent,
} from "./orchestration-v2/ShellStream.ts";
import { ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION } from "./orchestration-v2/ProjectionStore.ts";
import {
  coalesceLiveUpdatedEvents,
  coalesceThreadLiveStream,
} from "./orchestration-v2/ThreadLiveEventCoalescer.ts";
import {
  buildBoundedThreadStreamSnapshot,
  decideThreadResume,
  isThreadReplayRawPayloadSafe,
  threadReplayEncodedBytes,
  THREAD_RESUME_MAX_REPLAY_EVENTS,
} from "./orchestration-v2/ThreadStream.ts";
import {
  THREAD_HISTORY_PAGE_POLICY,
  THREAD_HISTORY_SNAPSHOT_ROW_LIMIT,
} from "./orchestration-v2/threadHistoryPaging.ts";
import {
  makeLiveBodyDeduper,
  projectDomainEventForWire,
  projectThreadProjectionForWire,
  threadStreamEventItem,
} from "./orchestration-v2/WireProjection.ts";
import { dedupeSnapshotBodies } from "@hobotnica/shared/orchestrationV2DedupedBodies";
import * as ProjectStore from "./orchestration-v2/ProjectStore.ts";
import * as ThreadSearch from "./orchestration-v2/ThreadSearch.ts";
import * as OrchestrationEventStore from "./persistence/OrchestrationEventStore.ts";
import { userFacingDispatchErrorMessage } from "./orchestration-v2/UserFacingErrors.ts";
import * as DashboardUsageCache from "./provider/DashboardUsageCache.ts";
import * as ProviderRegistry from "./provider/ProviderRegistry.ts";
import * as ProviderAuthService from "./provider/ProviderAuthService.ts";
import * as ProviderInstanceRegistry from "./provider/ProviderInstanceRegistry.ts";
import * as ProviderInstanceRegistryMutator from "./provider/ProviderInstanceRegistryMutator.ts";
import {
  deriveProviderInstanceConfigMap,
  seedLocalGlmInstance,
} from "./provider/ProviderInstanceRegistryHydration.ts";
import * as ServerRuntimeStartup from "./serverRuntimeStartup.ts";
import * as ServerSettings from "./serverSettings.ts";
import * as VoiceSessionService from "./voice/VoiceSessionService.ts";
import * as SourceControlRepositoryService from "./sourceControl/SourceControlRepositoryService.ts";
import { withOutputWindow } from "./rpc/OutputWindow.ts";
import { withSocketHeartbeat } from "./socketHeartbeat.ts";
import { issueAssetUrl, issueMarkdownMediaUrls } from "./assets/AssetAccess.ts";
import { deletePendingAttachment, issueAttachmentUploadUrl } from "./assets/AttachmentUpload.ts";
import * as WorkspaceEntries from "./workspace/WorkspaceEntries.ts";
import * as VcsStatusBroadcaster from "./vcs/VcsStatusBroadcaster.ts";
import * as GitVcsDriver from "./vcs/GitVcsDriver.ts";
import * as ProjectEnrichmentService from "./project/ProjectEnrichmentService.ts";
import * as ProjectService from "./project/ProjectService.ts";
import * as ManagedProjectFolders from "./project/ManagedProjectFolders.ts";
import { mutateProjectWithClone } from "./project/ProjectMutation.ts";
import * as ProjectCloneTracker from "./project/ProjectCloneTracker.ts";
import * as RepositoryIdentityResolver from "./project/RepositoryIdentityResolver.ts";
import * as WorktreeSetupTracker from "./project/WorktreeSetupTracker.ts";
import * as ServerEnvironment from "./environment/ServerEnvironment.ts";
import * as DefectReporter from "./observability/DefectReporter.ts";
import * as EventLoopMonitor from "./observability/EventLoopMonitor.ts";
import * as LocalAuth from "./security/LocalAuth.ts";
import { RpcInstrumentation, rpcInstrumentationLayer } from "./observability/RpcInstrumentation.ts";
import * as PullRequestService from "./pullRequest/PullRequestService.ts";
import { pullRequestSyncKey } from "./pullRequest/pullRequestSyncKey.ts";
import * as SqlClient from "effect/sql/SqlClient";
import * as PullRequestSyncReactor from "./orchestration-v2/PullRequestSyncReactor.ts";
import { failEnvironmentAuthInvalid } from "./security/localAuthHttp.ts";
import { isNetworkPath } from "@hobotnica/shared/path";
import { withUsageLimitsCommands } from "./lib/usageLimits.ts";
import { getQuotaPoolAggregates } from "./orchestration-v2/QuotaRoutingService.ts";
import { requestUrl } from "./requestUrl.ts";

const CONFIG_DISCOVERY_TIMEOUT = Duration.seconds(5);

const resolveDiscoveryForConfig = <A, E, R>(
  discovery: Effect.Effect<A, E, R>,
  onTimeout: () => A,
) =>
  discovery.pipe(
    Effect.timeoutOption(CONFIG_DISCOVERY_TIMEOUT),
    Effect.map(Option.getOrElse(onTimeout)),
  );

const resolveAvailableEditorsForConfig = <A, E, R>(
  discovery: Effect.Effect<ReadonlyArray<A>, E, R>,
) => resolveDiscoveryForConfig(discovery, () => []);

const resolveFileManagerRevealKindForConfig = <E, R>(
  discovery: Effect.Effect<FileManagerRevealKind | undefined, E, R>,
) => resolveDiscoveryForConfig(discovery, () => undefined);

type EditorDiscovery = Pick<
  ExternalLauncher.ExternalLauncher["Service"],
  "resolveAvailableEditors" | "resolveFileManagerRevealKind"
>;

const resolveEditorConfig = Effect.fn("ws.resolveEditorConfig")(function* <E, R>(
  availableEditors: ReadonlyArray<EditorId>,
  revealKind: Effect.Effect<FileManagerRevealKind | undefined, E, R>,
) {
  const fileManagerRevealKind = availableEditors.includes("file-manager")
    ? yield* revealKind
    : undefined;
  return {
    availableEditors,
    ...(fileManagerRevealKind === undefined
      ? {}
      : {
          shellRevealInFileManager: true,
          shellRevealInFileManagerKind: fileManagerRevealKind,
        }),
  };
});

export const withLateConfigDiscovery = <E, R>(
  config: ClientServerConfig,
  liveUpdates: Stream.Stream<ServerConfigStreamEvent, E, R>,
  launcher: EditorDiscovery,
  releaseUpdates: Stream.Stream<
    Pick<ClientServerConfig, "buildInfo" | "drainState">
  > = Stream.empty,
  themeUpdates: Stream.Stream<NonNullable<ClientServerConfig["theme"]>> = Stream.empty,
) => {
  const lateEditorConfig = Stream.fromEffect(launcher.resolveAvailableEditors()).pipe(
    Stream.filter(
      (editors) =>
        editors.join() !== config.availableEditors.join() ||
        (editors.includes("file-manager") && config.shellRevealInFileManagerKind === undefined),
    ),
    // Unbounded, unlike the snapshot: this exists to deliver a probe that
    // outlasts the snapshot's timeout.
    Stream.mapEffect((editors) =>
      resolveEditorConfig(editors, launcher.resolveFileManagerRevealKind()),
    ),
    Stream.filter(
      (editorConfig) =>
        editorConfig.availableEditors.join() !== config.availableEditors.join() ||
        editorConfig.shellRevealInFileManagerKind !== config.shellRevealInFileManagerKind,
    ),
    Stream.map((editorConfig) => ({ type: "editorsResolved" as const, editorConfig })),
  );

  return Stream.merge(
    Stream.merge(
      Stream.merge(liveUpdates, lateEditorConfig),
      themeUpdates.pipe(Stream.map((theme) => ({ type: "themeUpdated" as const, theme }))),
    ),
    releaseUpdates.pipe(Stream.map((state) => ({ type: "releaseUpdated" as const, state }))),
  ).pipe(
    Stream.mapAccum(
      (): ClientServerConfig => config,
      (current, event): readonly [ClientServerConfig, ReadonlyArray<ServerConfigStreamEvent>] => {
        switch (event.type) {
          case "editorsResolved": {
            const {
              availableEditors: _editors,
              shellRevealInFileManager: _reveal,
              shellRevealInFileManagerKind: _revealKind,
              ...rest
            } = current;
            const next = { ...rest, ...event.editorConfig };
            return [next, [{ version: 1, type: "snapshot", config: next }]];
          }
          case "releaseUpdated": {
            const next = { ...current, ...event.state };
            return [next, [{ version: 1, type: "snapshot", config: next }]];
          }
          case "themeUpdated": {
            const next = {
              ...current,
              ...(event.theme === undefined ? {} : { theme: event.theme }),
            };
            return [next, [{ version: 1, type: "snapshot", config: next }]];
          }
          case "providerStatuses":
            return [{ ...current, providers: event.payload.providers }, [event]];
          case "settingsUpdated":
            return [{ ...current, settings: event.payload.settings }, [event]];
          default:
            return [current, [event]];
        }
      },
    ),
  );
};

// Discoveries run side by side so the slowest one, not their sum, bounds the
// server config snapshot. Each degrades on timeout rather than failing it.
export const resolveOpenDiscoveryForConfig = <E1, R1, E2, R2>(discovery: {
  readonly editors: Effect.Effect<ReadonlyArray<EditorId>, E1, R1>;
  readonly fileManagerRevealKind: Effect.Effect<FileManagerRevealKind | undefined, E2, R2>;
}) =>
  Effect.all(
    [
      resolveAvailableEditorsForConfig(discovery.editors),
      resolveFileManagerRevealKindForConfig(discovery.fileManagerRevealKind),
    ],
    { concurrency: 2 },
  ).pipe(
    Effect.flatMap(([availableEditors, reveal]) =>
      resolveEditorConfig(availableEditors, Effect.succeed(reveal)),
    ),
  );

// A failed scan leaves no cwd snapshot, so a client without the machine catalog gets it
// as a pending snapshot, which it shows while it retries the scan.
function workspaceSnapshotOrCatalog(
  provider: ServerProvider,
  cwd: string,
  catalogOnDemand: boolean,
) {
  const snapshots = (provider.workspaceSnapshots ?? []).filter((snapshot) => snapshot.cwd === cwd);
  if (snapshots.length > 0 || !catalogOnDemand) return snapshots;
  return [
    {
      cwd,
      checkedAt: provider.checkedAt,
      slashCommands: provider.slashCommands,
      slashCommandsPending: true,
      skills: provider.skills,
    },
  ];
}

// What an on-demand catalog client keeps of the machine catalog: full entries come from the
// cwd snapshot it fetches, and skill names and labels keep skill links working without one.
function machineCatalogNames(provider: Pick<ServerProvider, "slashCommands" | "skills">) {
  return {
    slashCommands: provider.slashCommands.map(({ name }) => ({ name })),
    skills: provider.skills.map(({ description: _d, shortDescription: _s, ...skill }) => skill),
  };
}

// Adding /usage-limits creates a new array on each projection. Keep its identity stable
// for the digest cache while the underlying command catalog is unchanged.
const commandsWithUsage = new WeakMap<
  ServerProvider["slashCommands"],
  ServerProvider["slashCommands"]
>();
const withConfigUsageCommands = (providers: ReadonlyArray<ServerProvider>) =>
  withUsageLimitsCommands(providers, []).map((provider, index) => {
    const original = providers[index]!.slashCommands;
    if (original === provider.slashCommands) return provider;
    const cached = commandsWithUsage.get(original);
    if (cached) return { ...provider, slashCommands: cached };
    commandsWithUsage.set(original, provider.slashCommands);
    return provider;
  });

// Stable across restarts, so a client's cached lists stay current until the catalog changes.
// It covers the full entries: a changed description or input hint must reach the client too.
const catalogDigestsByCommands = new WeakMap<
  ServerProvider["slashCommands"],
  WeakMap<ServerProvider["skills"], string>
>();
const machineCatalogDigest = ({
  slashCommands,
  skills,
}: Pick<ServerProvider, "slashCommands" | "skills">) => {
  let digests = catalogDigestsByCommands.get(slashCommands);
  if (digests === undefined) {
    digests = new WeakMap();
    catalogDigestsByCommands.set(slashCommands, digests);
  }
  const cached = digests.get(skills);
  if (cached !== undefined) return cached;
  const digest = NodeCrypto.createHash("sha256")
    .update(JSON.stringify([slashCommands, skills]))
    .digest("hex")
    .slice(0, 16);
  digests.set(skills, digest);
  return digest;
};

// Names, or the digest that stands for them, still change the config when the machine catalog
// does, so the client refetches its cwd snapshot.
function withoutWorkspaceSnapshots(
  providers: ReadonlyArray<ServerProvider>,
  catalogsPerCwd: ReadonlySet<string> = new Set(),
  catalogDigests = false,
): ServerProvider[] {
  return providers.map(({ workspaceSnapshots: _workspaceSnapshots, ...provider }) => {
    if (!catalogsPerCwd.has(provider.instanceId)) return provider;
    return catalogDigests
      ? {
          ...provider,
          slashCommands: [],
          skills: [],
          catalogDigest: machineCatalogDigest(provider),
        }
      : { ...provider, ...machineCatalogNames(provider) };
  });
}

// Deltas are taken from the list this client last received, which a late snapshot replaces.
const withProviderStatusDeltas = (sent: ReadonlyArray<ServerProvider>) =>
  Stream.mapAccum(
    () => sent,
    (
      previous,
      event: ServerConfigStreamEvent,
    ): readonly [ReadonlyArray<ServerProvider>, ReadonlyArray<ServerConfigStreamEvent>] => {
      if (event.type === "snapshot") return [event.config.providers, [event]];
      if (event.type !== "providerStatuses") return [previous, [event]];
      const { providers } = event.payload;
      return [
        providers,
        [
          {
            version: 1,
            type: "providerStatusDeltas",
            payload: { providers: serverProviderDeltas(previous, providers) },
          },
        ],
      ];
    },
  );

function unexpectedCompatibilityError(error: never): never {
  throw new Error(`Unhandled compatibility error: ${String(error)}`);
}

function filesystemBrowseFailureContext(error: WorkspaceEntries.WorkspaceEntriesBrowseError): {
  readonly failure: FilesystemBrowseFailure;
  readonly parentPath?: string;
  readonly platform?: string;
  readonly pathMissing?: boolean;
} {
  switch (error._tag) {
    case "WorkspaceEntriesWindowsPathUnsupportedError":
      return { failure: "windows_path_unsupported", platform: error.platform };
    case "WorkspaceEntriesCurrentProjectRequiredError":
      return { failure: "current_project_required" };
    case "WorkspaceEntriesReadDirectoryError":
      return {
        failure: "read_directory_failed",
        parentPath: error.parentPath,
        ...(error.pathMissing ? { pathMissing: true } : {}),
      };
    default:
      return unexpectedCompatibilityError(error);
  }
}

function truncateSummaryText(text: string | null | undefined, maxChars: number): string | null {
  if (text == null) return null;
  const normalized = text.replace(/\s+/gu, " ").trim();
  if (normalized.length === 0) return null;
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, Math.max(1, maxChars - 1))}…`;
}

function phaseFromSubagentStatus(
  status: OrchestrationV2Subagent["status"],
  origin?: OrchestrationV2Subagent["origin"],
): SubagentActivityPhase {
  switch (status) {
    case "idle":
      return origin === "provider_native" ? "completed" : "starting";
    case "pending":
      return "starting";
    case "running":
    case "waiting":
      return "thinking";
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "cancelled":
    case "rolled_back":
    case "interrupted":
      return "interrupted";
  }
}

function summarizeSubagentWithOverlay(
  subagent: ProjectionStore.ThreadSubagentPageRow,
  overlay: SubagentTelemetryEntry | undefined,
): OrchestrationV2SubagentSummary {
  const lifecycle = decodeDelegatedTaskLifecycle(subagent);
  const updatedAtMs = DateTime.toEpochMillis(subagent.updatedAt);
  const observation =
    subagent.origin === "app_owned"
      ? observeDelegatedTaskLifecycle(lifecycle, updatedAtMs)
      : undefined;
  const raw = lifecycle._tag === "Unrecognized" ? lifecycle.raw : undefined;
  const isPaused = isDelegatedTaskLifecyclePaused(lifecycle) || raw?.workState === "paused";
  const pause =
    lifecycle._tag === "Paused"
      ? lifecycle.pause
      : lifecycle._tag === "Cancelling"
        ? lifecycle.lastPause
        : raw?.pause;
  const cancellationReason =
    lifecycle._tag === "StoppingForTimeout"
      ? "execution_timeout"
      : lifecycle._tag === "Settled"
        ? lifecycle.cancellationReason
        : raw?.cancellationReason;
  const promptPreview =
    truncateSummaryText(subagent.prompt, SUBAGENT_SUMMARY_PREVIEW_MAX_CHARS) ?? "";
  const resultPreview = truncateSummaryText(
    isPaused ? (pause?.partialSummary ?? null) : subagent.result,
    SUBAGENT_SUMMARY_PREVIEW_MAX_CHARS,
  );
  const effort =
    overlay?.effort ??
    extractEffortFromModelSelection(subagent.modelSelection) ??
    subagent.effort ??
    null;
  const toolCallCount =
    overlay?.toolCallCount === undefined && subagent.toolCallCount === undefined
      ? undefined
      : Math.max(overlay?.toolCallCount ?? 0, subagent.toolCallCount ?? 0);
  const failureSummary =
    overlay?.failureSummary ??
    (subagent.status === "failed"
      ? (subagent.failureSummary ??
        truncateSummaryText(
          subagent.result ?? subagent.progress,
          SUBAGENT_FAILURE_SUMMARY_MAX_CHARS,
        ))
      : null);
  const failureClass =
    overlay?.failureClass ??
    (subagent.status === "failed" ? (subagent.failureClass ?? null) : null);
  const planProgress = overlay?.planProgress ?? subagent.planProgress ?? null;
  const tokenUsage = overlay?.tokenUsage ?? subagent.tokenUsage ?? null;
  const phase = isPaused
    ? "interrupted"
    : (overlay?.phase ?? phaseFromSubagentStatus(subagent.status, subagent.origin));
  const awaitingAdmission =
    !isPaused &&
    subagent.completedAt === null &&
    phase === "starting" &&
    overlay?.awaitingAdmission === true;
  return {
    key:
      overlay?.key ??
      subagent.childThreadId ??
      SubagentActivityHub.nativeSubagentEntryKey(subagent.threadId, subagent.id),
    subagentId: subagent.id,
    threadId: subagent.threadId,
    runId: subagent.runId,
    origin: subagent.origin,
    driver: subagent.driver,
    providerInstanceId: subagent.providerInstanceId,
    childThreadId: overlay?.childThreadId ?? subagent.childThreadId,
    waveId:
      subagent.seatIndex === undefined ? (overlay?.waveId ?? subagent.waveId) : subagent.waveId,
    ...(subagent.rosterName === undefined ? {} : { rosterName: subagent.rosterName }),
    ...(subagent.seatIndex === undefined ? {} : { seatIndex: subagent.seatIndex }),
    role: overlay?.role ?? subagent.title ?? null,
    title: overlay?.title ?? subagent.title,
    model:
      overlay?.model ??
      subagent.executedModel ??
      subagent.model ??
      subagent.modelSelection?.model ??
      null,
    effort,
    status: subagent.status,
    phase,
    ...(awaitingAdmission ? { awaitingAdmission: true as const } : {}),
    ...(observation === undefined ? {} : { lifecycle: observation }),
    ...(isPaused && pause != null ? { workState: "paused" as const, pause } : {}),
    ...(cancellationReason == null ? {} : { cancellationReason }),
    ...(subagent.executionTimeoutMs === undefined
      ? {}
      : { executionTimeoutMs: subagent.executionTimeoutMs }),
    promptPreview,
    resultPreview,
    activeToolName: isPaused ? null : (overlay?.activeToolName ?? null),
    currentActivityLabel:
      overlay?.currentActivityLabel ??
      truncateSummaryText(subagent.progress ?? subagent.title, SUBAGENT_ACTIVITY_LABEL_MAX_CHARS),
    latestSnippet:
      overlay?.latestSnippet ??
      truncateSummaryText(subagent.result ?? subagent.progress, SUBAGENT_LATEST_SNIPPET_MAX_CHARS),
    ...(toolCallCount === undefined ? {} : { toolCallCount }),
    failureSummary,
    failureClass,
    planProgress,
    tokenUsage,
    pendingActionCount:
      overlay?.pendingActions.filter((action) => action.audience !== "parent").length ?? 0,
    startedAtMs:
      overlay?.startedAtMs ??
      (subagent.startedAt === null ? null : DateTime.toEpochMillis(subagent.startedAt)),
    updatedAtMs: Math.max(updatedAtMs, overlay?.updatedAtMs ?? 0),
    completedAtMs:
      observation === undefined && overlay?.completedAtMs != null
        ? overlay.completedAtMs
        : subagent.completedAt === null
          ? null
          : DateTime.toEpochMillis(subagent.completedAt),
  };
}

const PROVIDER_STATUS_DEBOUNCE_MS = 200;

// Middleware added later wraps middleware added earlier, so instrumentation wraps authorization.
export const ServerWsRpcGroup = WsRpcGroup.middleware(RpcInstrumentation);

function hasCompatibleOrchestrationProtocol(url: URL): boolean {
  return (
    url.searchParams.get(ORCHESTRATION_PROTOCOL_QUERY_PARAM) ===
    String(ORCHESTRATION_PROTOCOL_VERSION)
  );
}

function readSettingsClient(url: URL) {
  const capabilities = url.searchParams.get(CLIENT_CAPABILITIES_QUERY_PARAM)?.split(",") ?? [];
  return {
    secretReferences: capabilities.includes(SETTINGS_SECRET_REFERENCES_CAPABILITY),
  };
}

function shouldUseBoundedThreadSnapshot(input: {
  readonly acceptBoundedSnapshot?: boolean;
  readonly acceptDeferredWork?: boolean;
}): boolean {
  return input.acceptBoundedSnapshot === true;
}

const enrichProjectShells = Effect.fn("ws.orchestrationV2.enrichProjectShells")(
  (projects: ReadonlyArray<OrchestrationProjectShell>) =>
    Effect.flatMap(ProjectEnrichmentService.ProjectEnrichmentService, (projectEnrichment) =>
      Effect.forEach(
        projects,
        (project) =>
          projectEnrichment.getAvailable(project.workspaceRoot).pipe(
            Effect.map((enrichment) => ({
              project: {
                ...project,
                repositoryIdentity: enrichment.repositoryIdentity,
                ...(enrichment.fileDefaultInteractionMode === undefined
                  ? {}
                  : { fileDefaultInteractionMode: enrichment.fileDefaultInteractionMode }),
                ...(enrichment.fileDefaultThreadEnvMode === undefined
                  ? {}
                  : { fileDefaultThreadEnvMode: enrichment.fileDefaultThreadEnvMode }),
                ...(enrichment.voiceDictionary === undefined
                  ? {}
                  : { voiceDictionary: enrichment.voiceDictionary }),
                ...(enrichment.repoTeamRosters === undefined
                  ? {}
                  : { repoTeamRosters: enrichment.repoTeamRosters }),
              },
              repositoryIdentityResolved: enrichment.repositoryIdentityResolved,
            })),
          ),
        { concurrency: 16 },
      ).pipe(
        Effect.map((enriched) => ({
          projects: enriched.map((entry) => entry.project),
          resolvedRepositoryIdentityRoots: enriched
            .filter((entry) => entry.repositoryIdentityResolved)
            .map((entry) => entry.project.workspaceRoot),
        })),
      ),
    ),
);

const isPersistenceDecodeError = Schema.is(PersistenceDecodeError);
const isPrunedBoundaryCrossed = Schema.is(EventStore.PrunedBoundaryCrossed);
const isProjectionStoreThreadNotFoundError = Schema.is(
  ProjectionStore.ProjectionStoreThreadNotFoundError,
);

function findErrorCause<A>(error: unknown, matches: (value: unknown) => value is A): A | undefined {
  for (let depth = 0; depth < 16; depth += 1) {
    if (matches(error)) return error;
    if (!Predicate.hasProperty(error, "cause")) break;
    error = error.cause;
  }
  return undefined;
}

/** Why stored events cannot continue a client's stream, when a fresh snapshot can. */
const catchUpGap = (cause: unknown) =>
  findErrorCause(cause, isPersistenceDecodeError) ?? findErrorCause(cause, isPrunedBoundaryCrossed);

const displayShellOptions = { isolateUnreadable: true } as const;

// Decoded wire inputs never hold undefined; this only narrows their optional keys.
const definedFields = <T extends object>(value: T) =>
  Object.fromEntries(Object.entries(value).filter(([, field]) => field !== undefined)) as {
    [K in keyof T as undefined extends T[K] ? never : K]: T[K];
  } & { [K in keyof T as undefined extends T[K] ? K : never]?: Exclude<T[K], undefined> };

const THREAD_LAUNCH_FAILURE_OPERATIONS: Partial<Record<string, string>> = {
  AttachmentClaimError: "claim-attachments",
  ThreadManagementProviderInstanceDisabledError: "validate-provider",
  ThreadLaunchBaseRefError: "validate-branch",
  ThreadLaunchBranchExistsError: "validate-branch",
  ThreadLaunchBranchConflictError: "validate-branch",
  ThreadLaunchNotRepositoryError: "validate-branch",
};

export const subscribeOrchestrationV2Thread = Effect.fn("ws.orchestrationV2.subscribeThread")(
  function* (input: OrchestrationV2SubscribeThreadInput) {
    const threadManagement = yield* ThreadManagementService.ThreadManagementService;
    const dedupeBodies = input.acceptDedupedBodies === true;
    // Replay, snapshot, and live tail share one deduper: it must see every delivered record.
    const applicationEvents = yield* OrchestrationEventStore.OrchestrationEventStore;

    yield* Effect.annotateCurrentSpan({
      "orchestration_v2.thread_id": input.threadId,
    });

    // Passing the thread id selects its live route in the event sink.
    const threadEventsFrom = (afterSequence: number) =>
      threadManagement
        .streamStoredEventsFrom({
          threadId: input.threadId,
          afterSequence,
        })
        .pipe(
          Stream.provideService(EventStore.FailOnPrunedCatchUp, true),
          Stream.map(threadStreamEventItem),
          coalesceThreadLiveStream,
        );

    const loadReplayThrough = (afterSequence: number, throughSequence: number) =>
      applicationEvents
        .readAgentEvents({
          threadId: input.threadId,
          afterSequence,
          throughSequence,
          limit: THREAD_RESUME_MAX_REPLAY_EVENTS + 1,
          // Downgrades can leave unknown rows; skip them and resume live from highWater so later events survive.
          skipUnknownEventTypes: true,
        })
        .pipe(
          Stream.map((stored) => ({
            kind: "event" as const,
            sequence: stored.sequence,
            event: projectDomainEventForWire(stored.event),
          })),
          Stream.runCollect,
          Effect.map((items) => Array.from(items)),
          Effect.catchTags({
            PersistenceDecodeError: (cause) =>
              Effect.logWarning("Replacing unreadable thread replay with a snapshot", {
                threadId: input.threadId,
                afterSequence,
                throughSequence,
                error: cause.message,
              }).pipe(Effect.as(null)),
          }),
          Effect.mapError(
            (cause) =>
              new OrchestrationV2GetThreadProjectionError({
                threadId: input.threadId,
                message: `Failed while replaying orchestration V2 thread ${input.threadId}`,
                cause,
              }),
          ),
        );

    const completionMarker =
      input.requestCompletionMarker === true
        ? Stream.make({ kind: "synchronized" as const })
        : Stream.empty;

    const snapshotThenLive = Effect.fn("ws.orchestrationV2.threadSnapshotThenLive")(
      function* (): Effect.fn.Return<
        Stream.Stream<OrchestrationV2ThreadStreamItem, OrchestrationV2GetThreadProjectionError>,
        OrchestrationV2GetThreadProjectionError
      > {
        const useBoundedSnapshot = shouldUseBoundedThreadSnapshot(input);
        const snapshot = yield* (
          useBoundedSnapshot
            ? threadManagement.getThreadSnapshotWindow(input.threadId, {
                rowLimit: THREAD_HISTORY_SNAPSHOT_ROW_LIMIT,
                deferWork: input.acceptDeferredWork === true,
                userTurnLimit: THREAD_HISTORY_PAGE_POLICY.maxUserTurns,
              })
            : threadManagement.getThreadSnapshot(input.threadId)
        ).pipe(
          Effect.mapError(
            (cause) =>
              new OrchestrationV2GetThreadProjectionError({
                threadId: input.threadId,
                message: `Failed to load orchestration V2 thread ${input.threadId}`,
                ...(findErrorCause(cause, isProjectionStoreThreadNotFoundError) === undefined
                  ? {}
                  : { reason: "not_found" as const }),
                cause,
              }),
          ),
        );
        const { snapshotSequence } = snapshot;
        const snapshotItem = useBoundedSnapshot
          ? buildBoundedThreadStreamSnapshot({
              ...snapshot,
              compactTurnItems: input.acceptCompactTurnItems === true,
              dedupeBodies,
              compactIds: input.acceptCompactIds === true,
            })
          : (() => {
              const projection = projectThreadProjectionForWire(snapshot.projection);
              return {
                kind: "snapshot" as const,
                snapshotSequence,
                projection: dedupeBodies ? dedupeSnapshotBodies(projection) : projection,
              };
            })();
        return rpcInitialItems([snapshotItem]).pipe(
          Stream.concat(completionMarker),
          Stream.concat(
            liveWithSnapshotRecovery(snapshotSequence, runLedgerItem(snapshot.projection)),
          ),
        );
      },
    );

    const runLedgerItem = ({
      runLedger,
      waveRunLedgers,
    }: Pick<Partial<OrchestrationV2ThreadProjection>, "runLedger" | "waveRunLedgers">) =>
      runLedger === undefined || waveRunLedgers === undefined
        ? undefined
        : { kind: "run-ledger" as const, runLedger, waveRunLedgers };

    // `held` is the ledger the snapshot delivered; a resumed client's is unknown, so it gets one.
    const ledgerUpdates = (held: ReturnType<typeof runLedgerItem>) =>
      input.acceptRunLedgerUpdates === true
        ? threadManagement.streamRunLedgerChanges(input.threadId).pipe(
            Stream.mapEffect(() =>
              threadManagement
                .getThreadRecords(input.threadId, ["runLedger", "waveRunLedgers"])
                .pipe(
                  Effect.map(runLedgerItem),
                  Effect.catch((cause) =>
                    Effect.logWarning("Unable to refresh thread run ledger", {
                      threadId: input.threadId,
                      cause,
                    }).pipe(Effect.as(undefined)),
                  ),
                ),
            ),
            Stream.filter((item) => item !== undefined),
            (updates) => (held === undefined ? updates : Stream.concat(Stream.make(held), updates)),
            Stream.changesWith((left, right) => JSON.stringify(left) === JSON.stringify(right)),
            Stream.drop(held === undefined ? 0 : 1),
          )
        : Stream.empty;

    const liveWithSnapshotRecovery = (
      afterSequence: number,
      heldLedger?: ReturnType<typeof runLedgerItem>,
    ) =>
      threadEventsFrom(afterSequence).pipe(
        (live) =>
          input.acceptRunLedgerUpdates === true
            ? Stream.merge(live, ledgerUpdates(heldLedger))
            : live,
        Stream.catch((cause) => {
          const gap = catchUpGap(cause);
          if (gap === undefined) {
            return Stream.fail(
              new OrchestrationV2GetThreadProjectionError({
                threadId: input.threadId,
                message: `Failed while streaming orchestration V2 thread ${input.threadId}`,
                cause,
              }),
            );
          }
          return Stream.unwrap(
            Effect.logWarning("Replacing incomplete thread catch-up with a snapshot", {
              threadId: input.threadId,
              afterSequence,
              error: gap.message,
            }).pipe(Effect.andThen(snapshotThenLive())),
          );
        }),
      );

    const stream = yield* Effect.gen(function* () {
      // The live tail reads stored events from the cursor the replay ends at, so nothing published in between is lost.
      if (input.afterSequence !== undefined) {
        const highWater = yield* applicationEvents.latestAgentSequence(input.threadId).pipe(
          Effect.mapError(
            (cause) =>
              new OrchestrationV2GetThreadProjectionError({
                threadId: input.threadId,
                message: `Failed to prepare orchestration V2 thread ${input.threadId} replay`,
                cause,
              }),
          ),
        );
        // An idle thread's cursor sits at its own high-water: nothing was missed, so skip replay reads.
        if (input.afterSequence === highWater) {
          return Stream.concat(completionMarker, liveWithSnapshotRecovery(highWater));
        }
        if (input.afterSequence > highWater) {
          return yield* snapshotThenLive();
        }
        const prunedThrough = yield* applicationEvents.prunedThroughSequence.pipe(
          Effect.mapError(
            (cause) =>
              new OrchestrationV2GetThreadProjectionError({
                threadId: input.threadId,
                message: `Failed to prepare orchestration V2 thread ${input.threadId} replay`,
                cause,
              }),
          ),
        );
        if (input.afterSequence < prunedThrough) {
          return yield* snapshotThenLive();
        }
        const stats = yield* applicationEvents
          .getAgentReplayStats({
            threadId: input.threadId,
            afterSequence: input.afterSequence,
            throughSequence: highWater,
            maxEvents: THREAD_RESUME_MAX_REPLAY_EVENTS,
          })
          .pipe(
            Effect.mapError(
              (cause) =>
                new OrchestrationV2GetThreadProjectionError({
                  threadId: input.threadId,
                  message: `Failed to measure orchestration V2 thread ${input.threadId} replay`,
                  cause,
                }),
            ),
          );
        // Bound stored and projected payload bytes separately; neither bounds process memory.
        if (
          stats.eventCount > THREAD_RESUME_MAX_REPLAY_EVENTS ||
          !isThreadReplayRawPayloadSafe(stats.rawPayloadBytes)
        ) {
          return yield* snapshotThenLive();
        }
        if (stats.hasCreateEvent) {
          const shell = yield* threadManagement.getThreadShell(input.threadId).pipe(
            Effect.mapError(
              (cause) =>
                new OrchestrationV2GetThreadProjectionError({
                  threadId: input.threadId,
                  message: `Failed to locate recreated orchestration V2 thread ${input.threadId}`,
                  cause,
                }),
            ),
          );
          // Retained creation events may describe deleted threads; replace replay only if a snapshot exists.
          if (shell !== null) return yield* snapshotThenLive();
        }
        const replayed = yield* loadReplayThrough(input.afterSequence, highWater);
        if (replayed === null) return yield* snapshotThenLive();
        // Pruning publishes its boundary before deleting, so a pass during the read shows up here.
        if (
          input.afterSequence < highWater &&
          input.afterSequence <
            (yield* applicationEvents.prunedThroughSequence.pipe(
              Effect.mapError(
                (cause) =>
                  new OrchestrationV2GetThreadProjectionError({
                    threadId: input.threadId,
                    message: `Failed to prepare orchestration V2 thread ${input.threadId} replay`,
                    cause,
                  }),
              ),
            ))
        ) {
          return yield* snapshotThenLive();
        }
        // A deleted thread reads as gone: its replay starts at the deletion.
        const deletion = replayed.findLastIndex((item) => item.event.type === "thread.deleted");
        const replay = coalesceLiveUpdatedEvents(
          deletion === -1 ? replayed : replayed.slice(deletion),
        );
        const plan = decideThreadResume({
          afterSequence: input.afterSequence,
          highWater,
          replayEventCount: replay.length,
          replayEncodedBytes: threadReplayEncodedBytes(replay),
        });
        if (plan.mode === "snapshot") {
          return yield* snapshotThenLive();
        }
        return rpcInitialItems(replay).pipe(
          Stream.concat(completionMarker),
          Stream.concat(liveWithSnapshotRecovery(highWater)),
        );
      }

      return yield* snapshotThenLive();
    });
    return dedupeBodies ? Stream.suspend(() => Stream.map(stream, makeLiveBodyDeduper())) : stream;
  },
);

// Sequences, not rows: bounds what one shell catch-up read holds in memory.
const SHELL_CATCH_UP_WINDOW = 500;

export const subscribeOrchestrationV2Shell = Effect.fn("ws.orchestrationV2.subscribeShell")(
  function* (input: OrchestrationV2SubscribeShellInput) {
    const sql = yield* SqlClient.SqlClient;
    const threadManagement = yield* ThreadManagementService.ThreadManagementService;
    const applicationEvents = yield* OrchestrationEventStore.OrchestrationEventStore;
    const projects = yield* ProjectStore.ProjectStoreV2;
    const projectService = yield* ProjectService.ProjectService;
    const projectEnrichment = yield* ProjectEnrichmentService.ProjectEnrichmentService;
    let subagentThreadIds = new Set<string>();
    const filterSubagentTranscript = (stored: ApplicationStoredEvent) =>
      shouldPublishShellApplicationEvent(stored, subagentThreadIds);

    const enrichmentChanges = yield* projectEnrichment.subscribeChanges;
    const loadProjectMetadataSnapshot = Effect.fn("ws.orchestrationV2.loadProjectMetadataSnapshot")(
      function* (snapshotSequence: number) {
        const enriched = yield* enrichProjectShells(yield* projects.listShells());
        return {
          snapshot: {
            schemaVersion: ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION,
            snapshotSequence,
            projects: enriched.projects,
            threads: [],
            archivedThreads: [],
          } as OrchestrationV2ShellSnapshot,
          resolvedRepositoryIdentityRoots: enriched.resolvedRepositoryIdentityRoots,
        };
      },
    );
    const loadSnapshot = Effect.fn("ws.orchestrationV2.loadShellSnapshot")(function* () {
      const forSubscriber = yield* loadSubscriberShellSnapshot({
        sql,
        listShellIndex: threadManagement.listActiveShellIndex(),
        readThreads: (threadIds) =>
          threadManagement.readShellSnapshot({
            ...displayShellOptions,
            location: "active",
            ...(threadIds === undefined ? {} : { threadIds }),
          }),
        listProjects: projects.listShells(),
        latestSequence: applicationEvents.latestApplicationSequence,
        options: {
          omitIdleSubagents: input.omitIdleSubagents === true,
          omitOlderSettled: input.omitOlderSettled === true,
        },
      });
      subagentThreadIds = forSubscriber.subagentThreadIds;
      const enriched = yield* enrichProjectShells(forSubscriber.snapshot.projects);
      return {
        snapshot: {
          ...forSubscriber.snapshot,
          projects: enriched.projects,
        } as OrchestrationV2ShellSnapshot,
        resolvedRepositoryIdentityRoots: enriched.resolvedRepositoryIdentityRoots,
      };
    });
    const projectItem = Effect.fn("ws.orchestrationV2.projectShellItem")(function* (
      stored: Extract<ShellApplicationEvent, { readonly aggregateKind: "project" }>,
    ) {
      if (stored.type === "project.deleted") {
        return {
          kind: "project.removed" as const,
          sequence: stored.sequence,
          projectId: stored.aggregateId,
        };
      }
      const project = yield* projectService.getShell(stored.aggregateId);
      return Option.match(project, {
        onNone: () => ({
          kind: "project.removed" as const,
          sequence: stored.sequence,
          projectId: stored.aggregateId,
        }),
        onSome: (value) => ({
          kind: "project.updated" as const,
          sequence: stored.sequence,
          project: value,
        }),
      });
    });

    const projectShellItems = Effect.fn("ws.orchestrationV2.projectShellItems")(function* (
      events: ReadonlyArray<ShellApplicationEvent>,
    ) {
      const coalesced = coalesceShellApplicationEvents(events);
      const threadIds = coalesced.flatMap((stored) =>
        "aggregateKind" in stored ? [] : [stored.event.threadId],
      );
      // A failed batch can't name its thread, so the scalar reads below report which one is bad.
      const batch =
        threadIds.length > 1
          ? yield* threadManagement
              .getShellSnapshot({ ...displayShellOptions, threadIds })
              .pipe(Effect.orElseSucceed(() => null))
          : null;
      const batchedShells =
        batch === null
          ? null
          : new Map(
              [...batch.threads, ...batch.archivedThreads].map(
                (shell) => [shell.id, shell] as const,
              ),
            );
      return yield* Effect.forEach(
        coalesced,
        (stored) =>
          Effect.gen(function* () {
            if ("aggregateKind" in stored) {
              return yield* projectItem(stored);
            }
            const threadId = stored.event.threadId;
            const shell =
              batchedShells === null
                ? yield* threadManagement.getThreadShell(threadId)
                : (batchedShells.get(threadId) ?? null);
            return shellStreamItemFromThreadShell({ stored, shell });
          }),
        { concurrency: 8 },
      );
    });

    const toShellStream = <E, R>(stream: Stream.Stream<ShellApplicationEvent, E, R>) =>
      stream.pipe(
        Stream.groupedWithin(512, Duration.millis(50)),
        Stream.mapEffect((events) => projectShellItems(Array.from(events))),
        Stream.flatMap(Stream.fromIterable),
        skipUnchangedThreadShells,
      );

    const catchUpThrough = (afterSequence: number, head: number) =>
      Stream.paginate(afterSequence, (cursor) => {
        const throughSequence = Math.min(cursor + SHELL_CATCH_UP_WINDOW, head);
        return EventStore.readUnprunedPage({
          afterSequence: cursor,
          page: applicationEvents
            .readApplicationEvents({ afterSequence: cursor, throughSequence })
            .pipe(
              Stream.filter(filterSubagentTranscript),
              Stream.map(toShellApplicationEvent),
              Stream.runCollect,
            ),
          prunedThroughSequence: applicationEvents.prunedThroughSequence,
        }).pipe(
          Effect.map(
            (events) =>
              [
                events,
                throughSequence >= head ? Option.none() : Option.some(throughSequence),
              ] as const,
          ),
        );
      });
    // The event store's own tail does not check for pruning, so it only takes over at the head.
    const eventsFrom = (
      afterSequence: number,
    ): Stream.Stream<ShellApplicationEvent, Stream.Error<ReturnType<typeof catchUpThrough>>> =>
      Stream.unwrap(
        Effect.map(applicationEvents.latestApplicationSequence, (head) =>
          head <= afterSequence
            ? applicationEvents.streamProjectedApplicationEvents({
                afterSequence,
                project: toShellApplicationEvent,
                filter: filterSubagentTranscript,
              })
            : Stream.concat(
                catchUpThrough(afterSequence, head),
                Stream.suspend(() => eventsFrom(head)),
              ),
        ),
      );
    const readLive = (afterSequence: number) =>
      bufferShellLiveStream(toShellStream(eventsFrom(afterSequence)));

    const enrichmentRefreshes = Stream.fromSubscription(enrichmentChanges).pipe(
      Stream.filter((change) => change.repositoryIdentityResolved),
      Stream.groupedWithin(64, Duration.millis(25)),
      Stream.mapEffect((changes) =>
        Effect.gen(function* () {
          const roots = new Set(Array.from(changes, (change) => change.workspaceRoot));
          const snapshotSequence = yield* applicationEvents.latestApplicationSequence;
          const changedProjects = (yield* enrichProjectShells(
            (yield* projects.listShells()).filter((project) => roots.has(project.workspaceRoot)),
          )).projects;
          return shellStreamItemFromEnrichmentRefresh({
            snapshot: {
              schemaVersion: ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION,
              snapshotSequence,
              projects: changedProjects,
              threads: [],
              archivedThreads: [],
            } as OrchestrationV2ShellSnapshot,
            changes: Array.from(changes),
          });
        }),
      ),
    );

    // Subscribe before loading for racing enrichments; initial refresh covers pre-subscription completions and cold HTTP snapshots.
    const completionMarker = (throughSequence?: number) =>
      input.requestCompletionMarker === true
        ? Stream.make({
            kind: "synchronized" as const,
            ...(throughSequence === undefined ? {} : { throughSequence }),
          })
        : Stream.empty;
    const initialSnapshotItems = (loaded: {
      readonly snapshot: OrchestrationV2ShellSnapshot;
      readonly resolvedRepositoryIdentityRoots: ReadonlyArray<string>;
    }) =>
      rpcInitialItems(
        shellStreamItemsFromInitialSnapshot({
          snapshot: loaded.snapshot,
          resolvedRepositoryIdentityRoots: loaded.resolvedRepositoryIdentityRoots,
        }),
      );
    const initialEnrichmentItems = (loaded: {
      readonly snapshot: OrchestrationV2ShellSnapshot;
      readonly resolvedRepositoryIdentityRoots: ReadonlyArray<string>;
    }) =>
      rpcInitialItems(
        shellStreamItemsFromResumeSnapshot({
          snapshot: loaded.snapshot,
          resolvedRepositoryIdentityRoots: loaded.resolvedRepositoryIdentityRoots,
        }),
      );
    const snapshotRequired = Stream.make({ kind: "snapshot-required" as const });
    const liveFrom = (
      afterSequence: number,
    ): Stream.Stream<
      OrchestrationV2ShellStreamItem,
      Stream.Error<ReturnType<typeof readLive>> | Effect.Error<ReturnType<typeof loadSnapshot>>,
      | Stream.Services<ReturnType<typeof readLive>>
      | Effect.Services<ReturnType<typeof loadSnapshot>>
    > =>
      readLive(afterSequence).pipe(
        Stream.catch((cause) => {
          const gap = catchUpGap(cause);
          if (gap === undefined) return Stream.fail(cause);
          return Stream.unwrap(
            Effect.logWarning("Replacing incomplete shell catch-up with a snapshot", {
              afterSequence,
              error: gap.message,
            }).pipe(
              Effect.andThen(
                input.httpSnapshotFallback === true
                  ? Effect.succeed(snapshotRequired)
                  : loadSnapshot().pipe(
                      Effect.map((loaded) =>
                        Stream.concat(initialSnapshotItems(loaded), snapshotTail(loaded)),
                      ),
                    ),
              ),
            ),
          );
        }),
      );
    const snapshotTail = (loaded: Effect.Success<ReturnType<typeof loadSnapshot>>) =>
      Stream.concat(completionMarker(), liveFrom(loaded.snapshot.snapshotSequence));
    // Drain initial frames before merging enrichment with live events so marked refreshes cannot precede the initial frame.
    const snapshotThenLive = Effect.fn("ws.orchestrationV2.shellSnapshotThenLive")(function* () {
      const loaded = yield* loadSnapshot();
      return composeShellStreamWithEnrichment({
        initial: initialSnapshotItems(loaded),
        tail: snapshotTail(loaded),
        enrichment: enrichmentRefreshes,
      });
    });
    const fromSnapshot =
      input.httpSnapshotFallback === true ? Effect.succeed(snapshotRequired) : snapshotThenLive();

    const stream = yield* Effect.gen(function* () {
      if (input.afterSequence === undefined) {
        return yield* snapshotThenLive();
      }

      const highWater = yield* applicationEvents.latestApplicationSequence;
      if (!(yield* canResumeShellFrom(applicationEvents, input.afterSequence, highWater))) {
        return yield* fromSnapshot;
      }

      subagentThreadIds = new Set(yield* threadManagement.listActiveSubagentThreadIds());

      const loaded = yield* loadProjectMetadataSnapshot(highWater);
      // Read before replying: the range is budgeted above, and a prune pass during the read
      // publishes its boundary first, so the recheck below catches deleted rows.
      const replayed = yield* applicationEvents
        .readApplicationEvents({
          afterSequence: input.afterSequence,
          throughSequence: highWater,
          // A row a newer build wrote (e.g. after a downgrade) must not fail
          // every shell resubscribe. The live tail below resumes from
          // highWater, so a dropped row never hides later events.
          skipUnknownEventTypes: true,
        })
        .pipe(
          Stream.filter(filterSubagentTranscript),
          Stream.runCollect,
          Effect.catchTags({
            PersistenceDecodeError: (cause) =>
              Effect.logWarning("Replacing unreadable shell replay with a snapshot", {
                afterSequence: input.afterSequence,
                throughSequence: highWater,
                error: cause.message,
              }).pipe(Effect.as(null)),
          }),
        );
      if (replayed === null) return yield* fromSnapshot;
      if (
        input.afterSequence < highWater &&
        input.afterSequence < (yield* applicationEvents.prunedThroughSequence)
      ) {
        return yield* fromSnapshot;
      }
      const replay = toShellStream(Stream.fromIterable(replayed));
      return composeShellStreamWithEnrichment({
        initial: initialEnrichmentItems({
          snapshot: loaded.snapshot,
          resolvedRepositoryIdentityRoots: resumeIdentityRoots({
            projects: loaded.snapshot.projects,
            resolvedRepositoryIdentityRoots: loaded.resolvedRepositoryIdentityRoots,
            knownProjectIdentities: input.knownProjectIdentities,
          }),
        }),
        // Only this path read the whole range unpruned, so only it may certify the high-water.
        tail: Stream.concat(
          Stream.concat(replay, completionMarker(highWater)),
          liveFrom(highWater),
        ),
        enrichment: enrichmentRefreshes,
      });
    }).pipe(
      Effect.mapError(
        (cause) =>
          new OrchestrationV2GetShellSnapshotError({
            message: "Failed to prepare the application shell stream",
            cause,
          }),
      ),
    );

    return dedupeShellEnrichment(stream).pipe(
      Stream.takeUntil((item) => item.kind === "snapshot-required"),
      Stream.mapError(
        (cause) =>
          new OrchestrationV2GetShellSnapshotError({
            message: "Failed while streaming the application shell",
            cause,
          }),
      ),
    );
  },
);

// Both subscriptions drain all pending snapshots per chunk. A full sliding buffer may
// have dropped history, so reacquire both before a fresh snapshot resets the delta base.
const configOverflow = "config-overflow" as const;
const checkConfigBacklog =
  (capacity: number) =>
  <A>(stream: Stream.Stream<A>) =>
    stream.pipe(
      Stream.mapArrayEffect((batch) =>
        batch.length >= capacity ? Effect.fail(configOverflow) : Effect.succeed(batch),
      ),
    );

type ReleaseState = Pick<ClientServerConfig, "buildInfo" | "drainState">;
const readReleaseState = (
  drain: DrainService.DrainService["Service"],
): Effect.Effect<ReleaseState> =>
  Effect.all({
    buildInfo: drain.buildInfo,
    drainState: drain.snapshot.pipe(Effect.orElseSucceed(() => undefined)),
  }).pipe(
    Effect.map(({ buildInfo, drainState }) => ({
      buildInfo,
      ...(drainState === undefined ? {} : { drainState }),
    })),
  );

export const layerWsRpc = (
  currentSession: LocalAuth.LocalAuthSession,
  settingsClient: ServerSettings.SettingsClient,
) =>
  ServerWsRpcGroup.toLayer(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const drain = Option.getOrUndefined(yield* Effect.serviceOption(DrainService.DrainService));
      const releaseState =
        drain === undefined ? Effect.succeed<ReleaseState>({}) : readReleaseState(drain);
      const threadManagement = yield* ThreadManagementService.ThreadManagementService;
      const intakeContext = yield* Effect.context<
        | ThreadManagementService.ThreadManagementService
        | ThreadLaunchService.ThreadLaunchService
        | FileSystem.FileSystem
        | ServerConfig.ServerConfig
        | ServerSettings.ServerSettingsService
        | DocumentText.DocumentText
      >();
      const applicationEvents = yield* OrchestrationEventStore.OrchestrationEventStore;
      const projectStore = yield* ProjectStore.ProjectStoreV2;
      const projectService = yield* ProjectService.ProjectService;
      const managedFolders = yield* ManagedProjectFolders.ManagedProjectFolders;
      const eventLoopMonitor = yield* EventLoopMonitor.EventLoopMonitor;
      const threadSearch = yield* ThreadSearch.ThreadSearch;
      const threadLaunch = yield* ThreadLaunchService.ThreadLaunchService;
      const commandOutputHub = yield* CommandOutputHub.CommandOutputHub;
      const subagentActivityHub = Option.getOrUndefined(
        yield* Effect.serviceOption(SubagentActivityHub.SubagentActivityHub),
      );
      const projectionStore = Option.getOrUndefined(
        yield* Effect.serviceOption(ProjectionStore.ProjectionStoreV2),
      );
      const claudeVilleBridge = Option.getOrUndefined(
        yield* Effect.serviceOption(ClaudeVilleBridge.ClaudeVilleBridge),
      );
      const themeSync = Option.getOrUndefined(
        yield* Effect.serviceOption(ThemeSyncService.ThemeSyncService),
      );
      const dashboardUsage = Option.getOrUndefined(
        yield* Effect.serviceOption(DashboardUsageCache.DashboardUsageCache),
      );
      const cockpitUiCommandHub = Option.getOrUndefined(
        yield* Effect.serviceOption(CockpitUiCommandHub.CockpitUiCommandHub),
      );
      const backgroundPolicy = yield* BackgroundPolicy.BackgroundPolicy;
      const threadViewers = yield* ThreadViewers.ThreadViewers;
      const secretRequests = yield* SecretRequests.SecretRequests;
      const pullRequests = yield* PullRequestService.PullRequestService;
      const pullRequestSync = yield* PullRequestSyncReactor.PullRequestSyncReactor;
      const resolvePullRequestSyncKey = (reference: PullRequestRef) =>
        reference.host !== undefined && reference.repository.includes("/")
          ? Effect.succeed(pullRequestSyncKey(reference))
          : projectService.getShell(reference.projectId).pipe(
              Effect.map((project) =>
                pullRequestSyncKey(reference, Option.getOrUndefined(project)?.repositoryIdentity),
              ),
              Effect.orElseSucceed(() => null),
            );
      const worktreeSetupTracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
      const projectCloneTracker = yield* ProjectCloneTracker.ProjectCloneTracker;
      const projectEnrichment = yield* ProjectEnrichmentService.ProjectEnrichmentService;
      const repositoryIdentityResolver = Option.getOrUndefined(
        yield* Effect.serviceOption(RepositoryIdentityResolver.RepositoryIdentityResolver),
      );
      const sourceControlRepositories = Option.getOrUndefined(
        yield* Effect.serviceOption(SourceControlRepositoryService.SourceControlRepositoryService),
      );
      const nativeChildWork = yield* NativeChildWorkQuery.NativeChildWorkQuery;
      const externalLauncher = yield* ExternalLauncher.ExternalLauncher;
      const git = yield* GitVcsDriver.GitVcsDriver;
      const vcsStatusBroadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
      const providerInstances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
      const providerInstanceMutator = Option.getOrUndefined(
        yield* Effect.serviceOption(
          ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutator,
        ),
      );
      const providerAuth = Option.getOrUndefined(
        yield* Effect.serviceOption(ProviderAuthService.ProviderAuthService),
      );
      const currentSessionId = currentSession.sessionId;
      const config = yield* ServerConfig.ServerConfig;
      const voice = yield* VoiceSessionService.VoiceSessionService;
      const serverSettings = yield* ServerSettings.ServerSettingsService;
      const startup = yield* ServerRuntimeStartup.ServerRuntimeStartup;
      const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
      const serverEnvironment = yield* ServerEnvironment.ServerEnvironment;
      const serverAuth = yield* LocalAuth.LocalAuth;
      const withPullRequestViewer = pullRequests.withRoutingCredential;

      // Unreadable settings cannot prove which instance owns a dashboard reading.
      const withDashboardUsage = (
        providers: ReadonlyArray<ServerProvider>,
        snapshot: DashboardUsageCache.DashboardUsageSnapshot,
      ) =>
        serverSettings.getSettings.pipe(
          Effect.map((settings) =>
            DashboardUsageCache.withDashboardReadings(
              providers,
              snapshot,
              settings.providerInstances,
            ),
          ),
          Effect.orElseSucceed(() => providers),
        );

      const loadServerConfig = Effect.fn("ws.loadServerConfig")(function* (options: {
        readonly usageLimitsCommand: boolean;
        readonly workspaceSnapshotsOnDemand: boolean;
        readonly deferNetworkDiscovery: boolean;
        readonly catalogsPerCwd?: ReadonlySet<string>;
        readonly catalogDigests?: boolean;
        readonly dashboardUsage?: DashboardUsageCache.DashboardUsageSnapshot;
      }) {
        const registryProviders = yield* providerRegistry.getProviders;
        const currentProviders =
          dashboardUsage === undefined
            ? registryProviders
            : yield* withDashboardUsage(
                registryProviders,
                options.dashboardUsage ?? (yield* dashboardUsage.read),
              );
        const commandProviders = options.usageLimitsCommand
          ? withConfigUsageCommands(currentProviders)
          : currentProviders;
        const providers = options.workspaceSnapshotsOnDemand
          ? withoutWorkspaceSnapshots(
              commandProviders,
              options.catalogsPerCwd,
              options.catalogDigests,
            )
          : commandProviders;
        const settings = ServerSettings.redactServerSettingsForClient(
          yield* serverSettings.getSettings,
          settingsClient,
        );
        const environment = yield* serverEnvironment.getDescriptor;
        const auth = yield* serverAuth.getDescriptor();
        const scratchWorkspaceRoot = yield* managedFolders.scratchRoot;
        const lastEventLoopStall = yield* eventLoopMonitor.latestNoticeableStall;
        const discovery = yield* resolveOpenDiscoveryForConfig({
          editors: externalLauncher.resolveAvailableEditors(),
          fileManagerRevealKind: externalLauncher.resolveFileManagerRevealKind(),
        });

        return {
          ...(yield* releaseState),
          ...(themeSync === undefined ? {} : { theme: yield* themeSync.snapshot }),
          environment,
          auth,
          cwd: config.cwd,
          hostname: yield* HostProcess.Hostname,
          settingsPath: config.settingsPath,
          providers,
          ...discovery,
          observability: {
            logsDirectoryPath: config.logsDir,
            localTracingEnabled: true,
            ...(config.otlpTracesUrl !== undefined
              ? {
                  otlpTracesUrl: config.otlpTracesUrl,
                  otlpTracesSource: config.otlpTracesSource,
                  otlpTracesVariable: config.otlpTracesVariable,
                }
              : {}),
            otlpTracesEnabled: config.otlpTracesUrl !== undefined,
            ...(config.otlpMetricsUrl !== undefined
              ? {
                  otlpMetricsUrl: config.otlpMetricsUrl,
                  otlpMetricsSource: config.otlpMetricsSource,
                  otlpMetricsVariable: config.otlpMetricsVariable,
                }
              : {}),
            otlpMetricsEnabled: config.otlpMetricsUrl !== undefined,
            ...(config.otlpLogsUrl !== undefined
              ? {
                  otlpLogsUrl: config.otlpLogsUrl,
                  otlpLogsSource: config.otlpLogsSource,
                  otlpLogsVariable: config.otlpLogsVariable,
                }
              : {}),
            otlpLogsEnabled: config.otlpLogsUrl !== undefined,
          },
          settings,
          ...Option.match(scratchWorkspaceRoot, {
            onNone: () => ({}),
            onSome: (root) => ({ scratchWorkspaceRoot: root }),
          }),
          newProjectsRoot: managedFolders.namedProjectsRoot,
          ...(lastEventLoopStall === undefined ? {} : { lastEventLoopStall }),
          serverTime: DateTime.formatIso(yield* DateTime.now),
        };
      });

      const mutateProject = Effect.fn("ws.projects.mutate")(function* (mutation: ProjectMutation) {
        return yield* mutateProjectWithClone(projectService, projectCloneTracker, mutation);
      });

      const refreshGitStatus = (cwd: string) =>
        vcsStatusBroadcaster
          .refreshStatus(cwd)
          .pipe(Effect.ignoreCause({ log: true }), Effect.forkDetach, Effect.asVoid);

      const providerAuthUnavailable = (
        instanceId: Parameters<
          ProviderAuthService.ProviderAuthService["Service"]["logout"]
        >[0]["instanceId"],
        operation: string,
      ) =>
        new ProviderSetupError({
          instanceId,
          operation,
          detail: "Provider authentication service is not available on this server.",
        });

      const localOwner =
        currentSession.subject === "local-owner" || currentSession.subject === "local-browser";
      const ownerConnection = localOwner ? Symbol() : undefined;
      const presenceConnection = ownerConnection ?? Symbol();

      // Workstation integrations act on this machine, so only a local owner session may call them.
      const ownerOnly = <A, E, R>(use: (connection: symbol) => Effect.Effect<A, E, R>) =>
        ownerConnection === undefined
          ? Effect.fail(
              new EnvironmentAuthorizationError({
                message: "A local owner session is required for this workstation integration.",
                requiredScope: AuthOrchestrationOperateScope,
              }),
            )
          : use(ownerConnection);

      const ownerDrain = (
        use: (
          service: DrainService.DrainService["Service"],
        ) => Effect.Effect<import("@hobotnica/contracts").ServerDrainState, ServerDrainError>,
      ) =>
        localOwner && drain !== undefined
          ? use(drain)
          : Effect.fail(
              new ServerDrainError({
                message: "A local owner session is required for fleet drain.",
              }),
            );

      return ServerWsRpcGroup.of({
        [WS_METHODS.voiceGetStatus]: () => ownerOnly(() => voice.getStatus),
        [WS_METHODS.voiceCaptureSession]: (input) =>
          Stream.unwrap(
            ownerOnly((connection) => Effect.succeed(voice.captureSession(connection, input))),
          ),
        [WS_METHODS.voiceStopCapture]: (input) =>
          ownerOnly((connection) => voice.stopCapture(connection, input.captureId)),
        [WS_METHODS.voiceCancelCapture]: (input) =>
          ownerOnly((connection) => voice.cancelCapture(connection, input.captureId)),
        [WS_METHODS.voiceSkipCleanup]: (input) =>
          ownerOnly((connection) => voice.skipCleanup(connection, input.captureId)),
        [WS_METHODS.voiceTestEndpoint]: (input) => ownerOnly(() => voice.testEndpoint(input)),
        [WS_METHODS.systemRequestDrainAndRestart]: (input) =>
          ownerDrain((service) => service.request(input)),
        [WS_METHODS.systemCancelDrain]: () => ownerDrain((service) => service.cancel),
        [ORCHESTRATION_V2_WS_METHODS.getQuotaSwitchOffer]: ({ threadId }) =>
          ownerOnly(() =>
            threadManagement.getQuotaSwitchOffer(threadId).pipe(
              Effect.mapError(
                () =>
                  new OrchestrationV2GetThreadProjectionError({
                    threadId,
                    message: "Could not load quota switch options.",
                  }),
              ),
            ),
          ),
        [ORCHESTRATION_V2_WS_METHODS.switchQuotaAndContinue]: (input) =>
          ownerOnly(() =>
            startup.enqueueCommand(threadManagement.switchQuotaAndContinue(input)).pipe(
              Effect.mapError(
                () =>
                  new OrchestrationV2DispatchCommandError({
                    commandId: input.commandId,
                    commandType: "thread.quota.switch",
                    message: "Could not switch providers and continue.",
                  }),
              ),
            ),
          ),
        [ORCHESTRATION_V2_WS_METHODS.getQuotaPools]: () =>
          ownerOnly(() =>
            getQuotaPoolAggregates(
              providerRegistry.getProviders,
              serverEnvironment.getEnvironmentId,
            ),
          ),
        [ORCHESTRATION_V2_WS_METHODS.dispatchCommand]: (command) =>
          Effect.annotateCurrentSpan({
            "orchestration_v2.command_id": command.commandId,
            "orchestration_v2.command_type": command.type,
            "orchestration_v2.thread_id":
              command.type === "thread.fork" ? command.targetThreadId : command.threadId,
            ...(command.type === "thread.fork"
              ? { "orchestration_v2.source_thread_id": command.sourceThreadId }
              : {}),
          }).pipe(
            Effect.andThen(
              startup
                .enqueueCommand(
                  (command.type === "prepared-run.retry"
                    ? threadLaunch.retryPreparation(command)
                    : ThreadMessageIntake.dispatchCommand(
                        ThreadManagementService.withCreationProvenance(command, {
                          createdBy: "user",
                          creationSource:
                            "creationSource" in command ? command.creationSource : "web",
                        }),
                        {
                          managesProviders:
                            currentSession.scopes.includes(AuthProvidersManageScope),
                          publicOnly: true,
                        },
                      )
                  ).pipe(Effect.provide(intakeContext)),
                )
                .pipe(
                  Effect.map((result) => ({ sequence: result.sequence })),
                  Effect.mapError((cause) => {
                    if (cause._tag === "EnvironmentAuthorizationError") return cause;
                    const detail = userFacingDispatchErrorMessage(cause);
                    return new OrchestrationV2DispatchCommandError({
                      commandId: command.commandId,
                      commandType: command.type,
                      message: detail ?? "Failed to dispatch orchestration V2 command",
                      ...(detail === undefined ? {} : { detail }),
                      cause,
                    });
                  }),
                ),
            ),
          ),
        [ORCHESTRATION_V2_WS_METHODS.forceStopThread]: (input) =>
          threadManagement.forceStopThread(input),
        [ORCHESTRATION_V2_WS_METHODS.getNativeChildWork]: (input) =>
          nativeChildWork.getNativeChildWork(input),
        [ORCHESTRATION_V2_WS_METHODS.getTurnItem]: (input) =>
          threadManagement.getTurnItem(input).pipe(
            Effect.mapError(
              (cause) =>
                new OrchestrationV2GetThreadProjectionError({
                  threadId: input.threadId,
                  message: "Failed to load turn item",
                  cause,
                }),
            ),
          ),
        [ORCHESTRATION_V2_WS_METHODS.getThreadSubagents]: Effect.fn("Ws.getThreadSubagents")(
          function* (input) {
            if (projectionStore === undefined) {
              return { entries: [], nextCursor: null };
            }
            const page = yield* projectionStore.listThreadSubagentsPage(input).pipe(
              Effect.mapError(
                (cause) =>
                  new OrchestrationV2GetThreadProjectionError({
                    threadId: input.threadId,
                    message: "Failed to load thread subagents",
                    cause,
                  }),
              ),
            );
            const overlays =
              subagentActivityHub === undefined
                ? new Map<string, SubagentTelemetryEntry>()
                : yield* subagentActivityHub.getOverlayForThread(input.threadId);
            const entries = page.subagents.map((subagent) => {
              const overlay =
                overlays.get(
                  SubagentActivityHub.nativeSubagentEntryKey(subagent.threadId, subagent.id),
                ) ??
                overlays.get(subagent.id) ??
                (subagent.childThreadId === null
                  ? undefined
                  : overlays.get(subagent.childThreadId));
              return summarizeSubagentWithOverlay(
                subagent,
                overlay?.subagentId === subagent.id ||
                  overlay?.subagentId === subagent.childThreadId
                  ? overlay
                  : undefined,
              );
            });
            return { entries, nextCursor: page.nextCursor };
          },
        ),
        [ORCHESTRATION_V2_WS_METHODS.searchThreads]: (input) =>
          ThreadSearch.searchThreadsWithOlderSettledRows({
            request: input,
            search: threadSearch.search,
            searchOlderSettled: threadSearch.searchOlderSettled,
            sql,
            readThreads: (threadIds) =>
              threadManagement.readShellSnapshot({
                ...displayShellOptions,
                location: "active",
                threadIds,
              }),
            latestSequence: applicationEvents.latestApplicationSequence,
          }).pipe(
            Effect.mapError(
              (cause) =>
                new OrchestrationSearchThreadsError({
                  message: "Failed to search threads",
                  cause,
                }),
            ),
          ),
        [ORCHESTRATION_V2_WS_METHODS.getOlderSettledThreads]: (input) =>
          loadOlderSettledThreadsPage({
            sql,
            listThreads: threadManagement.listOlderSettledThreads(input),
            readThreads: (threadIds) =>
              threadManagement.readShellSnapshot({
                ...displayShellOptions,
                location: "active",
                threadIds,
              }),
            latestSequence: applicationEvents.latestApplicationSequence,
          }).pipe(
            Effect.mapError(
              (cause) =>
                new OrchestrationV2GetShellSnapshotError({
                  message: "Failed to load older settled threads",
                  cause,
                }),
            ),
          ),
        [ORCHESTRATION_V2_WS_METHODS.launchThread]: ({ compactReceipt, ...input }) =>
          Effect.annotateCurrentSpan({
            "orchestration_v2.command_id": input.commandId,
            "orchestration_v2.project_id": input.projectId,
          }).pipe(
            Effect.andThen(
              startup
                .enqueueCommand(
                  threadLaunch
                    .checkWorktreeBase({
                      commandId: input.commandId,
                      projectId: input.projectId,
                      workspaceStrategy: input.workspaceStrategy,
                    })
                    .pipe(
                      Effect.andThen(
                        ThreadMessageIntake.launchThread({
                          ...definedFields({ ...input, initialMessage: undefined }),
                          ...(input.initialMessage === undefined
                            ? {}
                            : { initialMessage: definedFields(input.initialMessage) }),
                          createdBy: "user",
                          creationSource: input.creationSource ?? "web",
                        }),
                      ),
                      Effect.provide(intakeContext),
                    ),
                )
                .pipe(
                  Effect.map(({ projection, ...receipt }) =>
                    compactReceipt
                      ? {
                          ...receipt,
                          preparing: projection.runs.some((run) => run.status === "preparing"),
                        }
                      : { ...receipt, projection: projectThreadProjectionForWire(projection) },
                  ),
                  Effect.mapError((cause) => {
                    const operation =
                      cause._tag === "ThreadLaunchError"
                        ? cause.operation
                        : THREAD_LAUNCH_FAILURE_OPERATIONS[cause._tag];
                    return new OrchestrationV2ThreadLaunchError({
                      commandId: input.commandId,
                      projectId: input.projectId,
                      message:
                        cause._tag === "ThreadLaunchError" ||
                        cause._tag === "ServerRuntimeStartupError"
                          ? "Failed to launch thread"
                          : cause.message,
                      ...(operation === undefined ? {} : { operation }),
                      cause,
                    });
                  }),
                ),
            ),
          ),
        [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: (input) =>
          Stream.unwrap(subscribeOrchestrationV2Shell(input)),
        [ORCHESTRATION_V2_WS_METHODS.subscribeThread]: (input) =>
          Stream.unwrap(
            Effect.annotateCurrentSpan({ "orchestration_v2.thread_id": input.threadId }).pipe(
              Effect.andThen(threadViewers.view(input.threadId)),
              Effect.andThen(subscribeOrchestrationV2Thread(input)),
            ),
          ),
        [ORCHESTRATION_V2_WS_METHODS.subscribeCommandOutput]: (input) =>
          Stream.unwrap(
            Effect.annotateCurrentSpan({ "orchestration_v2.thread_id": input.threadId }).pipe(
              Effect.as(commandOutputHub.subscribe(input)),
            ),
          ),
        [ORCHESTRATION_V2_WS_METHODS.subscribeSubagentTelemetry]: (input) =>
          subagentActivityHub === undefined
            ? Stream.unwrap(
                Effect.logError(
                  "orchestration.subscribeSubagentTelemetry invoked without SubagentActivityHub",
                ).pipe(
                  Effect.as(
                    Stream.fail(
                      new OrchestrationV2SubagentTelemetryError({
                        message: "Subagent telemetry hub is not available on this server.",
                      }),
                    ),
                  ),
                ),
              )
            : subagentActivityHub.subscribe(input),
        [WS_METHODS.claudevilleFocus]: (input) =>
          claudeVilleBridge === undefined
            ? Effect.succeed({
                ok: false,
                status: "unreachable" as const,
                detail: "ClaudeVille bridge is not configured.",
              })
            : claudeVilleBridge.focus(input),
        // A Cockpit window's UI command stream doubles as its background presence. Only the
        // local owner can mark a window visible later, so no other subject claims visibility.
        [WS_METHODS.cockpitSubscribeUiCommands]: (input) =>
          Stream.unwrap(
            backgroundPolicy
              .retainWindow(
                { connection: presenceConnection, windowId: input.windowId },
                ownerConnection !== undefined && (input.visible ?? true),
              )
              .pipe(
                Effect.as(
                  cockpitUiCommandHub?.subscribe({
                    windowId: input.windowId,
                    visible: input.visible,
                    focused: ownerConnection !== undefined && input.focused === true,
                    ownerConnection,
                  }) ?? Stream.never,
                ),
              ),
          ),
        [WS_METHODS.cockpitMarkWindowPresence]: (input) =>
          ownerOnly((connection) =>
            backgroundPolicy
              .markWindowVisibility({ connection, windowId: input.windowId }, input.visible)
              .pipe(
                Effect.andThen(
                  cockpitUiCommandHub?.markWindowPresence(connection, input) ??
                    Effect.succeed(false),
                ),
              ),
          ),
        [WS_METHODS.secretsAnswerRequest]: (input) =>
          Effect.annotateCurrentSpan({ "orchestration_v2.thread_id": input.threadId }).pipe(
            Effect.andThen(secretRequests.answer(input)),
          ),
        [WS_METHODS.serverRefreshProviders]:
          /* Request instrumentation already owns the span; keep this helper in that context. */
          Effect.fnUntraced(function* (input) {
            if (input.limitsOnly === true) {
              yield* ProviderRegistry.refreshUsageLimits(
                yield* providerInstances.listInstances,
                input.instanceId,
              );
              return { providers: [] };
            }
            if (input.fresh === true && input.instanceId === undefined) {
              const seeded = yield* seedLocalGlmInstance().pipe(
                Effect.catchCause((cause) =>
                  Cause.hasInterruptsOnly(cause)
                    ? Effect.interrupt
                    : Effect.logWarning(
                        "Local GLM ACP discovery failed during refresh",
                        cause,
                      ).pipe(Effect.as({ updated: false, commandPath: null })),
                ),
              );
              if (seeded.updated && providerInstanceMutator !== undefined) {
                yield* serverSettings.getSettings.pipe(
                  Effect.flatMap((current) =>
                    providerInstanceMutator.reconcile(deriveProviderInstanceConfigMap(current)),
                  ),
                  Effect.catchCause((cause) =>
                    Cause.hasInterruptsOnly(cause)
                      ? Effect.interrupt
                      : Effect.logWarning(
                          "ProviderInstanceRegistry reconcile failed after local GLM discovery",
                          cause,
                        ),
                  ),
                );
              }
            }
            if (input.refreshModels) {
              yield* providerRegistry.invalidateModelCaches({
                instanceId: input.instanceId,
                cwd: input.cwd,
                fresh: input.fresh,
              });
            }
            let providers = yield* input.cwd !== undefined && input.instanceId !== undefined
              ? providerRegistry.refreshWorkspaceSnapshot({
                  instanceId: input.instanceId,
                  cwd: input.cwd,
                  scanCwd: yield* projectService.workspaceScanDirectory(input.cwd),
                  fresh: input.fresh === true,
                })
              : input.instanceId !== undefined
                ? providerRegistry.refreshInstance(input.instanceId)
                : providerRegistry.refresh();
            const refreshErrors = new Map<ServerProvider["instanceId"], string>();
            if (input.refreshModels) {
              const instances = yield* providerInstances.listInstances;
              for (const instance of instances) {
                if (
                  !instance.refreshModels ||
                  (input.instanceId !== undefined && input.instanceId !== instance.instanceId) ||
                  !providers.some(
                    (provider) =>
                      provider.instanceId === instance.instanceId &&
                      provider.enabled &&
                      provider.installed,
                  )
                )
                  continue;
                const refreshed = yield* Effect.exit(instance.refreshModels());
                if (Exit.isSuccess(refreshed)) {
                  providers = yield* providerRegistry.refreshInstance(instance.instanceId);
                } else {
                  if (Cause.hasInterruptsOnly(refreshed.cause)) return yield* Effect.interrupt;
                  const error = Cause.findError(refreshed.cause);
                  refreshErrors.set(
                    instance.instanceId,
                    Result.isSuccess(error)
                      ? error.success.detail
                      : "Provider model refresh failed.",
                  );
                }
              }
            }
            for (const provider of providers) {
              if (
                provider.modelRefreshError !== undefined &&
                (input.instanceId === undefined || input.instanceId === provider.instanceId) &&
                !refreshErrors.has(provider.instanceId)
              ) {
                refreshErrors.set(provider.instanceId, provider.modelRefreshError);
              }
            }
            const diagnostics =
              refreshErrors.size === 0
                ? {}
                : { modelRefreshErrors: Object.fromEntries(refreshErrors) };
            if (refreshErrors.size > 0) {
              providers = providers.map((provider) => {
                const modelRefreshError = refreshErrors.get(provider.instanceId);
                return modelRefreshError === undefined
                  ? provider
                  : { ...provider, modelRefreshError };
              });
            }
            if (dashboardUsage !== undefined) {
              // A refresh also rereads the dashboard cache, which tells live config streams.
              providers = yield* withDashboardUsage(providers, yield* dashboardUsage.read);
            }
            const { instanceId, cwd } = input;
            if (input.omitProviders === true && (instanceId === undefined || cwd === undefined)) {
              return { providers: [], ...diagnostics };
            }
            if (input.workspaceSnapshotsOnDemand !== true) return { providers, ...diagnostics };
            const commandProviders =
              input.usageLimitsCommand === true ? withConfigUsageCommands(providers) : providers;
            if (instanceId === undefined || cwd === undefined) {
              return { providers: withoutWorkspaceSnapshots(commandProviders), ...diagnostics };
            }
            const catalogOnDemand =
              input.providerCatalogsOnDemand === true &&
              (yield* providerInstances.getInstance(instanceId))?.snapshotForCwd !== undefined;
            return {
              ...diagnostics,
              providers: commandProviders
                .filter((provider) => provider.instanceId === instanceId)
                .map((provider) => {
                  const catalog =
                    catalogOnDemand && input.machineCatalog === true
                      ? machineCatalogNames(provider)
                      : undefined;
                  return {
                    ...provider,
                    // Callers read only the cwd snapshot; the config stream carries the rest.
                    models: [],
                    slashCommands: catalog?.slashCommands ?? [],
                    skills: catalog?.skills ?? [],
                    ...(catalog === undefined
                      ? {}
                      : { catalogDigest: machineCatalogDigest(provider) }),
                    workspaceSnapshots: workspaceSnapshotOrCatalog(provider, cwd, catalogOnDemand),
                  };
                }),
            };
          }),
        [WS_METHODS.serverUpdateSettings]:
          /* Request instrumentation already owns the span; keep this helper in that context. */
          Effect.fnUntraced(function* ({ patch, providerInstanceMutation }) {
            const settings = yield* providerInstanceMutation === undefined
              ? serverSettings.updateSettings(patch)
              : serverSettings.updateProviderInstance(providerInstanceMutation, patch);
            if (
              providerInstanceMutator !== undefined &&
              (providerInstanceMutation !== undefined ||
                patch.providerInstances !== undefined ||
                patch.projectSettingsOverrides !== undefined)
            ) {
              yield* serverSettings.getSettings.pipe(
                Effect.orElseSucceed(() => settings),
                Effect.flatMap((current) =>
                  providerInstanceMutator.reconcile(deriveProviderInstanceConfigMap(current)),
                ),
                Effect.catchCause((cause) =>
                  Cause.hasInterruptsOnly(cause)
                    ? Effect.interrupt
                    : Effect.logWarning(
                        "ProviderInstanceRegistry reconcile failed after settings update",
                        cause,
                      ),
                ),
              );
            }
            return ServerSettings.redactServerSettingsForClient(settings, settingsClient);
          }),
        [WS_METHODS.providerAuthStart]: (input) =>
          providerAuth === undefined
            ? Effect.fail(providerAuthUnavailable(input.instanceId, "start"))
            : providerAuth.start(input, currentSessionId),
        [WS_METHODS.providerAuthRespond]: (input) =>
          Effect.annotateCurrentSpan({ instanceId: input.instanceId }).pipe(
            Effect.andThen(
              providerAuth === undefined
                ? Effect.fail(providerAuthUnavailable(input.instanceId, "respond"))
                : providerAuth.respond(input, currentSessionId),
            ),
          ),
        [WS_METHODS.providerAuthCancel]: (input) =>
          providerAuth === undefined
            ? Effect.fail(providerAuthUnavailable(input.instanceId, "cancel"))
            : providerAuth.cancel(input, currentSessionId),
        [WS_METHODS.providerAuthLogout]: (input) =>
          providerAuth === undefined
            ? Effect.fail(providerAuthUnavailable(input.instanceId, "logout"))
            : providerAuth.logout(input),
        [WS_METHODS.providerAuthSubscribe]: (input) =>
          providerAuth === undefined
            ? Stream.fail(providerAuthUnavailable(input.instanceId, "subscribe"))
            : providerAuth.subscribe(input, currentSessionId),
        [WS_METHODS.pullRequestsSummary]: (input) =>
          withPullRequestViewer(input, pullRequests.summary(input)),
        [WS_METHODS.pullRequestsChecks]: (input) =>
          withPullRequestViewer(input, pullRequests.checks(input)),
        [WS_METHODS.pullRequestsRunAction]: (input) =>
          withPullRequestViewer(input, pullRequests.runAction(input)).pipe(
            Effect.tap(() =>
              resolvePullRequestSyncKey(input).pipe(
                Effect.flatMap((key) =>
                  key === null ? Effect.void : pullRequestSync.requestSync(key),
                ),
              ),
            ),
          ),
        [WS_METHODS.pullRequestsSubscribeLinkedThreadRefreshes]: () =>
          pullRequests.subscribeLinkedThreadRefreshes,
        [WS_METHODS.sourceControlLookupRepository]: (input) =>
          sourceControlRepositories === undefined
            ? Effect.fail(
                new SourceControlRepositoryError({
                  provider: input.provider,
                  operation: "lookupRepository",
                  detail: "Source control repository service is not available on this server.",
                }),
              )
            : sourceControlRepositories.lookupRepository(input),
        [WS_METHODS.projectCloneStart]: (input) =>
          projectCloneTracker.start(input, {
            createProject: (project) =>
              projectService
                .create({
                  commandId: CommandId.make(`project-clone-create:${project.projectId}`),
                  projectId: project.projectId,
                  title: project.title,
                  workspaceRoot: project.workspaceRoot,
                  createWorkspaceRootIfMissing: true,
                })
                .pipe(
                  Effect.asVoid,
                  Effect.mapError((cause) =>
                    cause._tag === "ProjectConflictError"
                      ? cause
                      : new OrchestrationDispatchCommandError({
                          message: "Failed to create clone project.",
                          cause,
                        }),
                  ),
                ),
            onCloned: (project) =>
              (repositoryIdentityResolver === undefined
                ? Effect.void
                : repositoryIdentityResolver.resolve(project.workspaceRoot, { refresh: true })
              ).pipe(
                Effect.andThen(
                  projectService.update({
                    commandId: CommandId.make(`project-clone-done:${project.projectId}`),
                    projectId: project.projectId,
                  }),
                ),
                Effect.andThen(refreshGitStatus(project.workspaceRoot)),
                // The folder was empty when the project was created, so the cached
                // enrichment says "no repository" and clients cannot group it yet.
                Effect.andThen(projectEnrichment.invalidate([project.workspaceRoot])),
                Effect.andThen(projectEnrichment.request(project.workspaceRoot)),
                Effect.ignoreCause({ log: true }),
              ),
          }),
        [WS_METHODS.projectCloneCancel]: (input) =>
          projectCloneTracker.cancel(input.projectId).pipe(Effect.map((applied) => ({ applied }))),
        [WS_METHODS.subscribeProjectClones]: () => projectCloneTracker.stream,
        [WS_METHODS.projectsEnsureScratch]: () =>
          managedFolders.ensureScratchProject.pipe(
            Effect.mapError(
              (cause) => new OrchestrationDispatchCommandError({ message: cause.message, cause }),
            ),
          ),
        [WS_METHODS.projectsCreateNew]: (input) =>
          managedFolders
            .createNamedProject(input)
            .pipe(
              Effect.mapError(
                (cause) => new OrchestrationDispatchCommandError({ message: cause.message, cause }),
              ),
            ),
        [WS_METHODS.projectsMutate]: (mutation) =>
          startup.enqueueCommand(mutateProject(mutation)).pipe(
            Effect.mapError(
              (cause) =>
                new ProjectMutationError({
                  commandId: mutation.commandId,
                  message:
                    cause._tag === "ProjectNotEmptyError" || cause._tag === "ProjectInvalidError"
                      ? cause.message
                      : "Failed to mutate project.",
                  cause,
                }),
            ),
          ),
        [WS_METHODS.shellOpenInEditor]: (input) => {
          const launch = () => externalLauncher.launchEditor(input);
          return input.editor === "githobotnica" ? ownerOnly(launch) : launch();
        },
        [WS_METHODS.shellOpenExternal]: (input) => externalLauncher.openExternal(input.url),
        [WS_METHODS.filesystemBrowse]: (input) =>
          workspaceEntries.browse(input).pipe(
            Effect.mapError(
              (cause) =>
                new FilesystemBrowseError({
                  ...input,
                  ...filesystemBrowseFailureContext(cause),
                  cause,
                }),
            ),
          ),
        [WS_METHODS.attachmentsCreateUploadUrl]: (input) => issueAttachmentUploadUrl(input),
        [WS_METHODS.attachmentsDelete]: (input) => deletePendingAttachment(input.attachmentId),
        [WS_METHODS.assetsCreateMarkdownMediaUrls]: issueMarkdownMediaUrls,
        [WS_METHODS.assetsCreateUrl]:
          /* Request instrumentation already owns the span; keep this helper in that context. */
          Effect.fnUntraced(function* (input) {
            const path = yield* Path.Path;
            if (
              input.resource._tag === "markdown-media" ||
              input.resource._tag === "attachment" ||
              input.resource._tag === "native-app-icon" ||
              input.resource._tag === "tool-output-image" ||
              input.resource._tag === SOURCE_CONTROL_MEDIA_ASSET ||
              // A network path is served only from the thread's project, looked up below.
              (input.resource._tag === "media-file" &&
                path.isAbsolute(input.resource.path) &&
                !isNetworkPath(input.resource.path))
            ) {
              return yield* issueAssetUrl({ resource: input.resource });
            }
            if (input.resource._tag === "draft-workspace-file") {
              return yield* issueAssetUrl({
                resource: input.resource,
                workspaceRoot: input.resource.cwd,
              });
            }
            if (input.resource._tag === "project-favicon") {
              const project = yield* projectStore
                .findActiveByWorkspaceRoot(input.resource.cwd)
                .pipe(
                  Effect.mapError(
                    (cause) =>
                      new AssetWorkspaceContextResolutionError({
                        resource: input.resource,
                        cause,
                      }),
                  ),
                );
              if (Option.isNone(project)) {
                return yield* new AssetWorkspaceContextNotFoundError({
                  resource: input.resource,
                });
              }
              // Clone projects precede their files; clients retry asset URLs after clone completion.
              const clone = yield* projectCloneTracker.get(project.value.projectId);
              return yield* issueAssetUrl({
                resource: input.resource,
                ...(project.value.faviconPath
                  ? { projectFaviconPath: project.value.faviconPath }
                  : {}),
                ...(clone !== null && clone.destinationPath === project.value.workspaceRoot
                  ? { projectCheckout: clone.phase === "done" ? "cloned" : "pending" }
                  : {}),
              });
            }
            const thread = yield* threadManagement
              .getThreadRecords(input.resource.threadId, [])
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new AssetWorkspaceContextResolutionError({
                      resource: input.resource,
                      cause,
                    }),
                ),
              );
            const project = yield* projectService.getById(thread.thread.projectId).pipe(
              Effect.mapError(
                (cause) =>
                  new AssetWorkspaceContextResolutionError({
                    resource: input.resource,
                    cause,
                  }),
              ),
            );
            if (Option.isNone(project)) {
              return yield* new AssetWorkspaceContextNotFoundError({
                resource: input.resource,
              });
            }
            return yield* issueAssetUrl({
              resource: input.resource,
              workspaceRoot: thread.thread.worktreePath ?? project.value.workspaceRoot,
            });
          }),
        [WS_METHODS.subscribeWorktreeSetup]: (input) => worktreeSetupTracker.stream(input.threadId),
        [WS_METHODS.worktreeSetupCancel]: (input) =>
          worktreeSetupTracker
            .cancel(input.threadId)
            .pipe(Effect.map((cancelled) => ({ cancelled }))),
        [WS_METHODS.vcsListRefs]: (input) => git.listRefs(input),
        [WS_METHODS.subscribeServerConfig]: (input) =>
          Stream.unwrap(
            Effect.gen(function* () {
              const usageLimitsCommand = input.usageLimitsCommand === true;
              const workspaceSnapshotsOnDemand = input.workspaceSnapshotsOnDemand === true;
              // Only providers that can scan a cwd answer the client's on-demand catalog fetch.
              // Read per update, since a replaced instance can change that.
              const currentCatalogsPerCwd =
                workspaceSnapshotsOnDemand && input.providerCatalogsOnDemand === true
                  ? providerInstances.listInstances.pipe(
                      Effect.map(
                        (instances) =>
                          new Set(
                            instances
                              .filter((instance) => instance.snapshotForCwd !== undefined)
                              .map((instance) => instance.instanceId),
                          ),
                      ),
                    )
                  : Effect.succeed(new Set<string>());
              const catalogDigests = input.providerCatalogDigests === true;
              // Buffer changes through discovery and the initial snapshot's send.
              const settingsChanges = (yield* serverSettings.subscribeChanges).pipe(
                checkConfigBacklog(ServerSettings.SETTINGS_CHANGE_CAPACITY),
              );
              const providerChanges = (yield* providerRegistry.subscribeChanges).pipe(
                checkConfigBacklog(ProviderRegistry.PROVIDER_CHANGE_CAPACITY),
              );
              const dashboardChanges =
                dashboardUsage === undefined
                  ? Stream.empty
                  : yield* dashboardUsage.subscribeChanges;
              const initialDashboardUsage =
                dashboardUsage === undefined ? {} : yield* dashboardUsage.read;
              const config = yield* loadServerConfig({
                usageLimitsCommand,
                workspaceSnapshotsOnDemand,
                deferNetworkDiscovery: true,
                catalogsPerCwd: yield* currentCatalogsPerCwd,
                catalogDigests,
                dashboardUsage: initialDashboardUsage,
              });
              const latestDashboardUsage = yield* Ref.make(initialDashboardUsage);
              // A dashboard change republishes the registry's current list with the new reading.
              const registryStatuses =
                dashboardUsage === undefined
                  ? providerChanges
                  : Stream.merge(
                      providerChanges,
                      dashboardChanges.pipe(
                        Stream.mapEffect((snapshot) =>
                          Ref.set(latestDashboardUsage, snapshot).pipe(
                            Effect.andThen(providerRegistry.getProviders),
                          ),
                        ),
                      ),
                    ).pipe(
                      Stream.mapEffect((providers) =>
                        Ref.get(latestDashboardUsage).pipe(
                          Effect.flatMap((snapshot) => withDashboardUsage(providers, snapshot)),
                        ),
                      ),
                    );
              const keyed = (providers: typeof config.providers) => ({
                providers,
                key: JSON.stringify(providers),
              });
              const initial = keyed(config.providers);
              const dedupeProviderStatuses = <E>(updates: Stream.Stream<typeof initial, E>) =>
                Stream.concat(rpcInitialItems([initial]), updates).pipe(
                  Stream.changesWith((previous, next) => previous.key === next.key),
                  Stream.drop(1),
                );
              const providerStatuses = registryStatuses.pipe(
                Stream.map((providers) =>
                  usageLimitsCommand ? withConfigUsageCommands(providers) : providers,
                ),
                // Stripped before the de-dupe below, so snapshot-only changes send nothing.
                Stream.mapEffect((commandProviders) =>
                  workspaceSnapshotsOnDemand
                    ? currentCatalogsPerCwd.pipe(
                        Effect.map((catalogsPerCwd) =>
                          withoutWorkspaceSnapshots(
                            commandProviders,
                            catalogsPerCwd,
                            catalogDigests,
                          ),
                        ),
                      )
                    : Effect.succeed(commandProviders),
                ),
                Stream.map(keyed),
                dedupeProviderStatuses,
                Stream.debounce(Duration.millis(PROVIDER_STATUS_DEBOUNCE_MS)),
                dedupeProviderStatuses,
                Stream.map(({ providers }) => ({
                  version: 1 as const,
                  type: "providerStatuses" as const,
                  payload: { providers },
                })),
              );
              const settingsUpdates = settingsChanges.pipe(
                Stream.map((settings) =>
                  ServerSettings.redactServerSettingsForClient(settings, settingsClient),
                ),
                Stream.map((settings) => ({
                  version: 1 as const,
                  type: "settingsUpdated" as const,
                  payload: { settings },
                })),
              );

              const liveUpdates = Stream.merge(providerStatuses, settingsUpdates);

              const releases =
                drain === undefined
                  ? Stream.empty
                  : Stream.concat(
                      Stream.succeed({
                        buildInfo: config.buildInfo,
                        drainState: config.drainState,
                      }),
                      drain.changes,
                    ).pipe(
                      Stream.changesWith(
                        (previous, next) => JSON.stringify(previous) === JSON.stringify(next),
                      ),
                      Stream.drop(1),
                    );
              const updates = withLateConfigDiscovery(
                config,
                liveUpdates,
                externalLauncher,
                releases,
                themeSync?.changes.pipe(Stream.dropWhile((theme) => theme === config.theme)),
              );
              return Stream.concat(
                rpcInitialItems([{ version: 1 as const, type: "snapshot" as const, config }]),
                input.providerStatusDeltas === true
                  ? updates.pipe(withProviderStatusDeltas(config.providers))
                  : updates,
              );
            }),
          ).pipe(
            Stream.retry(
              Schedule.forever.pipe(Schedule.while(({ input }) => input === configOverflow)),
            ),
            Stream.catchIf((error) => error === configOverflow, Stream.die),
          ),
      });
    }),
  );

// Default socket-level Defect frames end every pending client request.
export const WS_RPC_SERVER_OPTIONS = {
  disableTracing: true,
  disableFatalDefects: true,
} as const;

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const pullRequests = yield* PullRequestService.PullRequestService;
    const sql = yield* SqlClient.SqlClient;
    const drain = yield* Effect.serviceOption(DrainService.DrainService);
    const subagentActivityHub = yield* Effect.serviceOption(
      SubagentActivityHub.SubagentActivityHub,
    );
    const projectionStoreV2 = yield* Effect.serviceOption(ProjectionStore.ProjectionStoreV2);
    const claudeVilleBridge = yield* Effect.serviceOption(ClaudeVilleBridge.ClaudeVilleBridge);
    const themeSync = yield* Effect.serviceOption(ThemeSyncService.ThemeSyncService);
    const dashboardUsage = yield* Effect.serviceOption(DashboardUsageCache.DashboardUsageCache);
    const cockpitUiCommandHub = yield* Effect.serviceOption(
      CockpitUiCommandHub.CockpitUiCommandHub,
    );
    const providerAuth = yield* Effect.serviceOption(ProviderAuthService.ProviderAuthService);
    const providerInstanceMutator = yield* Effect.serviceOption(
      ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutator,
    );
    const sourceControlRepositories = yield* Effect.serviceOption(
      SourceControlRepositoryService.SourceControlRepositoryService,
    );
    const repositoryIdentityResolver = yield* Effect.serviceOption(
      RepositoryIdentityResolver.RepositoryIdentityResolver,
    );
    const optionalServicesLayer = Layer.mergeAll(
      Option.isSome(drain) ? Layer.succeed(DrainService.DrainService, drain.value) : Layer.empty,
      Option.isSome(subagentActivityHub)
        ? Layer.succeed(SubagentActivityHub.SubagentActivityHub, subagentActivityHub.value)
        : Layer.empty,
      Option.isSome(projectionStoreV2)
        ? Layer.succeed(ProjectionStore.ProjectionStoreV2, projectionStoreV2.value)
        : Layer.empty,
      Option.isSome(themeSync)
        ? Layer.succeed(ThemeSyncService.ThemeSyncService, themeSync.value)
        : Layer.empty,
      Option.isSome(dashboardUsage)
        ? Layer.succeed(DashboardUsageCache.DashboardUsageCache, dashboardUsage.value)
        : Layer.empty,
      Option.isSome(claudeVilleBridge)
        ? Layer.succeed(ClaudeVilleBridge.ClaudeVilleBridge, claudeVilleBridge.value)
        : Layer.empty,
      Option.isSome(cockpitUiCommandHub)
        ? Layer.succeed(CockpitUiCommandHub.CockpitUiCommandHub, cockpitUiCommandHub.value)
        : Layer.empty,
      Option.isSome(providerAuth)
        ? Layer.succeed(ProviderAuthService.ProviderAuthService, providerAuth.value)
        : Layer.empty,
      Option.isSome(providerInstanceMutator)
        ? Layer.succeed(
            ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutator,
            providerInstanceMutator.value,
          )
        : Layer.empty,
      Option.isSome(sourceControlRepositories)
        ? Layer.succeed(
            SourceControlRepositoryService.SourceControlRepositoryService,
            sourceControlRepositories.value,
          )
        : Layer.empty,
      Option.isSome(repositoryIdentityResolver)
        ? Layer.succeed(
            RepositoryIdentityResolver.RepositoryIdentityResolver,
            repositoryIdentityResolver.value,
          )
        : Layer.empty,
    );
    return HttpRouter.add(
      "GET",
      "/ws",
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const url = requestUrl(request);
        if (Option.isNone(url) || !hasCompatibleOrchestrationProtocol(url.value)) {
          return HttpServerResponse.jsonUnsafe(
            {
              code: "orchestration_protocol_incompatible",
              message: `Update this client to one that supports orchestration protocol ${ORCHESTRATION_PROTOCOL_VERSION}.`,
              orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
            },
            { status: 426 },
          );
        }
        const serverAuth = yield* LocalAuth.LocalAuth;
        const session = yield* serverAuth.authenticateWebSocket(request).pipe(
          Effect.catchTags({
            LocalAuthCredentialError: (error) => failEnvironmentAuthInvalid(error.reason),
          }),
        );
        const rpcWebSocketHttpEffect = yield* Effect.gen(function* () {
          const { protocol, httpEffect } = yield* RpcServer.makeProtocolWithHttpEffectWebsocket;
          yield* RpcServer.make(ServerWsRpcGroup, WS_RPC_SERVER_OPTIONS).pipe(
            Effect.provideService(RpcServer.Protocol, withOutputWindow(protocol)),
            Effect.provide(rpcInstrumentationLayer),
            Effect.forkScoped,
          );
          return httpEffect;
        }).pipe(
          Effect.provide(
            layerWsRpc(session, readSettingsClient(url.value)).pipe(
              Layer.provideMerge(RpcSerialization.layerJson),
              // Handler-context reporters see only request defects, not server-wide defects.
              Layer.provide(DefectReporter.layer),
              Layer.provide(Layer.succeed(SqlClient.SqlClient, sql)),
              // Share server-lifetime PR caches across WS handlers and MCP tools.
              Layer.provide(Layer.succeed(PullRequestService.PullRequestService, pullRequests)),
              Layer.provide(optionalServicesLayer),
            ),
          ),
        );
        const framedRpcWebSocketHttpEffect = rpcWebSocketHttpEffect.pipe(
          Effect.provideService(
            HttpServerRequest.HttpServerRequest,
            // The RPC server upgrades the request itself, so its socket is
            // wrapped through the request it reads.
            Object.create(request, {
              upgrade: {
                value: Effect.map(request.upgrade, (socket) => withSocketHeartbeat(socket)),
              },
            }),
          ),
        );
        return yield* Effect.raceFirst(
          framedRpcWebSocketHttpEffect,
          serverAuth
            .awaitSessionInvalidation(session)
            .pipe(Effect.as(HttpServerResponse.empty({ status: 401 }))),
        );
      }).pipe(
        Effect.catchTags({
          EnvironmentAuthInvalidError: HttpServerRespondable.toResponse,
        }),
      ),
    );
  }),
);
