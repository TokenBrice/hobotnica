import { wakeGroupAdmissionError } from "../orchestration-v2/WakeGroups.ts";
import { conversationToolContent } from "@hobotnica/shared/toolOutput";
import {
  advertisedModel,
  invalidOptionSelections,
  withWorkspaceModels,
} from "../provider/modelSupport.ts";
import { resolveRosters } from "@hobotnica/shared/rosterMatch";
import * as ProjectFileLoader from "../project/ProjectFileLoader.ts";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import {
  CommandId,
  type RunId,
  idleCompactionOf,
  isProviderAvailable,
  MessageId,
  type ModelSelection,
  NodeId,
  ORCHESTRATOR_MCP_RUNNING_TASK_NEXT,
  TurnItemId,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2ThreadLaunchWorkspaceStrategy,
  type OrchestrationV2TurnItem,
  OrchestratorMcpFailure,
  type OrchestratorMcpCapabilitiesInput,
  type OrchestratorMcpCapabilitiesResult,
  type OrchestratorMcpModelOption,
  type OrchestratorMcpDelegateTaskInput,
  type OrchestratorMcpDelegateWaveInput,
  type OrchestratorMcpDelegateWaveResult,
  type OrchestrationV2ServerCommand,
  type OrchestratorMcpDelegateTaskResult,
  type OrchestratorMcpRequestSecretInput,
  type OrchestratorMcpRequestSecretResult,
  type OrchestratorMcpTarget,
  type OrchestratorMcpTaskResumeInput,
  OrchestratorMcpTaskCancelInput,
  OrchestratorMcpTaskStatusInput,
  type OrchestratorMcpTaskStatusResult,
  type OrchestratorMcpWaveStatusResult,
  isTerminalDelegatedTaskStatus,
  type OrchestratorMcpTaskCancelResult,
  type ProjectId,
  type OrchestratorMcpThreadDetail,
  type OrchestratorMcpThreadInterruptInput,
  type OrchestratorMcpThreadInterruptResult,
  type OrchestratorMcpThreadListInput,
  type OrchestratorMcpThreadListItem,
  type OrchestratorMcpThreadListResult,
  type OrchestratorMcpThreadReadInput,
  type OrchestratorMcpThreadReadResult,
  type OrchestratorMcpThreadRun,
  type OrchestratorMcpThreadSendInput,
  type OrchestratorMcpThreadSendResult,
  type OrchestratorMcpThreadTimelineItem,
  type OrchestratorMcpThreadWaitInput,
  type OrchestratorMcpThreadWaitResult,
  type ProviderOptionDescriptor,
  type ProviderOptionSelection,
  ProviderRequestKind,
  type RuntimeMode,
  type ServerProvider,
  type ServerProviderModel,
  type TeamRoster,
  ThreadId,
  isOrchestrationV2WorkActive,
  latestProviderTurnForAttempt,
  resolveProjectProviderInstanceEnabled,
  DEFAULT_SECRET_REQUEST_TIMEOUT_MS,
  MAX_SECRET_REQUEST_TIMEOUT_MS,
  MAX_EACH_WAKE_SEATS,
  MAX_WAVE_SEATS,
  MAX_WAVE_TOTAL_BRIEF_BYTES,
  SECRET_REQUEST_UNSAVED_NOTE,
  waveBriefBytes,
} from "@hobotnica/contracts";
import { getProviderOptionCurrentValue, withLegacyUltracodeEffort } from "@hobotnica/shared/model";
import { backgroundWorkHoldsCompletion } from "@hobotnica/shared/orchestrationV2PendingBackgroundWork";
import { runRanAfter } from "@hobotnica/shared/orchestrationV2ThreadError";
import { formatThreadLink } from "@hobotnica/shared/threadLinks";
import { threadPullRequestUpdatedAtMs } from "@hobotnica/shared/threadPullRequests";
import {
  normalizeThreadPullRequestKey,
  visibleThreadPullRequests,
} from "../sourceControl/threadPullRequests.ts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import { latestRootProviderFailure } from "@hobotnica/shared/orchestrationV2ThreadError";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import {
  DELEGATED_FORK_EMPTY,
  makeParentDigest,
} from "../orchestration-v2/ContextHandoffService.ts";
import {
  capabilityQuotaHeadroom,
  providerQuotaBlockedUntil,
} from "../orchestration-v2/QuotaRoutingService.ts";

import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import {
  isSynthesisSeat,
  synthesisBriefFits,
  waveIdFor,
} from "../orchestration-v2/WaveCoordinator.ts";
import { SubagentActivityHub } from "../orchestration-v2/SubagentActivityHub.ts";
import {
  SUBAGENT_RESULT_TURN_ITEM_TYPES,
  subagentResultForRun,
  subagentStopNotice,
  subagentThreadTitle,
  delegatedTaskProgress,
  delegatedTaskReportRuns,
} from "@hobotnica/provider-core/server/subagentProjection";
import {
  checkDelegatedStopModes,
  DispatchModeLimit,
  type DispatchModeRefusal,
} from "../orchestration-v2/DispatchModeLimit.ts";
import type {
  ProjectionRecordField,
  ProjectionRecordFilter,
} from "../orchestration-v2/ProjectionStore.ts";
import {
  delegatedTaskAwaitsWork,
  isUndeliveredCapContinuationFailure,
  delegatedTaskResultRun,
  delegatedTaskRuns,
  runOutcome,
} from "../orchestration-v2/RestartBackgroundNote.ts";
import { isStoredEventStreamOverflow } from "../orchestration-v2/Orchestrator.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { isSnoozed } from "../orchestration-v2/ThreadSettlementService.ts";
import { userFacingDispatchErrorMessage } from "../orchestration-v2/UserFacingErrors.ts";
import { findBusyCheckoutThreads } from "../git/sharedCheckoutGuard.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  clientModeCeiling,
  type McpInvocationScope,
  type McpThreadInvocationScope,
  requireThreadScope,
  threadLinkFor,
} from "./McpInvocationContext.ts";
import * as Metrics from "../observability/Metrics.ts";
import {
  refuseAgentModePick,
  resolveInteractionMode,
  resolveRuntimeMode,
  taskPrompt,
} from "./delegatedTaskModes.ts";
import {
  assertTargetWithinLimits,
  delegatedThreadReadCandidates,
  isLiveCallerShell,
  threadNotFound,
} from "./threadAccess.ts";
import { outputRequestProblem } from "../orchestration-v2/runOutput.ts";
import { truncateUtf8Head } from "../orchestration-v2/storageCaps.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";

// Return recoverable handles before common MCP client timeouts expire.
const DEFAULT_WAIT_TIMEOUT_MS = 30_000;
const MAX_WAIT_TIMEOUT_MS = 45_000;
const TASK_WAKE_EVENTS = [
  { thread: "parent", eventType: "subagent.updated" },
  { thread: "parent", eventType: "delegated_task.paused" },
  { thread: "child", eventType: "run.updated" },
  { thread: "child", eventType: "subagent.updated" },
  { thread: "child", eventType: "provider-thread.updated" },
  { thread: "child", eventType: "runtime-request.updated" },
] as const;
const MAX_LISTED_TASKS = 10;
// Requests read-only access; the orchestrator applies it only where the target driver opts in.
const readOnlyRole = (role: string | undefined) => role === "research" || role === "review";
const DEFAULT_THREAD_LIST_LIMIT = 10;
const DEFAULT_THREAD_READ_LIMIT = 10;
const DEFAULT_THREAD_RUN_LIMIT = 10;
const DEFAULT_THREAD_ITEM_MAX_CHARS = 2_500;
const THREAD_PULL_REQUEST_PREVIEW_LIMIT = 5;
// Claude Code saves MCP results over ~25k tokens to a file instead of showing them. Bytes, not
// chars: CJK text runs near one token per char, which a char budget lets through at 30k tokens.
const THREAD_READ_RESULT_MAX_BYTES = 30_000;
const THREAD_READ_WAVE_LEDGER_LIMIT = 10;
const THREAD_READ_WAVE_LEDGER_MAX_BYTES = 4_000;

interface ResolvedTarget {
  readonly modelSelection: ModelSelection;
  readonly supportedRuntimeModes: ReadonlyArray<RuntimeMode> | undefined;
}

type TerminalTaskStatus = Extract<
  OrchestratorMcpDelegateTaskResult["status"],
  "completed" | "failed" | "cancelled" | "interrupted"
>;

export interface OrchestratorMcpServiceShape {
  readonly capabilities: (
    scope: McpInvocationScope,
    input?: OrchestratorMcpCapabilitiesInput,
  ) => Effect.Effect<OrchestratorMcpCapabilitiesResult, OrchestratorMcpFailure>;
  readonly delegateWave: (
    scope: McpInvocationScope,
    input: OrchestratorMcpDelegateWaveInput,
  ) => Effect.Effect<OrchestratorMcpDelegateWaveResult, OrchestratorMcpFailure>;
  readonly delegateTask: (
    scope: McpInvocationScope,
    input: OrchestratorMcpDelegateTaskInput,
  ) => Effect.Effect<OrchestratorMcpDelegateTaskResult, OrchestratorMcpFailure>;
  readonly resumeTask: (
    scope: McpInvocationScope,
    input: OrchestratorMcpTaskResumeInput,
  ) => Effect.Effect<OrchestratorMcpDelegateTaskResult, OrchestratorMcpFailure>;
  readonly taskStatus: {
    (
      scope: McpInvocationScope,
      input: {
        readonly taskId: NodeId;
        readonly taskIds?: never;
        readonly waveId?: never;
        readonly cursor?: never;
      },
    ): Effect.Effect<OrchestratorMcpDelegateTaskResult, OrchestratorMcpFailure>;
    (
      scope: McpInvocationScope,
      input: OrchestratorMcpTaskStatusInput,
    ): Effect.Effect<OrchestratorMcpTaskStatusResult, OrchestratorMcpFailure>;
  };
  readonly cancelTask: (
    scope: McpInvocationScope,
    input: OrchestratorMcpTaskCancelInput,
  ) => Effect.Effect<OrchestratorMcpTaskCancelResult, OrchestratorMcpFailure>;
  /** Only status reaches the agent, never this value. */
  readonly requestSecret: (
    scope: McpInvocationScope,
    input: OrchestratorMcpRequestSecretInput,
  ) => Effect.Effect<OrchestratorMcpRequestSecretResult, OrchestratorMcpFailure>;
  readonly listThreads: (
    scope: McpInvocationScope,
    input: OrchestratorMcpThreadListInput,
  ) => Effect.Effect<OrchestratorMcpThreadListResult, OrchestratorMcpFailure>;
  readonly readThread: (
    scope: McpInvocationScope,
    input: OrchestratorMcpThreadReadInput,
  ) => Effect.Effect<OrchestratorMcpThreadReadResult, OrchestratorMcpFailure>;
  readonly sendToThread: (
    scope: McpInvocationScope,
    input: OrchestratorMcpThreadSendInput,
  ) => Effect.Effect<OrchestratorMcpThreadSendResult, OrchestratorMcpFailure>;
  readonly waitForThread: (
    scope: McpInvocationScope,
    input: OrchestratorMcpThreadWaitInput,
  ) => Effect.Effect<OrchestratorMcpThreadWaitResult, OrchestratorMcpFailure>;
  readonly interruptThread: (
    scope: McpInvocationScope,
    input: OrchestratorMcpThreadInterruptInput,
  ) => Effect.Effect<OrchestratorMcpThreadInterruptResult, OrchestratorMcpFailure>;
}

export class OrchestratorMcpService extends Context.Service<
  OrchestratorMcpService,
  OrchestratorMcpServiceShape
>()("hobotnica/mcp/OrchestratorMcpService") {}

export const isThreadManagementError = Schema.is(ThreadManagementService.ThreadManagementError);

function failure(code: OrchestratorMcpFailure["code"], message: string): OrchestratorMcpFailure {
  return new OrchestratorMcpFailure({ code, message });
}

export function threadManagementFailure(error: unknown): OrchestratorMcpFailure {
  if (!isThreadManagementError(error)) return failure("orchestration_error", errorMessage(error));
  const failed = (code: OrchestratorMcpFailure["code"], message: string) =>
    new OrchestratorMcpFailure({
      code,
      message,
      causeTag: error._tag,
      retryable:
        error._tag === "ThreadManagementProjectionLoadError" ||
        error._tag === "ThreadManagementProjectThreadsListError",
    });
  switch (error._tag) {
    case "ThreadManagementThreadNotFoundError":
      return failed("thread_not_found", error.message);
    case "ThreadManagementRunNotFoundError":
      return failed("run_not_found", error.message);
    case "ThreadManagementThreadArchivedError":
    case "ThreadManagementWorktreeRestoreError":
      return failed("thread_not_sendable", error.message);
    case "ThreadManagementNoSteerableRunError":
      return failed(
        "thread_not_sendable",
        `${error.message} Send with mode: "auto" or "queue" to start a new turn there.`,
      );
    case "ThreadManagementRunOutputRejectedError":
      return failed("invalid_request", error.message);
    case "ThreadManagementThreadNotInterruptibleError":
      return failed("thread_not_interruptible", error.message);
    case "ThreadManagementProjectionLoadError":
    case "ThreadManagementProjectThreadsListError":
    case "ThreadManagementDurableRunProjectionError":
      return failed("orchestration_error", error.message);
    case "ThreadManagementProviderInstanceDisabledError":
      return failed("invalid_request", error.message);
  }
}

const mapThreadManagementFailure = Effect.mapError(threadManagementFailure);

// Without a reason, a Stop reads as the user's (see RunExecutionService.USER_STOP_REASON).
function agentStopReason(reason: string | undefined): string {
  return reason === undefined ? "Stopped by an agent" : `Stopped by an agent: ${reason}`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Large catalogs (OpenCode, Cursor, Pi) can list hundreds of models, so agents
 * get a short list by default and search for the rest. These providers have
 * small official catalogs, so all their current models are listed.
 */
const FULL_CATALOG_DRIVERS: ReadonlySet<string> = new Set([
  "codex",
  "claudeAgent",
  "muse",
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
  const omitted = models.length - listed.length;
  return `Advertised models: ${listed.map((model) => model.slug).join(", ")}${
    omitted > 0 ? ` and ${omitted} more; orchestrator_capabilities with search finds them` : ""
  }.`;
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
export const requireAdvertisedModel = (provider: ServerProvider, model: string) => {
  if (provider.models.length === 0 || advertisedModel(provider, model) !== undefined) {
    return Effect.void;
  }
  const updateRequired = provider.updateRequiredModels?.find(
    (candidate) => candidate.slug === model,
  );
  const detectedVersion = provider.installedVersion ?? provider.version;
  return Effect.fail(
    failure(
      "model_unavailable",
      updateRequired === undefined
        ? `Model ${model} is not advertised by provider ${provider.instanceId}. ${advertisedModelsHint(provider.models, model)}`
        : `Model ${model} needs provider ${provider.instanceId} at ${withV(updateRequired.minVersion)} or newer, but the detected CLI is ${detectedVersion === null ? "an unknown version" : withV(detectedVersion)}. Ask the user to update it or point the provider's binary path at a newer install.`,
    ),
  );
};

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

function taskStatusForRun(
  run: Pick<OrchestrationV2Run, "status" | "restartCancelledBackgroundWork"> | undefined,
): OrchestratorMcpDelegateTaskResult["status"] {
  switch (run === undefined ? undefined : runOutcome(run)) {
    case "queued":
      return "queued";
    case "starting":
      return "starting";
    case "waiting":
      return "waiting";
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "cancelled":
    case "rolled_back":
      return "cancelled";
    case "interrupted":
      return "interrupted";
    case "preparing":
    case "running":
    case undefined:
      return "running";
  }
}

function delegatedTaskRun(
  childProjection: Pick<OrchestrationV2ThreadProjection, "runs" | "contextTransfers">,
  task: OrchestrationV2Subagent,
): OrchestrationV2Run | undefined {
  const taskRun = childProjection.runs.find((run) => run.delegatedTaskId === task.id);
  if (taskRun !== undefined) return taskRun;
  const spawnTransfer = childProjection.contextTransfers.find(
    (transfer) =>
      transfer.type === "subagent_spawn" &&
      transfer.sourceThreadId === task.threadId &&
      transfer.targetThreadId === task.childThreadId,
  );
  if (spawnTransfer === undefined) {
    return childProjection.runs[0];
  }
  return spawnTransfer.targetRunId === null
    ? undefined
    : childProjection.runs.find((run) => run.id === spawnTransfer.targetRunId);
}

function hasPendingChildRuns(
  childProjection: Pick<OrchestrationV2ThreadProjection, "runs">,
  delegatedRun: OrchestrationV2Run | undefined,
): boolean {
  return childProjection.runs.some(
    (run) =>
      !ThreadManagementService.isTerminalRunStatus(run.status) &&
      !(run.status === "queued" && run.queueHeld === true) &&
      (delegatedRun === undefined || run.ordinal > delegatedRun.ordinal),
  );
}

function isTerminalTaskStatus(
  status: OrchestratorMcpDelegateTaskResult["status"],
): status is TerminalTaskStatus {
  return (
    status === "completed" ||
    status === "failed" ||
    status === "cancelled" ||
    status === "interrupted"
  );
}

function endsTaskWait(result: OrchestratorMcpDelegateTaskResult): boolean {
  return (
    result.status === "paused" ||
    result.hasPendingQuestion ||
    result.pendingApproval !== null ||
    isTerminalTaskStatus(result.status)
  );
}

const isApprovalRequestKind = Schema.is(ProviderRequestKind);
const isTaskStatusInput = Schema.is(OrchestratorMcpTaskStatusInput);
const isTaskCancelInput = Schema.is(OrchestratorMcpTaskCancelInput);

function pendingTaskApproval(
  child: Pick<OrchestrationV2ThreadProjection, "runs" | "nodes" | "runtimeRequests">,
  taskId: NodeId,
  originalRun: OrchestrationV2Run | undefined,
) {
  const taskRunIds = new Set(
    child.runs
      .filter(
        (run) =>
          !ThreadManagementService.isTerminalRunStatus(run.status) &&
          (run.delegatedTaskId === taskId ||
            // Legacy tasks own only their original run, not later turns in the child thread.
            (run.delegatedTaskId === undefined && run.id === originalRun?.id)),
      )
      .map((run) => run.id),
  );
  let approval: OrchestratorMcpDelegateTaskResult["pendingApproval"] = null;
  let oldestCreatedAt = Infinity;
  for (const request of child.runtimeRequests) {
    if (
      request.status !== "pending" ||
      request.responseCapability.type !== "live" ||
      !isApprovalRequestKind(request.kind)
    ) {
      continue;
    }
    const runId = child.nodes.find((node) => node.id === request.nodeId)?.runId;
    if (runId === undefined || runId === null || !taskRunIds.has(runId)) continue;
    const createdAt = DateTime.toEpochMillis(request.createdAt);
    if (createdAt < oldestCreatedAt) {
      oldestCreatedAt = createdAt;
      approval = { requestId: request.id, kind: request.kind, runId };
    }
  }
  return approval;
}

/** Every task `directAppOwnedChildTasks` can return, so callers load only those. */
function directChildTaskIds(
  target: Pick<OrchestrationV2ThreadProjection, "thread" | "runs">,
  returnedRunIds: ReadonlySet<RunId | null>,
): ReadonlyArray<NodeId> {
  const ids = new Set<NodeId>();
  if (target.thread.forkedFrom?.type === "node") ids.add(target.thread.forkedFrom.nodeId);
  for (const run of target.runs) {
    if (returnedRunIds.has(run.id) && run.delegatedTaskId !== undefined) {
      ids.add(run.delegatedTaskId);
    }
  }
  return [...ids];
}

function directAppOwnedChildTasks(
  parent: Pick<OrchestrationV2ThreadProjection, "thread" | "subagents">,
  target: Pick<OrchestrationV2ThreadProjection, "thread" | "runs">,
  returnedRunIds: ReadonlySet<RunId | null>,
): ReadonlyArray<OrchestrationV2Subagent> {
  if (
    target.thread.lineage.parentThreadId !== parent.thread.id ||
    target.thread.lineage.relationshipToParent !== "subagent"
  ) {
    return [];
  }
  const original = parent.subagents.find(
    (task) =>
      task.origin === "app_owned" &&
      task.threadId === parent.thread.id &&
      task.id ===
        (target.thread.forkedFrom?.type === "node" ? target.thread.forkedFrom.nodeId : undefined) &&
      task.childThreadId === target.thread.id,
  );
  const taskIds = new Set(
    target.runs
      .filter((run) => returnedRunIds.has(run.id))
      .map((run) => run.delegatedTaskId ?? original?.id),
  );
  return parent.subagents.filter(
    (task) =>
      taskIds.has(task.id) &&
      task.origin === "app_owned" &&
      task.childThreadId === target.thread.id,
  );
}

// The child's transfers include the results it sent, so the parent's transfers are never read.
function taskResultTransfer(
  parentThreadId: ThreadId,
  child: Pick<OrchestrationV2ThreadProjection, "runs" | "contextTransfers">,
  task: OrchestrationV2Subagent,
) {
  const originalRun = delegatedTaskRun(child, task);
  const resultRunIds = new Set(
    child.runs
      .filter(
        (run) =>
          run.delegatedTaskId === task.id ||
          (originalRun?.delegatedTaskId === undefined && run.delegatedTaskId === undefined),
      )
      .map((run) => run.id),
  );
  if (originalRun !== undefined) resultRunIds.add(originalRun.id);
  return child.contextTransfers.find(
    (transfer) =>
      transfer.type === "subagent_result" &&
      transfer.sourceThreadId === task.childThreadId &&
      transfer.targetThreadId === parentThreadId &&
      ((transfer.sourcePoint.runId !== undefined && resultRunIds.has(transfer.sourcePoint.runId)) ||
        (transfer.sourcePoint.runId === undefined && originalRun?.delegatedTaskId === undefined)),
  );
}

function pageIncludesTerminalTaskResult(input: {
  readonly parentThreadId: ThreadId;
  readonly items: ReadonlyArray<OrchestratorMcpThreadTimelineItem>;
  readonly task: OrchestrationV2Subagent;
  readonly target: Pick<
    OrchestrationV2ThreadProjection,
    "thread" | "runs" | "contextTransfers" | "messages" | "turnItems" | "providerTurns"
  >;
}): boolean {
  const transfer = taskResultTransfer(input.parentThreadId, input.target, input.task);
  if (transfer === undefined) return false;
  const run =
    transfer.sourcePoint.runId === undefined
      ? delegatedTaskRun(input.target, input.task)
      : input.target.runs.find((run) => run.id === transfer.sourcePoint.runId);
  if (run === undefined || !isTerminalTaskStatus(taskStatusForRun(run))) return false;

  const result = subagentResultForRun(input.target, run);
  if (result.messageId === null && result.turnItemId === null) return false;

  const onPage = (matches: (item: OrchestratorMcpThreadTimelineItem) => boolean) =>
    input.items.some(
      (item) =>
        item.sourceThreadId === input.target.thread.id &&
        matches(item) &&
        item.text !== null &&
        !item.textTruncated,
    );
  // The result ends with the stop reason, so the page shows it only when it has both.
  const notice = subagentStopNotice(input.target, run);
  return (
    onPage(
      (item) =>
        (result.turnItemId !== null && item.itemId === result.turnItemId) ||
        (result.messageId !== null &&
          item.type === "assistant_message" &&
          item.messageId === result.messageId),
    ) &&
    (notice === undefined || onPage((item) => item.itemId === notice.id))
  );
}

function latestTerminalResultRun(
  projection: Pick<OrchestrationV2ThreadProjection, "messages" | "runs">,
  delegatedRun: OrchestrationV2Run | undefined,
  awaitingContinuationRun: OrchestrationV2Run | undefined,
): OrchestrationV2Run | undefined {
  const monitorRunIds = new Set(
    projection.messages
      .filter((message) => message.notification?.source.kind === "monitor")
      .map((message) => message.runId),
  );
  // A restart-cut run, and each cut run before it in the chain, has no outcome while a
  // continuation is pending, live, or ran to a result.
  const runsById = new Map(projection.runs.map((run) => [run.id, run]));
  const supersededRunIds = new Set<RunId>();
  const supersede = (runId: RunId | undefined) => {
    let id = runId;
    while (id !== undefined && !supersededRunIds.has(id)) {
      supersededRunIds.add(id);
      id = runsById.get(id)?.restartContinuationOfRunId;
    }
  };
  supersede(awaitingContinuationRun?.id);
  for (const run of projection.runs) {
    if (
      !ThreadManagementService.isTerminalRunStatus(run.status) ||
      (run.status !== "rolled_back" && run.startedAt !== null)
    )
      supersede(run.restartContinuationOfRunId);
  }
  return projection.runs
    .filter(
      (run) =>
        ThreadManagementService.isTerminalRunStatus(run.status) &&
        !monitorRunIds.has(run.id) &&
        !supersededRunIds.has(run.id) &&
        run.status !== "rolled_back" &&
        (run.id === delegatedRun?.id || run.startedAt !== null),
    )
    .reduce<OrchestrationV2Run | undefined>(
      (latest, run) => (latest === undefined || runRanAfter(run, latest) ? run : latest),
      undefined,
    );
}

function canExposeTaskRunResult(run: OrchestrationV2Run | undefined): run is OrchestrationV2Run {
  return (
    run !== undefined && run.status !== "rolled_back" && isTerminalTaskStatus(taskStatusForRun(run))
  );
}

function stablePart(value: string): string {
  return encodeURIComponent(value);
}

function mergeRosterSeatTarget(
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
      ...(overrideTarget.environmentId === undefined
        ? {}
        : { environmentId: overrideTarget.environmentId }),
      ...(overrideTarget.projectId === undefined ? {} : { projectId: overrideTarget.projectId }),
      ...(overrideTarget.pinInstance === undefined
        ? {}
        : { pinInstance: overrideTarget.pinInstance }),
    },
    inheritParentOptions: !clearedBySeat,
  };
}

function delegatedQuotaRouting(target: OrchestratorMcpTarget | undefined) {
  return target?.pinInstance === true
    ? {}
    : {
        quotaPoolRouting: {
          sameDriver: target?.driverKind !== undefined,
          preserveSelection: target?.model !== undefined || target?.options !== undefined,
          allowCrossPoolFailover: target?.providerInstanceId === undefined,
        },
      };
}

function waveRequestFingerprint(input: OrchestratorMcpDelegateWaveInput) {
  const json = JSON.stringify(input, (_, value: unknown) =>
    value !== null && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(
          Object.entries(value).sort(([left], [right]) =>
            left < right ? -1 : Number(left !== right),
          ),
        )
      : value,
  );
  return Effect.promise(async () => {
    const digest = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(json));
    return new Uint8Array(digest).toHex();
  });
}

export function stableCommandId(input: {
  readonly scope: McpInvocationScope;
  readonly requestKey: string;
  readonly operation: string;
  readonly index?: number;
}): CommandId {
  return CommandId.make(
    [
      "command",
      "mcp",
      stablePart(input.scope.requestNamespace),
      stablePart(input.operation),
      stablePart(input.requestKey),
      ...(input.index === undefined ? [] : [String(input.index)]),
    ].join(":"),
  );
}

function stableOperationMessageId(input: {
  readonly scope: McpInvocationScope;
  readonly requestKey: string;
  readonly operation: string;
}): MessageId {
  return MessageId.make(
    [
      "message",
      "mcp",
      stablePart(input.scope.requestNamespace),
      stablePart(input.operation),
      stablePart(input.requestKey),
    ].join(":"),
  );
}

function threadSettlement(
  thread: Pick<OrchestrationV2ThreadShell, "settledOverride" | "settledAt">,
): Pick<OrchestratorMcpThreadListItem, "settled" | "settledAt"> {
  const settled = thread.settledOverride === "settled";
  return {
    settled,
    settledAt: settled && thread.settledAt !== null ? DateTime.formatIso(thread.settledAt) : null,
  };
}

function threadSnooze(
  thread: Parameters<typeof isSnoozed>[0],
  nowMs: number,
): Pick<OrchestratorMcpThreadListItem, "snoozed" | "snoozedUntil"> {
  const snoozed = isSnoozed(thread, nowMs);
  return {
    snoozed,
    snoozedUntil:
      snoozed && thread.snoozedUntil != null ? DateTime.formatIso(thread.snoozedUntil) : null,
  };
}

// Provider-internal links (parentTaskId, providerInstanceId) stay out of agent results.
function threadBackgroundWork(
  thread: Pick<OrchestrationV2ThreadShell, "blockedOnThreadWait" | "pendingBackgroundTasks">,
): Required<Pick<OrchestratorMcpThreadListItem, "blockedOnThreadWait" | "pendingBackgroundTasks">> {
  return {
    blockedOnThreadWait: thread.blockedOnThreadWait === true,
    pendingBackgroundTasks: (thread.pendingBackgroundTasks ?? []).map((task) => ({
      taskId: task.taskId,
      kind: task.kind,
      ...(task.description === undefined ? {} : { description: task.description }),
      ...(task.awaited === undefined ? {} : { awaited: task.awaited }),
      ...(task.kind === "subagent" && task.childThreadId !== undefined
        ? { childThreadId: task.childThreadId }
        : {}),
    })),
  };
}

function threadPullRequests(
  links: OrchestrationV2ThreadShell["pullRequests"],
  includeLinks = true,
): Pick<
  OrchestratorMcpThreadListItem,
  "pullRequests" | "pullRequestCount" | "openPullRequestCount"
> {
  const visible = visibleThreadPullRequests(links ?? []);
  if (!includeLinks) return { pullRequestCount: visible.length };
  const open = visible.filter(
    (link) => link.snapshot?.state !== "merged" && link.snapshot?.state !== "closed",
  );
  return {
    pullRequests: open
      .toSorted(
        (left, right) =>
          Number(right.watch !== undefined) - Number(left.watch !== undefined) ||
          threadPullRequestUpdatedAtMs(right) - threadPullRequestUpdatedAtMs(left),
      )
      .slice(0, THREAD_PULL_REQUEST_PREVIEW_LIMIT)
      .map((link) => ({
        host: normalizeThreadPullRequestKey(link).host,
        repository: link.repository,
        number: link.number,
        url: link.url,
        source: link.source,
        state: link.snapshot?.state ?? null,
        watching: link.watch !== undefined,
        watchStartedAt: link.watch?.startedAt ?? null,
      })),
    pullRequestCount: visible.length,
    openPullRequestCount: open.length,
  };
}

// Awaited background work keeps a thread live after its turn ends, as auto-settle and the sidebar treat it.
function threadStatus(
  activeStatus: OrchestratorMcpThreadListItem["status"] | null | undefined,
  settledStatus: OrchestratorMcpThreadListItem["status"],
  pendingBackgroundTasks: OrchestrationV2ThreadShell["pendingBackgroundTasks"],
) {
  if (activeStatus != null) return activeStatus;
  if (settledStatus === "failed") return settledStatus;
  return backgroundWorkHoldsCompletion(pendingBackgroundTasks ?? []) ? "waiting" : settledStatus;
}

const LIVE_LISTED_THREAD_STATUSES: ReadonlySet<OrchestratorMcpThreadListItem["status"]> = new Set([
  "queued",
  "preparing",
  "starting",
  "running",
  "waiting",
]);

export function listedThreadStatus(shell: OrchestrationV2ThreadShell) {
  return threadStatus(shell.activityRunStatus, shell.status, shell.pendingBackgroundTasks);
}

function listItemFromShell(
  scope: McpInvocationScope,
  shell: OrchestrationV2ThreadShell,
  nowMs: number,
): OrchestratorMcpThreadListItem {
  return {
    threadId: shell.id,
    projectId: shell.projectId,
    title: shell.title,
    link: threadLinkFor(scope, shell.id, shell.title),
    createdBy: shell.createdBy,
    creationSource: shell.creationSource,
    status: listedThreadStatus(shell),
    latestRunId: shell.latestRunId,
    providerInstanceId: shell.modelSelection.instanceId,
    model: shell.modelSelection.model,
    runtimeMode: shell.runtimeMode,
    interactionMode: shell.interactionMode,
    linkedPullRequest: shell.linkedPullRequest ?? null,
    ...threadPullRequests(shell.pullRequests),
    ...threadSettlement(shell),
    ...threadSnooze(shell, nowMs),
    pinned: shell.pinnedAt != null,
    ...threadBackgroundWork(shell),
    parentThreadId: shell.lineage.parentThreadId,
    relationshipToParent: shell.lineage.relationshipToParent,
    ...(shell.delegatedFrom == null ? {} : { delegatedFrom: shell.delegatedFrom }),
    itemCount: shell.visibleItemCount,
    createdAt: DateTime.formatIso(shell.createdAt),
    updatedAt: DateTime.formatIso(shell.updatedAt),
  };
}

function threadDetail(
  scope: McpInvocationScope,
  projection: Pick<OrchestrationV2ThreadProjection, "thread" | "runs" | "runtimeRequests">,
  runCount: number,
  itemCount: number,
  shell: OrchestrationV2ThreadShell,
  nowMs: number,
  firstPage: boolean,
): OrchestratorMcpThreadDetail {
  const latest = ThreadManagementService.latestRun(projection);
  const active = ThreadManagementService.latestActiveRun(projection);
  return {
    threadId: projection.thread.id,
    projectId: projection.thread.projectId,
    title: projection.thread.title,
    link: threadLinkFor(scope, projection.thread.id, projection.thread.title),
    createdBy: projection.thread.createdBy,
    creationSource: projection.thread.creationSource,
    status: threadStatus(active?.status, latest?.status ?? "idle", shell.pendingBackgroundTasks),
    latestRunId: latest?.id ?? null,
    activeRunId: active?.id ?? null,
    providerInstanceId: projection.thread.modelSelection.instanceId,
    model: projection.thread.modelSelection.model,
    runtimeMode: projection.thread.runtimeMode,
    interactionMode: projection.thread.interactionMode,
    linkedPullRequest: projection.thread.linkedPullRequest ?? null,
    ...threadPullRequests(projection.thread.pullRequests, firstPage),
    titleRegeneration:
      projection.thread.titleRegeneration === undefined ||
      projection.thread.titleRegeneration === null
        ? null
        : {
            requestId: projection.thread.titleRegeneration.requestId,
            startedAt: DateTime.formatIso(projection.thread.titleRegeneration.startedAt),
          },
    lastTitleRegeneration:
      projection.thread.lastTitleRegeneration == null
        ? null
        : {
            ...projection.thread.lastTitleRegeneration,
            completedAt: DateTime.formatIso(projection.thread.lastTitleRegeneration.completedAt),
          },
    branch: projection.thread.branch,
    worktreePath: projection.thread.worktreePath,
    parentThreadId: projection.thread.lineage.parentThreadId,
    relationshipToParent: projection.thread.lineage.relationshipToParent,
    ...(projection.thread.delegatedFrom == null
      ? {}
      : { delegatedFrom: projection.thread.delegatedFrom }),
    runCount,
    itemCount,
    pendingRequestCount: projection.runtimeRequests.filter(
      (request) => request.status === "pending",
    ).length,
    archived: projection.thread.archivedAt !== null,
    ...threadSettlement(projection.thread),
    ...threadSnooze(shell, nowMs),
    pinned: shell.pinnedAt != null,
    ...threadBackgroundWork(shell),
    createdAt: DateTime.formatIso(projection.thread.createdAt),
    updatedAt: DateTime.formatIso(projection.thread.updatedAt),
  };
}

function runExecutedModel(
  projection: Pick<OrchestrationV2ThreadProjection, "providerTurns">,
  run: Pick<OrchestrationV2Run, "activeAttemptId"> | undefined,
): string | null {
  return run === undefined
    ? null
    : (latestProviderTurnForAttempt(projection.providerTurns, run.activeAttemptId)?.model ?? null);
}

function threadRun(
  projection: Pick<OrchestrationV2ThreadProjection, "providerTurns">,
  run: OrchestrationV2Run,
): OrchestratorMcpThreadRun {
  return {
    runId: run.id,
    ordinal: run.ordinal,
    status: run.status,
    providerInstanceId: run.modelSelection.instanceId,
    model: run.modelSelection.model,
    executedModel: runExecutedModel(projection, run),
    requestedAt: DateTime.formatIso(run.requestedAt),
    startedAt: run.startedAt === null ? null : DateTime.formatIso(run.startedAt),
    completedAt: run.completedAt === null ? null : DateTime.formatIso(run.completedAt),
  };
}

function jsonText(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function withoutWebhookSigningSecret(toolInput: unknown): unknown {
  return toolInput;
}

function turnItemText(item: OrchestrationV2TurnItem): string | null {
  switch (item.type) {
    case "notification":
      return [item.summary, item.detail].filter((part) => part !== undefined).join("\n");
    case "user_message":
    case "assistant_message":
    case "reasoning":
      return item.text;
    case "proposed_plan":
      return item.markdown;
    case "todo_list":
      return [item.explanation, ...item.steps.map((step) => `[${step.status}] ${step.text}`)]
        .filter((line): line is string => line !== undefined)
        .join("\n");
    case "user_input_request":
      return jsonText(item.questions);
    case "file_change":
      return [
        item.fileName,
        item.additions === undefined && item.deletions === undefined
          ? undefined
          : `+${item.additions ?? 0} -${item.deletions ?? 0}`,
        item.diffStr ?? item.newStr,
      ]
        .filter((line): line is string => line !== undefined)
        .join("\n");
    case "command_execution":
      return [`$ ${item.input}`, item.output]
        .filter((line): line is string => line !== undefined)
        .join("\n");
    case "file_search":
      return jsonText({ pattern: item.pattern, results: item.results });
    case "web_search":
      return jsonText({ patterns: item.patterns, results: item.results });
    case "approval_request":
      return [item.prompt ?? item.requestKind, item.reason]
        .filter((line): line is string => line !== undefined)
        .join("\n");
    case "run_interrupt_request":
    case "run_interrupt_result":
    case "system_notice":
      return item.message;
    case "error":
      return item.failure.message;
    case "compaction":
      return item.summary ?? null;
    case "handoff":
      return item.summary ?? `${item.strategy} handoff to ${item.toProviderInstanceId}`;
    case "fork":
      return `Forked to thread ${item.targetThreadId}.`;
    case "thread_created":
      return `Created thread ${item.targetThreadId} with ${item.targetProviderInstanceId} (${item.targetModel}).`;
    case "secret_request":
      return `Asked the user for ${item.label}: ${item.secretStatus}.`;
    case "feedback_request":
      return `Asked the user to approve a ${item.preview.kind} report about ${item.preview.subject} for the Hobotnica team: ${item.feedbackStatus}.`;
    case "link_request":
      return item.linkStatus === "linked"
        ? `Linked ${item.linkedLabel ?? item.url ?? "an environment"} (${item.linkedAccess}).`
        : `Asked the user to link ${item.url ?? "an environment"}: ${item.linkStatus}.`;
    case "subagent":
      return item.result ?? item.progress ?? item.prompt;
    case "dynamic_tool":
      return jsonText({
        toolName: item.toolName,
        input: withoutWebhookSigningSecret(item.input),
        output: item.output,
      });
  }
}

/** A cut inside a surrogate pair would leave half an emoji on each page. */
function textPageEnd(text: string | null, offset: number, maxChars: number): number {
  const end = offset + maxChars;
  if (text === null || end >= text.length) return end;
  const last = text.charCodeAt(end - 1);
  if (last < 0xd800 || last > 0xdbff) return end;
  return end - 1 > offset ? end - 1 : end + 1;
}

function timelineItem(input: {
  readonly row: OrchestrationV2ThreadProjection["visibleTurnItems"][number];
  readonly maxChars: number;
  readonly messagesOnly: boolean;
  readonly textOffset?: number;
  readonly messagesByThreadId: ReadonlyMap<ThreadId, OrchestrationV2ThreadProjection["messages"]>;
}): OrchestratorMcpThreadTimelineItem {
  const item = input.row.item;
  const messageTool = input.messagesOnly && item.type === "dynamic_tool";
  const content = messageTool ? conversationToolContent(item) : undefined;
  const text = messageTool ? (content?.text ?? null) : turnItemText(item);
  const offset = input.textOffset ?? 0;
  const end = textPageEnd(text, offset, input.maxChars);
  const textTruncated = text !== null && text.length > end;
  const messageId =
    input.row.item.type === "user_message" || input.row.item.type === "assistant_message"
      ? input.row.item.messageId
      : null;
  const message =
    messageId === null
      ? undefined
      : input.messagesByThreadId
          .get(input.row.sourceThreadId)
          ?.find((candidate) => candidate.id === messageId);
  const verifyGate =
    item.type === "dynamic_tool" && item.completedAt !== null && item.verifyGate !== undefined
      ? {
          receipt: { threadId: input.row.sourceThreadId, itemId: input.row.sourceItemId },
          gate: item.verifyGate.gate,
          definitionHash: item.verifyGate.definitionHash,
          ...(item.verificationApprovalAt === undefined
            ? {}
            : { approvalAt: item.verificationApprovalAt }),
          verdict: item.verifyGate.verifiedGreen ? ("green" as const) : ("failed" as const),
          trigger: item.verifyGate.trigger ?? "agent",
          headSha: item.verifyGate.headSha,
          commitOid: item.verifyGate.commitOid,
        }
      : undefined;
  return {
    position: input.row.position,
    visibility: input.row.visibility,
    sourceThreadId: input.row.sourceThreadId,
    itemId: input.row.sourceItemId,
    ...(input.row.item.type === "subagent" ? { subagentId: input.row.item.subagentId } : {}),
    runId: input.row.item.runId,
    messageId,
    createdBy:
      message === undefined ? null : idleCompactionOf(message) ? "system" : message.createdBy,
    creationSource: message?.creationSource ?? null,
    ...(message?.senderThreadId === undefined ? {} : { senderThreadId: message.senderThreadId }),
    type: input.row.item.type,
    status: input.row.item.status,
    title: messageTool ? (content?.title ?? null) : item.title,
    text: text === null ? null : text.slice(offset, end),
    textTruncated,
    nextTextOffset: textTruncated ? end : null,
    ...(verifyGate === undefined ? {} : { verifyGate }),
    updatedAt: DateTime.formatIso(input.row.item.updatedAt),
  };
}

const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");

/** The longest prefix length in [low, high] that `fits`, or `low - 1`. */
function longestFitting(low: number, high: number, fits: (length: number) => boolean): number {
  let best = low - 1;
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    if (fits(mid)) {
      best = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return best;
}

/** The item with its text cut, and an oversized title too, until its JSON fits `maxBytes`. */
function timelineItemWithin(
  input: Parameters<typeof timelineItem>[0],
  maxBytes: number,
): OrchestratorMcpThreadTimelineItem {
  const longestText = (title: string | null) => {
    const withText = (maxChars: number) => ({ ...timelineItem({ ...input, maxChars }), title });
    const chars = longestFitting(2, input.maxChars - 1, (n) => jsonBytes(withText(n)) <= maxBytes);
    return withText(Math.max(chars, 1));
  };
  const item = longestText(timelineItem(input).title);
  const title = item.title;
  if (title === null || jsonBytes(item) <= maxBytes) return item;
  // Half the budget for the title keeps `textOffset` pages of the text useful.
  const cutTitle = (chars: number) =>
    title.slice(0, chars === 0 ? 0 : textPageEnd(title, 0, chars));
  const titleChars = longestFitting(
    1,
    title.length - 1,
    (n) => jsonBytes({ ...item, title: cutTitle(n) }) <= maxBytes / 2,
  );
  return longestText(cutTitle(Math.max(titleChars, 0)));
}

/**
 * The items, read from the end the caller pages toward, whose result fits
 * THREAD_READ_RESULT_MAX_BYTES; `start` is the first kept index. Never empty for a non-empty page.
 */
function timelineItemsWithinBudget(
  envelope: Omit<OrchestratorMcpThreadReadResult, "items">,
  inputs: ReadonlyArray<Parameters<typeof timelineItem>[0]>,
  newestFirst: boolean,
): { readonly items: Array<OrchestratorMcpThreadTimelineItem>; readonly start: number } {
  // An oversized envelope (say, a huge thread title) must not starve items to one char per read.
  const budget = Math.max(
    THREAD_READ_RESULT_MAX_BYTES - jsonBytes({ ...envelope, items: [] }),
    THREAD_READ_RESULT_MAX_BYTES / 2,
  );
  const items: Array<OrchestratorMcpThreadTimelineItem> = [];
  let bytes = 0;
  for (const input of newestFirst ? inputs.toReversed() : inputs) {
    const item = timelineItem(input);
    bytes += jsonBytes(item) + (items.length === 0 ? 0 : 1);
    if (bytes <= budget) {
      items.push(item);
      continue;
    }
    if (items.length === 0) items.push(timelineItemWithin(input, budget));
    break;
  }
  return newestFirst
    ? { items: items.toReversed(), start: inputs.length - items.length }
    : { items, start: 0 };
}

// Each page reads at most this many members, plus the first member of the next page.
const WAVE_PAGE_MAX_MEMBERS = 8;
const WAVE_EXCERPT_BYTES = 1_500;
const WAVE_LABEL_BYTES = 96;
// A shorter excerpt than this drops the member's other detail before cutting the summary further.
const WAVE_MIN_EXCERPT_BYTES = 256;
const WAVE_EXCERPT_MARKER = "...";
const WAVE_PAGE_NEXT_PAGE =
  "More members remain: call task_status({ waveId, cursor: nextCursor }).";
const WAVE_PAGE_NEXT_TRUNCATED =
  "Members with summaryTruncated show excerpts and may omit detail such as structuredResult; read one in full with task_status({ taskId }).";
const wavePageUnlisted = (seatIndex: number) =>
  `Seat ${seatIndex} has a task ID too long for any page, so its task is not listed.`;

type WaveStatusMember = OrchestratorMcpWaveStatusResult["members"][number];

/** Bytes `value` adds to a tool result, which carries it as structuredContent and again as JSON text. */
const toolResultBytes = (value: unknown) => {
  const json = JSON.stringify(value);
  return Buffer.byteLength(json, "utf8") + Buffer.byteLength(JSON.stringify(json), "utf8") - 2;
};

/** The whole `CallToolResult` an MCP client receives for `result`. */
export const callToolResultBytes = (result: unknown) =>
  jsonBytes({
    isError: false,
    structuredContent: result,
    content: [{ type: "text", text: JSON.stringify(result) }],
  });

// FNV-1a keeps cursors short however long the wave ID is, while still naming one wave.
const waveIdDigest = (waveId: string) => {
  let hash = 0x811c9dc5;
  for (let index = 0; index < waveId.length; index++) {
    hash = Math.imul(hash ^ waveId.charCodeAt(index), 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
};

const encodeWaveCursor = (waveId: string, seatIndex: number) =>
  `${seatIndex}.${waveIdDigest(waveId)}`;

/** The seat index a cursor resumes at, or undefined unless it was issued for this wave. */
function decodeWaveCursor(cursor: string, waveId: string): number | undefined {
  const match = /^(0|[1-9][0-9]{0,5})\.([0-9a-f]{8})$/u.exec(cursor);
  return match === null || match[2] !== waveIdDigest(waveId) ? undefined : Number(match[1]);
}

const waveExcerpt = (text: string | null) =>
  text === null ? null : truncateUtf8Head(text, WAVE_EXCERPT_BYTES, WAVE_EXCERPT_MARKER);

/** The member's summary cut to the longest excerpt `shape` keeps within `maxBytes`, if any. */
function longestSummaryWithin(
  summary: string | null,
  shape: (text: string | null) => WaveStatusMember,
  maxBytes: number,
  minBytes: number,
): WaveStatusMember | undefined {
  if (toolResultBytes(shape(null)) > maxBytes) return undefined;
  if (summary === null) return shape(null);
  const cut = (length: number) => truncateUtf8Head(summary, length, WAVE_EXCERPT_MARKER);
  const bytes = longestFitting(
    minBytes,
    Buffer.byteLength(summary, "utf8"),
    (length) => toolResultBytes(shape(cut(length))) <= maxBytes,
  );
  return bytes >= minBytes ? shape(cut(bytes)) : undefined;
}

/**
 * The member cut to excerpts, then shrunk until it adds at most `maxBytes` to the tool result:
 * first the repeated terminal summary, then the summary, then optional detail. It always keeps
 * the task handle task_status({ taskId }) reads.
 */
function waveMemberWithin(entry: WaveStatusMember, maxBytes: number): WaveStatusMember {
  const label = entry.label === null ? null : truncateUtf8Head(entry.label, WAVE_LABEL_BYTES, "…");
  const member = { ...entry, label };
  const { task } = member;
  if (task === null || !("childThreadId" in task)) return member;
  const summary = waveExcerpt(task.summary);
  const latestTerminalSummary = waveExcerpt(task.latestTerminalSummary);
  const partialSummary = task.pause === undefined ? null : waveExcerpt(task.pause.partialSummary);
  const structuredFits =
    task.structuredResult === undefined || jsonBytes(task.structuredResult) <= WAVE_EXCERPT_BYTES;
  const { structuredResult, pause, ...rest } = task;
  const excerpted = {
    ...rest,
    ...(structuredFits && structuredResult !== undefined ? { structuredResult } : {}),
    ...(pause === undefined ? {} : { pause: { ...pause, partialSummary } }),
    summary,
    latestTerminalSummary,
  };
  const cut =
    label !== entry.label ||
    !structuredFits ||
    summary !== task.summary ||
    latestTerminalSummary !== task.latestTerminalSummary ||
    partialSummary !== (task.pause?.partialSummary ?? null);
  const full = { ...member, task: cut ? { ...excerpted, summaryTruncated: true } : excerpted };
  if (toolResultBytes(full) <= maxBytes) return full;
  const trimmed = { ...excerpted, latestTerminalSummary: null, summaryTruncated: true };
  const shorter = longestSummaryWithin(
    summary,
    (text) => ({ ...member, task: { ...trimmed, summary: text } }),
    maxBytes,
    WAVE_MIN_EXCERPT_BYTES,
  );
  if (shorter !== undefined) return shorter;
  const {
    structuredResult: _structuredResult,
    telemetry: _telemetry,
    workspace: _workspace,
    pause: _pause,
    warnings: _warnings,
    options: _options,
    ...core
  } = trimmed;
  const bare = (text: string | null) => ({ ...member, task: { ...core, summary: text } });
  const reduced = longestSummaryWithin(summary, bare, maxBytes, 1);
  if (reduced !== undefined) return reduced;
  if (toolResultBytes(bare(null)) <= maxBytes) return bare(null);
  const { link: _link, remoteChild: _remoteChild, ...minimal } = bare(null).task;
  const smallest = { ...member, task: minimal };
  if (toolResultBytes(smallest) <= maxBytes) return smallest;
  const handle = {
    ...member,
    task: { taskId: task.taskId, status: task.status, summaryTruncated: true as const },
  };
  if (toolResultBytes(handle) <= maxBytes) return handle;
  const unlabeled = { ...handle, label: null };
  return toolResultBytes(unlabeled) <= maxBytes ? unlabeled : { ...unlabeled, task: null };
}

const waveCounts = (statuses: ReadonlyArray<WaveStatusMember["status"]>) => {
  const counts = {
    total: statuses.length,
    pending: 0,
    completed: 0,
    failed: 0,
    cancelled: 0,
    interrupted: 0,
    skipped: 0,
  };
  for (const status of statuses) {
    if (
      status === "completed" ||
      status === "failed" ||
      status === "cancelled" ||
      status === "interrupted" ||
      status === "skipped"
    ) {
      counts[status] += 1;
    } else {
      counts.pending += 1;
    }
  }
  return counts;
};

const secretWaiterKey = (threadId: ThreadId, runId: RunId, turnItemId: TurnItemId) =>
  JSON.stringify([threadId, runId, turnItemId]);

type SecretAnswer = {
  readonly status: "saved" | "declined" | "cancelled" | "timed_out";
  readonly delivery?: "file" | undefined;
};

const secretFieldsKey = (fields: OrchestratorMcpRequestSecretInput["fields"]) =>
  JSON.stringify(
    fields?.map(({ name, label, placeholder, secret }) => [name, label, placeholder, secret]),
  );

const make = Effect.gen(function* () {
  const random = yield* SecureRandom.SecureRandom;
  // Optional: MCP-only harnesses run without an outbox, and then never shorten a wait.
  const outbox = Option.getOrUndefined(yield* Effect.serviceOption(EffectOutbox.EffectOutboxV2));
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const activity = yield* SubagentActivityHub;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const providerAdapters = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
  const projects = yield* ProjectService.ProjectService;
  const threadLaunch = yield* ThreadLaunchService.ThreadLaunchService;
  const gitDriver = yield* GitVcsDriver.GitVcsDriver;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const projectFiles = yield* ProjectFileLoader.make.pipe(
    Effect.provide([NodeFileSystem.layer, NodePath.layer]),
  );
  const rostersFor = Effect.fn("OrchestratorMcpService.rostersFor")(function* (
    projectId: ProjectId,
    currentSettings?: ReadonlyArray<import("@hobotnica/contracts").TeamRoster>,
  ) {
    const local =
      currentSettings ??
      (yield* serverSettings.getSettings.pipe(
        Effect.mapError(() => failure("orchestration_error", "Unable to read server settings.")),
      )).teamRosters;
    const project = yield* projects
      .getById(projectId)
      .pipe(Effect.orElseSucceed(() => Option.none()));
    const projectFile = Option.isSome(project)
      ? Option.getOrUndefined(yield* projectFiles.load(project.value.workspaceRoot))
      : undefined;
    return resolveRosters(local, projectFile?.teamRosters ?? []);
  });

  const requireProject = (projectId: ProjectId) =>
    projects.getById(projectId).pipe(
      Effect.mapError((error) =>
        failure("orchestration_error", `Unable to read project ${projectId}: ${error.message}`),
      ),
      Effect.flatMap(
        Option.match({
          onNone: () =>
            Effect.fail(failure("invalid_request", `Project ${projectId} was not found.`)),
          onSome: Effect.succeed,
        }),
      ),
    );

  const secretRequests = yield* SecretRequests.SecretRequests;
  const secretWaitScope = yield* Effect.scope;
  const secretWaitLock = yield* Semaphore.make(1);
  const secretWaiters = new Map<
    string,
    {
      readonly nodeId: NodeId;
      readonly fieldsKey: string | undefined;
      readonly delivery: "file" | "secretRef";
      readonly deadline: number;
      readonly done: Deferred.Deferred<SecretAnswer, OrchestratorMcpFailure>;
      watcher?: Fiber.Fiber<void>;
      waiters: number;
      finished: boolean;
    }
  >();

  const requireCapability = (scope: McpInvocationScope) =>
    scope.capabilities.has("orchestration")
      ? Effect.void
      : Effect.fail(
          failure(
            "capability_denied",
            "This MCP credential does not grant orchestration capabilities.",
          ),
        );

  const loadThreadRecords = <K extends ProjectionRecordField>(
    threadId: ThreadId,
    fields: ReadonlyArray<K>,
    filter?: ProjectionRecordFilter,
  ) =>
    threadManagement
      .getThreadRecords(threadId, fields, filter)
      .pipe(
        Effect.mapError((error) =>
          failure(
            "orchestration_error",
            `Unable to read thread ${threadId}: ${errorMessage(error)}`,
          ),
        ),
      );

  // Runs on every MCP call, and long threads hold thousands of records; callers need only active runs.
  const loadCallerRecords = <K extends "runs">(threadId: ThreadId, fields: ReadonlyArray<K>) =>
    loadThreadRecords(threadId, fields, {
      runStatuses: ThreadManagementService.ACTIVE_RUN_STATUSES,
    });

  // A dispatcher thread holds thousands of tasks, each with its full prompt; read only the ones named.
  const loadTasks = (threadId: ThreadId, taskIds: ReadonlyArray<NodeId>) =>
    threadManagement.getThreadRecords(threadId, ["subagents"], { subagentIds: taskIds }).pipe(
      Effect.map(({ subagents }) => subagents),
      Effect.mapError((error) =>
        failure("orchestration_error", `Unable to read thread ${threadId}: ${errorMessage(error)}`),
      ),
    );

  const loadCaller = Effect.fn("OrchestratorMcpService.loadCaller")(function* <K extends "runs">(
    scope: McpInvocationScope,
    fields: ReadonlyArray<K>,
  ) {
    yield* requireCapability(scope);
    if (scope.thread === undefined) {
      return {
        parent: undefined,
        limits: clientModeCeiling(scope.client),
      } as const;
    }
    const parent = yield* loadCallerRecords(scope.thread.threadId, fields);
    return {
      parent,
      limits: {
        runtimeMode: parent.thread.runtimeMode,
        interactionMode: parent.thread.interactionMode,
      },
    } as const;
  });

  const loadThreadCaller = Effect.fn("OrchestratorMcpService.loadThreadCaller")(function* (
    scope: McpInvocationScope,
    operation: string,
  ) {
    yield* requireCapability(scope);
    const threadScope = yield* requireThreadScope(scope, operation);
    const parent = yield* loadCallerRecords(threadScope.thread.threadId, ["runs"]);
    return { scope: threadScope, parent } as const;
  });

  const resolveProjectTarget = (
    parent: Pick<OrchestrationV2ThreadProjection, "thread"> | undefined,
    projectId: ProjectId | undefined,
    missingMessage = "Pass projectId: this MCP client is not running inside a Hobotnica thread.",
  ) =>
    projectId !== undefined
      ? Effect.succeed(projectId)
      : parent !== undefined
        ? Effect.succeed(parent.thread.projectId)
        : Effect.fail(failure("target_required", missingMessage));

  const loadTargetThread = Effect.fn("OrchestratorMcpService.loadTargetThread")(function* (
    scope: McpInvocationScope,
    threadId: ThreadId,
  ) {
    const shell = yield* threadManagement
      .getThreadShell(threadId)
      .pipe(Effect.mapError(threadManagementFailure));
    if (shell === null || shell.deletedAt !== null) {
      return yield* threadNotFound(
        threadManagement,
        scope,
        threadId,
        `Thread ${threadId} was not found.`,
      );
    }
    // Keeps legacy import and project validation; callers read only the thread row.
    return yield* threadManagement
      .getProjectThreadRecords({ projectId: shell.projectId, threadId }, [])
      .pipe(Effect.mapError(threadManagementFailure));
  });

  const loadScopedThread = Effect.fn("OrchestratorMcpService.loadScopedThread")(function* <
    K extends "runs",
  >(scope: McpInvocationScope, threadId: ThreadId, callerFields: ReadonlyArray<K>) {
    const caller = yield* loadCaller(scope, callerFields);
    // Only the thread row: the caller's own record holds just its active runs.
    const target: Pick<OrchestrationV2ThreadProjection, "thread"> =
      caller.parent !== undefined && threadId === caller.parent.thread.id
        ? caller.parent
        : yield* loadTargetThread(scope, threadId);
    return { ...caller, target } as const;
  });

  /** Cross-thread writes require a live caller run; stale session credentials cannot authorize them. */
  const assertLiveCallerForOtherThread = (
    scope: McpInvocationScope,
    parent: Pick<OrchestrationV2ThreadProjection, "thread" | "runs"> | undefined,
    target: Pick<OrchestrationV2ThreadProjection, "thread">,
  ) =>
    parent === undefined || target.thread.id === parent.thread.id
      ? Effect.void
      : assertLiveCaller(scope, parent);

  const assertLiveCaller = (
    scope: McpInvocationScope,
    parent: Pick<OrchestrationV2ThreadProjection, "thread" | "runs">,
  ) => {
    const notActive = failure(
      "parent_not_active",
      "The calling provider no longer owns an active thread run.",
    );
    const activeRun = ThreadManagementService.latestActiveRun(parent);
    if (parent.thread.archivedAt === null && activeRun === undefined) {
      // Decide from this one fresh snapshot: a run may have started since `parent` was read.
      return threadManagement.getThreadShell(parent.thread.id).pipe(
        Effect.mapError(threadManagementFailure),
        Effect.flatMap((shell) =>
          isLiveCallerShell(shell, scope.thread?.providerInstanceId)
            ? Effect.void
            : Effect.fail(notActive),
        ),
      );
    }
    return parent.thread.archivedAt !== null ||
      activeRun === undefined ||
      activeRun.providerInstanceId !== scope.thread?.providerInstanceId
      ? Effect.fail(notActive)
      : Effect.void;
  };

  // A background subagent keeps calling tools after the run that started it settles. Its
  // delegations join that latest run, whose completion cohort wakes the thread once they finish.
  const backgroundSubagentRun = Effect.fn("OrchestratorMcpService.backgroundSubagentRun")(
    function* (scope: McpInvocationScope, threadId: ThreadId) {
      const shell = yield* threadManagement
        .getThreadShell(threadId)
        .pipe(Effect.mapError(threadManagementFailure));
      if (
        shell?.activeRunId !== null ||
        shell.latestRunId === null ||
        !isLiveCallerShell(shell, scope.thread?.providerInstanceId)
      ) {
        return undefined;
      }
      const { runs } = yield* loadThreadRecords(threadId, ["runs"], {
        runIds: [shell.latestRunId],
      });
      return runs[0];
    },
  );

  const loadReadableThread = Effect.fn("OrchestratorMcpService.loadReadableThread")(function* (
    scope: McpInvocationScope,
    threadId: ThreadId,
    runLimit: number,
  ) {
    const { parent } = yield* loadCaller(scope, []);
    let shell = yield* threadManagement
      .getThreadShell(threadId)
      .pipe(Effect.mapError(threadManagementFailure));
    if (shell === null) {
      for (const candidate of delegatedThreadReadCandidates(threadId, scope.environmentId)) {
        shell = yield* threadManagement
          .getThreadShell(candidate)
          .pipe(Effect.mapError(threadManagementFailure));
        if (shell !== null) break;
      }
    }
    if (shell?.deletedAt != null) {
      return yield* failure("thread_not_found", `Thread ${threadId} is no longer available.`);
    }
    if (shell === null) {
      return yield* threadNotFound(
        threadManagement,
        scope,
        threadId,
        `Thread ${threadId} is no longer available.`,
      );
    }
    const input = { projectId: shell.projectId, threadId: shell.id };
    // Acknowledging a caller's child-task result matches it against every run and transfer.
    if (
      parent !== undefined &&
      shell.lineage.parentThreadId === parent.thread.id &&
      shell.lineage.relationshipToParent === "subagent"
    ) {
      const target = yield* threadManagement
        .getProjectThreadRecords(
          input,
          [
            "runs",
            "providerTurns",
            "runtimeRequests",
            "contextTransfers",
            "runLedger",
            "waveRunLedgers",
          ],
          { waveLedgerLimit: THREAD_READ_WAVE_LEDGER_LIMIT },
        )
        .pipe(Effect.mapError(threadManagementFailure));
      return { parent, target, shell, threadId: shell.id, runCount: target.runs.length } as const;
    }
    // Long threads hold thousands of runs; the read shows only the recent and active ones.
    const [records, runCount] = yield* Effect.all([
      threadManagement.getProjectThreadRecords(
        input,
        ["runs", "runtimeRequests", "runLedger", "waveRunLedgers"],
        {
          latestRunLimit: runLimit,
          waveLedgerLimit: THREAD_READ_WAVE_LEDGER_LIMIT,
          runStatuses: ThreadManagementService.ACTIVE_RUN_STATUSES,
          runtimeRequestStatuses: ["pending"],
        },
      ),
      threadManagement.getRunCount(shell.id),
    ]).pipe(Effect.mapError(threadManagementFailure));
    const { providerTurns } = yield* threadManagement
      .getProjectThreadRecords(input, ["providerTurns"], {
        providerTurnAttemptIds: records.runs.flatMap((run) => run.activeAttemptId ?? []),
      })
      .pipe(Effect.mapError(threadManagementFailure));
    const target = { ...records, providerTurns, contextTransfers: [] };
    return { parent, target, shell, threadId: shell.id, runCount } as const;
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
      return busy
        .filter(({ id }) => id !== parentThreadId)
        .map(
          ({ title, id }) =>
            `Thread "${title}" (${id}) is active in this checkout. Use isolation: "worktree" to avoid concurrent edits.`,
        );
    },
  );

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
        : provider.models[0]?.slug);
    if (model === undefined) {
      return yield* failure(
        "model_unavailable",
        `Provider ${instanceId} has no model available for inheritance.`,
      );
    }
    if (requestedModel !== undefined || input.requireAvailableModel === true) {
      yield* requireAdvertisedModel(provider, model);
    }
    const advertised = advertisedModel(provider, model);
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

  const requestKey = (clientRequestId: string | undefined): Effect.Effect<string> =>
    clientRequestId === undefined ? random.uuidV4() : Effect.succeed(clientRequestId);

  const taskNotFound = Effect.fn("OrchestratorMcpService.taskNotFound")(function* (
    scope: McpThreadInvocationScope,
    taskId: NodeId,
  ): Effect.fn.Return<never, OrchestratorMcpFailure> {
    const { subagents } = yield* loadThreadRecords(scope.thread.threadId, ["subagents"], {
      omitSettledSubagents: true,
    });
    const open = subagents.filter(
      (task) =>
        task.origin === "app_owned" &&
        (task.childThreadId !== null || task.remoteChild !== undefined),
    );
    const listed = open
      .slice(0, MAX_LISTED_TASKS)
      .map((task) => (task.title ? `${task.id} (${task.title})` : task.id))
      .join(", ");
    const more =
      open.length > MAX_LISTED_TASKS ? `, and ${open.length - MAX_LISTED_TASKS} more` : "";
    return yield* failure(
      "task_not_found",
      `No delegated task with id ${taskId} exists on thread ${scope.thread.threadId}. ` +
        (open.length === 0
          ? "This thread has no open delegated tasks."
          : `Open delegated tasks on this thread: ${listed}${more}.`),
    );
  });

  const isTaskOn = (task: OrchestrationV2Subagent, threadId: ThreadId) =>
    task.threadId === threadId &&
    task.origin === "app_owned" &&
    (task.childThreadId !== null || task.remoteChild !== undefined);

  const prepareTaskRead = Effect.fn("OrchestratorMcpService.prepareTaskRead")(function* (
    scope: McpThreadInvocationScope,
    taskId: NodeId,
    waitTimedOut = false,
  ) {
    yield* requireCapability(scope);
    const threadId = scope.thread.threadId;
    const task = (yield* loadTasks(threadId, [taskId])).find(
      (candidate) => candidate.id === taskId && isTaskOn(candidate, threadId),
    );
    if (task === undefined) return yield* taskNotFound(scope, taskId);
    return yield* prepareTaskResult(scope, task, waitTimedOut);
  });

  const prepareTaskResult = Effect.fn("OrchestratorMcpService.prepareTaskResult")(function* (
    scope: McpThreadInvocationScope,
    task: OrchestrationV2Subagent,
    waitTimedOut = false,
  ) {
    if (task.childThreadId === null) {
      const response = remoteTaskResult(task, waitTimedOut);
      return {
        result: response,
        canWake: true,
        acknowledge: acknowledgeTaskResult(scope, task, response.status),
      };
    }
    const settledTask = task.result !== null || task.structuredResult !== undefined;
    const childControls = yield* threadManagement
      .getThreadRecords(
        task.childThreadId,
        [
          "runs",
          "messages",
          "contextTransfers",
          "subagents",
          "providerThreads",
          "providerTurns",
          "runtimeRequests",
          "nodes",
        ],
        // Progress reads only active or undelivered tasks under the child.
        { messageRoles: ["user"], omitSettledLeafNodes: true, omitSettledSubagents: true },
      )
      .pipe(mapThreadManagementFailure);
    const childRun = delegatedTaskRun(childControls, task);
    const progress = delegatedTaskProgress(childControls);
    const followupRuns =
      childRun?.delegatedTaskId === task.id ? delegatedTaskRuns(childControls, task.id) : undefined;
    const taskResultRun =
      followupRuns === undefined ? progress.resultRun : delegatedTaskResultRun(followupRuns);
    const taskWorkState =
      followupRuns === undefined
        ? progress.state
        : !isTerminalTaskStatus(taskStatusForRun(taskResultRun))
          ? "working"
          : delegatedTaskAwaitsWork(followupRuns, childControls)
            ? "waiting_for_children"
            : "result_available";
    const heldForRestart =
      task.workState !== "paused" &&
      !settledTask &&
      taskWorkState === "result_available" &&
      (yield* threadManagement
        .delegatedTaskResultPending(task.childThreadId, childRun?.delegatedTaskId)
        .pipe(mapThreadManagementFailure));
    const terminalCandidate =
      task.workState === "paused"
        ? undefined
        : latestTerminalResultRun(
            childControls,
            childRun,
            heldForRestart ? taskResultRun : undefined,
          );
    // Only the task's own result looks back for its report, and only among its own runs.
    const reportRuns =
      !settledTask && taskResultRun !== undefined
        ? delegatedTaskReportRuns(childControls, taskResultRun)
        : [];
    const resultRunIds = [
      ...new Set(
        [taskResultRun?.id, terminalCandidate?.id, ...reportRuns.map((run) => run.id)].filter(
          (id): id is RunId => id !== undefined,
        ),
      ),
    ];
    const resultRecords = yield* threadManagement
      .getThreadRecords(task.childThreadId, ["messages", "turnItems"], {
        messageRoles: ["assistant"],
        messageRunIds: resultRunIds,
        turnItemRunIds: resultRunIds,
        turnItemTypes: SUBAGENT_RESULT_TURN_ITEM_TYPES,
      })
      .pipe(mapThreadManagementFailure);
    // The child's end event commits before the parent's pause. Keep waiting for that pause.
    const heldForPause =
      task.workState !== "paused" &&
      !settledTask &&
      task.cancelledRunId === undefined &&
      taskWorkState === "result_available" &&
      taskResultRun !== undefined &&
      (latestRootProviderFailure(taskResultRun, resultRecords.turnItems)?.class ===
        "turn_limit_reached" ||
        isUndeliveredCapContinuationFailure(taskResultRun, task, childControls.providerTurns));
    const heldForWorkspace =
      !settledTask &&
      taskWorkState === "result_available" &&
      childControls.runs.some((run) => run.workspacePreparation?.type === "worktree");
    const terminalRun = heldForPause || heldForWorkspace ? undefined : terminalCandidate;
    const childProjection = {
      ...childControls,
      messages: [...childControls.messages, ...resultRecords.messages],
      turnItems: resultRecords.turnItems,
    };
    const resultText = (run: OrchestrationV2Run) =>
      subagentResultForRun(
        { ...childProjection, runs: run.id === taskResultRun?.id ? reportRuns : [] },
        run,
      ).text;
    const waitingForStructuredResult =
      task.structuredResult === undefined && childRun?.outputSchema !== undefined;
    const workState =
      task.workState === "paused"
        ? "paused"
        : settledTask
          ? "result_available"
          : heldForRestart ||
              heldForPause ||
              heldForWorkspace ||
              (waitingForStructuredResult && taskWorkState === "result_available")
            ? "working"
            : taskWorkState;
    const runStatus = taskStatusForRun(taskResultRun ?? childRun);
    const status =
      task.workState === "paused"
        ? "paused"
        : settledTask
          ? taskStatusForRun(
              task.status === "completed" ||
                task.status === "failed" ||
                task.status === "cancelled" ||
                task.status === "interrupted"
                ? { status: task.status }
                : childRun,
            )
          : workState === "result_available"
            ? // A cancelled task's finished turn settles it as interrupted.
              task.cancelledRunId !== undefined && runStatus === "completed"
              ? "interrupted"
              : runStatus
            : runStatus === "queued" || runStatus === "starting"
              ? runStatus
              : "running";
    const derivedResult =
      task.workState === "paused"
        ? (task.pause?.partialSummary ?? null)
        : settledTask
          ? task.result
          : taskResultRun !== undefined && isTerminalTaskStatus(status)
            ? resultText(taskResultRun)
            : null;
    const resultTransfers = childControls.contextTransfers.filter(
      (transfer) =>
        transfer.type === "subagent_result" &&
        transfer.sourceThreadId === task.childThreadId &&
        transfer.targetThreadId === scope.thread.threadId,
    );
    const resultTransferForRun = (run: OrchestrationV2Run | undefined) =>
      !canExposeTaskRunResult(run)
        ? null
        : (resultTransfers.find((transfer) => transfer.sourcePoint.runId === run.id) ??
          (run.id === childRun?.id
            ? resultTransfers.find((transfer) => transfer.sourcePoint.runId === undefined)
            : undefined) ??
          null);
    const resultTransfer = taskResultTransfer(scope.thread.threadId, childProjection, task) ?? null;
    const terminalStatus = terminalRun === undefined ? null : taskStatusForRun(terminalRun);
    const latestTerminalSummary = canExposeTaskRunResult(terminalRun)
      ? terminalRun.id === childRun?.id
        ? derivedResult
        : resultText(terminalRun)
      : null;
    const resultContextTransferId = resultTransfer?.id ?? null;
    const latestTerminalResultContextTransferId = resultTransferForRun(terminalRun)?.id ?? null;
    const executionRun =
      task.result === null
        ? (taskResultRun ?? childRun)
        : (childControls.runs.find((run) => run.id === resultTransfer?.sourcePoint.runId) ??
          childRun);
    const modelSelection = executionRun?.modelSelection ??
      childControls.thread.modelSelection ?? {
        instanceId: task.providerInstanceId,
        model: task.model,
      };
    const emptyContextFork =
      childControls.thread.contextForkSource === null ||
      childControls.contextTransfers.some(
        (transfer) =>
          transfer.mode === "delegated_portable" && transfer.error === DELEGATED_FORK_EMPTY,
      );
    const result = {
      taskId: task.id,
      ...(emptyContextFork ? { warnings: [DELEGATED_FORK_EMPTY] } : {}),
      childThreadId: task.childThreadId,
      link: formatThreadLink(
        { environmentId: scope.environmentId, threadId: task.childThreadId },
        childControls.thread.title,
      ),
      childRunId: childRun?.id ?? null,
      childNodeId: task.id,
      status,
      ...(task.cancellationReason === undefined || status !== "cancelled"
        ? {}
        : { cancellationReason: task.cancellationReason }),
      workState,
      ...(task.workState !== "paused" || task.pause === undefined ? {} : { pause: task.pause }),
      hasPendingChildRuns: hasPendingChildRuns(childProjection, childRun),
      providerInstanceId: modelSelection.instanceId,
      model: modelSelection.model,
      executedModel: runExecutedModel(childControls, executionRun),
      options: modelSelection.options ?? [],
      summary: derivedResult,
      ...(task.workspace === undefined ? {} : { workspace: task.workspace }),
      ...(task.workState === "paused" && task.pause?.partialSummaryTruncated !== undefined
        ? { summaryTruncated: task.pause.partialSummaryTruncated }
        : {}),
      ...(waitingForStructuredResult
        ? {}
        : {
            structuredResult: task.structuredResult ?? {
              status: "not_requested",
              sourceRunId: null,
            },
          }),
      resultContextTransferId,
      latestTerminalRunId: terminalRun?.id ?? null,
      latestTerminalStatus:
        task.cancellationReason === "execution_timeout" && status === "cancelled"
          ? "cancelled"
          : terminalStatus !== null && isTerminalTaskStatus(terminalStatus)
            ? terminalStatus
            : null,
      latestTerminalSummary: latestTerminalSummary === derivedResult ? null : latestTerminalSummary,
      latestTerminalResultContextTransferId:
        latestTerminalResultContextTransferId === resultContextTransferId
          ? null
          : latestTerminalResultContextTransferId,
      hasPendingQuestion:
        !isTerminalTaskStatus(status) &&
        childControls.runtimeRequests.some(
          (request) =>
            request.kind === "user_input" &&
            request.status === "pending" &&
            request.responseCapability.type === "live",
        ),
      pendingApproval:
        isTerminalTaskStatus(status) || task.completionDelivery?.state === "disposed"
          ? null
          : pendingTaskApproval(childControls, task.id, childRun),
      waitTimedOut,
    } satisfies OrchestratorMcpDelegateTaskResult;
    return {
      result,
      canWake: task.completionDelivery?.state !== "disposed",
      acknowledge: acknowledgeTaskResult(scope, task, status),
    };
  });

  const acknowledgeTaskResult = (
    scope: McpThreadInvocationScope,
    task: OrchestrationV2Subagent,
    status: OrchestratorMcpDelegateTaskResult["status"],
  ) =>
    !isTerminalTaskStatus(status) ||
    task.completionWake === "group_barrier" ||
    task.completionDelivery?.state === "acknowledged" ||
    task.completionDelivery?.state === "disposed"
      ? () => Effect.void
      : Effect.fn("OrchestratorMcpService.acknowledgeTaskResult")(function* (
          operation = "task-status-acknowledge",
          restore: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R> = (effect) =>
            effect,
        ) {
          const command = yield* restore(
            Effect.gen(function* () {
              const parentProjection = yield* loadCallerRecords(scope.thread.threadId, ["runs"]);
              const observingRun = ThreadManagementService.latestActiveRun({
                runs: parentProjection.runs.filter(
                  (run) => run.providerInstanceId === scope.thread.providerInstanceId,
                ),
              });
              return {
                type: "delegated_task.completion-delivery.acknowledge",
                commandId: stableCommandId({
                  scope,
                  requestKey: yield* requestKey(undefined),
                  operation,
                }),
                parentThreadId: scope.thread.threadId,
                taskId: task.id,
                observedByRunId: observingRun?.id ?? null,
              } as const;
            }),
          );
          yield* threadManagement
            .dispatch(command)
            .pipe(
              Effect.mapError((error) =>
                failure(
                  "orchestration_error",
                  `Unable to acknowledge delegated task ${task.id}: ${errorMessage(error)}`,
                ),
              ),
            );
        });

  const taskResponse = (
    prepared: Effect.Success<ReturnType<typeof prepareTaskRead>>,
    wakes: boolean,
  ): OrchestratorMcpDelegateTaskResult =>
    wakes &&
    prepared.canWake &&
    !endsTaskWait(prepared.result) &&
    prepared.result.childThreadId !== null
      ? { ...prepared.result, next: ORCHESTRATOR_MCP_RUNNING_TASK_NEXT }
      : prepared.result;

  const readTask = Effect.fn("OrchestratorMcpService.readTask")(function* (
    scope: McpThreadInvocationScope,
    taskId: NodeId,
    waitTimedOut = false,
    acknowledgeTerminal = false,
    acknowledgementOperation?: string,
  ) {
    const prepared = yield* prepareTaskRead(scope, taskId, waitTimedOut);
    if (acknowledgeTerminal) yield* prepared.acknowledge(acknowledgementOperation);
    return taskResponse(prepared, true);
  });

  const getWave = (threadId: ThreadId, waveId: string) =>
    threadManagement.getWave(threadId, waveId).pipe(Effect.mapError(threadManagementFailure));

  const waveNotFound = (waveId: string) =>
    failure("task_not_found", `No accessible wave with id ${waveId}.`);

  const synthesisWave = Effect.fn("OrchestratorMcpService.synthesisWave")(function* (
    scope: McpThreadInvocationScope,
    requestedWaveId?: string,
  ) {
    const child = yield* loadThreadRecords(scope.thread.threadId, []);
    const { lineage } = child.thread;
    if (lineage?.relationshipToParent !== "subagent" || lineage.parentThreadId === null)
      return undefined;
    const parentId = lineage.parentThreadId;
    const { subagents } = yield* loadThreadRecords(parentId, ["subagents"], {
      subagentChildThreadIds: [scope.thread.threadId],
    });
    for (const task of subagents) {
      if (
        !isTaskOn(task, parentId) ||
        task.childThreadId !== scope.thread.threadId ||
        task.waveId === undefined ||
        (requestedWaveId !== undefined && task.waveId !== requestedWaveId)
      )
        continue;
      const recorded = yield* getWave(parentId, task.waveId);
      if (recorded === undefined) continue;
      const { wave, members } = recorded;
      if (
        members.some(
          (member) =>
            isSynthesisSeat(wave, member.seat_index) &&
            member.task_id === task.id &&
            member.thread_id === scope.thread.threadId,
        )
      ) {
        return {
          wave,
          members: members.filter(
            (member) =>
              !isSynthesisSeat(wave, member.seat_index) &&
              isTerminalDelegatedTaskStatus(member.status),
          ),
        };
      }
    }
    return undefined;
  });

  const withTelemetry = Effect.fn("OrchestratorMcpService.withTelemetry")(function* (
    result: OrchestratorMcpDelegateTaskResult,
    parentId: ThreadId,
  ) {
    if (
      result.childThreadId === null ||
      (result.status !== "starting" && result.status !== "running")
    )
      return result;
    const overlay = yield* activity.getOverlayForThread(parentId);
    const live = overlay.get(result.childThreadId);
    if (
      live?.origin !== "app_owned" ||
      live.owningThreadId !== parentId ||
      live.childThreadId !== result.childThreadId ||
      live.subagentId !== result.taskId
    )
      return result;
    const {
      phase,
      activeToolName,
      currentActivityLabel,
      toolCallCount,
      lastTurnActivityAtMs,
      planProgress,
      tokenUsage,
      workingSet,
      failureClass,
    } = live;
    return {
      ...result,
      telemetry: {
        phase,
        activeToolName,
        currentActivityLabel,
        toolCallCount,
        ...(lastTurnActivityAtMs === undefined ? {} : { lastTurnActivityAtMs }),
        planProgress,
        tokenUsage,
        workingSet: [
          ...new Set(
            workingSet
              .toReversed()
              .flatMap(({ path, op }) =>
                op === "read" || op === "edit" || op === "write" ? [path] : [],
              ),
          ),
        ].slice(0, 8),
        failureClass,
        pendingApproval: result.pendingApproval,
      },
    };
  });

  const settledSiblingResult = (
    scope: McpThreadInvocationScope,
    task: OrchestrationV2Subagent,
  ): OrchestratorMcpDelegateTaskResult | null => {
    if (task.childThreadId === null || !isTerminalDelegatedTaskStatus(task.status)) return null;
    // The parent's recorded result is shared with synthesis, never later turns in the sibling thread.
    return {
      taskId: task.id,
      childThreadId: task.childThreadId,
      link: formatThreadLink(
        { environmentId: scope.environmentId, threadId: task.childThreadId },
        task.title ?? undefined,
      ),
      childRunId: null,
      childNodeId: task.id,
      status: task.status,
      ...(task.cancellationReason === undefined
        ? {}
        : { cancellationReason: task.cancellationReason }),
      workState: "result_available",
      hasPendingChildRuns: false,
      providerInstanceId: task.providerInstanceId,
      model: task.model,
      executedModel: task.executedModel ?? null,
      summary: task.result,
      ...(task.workspace === undefined ? {} : { workspace: task.workspace }),
      structuredResult: task.structuredResult ?? { status: "not_requested", sourceRunId: null },
      resultContextTransferId: null,
      latestTerminalRunId: null,
      latestTerminalStatus: task.status,
      latestTerminalSummary: null,
      latestTerminalResultContextTransferId: null,
      hasPendingQuestion: false,
      pendingApproval: null,
      waitTimedOut: false,
    };
  };

  const inspectTask = Effect.fn("OrchestratorMcpService.inspectTask")(function* (
    scope: McpThreadInvocationScope,
    taskId: NodeId,
    own: ReadonlyArray<OrchestrationV2Subagent>,
    acknowledge: boolean,
    siblings?: Effect.Success<ReturnType<typeof synthesisWave>>,
  ) {
    const owner = scope.thread.threadId;
    const ownTask = own.find((task) => task.id === taskId && isTaskOn(task, owner));
    if (ownTask !== undefined) {
      const prepared = yield* prepareTaskResult(scope, ownTask);
      if (acknowledge) yield* prepared.acknowledge();
      return yield* withTelemetry(taskResponse(prepared, true), owner);
    }
    const member = siblings?.members.find((member) => member.task_id === taskId);
    if (siblings !== undefined && member !== undefined) {
      const parentId = siblings.wave.thread_id;
      const sibling = (yield* loadTasks(parentId, [taskId])).find(
        (task) =>
          task.id === taskId &&
          isTaskOn(task, parentId) &&
          task.waveId === siblings.wave.wave_id &&
          task.childThreadId === member.thread_id,
      );
      const result = sibling === undefined ? null : settledSiblingResult(scope, sibling);
      if (result !== null) return result;
    }
    return yield* taskNotFound(scope, taskId);
  });

  const inspectWave = Effect.fn("OrchestratorMcpService.inspectWave")(function* (
    scope: McpThreadInvocationScope,
    waveId: string,
    cursor: string | undefined,
  ) {
    const owned = yield* getWave(scope.thread.threadId, waveId);
    const recorded = owned ?? (yield* synthesisWave(scope, waveId));
    if (recorded === undefined) return yield* waveNotFound(waveId);
    const { wave } = recorded;
    const start = cursor === undefined ? 0 : decodeWaveCursor(cursor, waveId);
    // Checked before purged seats drop out, so an issued cursor stays valid after a deletion.
    const last = recorded.members.at(-1)?.seat_index;
    if (start === undefined || (cursor !== undefined && (last === undefined || start > last))) {
      return yield* failure(
        "invalid_request",
        `The cursor does not belong to wave ${waveId}. Omit cursor to read its first page.`,
      );
    }
    // A deleted child clears its member's thread; it leaves the wave's pages and counts.
    const members = recorded.members.filter(
      (member) => member.task_id === null || member.thread_id !== null,
    );
    const remaining = members.filter((member) => member.seat_index >= start);
    const envelope = {
      waveId,
      status: wave.status,
      counts: waveCounts(members.map((member) => member.status)),
    };
    let used = callToolResultBytes({
      ...envelope,
      nextCursor: encodeWaveCursor(waveId, wave.total_members),
      next: `${WAVE_PAGE_NEXT_PAGE} ${WAVE_PAGE_NEXT_TRUNCATED} ${wavePageUnlisted(wave.total_members)}`,
      members: [],
    });
    const entries: Array<WaveStatusMember> = [];
    let unlisted: number | undefined;
    for (const member of remaining.slice(0, WAVE_PAGE_MAX_MEMBERS)) {
      const [task] =
        member.task_id === null
          ? []
          : (yield* loadTasks(wave.thread_id, [member.task_id])).filter(
              (task) =>
                task.id === member.task_id &&
                isTaskOn(task, wave.thread_id) &&
                task.waveId === waveId &&
                task.childThreadId === member.thread_id,
            );
      const budget = THREAD_READ_RESULT_MAX_BYTES - used - 2;
      const entry = waveMemberWithin(
        {
          seatIndex: member.seat_index,
          label: member.label,
          synthesis: isSynthesisSeat(wave, member.seat_index),
          status: member.status,
          task:
            task === undefined
              ? null
              : owned === undefined
                ? settledSiblingResult(scope, task)
                : yield* withTelemetry(
                    (yield* prepareTaskResult(scope, task)).result,
                    wave.thread_id,
                  ),
        },
        // Later members join only whole; one that needs cutting starts the next page.
        entries.length === 0 ? budget : Number.POSITIVE_INFINITY,
      );
      const bytes = toolResultBytes(entry) + 2;
      if (entries.length > 0 && bytes > budget) break;
      if (task !== undefined && entry.task === null) unlisted = member.seat_index;
      entries.push(entry);
      used += bytes;
    }
    const following = remaining[entries.length];
    const nextCursor =
      following === undefined ? null : encodeWaveCursor(waveId, following.seat_index);
    const truncated = entries.some(
      (entry) => entry.task !== null && entry.task.summaryTruncated === true,
    );
    const next = [
      ...(nextCursor === null ? [] : [WAVE_PAGE_NEXT_PAGE]),
      ...(truncated ? [WAVE_PAGE_NEXT_TRUNCATED] : []),
      ...(unlisted === undefined ? [] : [wavePageUnlisted(unlisted)]),
    ].join(" ");
    return {
      ...envelope,
      nextCursor,
      ...(next === "" ? {} : { next }),
      members: entries,
    } satisfies OrchestratorMcpWaveStatusResult;
  });

  const inspectTasks = Effect.fn("OrchestratorMcpService.inspectTasks")(function* (
    scope: McpThreadInvocationScope,
    taskIds: ReadonlyArray<NodeId>,
    acknowledge: boolean,
  ) {
    const owner = scope.thread.threadId;
    const tasks = yield* loadTasks(owner, taskIds);
    const missing = taskIds.some(
      (id) => !tasks.some((task) => task.id === id && isTaskOn(task, owner)),
    );
    const siblings = missing ? yield* synthesisWave(scope) : undefined;
    return yield* Effect.forEach(taskIds, (id) =>
      inspectTask(scope, id, tasks, acknowledge, siblings),
    );
  });

  function taskStatus(
    scope: McpInvocationScope,
    input: { readonly taskId: NodeId; readonly taskIds?: never; readonly waveId?: never },
  ): Effect.Effect<OrchestratorMcpDelegateTaskResult, OrchestratorMcpFailure>;
  function taskStatus(
    scope: McpInvocationScope,
    input: OrchestratorMcpTaskStatusInput,
  ): Effect.Effect<OrchestratorMcpTaskStatusResult, OrchestratorMcpFailure>;
  function taskStatus(
    callerScope: McpInvocationScope,
    input: OrchestratorMcpTaskStatusInput,
  ): Effect.Effect<OrchestratorMcpTaskStatusResult, OrchestratorMcpFailure> {
    return inspectTaskSelection(callerScope, input);
  }

  const inspectTaskSelection = Effect.fn("OrchestratorMcpService.taskStatus")(function* (
    callerScope: McpInvocationScope,
    input: OrchestratorMcpTaskStatusInput,
  ) {
    const scope = yield* requireThreadScope(callerScope, "task_status");
    yield* requireCapability(scope);
    if (input.cursor !== undefined && input.waveId === undefined) {
      return yield* failure("invalid_request", "Pass cursor only with waveId.");
    }
    if (!isTaskStatusInput(input)) {
      return yield* failure(
        "invalid_request",
        "Pass exactly one of taskId, taskIds (1 to 20), or waveId.",
      );
    }
    if (input.waveId !== undefined) return yield* inspectWave(scope, input.waveId, input.cursor);
    if (input.taskIds !== undefined) {
      return { tasks: yield* inspectTasks(scope, input.taskIds, false) };
    }
    return (yield* inspectTasks(scope, [input.taskId!], true))[0]!;
  });

  /**
   * Blocks for `mode=wait`. A wait that ends without a terminal result, including an
   * interrupted tools/call, upgrades the wake so a later result still reaches the parent.
   */
  const awaitTask = Effect.fn("OrchestratorMcpService.awaitTask")(function* (
    scope: McpThreadInvocationScope,
    taskId: NodeId,
    wakePolicyRequestKey: string,
    requestedTimeoutMs: number | undefined,
    groupBarrier: boolean,
    restore: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R> = (effect) =>
      effect,
    skipWait = false,
  ): Effect.fn.Return<OrchestratorMcpDelegateTaskResult, OrchestratorMcpFailure> {
    const timeoutMs = Math.min(
      MAX_WAIT_TIMEOUT_MS,
      Math.max(1, requestedTimeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS),
    );
    const upgradeWake = (observedPauseRunId?: RunId, releasePauseObservation = false) =>
      groupBarrier
        ? Effect.succeed(true)
        : threadManagement
            .dispatch({
              type: "delegated_task.wake-policy",
              commandId: stableCommandId({
                scope,
                requestKey:
                  observedPauseRunId === undefined
                    ? wakePolicyRequestKey
                    : `${wakePolicyRequestKey}:${observedPauseRunId}`,
                operation: releasePauseObservation
                  ? "release-task-pause-observation"
                  : "delegate-task-wake-policy",
              }),
              parentThreadId: scope.thread.threadId,
              taskId,
              completionWake: "always",
              ...(observedPauseRunId === undefined ? {} : { observedPauseRunId }),
              ...(releasePauseObservation ? { releasePauseObservation } : {}),
            })
            .pipe(
              Effect.as(true),
              Effect.catch((error) =>
                Effect.gen(function* () {
                  if (error._tag === "OrchestratorCommandPreviouslyRejectedError") {
                    const [task] = yield* loadTasks(scope.thread.threadId, [taskId]).pipe(
                      Effect.orElseSucceed(() => []),
                    );
                    if (
                      task?.id === taskId &&
                      task.origin === "app_owned" &&
                      task.threadId === scope.thread.threadId &&
                      (task.childThreadId !== null || task.remoteChild !== undefined) &&
                      task.completionWake === "always" &&
                      (observedPauseRunId === undefined ||
                        (task.observedPauseRunId === observedPauseRunId) !==
                          releasePauseObservation)
                    )
                      return true;
                  }
                  yield* Effect.logWarning("orchestrator-mcp.delegate-task.wake-policy-failed", {
                    taskId,
                    outcome:
                      error._tag === "OrchestratorCommandPreviouslyRejectedError"
                        ? "previously_rejected"
                        : "dispatch_failed",
                    error,
                  });
                  return false;
                }),
              ),
              Effect.catchCause((cause) =>
                Effect.logWarning("orchestrator-mcp.delegate-task.wake-policy-failed", {
                  taskId,
                  outcome: "defect",
                  cause,
                }).pipe(Effect.as(false)),
              ),
            );
    let observedPauseRunId: RunId | undefined;
    return yield* Effect.gen(function* () {
      const waited = skipWait
        ? Option.none()
        : yield* restore(waitForTask(scope, taskId, timeoutMs));
      const prepared = Option.isSome(waited)
        ? waited.value
        : yield* restore(prepareTaskRead(scope, taskId, true));
      // Check cancellation after the wait and before committing delivery outside its timeout.
      yield* restore(Effect.void);
      yield* prepared.acknowledge(undefined, restore);
      if (isTerminalTaskStatus(prepared.result.status)) return prepared.result;
      const pause = Option.isSome(waited) ? prepared.result.pause : undefined;
      observedPauseRunId = pause?.occurrenceRunId ?? pause?.sourceRunId;
      const wakes = yield* upgradeWake(observedPauseRunId);
      yield* restore(Effect.void);
      return taskResponse(prepared, wakes);
    }).pipe(
      Effect.onError(() =>
        Effect.asVoid(upgradeWake(observedPauseRunId, observedPauseRunId !== undefined)),
      ),
    );
  });

  // A linked environment's follower records the result on the parent task row.
  const remoteTaskResult = (
    task: OrchestrationV2Subagent,
    waitTimedOut: boolean,
  ): OrchestratorMcpDelegateTaskResult => {
    const status: OrchestratorMcpDelegateTaskResult["status"] =
      task.result === null
        ? "running"
        : task.status === "completed" ||
            task.status === "failed" ||
            task.status === "cancelled" ||
            task.status === "interrupted"
          ? task.status
          : "completed";
    const terminal = isTerminalTaskStatus(status);
    return {
      taskId: task.id,
      childThreadId: null,
      ...(task.remoteChild === undefined
        ? {}
        : {
            remoteChild: task.remoteChild,
            link: formatThreadLink(task.remoteChild, task.remoteChild.title),
          }),
      childRunId: null,
      childNodeId: task.id,
      status,
      workState: terminal ? "result_available" : "working",
      hasPendingChildRuns: false,
      providerInstanceId: task.providerInstanceId,
      model: task.model,
      executedModel: task.executedModel ?? null,
      summary: task.result,
      structuredResult: { status: "not_requested", sourceRunId: null },
      resultContextTransferId: null,
      latestTerminalRunId: null,
      latestTerminalStatus: terminal
        ? (status as OrchestratorMcpDelegateTaskResult["latestTerminalStatus"])
        : null,
      latestTerminalSummary: terminal ? task.result : null,
      latestTerminalResultContextTransferId: null,
      // Its questions and approvals are answered in the environment it runs in.
      hasPendingQuestion: false,
      pendingApproval: null,
      waitTimedOut,
    } satisfies OrchestratorMcpDelegateTaskResult;
  };

  const waitForTask = Effect.fn("OrchestratorMcpService.waitForTask")(
    function* (scope: McpThreadInvocationScope, taskId: NodeId, _timeoutMs: number) {
      const streamError = (error: unknown) =>
        failure(
          "orchestration_error",
          `Unable to watch delegated task ${taskId}: ${errorMessage(error)}`,
        );
      // One global cursor before both reads captures later events from either thread.
      const afterSequence = yield* threadManagement
        .getThreadEventSequence(scope.thread.threadId)
        .pipe(Effect.mapError(streamError));
      const initial = yield* prepareTaskRead(scope, taskId);
      if (endsTaskWait(initial.result)) {
        return Option.some(initial);
      }
      // One stream per event type, so transcript events never fill a buffer.
      // A remote task has no child here; its completion lands on the parent.
      const childThreadId = initial.result.childThreadId;
      const wakeEvents =
        childThreadId === null
          ? TASK_WAKE_EVENTS.filter(({ thread }) => thread === "parent")
          : TASK_WAKE_EVENTS;
      return yield* Stream.mergeAll(
        wakeEvents.map(({ thread, eventType }) =>
          threadManagement
            .streamStoredEventsFrom({
              threadId:
                thread === "parent" || childThreadId === null
                  ? scope.thread.threadId
                  : childThreadId,
              afterSequence,
              eventType,
            })
            .pipe(
              Stream.filter(
                ({ event }) =>
                  thread === "child" ||
                  (event.type !== "subagent.updated" && event.type !== "delegated_task.paused") ||
                  event.payload.id === taskId,
              ),
            ),
        ),
        { concurrency: "unbounded" },
      ).pipe(
        Stream.mapError(streamError),
        Stream.mapEffect(() => prepareTaskRead(scope, taskId)),
        Stream.filter(({ result }) => endsTaskWait(result)),
        Stream.runHead,
      );
    },
    (effect, _scope, _taskId, timeoutMs) =>
      effect.pipe(Effect.timeoutOption(Duration.millis(timeoutMs)), Effect.map(Option.flatten)),
  );

  const delegatedWorkspaceStrategy = Effect.fn("OrchestratorMcpService.delegatedWorkspaceStrategy")(
    function* (
      parent: Pick<OrchestrationV2ThreadProjection, "thread">,
      overrides: { readonly baseRef?: string; readonly branch?: string },
    ): Effect.fn.Return<OrchestrationV2ThreadLaunchWorkspaceStrategy, OrchestratorMcpFailure> {
      if (
        overrides.branch !== undefined &&
        (overrides.branch.startsWith("-") || overrides.branch.startsWith("refs/"))
      ) {
        return yield* failure(
          "invalid_request",
          "Pass a local branch name without a refs/ prefix.",
        );
      }
      if (yield* threadLaunch.isNonGitProject(parent.thread.projectId)) {
        return { type: "worktree", baseRef: overrides.baseRef ?? "HEAD", branch: overrides.branch };
      }
      const project = yield* requireProject(parent.thread.projectId);
      const base = yield* gitDriver
        .resolveCommit({
          cwd:
            overrides.baseRef === undefined
              ? (parent.thread.worktreePath ?? project.workspaceRoot)
              : project.workspaceRoot,
          revision: overrides.baseRef ?? "HEAD",
        })
        .pipe(
          Effect.mapError(() =>
            failure("invalid_request", "Unable to resolve the delegated worktree base commit."),
          ),
        );
      // Launch preparation creates the worktree from the project root, so a
      // parent checkout in another repository (such as a Git folder inside
      // Scratch) would hand it a commit it cannot find.
      if (parent.thread.worktreePath !== null) {
        yield* gitDriver
          .resolveCommit({ cwd: project.workspaceRoot, revision: base.commitSha })
          .pipe(
            Effect.mapError(() =>
              failure(
                "invalid_request",
                `Isolation "worktree" creates the child checkout in project "${project.title}" (${project.workspaceRoot}), which does not contain the parent checkout's commit. Use isolation "shared" to work in the parent's checkout.`,
              ),
            ),
          );
      }
      // Other repositories in the project can only match a branch name, so name the
      // parent's branch when it still points at the parent's commit.
      const branch = parent.thread.branch;
      const branchAtBase =
        branch !== null &&
        (yield* gitDriver
          .resolveCommit({ cwd: project.workspaceRoot, revision: `refs/heads/${branch}` })
          .pipe(
            Effect.map((resolved) => resolved.commitSha === base.commitSha),
            Effect.orElseSucceed(() => false),
          ));
      return {
        type: "worktree",
        baseRef: overrides.baseRef ?? (branchAtBase ? branch : base.commitSha),
        baseCommitSha: base.commitSha,
        branch: overrides.branch,
        startFromOrigin: false,
      };
    },
  );

  const parentDigest = (
    threadId: ThreadId,
    mode: OrchestratorMcpDelegateTaskInput["contextMode"],
  ) =>
    mode !== "parent_digest"
      ? Effect.succeed("")
      : loadThreadRecords(threadId, ["runs", "attempts", "turnItems"], {
          turnItemTypes: ["user_message", "assistant_message", "proposed_plan", "file_change"],
        }).pipe(Effect.map(makeParentDigest));
  const worktreesDirectory = Effect.suspend(() =>
    threadLaunch.worktreesDirectory.pipe(
      Effect.mapError((error) => failure("invalid_request", error.detail)),
    ),
  );

  return OrchestratorMcpService.of({
    requestSecret: Effect.fn("OrchestratorMcpService.requestSecret")(function* (scope, input) {
      const { scope: threadScope, parent } = yield* loadThreadCaller(scope, "request_secret");
      const threadId = threadScope.thread.threadId;
      const run = ThreadManagementService.latestActiveRun(parent);
      if (
        run === undefined ||
        run.rootNodeId === null ||
        run.providerInstanceId !== threadScope.thread.providerInstanceId
      ) {
        return yield* failure(
          "parent_not_active",
          "Asking for a secret requires an active run owned by this MCP provider session.",
        );
      }
      if (input.fields !== undefined && input.value !== undefined) {
        return yield* failure("invalid_request", "Leave out `value` when asking for `fields`.");
      }
      const delivery = input.delivery ?? "file";
      // A secret the user already pasted needs no card: it goes straight to a file.
      if (input.value !== undefined) {
        if (input.delivery === "secretRef") {
          return yield* failure(
            "invalid_request",
            'A pasted `value` is saved as a file. Leave out `delivery: "secretRef"`.',
          );
        }
        const file = yield* secretRequests
          .savePasted({
            threadId,
            requestNamespace: scope.requestNamespace,
            requestKey: yield* requestKey(input.clientRequestId),
            value: input.value,
          })
          .pipe(Effect.mapError((error) => failure("orchestration_error", error.message)));
        yield* Effect.annotateCurrentSpan({ "secret_request.status": "saved_pasted" });
        yield* Metrics.increment(Metrics.secretRequestsTotal, { status: "saved_pasted" });
        return { status: "saved" as const, file };
      }
      const runId = run.id;
      const nodeId = run.rootNodeId;
      const key = `${runId}:${yield* requestKey(input.clientRequestId)}`;
      const turnItemId = TurnItemId.make(
        `turn-item:secret-request:${stablePart(threadId)}:${stablePart(key)}`,
      );
      const record = Effect.fnUntraced(function* (secretStatus: "pending" | "cancelled") {
        // A no-op close for an absent card must not deduplicate a later close after a pending retry.
        const recordKey = secretStatus === "pending" ? key : `${key}:${yield* random.uuidV4()}`;
        return yield* threadManagement
          .dispatch({
            type: "secret_request.record",
            commandId: stableCommandId({
              scope,
              requestKey: recordKey,
              operation: `secret-${secretStatus}`,
            }),
            threadId: threadId,
            runId,
            nodeId,
            turnItemId,
            label: input.label,
            reason: input.reason,
            ...(input.url === undefined ? {} : { url: input.url }),
            ...(input.placeholder === undefined ? {} : { placeholder: input.placeholder }),
            ...(delivery === "file" ? { delivery } : { referenceDelivery: true }),
            ...(input.fields === undefined ? {} : { fields: input.fields }),
            secretStatus,
          })
          .pipe(
            Effect.mapError((error) =>
              failure(
                "orchestration_error",
                `Could not record the secret request: ${errorMessage(error)}`,
              ),
            ),
          );
      });
      const loadCard = threadManagement
        .getThreadRecords(threadId, ["runs", "turnItems"], {
          turnItemTypes: ["secret_request"],
          messageRoles: [],
        })
        .pipe(
          Effect.mapError(() =>
            failure("orchestration_error", "Unable to read the secret request."),
          ),
        );
      const cursor = threadManagement
        .getThreadEventSequence(threadId)
        .pipe(
          Effect.mapError(() =>
            failure("orchestration_error", "Unable to read the secret request cursor."),
          ),
        );
      const findCard = (projection: Effect.Success<typeof loadCard>) => {
        const item = projection.turnItems.find((candidate) => candidate.id === turnItemId);
        return item?.type === "secret_request" ? item : undefined;
      };
      const answered = (card: ReturnType<typeof findCard>): SecretAnswer | undefined =>
        card !== undefined && card.secretStatus !== "pending"
          ? { status: card.secretStatus, delivery: card.delivery }
          : undefined;
      const closeCard = record("cancelled").pipe(
        Effect.catch(() =>
          Effect.logWarning("Could not close a secret request card", { threadId }),
        ),
      );
      const closeAndRead = Effect.fn("OrchestratorMcpService.closeSecretRequest")(function* (
        fallback: "cancelled" | "timed_out",
      ) {
        yield* closeCard;
        const answer = answered(findCard(yield* loadCard));
        return answer?.status === "saved" || answer?.status === "declined"
          ? answer
          : { status: fallback };
      });
      const observe = Effect.fnUntraced(function* () {
        const projection = yield* loadCard;
        const answer = answered(findCard(projection));
        if (answer !== undefined) return answer;
        const current = projection.runs.find((candidate) => candidate.id === runId);
        if (
          current === undefined ||
          current.rootNodeId !== nodeId ||
          ThreadManagementService.isTerminalRunStatus(current.status) ||
          projection.thread.settledOverride === "settled" ||
          projection.thread.archivedAt != null ||
          projection.thread.deletedAt != null
        )
          return yield* closeAndRead("cancelled");
      });
      const watch = Effect.fn("OrchestratorMcpService.watchSecretRequest")(function* (
        initialCursor: number,
      ) {
        let afterSequence = initialCursor;
        while (true) {
          const current = yield* observe();
          if (current !== undefined) return current;
          const events = yield* threadManagement
            .streamStoredEventsFrom({ threadId, afterSequence })
            .pipe(
              Stream.filter(
                ({ event }) =>
                  (event.type === "turn-item.updated" &&
                    event.payload.id === turnItemId &&
                    event.payload.type === "secret_request" &&
                    event.payload.secretStatus !== "pending") ||
                  (event.type === "run.updated" &&
                    event.payload.id === runId &&
                    (event.payload.rootNodeId !== nodeId ||
                      ThreadManagementService.isTerminalRunStatus(event.payload.status))) ||
                  event.type === "thread.metadata-updated" ||
                  event.type === "thread.settled" ||
                  event.type === "thread.deleted",
              ),
              Stream.mapEffect(() => observe()),
              Stream.filter((answer): answer is SecretAnswer => answer !== undefined),
              Stream.runHead,
              Effect.result,
            );
          if (events._tag === "Success" && Option.isSome(events.success))
            return events.success.value;
          if (events._tag === "Success" || !isStoredEventStreamOverflow(events.failure)) {
            return yield* failure("orchestration_error", "Unable to watch the secret request.");
          }
          // A committed cursor before the reread covers updates during overflow recovery.
          afterSequence = yield* cursor;
        }
      });
      const waiterKey = secretWaiterKey(threadId, runId, turnItemId);
      const fieldsKey = secretFieldsKey(input.fields);
      const mismatch = () =>
        failure(
          "invalid_request",
          "This clientRequestId belongs to a different secret request. Use a new clientRequestId.",
        );
      const acquire = secretWaitLock.withPermit(
        Effect.gen(function* () {
          const joined = secretWaiters.get(waiterKey);
          if (joined !== undefined) {
            if (
              joined.nodeId !== nodeId ||
              joined.delivery !== delivery ||
              joined.fieldsKey !== fieldsKey
            ) {
              return yield* mismatch();
            }
            joined.waiters += 1;
            return joined;
          }
          const deadline =
            (yield* Clock.currentTimeMillis) +
            Math.min(
              input.timeoutMs ?? DEFAULT_SECRET_REQUEST_TIMEOUT_MS,
              MAX_SECRET_REQUEST_TIMEOUT_MS,
            );
          const initialCursor = yield* cursor;
          const existing = findCard(yield* loadCard);
          if (
            existing !== undefined &&
            (existing.nodeId !== nodeId ||
              secretFieldsKey(existing.fields) !== fieldsKey ||
              (existing.delivery === "file"
                ? delivery !== "file"
                : existing.referenceDelivery === true
                  ? delivery !== "secretRef"
                  : input.delivery === "file"))
          ) {
            return yield* mismatch();
          }
          const done = yield* Deferred.make<SecretAnswer, OrchestratorMcpFailure>();
          const entry: NonNullable<ReturnType<typeof secretWaiters.get>> = {
            nodeId,
            fieldsKey,
            delivery,
            deadline,
            done,
            waiters: 1,
            finished: false,
          };
          secretWaiters.set(waiterKey, entry);
          if (existing === undefined) {
            yield* record("pending").pipe(
              Effect.onError(() =>
                closeCard.pipe(Effect.andThen(Effect.sync(() => secretWaiters.delete(waiterKey)))),
              ),
            );
          }
          entry.watcher = yield* Effect.gen(function* () {
            const remaining = Math.max(0, entry.deadline - (yield* Clock.currentTimeMillis));
            const result = yield* watch(initialCursor).pipe(
              Effect.timeoutOption(Duration.millis(remaining)),
            );
            const answer = Option.isSome(result) ? result.value : yield* closeAndRead("timed_out");
            entry.finished = true;
            return answer;
          }).pipe(
            Deferred.into(done),
            Effect.asVoid,
            Effect.interruptible,
            Effect.forkIn(secretWaitScope),
          );
          return entry;
        }),
      );
      const answer = yield* Effect.acquireUseRelease(
        acquire,
        (entry) => Deferred.await(entry.done),
        (entry) =>
          secretWaitLock.withPermit(
            Effect.gen(function* () {
              entry.waiters -= 1;
              if (entry.waiters !== 0) return;
              if (entry.watcher !== undefined) yield* Fiber.interrupt(entry.watcher);
              if (!entry.finished) yield* closeCard;
              secretWaiters.delete(waiterKey);
            }),
          ),
      );
      const { status } = answer;
      yield* Effect.annotateCurrentSpan({ "secret_request.status": status });
      yield* Metrics.increment(Metrics.secretRequestsTotal, { status });
      if (status !== "saved") return { status, note: SECRET_REQUEST_UNSAVED_NOTE[status] };
      if (answer.delivery === "file") {
        const saved = yield* secretRequests
          .saveToFile({ threadId, turnItemId })
          .pipe(Effect.mapError((error) => failure("orchestration_error", error.message)));
        return { status, ...saved };
      }
      if (input.fields !== undefined) {
        const secretRefs = yield* secretRequests
          .savedRefs({ threadId, turnItemId })
          .pipe(Effect.mapError((error) => failure("orchestration_error", error.message)));
        return { status, secretRefs };
      }
      const secretRef = yield* secretRequests.savedRef({ threadId, turnItemId });
      if (Option.isNone(secretRef)) {
        return yield* failure(
          "orchestration_error",
          "The user saved the secret, but it could not be read. Ask again with a new clientRequestId.",
        );
      }
      return { status, secretRef: secretRef.value };
    }),

    capabilities: Effect.fn("OrchestratorMcpService.capabilities")(function* (scope, input = {}) {
      const { parent, limits } = yield* loadCaller(scope, []);
      const cwd = parent === undefined ? undefined : yield* parentWorkspaceCwd(parent);
      const machineProviders = yield* loadProviders;
      const unscanned =
        cwd === undefined
          ? []
          : machineProviders.filter(
              (provider) =>
                provider.enabled &&
                !provider.workspaceSnapshots?.some((snapshot) => snapshot.cwd === cwd),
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
      const inherited = parent?.thread.modelSelection;
      const now = yield* Clock.currentTimeMillis;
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
      return {
        parentThreadId: parent?.thread.id ?? null,
        rosters: (parent === undefined
          ? settings.teamRosters
          : yield* rostersFor(parent.thread.projectId, settings.teamRosters)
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
                  settings,
                  now,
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
            canRunChildTask: constraints.length === 0,
            constraints: [...constraints],
          };
        }),
        features: {
          appOwnedSubagents: true,
          cancellation: true,
          threadManagement: true,
          incrementalThreadRead: true,
        },
      };
    }),
    delegateWave: Effect.fn("OrchestratorMcpService.delegateWave")(function* (callerScope, input) {
      const promptSources =
        Number(input.brief !== undefined) +
        Number(input.seatBriefs !== undefined) +
        Number(input.tasks !== undefined);
      if (
        input.roster === undefined
          ? input.tasks === undefined || promptSources !== 1
          : promptSources !== 1
      ) {
        return yield* failure(
          "invalid_request",
          "Pass tasks alone, or a roster with exactly one of brief, seatBriefs, or per-seat tasks.",
        );
      }
      const { scope, parent } = yield* loadThreadCaller(callerScope, "delegate_wave");
      const fingerprint = yield* waveRequestFingerprint(input);
      const commandId = CommandId.make(
        `command:mcp:wave:${stablePart(parent.thread.id)}:${stablePart(input.clientRequestId)}`,
      );
      const command = {
        type: "wave.request" as const,
        commandId,
        parentThreadId: parent.thread.id,
        clientRequestId: input.clientRequestId,
        fingerprint,
      };
      const dispatch = (
        manifest?: NonNullable<
          Extract<OrchestrationV2ServerCommand, { type: "wave.request" }>["manifest"]
        >,
      ) =>
        threadManagement
          .dispatch({ ...command, ...(manifest === undefined ? {} : { manifest }) })
          .pipe(
            Effect.mapError((error) =>
              failure(
                "orchestration_error",
                userFacingDispatchErrorMessage(error) ?? errorMessage(error),
              ),
            ),
          );
      const existing = yield* dispatch();
      if (existing.wave !== undefined) return existing.wave;
      const digest = yield* parentDigest(parent.thread.id, input.contextMode);

      const parentRun =
        ThreadManagementService.latestActiveRun(parent) ??
        (yield* backgroundSubagentRun(scope, parent.thread.id));
      if (
        parentRun === undefined ||
        parentRun.rootNodeId === null ||
        parentRun.providerInstanceId !== scope.thread.providerInstanceId
      ) {
        return yield* failure(
          "parent_not_active",
          "A wave requires an active run owned by this MCP provider session.",
        );
      }

      const roster =
        input.roster === undefined
          ? undefined
          : (yield* rostersFor(parent.thread.projectId)).find(
              (roster) => roster.id === input.roster,
            );
      if (input.roster !== undefined && roster === undefined) {
        return yield* failure("invalid_request", `Unknown team roster ${input.roster}.`);
      }
      const seatCount =
        roster?.seats.reduce((count, seat) => count + (seat.count ?? 1), 0) ??
        input.tasks?.length ??
        0;
      if (
        seatCount < 1 ||
        seatCount > MAX_WAVE_SEATS ||
        (input.tasks?.length ?? 0) > MAX_WAVE_SEATS ||
        (input.seatBriefs?.length ?? 0) > MAX_WAVE_SEATS
      ) {
        return yield* failure(
          "invalid_request",
          `A wave requires 1 to ${MAX_WAVE_SEATS} expanded seats.`,
        );
      }
      const wakePolicy = input.wakePolicy ?? roster?.wakePolicy ?? "all_settled";
      if (wakePolicy === "each" && seatCount > MAX_EACH_WAKE_SEATS) {
        return yield* failure(
          "invalid_request",
          `wakePolicy "each" allows at most ${MAX_EACH_WAKE_SEATS} seats. Use "all_settled" or "first_failure_or_all", then page results with task_status({ waveId, cursor }).`,
        );
      }
      if (
        input.synthesis !== undefined &&
        !synthesisBriefFits(input.synthesis.task, seatCount, waveIdFor(commandId))
      ) {
        return yield* failure(
          "invalid_request",
          "The synthesis brief and primary seat outcomes must fit within 48,000 UTF-8 bytes.",
        );
      }
      const maxParallel = input.maxParallel ?? roster?.maxParallel ?? seatCount;
      if (!Number.isSafeInteger(maxParallel) || maxParallel < 1) {
        return yield* failure("invalid_request", "maxParallel must be a positive integer.");
      }
      if (input.seatBriefs !== undefined && input.seatBriefs.length !== seatCount) {
        return yield* failure(
          "invalid_request",
          `Roster ${input.roster} requires ${seatCount} seatBriefs.`,
        );
      }
      if (
        input.roster !== undefined &&
        input.tasks !== undefined &&
        input.tasks.length !== seatCount
      ) {
        return yield* failure(
          "invalid_request",
          `Roster ${input.roster} requires ${seatCount} tasks.`,
        );
      }
      const expandedRosterSeats =
        roster?.seats.flatMap((seat) => Array.from({ length: seat.count ?? 1 }, () => seat)) ?? [];
      const providers = yield* loadProviders;
      const primaryTasks =
        roster === undefined
          ? (input.tasks ?? [])
          : expandedRosterSeats.map((seat, seatIndex) => {
              const override = input.tasks?.[seatIndex];
              const rawBrief = override?.task ?? input.seatBriefs?.[seatIndex] ?? input.brief!;
              const resolvedTask =
                override !== undefined
                  ? override.task.trim()
                  : (seat.briefTemplate ?? "{{brief}}")
                      .replace(/\{\{(brief|seatLabel)\}\}/gu, (_, key) =>
                        key === "brief" ? rawBrief : (seat.label ?? `Seat ${seatIndex + 1}`),
                      )
                      .trim();
              const title =
                override !== undefined
                  ? override.title
                  : seat.briefTemplate !== undefined && rawBrief.trim().length > 0
                    ? subagentThreadTitle({
                        parentTitle: parent.thread.title,
                        prompt: rawBrief,
                        ordinal: seatIndex + 1,
                      })
                    : undefined;
              const { target, inheritParentOptions } = mergeRosterSeatTarget(
                seat.target,
                override?.target,
                parent.thread.modelSelection.instanceId,
                providers,
              );
              const outputSchema = override?.outputSchema ?? seat.outputSchema;
              const isolation = override?.isolation ?? seat.isolation;
              const runtimeMode = override?.runtimeMode ?? seat.runtimeMode;
              const interactionMode = override?.interactionMode ?? seat.interactionMode;
              return {
                task: resolvedTask,
                ...(override?.baseRef === undefined ? {} : { baseRef: override.baseRef }),
                ...(override?.branch === undefined ? {} : { branch: override.branch }),
                ...(outputSchema === undefined ? {} : { outputSchema }),
                ...(title === undefined ? {} : { title }),
                ...(override?.role === undefined ? {} : { role: override.role }),
                ...(override?.executionTimeoutMs === undefined
                  ? {}
                  : { executionTimeoutMs: override.executionTimeoutMs }),
                ...(target === undefined ? {} : { target }),
                ...(inheritParentOptions ? {} : { inheritParentOptions: false }),
                ...(isolation === undefined ? {} : { isolation }),
                ...(runtimeMode === undefined ? {} : { runtimeMode }),
                ...(interactionMode === undefined ? {} : { interactionMode }),
              };
            });
      const tasks: ReadonlyArray<
        NonNullable<OrchestratorMcpDelegateWaveInput["tasks"]>[number] & {
          readonly inheritParentOptions?: boolean;
        }
      > = input.synthesis === undefined ? primaryTasks : [...primaryTasks, input.synthesis];
      const seatFailure = (seatIndex: number, error: OrchestratorMcpFailure) => {
        const title = tasks[seatIndex]?.title;
        return failure(
          error.code,
          `${seatIndex === seatCount ? "Synthesis" : `Seat ${seatIndex + 1}`}${title === undefined ? "" : ` (${title})`}: ${error.message}`,
        );
      };
      const context = [
        input.sharedContext?.trim() ? `Shared wave context:\n${input.sharedContext.trim()}` : "",
        digest ? `Parent conversation digest:\n${digest}` : "",
      ]
        .filter(Boolean)
        .join("\n\n");
      const briefs = tasks.map((task) =>
        context === "" ? taskPrompt(task) : `${taskPrompt(task)}\n\n${context}`,
      );
      if (waveBriefBytes(briefs.map((brief) => ({ brief }))) > MAX_WAVE_TOTAL_BRIEF_BYTES) {
        return yield* failure(
          "invalid_request",
          `The resolved seat briefs total more than ${MAX_WAVE_TOTAL_BRIEF_BYTES} UTF-8 bytes. Shorten the brief or sharedContext, or use fewer seats.`,
        );
      }
      for (const [seatIndex, task] of tasks.entries()) {
        if (task.outputSchema === undefined) continue;
        const problem = outputRequestProblem(task.outputSchema, { text: briefs[seatIndex]! });
        if (problem !== null)
          return yield* seatFailure(seatIndex, failure("invalid_request", problem));
      }
      const cwd = yield* parentWorkspaceCwd(parent);
      const worktreeStrategy = yield* Effect.cached(delegatedWorkspaceStrategy(parent, {}));
      const reservationDirectory = yield* Effect.cached(worktreesDirectory);
      const resolvedSeats = yield* Effect.forEach(tasks, (task, seatIndex) =>
        Effect.gen(function* () {
          if (
            (task.target?.environmentId !== undefined &&
              task.target.environmentId !== scope.environmentId) ||
            (task.target?.projectId !== undefined &&
              task.target.projectId !== parent.thread.projectId)
          ) {
            return yield* failure(
              "invalid_request",
              "A wave seat must use the parent project and environment.",
            );
          }
          if (task.task.trim() === "" || task.task.length > 120_000) {
            return yield* failure(
              "invalid_request",
              "Seat brief must contain 1 to 120,000 characters.",
            );
          }
          const target = yield* resolveTargetRechecking({
            parent,
            target: task.target,
            providers,
            cwd,
            requireAvailableModel: true,
            ...(task.inheritParentOptions === undefined
              ? {}
              : { inheritParentOptions: task.inheritParentOptions }),
          });
          yield* threadManagement
            .assertProviderInstanceEnabled({
              projectId: parent.thread.projectId,
              commandId,
              instanceId: target.modelSelection.instanceId,
            })
            .pipe(Effect.mapError(threadManagementFailure));
          const runtimeMode = yield* resolveRuntimeMode(
            parent.thread.runtimeMode,
            task.runtimeMode,
            target,
          );
          const interactionMode = yield* resolveInteractionMode(
            parent.thread.interactionMode,
            task.interactionMode,
          );
          const workspaceStrategy =
            task.isolation !== "worktree"
              ? undefined
              : task.baseRef === undefined && task.branch === undefined
                ? yield* worktreeStrategy
                : yield* delegatedWorkspaceStrategy(parent, task);
          return {
            brief: briefs[seatIndex]!,
            ...(task.outputSchema === undefined ? {} : { outputSchema: task.outputSchema }),
            ...(task.executionTimeoutMs === undefined
              ? {}
              : { executionTimeoutMs: task.executionTimeoutMs }),
            ...(input.maxAutoContinuations === undefined
              ? {}
              : { maxAutoContinuations: input.maxAutoContinuations }),
            ...(task.title === undefined ? {} : { label: task.title }),
            modelSelection: target.modelSelection,
            ...delegatedQuotaRouting(task.target),
            runtimeMode,
            interactionMode,
            ...(readOnlyRole(task.role) ? { workspaceAccess: "read_only" as const } : {}),
            ...(workspaceStrategy === undefined
              ? {}
              : {
                  workspaceStrategy,
                  workspaceReservationDirectory: yield* reservationDirectory,
                }),
          };
        }).pipe(Effect.mapError((error) => seatFailure(seatIndex, error))),
      );
      const synthesisSeat = input.synthesis === undefined ? undefined : resolvedSeats.pop();
      const seats = resolvedSeats;
      const readOnlyWave = tasks.every(({ role }) => readOnlyRole(role));
      const sharedSeats = seats.flatMap((seat, index) =>
        seat.workspaceStrategy === undefined
          ? [`Seat ${index + 1}${seat.label === undefined ? "" : ` (${seat.label})`}`]
          : [],
      );
      const warnings =
        readOnlyWave || (sharedSeats.length === 0 && synthesisSeat === undefined)
          ? []
          : yield* sharedCheckoutWarnings(parent.thread.id, cwd);
      if (!readOnlyWave && maxParallel > 1 && sharedSeats.length > 1) {
        warnings.push(
          `Wave seats ${sharedSeats.join(", ")} can share this checkout concurrently. Use isolation: "worktree" to avoid concurrent edits.`,
        );
      }
      const result = yield* dispatch({
        parentRunId: parentRun.id,
        parentNodeId: parentRun.rootNodeId,
        ...(input.contextMode === "fork_latest_stable" ? { forkLatestStable: true } : {}),
        seats,
        ...(synthesisSeat === undefined || input.synthesis === undefined
          ? {}
          : { synthesis: { ...synthesisSeat, startPolicy: input.synthesis.startPolicy } }),
        ...(roster === undefined ? {} : { rosterId: roster.id, rosterName: roster.name }),
        ...(input.title === undefined ? {} : { title: input.title }),
        maxParallel,
        wakePolicy,
      });
      if (result.wave === undefined)
        return yield* failure("orchestration_error", "Wave was not recorded.");
      return warnings.length === 0
        ? result.wave
        : { ...result.wave, warnings: [...(result.wave.warnings ?? []), ...warnings] };
    }),
    delegateTask: Effect.fn("OrchestratorMcpService.delegateTask")(function* (callerScope, input) {
      if (
        input.target?.environmentId !== undefined &&
        input.target.environmentId !== callerScope.environmentId
      ) {
        return yield* failure("orchestration_error", "Linked environments are unavailable.");
      }
      const { scope, parent } = yield* loadThreadCaller(callerScope, "delegate_task");
      if (
        input.target?.projectId !== undefined &&
        input.target.projectId !== parent.thread.projectId
      ) {
        return yield* failure(
          "invalid_request",
          "A local task runs in this thread's project. Omit target.projectId, or pass target.environmentId to run it in that environment's project.",
        );
      }
      const key = yield* requestKey(input.clientRequestId);
      const commandId = stableCommandId({ scope, requestKey: key, operation: "delegate-task" });
      const isRetryOfAcceptedDelegation =
        input.clientRequestId !== undefined && (yield* threadManagement.hasReceipt(commandId));
      const parentRun =
        ThreadManagementService.latestActiveRun(parent) ??
        (yield* backgroundSubagentRun(scope, parent.thread.id));
      const sessionOwnsRun =
        parentRun !== undefined &&
        parentRun.rootNodeId !== null &&
        parentRun.providerInstanceId === scope.thread.providerInstanceId;
      const delegateFailure = (
        error: Effect.Error<ReturnType<typeof threadManagement.dispatch>>,
      ) => {
        if (error._tag === "ThreadManagementProviderInstanceDisabledError")
          return threadManagementFailure(error);
        const detail =
          error._tag === "OrchestratorCommandPreviouslyRejectedError"
            ? error.detail
            : userFacingDispatchErrorMessage(error);
        return failure(
          detail === wakeGroupAdmissionError ? "invalid_request" : "orchestration_error",
          `Unable to create delegated task: ${detail ?? errorMessage(error)}`,
        );
      };
      const readDelegation = Effect.fnUntraced(function* (
        result: Effect.Success<ReturnType<typeof threadManagement.dispatch>>,
        restore: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>,
      ) {
        const taskEvent = result.storedEvents.find(
          ({ event }) => event.type === "subagent.updated" && event.payload.origin === "app_owned",
        );
        if (taskEvent?.event.type !== "subagent.updated") {
          return yield* failure(
            "orchestration_error",
            "Delegated task command did not produce a task projection.",
          );
        }
        const task = taskEvent.event.payload;
        if (input.mode !== "wait") return yield* restore(readTask(scope, task.id, false, true));
        // A delegate waiting in its own admission slot for a child queued behind that slot
        // could hold the instance full, so it gets the wake-backed result straight away.
        const childRun = result.storedEvents.find(
          ({ event }) =>
            (event.type === "run.created" || event.type === "run.updated") &&
            event.threadId === task.childThreadId,
        )?.event;
        const holdsSameInstanceSlot =
          parentRun?.delegatedAdmissionLimit !== undefined &&
          parentRun.providerInstanceId === task.providerInstanceId;
        const queuedBehindSlot =
          holdsSameInstanceSlot &&
          outbox !== undefined &&
          (childRun?.type === "run.created" || childRun?.type === "run.updated") &&
          (yield* outbox
            .awaitsDelegatedAdmission(childRun.payload.id)
            .pipe(Effect.orElseSucceed(() => false)));
        return yield* awaitTask(
          scope,
          task.id,
          key,
          input.timeoutMs,
          task.completionWake === "group_barrier",
          restore,
          queuedBehindSlot,
        );
      });
      if (isRetryOfAcceptedDelegation && (input.wakeGroup !== undefined || !sessionOwnsRun)) {
        const replay = yield* threadManagement
          .replayDelegatedTaskRequest(scope.thread.threadId, commandId)
          .pipe(Effect.mapError(delegateFailure));
        if (replay !== undefined)
          return yield* Effect.uninterruptibleMask((restore) => readDelegation(replay, restore));
      }
      if (!sessionOwnsRun) {
        return yield* failure(
          "parent_not_active",
          "Delegated tasks require an active run owned by this MCP provider session.",
        );
      }
      const providers = yield* loadProviders;
      const digest = isRetryOfAcceptedDelegation
        ? ""
        : yield* parentDigest(parent.thread.id, input.contextMode);
      const brief = taskPrompt(input);
      const cwd = yield* parentWorkspaceCwd(parent);
      const target = yield* resolveTargetRechecking({
        parent,
        target: input.target,
        providers,
        cwd,
        skipProjectEnablementFilter: isRetryOfAcceptedDelegation,
        skipAgentModeRefusal: isRetryOfAcceptedDelegation,
      });
      const runtimeMode = yield* resolveRuntimeMode(
        parent.thread.runtimeMode,
        input.runtimeMode,
        target,
      );
      const interactionMode = yield* resolveInteractionMode(
        parent.thread.interactionMode,
        input.interactionMode,
      );
      const workspaceStrategy =
        input.isolation === "worktree" && !isRetryOfAcceptedDelegation
          ? yield* delegatedWorkspaceStrategy(parent, input)
          : undefined;
      const workspaceReservationDirectory =
        workspaceStrategy === undefined ? undefined : yield* worktreesDirectory;
      const warnings =
        input.isolation === "worktree" || isRetryOfAcceptedDelegation
          ? []
          : yield* sharedCheckoutWarnings(parent.thread.id, cwd);
      const parentNodeId = parentRun.rootNodeId;
      return yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          // ThreadManagementService.dispatch is the chokepoint for this command
          // type's own enablement check, using the same command id and its
          // receipt-replay exemption, so no separate assert runs here.
          const result = yield* threadManagement
            .dispatch({
              type: "delegated_task.request",
              createdBy: "agent",
              creationSource: "mcp",
              commandId,
              parentThreadId: scope.thread.threadId,
              parentRunId: parentRun.id,
              parentNodeId,
              task: digest === "" ? brief : `${brief}\n\nParent conversation digest:\n${digest}`,
              ...(input.contextMode === "fork_latest_stable" ? { forkLatestStable: true } : {}),
              ...delegatedQuotaRouting(input.target),
              ...(input.wakeGroup === undefined ? {} : { wakeGroup: input.wakeGroup }),
              ...(input.executionTimeoutMs === undefined
                ? {}
                : { executionTimeoutMs: input.executionTimeoutMs }),
              ...(input.outputSchema === undefined ? {} : { outputSchema: input.outputSchema }),
              ...(input.maxAutoContinuations === undefined
                ? {}
                : { maxAutoContinuations: input.maxAutoContinuations }),
              ...(input.title === undefined ? {} : { title: input.title }),
              modelSelection: target.modelSelection,
              runtimeMode,
              interactionMode,
              ...(readOnlyRole(input.role) ? { workspaceAccess: "read_only" as const } : {}),
              ...(workspaceStrategy === undefined ? {} : { workspaceStrategy }),
              ...(workspaceReservationDirectory === undefined
                ? {}
                : { workspaceReservationDirectory }),
              // Async delegations wake the parent on every child terminal; wait
              // delegations deliver through the blocking tool call until `awaitTask`
              // gives up the wait (timeout, cancelled call) and upgrades the wake.
              completionWake:
                input.wakeGroup !== undefined
                  ? "group_barrier"
                  : input.mode === "wait"
                    ? "settled_only"
                    : "always",
            })
            .pipe(Effect.mapError(delegateFailure));
          const task = yield* readDelegation(result, restore);
          return warnings.length === 0
            ? task
            : { ...task, warnings: [...(task.warnings ?? []), ...warnings] };
        }),
      );
    }),
    resumeTask: Effect.fn("OrchestratorMcpService.resumeTask")(function* (callerScope, input) {
      const scope = yield* requireThreadScope(callerScope, "task_resume");
      yield* threadManagement
        .dispatch({
          type: "thread.delegatedTask.resume",
          commandId: stableCommandId({
            scope,
            requestKey: input.clientRequestId,
            operation: `task-resume:${input.taskId}`,
          }),
          threadId: scope.thread.threadId,
          taskId: input.taskId,
          expectedSourceRunId: input.expectedSourceRunId,
          ...(input.prompt === undefined ? {} : { prompt: input.prompt }),
        })
        .pipe(Effect.mapError(threadManagementFailure));
      return yield* readTask(scope, input.taskId);
    }),
    taskStatus,
    cancelTask: Effect.fn("OrchestratorMcpService.cancelTask")(function* (callerScope, input) {
      const scope = yield* requireThreadScope(callerScope, "task_cancel");
      yield* requireCapability(scope);
      if (!isTaskCancelInput(input)) {
        return yield* failure("invalid_request", "Pass exactly one of taskId or waveId.");
      }
      const parentId = scope.thread.threadId;
      const key = yield* requestKey(input.clientRequestId);
      const parentProjection = yield* loadThreadRecords(parentId, []);
      const modes = {
        runtimeMode: parentProjection.thread.runtimeMode,
        interactionMode: parentProjection.thread.interactionMode,
      };
      if (input.waveId !== undefined) {
        const waveId = input.waveId;
        const recorded = yield* getWave(parentId, waveId);
        if (recorded === undefined) return yield* waveNotFound(waveId);
        if (recorded.wave.status === "settled") return { waveId, status: "settled" as const };
        const refused = yield* Ref.make<DispatchModeRefusal | undefined>(undefined);
        yield* threadManagement
          .dispatch({
            type: "wave.stop",
            commandId: stableCommandId({
              scope,
              requestKey: key,
              operation: `cancel-wave:${waveId}`,
            }),
            threadId: parentId,
            waveId,
            reason: agentStopReason(input.reason),
          })
          .pipe(
            Effect.provideService(DispatchModeLimit, { ...modes, refused }),
            Effect.catch((error) =>
              Effect.gen(function* () {
                const refusal = yield* Ref.get(refused);
                if (refusal === undefined) {
                  const message = userFacingDispatchErrorMessage(error);
                  return yield* message === undefined
                    ? threadManagementFailure(error)
                    : failure("orchestration_error", message);
                }
                return yield* failure(
                  refusal.mode === "runtime"
                    ? "runtime_mode_escalation_denied"
                    : "interaction_mode_escalation_denied",
                  `Wave ${waveId} affects work in ${refusal.runtimeMode}/${refusal.interactionMode} mode, above this caller's.`,
                );
              }),
            ),
          );
        return { waveId, status: "cancel_requested" as const };
      }
      const taskId = input.taskId!;
      const current = yield* readTask(scope, taskId);
      const childThreadId = current.childThreadId;
      if (childThreadId === null) return yield* taskNotFound(scope, taskId);
      yield* checkDelegatedStopModes(
        [childThreadId],
        (id) => threadManagement.getThreadShell(id).pipe(Effect.mapError(threadManagementFailure)),
        (id) =>
          threadManagement
            .listAppOwnedChildThreadIds(id)
            .pipe(Effect.mapError(threadManagementFailure)),
        (_id, target) =>
          Effect.gen(function* () {
            yield* resolveRuntimeMode(modes.runtimeMode, target.runtimeMode);
            yield* resolveInteractionMode(modes.interactionMode, target.interactionMode);
          }),
      );
      const parentTask = (yield* loadTasks(scope.thread.threadId, [taskId])).find(
        (task) => task.id === taskId && task.origin === "app_owned",
      );
      const disposeCompletionDelivery =
        parentTask?.completionDelivery?.state === "disposed"
          ? Effect.void
          : threadManagement
              .dispatch({
                type: "delegated_task.completion-delivery.dispose",
                commandId: stableCommandId({
                  scope,
                  requestKey: key,
                  operation: "cancel-task-completion-delivery",
                }),
                parentThreadId: scope.thread.threadId,
                taskId,
              })
              .pipe(
                Effect.asVoid,
                Effect.mapError((error) =>
                  failure(
                    "orchestration_error",
                    `Unable to dispose delegated task ${taskId} completion delivery: ${userFacingDispatchErrorMessage(error) ?? errorMessage(error)}`,
                  ),
                ),
              );
      const stopChild = Effect.gen(function* () {
        const commandId = stableCommandId({ scope, requestKey: key, operation: "cancel-task" });
        const reason = agentStopReason(input.reason);
        const command = {
          type: "thread.stop" as const,
          commandId,
          threadId: childThreadId,
          stopDelegatedTasks: false,
          reason,
        };
        yield* threadManagement
          .cancelDelegatedTask({
            parentThreadId: scope.thread.threadId,
            taskId,
            command,
            stopDescendants: (remoteDispatch) =>
              threadManagement.stopDelegatedTasks({
                threadId: childThreadId,
                commandId,
                reason,
                remoteDispatch,
              }),
          })
          .pipe(
            Effect.mapError((error) =>
              failure(
                "task_not_cancellable",
                `Unable to stop delegated task ${taskId}: ${userFacingDispatchErrorMessage(error) ?? errorMessage(error)}`,
              ),
            ),
          );
        const stopped = yield* threadManagement
          .getThreadRecords(childThreadId, ["runs"])
          .pipe(Effect.mapError(threadManagementFailure));
        for (const run of stopped.runs) {
          if (
            run.status !== "queued" ||
            (run.delegatedTaskId !== taskId && run.id !== current.childRunId)
          )
            continue;
          // Stop preserves the queue for Resume. Cancelling a task must also
          // remove that task's queued turn, including a previously held one.
          yield* threadManagement
            .dispatch({
              type: "queued-run.cancel",
              commandId: stableCommandId({
                scope,
                requestKey: key,
                operation: `cancel-task-queued-run:${run.id}`,
              }),
              threadId: childThreadId,
              runId: run.id,
            })
            .pipe(Effect.mapError(threadManagementFailure));
        }
      });
      // Checked above; a user raising one of these threads meanwhile is
      // caught again under that thread's lock, which leaves it running.
      const refused = yield* Ref.make<DispatchModeRefusal | undefined>(undefined);
      const stopWithinLimit = stopChild.pipe(
        Effect.provideService(DispatchModeLimit, {
          runtimeMode: parentProjection.thread.runtimeMode,
          interactionMode: parentProjection.thread.interactionMode,
          refused,
        }),
        Effect.catch((error) =>
          Effect.flatMap(Ref.get(refused), (refusal) =>
            Effect.fail(
              refusal === undefined
                ? error
                : failure(
                    refusal.mode === "runtime"
                      ? "runtime_mode_escalation_denied"
                      : "interaction_mode_escalation_denied",
                    `Thread ${refusal.threadId} now runs in ${refusal.runtimeMode}/${refusal.interactionMode} mode, above this thread's; its user changed it while the task was being cancelled.`,
                  ),
            ),
          ),
        ),
      );
      // A follow-up that lost its child run stays running on the parent, while its
      // status here comes from the child's last run. Stop on the parent cancels that task.
      const cancelOrphan = Effect.gen(function* () {
        if (parentTask?.runId == null || !isOrchestrationV2WorkActive(parentTask.status))
          return false;
        yield* threadManagement.dispatch({
          type: "subagent.stop",
          commandId: stableCommandId({
            scope,
            requestKey: key,
            operation: "cancel-task-orphan",
          }),
          threadId: scope.thread.threadId,
          runId: parentTask.runId,
          subagentId: parentTask.id,
        });
        const { subagents } = yield* threadManagement.getThreadRecords(
          scope.thread.threadId,
          ["subagents"],
          { subagentIds: [taskId] },
        );
        return subagents.some((task) => task.id === taskId && task.status === "cancelled");
      }).pipe(Effect.mapError(threadManagementFailure));
      if (isTerminalTaskStatus(current.status)) {
        // The child can still run work for another turn, so it is stopped either way.
        yield* stopWithinLimit;
        const cancelled = yield* cancelOrphan;
        yield* disposeCompletionDelivery;
        return {
          taskId,
          status: cancelled ? "cancelled" : current.status,
        } satisfies OrchestratorMcpTaskCancelResult;
      }
      const child = yield* loadThreadRecords(childThreadId, ["runs"]);
      if (
        current.workState !== "waiting_for_children" &&
        ThreadManagementService.latestActiveRun(child) === undefined &&
        !child.runs.some(
          (run) =>
            run.status === "queued" &&
            (run.delegatedTaskId === taskId || run.id === current.childRunId),
        )
      ) {
        if (yield* cancelOrphan) return { taskId, status: "cancelled" };
        return yield* failure(
          "task_not_cancellable",
          `Delegated task ${taskId} has no interruptible child run.`,
        );
      }
      yield* stopWithinLimit;
      yield* disposeCompletionDelivery.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("orchestrator-mcp.cancel-task.delivery-dispose-failed", {
            taskId,
            cause,
          }),
        ),
      );
      return {
        taskId,
        status: "cancel_requested",
      };
    }),
    listThreads: Effect.fn("OrchestratorMcpService.listThreads")(function* (scope, input) {
      const { parent } = yield* loadCaller(scope, []);
      const projectId = input.allProjects
        ? null
        : yield* resolveProjectTarget(
            parent,
            input.projectId,
            "Pass projectId, or allProjects: true for every project. This MCP client is not running inside a Hobotnica thread.",
          );
      if (!input.allProjects && input.projectId !== undefined) {
        yield* requireProject(input.projectId);
      }
      const listFailure = (error: unknown) =>
        failure("orchestration_error", `Unable to list threads: ${errorMessage(error)}`);
      const projectThreads = yield* threadManagement
        .listProjectThreads({
          projectId: projectId ?? undefined,
          includeSubagents: input.includeSubagents === true,
        })
        .pipe(Effect.mapError(listFailure));
      const nowMs = yield* Clock.currentTimeMillis;
      // An empty list is no filter: clients that fill every optional field send `[]`.
      const statuses =
        input.statuses === undefined || input.statuses.length === 0
          ? null
          : new Set(input.statuses);
      const titleContains = input.titleContains?.toLocaleLowerCase();
      // A live status needs a source the index's mayBeLive covers, so a live-only filter
      // skips building shells for every thread that cannot match.
      const mayBeLiveIds =
        statuses !== null &&
        [...statuses].every((status) => LIVE_LISTED_THREAD_STATUSES.has(status))
          ? new Set(
              (yield* threadManagement
                .listActiveShellIndex()
                .pipe(Effect.mapError(listFailure))).flatMap((entry) =>
                entry.mayBeLive ? [entry.id] : [],
              ),
            )
          : null;
      const candidates = projectThreads
        .filter((thread) => mayBeLiveIds === null || mayBeLiveIds.has(thread.id))
        .filter(
          (thread) =>
            input.settled === undefined || threadSettlement(thread).settled === input.settled,
        )
        .filter(
          (thread) =>
            titleContains === undefined || thread.title.toLocaleLowerCase().includes(titleContains),
        )
        // Only a snooze that ends later can hold, so the rest skip building a shell.
        .filter(
          (thread) =>
            input.snoozed !== true ||
            (thread.snoozedUntil != null && DateTime.toEpochMillis(thread.snoozedUntil) > nowMs),
        );
      // Shells are the costly part, so build them only for the threads the page needs.
      const shellsOf = (threads: ReadonlyArray<{ readonly id: ThreadId }>) =>
        threads.length === 0
          ? Effect.succeed([])
          : threadManagement
              .getShellSnapshot({ location: "active", threadIds: threads.map(({ id }) => id) })
              .pipe(
                Effect.map((snapshot) => {
                  const shellsById = new Map(snapshot.threads.map((shell) => [shell.id, shell]));
                  return threads.flatMap(({ id }) => shellsById.get(id) ?? []);
                }),
                Effect.mapError(listFailure),
              );
      const cursor = input.cursor ?? 0;
      const limit = input.limit ?? DEFAULT_THREAD_LIST_LIMIT;
      let page: ReadonlyArray<OrchestrationV2ThreadShell>;
      let total: number;
      if (statuses === null && input.snoozed === undefined) {
        total = candidates.length;
        page = yield* shellsOf(candidates.slice(cursor, cursor + limit));
      } else {
        // Status and snooze state are derived from the shell.
        const filtered = (yield* shellsOf(candidates))
          .filter((thread) => statuses === null || statuses.has(listedThreadStatus(thread)))
          .filter(
            (thread) => input.snoozed === undefined || isSnoozed(thread, nowMs) === input.snoozed,
          );
        total = filtered.length;
        page = filtered.slice(cursor, cursor + limit);
      }
      const nextCursor = cursor + limit < total ? cursor + limit : null;
      return {
        projectId,
        currentThreadId: parent?.thread.id ?? null,
        threads: page.map((shell) => listItemFromShell(scope, shell, nowMs)),
        nextCursor,
        total,
      } satisfies OrchestratorMcpThreadListResult;
    }),
    readThread: Effect.fn("OrchestratorMcpService.readThread")(function* (scope, input) {
      const runLimit = input.runLimit ?? DEFAULT_THREAD_RUN_LIMIT;
      const { parent, target, shell, threadId, runCount } = yield* loadReadableThread(
        scope,
        input.threadId,
        runLimit,
      );
      const view = input.view ?? "messages";
      const limit = input.limit ?? DEFAULT_THREAD_READ_LIMIT;
      const maxChars = input.maxCharsPerItem ?? DEFAULT_THREAD_ITEM_MAX_CHARS;
      const newestFirst = input.beforePosition !== undefined || input.afterPosition === undefined;
      const timeline = yield* threadManagement
        .getTimelinePage(threadId, {
          ...(input.afterPosition === undefined ? {} : { afterPosition: input.afterPosition }),
          ...(newestFirst
            ? { beforePosition: input.beforePosition ?? Number.POSITIVE_INFINITY }
            : {}),
          limit,
          view,
          ...(input.itemTypes === undefined ? {} : { itemTypes: input.itemTypes }),
          ...(input.itemId === undefined ? {} : { itemId: input.itemId }),
        })
        .pipe(Effect.mapError(threadManagementFailure));
      const messageIdsByThread = new Map<ThreadId, Array<MessageId>>();
      for (const row of timeline.items) {
        if (row.item.type !== "user_message" && row.item.type !== "assistant_message") continue;
        const ids = messageIdsByThread.get(row.sourceThreadId) ?? [];
        ids.push(row.item.messageId);
        messageIdsByThread.set(row.sourceThreadId, ids);
      }
      const sourceMessages = yield* Effect.forEach(
        [...messageIdsByThread],
        ([threadId, messageIds]) =>
          threadManagement.getThreadRecords(threadId, ["messages"], { messageIds }).pipe(
            Effect.map((records) => [threadId, records.messages] as const),
            Effect.mapError(threadManagementFailure),
          ),
        { concurrency: 1 },
      );
      const messagesByThreadId = new Map(sourceMessages);
      const thread = threadDetail(
        scope,
        target,
        runCount,
        timeline.totalItems,
        shell,
        yield* Clock.currentTimeMillis,
        input.afterPosition === undefined &&
          input.itemId === undefined &&
          (input.beforePosition === undefined || input.beforePosition >= timeline.totalItems),
      );
      const recentRuns = target.runs
        .toSorted((left, right) => right.ordinal - left.ordinal)
        .slice(0, runLimit)
        .map((run) => threadRun(target, run));
      const waveRunLedgers = Object.fromEntries(
        Object.entries(target.waveRunLedgers ?? {})
          .slice(0, THREAD_READ_WAVE_LEDGER_LIMIT)
          .filter(
            ([id, rollup]) =>
              jsonBytes({ [id]: rollup }) <=
              THREAD_READ_WAVE_LEDGER_MAX_BYTES / THREAD_READ_WAVE_LEDGER_LIMIT,
          ),
      );
      const ledger = {
        ...(target.runLedger === undefined ? {} : { runLedger: target.runLedger }),
        ...(target.waveRunLedgers === undefined ? {} : { waveRunLedgers }),
      };
      const find =
        input.query === undefined
          ? undefined
          : yield* threadManagement
              .searchThread({ threadId, query: input.query, includeMessageTools: true })
              .pipe(Effect.mapError(threadManagementFailure));
      const header = input.omitHeader ? {} : { thread, recentRuns, ...ledger };
      const { items, start } = timelineItemsWithinBudget(
        {
          ...header,
          ...(find === undefined ? {} : { find }),
          nextPosition: null,
          hasMore: false,
          earlierPosition: null,
        },
        timeline.items.map((row) => ({
          row,
          maxChars,
          messagesOnly: view === "messages",
          messagesByThreadId,
          ...(input.itemId === undefined ? {} : { textOffset: input.textOffset ?? 0 }),
        })),
        newestFirst,
      );
      const page = timeline.items.slice(start, start + items.length);
      const returnedRunIds = new Set(
        page.filter((row) => row.sourceThreadId === threadId).map((row) => row.item.runId),
      );
      const tasks =
        parent === undefined
          ? []
          : directAppOwnedChildTasks(
              {
                thread: parent.thread,
                subagents: yield* loadTasks(
                  parent.thread.id,
                  directChildTaskIds(target, returnedRunIds),
                ),
              },
              target,
              returnedRunIds,
            );
      // A read past the end of an item's text shows the agent nothing to acknowledge.
      const readPastEnd = (input.textOffset ?? 0) > 0 && items.every((item) => !item.text);
      if (parent !== undefined && scope.thread !== undefined && tasks.length > 0 && !readPastEnd) {
        for (const task of tasks) {
          const transfer = taskResultTransfer(parent.thread.id, target, task);
          const resultRunId = transfer?.sourcePoint.runId ?? delegatedTaskRun(target, task)?.id;
          const resultRunIds = resultRunId === undefined ? [] : [resultRunId];
          const resultRecords = yield* threadManagement
            .getThreadRecords(threadId, ["messages", "turnItems"], {
              messageRoles: ["assistant"],
              messageRunIds: resultRunIds,
              turnItemRunIds: resultRunIds,
              turnItemTypes: SUBAGENT_RESULT_TURN_ITEM_TYPES,
            })
            .pipe(Effect.mapError(threadManagementFailure));
          if (
            pageIncludesTerminalTaskResult({
              parentThreadId: parent.thread.id,
              items,
              task,
              target: { ...target, ...resultRecords },
            })
          ) {
            yield* readTask(
              scope as McpThreadInvocationScope,
              task.id,
              false,
              true,
              "thread-read-acknowledge",
            );
          }
        }
      }
      return {
        ...header,
        ...(find === undefined ? {} : { find }),
        items,
        nextPosition: items.at(-1)?.position ?? null,
        hasMore: timeline.hasMore || (!newestFirst && items.length < timeline.items.length),
        earlierPosition: timeline.hasEarlier || start > 0 ? (items[0]?.position ?? null) : null,
      } satisfies OrchestratorMcpThreadReadResult;
    }),
    sendToThread: Effect.fn("OrchestratorMcpService.sendToThread")(function* (scope, input) {
      const { parent, limits, target } = yield* loadScopedThread(scope, input.threadId, ["runs"]);
      yield* assertLiveCallerForOtherThread(scope, parent, target);
      yield* assertTargetWithinLimits(limits, target.thread);

      const mode = input.mode ?? "auto";
      const key = yield* requestKey(input.clientRequestId);
      const messageId = stableOperationMessageId({
        scope,
        requestKey: key,
        operation: "thread-send",
      });
      const result = yield* threadManagement
        .sendToThread({
          projectId: target.thread.projectId,
          commandId: stableCommandId({
            scope,
            requestKey: key,
            operation: "thread-send",
          }),
          threadId: input.threadId,
          ...(parent === undefined ? {} : { senderThreadId: parent.thread.id }),
          // A linked environment's agent has no thread here; the link names it.
          ...(parent === undefined && scope.client?.senderThread !== undefined
            ? { linkedSender: scope.client.senderThread }
            : {}),
          messageId,
          text: input.message,
          attachments: [],
          mode,
          ...(input.freshContext ? { freshContext: true } : {}),
          ...(input.outputSchema === undefined ? {} : { outputSchema: input.outputSchema }),
          createdBy: "agent",
          creationSource: "mcp",
        })
        .pipe(
          Effect.mapError((error) =>
            isThreadManagementError(error)
              ? threadManagementFailure(error)
              : failure(
                  "orchestration_error",
                  `Unable to send to thread ${input.threadId}: ${userFacingDispatchErrorMessage(error) ?? errorMessage(error)}`,
                ),
          ),
        );
      return {
        threadId: input.threadId,
        link: threadLinkFor(scope, input.threadId, target.thread.title),
        messageId,
        runId: result.run.id,
        ...(result.run.delegatedTaskId === undefined ? {} : { taskId: result.run.delegatedTaskId }),
        status: result.run.status,
        delivery: result.delivery,
      } satisfies OrchestratorMcpThreadSendResult;
    }),
    waitForThread: Effect.fn("OrchestratorMcpService.waitForThread")(function* (scope, input) {
      const { parent, target } = yield* loadScopedThread(scope, input.threadId, []);
      const result = yield* threadManagement
        .waitForThread({
          projectId: target.thread.projectId,
          threadId: input.threadId,
          ...(input.runId === undefined ? {} : { runId: input.runId }),
          timeoutMs: Math.min(
            MAX_WAIT_TIMEOUT_MS,
            Math.max(1, input.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS),
          ),
          ...(input.untilDelegatedWorkSettled === true ? { untilDelegatedWorkSettled: true } : {}),
          ...(input.untilOutput === true ? { untilOutput: true } : {}),
        })
        .pipe(Effect.mapError(threadManagementFailure));
      const status = result.run === null ? "idle" : runOutcome(result.run);
      // A task's first run carries no task id; the child's untagged runs continue that task
      // until it has a result.
      const taskId =
        result.run?.delegatedTaskId ??
        (target.thread.forkedFrom?.type === "node" ? target.thread.forkedFrom.nodeId : undefined);
      const ownedTask =
        result.timedOut &&
        status !== "waiting" &&
        parent !== undefined &&
        taskId !== undefined &&
        (yield* loadTasks(parent.thread.id, [taskId])).some(
          (task) =>
            task.id === taskId &&
            task.origin === "app_owned" &&
            task.threadId === parent.thread.id &&
            task.childThreadId === input.threadId &&
            task.completionDelivery?.state !== "disposed" &&
            (result.run?.delegatedTaskId !== undefined || task.result === null),
        );
      // A child waiting on a question or approval needs an answer, not a wake.
      const childRequests = ownedTask
        ? (yield* threadManagement
            .getThreadRecords(input.threadId, ["runtimeRequests"])
            .pipe(Effect.mapError(threadManagementFailure))).runtimeRequests
        : [];
      const wakesCaller =
        ownedTask &&
        !childRequests.some(
          (request) => request.status === "pending" && request.responseCapability.type === "live",
        );
      return {
        threadId: input.threadId,
        runId: result.run?.id ?? null,
        status,
        timedOut: result.timedOut,
        ...(wakesCaller ? { next: ORCHESTRATOR_MCP_RUNNING_TASK_NEXT } : {}),
        ...(result.resultRun === undefined
          ? {}
          : {
              resultRun: { runId: result.resultRun.id, status: runOutcome(result.resultRun) },
            }),
        ...(result.run?.output === undefined ? {} : { output: result.run.output.value }),
      } satisfies OrchestratorMcpThreadWaitResult;
    }),
    interruptThread: Effect.fn("OrchestratorMcpService.interruptThread")(function* (scope, input) {
      const { parent, limits, target } = yield* loadScopedThread(scope, input.threadId, ["runs"]);
      if (target.thread.lineage?.relationshipToParent === "subagent") {
        return yield* failure(
          "invalid_request",
          "Cancel a delegated child with task_cancel({ taskId }).",
        );
      }
      yield* assertLiveCallerForOtherThread(scope, parent, target);
      yield* assertTargetWithinLimits(limits, target.thread);
      const key = yield* requestKey(input.clientRequestId);
      // A peer from before `stop` drops it when decoding, so it interrupts
      // the run instead, as this call did then.
      if (input.stop === true) {
        const commandId = stableCommandId({ scope, requestKey: key, operation: "thread-stop" });
        const reason = agentStopReason(input.reason);
        // The cause goes to the log; the caller learns only that the stop failed.
        const stopFailed = (error: unknown) =>
          Effect.logWarning("orchestrator-mcp.thread-stop-failed", {
            threadId: input.threadId,
            error,
          }).pipe(
            Effect.andThen(
              Effect.fail(
                failure("orchestration_error", `Unable to stop thread ${input.threadId}.`),
              ),
            ),
          );
        const stopped = yield* threadManagement
          .dispatch({
            type: "thread.stop",
            commandId,
            threadId: input.threadId,
            reason,
          })
          .pipe(Effect.catch(stopFailed));
        // A retry with the same clientRequestId repeats only the stops that failed.
        yield* threadManagement
          .stopDelegatedTasks({ threadId: input.threadId, commandId, reason })
          .pipe(Effect.catch(stopFailed));
        // The run this stop interrupted, from its own events, so a retry
        // reports the same run even if another has started since. Stop also
        // holds queued runs and marks runs it could not interrupt, with no
        // provider turn; neither is the run it interrupted.
        const interrupted = stopped.storedEvents.find(
          ({ event }) =>
            (event.type === "run.updated" && event.payload.status === "interrupted") ||
            (event.type === "turn-item.updated" &&
              event.payload.type === "run_interrupt_request" &&
              event.payload.providerTurnId !== null),
        )?.event.runId;
        return {
          threadId: input.threadId,
          runId: interrupted ?? null,
          status: interrupted === undefined ? "no_active_run" : "interrupt_requested",
        } satisfies OrchestratorMcpThreadInterruptResult;
      }
      const result = yield* threadManagement
        .interruptThread({
          projectId: target.thread.projectId,
          commandId: stableCommandId({
            scope,
            requestKey: key,
            operation: "thread-interrupt",
          }),
          threadId: input.threadId,
          ...(input.runId === undefined ? {} : { runId: input.runId }),
          reason: agentStopReason(input.reason),
        })
        .pipe(
          Effect.mapError((error) =>
            isThreadManagementError(error)
              ? threadManagementFailure(error)
              : failure(
                  "orchestration_error",
                  `Unable to interrupt thread ${input.threadId}: ${userFacingDispatchErrorMessage(error) ?? errorMessage(error)}`,
                ),
          ),
        );
      if (result.type === "no_active_run") {
        return {
          threadId: input.threadId,
          runId: null,
          status: "no_active_run",
        } satisfies OrchestratorMcpThreadInterruptResult;
      }
      return {
        threadId: input.threadId,
        runId: result.run.id,
        status: result.type === "already_terminal" ? result.run.status : "interrupt_requested",
      } satisfies OrchestratorMcpThreadInterruptResult;
    }),
  });
});

export const layer: Layer.Layer<
  OrchestratorMcpService,
  never,
  | SecureRandom.SecureRandom
  | SubagentActivityHub
  | ThreadManagementService.ThreadManagementService
  | ThreadLaunchService.ThreadLaunchService
  | GitVcsDriver.GitVcsDriver
  | ProviderRegistry.ProviderRegistry
  | ProviderAdapterRegistry.ProviderAdapterRegistryV2
  | ProjectService.ProjectService
  | SecretRequests.SecretRequests
  | ServerSettings.ServerSettingsService
> = Layer.effect(OrchestratorMcpService, make);
