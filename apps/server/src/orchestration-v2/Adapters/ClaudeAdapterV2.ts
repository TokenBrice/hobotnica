import type {
  ClaudeMessageUsage,
  ClaudeApprovalResponse,
  ClaudeAdapterV2Options,
  ActiveClaudeTurnContext,
  ClaudeLiveQueryContext,
  ActiveClaudeProviderRetry,
} from "./ClaudeAdapterV2.types.ts";
import {
  optionalClaudeUsageTokenCount,
  claudeMessageInputTokens,
  terminalStatusFromResult,
  providerFailureFromResult,
} from "./claudeTurnResult.ts";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import type {
  ProviderApprovalOption,
  ProviderUserInputAnswers,
  OrchestrationV2ExecutionNode,
  OrchestrationV2RuntimeRequest,
  ProviderApprovalPushHooks,
  OrchestrationV2UserInputQuestion,
  OrchestrationV2TurnItem,
  ProviderRequestKind,
  OrchestrationV2ProviderRetry,
  OrchestrationV2ProviderThread,
} from "@hobotnica/contracts";
import {
  makeClaudeSessionAdapter,
  makeClaudeOps,
  makeClaudeSessionState,
  makeClaudeSessionEvents,
  makeProviderThread,
} from "./ClaudeAdapterV2.session.ts";
import * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import { CLAUDE_PROVIDER, ClaudeProviderCapabilitiesV2 } from "./claudeIdentity.ts";
import { turnScopedSelectionTransition } from "@hobotnica/provider-core/server/selectionTransition";
import type { ClaudeSessionContext, ClaudeOps } from "./ClaudeAdapterV2.session.ts";
import {
  makeClaudeTaskOutput,
  makeClaudeToolArtifacts,
  makeClaudePlanProjection,
  makeClaudeToolStarts,
  makeClaudeToolSettlement,
  makeClaudeToolShutdown,
} from "./ClaudeAdapterV2.toolCalls.ts";
import {
  permissionModeForClaudeRuntimePolicy,
  claudeRuntimeQueryPolicyForRuntimePolicy,
  sandboxPolicyKindForClaudeRuntimePolicy,
  readOnlyPolicyAllowsGlobalReads,
  readClaudeLaunchArgSettings,
  claudeEffectiveQueryPolicyKey,
} from "./claudeRuntimePolicy.ts";
import * as Option from "effect/Option";
import {
  isClaudeProviderContinuationTurn,
  claudePromptLifecycle,
  claudeWritesUpdatesAsThinking,
  normalizeClaudeSessionTitle,
  assistantTextFromSdkMessage,
  isClaudeGoalAcknowledgement,
  normalizeClaudeResultText,
  isClaudeTaskNotificationOriginResult,
  resultTextFromSdkMessage,
  isClaudeActiveSteeringAbortResult,
  claudeEchoedPromptUuids,
  isClaudePromptEchoGatedFrame,
  claudeFrameToolUseIds,
  isClaudeResultForOtherTurn,
  requiresClaudeApproval,
  isClaudeEmptyTaskNotificationSuccess,
} from "./ClaudeAdapterV2.turn.ts";
import {
  claudeAutoModeUnavailableNotice,
  claudeLiveSelectionFlagSettings,
  canApplyClaudeSelectionLive,
  readClaudeAppendSystemPromptFile,
  claudeSdkLaunchArgSettings,
  claudeQueryEnvironment,
  isClaudePromptUuid,
  withClaudeAppContext,
  unseenClaudeAppContext,
  claudeAppContextDigests,
} from "./ClaudeAdapterV2.launch.ts";
import * as DateTime from "effect/DateTime";
import {
  makeClaudeWakeReports,
  makeClaudeWakeSignals,
  makeClaudeWakeState,
  makeClaudeWakeBuffer,
} from "./ClaudeAdapterV2.wake.ts";
import {
  makeClaudeTurnWatches,
  makeClaudeTurnText,
  makeClaudeTurnFinalization,
} from "./ClaudeAdapterV2.finalize.ts";
import {
  makeClaudeRoster,
  makeClaudeRosterReset,
  makeClaudeRosterFrames,
} from "./ClaudeAdapterV2.roster.ts";
import {
  makeClaudeSubagentIdentity,
  makeClaudeSubagentProjection,
  makeClaudeSubagentLookup,
  makeClaudeSubagentTranscripts,
  makeClaudeIdleWorkflows,
  makeClaudeSettledSubagentRoute,
  makeClaudeSubagentBackgrounding,
} from "./ClaudeAdapterV2.subagents.ts";
import {
  makeClaudeMcpSession,
  withoutForgedMcpApp,
  CLAUDE_HOBOTNICA_MCP_SERVER,
  claudeMcpQueryOverrides,
  claudeMcpToolForApps,
  claudeRulesMayCoverMcpTools,
  claudeMcpCallToolResult,
} from "./ClaudeAdapterV2.mcp.ts";
import {
  claudeApprovalPresentation,
  claudeToolPresentationsFromAssistantMessage,
  claudeToolUseBlocksFromAssistantMessage,
  claudeToolResultEntriesFromMessage,
  claudeUserInputQuestions,
  claudeSdkUserInputAnswers,
  permissionResultFromDecision,
  claudeMcpElicitationAcceptance,
} from "./claudeToolProjection.ts";
import { strongNativeRef } from "@hobotnica/provider-core/server/itemEnvelope";
import type { ClaudeAgentSdkQuerySession } from "./claudeQueryRunner.ts";
import type {
  SDKMessage,
  CanUseTool,
  PermissionResult,
  ElicitationRequest,
  Options as ClaudeQueryOptions,
  ElicitationResult,
  HookCallback,
  ForkSessionOptions,
} from "@anthropic-ai/claude-agent-sdk";
import * as Ref from "effect/Ref";
import {
  isClaudeNonSubagentTask,
  isClaudeLocalCommandEcho,
  isClaudeBackgroundTasksChangedMessage,
  claudeTaskTypeFromSdkMessage,
  claudeForkedSkillToolUseId,
  isClaudeRootTurnFrame,
  CLAUDE_GOAL_DEFERRING_TASK_TYPES,
  isClaudeTurnStartMessage,
} from "./ClaudeAdapterV2.background.ts";
import { claudeRateLimitEventToUpdate } from "../../provider/claudeUsageLimits.ts";
import {
  claudeUsageLimitResetAt,
  describeClaudeUsageLimit,
  isClaudeBlockedAssistantRateLimit,
  providerFailureFromApiRetry,
  claudeRewrittenVersion,
  isClaudeConversationNotFound,
  isProviderAdapterRollbackThreadError,
} from "./ClaudeAdapterV2.failures.ts";
import {
  PROVIDER_RETRY_BUDGET_MS,
  makeProviderFailure,
  makeProviderRetryTurnItem,
} from "@hobotnica/provider-core/server/failure";
import * as Fiber from "effect/Fiber";
import {
  claudeFocusRequestedPanePlugin,
  claudeTodoSteps,
  CLAUDE_TASK_TOOL_NAMES,
  claudeTaskField,
  readClaudeTaskList,
  applyClaudeTaskTool,
  claudeTaskSteps,
  claudeProposedPlan,
} from "./ClaudeAdapterV2.tasks.ts";
import {
  resolveClaudeReportedModelSlug,
  resolveClaudeCatalogContextWindowTokens,
} from "../../provider/ClaudeModelCatalog.ts";
import {
  claudeSignedOutMessage,
  mergeClaudeProcessEnvironment,
  makeClaudeEnvironment,
} from "../../provider/Drivers/ClaudeHome.ts";
import {
  canonicalClaudeSubagentModel,
  rememberPendingClaudeSubagentLaunch,
  PENDING_CLAUDE_SUBAGENT_FRAME_CAP,
  PENDING_CLAUDE_SUBAGENT_CAP,
  rememberClaudeSubagentLaunch,
} from "./ClaudeAdapterV2.subagent.ts";
import {
  parentToolUseIdFromSdkMessage,
  claudeNativeToolInputFromUnknown,
  claudeNativeToolOutputValue,
  claudeToolResultSettlesSubagent,
  claudeSubagentResultText,
  isClaudeToolResultError,
  toolNameFromClaudeToolResult,
  EMPTY_CLAUDE_NATIVE_TOOL_INPUT,
  claudeToolNonExecutionKind,
  claudeNativeToolInputValue,
  claudeNativeToolInputFromRecord,
  providerRequestKindFromClaudeTool,
  inputRecordValue,
  summarizeClaudeToolRequest,
} from "./ClaudeAdapterV2.tools.ts";
import { tailClaudeTaskOutput, claudeTaskOutputRoot } from "./ClaudeTaskOutputTail.ts";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import {
  CLAUDE_WORKFLOW_TASK_TYPE,
  hasClaudeWorkflowSnapshot,
  parseClaudeWorkflowRunHandles,
} from "./claudeWorkflowProgress.ts";
import { text, field } from "../unknownField.ts";
import { mcpToolPresentation } from "@hobotnica/provider-core/server/mcpToolPresentation";
import {
  isCompactionCommandMessage,
  resolveIdleCompaction,
  isDelegatedAppThread,
  ProviderMcpSignInError,
  ClaudeSettings,
} from "@hobotnica/contracts";
import {
  addClaudeLedgerUsage,
  claudeModelLedger,
  claudeLedgerDelta,
  claudeReportedContextWindows,
} from "../../provider/ClaudeTurnTokenUsage.ts";
import {
  customClaudeApiEndpointHost,
  readClaudeSettingsEnv,
} from "../../provider/Drivers/ClaudeSkills.ts";
import * as NodeUtil from "node:util";
import {
  formatClaudeResumeCompactionQuestion,
  CLAUDE_RESUME_COMPACTION_COMPACT_ANSWER,
  CLAUDE_RESUME_COMPACTION_NEVER_ANSWER,
} from "@hobotnica/shared/claudeCompaction";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import {
  CLAUDE_TRANSCRIPT_TAIL_BYTES,
  CLAUDE_TRANSCRIPT_WIDE_TAIL_BYTES,
  claudeTranscriptHasUnseenMessages,
  getNativeConversationHeadId,
  getNativeThreadId,
  isClaudeConversationLine,
  resolveClaudeRollbackResumeSessionAt,
  resolveClaudeForkUpToMessageId,
} from "./ClaudeAdapterV2.transcript.ts";
import type { CompiledClaudeModelSelection } from "../../claudeModelOptions.ts";
import {
  queryRunnerError,
  ClaudeBackgroundWorkBlocksQueryReplacementError,
} from "./claudeQueryErrors.ts";
import { compileClaudeModelSelection } from "../../claudeModelOptions.ts";
import {
  claudeProgramWasReplaced,
  resolveClaudeSdkExecutablePath,
} from "../../provider/Drivers/ClaudeExecutable.ts";
import { makeClaudeQueryOptions, CLAUDE_CODE_PRESET_TOOLS } from "./claudeQueryOptions.ts";
import * as Stream from "effect/Stream";
import type { ClaudeQueryStreamExit } from "./ClaudeAdapterV2.failures.ts";
import {
  makeClaudeAttachmentBudget,
  reserveClaudePdfBudget,
  makeClaudeUserMessageWithAttachments,
  CLAUDE_ATTACHMENT_MAX_PAGES,
  CLAUDE_ATTACHMENT_MAX_BYTES,
} from "./claudeUserMessage.ts";
import { applyClaudePromptEffortPrefix } from "@hobotnica/shared/model";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Clock from "effect/Clock";
import * as Queue from "effect/Queue";
import { claudeMcpToolName } from "@hobotnica/shared/mcpApp";
import { pastedUrl } from "@hobotnica/shared/oauthCallback";
import { ClaudeAgentSdkQueryRunner } from "./claudeQueryRunner.ts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as IdAllocator from "@hobotnica/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@hobotnica/provider-core/server/McpProviderSessions";
import * as ProviderInstallationGate from "../../provider/ProviderInstallationGate.ts";
import * as ServerConfig from "../../config.ts";
import type { ProviderAdapterDriverCreateInput } from "@hobotnica/provider-core/server/adapterDriver";
import * as ProviderContinuationRequests from "@hobotnica/provider-core/server/ProviderContinuationRequests";
import { expandHomePath } from "@hobotnica/provider-core/server/pathExpansion";
import { ProviderAdapterDriverCreateError } from "@hobotnica/provider-core/server/adapterDriver";

export {
  claudeQueryEnvironment,
  claudeToolSearchOverride,
  isClaudePromptUuid,
  claudeAutoModeUnavailableNotice,
} from "./ClaudeAdapterV2.launch.ts";

export type { ClaudeAdapterV2Options } from "./ClaudeAdapterV2.types.ts";

export {
  CLAUDE_HOBOTNICA_MCP_TOOL_WILDCARD,
  CLAUDE_READ_ONLY_HOBOTNICA_MCP_ALLOWED_TOOLS,
  CLAUDE_HOBOTNICA_MCP_TOOL_TIMEOUT_MS,
  claudeMcpQueryOverrides,
} from "./ClaudeAdapterV2.mcp.ts";

export { makeClaudeUserMessage } from "./claudeUserMessage.ts";

export { makeClaudeQueryOptions } from "./claudeQueryOptions.ts";

export { type ClaudeAgentSdkQueryTools } from "./claudeRuntimePolicy.ts";

export {
  type ClaudeAgentSdkQueryOpenInput,
  type ClaudeAgentSdkQueryOptions,
  ClaudeAgentSdkQueryRunner,
  type ClaudeAgentSdkQuerySession,
  type ClaudeAgentSdkSessionForkInput,
  type ClaudeAgentSdkSubagentLookupInput,
} from "./claudeQueryRunner.ts";

export { CLAUDE_DEFAULT_INSTANCE_ID, CLAUDE_PROVIDER } from "./claudeIdentity.ts";

export { ClaudeAgentSdkQueryRunnerError } from "./claudeQueryErrors.ts";

/** The query exited before the turn attached, so the prompt was never offered. */
export const CLAUDE_QUERY_ENDED_BEFORE_TURN_DETAIL =
  "Claude provider query ended before the turn could start.";

// message_delta usage is per-message cumulative; null or absent fields retain message_start values and zeros replace them.
function mergeClaudeStreamUsage(
  current: ClaudeMessageUsage,
  delta: ClaudeMessageUsage,
): ClaudeMessageUsage {
  return {
    ...current,
    iterations: delta.iterations ?? current.iterations,
    input_tokens:
      optionalClaudeUsageTokenCount(delta.input_tokens) ??
      optionalClaudeUsageTokenCount(current.input_tokens) ??
      0,
    cache_creation_input_tokens:
      optionalClaudeUsageTokenCount(delta.cache_creation_input_tokens) ??
      optionalClaudeUsageTokenCount(current.cache_creation_input_tokens) ??
      null,
    cache_read_input_tokens:
      optionalClaudeUsageTokenCount(delta.cache_read_input_tokens) ??
      optionalClaudeUsageTokenCount(current.cache_read_input_tokens) ??
      null,
    output_tokens:
      optionalClaudeUsageTokenCount(delta.output_tokens) ??
      optionalClaudeUsageTokenCount(current.output_tokens) ??
      0,
  };
}

const CLAUDE_LIVE_SELECTION_TIMEOUT = "30 seconds";

// Claude can consume a subagent result before the launching turn ends, leaving
// its notification with no native wake turn to answer the continuation.
const CLAUDE_WAKE_TURN_START_DEADLINE = "2 minutes";

// A steer waits at most this long, from its request, for its foreground
// subagents to move to the background before it is sent.
const BACKGROUND_MOVE_TIMEOUT_MS = 5_000;

export const awaitClaudeApprovalDecision = Effect.fn("awaitClaudeApprovalDecision")(function* (
  decision: Deferred.Deferred<ClaudeApprovalResponse>,
  signal: AbortSignal,
) {
  const cancellation = Effect.callback<ClaudeApprovalResponse>((resume) => {
    const abort = () => resume(Effect.succeed({ decision: "cancel" }));
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) {
      abort();
    }
    return Effect.sync(() => signal.removeEventListener("abort", abort));
  });
  return yield* Effect.raceFirst(Deferred.await(decision), cancellation);
});

// MCP servers such as Computer Use ask on every call and expect the client to
// remember a session grant, as Codex does. The CLI drops a reply's `_meta.persist`.
const CLAUDE_MCP_ELICITATION_OPTIONS: ReadonlyArray<ProviderApprovalOption> = [
  { decision: "cancel", label: "Cancel" },
  { decision: "decline", label: "Decline" },
  { decision: "acceptForSession", label: "Always allow this session" },
  { decision: "accept", label: "Approve" },
];

const awaitClaudeUserInputAnswers = Effect.fn("awaitClaudeUserInputAnswers")(function* (
  answers: Deferred.Deferred<ProviderUserInputAnswers>,
  signal: AbortSignal,
) {
  const cancellation = Effect.callback<ProviderUserInputAnswers>((resume) => {
    const abort = () => resume(Effect.succeed({}));
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    return Effect.sync(() => signal.removeEventListener("abort", abort));
  });
  return yield* Effect.raceFirst(Deferred.await(answers), cancellation);
});

export const makeClaudeAdapterV2 = Effect.fn("makeClaudeAdapterV2")(function* (
  adapterOptions: ClaudeAdapterV2Options,
) {
  const adapter = yield* makeClaudeSessionAdapter(adapterOptions);
  return ProviderAdapter.ProviderAdapterV2.of({
    instanceId: adapterOptions.instanceId,
    driver: CLAUDE_PROVIDER,
    getCapabilities: Effect.fn("ClaudeAdapterV2.getCapabilities")(function () {
      return Effect.succeed(ClaudeProviderCapabilitiesV2);
    }),
    planSelectionTransition: Effect.fn("ClaudeAdapterV2.planSelectionTransition")(function () {
      return Effect.succeed(turnScopedSelectionTransition());
    }),
    openSession: Effect.fn("ClaudeAdapterV2.openSession")(
      function* (input: ProviderAdapter.ProviderAdapterV2OpenSessionInput) {
        const { ops, registerOps } = makeClaudeOps();
        const ctx: ClaudeSessionContext = {
          adapter,
          input,
          state: yield* makeClaudeSessionState(adapter, input),
          cell: { bypassCache: null, reportedStartupPhase: undefined, connectingTurn: undefined },
          ops,
        };
        const {
          resolveBypassAvailability,
          announcedAutoFallbacks,
          idAllocator,
          path,
          fileSystem,
          mcpSessions,
          serverSettings,
          routeModelCatalog,
          resolveToolSearchOverride,
          reportedContextWindows,
          attachmentsDir,
          resolveSubagentPromptCacheTtl,
          queryRunner,
          hostPlatform,
          announcedMcpSignIns,
          mcpSignInKey,
          loadModelCatalog,
          random,
          userInvocableSkills,
          spawner,
          resolveAutoCompactWindow,
          announcedBypassDowngrades,
          claudeContextWindow,
        } = ctx.adapter;
        const {
          clearedNativeSessions,
          queryContext,
          settledTurnByNativeThread,
          activeTurn,
          nestedSubagentTaskIds,
          sessionSubagentsByTaskId,
          wakeBuffers,
          subagentStopOutcomes,
          requestedQueries,
          sessionScope,
          interruptedTurns,
          pdfBudgets,
          deliveredAppContext,
          providerRetries,
          pendingSubagentLaunchesByToolUseId,
          pendingSubagentFramesByToolUseId,
          taskOutputTails,
          backgroundedSubagentTaskIds,
          forkedSkillToolUseIdsByTaskId,
          sessionSubagentTaskIdsByToolUseId,
          forkedSkillTranscripts,
          appliedSessionTitles,
          appliedSubagentOutcomes,
          heldProposedPlansByToolUseId,
          taskListsByNativeThread,
          resultsReportingNewContextWindow,
          steeredTurns,
          resultLedgerUsage,
          bufferedResultArrivals,
          heldForkedSkillNotifications,
          pendingRuntimeRequests,
          runPromise,
          mcpElicitationSessionGrants,
          pendingBackgroundTasksByNativeThread,
          session,
          goalsByNativeThread,
          scheduledWakeupsByNativeThread,
          readProgram,
          openedNativeThreads,
          promptSuggestionsEnabled,
          sdkMessageLock,
          missingNativeThreads,
          lastTurnRouteByNativeThread,
          requestedContinuations,
          absorbedWakes,
          opaqueBackgroundTaskReplayTombstonesByNativeThread,
          events,
          workflowStopRequestedAt,
          awaitedBackgroundTasksByNativeThread,
        } = ctx.state;

        registerOps(makeClaudeTaskOutput(ctx));

        const queryPolicyForTurn = Effect.fnUntraced(function* (
          turnInput: ProviderAdapter.ProviderAdapterV2TurnInput,
        ) {
          if (
            permissionModeForClaudeRuntimePolicy(turnInput.runtimePolicy) !== "bypassPermissions"
          ) {
            return claudeRuntimeQueryPolicyForRuntimePolicy(turnInput.runtimePolicy);
          }
          const cwd = turnInput.runtimePolicy.cwd;
          if (ctx.cell.bypassCache === null || ctx.cell.bypassCache.cwd !== cwd) {
            const resolved = yield* resolveBypassAvailability(cwd).pipe(Effect.option);
            if (Option.isNone(resolved)) {
              return claudeRuntimeQueryPolicyForRuntimePolicy(turnInput.runtimePolicy, {
                bypassDisabled: true,
                autoDisabled: false,
              });
            }
            ctx.cell.bypassCache = { cwd, availability: resolved.value };
          }
          return claudeRuntimeQueryPolicyForRuntimePolicy(
            turnInput.runtimePolicy,
            ctx.cell.bypassCache.availability,
          );
        });

        const observeQuotaPolicy = (
          turn: ActiveClaudeTurnContext,
          live: ClaudeLiveQueryContext,
        ) => {
          if (live.openedPermissionModeReported && turn.quotaPolicyConfirmed !== false) {
            const expected = permissionModeForClaudeRuntimePolicy(turn.input.runtimePolicy);
            turn.quotaPolicyConfirmed =
              live.queryPolicy.permissionMode === expected &&
              live.requestedPermissionMode === expected &&
              live.openedPermissionMode === expected &&
              live.permissionMode === expected;
          }
        };

        // Claude says at init whether it runs in auto mode; settings are only one of its reasons.
        const announceAutoFallback = Effect.fnUntraced(function* (
          turn: ActiveClaudeTurnContext,
          live: ClaudeLiveQueryContext,
        ) {
          // A start-up retry runs under another id, and a later turn resumes that one.
          const nativeSessionId =
            clearedNativeSessions.get(live.nativeThreadId) ?? live.nativeThreadId;
          if (
            !live.receivedInit ||
            live.requestedPermissionMode !== "auto" ||
            live.openedPermissionMode === "auto" ||
            turn.nativeThreadId !== live.nativeThreadId ||
            isClaudeProviderContinuationTurn(turn.input) ||
            permissionModeForClaudeRuntimePolicy(turn.input.runtimePolicy) !== "auto" ||
            announcedAutoFallbacks.has(nativeSessionId)
          ) {
            return;
          }
          announcedAutoFallbacks.add(nativeSessionId);
          if (announcedAutoFallbacks.size > 1000) {
            const oldest = announcedAutoFallbacks.values().next().value;
            if (oldest !== undefined) announcedAutoFallbacks.delete(oldest);
          }
          const availability = yield* resolveBypassAvailability(turn.input.runtimePolicy.cwd).pipe(
            Effect.option,
          );
          const notice = claudeAutoModeUnavailableNotice(
            Option.getOrUndefined(availability)?.autoDisabledBy,
          );
          const nativeItemId = `auto-mode-unavailable:${turn.providerTurnId}`;
          const now = yield* DateTime.now;
          yield* ctx.ops.emitProviderEvent({
            type: "turn_item.updated",
            driver: CLAUDE_PROVIDER,
            turnItem: {
              id: idAllocator.derive.turnItemFromProviderItem({
                driver: CLAUDE_PROVIDER,
                nativeItemId,
              }),
              threadId: turn.input.threadId,
              runId: turn.input.runId,
              nodeId: turn.input.rootNodeId,
              providerThreadId: turn.input.providerThread.id,
              providerTurnId: turn.providerTurnId,
              nativeItemRef: {
                driver: CLAUDE_PROVIDER,
                nativeId: nativeItemId,
                strength: "weak",
              },
              parentItemId: null,
              ordinal: yield* ctx.ops.resolveItemOrdinal(turn, nativeItemId),
              type: "system_notice",
              status: "completed",
              title: notice,
              message: notice,
              startedAt: now,
              completedAt: now,
              updatedAt: now,
            },
          });
        });

        registerOps(makeClaudeWakeReports(ctx));

        registerOps(makeClaudeWakeSignals(ctx));

        registerOps(makeClaudeSessionEvents(ctx));

        registerOps(makeClaudeTurnWatches(ctx));

        registerOps(makeClaudeRoster(ctx));

        registerOps(makeClaudeWakeState(ctx));

        registerOps(makeClaudeRosterReset(ctx));

        registerOps(makeClaudeSubagentIdentity(ctx));

        registerOps(makeClaudeToolArtifacts(ctx));

        registerOps(makeClaudeSubagentProjection(ctx));

        registerOps(makeClaudePlanProjection(ctx));

        registerOps(makeClaudeSubagentLookup(ctx));

        registerOps(makeClaudeToolStarts(ctx));

        registerOps(makeClaudeMcpSession(ctx));

        registerOps(makeClaudeToolSettlement(ctx));

        registerOps(makeClaudeSubagentTranscripts(ctx));

        const buildApprovalRequestArtifacts = Effect.fnUntraced(function* (input: {
          readonly context: ActiveClaudeTurnContext;
          readonly nativeItemId: string;
          readonly nativeRequestId: string;
          readonly parentNodeId?: OrchestrationV2ExecutionNode["id"];
          readonly requestKind: OrchestrationV2RuntimeRequest["kind"];
          readonly prompt?: string;
          readonly appName?: string;
          readonly pushHooks?: ProviderApprovalPushHooks | undefined;
          readonly options?: ReadonlyArray<ProviderApprovalOption>;
          readonly presentation?: ReturnType<typeof claudeApprovalPresentation>;

          readonly questions?: ReadonlyArray<OrchestrationV2UserInputQuestion>;
        }) {
          const createdAt = yield* DateTime.now;
          const requestId = yield* idAllocator.allocate.runtimeRequest({
            driver: CLAUDE_PROVIDER,
            providerTurnId: input.context.providerTurnId,
            nativeRequestId: input.nativeRequestId,
          });
          const nodeId = idAllocator.derive.approvalNode({ requestId });
          const providerSessionId = input.context.input.providerThread.providerSessionId;
          if (providerSessionId === null) {
            return yield* new ProviderAdapter.ProviderAdapterProtocolError({
              driver: CLAUDE_PROVIDER,
              detail: `Provider thread ${input.context.input.providerThread.id} is missing a provider session id.`,
            });
          }
          const ordinal = yield* ctx.ops.resolveItemOrdinal(
            input.context,
            `${input.nativeItemId}:approval:${input.nativeRequestId}`,
          );
          const nativeItemRef = strongNativeRef(CLAUDE_PROVIDER, input.nativeRequestId);
          const node: OrchestrationV2ExecutionNode = {
            id: nodeId,
            threadId: input.context.input.threadId,
            runId: input.context.input.runId,
            parentNodeId:
              input.parentNodeId ??
              idAllocator.derive.nodeFromProviderItem({
                driver: CLAUDE_PROVIDER,
                nativeItemId: input.nativeItemId,
              }),
            rootNodeId: input.context.input.rootNodeId,
            kind: input.questions === undefined ? "approval_request" : "user_input_request",
            status: "waiting",
            countsForRun: false,
            providerThreadId: input.context.input.providerThread.id,
            providerTurnId: input.context.providerTurnId,
            nativeItemRef,
            runtimeRequestId: requestId,
            checkpointScopeId: null,
            startedAt: createdAt,
            completedAt: null,
          };
          const request: OrchestrationV2RuntimeRequest = {
            id: requestId,
            nodeId,
            providerTurnId: input.context.providerTurnId,
            nativeRequestRef: strongNativeRef(CLAUDE_PROVIDER, input.nativeRequestId),
            kind: input.requestKind,
            status: "pending",
            responseCapability: {
              type: "live",
              providerSessionId,
              ...(input.questions === undefined && input.requestKind !== "mcp-elicitation"
                ? { supportsFeedback: true }
                : {}),
            },
            createdAt,
            resolvedAt: null,
          };
          const turnItem: OrchestrationV2TurnItem = {
            id: idAllocator.derive.approvalTurnItem({ requestId }),
            threadId: input.context.input.threadId,
            runId: input.context.input.runId,
            nodeId,
            providerThreadId: input.context.input.providerThread.id,
            providerTurnId: input.context.providerTurnId,
            nativeItemRef,
            parentItemId: null,
            ordinal,
            status: "waiting",
            title: null,
            startedAt: createdAt,
            completedAt: null,
            updatedAt: createdAt,
            ...(input.questions === undefined
              ? {
                  type: "approval_request" as const,
                  requestId,
                  requestKind: input.requestKind as ProviderRequestKind,
                  ...(input.prompt === undefined ? {} : { prompt: input.prompt }),
                  ...(input.appName === undefined ? {} : { appName: input.appName }),
                  ...(input.pushHooks === undefined ? {} : { pushHooks: input.pushHooks }),
                  ...(input.options === undefined ? {} : { options: input.options }),
                  ...input.presentation,
                }
              : {
                  type: "user_input_request" as const,
                  requestId,
                  questions: [...input.questions],
                }),
          };
          return { node, request, turnItem };
        });

        // Claude withdraws a permission request it no longer needs, for example
        // when a PermissionRequest hook answered it. Close the request and its
        // card, which would otherwise wait for an answer nothing reads.
        const cancelWithdrawnRequest = Effect.fnUntraced(function* (
          artifacts: Effect.Success<ReturnType<typeof buildApprovalRequestArtifacts>>,
        ) {
          const now = yield* DateTime.now;
          yield* Effect.all(
            [
              ctx.ops.emitProviderEvent({
                type: "runtime_request.updated",
                driver: CLAUDE_PROVIDER,
                runtimeRequest: { ...artifacts.request, status: "cancelled", resolvedAt: now },
              }),
              ctx.ops.emitProviderEvent({
                type: "node.updated",
                driver: CLAUDE_PROVIDER,
                node: { ...artifacts.node, status: "cancelled", completedAt: now },
              }),
              ctx.ops.emitProviderEvent({
                type: "turn_item.updated",
                driver: CLAUDE_PROVIDER,
                turnItem: {
                  ...artifacts.turnItem,
                  status: "cancelled",
                  completedAt: now,
                  updatedAt: now,
                },
              }),
            ],
            { concurrency: 1 },
          );
        });

        registerOps(yield* makeClaudeTurnText(ctx));

        registerOps(makeClaudeToolShutdown(ctx));

        registerOps(makeClaudeTurnFinalization(ctx));

        registerOps(makeClaudeIdleWorkflows(ctx));

        registerOps(makeClaudeWakeBuffer(ctx));

        registerOps(makeClaudeRosterFrames(ctx));

        registerOps(makeClaudeSettledSubagentRoute(ctx));

        const handleSdkMessageFrame = Effect.fnUntraced(function* (input: {
          readonly query: ClaudeAgentSdkQuerySession;
          readonly message: SDKMessage;
          readonly replayed?: boolean;
        }) {
          const liveQuery = yield* Ref.get(queryContext);
          if (liveQuery?.query !== input.query) {
            return;
          }

          const message = input.message;
          if (message.type === "prompt_suggestion") {
            // Arrives after `result`; offer it only while the completed turn is still the latest.
            // A continuation can settle from buffered frames first, so its suggestion may be a user turn's.
            const settled = settledTurnByNativeThread.get(liveQuery.nativeThreadId);
            const text = message.suggestion.trim();
            if (
              settled !== undefined &&
              !isClaudeProviderContinuationTurn(settled.input) &&
              text.length > 0 &&
              (yield* Ref.get(activeTurn)) === null
            ) {
              yield* ctx.ops.emitProviderEvent({
                type: "prompt_suggestion.updated",
                driver: CLAUDE_PROVIDER,
                threadId: settled.input.threadId,
                runId: settled.input.runId,
                text,
              });
            }
            return;
          }
          // Track before routing: idle-wake Monitors report tasks before replaying their tool calls.
          yield* ctx.ops.trackClaudeMonitorCalls(message);
          yield* ctx.ops.trackClaudeScheduledWakeup(liveQuery.nativeThreadId, message);
          // Update before routing because the idle wake gate reads this.
          if (
            message.type === "system" &&
            message.subtype === "task_started" &&
            !isClaudeNonSubagentTask(message) &&
            (message.spawn_depth ?? 1) > 1
          ) {
            yield* Ref.update(nestedSubagentTaskIds, (current) =>
              current.has(message.task_id) ? current : new Set(current).add(message.task_id),
            );
          }
          if (message.type === "rate_limit_event") {
            const rateLimitInfo = message.rate_limit_info;
            if (!rateLimitInfo) return;
            const names = adapterOptions.scopedLimitNames
              ? yield* Ref.get(adapterOptions.scopedLimitNames)
              : { overageIncluded: undefined };
            const update = claudeRateLimitEventToUpdate(rateLimitInfo, names);
            const now = yield* DateTime.now;
            if (update && adapterOptions.onUsageLimits) {
              yield* adapterOptions.onUsageLimits({
                ...update,
                checkedAt: DateTime.formatIso(now),
              });
            }
            const context = yield* Ref.get(activeTurn);
            if (context === null) {
              yield* ctx.ops.bufferWakeMessage({
                nativeThreadId: liveQuery.nativeThreadId,
                message,
              });
              return;
            }
            const overageAllowed =
              rateLimitInfo.overageStatus === "allowed" ||
              rateLimitInfo.overageStatus === "allowed_warning" ||
              rateLimitInfo.isUsingOverage === true ||
              rateLimitInfo.overageInUse === true;
            const blocked = rateLimitInfo.status === "rejected" && !overageAllowed;
            const limitType = rateLimitInfo.rateLimitType ?? "unknown";
            if (blocked) {
              context.rejectedRateLimitTypes.add(limitType);
              context.rateLimitResetTimes.set(
                limitType,
                claudeUsageLimitResetAt(rateLimitInfo.resetsAt),
              );
            } else if (
              rateLimitInfo.status === "allowed" ||
              rateLimitInfo.status === "allowed_warning" ||
              overageAllowed
            ) {
              context.rejectedRateLimitTypes.delete(limitType);
              context.rateLimitResetTimes.delete(limitType);
            }
            if (blocked) {
              const limitKey = `${limitType}:${rateLimitInfo.resetsAt ?? "unknown"}`;
              if (!context.announcedUsageLimits.has(limitKey)) {
                context.announcedUsageLimits.add(limitKey);
                const nativeItemId = `usage-limit:${context.providerTurnId}:${limitKey}`;
                const notice = describeClaudeUsageLimit(
                  rateLimitInfo,
                  DateTime.toEpochMillis(now),
                  names,
                );
                yield* ctx.ops.emitProviderEvent({
                  type: "turn_item.updated",
                  driver: CLAUDE_PROVIDER,
                  turnItem: {
                    id: idAllocator.derive.turnItemFromProviderItem({
                      driver: CLAUDE_PROVIDER,
                      nativeItemId,
                    }),
                    threadId: context.input.threadId,
                    runId: context.input.runId,
                    nodeId: context.input.rootNodeId,
                    providerThreadId: context.input.providerThread.id,
                    providerTurnId: context.providerTurnId,
                    nativeItemRef: {
                      driver: CLAUDE_PROVIDER,
                      nativeId: nativeItemId,
                      strength: "weak",
                    },
                    parentItemId: null,
                    ordinal: yield* ctx.ops.resolveItemOrdinal(context, nativeItemId),
                    type: "system_notice",
                    status: "completed",
                    title: notice,
                    message: notice,
                    startedAt: now,
                    completedAt: now,
                    updatedAt: now,
                  },
                });
              }
            }
            return;
          }
          const context =
            (yield* Ref.get(activeTurn)) ??
            (yield* ctx.ops.settledTurnForSubagentFrame(liveQuery.nativeThreadId, message));
          if (context === null) {
            if (isClaudeLocalCommandEcho(message)) {
              return;
            }
            yield* ctx.ops.applyWorkflowProgressWithoutTurn(message);
            // Buffer wake evidence before clearing the task from the roster.
            if (message.type === "system" && message.subtype === "task_notification") {
              yield* ctx.ops.bufferWakeMessage({
                nativeThreadId: liveQuery.nativeThreadId,
                message,
              });
              yield* ctx.ops.applyBackgroundTaskRosterMessage({
                nativeThreadId: liveQuery.nativeThreadId,
                message,
                activeContext: null,
              });
              const registered = (yield* Ref.get(sessionSubagentsByTaskId)).get(message.task_id);
              const settled = settledTurnByNativeThread.get(liveQuery.nativeThreadId);
              const hasBufferedStart =
                (yield* Ref.get(wakeBuffers))
                  .get(liveQuery.nativeThreadId)
                  ?.messages.some(
                    (entry) =>
                      entry.type === "system" &&
                      entry.subtype === "task_started" &&
                      entry.task_id === message.task_id,
                  ) ?? false;
              const canApplyOutcome =
                subagentStopOutcomes.has(message.task_id) ||
                (!hasBufferedStart && registered?.task.workflow === undefined);
              if (registered !== undefined && settled !== undefined && canApplyOutcome) {
                yield* ctx.ops.discardBufferedSubagentStarts(
                  liveQuery.nativeThreadId,
                  message.task_id,
                  message,
                );
                yield* ctx.ops.updateClaudeSubagentNode({
                  context: settled,
                  taskId: message.task_id,
                  ...(message.tool_use_id === undefined ? {} : { toolUseId: message.tool_use_id }),
                  workflowFrame: message,
                  nativeOutcome: message,
                  result: message.summary,
                  status: ctx.ops.claudeTaskOutcome(message.status),
                  onlyIfRunningInRun: registered.task.runId,
                });
              }
            } else {
              yield* ctx.ops.applyBackgroundTaskRosterMessage({
                nativeThreadId: liveQuery.nativeThreadId,
                message,
                activeContext: null,
              });
              yield* ctx.ops.bufferWakeMessage({
                nativeThreadId: liveQuery.nativeThreadId,
                message,
              });
            }
            return;
          }
          if (context === (yield* Ref.get(activeTurn))) {
            const lifecycle = claudePromptLifecycle(message);
            if (
              (message.type === "system" &&
                message.subtype === "status" &&
                message.status === "requesting") ||
              (lifecycle?.state === "started" && lifecycle.uuid === context.promptUuid)
            ) {
              if (
                message.type === "system" &&
                message.subtype === "status" &&
                !requestedQueries.has(input.query)
              ) {
                requestedQueries.add(input.query);
                ctx.cell.connectingTurn = context;
                yield* ctx.ops.reportStartupPhase("connecting");
              }
              const since = yield* DateTime.now;
              context.unansweredRequestSince = since;
              const previousWatch = context.unansweredRequestWatch;
              // Only the wait is interruptible: a fired failure runs on its own fiber.
              context.unansweredRequestWatch = yield* Effect.sleep(PROVIDER_RETRY_BUDGET_MS).pipe(
                Effect.andThen(
                  ctx.ops.failUnansweredRequest(context, since).pipe(Effect.forkIn(sessionScope)),
                ),
                Effect.forkIn(sessionScope),
              );
              if (previousWatch !== undefined) yield* Fiber.interrupt(previousWatch);
              // A turn that settled meanwhile already cleared its watch, so drop the new one too.
              if ((yield* Ref.get(activeTurn)) !== context) {
                yield* ctx.ops.clearUnansweredRequestWatch(context);
              }
            } else if (
              // Background tasks from earlier turns keep streaming while the root request hangs.
              // Only the root starts depth-1 tasks, so such a start (a forked skill) is this turn's.
              Reflect.get(message, "parent_tool_use_id") == null &&
              !(
                message.type === "system" &&
                message.subtype.startsWith("task_") &&
                !(message.subtype === "task_started" && (message.spawn_depth ?? 1) <= 1)
              )
            ) {
              context.unansweredRequestSince = undefined;
              yield* ctx.ops.clearUnansweredRequestWatch(context);
              if (ctx.cell.connectingTurn === context) {
                ctx.cell.connectingTurn = undefined;
                yield* ctx.ops.reportStartupPhase(undefined);
              }
            }
          }
          const focusedPlugin = claudeFocusRequestedPanePlugin(message);
          if (focusedPlugin !== null && context === (yield* Ref.get(activeTurn))) {
            yield* Effect.logWarning("orchestration-v2.claude-mod-pane-focus-unsupported", {
              providerTurnId: context.providerTurnId,
              plugin: focusedPlugin,
            });
            liveQuery.stopping = true;
            yield* ctx.ops.finalizeActiveTurn({
              context,
              status: "failed",
              completedAt: yield* DateTime.now,
              failure: makeProviderFailure({
                class: "provider_error",
                code: "claude_mod_ui_unsupported",
                message: `The Claude Code mod "${focusedPlugin}" is waiting for input in its terminal pane, which Hobotnica cannot show. Disable the mod for sessions run from Hobotnica, or run the task in the Claude Code terminal.`,
              }),
            });
            // Closing ends the CLI process and abandons the held tool call
            // without answering it. Not interrupt: the held CLI may never ack it.
            yield* liveQuery.query.close.pipe(Effect.ignore);
            return;
          }
          yield* ctx.ops.trackClaudeGoal({
            nativeThreadId: liveQuery.nativeThreadId,
            context,
            message,
          });

          if (message.type === "stream_event" && !message.parent_tool_use_id) {
            const event = message.event;
            const reasoning = context.reasoning;
            if (event.type === "message_start") {
              reasoning.messageId = event.message.id;
              reasoning.streamBlocks.clear();
              context.assistant.streamBlocks.clear();
              const usage: ClaudeMessageUsage = event.message.usage ?? {};
              context.streamUsage = { messageId: event.message.id, usage };
              yield* ctx.ops.emitContextUsage(context, usage, true);
            } else if (event.type === "message_delta") {
              const usage: typeof event.usage | null | undefined = event.usage;
              const stream = context.streamUsage;
              if (stream?.usage && usage != null) {
                stream.usage = mergeClaudeStreamUsage(stream.usage, usage);
                yield* ctx.ops.emitContextUsage(context, stream.usage);
              }
            } else if (
              event.type === "content_block_start" &&
              event.content_block.type === "thinking" &&
              reasoning.messageId !== null
            ) {
              const index = reasoning.nextBlockIndex.get(reasoning.messageId) ?? 0;
              reasoning.nextBlockIndex.set(reasoning.messageId, index + 1);
              const itemId = `${reasoning.messageId}:thinking:${index}`;
              reasoning.streamBlocks.set(event.index, itemId);
              yield* ctx.ops.ensureReasoningBlock(context, itemId);
              yield* ctx.ops.reasoningDeltas.append({
                turnId: context.nativeTurnId,
                itemId,
                delta: event.content_block.thinking,
              });
            } else if (
              event.type === "content_block_delta" &&
              event.delta.type === "thinking_delta"
            ) {
              const itemId = reasoning.streamBlocks.get(event.index);
              if (itemId !== undefined) {
                yield* ctx.ops.reasoningDeltas.append({
                  turnId: context.nativeTurnId,
                  itemId,
                  delta: event.delta.thinking,
                });
              }
            } else if (
              event.type === "content_block_start" &&
              event.content_block.type === "text" &&
              reasoning.messageId !== null
            ) {
              const assistant = context.assistant;
              const index = assistant.nextBlockIndex.get(reasoning.messageId) ?? 0;
              assistant.nextBlockIndex.set(reasoning.messageId, index + 1);
              const itemId = `${reasoning.messageId}:text:${index}`;
              assistant.streamBlocks.set(event.index, itemId);
              assistant.lastReply = null;
              assistant.streamItems.set(itemId, {
                startedAt: yield* DateTime.now,
                status: "completed",
                text: null,
              });
              yield* ctx.ops.resolveItemOrdinal(context, itemId);
              yield* ctx.ops.assistantDeltas.append({
                turnId: context.nativeTurnId,
                itemId,
                delta: event.content_block.text,
              });
            } else if (event.type === "content_block_delta" && event.delta.type === "text_delta") {
              const itemId = context.assistant.streamBlocks.get(event.index);
              if (itemId !== undefined) {
                yield* ctx.ops.assistantDeltas.append({
                  turnId: context.nativeTurnId,
                  itemId,
                  delta: event.delta.text,
                });
              }
            } else if (event.type === "content_block_stop") {
              const itemId = reasoning.streamBlocks.get(event.index);
              if (itemId !== undefined) {
                yield* ctx.ops.reasoningDeltas.complete({
                  turnId: context.nativeTurnId,
                  itemId,
                  emitEmpty: false,
                });
                reasoning.streamBlocks.delete(event.index);
              }
              const textItemId = context.assistant.streamBlocks.get(event.index);
              const textItem =
                textItemId === undefined
                  ? undefined
                  : context.assistant.streamItems.get(textItemId);
              if (textItemId !== undefined && textItem !== undefined) {
                textItem.text = yield* ctx.ops.assistantDeltas.complete({
                  turnId: context.nativeTurnId,
                  itemId: textItemId,
                  emitEmpty: false,
                });
                context.assistant.streamBlocks.delete(event.index);
              }
            }
            return;
          }
          // Snapshot text the stream did not deliver, once any of it streamed.
          const unstreamedSnapshotText: Array<string> = [];
          let streamedSnapshotReply: NonNullable<
            ActiveClaudeTurnContext["assistant"]["lastReply"]
          > | null = null;
          if (
            message.type === "assistant" &&
            !message.parent_tool_use_id &&
            !context.reasoning.snapshots.has(message.uuid)
          ) {
            context.reasoning.snapshots.add(message.uuid);
            // The SDK snapshots each completed block; count thinking blocks separately to preserve streamed ids.
            for (const block of message.message.content) {
              if (block.type === "text") {
                const assistant = context.assistant;
                const index = assistant.snapshotBlockIndex.get(message.message.id) ?? 0;
                assistant.snapshotBlockIndex.set(message.message.id, index + 1);
                const itemId = `${message.message.id}:text:${index}`;
                const streamed = assistant.streamItems.get(itemId);
                if (streamed === undefined) {
                  unstreamedSnapshotText.push(block.text);
                } else {
                  const text =
                    streamed.text !== null && (!block.text || block.text === streamed.text)
                      ? streamed.text
                      : yield* ctx.ops.assistantDeltas.complete({
                          turnId: context.nativeTurnId,
                          itemId,
                          ...(block.text ? { finalText: block.text } : {}),
                          emitEmpty: false,
                        });
                  streamed.text = text;
                  if (text.length > 0) {
                    streamedSnapshotReply = {
                      nativeItemId: itemId,
                      text,
                      startedAt: streamed.startedAt,
                    };
                  }
                }
              }
              if (block.type !== "thinking") {
                const update = context.reasoning.lastThinking;
                context.reasoning.lastThinking = null;
                if (
                  block.type === "tool_use" &&
                  update !== null &&
                  update.text.trim() !== "" &&
                  update.messageId === message.message.id &&
                  update.followsThinking &&
                  claudeWritesUpdatesAsThinking(message.message.model)
                ) {
                  yield* ctx.ops.emitAssistantTextArtifacts({
                    context,
                    nativeItemId: update.itemId,
                    text: update.text,
                  });
                }
                continue;
              }
              const index = context.reasoning.snapshotBlockIndex.get(message.message.id) ?? 0;
              context.reasoning.snapshotBlockIndex.set(message.message.id, index + 1);
              const itemId = `${message.message.id}:thinking:${index}`;
              yield* ctx.ops.ensureReasoningBlock(context, itemId);
              const finalText = block.thinking || context.reasoning.blocks.get(itemId)?.text;
              const completedText = yield* ctx.ops.reasoningDeltas.complete({
                turnId: context.nativeTurnId,
                itemId,
                ...(finalText ? { finalText } : {}),
                emitEmpty: false,
              });
              const previous = context.reasoning.lastThinking;
              // Empty thinking from default display still precedes a pre-tool update.
              context.reasoning.lastThinking = {
                messageId: message.message.id,
                itemId,
                text: completedText,
                followsThinking: previous !== null && previous.messageId === message.message.id,
              };
            }
            // A repeated snapshot frame must not re-emit streamed text under its uuid.
            if (streamedSnapshotReply !== null && unstreamedSnapshotText.join("").length === 0) {
              context.assistant.emittedNativeItemIds.add(message.uuid);
            }
          }

          if (message.type === "assistant" && input.replayed !== true) {
            if (message.parent_tool_use_id === null) {
              // CLI notices and API errors arrive as assistant messages from "<synthetic>".
              if (message.message.model && message.message.model !== "<synthetic>") {
                context.rootModels.add(message.message.model);
                context.executedModel = resolveClaudeReportedModelSlug(
                  ctx.adapter.modelCatalog,
                  message.message.model,
                );
              }
              // Subagent uuids exist only in the sidechain transcript, so resume and fork cannot target them.
              context.nativeMessageCursor = message.uuid;
              context.latestAssistantRateLimit =
                message.error === "rate_limit" ? { type: null, resetAt: null } : null;
              if (message.error === "rate_limit" && isClaudeBlockedAssistantRateLimit(message)) {
                const info = message.api_error_params.rate_limit_info;
                const overageAllowed =
                  info.overageStatus === "allowed" ||
                  info.overageStatus === "allowed_warning" ||
                  info.isUsingOverage === true ||
                  info.overageInUse === true;
                if (!overageAllowed) {
                  context.latestAssistantRateLimit = {
                    type: typeof info.rateLimitType === "string" ? info.rateLimitType : "unknown",
                    resetAt: claudeUsageLimitResetAt(info.resetsAt),
                  };
                }
              }
              if (message.error === "authentication_failed") {
                context.authenticationFailureMessage = claudeSignedOutMessage({
                  configDir: adapterOptions.environment.CLAUDE_CONFIG_DIR,
                  cwd: path.resolve(context.input.runtimePolicy.cwd ?? "."),
                });
              }
            }
          }

          if (
            message.type === "system" &&
            message.subtype === "status" &&
            (message.compact_result !== undefined ||
              (message.status === null && message.permissionMode === undefined))
          ) {
            // The CLI reports a compaction it aborted for our interrupt as failed.
            const failed =
              message.compact_result === "failed" &&
              !(yield* Ref.get(interruptedTurns)).has(context.providerTurnId);
            if (message.compact_result !== undefined) {
              context.compactionFailure = failed ? { message: message.compact_error } : null;
            }
            if (context.compaction?.status === "running") {
              const now = yield* DateTime.now;
              context.compaction = {
                ...context.compaction,
                status:
                  message.compact_result === "success"
                    ? "completed"
                    : failed
                      ? "failed"
                      : "interrupted",
                title:
                  message.compact_result === "success"
                    ? "Context compacted"
                    : failed
                      ? "Context compaction failed"
                      : "Context compaction stopped",
                ...(failed && message.compact_error ? { summary: message.compact_error } : {}),
                completedAt: now,
                updatedAt: now,
              };
              yield* ctx.ops.emitProviderEvent({
                type: "turn_item.updated",
                driver: CLAUDE_PROVIDER,
                turnItem: context.compaction,
              });
              if (message.compact_result !== "success") {
                context.compaction = null;
                const budget = pdfBudgets.get(context.nativeThreadId);
                if (budget !== undefined) budget.compacting = null;
              }
            }
          }

          // Every trigger discards the conversation, so reset whatever the trigger is.
          if (message.type === "conversation_reset") {
            deliveredAppContext.set(context.nativeThreadId, new Map());
            context.appContextOffered = undefined;
            if (context.streamUsage !== null) context.streamUsage.usage = null;
            context.compactionTokens = 0;
            yield* ctx.ops.emitContextUsage(context, 0);
            return;
          }

          if (
            message.type === "system" &&
            (message.subtype === "compact_boundary" ||
              (message.subtype === "status" && message.status === "compacting"))
          ) {
            if (message.subtype === "status" && context.compaction?.status === "running") return;
            const now = yield* DateTime.now;
            const nativeItemId = message.uuid;
            const compaction =
              (message.subtype === "compact_boundary" ? context.compaction : null) ??
              ({
                id: idAllocator.derive.turnItemFromProviderItem({
                  driver: CLAUDE_PROVIDER,
                  nativeItemId,
                }),
                threadId: context.input.threadId,
                runId: context.input.runId,
                nodeId: context.input.rootNodeId,
                providerThreadId: context.input.providerThread.id,
                providerTurnId: context.providerTurnId,
                nativeItemRef: strongNativeRef(CLAUDE_PROVIDER, nativeItemId),
                parentItemId: null,
                ordinal: yield* ctx.ops.resolveItemOrdinal(context, nativeItemId),
                type: "compaction",
                driver: CLAUDE_PROVIDER,
                status: "running",
                title: "Compacting context",
                startedAt: now,
                completedAt: null,
                updatedAt: now,
              } satisfies OrchestrationV2TurnItem);
            if (message.subtype === "status") {
              const budget = pdfBudgets.get(context.nativeThreadId);
              // Offers made while compaction runs are outside the history it
              // removes. Pending reservations must survive its boundary too.
              if (budget !== undefined) budget.compacting = { ...budget.committed };
              context.compaction = compaction;
              yield* ctx.ops.emitProviderEvent({
                type: "turn_item.updated",
                driver: CLAUDE_PROVIDER,
                turnItem: compaction,
              });
              return;
            }
            const budget = pdfBudgets.get(context.nativeThreadId);
            if (budget !== undefined) {
              // Aggregate persisted usage cannot identify attachments in a
              // preserved segment. Retain it conservatively on partial compacts.
              if (
                message.compact_metadata.preserved_segment === undefined &&
                message.compact_metadata.preserved_messages === undefined
              ) {
                const compacted = budget.compacting ?? { ...budget.committed };
                budget.committed.pages -= compacted.pages;
                budget.committed.bytes -= compacted.bytes;
              }
              budget.compacting = null;
              yield* ctx.ops.persistAttachmentBudget(context.nativeThreadId);
            }
            deliveredAppContext.set(context.nativeThreadId, new Map());
            context.appContextOffered = undefined;
            if (context.streamUsage !== null) context.streamUsage.usage = null;
            const postTokens = message.compact_metadata.post_tokens;
            const afterTokenCount =
              typeof postTokens === "number" && Number.isFinite(postTokens) && postTokens > 0
                ? Math.round(postTokens)
                : undefined;
            context.compactionTokens = afterTokenCount;
            if (afterTokenCount !== undefined)
              yield* ctx.ops.emitContextUsage(context, afterTokenCount);
            yield* ctx.ops.emitProviderEvent({
              type: "turn_item.updated",
              driver: CLAUDE_PROVIDER,
              turnItem: {
                ...compaction,
                status: "completed",
                title: "Context compacted",
                completedAt: compaction.completedAt ?? now,
                updatedAt: now,
                ...(message.compact_metadata.pre_tokens === undefined
                  ? {}
                  : { beforeTokenCount: message.compact_metadata.pre_tokens }),
                ...(afterTokenCount === undefined ? {} : { afterTokenCount }),
              },
            });
            context.compaction = null;
            return;
          }

          if (
            message.type === "system" &&
            (message.subtype === "model_refusal_fallback" ||
              (message.subtype === "informational" && message.level !== "info"))
          ) {
            context.assistant.noticeTexts.add(message.content);
            // A Stop hook's systemMessage arrives as a passive notice after every turn.
            // Warnings and notices that prevent continuation explain a blocked turn.
            if (
              message.subtype === "informational" &&
              message.level === "notice" &&
              message.content.startsWith("Stop says: ") &&
              message.prevent_continuation !== true
            ) {
              return;
            }
            const now = yield* DateTime.now;
            const nativeItemId = message.uuid;
            yield* ctx.ops.emitProviderEvent({
              type: "turn_item.updated",
              driver: CLAUDE_PROVIDER,
              turnItem: {
                id: idAllocator.derive.turnItemFromProviderItem({
                  driver: CLAUDE_PROVIDER,
                  nativeItemId,
                }),
                threadId: context.input.threadId,
                runId: context.input.runId,
                nodeId: context.input.rootNodeId,
                providerThreadId: context.input.providerThread.id,
                providerTurnId: context.providerTurnId,
                nativeItemRef: strongNativeRef(CLAUDE_PROVIDER, nativeItemId),
                parentItemId: null,
                ordinal: yield* ctx.ops.resolveItemOrdinal(context, nativeItemId),
                type: "system_notice",
                status: "completed",
                title: message.content,
                message: message.content,
                startedAt: now,
                completedAt: now,
                updatedAt: now,
              },
            });
            return;
          }

          if (message.type === "system" && message.subtype === "api_retry") {
            const updatedAt = yield* DateTime.now;
            const previous = (yield* Ref.get(providerRetries)).get(context.providerTurnId);
            const retry: OrchestrationV2ProviderRetry = {
              attempt: Math.max(1, Math.trunc(message.attempt)),
              maxAttempts: Math.max(1, Math.trunc(message.max_retries)),
              retryDelayMs: Math.max(0, Math.trunc(message.retry_delay_ms)),
            };
            const failure = providerFailureFromApiRetry(message);
            const itemOrdinal =
              previous?.itemOrdinal ??
              (yield* ctx.ops.resolveItemOrdinal(
                context,
                `terminal-failure:${context.providerTurnId}`,
              ));
            const state: ActiveClaudeProviderRetry = {
              retry,
              failure,
              startedAt: previous?.startedAt ?? updatedAt,
              itemOrdinal,
            };
            yield* Ref.update(providerRetries, (current) => {
              const updated = new Map(current);
              updated.set(context.providerTurnId, state);
              return updated;
            });
            yield* ctx.ops.emitProviderEvent({
              type: "turn_item.updated",
              driver: CLAUDE_PROVIDER,
              turnItem: makeProviderRetryTurnItem({
                driver: CLAUDE_PROVIDER,
                threadId: context.input.threadId,
                runId: context.input.runId,
                nodeId: context.input.rootNodeId,
                providerThreadId: context.input.providerThread.id,
                providerTurnId: context.providerTurnId,
                itemOrdinal,
                failure,
                retry,
                status: "running",
                startedAt: state.startedAt,
                updatedAt,
              }),
            });
            if (previous === undefined) {
              yield* ctx.ops
                .failExpiredProviderRetry(context, state.startedAt)
                .pipe(Effect.delay(PROVIDER_RETRY_BUDGET_MS), Effect.forkIn(sessionScope));
            }
            return;
          }

          if (message.type === "assistant" && input.replayed !== true) {
            if (message.message.model !== "<synthetic>") {
              const now = yield* DateTime.now;
              yield* ctx.ops.completeProviderRetry(context, now);
            }
            // CLI-generated <synthetic> frames report zero usage, not context usage.
            if (
              message.parent_tool_use_id === null &&
              message.message.usage != null &&
              message.message.model !== "<synthetic>"
            ) {
              const snapshotUsage = message.message.usage;
              const stream = context.streamUsage;
              if (stream === null || stream.messageId !== message.message.id) {
                context.streamUsage = { messageId: message.message.id, usage: snapshotUsage };
                yield* ctx.ops.emitContextUsage(context, snapshotUsage);
              } else if (
                stream.usage !== null &&
                claudeMessageInputTokens(stream.usage) <= 0 &&
                claudeMessageInputTokens(snapshotUsage) > 0
              ) {
                stream.usage = {
                  ...snapshotUsage,
                  output_tokens: Math.max(
                    optionalClaudeUsageTokenCount(snapshotUsage.output_tokens) ?? 0,
                    optionalClaudeUsageTokenCount(stream.usage.output_tokens) ?? 0,
                  ),
                };
                yield* ctx.ops.emitContextUsage(context, stream.usage);
              }
            }
            const parentToolUseId = message.parent_tool_use_id;
            const snapshotModel =
              typeof message.message.model === "string" ? message.message.model.trim() : "";
            // "<synthetic>" identifies CLI notices, not the subagent model.
            const model =
              snapshotModel.length === 0 || snapshotModel === "<synthetic>"
                ? undefined
                : canonicalClaudeSubagentModel(ctx.adapter.modelCatalog, snapshotModel);
            if (parentToolUseId !== null && model !== undefined) {
              const subagent = yield* ctx.ops.resolveSubagentByToolUseId(context, parentToolUseId);
              if (subagent === undefined) {
                rememberPendingClaudeSubagentLaunch(
                  pendingSubagentLaunchesByToolUseId,
                  parentToolUseId,
                  { model },
                );
              } else if (subagent.task.status === "running" && subagent.task.model !== model) {
                yield* ctx.ops.updateClaudeSubagentNode({
                  context,
                  taskId: subagent.task.nativeTaskRef?.nativeId ?? String(subagent.task.id),
                  toolUseId: parentToolUseId,
                  model,
                  status: subagent.task.status,
                });
              }
            }
          }

          const frameParentToolUseId = parentToolUseIdFromSdkMessage(message);
          if (
            frameParentToolUseId !== null &&
            (yield* ctx.ops.resolveSubagentByToolUseId(context, frameParentToolUseId)) === undefined
          ) {
            const droppedToolUseId = yield* Ref.modify(
              pendingSubagentFramesByToolUseId,
              (current) => {
                const frames = current.get(frameParentToolUseId) ?? [];
                if (frames.length >= PENDING_CLAUDE_SUBAGENT_FRAME_CAP) {
                  return [frameParentToolUseId, current] as const;
                }
                const next = new Map(current).set(frameParentToolUseId, [...frames, message]);
                const oldest = next.keys().next();
                if (next.size > PENDING_CLAUDE_SUBAGENT_CAP && !oldest.done) {
                  next.delete(oldest.value);
                  return [oldest.value, next] as const;
                }
                return [null, next] as const;
              },
            );
            if (droppedToolUseId !== null) {
              yield* Effect.logWarning("orchestration-v2.claude-subagent-frames-dropped", {
                providerTurnId: context.providerTurnId,
                parentToolUseId: droppedToolUseId,
              });
            }
            return;
          }

          if (isClaudeBackgroundTasksChangedMessage(message)) {
            yield* ctx.ops.applyBackgroundTaskRosterMessage({
              nativeThreadId: liveQuery.nativeThreadId,
              message,
              activeContext: context,
            });
            return;
          }

          if (message.type === "system" && message.subtype === "task_started") {
            if (isClaudeNonSubagentTask(message)) {
              const tailedCall =
                message.tool_use_id === undefined
                  ? undefined
                  : ctx.ops.findToolCall(context, message.tool_use_id);
              if (
                liveQuery.taskOutputRoot !== undefined &&
                message.task_type === "local_bash" &&
                // Older Claude Code builds omit the flag on foreground calls.
                message.is_backgrounded !== true &&
                tailedCall?.classification.itemType === "command_execution" &&
                !taskOutputTails.has(tailedCall.nativeItemId)
              ) {
                const itemId = idAllocator.derive.turnItemFromProviderItem({
                  driver: CLAUDE_PROVIDER,
                  nativeItemId: tailedCall.nativeItemId,
                });
                const stop = yield* Deferred.make<void>();
                const fiber = yield* tailClaudeTaskOutput({
                  root: liveQuery.taskOutputRoot,
                  sessionId: message.session_id,
                  taskId: message.task_id,
                  stop,
                  onChunk: (chunk) =>
                    ctx.ops.emitProviderEvent({
                      type: "command_output.delta",
                      driver: CLAUDE_PROVIDER,
                      threadId: tailedCall.threadId,
                      itemId,
                      chunk,
                    }),
                }).pipe(
                  Effect.provideService(FileSystem.FileSystem, fileSystem),
                  Effect.provideService(Path.Path, path),
                  Effect.forkIn(sessionScope),
                );
                taskOutputTails.set(tailedCall.nativeItemId, { fiber, stop });
              }
              context.ignoredTaskIds.add(message.task_id);
              yield* ctx.ops.applyBackgroundTaskRosterMessage({
                nativeThreadId: liveQuery.nativeThreadId,
                message,
                activeContext: context,
              });
            } else {
              const launch =
                message.tool_use_id === undefined
                  ? undefined
                  : pendingSubagentLaunchesByToolUseId.get(message.tool_use_id);
              if (message.tool_use_id !== undefined) {
                pendingSubagentLaunchesByToolUseId.delete(message.tool_use_id);
              }
              const owner =
                launch?.ownerToolUseId === undefined
                  ? undefined
                  : yield* ctx.ops.resolveSubagentByToolUseId(context, launch.ownerToolUseId);
              // Nested subagents default to their owner's model.
              const model = launch?.model ?? owner?.task.model ?? undefined;
              if (
                message.is_backgrounded === true &&
                !(yield* ctx.ops.isNestedSubagentTask(message.task_id))
              ) {
                yield* Ref.update(backgroundedSubagentTaskIds, (current) =>
                  new Set(current).add(message.task_id),
                );
              }
              yield* ctx.ops.recoverResumedClaudeSubagent({
                context,
                nativeThreadId: liveQuery.nativeThreadId,
                taskId: message.task_id,
                toolUseId: message.tool_use_id,
                title: message.description,
              });
              const isWorkflow =
                claudeTaskTypeFromSdkMessage(message) === CLAUDE_WORKFLOW_TASK_TYPE;
              const workflowName = isWorkflow ? text(field(message, "workflow_name")) : undefined;

              yield* ctx.ops.updateClaudeSubagentNode({
                context,
                taskId: message.task_id,
                ...(message.task_type === undefined ? {} : { nativeTaskType: message.task_type }),
                ...(message.tool_use_id === undefined ? {} : { toolUseId: message.tool_use_id }),
                ...(message.prompt === undefined ? {} : { prompt: message.prompt }),
                ...(model === undefined ? {} : { model }),
                ...(launch?.effort === undefined ? {} : { effort: launch.effort }),
                ...(owner === undefined ? {} : { owner }),
                ...(isWorkflow
                  ? {
                      workflowFrame: message,
                      ...(workflowName === undefined ? {} : { workflowName }),
                    }
                  : {}),

                title: message.description,
                status: "running",
                reopen: true,
                ...(message.run_id === undefined ? {} : { nativeRunId: message.run_id }),
              });
              const forkedSkillToolUseId = claudeForkedSkillToolUseId(message);
              if (forkedSkillToolUseId !== undefined) {
                forkedSkillToolUseIdsByTaskId.set(message.task_id, forkedSkillToolUseId);
                yield* Ref.update(sessionSubagentTaskIdsByToolUseId, (current) =>
                  new Map(current).set(forkedSkillToolUseId, message.task_id),
                );
                const previous = forkedSkillTranscripts.get(forkedSkillToolUseId);
                if (previous !== undefined) yield* Fiber.interrupt(previous.fiber);
                const shownUuids = new Set<string>();
                const finish = yield* Deferred.make<void>();
                const fiber = yield* ctx.ops
                  .followForkedSkillTranscript(context, message.task_id, shownUuids, finish)
                  .pipe(Effect.forkIn(sessionScope));
                forkedSkillTranscripts.set(forkedSkillToolUseId, { fiber, shownUuids, finish });
              }
              yield* Ref.update(wakeBuffers, (current) => {
                const entry = current.get(liveQuery.nativeThreadId);
                if (entry === undefined) return current;
                const replayIndex = entry.messages.indexOf(message);
                const messages = entry.messages.filter(
                  (buffered, index) =>
                    !(
                      (replayIndex === -1 || index < replayIndex) &&
                      buffered.type === "system" &&
                      (buffered.subtype === "task_started" ||
                        buffered.subtype === "task_notification") &&
                      buffered.task_id === message.task_id
                    ),
                );
                return messages.length === entry.messages.length
                  ? current
                  : new Map(current).set(liveQuery.nativeThreadId, { ...entry, messages });
              });
            }
          }

          if (
            message.type === "system" &&
            (message.subtype as string) === "session_title_changed" &&
            "title" in message &&
            typeof message.title === "string"
          ) {
            context.nativeSessionTitle = normalizeClaudeSessionTitle(message.title);
          }

          if (
            message.type === "result" &&
            message.subtype === "success" &&
            !message.is_error &&
            message.local_command === "rename" &&
            context.nativeSessionTitle !== null
          ) {
            const title = context.nativeSessionTitle;
            context.nativeSessionTitle = null;
            // The native session already has this title; the next turn must not send it back.
            appliedSessionTitles.set(liveQuery.nativeThreadId, title);
            if (title !== context.input.appThread.title) {
              yield* ctx.ops.emitProviderEvent({
                type: "app_thread.created",
                driver: CLAUDE_PROVIDER,
                appThread: { ...context.input.appThread, title },
              });
            }
          }

          if (message.type === "system" && message.subtype === "task_progress") {
            const progress = message.description.trim();
            const isBackgroundTask = yield* ctx.ops.hasPendingBackgroundTaskOnNativeThread(
              liveQuery.nativeThreadId,
              message.task_id,
            );
            const carriesWorkflowTelemetry = hasClaudeWorkflowSnapshot(message);
            const isWorkflowCoordinator =
              (yield* Ref.get(sessionSubagentsByTaskId)).get(message.task_id)?.task.workflow !==
              undefined;
            if (
              (carriesWorkflowTelemetry || (progress.length > 0 && !isWorkflowCoordinator)) &&
              !context.ignoredTaskIds.has(message.task_id) &&
              !isBackgroundTask
            ) {
              yield* ctx.ops.updateClaudeSubagentNode({
                context,
                taskId: message.task_id,
                ...(message.tool_use_id === undefined ? {} : { toolUseId: message.tool_use_id }),
                ...(progress.length === 0 ? {} : { progress }),
                workflowFrame: message,
                status: "running",
              });
            }
          }

          if (message.type === "system" && message.subtype === "task_notification") {
            const isRegistered = (yield* Ref.get(sessionSubagentsByTaskId)).has(message.task_id);
            // A task whose start is still held for the next wake drain has no
            // node to finish yet; hold its outcome behind that start, or the
            // drain replays the start alone and the task stays running.
            if (!isRegistered) {
              yield* Ref.update(wakeBuffers, (current) => {
                const entry = current.get(liveQuery.nativeThreadId);
                if (
                  entry === undefined ||
                  entry.messages.includes(message) ||
                  !entry.messages.some(
                    (buffered) =>
                      buffered.type === "system" &&
                      buffered.subtype === "task_started" &&
                      buffered.task_id === message.task_id,
                  )
                ) {
                  return current;
                }
                return new Map(current).set(liveQuery.nativeThreadId, {
                  ...entry,
                  messages: [...entry.messages, message],
                });
              });
            }
            if (!appliedSubagentOutcomes.has(message) && isRegistered) {
              yield* ctx.ops.discardBufferedSubagentStarts(
                liveQuery.nativeThreadId,
                message.task_id,
                message,
              );
            }
            const wasBackgroundTask = yield* ctx.ops.isKnownOpaqueBackgroundTaskOnNativeThread(
              liveQuery.nativeThreadId,
              message.task_id,
            );
            if (!isClaudeProviderContinuationTurn(context.input)) {
              if (wasBackgroundTask) {
                yield* ctx.ops.recordWakeReport(
                  liveQuery.nativeThreadId,
                  message.task_id,
                  yield* ctx.ops.opaqueTaskWakeReport(liveQuery.nativeThreadId, message),
                );
              } else if (
                !wasBackgroundTask &&
                (yield* Ref.get(backgroundedSubagentTaskIds)).has(message.task_id)
              ) {
                const registered = (yield* Ref.get(sessionSubagentsByTaskId)).get(message.task_id);
                yield* ctx.ops.recordWakeReport(liveQuery.nativeThreadId, message.task_id, {
                  kind: "subagent",
                  label: registered?.task.title ?? undefined,
                  outcome: ctx.ops.claudeTaskOutcome(message.status),
                  childThreadId: registered?.childThreadId,
                });
              }
            }
            yield* Ref.update(backgroundedSubagentTaskIds, (current) => {
              if (!current.has(message.task_id)) return current;
              const updated = new Set(current);
              updated.delete(message.task_id);
              return updated;
            });
            yield* ctx.ops.applyBackgroundTaskRosterMessage({
              nativeThreadId: liveQuery.nativeThreadId,
              message,
              activeContext: context,
            });
            if (
              !wasBackgroundTask &&
              !context.ignoredTaskIds.has(message.task_id) &&
              !appliedSubagentOutcomes.has(message)
            ) {
              // A forked skill's summary is only its name; its last reply is the report.
              const result = forkedSkillToolUseIdsByTaskId.delete(message.task_id)
                ? ((yield* Ref.get(sessionSubagentsByTaskId)).get(message.task_id)
                    ?.lastAssistantText ?? undefined)
                : message.summary;
              yield* ctx.ops.updateClaudeSubagentNode({
                context,
                taskId: message.task_id,
                ...(message.tool_use_id === undefined ? {} : { toolUseId: message.tool_use_id }),
                workflowFrame: message,
                nativeOutcome: message,
                ...(result === undefined ? {} : { result }),
                status:
                  message.status === "completed"
                    ? "completed"
                    : message.status === "stopped"
                      ? "cancelled"
                      : "failed",
              });
            }
            if (wasBackgroundTask) {
              yield* ctx.ops.clearOpaqueBackgroundTaskReplayTombstone(
                liveQuery.nativeThreadId,
                message.task_id,
              );
            }
          }

          const toolPresentations = claudeToolPresentationsFromAssistantMessage(message);
          for (const toolUse of claudeToolUseBlocksFromAssistantMessage(message)) {
            const nativeToolInput = claudeNativeToolInputFromUnknown(toolUse.input);
            if (toolUse.name === "Agent") {
              rememberClaudeSubagentLaunch(
                ctx.adapter.modelCatalog,
                context,
                pendingSubagentLaunchesByToolUseId,
                toolUse.id,
                nativeToolInput,
                parentToolUseIdFromSdkMessage(message),
              );
              continue;
            }
            if (toolUse.name === "TodoWrite" && parentToolUseIdFromSdkMessage(message) === null) {
              yield* ctx.ops
                .emitClaudePlanProjection({
                  context,
                  nativeItemId: toolUse.id,
                  kind: "todo_list",
                  steps: claudeTodoSteps(nativeToolInput),
                })
                .pipe(Effect.orDie);
            }
            yield* ctx.ops.ensureToolCallStarted({
              context,
              nativeItemId: toolUse.id,
              toolName: toolUse.name,
              toolInput: nativeToolInput,
              parentToolUseId: parentToolUseIdFromSdkMessage(message),
              presentation:
                toolPresentations.get(toolUse.id) ??
                mcpToolPresentation({
                  toolName: toolUse.name.replace(/^mcp__claude_ai_/u, "mcp__"),
                }),
            });
            const heldPlan = heldProposedPlansByToolUseId.get(toolUse.id);
            if (heldPlan !== undefined) {
              heldProposedPlansByToolUseId.delete(toolUse.id);
              yield* ctx.ops
                .emitClaudePlanProjection({
                  context,
                  nativeItemId: toolUse.id,
                  kind: "proposed_plan",
                  markdown: heldPlan,
                })
                .pipe(Effect.orDie);
            }
          }

          for (const { toolResult, output } of claudeToolResultEntriesFromMessage(message)) {
            // A foreground fork's stream opens with a placeholder result for its own launch call.
            if (parentToolUseIdFromSdkMessage(message) === toolResult.tool_use_id) continue;
            const subagent = yield* ctx.ops.resolveSubagentByToolUseId(
              context,
              toolResult.tool_use_id,
            );
            const runHandles = parseClaudeWorkflowRunHandles(claudeNativeToolOutputValue(output));
            if (subagent !== undefined && runHandles !== undefined) {
              yield* ctx.ops.updateClaudeSubagentNode({
                context,
                taskId: subagent.task.nativeTaskRef?.nativeId ?? String(subagent.task.id),
                toolUseId: toolResult.tool_use_id,
                workflowRunHandles: runHandles,
                status: "running",
              });
            }
            // Resume tool results only acknowledge delivery; only Agent launch results may settle subagents.
            // Agent tool_uses project as subagent rows and never enter toolCalls.
            if (
              subagent !== undefined &&
              ctx.ops.findToolCall(context, toolResult.tool_use_id) === undefined
            ) {
              if (!claudeToolResultSettlesSubagent(toolResult, output)) continue;
              const result = claudeSubagentResultText(output);
              yield* ctx.ops.updateClaudeSubagentNode({
                context,
                taskId: subagent.task.nativeTaskRef?.nativeId ?? String(subagent.task.id),
                toolUseId: toolResult.tool_use_id,
                ...(result.length === 0 ? {} : { result }),
                status: isClaudeToolResultError(toolResult) ? "failed" : "completed",
              });
              continue;
            }
            const parentToolUseId = parentToolUseIdFromSdkMessage(message);
            const toolCall =
              ctx.ops.findToolCall(context, toolResult.tool_use_id) ??
              (yield* ctx.ops.ensureToolCallStarted({
                context,
                nativeItemId: toolResult.tool_use_id,
                toolName: toolNameFromClaudeToolResult(toolResult),
                toolInput: EMPTY_CLAUDE_NATIVE_TOOL_INPUT,
                parentToolUseId,
              }));
            const appOutput =
              parentToolUseId === null &&
              toolCall.runId !== null &&
              !isClaudeToolResultError(toolResult)
                ? yield* ctx.ops.captureClaudeMcpApp({ liveQuery, toolCall, output })
                : undefined;
            yield* ctx.ops.settleToolCall({
              context,
              toolCall,
              registry: ctx.ops.toolCallsFor(context, toolCall),
              message,
              toolResult,
              output:
                appOutput ??
                (toolCall.toolName.startsWith("mcp__") ? withoutForgedMcpApp(output) : output),
              completedAt: yield* DateTime.now,
            });
            // Subagents write to the session's shared task store, so their
            // task tools update the parent turn's list. Failed or never-run
            // calls changed nothing.
            if (
              claudeToolNonExecutionKind(message, toolResult.tool_use_id) === undefined &&
              !isClaudeToolResultError(toolResult) &&
              CLAUDE_TASK_TOOL_NAMES.has(toolCall.toolName)
            ) {
              const taskLists = yield* Ref.get(taskListsByNativeThread);
              const knownTaskList = taskLists.get(liveQuery.nativeThreadId);
              const outputValue = claudeNativeToolOutputValue(output);
              // A structured TaskList already supplies a snapshot. Anything else, including
              // a subagent's text-only TaskList, needs Claude's persisted list once;
              // afterward the cache also records an unavailable store.
              const storedTaskList =
                !taskLists.has(liveQuery.nativeThreadId) &&
                !(
                  toolCall.toolName === "TaskList" &&
                  Array.isArray(claudeTaskField(outputValue, "tasks"))
                )
                  ? yield* readClaudeTaskList({
                      environment: adapterOptions.environment,
                      cwd: context.input.runtimePolicy.cwd,
                      nativeThreadId: liveQuery.nativeThreadId,
                    }).pipe(
                      Effect.provideService(FileSystem.FileSystem, fileSystem),
                      Effect.provideService(Path.Path, path),
                    )
                  : undefined;
              const taskList =
                applyClaudeTaskTool(
                  knownTaskList ?? storedTaskList ?? new Map(),
                  toolCall.toolName,
                  claudeNativeToolInputValue(toolCall.input),
                  outputValue,
                ) ?? storedTaskList;
              yield* Ref.set(
                taskListsByNativeThread,
                new Map(taskLists).set(liveQuery.nativeThreadId, taskList ?? knownTaskList),
              );
              if (taskList !== undefined) {
                yield* ctx.ops
                  .emitClaudePlanProjection({
                    context,
                    nativeItemId: `claude-tasks:${context.providerTurnId}`,
                    kind: "todo_list",
                    steps: claudeTaskSteps(taskList),
                  })
                  .pipe(Effect.orDie);
              }
            }
          }

          const assistantParentToolUseId = parentToolUseIdFromSdkMessage(message);
          if (message.type === "assistant" && assistantParentToolUseId !== null) {
            const thinking = message.message.content.flatMap((block) =>
              block.type === "thinking" && block.thinking.trim().length > 0 ? [block.thinking] : [],
            );
            const subagent =
              thinking.length === 0
                ? undefined
                : yield* ctx.ops.resolveSubagentByToolUseId(context, assistantParentToolUseId);
            if (subagent !== undefined) {
              yield* ctx.ops.emitSubagentThinking(
                ctx.ops.subagentProjectionTarget(subagent),
                message,
                yield* DateTime.now,
              );
            }
          }
          const assistantText = assistantTextFromSdkMessage(message);
          if (message.type === "assistant" && assistantParentToolUseId === null) {
            context.assistant.lastReply = streamedSnapshotReply;
          }
          if (
            assistantText !== null &&
            assistantText.text.length > 0 &&
            assistantParentToolUseId !== null
          ) {
            const subagent = yield* ctx.ops.resolveSubagentByToolUseId(
              context,
              assistantParentToolUseId,
            );
            if (subagent === undefined) {
              return;
            }
            const now = yield* DateTime.now;
            const nativeMessageId =
              message.type === "assistant" && typeof message.message.id === "string"
                ? message.message.id
                : null;
            subagent.lastAssistantText =
              nativeMessageId !== null && nativeMessageId === subagent.lastAssistantMessageId
                ? `${subagent.lastAssistantText ?? ""}\n${assistantText.text}`
                : assistantText.text;
            subagent.lastAssistantMessageId = nativeMessageId;
            yield* ctx.ops.emitSubagentConversationMessage({
              nativeItemId: assistantText.nativeItemId,
              threadId: subagent.childThreadId,
              rootNodeId: subagent.childRootNodeId,
              role: "assistant",
              text: assistantText.text,
              ordinal: ++subagent.nextChildItemOrdinal,
              now,
            });
            return;
          }
          if (isClaudeGoalAcknowledgement(message)) {
            // The CLI repeats a local command's output as the turn's result text.
            if (assistantText !== null) {
              context.assistant.noticeTexts.add(normalizeClaudeResultText(assistantText.text));
            }
            return;
          }
          // Claude Code echoes /compact's stdout ("Not enough messages to compact.") as a
          // synthetic assistant message. The compaction item reports that outcome; it is not a
          // reply.
          if (
            message.type === "assistant" &&
            "local_command_source" in message &&
            isCompactionCommandMessage({ role: "user", ...context.input.message })
          ) {
            return;
          }
          if (assistantText !== null && assistantText.text.length > 0) {
            const text =
              streamedSnapshotReply === null ? assistantText.text : unstreamedSnapshotText.join("");
            if (text.length === 0) return;
            const startedAt = yield* ctx.ops.emitAssistantTextArtifacts({
              context,
              nativeItemId: assistantText.nativeItemId,
              text,
            });
            if (startedAt !== undefined) {
              context.assistant.lastReply = {
                nativeItemId: assistantText.nativeItemId,
                text,
                startedAt,
              };
            }
            return;
          }

          if (
            isClaudeTaskNotificationOriginResult(message) &&
            !isClaudeProviderContinuationTurn(context.input) &&
            message.num_turns === 0
          ) {
            yield* Effect.logDebug("orchestration-v2.claude-task-notification-result-dropped", {
              providerTurnId: context.providerTurnId,
              num_turns: message.num_turns,
              stop_reason: message.stop_reason,
              terminal_reason: message.terminal_reason,
              uuid: message.uuid,
              session_id: message.session_id,
              createdBy: context.input.message.createdBy,
              creationSource: context.input.message.creationSource,
            });
            return;
          }

          if (
            isClaudeTaskNotificationOriginResult(message) &&
            !isClaudeProviderContinuationTurn(context.input)
          ) {
            yield* ctx.ops.clearWakeReports(liveQuery.nativeThreadId);
            yield* Effect.logInfo("orchestration-v2.claude-task-notification-result-accepted", {
              providerTurnId: context.providerTurnId,
              num_turns: message.num_turns,
              stop_reason: message.stop_reason,
              terminal_reason: message.terminal_reason,
              uuid: message.uuid,
              session_id: message.session_id,
              createdBy: context.input.message.createdBy,
              creationSource: context.input.message.creationSource,
            });
          }

          const resultText =
            message.type === "result" &&
            ((message.subtype === "success" && message.is_error) ||
              terminalStatusFromResult(message) === "failed")
              ? null
              : resultTextFromSdkMessage(message);
          if (
            // A /compact's result text reports the compaction ("Not enough messages to
            // compact."), which its compaction item already carries; it is not a reply.
            !(
              message.type === "result" &&
              message.subtype === "success" &&
              message.local_command === "compact"
            ) &&
            context.assistant.emittedNativeItemIds.size === 0 &&
            context.assistant.fallbackText.length === 0 &&
            resultText !== null &&
            resultText.text.length > 0 &&
            !context.assistant.noticeTexts.has(resultText.text) &&
            !context.assistant.noticeTexts.has(normalizeClaudeResultText(resultText.text))
          ) {
            context.assistant.fallbackText = resultText.text;
            context.assistant.fallbackNativeItemId = resultText.nativeItemId;
          }

          if (message.type === "result") {
            if (context === (yield* Ref.get(activeTurn))) {
              yield* ctx.ops.announceMcpSignIns(liveQuery, context);
            }
            const contextUsage = context.streamUsage?.usage ?? context.compactionTokens;
            if (resultsReportingNewContextWindow.has(message) && contextUsage !== undefined) {
              yield* ctx.ops.emitContextUsage(context, contextUsage);
            }
            const completedAt = yield* DateTime.now;
            const interrupted = (yield* Ref.get(interruptedTurns)).has(context.providerTurnId);
            const wasSteered = (yield* Ref.get(steeredTurns)).has(context.providerTurnId);
            ctx.ops.absorbHeldResult(context);
            if (!interrupted && wasSteered && isClaudeActiveSteeringAbortResult(message)) {
              const cutOffReply = context.assistant.lastReply;
              context.assistant.lastReply = null;
              if (message.terminal_reason === "aborted_streaming") {
                yield* ctx.ops.cutOffStreamedText(context);
              }
              if (message.terminal_reason === "aborted_streaming" && cutOffReply !== null) {
                yield* ctx.ops.publishAssistantArtifacts({
                  context,
                  ...cutOffReply,
                  status: "interrupted",
                  completedAt,
                });
              }
              context.steeredSegmentUsage.push(message.usage);
              context.steeredLedgerUsage = addClaudeLedgerUsage(
                context.steeredLedgerUsage,
                resultLedgerUsage.get(message),
              );
              return;
            }
            yield* Ref.update(steeredTurns, (current) => {
              const next = new Set(current);
              next.delete(context.providerTurnId);
              return next;
            });
            for (const taskId of context.subagentsByTaskId.keys()) {
              const model = yield* ctx.ops.transcriptModel(
                context,
                liveQuery.nativeThreadId,
                taskId,
              );
              const status = (yield* Ref.get(sessionSubagentsByTaskId)).get(taskId)?.task.status;
              if (
                model !== undefined &&
                (status === "completed" || status === "failed" || status === "cancelled")
              ) {
                yield* ctx.ops.updateClaudeSubagentNode({ context, taskId, model, status });
              }
            }
            if (!isClaudeProviderContinuationTurn(context.input)) {
              yield* ctx.ops.markAbsorbedWake(liveQuery.nativeThreadId);
            }
            const usageLimited =
              context.authenticationFailureMessage === undefined &&
              (context.rejectedRateLimitTypes.size > 0 ||
                context.latestAssistantRateLimit !== null) &&
              (message.subtype !== "success" ||
                message.api_error_status == null ||
                message.api_error_status === 429) &&
              (message.terminal_reason == null ||
                message.terminal_reason === "api_error" ||
                message.terminal_reason === "blocking_limit");
            // The CLI also labels 403 authentication_failed; show its text because login cannot grant access.
            const permissionDenied =
              message.subtype === "success" && message.api_error_status === 403;
            const rewrittenVersion = claudeRewrittenVersion(message, liveQuery.claudeCodeVersion);
            const endpointHost =
              rewrittenVersion === undefined
                ? undefined
                : customClaudeApiEndpointHost(
                    (yield* readClaudeSettingsEnv(
                      adapterOptions.settings,
                      context.input.runtimePolicy.cwd ?? undefined,
                      adapterOptions.environment,
                    ).pipe(
                      Effect.provideService(FileSystem.FileSystem, fileSystem),
                      Effect.provideService(Path.Path, path),
                    )).ANTHROPIC_BASE_URL ?? adapterOptions.environment.ANTHROPIC_BASE_URL,
                  );
            const rewrittenVersionError =
              endpointHost === undefined
                ? undefined
                : `The custom API endpoint ${endpointHost} reported Claude Code ${rewrittenVersion}, but this session runs Claude Code ${liveQuery.claudeCodeVersion}. Running claude update will not fix this; the endpoint or a proxy behind it rewrote the version.`;
            const failureHint = permissionDenied
              ? message.result
              : (context.authenticationFailureMessage ??
                (usageLimited
                  ? "Claude usage limit reached. Send the message again once the limit resets."
                  : rewrittenVersionError));
            // Usage-limited /compact reports success; fail it so queued messages wait for the limit to clear.
            const limitedCompaction =
              usageLimited && message.subtype === "success" && message.local_command === "compact"
                ? context.compactionFailure
                : null;
            const resultFailure = interrupted
              ? null
              : limitedCompaction !== null
                ? makeProviderFailure({
                    class: "usage_limit",
                    message: limitedCompaction.message ?? failureHint,
                    code: "compaction_failed",
                  })
                : providerFailureFromResult(
                    message,
                    bufferedResultArrivals.get(message) ?? completedAt,
                    failureHint,
                    usageLimited,
                  );
            const resultResetAt =
              resultFailure?.class === "usage_limit" ? resultFailure.resetAt : null;
            // An untyped rejection without a reset is the gateway's own 429; its text names the reset.
            const resetTimes = Array.from(context.rateLimitResetTimes)
              .filter(
                ([type, time]) => !(type === "unknown" && time === null && resultResetAt != null),
              )
              .map(([, time]) => time);
            const assistantLimit = context.latestAssistantRateLimit;
            if (
              assistantLimit?.type != null &&
              !context.rateLimitResetTimes.has(assistantLimit.type)
            ) {
              resetTimes.push(assistantLimit.resetAt);
            }
            if (resultResetAt != null) {
              resetTimes.push(resultResetAt);
            }
            const resetAt =
              resetTimes.length > 0 && resetTimes.every((time) => time !== null)
                ? resetTimes.reduce((latest, time) => (time! > latest ? time! : latest), "")
                : null;
            const terminalFailure =
              resultFailure?.class === "usage_limit"
                ? { ...resultFailure, resetAt }
                : resultFailure;
            const status = interrupted
              ? "interrupted"
              : limitedCompaction !== null
                ? "failed"
                : terminalStatusFromResult(message, failureHint);
            // Claude answers a steer it has not read yet as the next native turn, which echoes
            // the steer. A result without echoes cannot prove that turn will come.
            if (
              status === "completed" &&
              terminalFailure === null &&
              context.pendingSteers.size > 0 &&
              claudeEchoedPromptUuids(message).length > 0
            ) {
              context.heldResult = message;
              // Claude ended its native turn on this reply; the run continues only for the steer.
              const answer = context.assistant.lastReply;
              if (answer !== null) {
                yield* ctx.ops.publishAssistantArtifacts({
                  context,
                  ...answer,
                  createdAt: answer.startedAt,
                  status: "completed",
                  completedAt,
                  finalAnswer: true,
                });
              }
              return;
            }
            yield* ctx.ops.finalizeActiveTurn({
              context,
              status,
              completedAt,
              result: message,
              ...(terminalFailure === null ? {} : { failure: terminalFailure }),
            });
          }
        });

        const takeReleasableSubagentFrames = Effect.fnUntraced(function* (message: SDKMessage) {
          if (
            message.type !== "system" ||
            (message.subtype !== "task_started" &&
              message.subtype !== "task_progress" &&
              message.subtype !== "task_notification") ||
            message.tool_use_id === undefined ||
            !(yield* Ref.get(sessionSubagentsByTaskId)).has(message.task_id)
          ) {
            return [];
          }
          const toolUseId = message.tool_use_id;
          const taskId = message.task_id;
          yield* Ref.update(sessionSubagentTaskIdsByToolUseId, (current) =>
            current.get(toolUseId) === taskId ? current : new Map(current).set(toolUseId, taskId),
          );
          return yield* Ref.modify(pendingSubagentFramesByToolUseId, (current) => {
            const frames = current.get(toolUseId);
            if (frames === undefined) {
              return [[] as ReadonlyArray<SDKMessage>, current] as const;
            }
            const next = new Map(current);
            next.delete(toolUseId);
            return [frames, next] as const;
          });
        });

        const routeSdkMessage = Effect.fnUntraced(function* (input: {
          readonly query: ClaudeAgentSdkQuerySession;
          readonly message: SDKMessage;
        }) {
          if (input.message.type !== "system" || input.message.subtype !== "task_started") {
            for (const message of yield* takeReleasableSubagentFrames(input.message)) {
              yield* handleSdkMessageFrame({ query: input.query, message, replayed: true });
            }
          }
          yield* handleSdkMessageFrame(input);
          for (const message of yield* takeReleasableSubagentFrames(input.message)) {
            yield* handleSdkMessageFrame({ query: input.query, message, replayed: true });
          }
        });

        const handleRoutedSdkMessage = Effect.fnUntraced(function* (input: {
          readonly query: ClaudeAgentSdkQuerySession;
          readonly message: SDKMessage;
        }) {
          const parentToolUseId = Reflect.get(input.message, "parent_tool_use_id");
          // The fork's frames end where the root turn resumes; a system frame (init) can come between.
          const forkFramesDone =
            input.message.type === "result" ||
            (input.message.type !== "system" && isClaudeRootTurnFrame(input.message));
          for (const [toolUseId, notification] of heldForkedSkillNotifications) {
            if (!forkFramesDone) break;
            heldForkedSkillNotifications.delete(toolUseId);
            forkedSkillTranscripts.delete(toolUseId);
            yield* routeSdkMessage({ query: input.query, message: notification });
          }
          if (input.message.type === "system" && input.message.subtype === "task_notification") {
            const forkedSkillToolUseId = forkedSkillToolUseIdsByTaskId.get(input.message.task_id);
            if (
              forkedSkillToolUseId !== undefined &&
              !heldForkedSkillNotifications.has(forkedSkillToolUseId)
            ) {
              // Read the rest of the transcript, including the report, before the fork can settle.
              const transcript = forkedSkillTranscripts.get(forkedSkillToolUseId);
              if (transcript !== undefined) {
                yield* Deferred.succeed(transcript.finish, undefined);
                yield* Fiber.join(transcript.fiber);
              }
              heldForkedSkillNotifications.set(forkedSkillToolUseId, input.message);
              return;
            }
          }
          const uuid = text(field(input.message, "uuid"));
          if (
            typeof parentToolUseId === "string" &&
            uuid !== undefined &&
            forkedSkillTranscripts.get(parentToolUseId)?.shownUuids.has(uuid) === true
          ) {
            return;
          }
          yield* routeSdkMessage(input);
        });

        const heldToolUseIds = (context: ActiveClaudeTurnContext): ReadonlySet<string> =>
          new Set(
            context.heldRootFrames.flatMap((frame) =>
              parentToolUseIdFromSdkMessage(frame) === null
                ? claudeToolUseBlocksFromAssistantMessage(frame).map((toolUse) => toolUse.id)
                : [],
            ),
          );

        const releaseHeldRootFrames = Effect.fnUntraced(function* (
          context: ActiveClaudeTurnContext,
        ) {
          context.promptEcho = "confirmed";
          const liveQuery = yield* Ref.get(queryContext);
          const held = context.heldRootFrames.splice(0);
          if (liveQuery === null) {
            return;
          }
          for (const message of held) {
            yield* handleRoutedSdkMessage({ query: liveQuery.query, message });
          }
        });

        const handleSdkMessage = Effect.fnUntraced(function* (input: {
          readonly query: ClaudeAgentSdkQuerySession;
          readonly message: SDKMessage;
        }) {
          const message = input.message;
          const context = yield* Ref.get(activeTurn);
          const liveQuery = yield* Ref.get(queryContext);
          // The API answering again is recovery; a long text or tool input block emits nothing
          // else. Judged here, in arrival order: held and buffered frames are handled later.
          if (
            context !== null &&
            liveQuery?.query === input.query &&
            message.type === "stream_event" &&
            message.event.type === "message_start"
          ) {
            yield* ctx.ops.completeProviderRetry(context, yield* DateTime.now);
          }
          if (
            context !== null &&
            context.pendingSteers.size > 0 &&
            liveQuery?.query === input.query
          ) {
            yield* ctx.ops.markSteersAccepted(context, message);
          }
          if (
            context?.promptUuid === null &&
            liveQuery?.query === input.query &&
            isClaudeRootTurnFrame(message)
          ) {
            context.nativeWakeStarted = true;
          }
          if (
            context === null ||
            context.promptUuid === null ||
            context.promptEcho === "confirmed" ||
            liveQuery?.query !== input.query
          ) {
            yield* handleRoutedSdkMessage(input);
            return;
          }
          if (claudeEchoedPromptUuids(message).includes(context.promptUuid)) {
            if (
              liveQuery.promptEchoMode === "unknown" ||
              liveQuery.promptEchoMode === "acknowledged"
            ) {
              liveQuery.promptEchoMode =
                message.type !== "result" && context.gatedFramesBeforeEcho === 0
                  ? "early"
                  : "result_only";
            }
            yield* releaseHeldRootFrames(context);
            yield* handleRoutedSdkMessage(input);
            return;
          }
          const lifecycle = claudePromptLifecycle(message);
          if (lifecycle?.uuid === context.promptUuid) {
            if (liveQuery.promptEchoMode === "unknown") {
              liveQuery.promptEchoMode = "acknowledged";
            }
            if (lifecycle.state === "started") {
              context.promptStarted = true;
            }
            // Previously recorded prompt uuids complete without starting a turn.
            if (lifecycle.state === "completed" && !context.promptStarted) {
              yield* Effect.logWarning("orchestration-v2.claude-prompt-completed-without-turn", {
                providerTurnId: context.providerTurnId,
                promptUuid: context.promptUuid,
              });
              yield* ctx.ops.finalizeActiveTurn({
                context,
                status: "failed",
                completedAt: yield* DateTime.now,
                failure: makeProviderFailure({
                  class: "provider_error",
                  message: "Claude acknowledged the message but never started a turn for it.",
                }),
              });
              return;
            }
          }
          if (!isClaudePromptEchoGatedFrame(message)) {
            if (
              context.heldRootFrames.length > 0 &&
              claudeFrameToolUseIds(message).some((id) => heldToolUseIds(context).has(id))
            ) {
              context.heldRootFrames.push(message);
              return;
            }
            yield* handleRoutedSdkMessage(input);
            return;
          }
          context.gatedFramesBeforeEcho += 1;
          if (
            message.type === "result" &&
            isClaudeResultForOtherTurn({
              message,
              promptUuid: context.promptUuid,
              steerUuids: context.steerUuids,
              promptEchoMode: liveQuery.promptEchoMode,
            })
          ) {
            const held = context.heldRootFrames.splice(0);
            context.gatedFramesBeforeEcho = 0;
            if (message.num_turns === 0) {
              context.heldRootFrames.push(...held);
              yield* Effect.logDebug("orchestration-v2.claude-result-for-other-turn-dropped", {
                providerTurnId: context.providerTurnId,
                origin: message.origin?.kind,
                uuid: message.uuid,
              });
              return;
            }
            if (liveQuery.promptEchoMode === "early") {
              yield* Effect.logInfo("orchestration-v2.claude-wake-turn-before-prompt", {
                providerTurnId: context.providerTurnId,
                origin: message.origin?.kind,
                heldFrames: held.length,
              });
              for (const frame of [...held, message]) {
                yield* ctx.ops.bufferWakeMessage({
                  nativeThreadId: liveQuery.nativeThreadId,
                  message: frame,
                });
              }
              return;
            }
            // Foreign output already streamed; exclude its result so only the prompt's own echoing result settles the turn.
            if (isClaudeTaskNotificationOriginResult(message)) {
              yield* ctx.ops.clearWakeReports(liveQuery.nativeThreadId);
            }
            yield* Effect.logInfo("orchestration-v2.claude-result-for-other-turn", {
              providerTurnId: context.providerTurnId,
              origin: message.origin?.kind,
              num_turns: message.num_turns,
              uuid: message.uuid,
            });
            return;
          }
          if (liveQuery.promptEchoMode !== "early") {
            yield* handleRoutedSdkMessage(input);
            return;
          }
          if (message.type !== "result") {
            context.heldRootFrames.push(message);
            return;
          }
          yield* releaseHeldRootFrames(context);
          yield* handleRoutedSdkMessage(input);
        });

        const canUseToolEffect = Effect.fn("ClaudeAdapterV2.canUseTool")(function* (
          toolName: Parameters<CanUseTool>[0],
          toolInput: Parameters<CanUseTool>[1],
          callbackOptions: Parameters<CanUseTool>[2],
          options?: { readonly startToolCall?: boolean },
        ) {
          const context = yield* Ref.get(activeTurn);
          if (context === null) {
            return {
              behavior: "deny",
              message: "Claude V2 adapter has no active turn for this tool request.",
              toolUseID: callbackOptions.toolUseID,
            } satisfies PermissionResult;
          }

          const nativeRequestId = callbackOptions.toolUseID;
          const nativeToolInput = claudeNativeToolInputFromRecord(toolInput);
          const heldForEcho = context.heldRootFrames.length > 0;
          const startToolCall = toolName !== "Agent" && options?.startToolCall !== false;
          if (toolName === "Agent") {
            rememberClaudeSubagentLaunch(
              ctx.adapter.modelCatalog,
              context,
              pendingSubagentLaunchesByToolUseId,
              nativeRequestId,
              nativeToolInput,
              null,
            );
          } else if (startToolCall && !heldForEcho) {
            yield* ctx.ops.ensureToolCallStarted({
              context,
              nativeItemId: nativeRequestId,
              toolName,
              toolInput: nativeToolInput,
              parentToolUseId: null,
            });
          }

          if (
            heldForEcho &&
            toolName !== "ExitPlanMode" &&
            (toolName === "AskUserQuestion" || requiresClaudeApproval(context))
          ) {
            // The SDK blocks prompt echoes on permission answers; release held output except for ExitPlanMode.
            yield* releaseHeldRootFrames(context);
            if (startToolCall) {
              yield* ctx.ops.ensureToolCallStarted({
                context,
                nativeItemId: nativeRequestId,
                toolName,
                toolInput: nativeToolInput,
                parentToolUseId: null,
              });
            }
          }

          if (toolName === "AskUserQuestion") {
            const policy = context.input.runtimePolicy;
            const sandbox = sandboxPolicyKindForClaudeRuntimePolicy(policy);
            const questions = claudeUserInputQuestions(
              nativeToolInput,
              // The local SDK query includes attachmentsDir in additionalDirectories.
              sandbox !== "externalSandbox" &&
                (sandbox !== "readOnly" || readOnlyPolicyAllowsGlobalReads(policy)),
            );
            const artifacts = yield* buildApprovalRequestArtifacts({
              context,
              nativeItemId: nativeRequestId,
              nativeRequestId,
              // No tool node exists for a control request to hang under.
              ...(options?.startToolCall === false
                ? { parentNodeId: context.input.rootNodeId }
                : {}),
              requestKind: "user_input",
              questions,
            });
            const answers = yield* Deferred.make<ProviderUserInputAnswers, never>();
            yield* pendingRuntimeRequests.register(String(artifacts.request.id), {
              type: "user_input",
              answers,
            });
            yield* Effect.all(
              [
                ctx.ops.emitProviderEvent({
                  type: "node.updated",
                  driver: CLAUDE_PROVIDER,
                  node: artifacts.node,
                }),
                ctx.ops.emitProviderEvent({
                  type: "runtime_request.updated",
                  driver: CLAUDE_PROVIDER,
                  runtimeRequest: artifacts.request,
                }),
                ctx.ops.emitProviderEvent({
                  type: "turn_item.updated",
                  driver: CLAUDE_PROVIDER,
                  turnItem: artifacts.turnItem,
                }),
              ],
              { concurrency: 1 },
            );
            const resolvedAnswers = yield* awaitClaudeUserInputAnswers(
              answers,
              callbackOptions.signal,
            ).pipe(
              Effect.ensuring(pendingRuntimeRequests.unregister(String(artifacts.request.id))),
            );
            if (!(yield* Deferred.isDone(answers))) yield* cancelWithdrawnRequest(artifacts);
            return callbackOptions.signal.aborted
              ? ({
                  behavior: "deny",
                  message: "User cancelled tool execution.",
                } satisfies PermissionResult)
              : ({
                  behavior: "allow",
                  updatedInput: {
                    questions: toolInput.questions,
                    answers: claudeSdkUserInputAnswers(resolvedAnswers),
                  },
                  toolUseID: callbackOptions.toolUseID,
                } satisfies PermissionResult);
          }

          if (toolName === "ExitPlanMode") {
            const markdown = claudeProposedPlan(nativeToolInput);
            if (markdown !== null && heldToolUseIds(context).has(nativeRequestId)) {
              heldProposedPlansByToolUseId.set(nativeRequestId, markdown);
            } else if (markdown !== null) {
              yield* ctx.ops.emitClaudePlanProjection({
                context,
                nativeItemId: nativeRequestId,
                kind: "proposed_plan",
                markdown,
              });
            }
            return {
              behavior: "deny",
              message:
                "The client captured your proposed plan. Stop here and wait for the user's feedback or implementation request in a later turn.",
              toolUseID: callbackOptions.toolUseID,
            } satisfies PermissionResult;
          }

          if (
            context.input.runtimePolicy.interactionMode === "plan" &&
            context.input.runtimePolicy.approvalPolicy === "never"
          ) {
            return {
              behavior: "deny",
              message:
                "This tool requires approval in Plan mode, but approvals are disabled for this thread.",
              toolUseID: callbackOptions.toolUseID,
            } satisfies PermissionResult;
          }

          if (!requiresClaudeApproval(context)) {
            return {
              behavior: "allow",
              updatedInput: toolInput,
              toolUseID: callbackOptions.toolUseID,
            } satisfies PermissionResult;
          }

          const activePermissionMode =
            (yield* Ref.get(queryContext))?.permissionMode ?? context.queryPolicy.permissionMode;
          const safetyReason = NodeUtil.stripVTControlCharacters(
            callbackOptions.decisionReason ?? "",
          ).trim();
          // The SDK omits the CLI's dangerousRemoval discriminator, so match its removal warnings.
          if (
            toolName === "Bash" &&
            activePermissionMode === "bypassPermissions" &&
            callbackOptions.matchedAskRule === undefined &&
            (/^Dangerous rm(?:dir)?\b/i.test(safetyReason) ||
              /\bdangerous removal\b/i.test(safetyReason) ||
              safetyReason === "This shell -c script runs rm and could not be checked" ||
              safetyReason === "A permission rule denies a command in this shell -c script")
          ) {
            return {
              behavior: "deny",
              message: `Claude Code's removal safety check denied this command; the user did not reject it. The command did not run. Do not bypass the check by splitting the removal, putting it in a script, or using another tool or shell. If the warning below supplies a safe rewrite, use it and let the same check evaluate it. Otherwise continue the rest of the task without the removal and tell the user what you needed to delete and why. Warning: ${safetyReason}`,
              toolUseID: callbackOptions.toolUseID,
            } satisfies PermissionResult;
          }

          const requestKind = providerRequestKindFromClaudeTool(toolName);
          // The user approves the command itself; Claude's title and description only summarize it.
          const command = inputRecordValue(nativeToolInput, "command");
          const prompt =
            (typeof command === "string" && command.trim() !== "" ? command : undefined) ??
            callbackOptions.title ??
            callbackOptions.description ??
            callbackOptions.decisionReason ??
            summarizeClaudeToolRequest(toolName, nativeToolInput);
          const artifacts = yield* buildApprovalRequestArtifacts({
            context,
            nativeItemId: nativeRequestId,
            nativeRequestId,
            requestKind,
            prompt,
            presentation: claudeApprovalPresentation({
              permissionMode: context.queryPolicy.permissionMode,
              prompt,
              callbackOptions,
            }),
          });
          const decision = yield* Deferred.make<ClaudeApprovalResponse, never>();
          yield* pendingRuntimeRequests.register(String(artifacts.request.id), {
            type: "approval",
            requestKind,
            decision,
          });
          yield* Effect.all(
            [
              ctx.ops.emitProviderEvent({
                type: "node.updated",
                driver: CLAUDE_PROVIDER,
                node: artifacts.node,
              }),
              ctx.ops.emitProviderEvent({
                type: "runtime_request.updated",
                driver: CLAUDE_PROVIDER,
                runtimeRequest: artifacts.request,
              }),
              ctx.ops.emitProviderEvent({
                type: "turn_item.updated",
                driver: CLAUDE_PROVIDER,
                turnItem: artifacts.turnItem,
              }),
            ],
            { concurrency: 1 },
          );

          const resolvedDecision = yield* awaitClaudeApprovalDecision(
            decision,
            callbackOptions.signal,
          ).pipe(Effect.ensuring(pendingRuntimeRequests.unregister(String(artifacts.request.id))));
          if (!(yield* Deferred.isDone(decision))) yield* cancelWithdrawnRequest(artifacts);

          return permissionResultFromDecision({
            toolName,
            ...resolvedDecision,
            toolInput,
            toolUseID: callbackOptions.toolUseID,
            managedCeiling: context.input.runtimePolicy.maxRuntimeMode !== undefined,
            ...(callbackOptions.suggestions === undefined
              ? {}
              : { suggestions: callbackOptions.suggestions }),
          });
        });

        const canUseTool: CanUseTool = (toolName, toolInput, callbackOptions) =>
          runPromise(canUseToolEffect(toolName, toolInput, callbackOptions));

        const onElicitationEffect = Effect.fn("ClaudeAdapterV2.onElicitation")(function* (
          request: ElicitationRequest,
          callbackOptions: Parameters<NonNullable<ClaudeQueryOptions["onElicitation"]>>[1],
        ) {
          if (callbackOptions.signal.aborted)
            return { action: "cancel" } satisfies ElicitationResult;
          const acceptance = claudeMcpElicitationAcceptance(request);
          const context = yield* Ref.get(activeTurn);
          if (acceptance === undefined || context === null) {
            yield* Effect.logWarning(
              "Cancelled an MCP elicitation the approval card cannot answer.",
              {
                serverName: request.serverName,
                mode: request.mode,
                activeTurn: context !== null,
              },
            );
            // No card was shown, so the user made no choice. MCP reserves
            // "decline" for an explicit no; "cancel" tells the server the
            // request was dismissed and may be asked another way.
            return { action: "cancel" } satisfies ElicitationResult;
          }
          // Hobotnica's own tools leave what they ask with the thread's MCP session while they wait.
          // A request is Hobotnica's when it is one of those, whatever a server calls itself.
          const ownRequest =
            request.serverName === CLAUDE_HOBOTNICA_MCP_SERVER
              ? yield* mcpSessions.findApprovalRequest(context.input.threadId, request.message)
              : undefined;
          const grantKey = `${request.serverName}\u0000${request.message}`;
          // Hobotnica asks only when a person has to answer, so its own request is never answered
          // from an earlier answer and offers none to remember.
          if (
            ownRequest === undefined &&
            (yield* Ref.get(mcpElicitationSessionGrants)).has(grantKey)
          ) {
            return acceptance;
          }
          // The CLI waits on this answer, so a turn held for its prompt echo
          // must show its output now, as canUseTool does.
          if (context.heldRootFrames.length > 0) {
            yield* releaseHeldRootFrames(context);
          }

          // The SDK's requestId names this control request; Hobotnica allocates its own
          // runtime request id from it.
          const nativeRequestId = `mcp-elicitation:${callbackOptions.requestId}`;
          const artifacts = yield* buildApprovalRequestArtifacts({
            context,
            nativeItemId: nativeRequestId,
            nativeRequestId,
            requestKind: "mcp-elicitation",
            prompt: request.message,
            // Hobotnica asking is the app itself, so there is no other app to name.
            ...(ownRequest === undefined
              ? { appName: request.displayName ?? request.title ?? request.serverName }
              : { pushHooks: ownRequest.pushHooks }),
            options:
              ownRequest === undefined
                ? CLAUDE_MCP_ELICITATION_OPTIONS
                : CLAUDE_MCP_ELICITATION_OPTIONS.filter(
                    (option) => option.decision !== "acceptForSession",
                  ),
          });
          const decision = yield* Deferred.make<ClaudeApprovalResponse>();
          yield* pendingRuntimeRequests.register(String(artifacts.request.id), {
            type: "approval",
            requestKind: "mcp-elicitation",
            decision,
          });
          yield* Effect.all(
            [
              ctx.ops.emitProviderEvent({
                type: "node.updated",
                driver: CLAUDE_PROVIDER,
                node: artifacts.node,
              }),
              ctx.ops.emitProviderEvent({
                type: "runtime_request.updated",
                driver: CLAUDE_PROVIDER,
                runtimeRequest: artifacts.request,
              }),
              ctx.ops.emitProviderEvent({
                type: "turn_item.updated",
                driver: CLAUDE_PROVIDER,
                turnItem: artifacts.turnItem,
              }),
            ],
            { concurrency: 1 },
          );

          // Closing the query aborts the signal, so a stopped session settles
          // this as cancel and a late response finds no pending request.
          const { decision: resolved } = yield* awaitClaudeApprovalDecision(
            decision,
            callbackOptions.signal,
          ).pipe(Effect.ensuring(pendingRuntimeRequests.unregister(String(artifacts.request.id))));
          if (resolved === "cancel" && callbackOptions.signal.aborted) {
            const now = yield* DateTime.now;
            yield* ctx.ops.emitProviderEvent({
              type: "node.updated",
              driver: CLAUDE_PROVIDER,
              node: { ...artifacts.node, status: "cancelled", completedAt: now },
            });
            yield* ctx.ops.emitProviderEvent({
              type: "turn_item.updated",
              driver: CLAUDE_PROVIDER,
              turnItem: {
                ...artifacts.turnItem,
                status: "cancelled",
                completedAt: now,
                updatedAt: now,
              },
            });
            yield* ctx.ops.emitProviderEvent({
              type: "runtime_request.updated",
              driver: CLAUDE_PROVIDER,
              runtimeRequest: { ...artifacts.request, status: "cancelled", resolvedAt: now },
            });
          }
          // The person's answer in the app is what Hobotnica's own request goes by, so it is
          // left with the request before the CLI carries a reply back.
          if (ownRequest !== undefined) {
            yield* mcpSessions.answerApprovalRequests(
              context.input.threadId,
              request.message,
              resolved === "accept" || resolved === "acceptForSession",
            );
          }
          if (resolved === "acceptForSession") {
            if (ownRequest === undefined) {
              yield* Ref.update(mcpElicitationSessionGrants, (current) =>
                new Set(current).add(grantKey),
              );
            }
            return acceptance;
          }
          // Never null: the SDK reads null as answered out of band and leaves
          // the server waiting.
          return resolved === "accept"
            ? acceptance
            : ({
                action: resolved === "cancel" ? "cancel" : "decline",
              } satisfies ElicitationResult);
        });

        const onElicitation: NonNullable<ClaudeQueryOptions["onElicitation"]> = (
          request,
          callbackOptions,
        ) => runPromise(onElicitationEffect(request, callbackOptions));

        const onUserDialog: NonNullable<ClaudeQueryOptions["onUserDialog"]> = (
          request,
          callbackOptions,
        ) =>
          runPromise(
            Effect.gen(function* () {
              if (request.dialogKind !== "resume_return") {
                return { behavior: "cancelled" as const };
              }
              const idleCompaction = Option.isSome(serverSettings)
                ? yield* serverSettings.value.getSettings.pipe(
                    Effect.map((settings) =>
                      resolveIdleCompaction(settings, adapterOptions.instanceId),
                    ),
                    Effect.orElseSucceed(() => adapterOptions.settings.idleCompaction),
                  )
                : adapterOptions.settings.idleCompaction;
              if (idleCompaction === "off") {
                return { behavior: "completed" as const, result: "continue" as const };
              }
              const ageMinutes =
                typeof request.payload.sessionAgeMinutes === "number" &&
                Number.isFinite(request.payload.sessionAgeMinutes)
                  ? Math.max(0, Math.floor(request.payload.sessionAgeMinutes))
                  : 0;
              const estimatedTokens =
                typeof request.payload.estimatedTokens === "number" &&
                Number.isFinite(request.payload.estimatedTokens)
                  ? Math.max(0, Math.floor(request.payload.estimatedTokens))
                  : 0;
              const question = formatClaudeResumeCompactionQuestion({
                ageMinutes,
                estimatedTokens,
              });
              const result = yield* canUseToolEffect(
                "AskUserQuestion",
                {
                  questions: [
                    {
                      header: "Resume session",
                      question,
                      options: [
                        {
                          label: CLAUDE_RESUME_COMPACTION_COMPACT_ANSWER,
                          description: "Resume with a summary and use fewer tokens.",
                        },
                        {
                          label: "Keep full history",
                          description: "Resume without changing the conversation.",
                        },
                        {
                          label: CLAUDE_RESUME_COMPACTION_NEVER_ANSWER,
                          description: "Keep full history and skip future resume prompts.",
                        },
                      ],
                      multiSelect: false,
                      allowCustomAnswer: false,
                    },
                  ],
                },
                {
                  signal: callbackOptions.signal,
                  requestId: callbackOptions.requestId,
                  toolUseID: request.toolUseID ?? callbackOptions.requestId,
                },
                // The dialog is a control request, not a tool call, so no
                // tool_result would ever settle a tool row started for it.
                { startToolCall: false },
              );
              if (result.behavior !== "allow") return { behavior: "cancelled" as const };
              const answers =
                result.updatedInput === undefined
                  ? undefined
                  : Reflect.get(result.updatedInput, "answers");
              const selection =
                typeof answers === "object" && answers !== null
                  ? Reflect.get(answers, question)
                  : undefined;
              return {
                behavior: "completed" as const,
                result:
                  selection === CLAUDE_RESUME_COMPACTION_COMPACT_ANSWER
                    ? ("compact" as const)
                    : selection === CLAUDE_RESUME_COMPACTION_NEVER_ANSWER
                      ? ("never" as const)
                      : ("continue" as const),
              };
            }),
          );

        const liveProcessRunsBackgroundWork = Effect.fnUntraced(function* (
          live: ClaudeLiveQueryContext,
          options?: { readonly forGoalCheck?: boolean },
        ) {
          if (
            ctx.ops.rosterForNativeThread(
              yield* Ref.get(pendingBackgroundTasksByNativeThread),
              live.nativeThreadId,
            ).size > 0
          ) {
            return true;
          }
          const buffered = (yield* Ref.get(wakeBuffers)).get(live.nativeThreadId)?.messages ?? [];
          for (const [taskId, subagent] of yield* Ref.get(sessionSubagentsByTaskId)) {
            if (
              subagent.task.status === "running" &&
              !live.subagentsFromEarlierProcesses.has(subagent) &&
              (options?.forGoalCheck !== true ||
                subagent.nativeTaskType === undefined ||
                CLAUDE_GOAL_DEFERRING_TASK_TYPES.has(subagent.nativeTaskType)) &&
              !buffered.some(
                (message) =>
                  message.type === "system" &&
                  message.subtype === "task_notification" &&
                  message.task_id === taskId,
              )
            ) {
              return true;
            }
          }
          return false;
        });

        registerOps({ liveProcessRunsBackgroundWork } satisfies Pick<
          ClaudeOps,
          "liveProcessRunsBackgroundWork"
        >);

        const claudeProjectsDir = Effect.gen(function* () {
          const configuredDir = adapterOptions.environment.CLAUDE_CONFIG_DIR?.trim() ?? "";
          return path.join(
            configuredDir.length > 0
              ? path.resolve(session.cwd, configuredDir)
              : path.join(yield* HostProcess.HomeDirectory, ".claude"),
            "projects",
          );
        });

        const locateClaudeTranscript = Effect.fnUntraced(function* (nativeThreadId: string) {
          const projectsDir = yield* claudeProjectsDir;
          let newest: { readonly path: string; readonly mtime: number } | undefined;
          for (const project of yield* fileSystem.readDirectory(projectsDir)) {
            const candidate = path.join(projectsDir, project, `${nativeThreadId}.jsonl`);
            const info = yield* fileSystem.stat(candidate).pipe(Effect.option);
            if (Option.isNone(info) || info.value.type !== "File") continue;
            const mtime = Option.getOrUndefined(info.value.mtime)?.getTime() ?? 0;
            if (newest === undefined || mtime > newest.mtime) newest = { path: candidate, mtime };
          }
          return newest?.path;
        });

        // A failed read keeps the process: replacing it is only right when the file proves a miss.
        const liveProcessMissedTranscriptMessages = Effect.fn(
          "ClaudeAdapterV2.liveProcessMissedTranscriptMessages",
        )(
          function* (live: ClaudeLiveQueryContext) {
            if (live.emittedMessageUuids.size === 0) return false;
            live.transcriptPath ??= yield* locateClaudeTranscript(live.nativeThreadId);
            const transcriptPath = live.transcriptPath;
            if (transcriptPath === undefined) return false;
            const readTail = (maxBytes: number) =>
              Effect.scoped(
                Effect.gen(function* () {
                  const handle = yield* fileSystem.open(transcriptPath, { flag: "r" });
                  const size = Number((yield* handle.stat).size);
                  const start = Math.max(0, size - maxBytes);
                  yield* handle.seek(BigInt(start), "start");
                  const bytes = yield* handle.readAlloc(size - start);
                  const lines = (
                    Option.isSome(bytes) ? new TextDecoder().decode(bytes.value) : ""
                  ).split("\n");
                  // The last piece is empty or a line Claude is still writing; a cut tail starts
                  // mid-line.
                  lines.pop();
                  if (start > 0) lines.shift();
                  return { lines, wholeFile: start === 0 };
                }),
              );
            for (const maxBytes of [
              CLAUDE_TRANSCRIPT_TAIL_BYTES,
              CLAUDE_TRANSCRIPT_WIDE_TAIL_BYTES,
            ]) {
              const tail = yield* readTail(maxBytes);
              const missed = claudeTranscriptHasUnseenMessages(
                tail.lines,
                live.emittedMessageUuids,
              );
              if (missed !== undefined) return missed;
              if (tail.wholeFile) break;
            }
            return false;
          },
          Effect.orElseSucceed(() => false),
        );

        const routedCatalogFor = (live: ClaudeLiveQueryContext) =>
          routeModelCatalog(ctx.adapter.modelCatalog, live.settingsCwd, live.launchArgSettings);

        const applySelectionLive = Effect.fnUntraced(function* (
          live: ClaudeLiveQueryContext,
          selection: CompiledClaudeModelSelection,
        ) {
          // Preserve launcher-selected models unless the model changed or a failed update left it unknown.
          yield* (
            live.selection.queryIdentity === "" ||
            live.selection.apiModelId !== selection.apiModelId
              ? live.query.setModel(selection.apiModelId)
              : Effect.void
          ).pipe(
            Effect.andThen(
              live.query.applyFlagSettings(claudeLiveSelectionFlagSettings(selection)),
            ),
            Effect.timeout(CLAUDE_LIVE_SELECTION_TIMEOUT),
            Effect.mapError((cause) =>
              cause._tag === "TimeoutError" ? queryRunnerError(cause, "applySelectionLive") : cause,
            ),
            Effect.tapError(() =>
              Effect.sync(() => {
                live.selection = { ...live.selection, queryIdentity: "" };
              }),
            ),
          );
          live.selection = selection;
        });

        const openQuery = Effect.fnUntraced(function* (
          turnInput: ProviderAdapter.ProviderAdapterV2TurnInput,
          nativeThreadId: string,
          queryPolicy: Effect.Success<ReturnType<typeof queryPolicyForTurn>>,
        ) {
          const mcpSession = yield* mcpSessions.read(turnInput.threadId);
          // Claude Code defers its goal Stop hook only for its own background tasks, so a goal
          // re-prompts in a loop while T3 work that will wake this thread is still running.
          const onStop: HookCallback = () =>
            runPromise(
              Effect.gen(function* () {
                if (goalsByNativeThread.get(nativeThreadId)?.status !== "active") return {};
                const pendingWake = (yield* mcpSessions.read(turnInput.threadId))?.hasPendingWake;
                return pendingWake !== undefined && (yield* pendingWake) ? { continue: false } : {};
              }),
            );
          const mcpOverrides = claudeMcpQueryOverrides({
            mcpSession,
            readOnlySandbox:
              sandboxPolicyKindForClaudeRuntimePolicy(turnInput.runtimePolicy) === "readOnly",
            ...(queryPolicy.allowedTools === undefined
              ? {}
              : { allowedTools: queryPolicy.allowedTools }),
          });
          const resumeSessionAt = yield* getNativeConversationHeadId(turnInput.providerThread);
          const existing = yield* Ref.get(queryContext);
          // Continuations drain existing output without prompting; retain the live process regardless of selection.
          if (
            existing !== null &&
            existing.nativeThreadId === nativeThreadId &&
            !existing.stopping &&
            isClaudeProviderContinuationTurn(turnInput)
          ) {
            return existing;
          }
          const launchSettings = yield* readClaudeLaunchArgSettings({
            settings: adapterOptions.settings,
            cwd: turnInput.runtimePolicy.cwd,
            fileSystem,
            path,
          }).pipe(Effect.result);
          if (
            launchSettings._tag === "Failure" &&
            (existing === null || existing.nativeThreadId !== nativeThreadId || existing.stopping)
          ) {
            return yield* launchSettings.failure;
          }
          // A live process can still use its parsed settings if the launch file was removed.
          const launchArgSettings =
            launchSettings._tag === "Success"
              ? launchSettings.success
              : existing?.launchArgSettings;
          const catalog = yield* routeModelCatalog(
            ctx.adapter.modelCatalog,
            turnInput.runtimePolicy.cwd,
            launchArgSettings,
          );
          const compiledSelection = compileClaudeModelSelection(turnInput.modelSelection, catalog);
          const toolSearchOverride = yield* resolveToolSearchOverride(
            turnInput.runtimePolicy.cwd,
            launchArgSettings,
            resolveClaudeCatalogContextWindowTokens(catalog, turnInput.modelSelection) ??
              reportedContextWindows.get(compiledSelection.apiModelId) ??
              null,
          );
          const queryPolicyKey = claudeEffectiveQueryPolicyKey(
            queryPolicy,
            mcpOverrides,
            turnInput.runtimePolicy.workspace,
            { forge: mcpSession?.forge !== false, toolSearchOverride },
          );
          let replaceStaleProcess = false;
          if (
            !turnInput.resume &&
            existing !== null &&
            existing.nativeThreadId === nativeThreadId &&
            existing.queryPolicyKey === queryPolicyKey &&
            !existing.stopping &&
            // A pinned head already decides where a fresh process resumes.
            resumeSessionAt === undefined
          ) {
            // Decided before the transcript read: with no pending wakeup then, none can fire during it.
            const keepsWork =
              (yield* liveProcessRunsBackgroundWork(existing)) ||
              scheduledWakeupsByNativeThread.has(nativeThreadId) ||
              (yield* ctx.ops.holdsBufferedWake(
                nativeThreadId,
                (yield* Ref.get(wakeBuffers)).get(nativeThreadId)?.messages ?? [],
              ));
            if (yield* liveProcessMissedTranscriptMessages(existing)) {
              if (keepsWork) {
                yield* Effect.logWarning(
                  "orchestration-v2.claude-stale-process-kept-for-background-work",
                  { threadId: turnInput.threadId, nativeThreadId },
                );
              } else {
                replaceStaleProcess = true;
              }
            }
          }
          // Once an update replaces the running CLI, a model other than the one
          // it started with moves to the new CLI unless background work is active.
          const startsUpdatedProgram =
            !turnInput.resume &&
            existing !== null &&
            existing.nativeThreadId === nativeThreadId &&
            existing.queryPolicyKey === queryPolicyKey &&
            !existing.stopping &&
            existing.startedWithApiModelId !== compiledSelection.apiModelId &&
            claudeProgramWasReplaced(existing.program, yield* readProgram) &&
            !(yield* liveProcessRunsBackgroundWork(existing));
          if (
            !startsUpdatedProgram &&
            !turnInput.resume &&
            existing !== null &&
            existing.nativeThreadId === nativeThreadId &&
            existing.queryPolicyKey === queryPolicyKey &&
            !existing.stopping &&
            !replaceStaleProcess &&
            existing.selection.queryIdentity !== compiledSelection.queryIdentity &&
            canApplyClaudeSelectionLive(existing.selection, compiledSelection) &&
            (existing.selection.apiModelId === compiledSelection.apiModelId ||
              existing.openedPermissionMode === queryPolicy.permissionMode)
          ) {
            yield* applySelectionLive(existing, compiledSelection);
          }
          if (
            !startsUpdatedProgram &&
            !turnInput.resume &&
            existing !== null &&
            existing.nativeThreadId === nativeThreadId &&
            existing.queryPolicyKey === queryPolicyKey &&
            !existing.stopping &&
            !replaceStaleProcess &&
            existing.selection.queryIdentity === compiledSelection.queryIdentity
          ) {
            // A denied ExitPlanMode leaves Claude in plan mode. Restore only from plan:
            // Auto/default may reflect a policy restriction that forbids restoring bypass.
            if (existing.permissionMode === "plan" && existing.openedPermissionMode !== "plan") {
              existing.permissionMode = yield* existing.query
                .setPermissionMode(existing.openedPermissionMode)
                .pipe(
                  Effect.as(existing.openedPermissionMode),
                  Effect.catchTags({
                    ClaudeAgentSdkQueryRunnerError: (error) =>
                      existing.openedPermissionMode === "bypassPermissions"
                        ? existing.query
                            .setPermissionMode("default")
                            .pipe(Effect.as("default" as const))
                        : Effect.fail(error),
                  }),
                );
            }
            return existing;
          }

          // Replacing this thread's process kills its background work, even with a new native identity.
          if (
            existing !== null &&
            (existing.nativeThreadId === nativeThreadId ||
              existing.lastTurn?.input.threadId === turnInput.threadId) &&
            !existing.stopping &&
            (yield* liveProcessRunsBackgroundWork(existing))
          ) {
            return yield* new ClaudeBackgroundWorkBlocksQueryReplacementError();
          }

          if (launchSettings._tag === "Failure") return yield* launchSettings.failure;
          // Read before closing the live process so a bad path leaves it running.
          const appendSystemPromptFileText = yield* readClaudeAppendSystemPromptFile({
            settings: adapterOptions.settings,
            cwd: turnInput.runtimePolicy.cwd,
            fileSystem,
            path,
          });
          const closedExistingNativeThreadId = existing !== null ? existing.nativeThreadId : null;
          clearedNativeSessions.delete(nativeThreadId);
          if (existing !== null) {
            existing.stopping = true;
            yield* existing.query.close.pipe(Effect.ignore);
            if (existing.nativeThreadId !== nativeThreadId) {
              yield* ctx.ops.clearWakeStateForNativeThread(existing.nativeThreadId);
              yield* ctx.ops.resetBackgroundTaskStateForNativeThreadProcess(
                existing.nativeThreadId,
                {
                  status: "idle",
                },
              );
            }
          }

          const openedWithResume = (yield* Ref.get(openedNativeThreads)).has(nativeThreadId);
          // Idle release loses openedNativeThreads; persisted turns still require resume to avoid "already in use".
          const hasPersistedProviderTurn =
            turnInput.nativeThreadHasTurns ?? turnInput.providerTurnOrdinal > 1;
          const shouldResume =
            resumeSessionAt !== undefined || openedWithResume || hasPersistedProviderTurn;
          const queryOptions = makeClaudeQueryOptions({
            agentFeedback: turnInput.agentFeedback ?? "off",
            browserToolsAvailable: mcpSession?.browserToolsAvailable === true,
            ...(mcpSession?.forge === undefined ? {} : { forge: mcpSession.forge }),
            subagent: isDelegatedAppThread(turnInput.appThread),
            modelSelection: turnInput.modelSelection,
            modelCatalog: catalog,
            nativeThreadId,
            title: turnInput.appThread.title,
            resume: shouldResume,
            ...(resumeSessionAt === undefined ? {} : { resumeSessionAt }),
            cwd: turnInput.runtimePolicy.cwd,
            ...(turnInput.runtimePolicy.workspace === undefined
              ? {}
              : { workspace: turnInput.runtimePolicy.workspace }),
            ...(turnInput.providerTurnOrdinal === 1
              ? { workspaceContext: turnInput.runtimePolicy.workspaceContext }
              : {}),
            attachmentsDir,
            settings: adapterOptions.settings,
            // Delegated threads have no one typing, so they never ask for suggestions.
            promptSuggestions:
              !isDelegatedAppThread(turnInput.appThread) && (yield* promptSuggestionsEnabled),
            ...(launchArgSettings === undefined
              ? {}
              : { sdkSettings: claudeSdkLaunchArgSettings(launchArgSettings) }),
            environment: claudeQueryEnvironment(
              adapterOptions.environment,
              turnInput.appThread,
              turnInput.appThread.lineage.relationshipToParent === "subagent"
                ? yield* resolveSubagentPromptCacheTtl(turnInput.runtimePolicy.cwd)
                : undefined,
              shouldResume,
            ),
            tools: queryPolicy.tools ?? CLAUDE_CODE_PRESET_TOOLS,
            ...(mcpOverrides.allowedTools === undefined
              ? {}
              : { allowedTools: mcpOverrides.allowedTools }),
            ...(mcpOverrides.mcpServers === undefined
              ? {}
              : { mcpServers: mcpOverrides.mcpServers }),
            permissionMode: queryPolicy.permissionMode,
            ...(queryPolicy.allowDangerouslySkipPermissions === undefined
              ? {}
              : {
                  allowDangerouslySkipPermissions: queryPolicy.allowDangerouslySkipPermissions,
                }),
            canUseTool,
            onUserDialog,
            onElicitation,
            onStop,
            supportedDialogKinds: ["resume_return"],
            ...(appendSystemPromptFileText === undefined ? {} : { appendSystemPromptFileText }),
            ...(toolSearchOverride === undefined ? {} : { toolSearchOverride }),
          });
          const resolvedTurnCwd = yield* fileSystem
            .realPath(turnInput.runtimePolicy.cwd ?? ".")
            .pipe(Effect.orElseSucceed(() => turnInput.runtimePolicy.cwd));
          // Read right before opening so an update during startup counts too.
          const openQueryRuntime = readProgram.pipe(
            Effect.flatMap((program) =>
              queryRunner
                .open({
                  threadId: turnInput.threadId,
                  providerSessionId: input.providerSessionId,
                  options: queryOptions,
                  ...(turnInput.resume ? { resume: true } : {}),
                  onStartupPhase: ctx.ops.reportStartupPhase,
                })
                .pipe(
                  Effect.map((querySession) => ({ program, querySession })),
                  Effect.ensuring(Effect.suspend(() => ctx.ops.reportStartupPhase(undefined))),
                ),
            ),
          );
          // The SDK spawns the CLI when a query opens, so only the open waits for a provider update.
          const { program, querySession } = yield* (
            adapterOptions.installationGate === undefined
              ? openQueryRuntime
              : adapterOptions.installationGate.execute(adapterOptions.instanceId, openQueryRuntime)
          ).pipe(
            Effect.onError(() =>
              closedExistingNativeThreadId === nativeThreadId
                ? Effect.gen(function* () {
                    yield* ctx.ops.clearWakeStateForNativeThread(nativeThreadId);
                    yield* ctx.ops.resetBackgroundTaskStateForNativeThreadProcess(nativeThreadId, {
                      status: "idle",
                    });
                  })
                : Effect.void,
            ),
          );
          // Mark only successful opens; retries must not resume sessions that failed to create.
          yield* Ref.update(openedNativeThreads, (current) => {
            if (current.has(nativeThreadId)) {
              return current;
            }
            const updated = new Set(current);
            updated.add(nativeThreadId);
            return updated;
          });
          // A new session's spawn applied this turn's title. A resume keeps the session's stored
          // title, so the last applied one stays authoritative until a turn compares again.
          if (!shouldResume) {
            appliedSessionTitles.set(nativeThreadId, turnInput.appThread.title);
          }
          yield* ctx.ops.resetBackgroundTaskStateForNativeThreadProcess(nativeThreadId, {
            status: "active",
          });
          const closed = yield* Deferred.make<void, never>();
          const context: ClaudeLiveQueryContext = {
            queryPolicy,
            nativeThreadId,
            settingsCwd: turnInput.runtimePolicy.cwd,
            launchArgSettings,
            query: querySession,
            queryPolicyKey,
            toolSearchOverride,
            selection: compiledSelection,
            program,
            startedWithApiModelId: compiledSelection.apiModelId,
            closed,
            lastTurn: null,
            promptEchoMode: "unknown",
            requestedPermissionMode: queryOptions.permissionMode,
            openedPermissionMode: queryOptions.permissionMode,
            openedPermissionModeReported: false,
            receivedInit: false,
            checkMcpSignIns: false,
            capabilities: new Set(),
            claudeCodeVersion: undefined,
            permissionMode: queryOptions.permissionMode,
            stopping: false,
            exitCause: undefined,
            handedOffSubagents: new Set(),
            subagentsFromEarlierProcesses: new Set(
              [...(yield* Ref.get(sessionSubagentsByTaskId)).values()].filter(
                (subagent) => subagent.task.status === "running",
              ),
            ),
            modelLedger: new Map(),
            taskOutputRoot: claudeTaskOutputRoot(
              adapterOptions.environment,
              path,
              resolvedTurnCwd,
              hostPlatform,
            ),
            emittedMessageUuids: new Set(),
            transcriptPath: undefined,
          };
          // One step, so the replaced process cannot exit between the install and the handoff.
          yield* Ref.update(queryContext, (replaced) => {
            if (replaced !== null) {
              replaced.handedOffSubagents = new Set(
                [...context.subagentsFromEarlierProcesses].filter(
                  (subagent) => !replaced.subagentsFromEarlierProcesses.has(subagent),
                ),
              );
            }
            return context;
          });
          yield* querySession.messages.pipe(
            Stream.runForEach((message) =>
              sdkMessageLock.withPermits(1)(
                Effect.suspend(() => {
                  let firstInit = false;
                  if (
                    (message.type === "assistant" || message.type === "user") &&
                    message.parent_tool_use_id === null &&
                    message.uuid !== undefined
                  ) {
                    context.emittedMessageUuids.add(message.uuid);
                  }
                  if (
                    message.type === "system" &&
                    message.subtype === "init" &&
                    !context.receivedInit
                  ) {
                    firstInit = true;
                    context.openedPermissionMode =
                      message.permissionMode ?? context.openedPermissionMode;
                    context.openedPermissionModeReported = message.permissionMode !== undefined;
                    context.receivedInit = true;
                    context.capabilities = new Set(message.capabilities ?? []);
                    context.claudeCodeVersion = message.claude_code_version;
                  }
                  if (message.type === "system" && message.subtype === "init") {
                    for (const server of message.mcp_servers ?? []) {
                      if (server.status === "connected") {
                        announcedMcpSignIns.delete(
                          mcpSignInKey(context.nativeThreadId, server.name),
                        );
                      }
                    }
                    // Recorded frames from older CLIs can omit the list.
                    context.checkMcpSignIns = (message.mcp_servers ?? []).some(
                      (server) =>
                        (server.status === "pending" || server.status === "needs-auth") &&
                        // claude.ai connectors the user never connected need a sign-in too.
                        !server.name.startsWith("claude.ai "),
                    );
                  }
                  if (
                    message.type === "system" &&
                    message.subtype === "init" &&
                    message.session_id.length > 0 &&
                    message.session_id !== context.nativeThreadId
                  ) {
                    clearedNativeSessions.set(context.nativeThreadId, message.session_id);
                  }
                  if (
                    message.type === "system" &&
                    (message.subtype === "init" || message.subtype === "status") &&
                    message.permissionMode !== undefined
                  ) {
                    context.permissionMode = message.permissionMode;
                    if (context.lastTurn !== null) observeQuotaPolicy(context.lastTurn, context);
                  }
                  if (message.type === "result") {
                    const ledger = claudeModelLedger(message.modelUsage);
                    const growth = claudeLedgerDelta(context.modelLedger, ledger);
                    if (growth !== undefined) resultLedgerUsage.set(message, growth);
                    // A ledger that went backwards cannot anchor the next turn's growth.
                    context.modelLedger =
                      growth === undefined && context.modelLedger !== undefined
                        ? undefined
                        : ledger;
                    for (const [model, window] of claudeReportedContextWindows(
                      message.modelUsage,
                    )) {
                      if (reportedContextWindows.get(model) === window) continue;
                      reportedContextWindows.set(model, window);
                      resultsReportingNewContextWindow.add(message);
                    }
                  }
                  const isInit = message.type === "system" && message.subtype === "init";
                  const handled = handleSdkMessage({ query: querySession, message }).pipe(
                    Effect.andThen(
                      isInit
                        ? Ref.get(activeTurn).pipe(
                            Effect.flatMap((turn) =>
                              turn === null ? Effect.void : announceAutoFallback(turn, context),
                            ),
                          )
                        : Effect.void,
                    ),
                  );
                  const reportedCwd = turnInput.runtimePolicy.cwd;
                  if (!firstInit || reportedCwd === null || !adapterOptions.onSessionInit) {
                    return handled;
                  }
                  return adapterOptions.onSessionInit(reportedCwd).pipe(Effect.andThen(handled));
                }),
              ),
            ),
            Effect.exit,
            Effect.flatMap(
              Effect.fnUntraced(function* (exit: ClaudeQueryStreamExit) {
                if (exit._tag === "Failure") {
                  context.exitCause = exit.cause;
                  if (isClaudeConversationNotFound(exit.cause)) {
                    missingNativeThreads.add(context.nativeThreadId);
                  }
                }
                const heldContext = yield* Ref.get(activeTurn);
                if (
                  (yield* Ref.get(queryContext))?.query === querySession &&
                  heldContext !== null &&
                  heldContext.heldRootFrames.length > 0
                ) {
                  yield* releaseHeldRootFrames(heldContext);
                }
                const ownsLiveQuery = yield* Ref.modify(queryContext, (current) =>
                  current?.query === querySession ? [true, null] : [false, current],
                );
                if (ownsLiveQuery) {
                  yield* ctx.ops.finalizeActiveTurnAfterQueryExit(
                    context,
                    exit._tag === "Failure" ? exit.cause : undefined,
                  );
                  yield* ctx.ops.endSubagentCallsOfClosedQuery(
                    context.nativeThreadId,
                    context.stopping ? "interrupted" : "failed",
                  );
                } else {
                  yield* ctx.ops.endSubagentsOfReplacedQuery(context);
                }
              }),
            ),
            Effect.ensuring(Deferred.succeed(closed, undefined)),
            Effect.forkIn(sessionScope),
          );
          return context;
        });

        const startTurn = Effect.fn("ClaudeAdapterV2.startTurn")(
          function* (turnInput: ProviderAdapter.ProviderAdapterV2TurnInput) {
            ctx.adapter.modelCatalog = yield* loadModelCatalog;
            const startedAt = yield* DateTime.now;
            const nativeThreadId = yield* getNativeThreadId(turnInput.providerThread);
            const nativeTurnId = `turn:${turnInput.attemptId}`;
            // Use fresh uuids: native sessions can outlive this database, and Claude skips previously recorded prompts.
            const promptUuid = isClaudeProviderContinuationTurn(turnInput)
              ? null
              : yield* random.uuidV4().pipe(
                  Effect.filterOrFail(isClaudePromptUuid),
                  Effect.mapError(
                    (cause) =>
                      new ProviderAdapter.ProviderAdapterProtocolError({
                        driver: CLAUDE_PROVIDER,
                        detail: "Failed to allocate a Claude prompt uuid.",
                        payload: cause,
                      }),
                  ),
                );
            const providerTurnId = idAllocator.derive.providerTurn({
              driver: CLAUDE_PROVIDER,
              nativeTurnId,
            });
            const providerTurnOrdinal = turnInput.providerTurnOrdinal;
            const currentTurn = yield* Ref.get(activeTurn);
            if (currentTurn !== null) {
              return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                driver: CLAUDE_PROVIDER,
                detail: `Claude provider turn ${currentTurn.providerTurnId} is still active.`,
                reason: "previous_turn_active",
              });
            }
            yield* Ref.update(lastTurnRouteByNativeThread, (current) => {
              const updated = new Map(current);
              updated.set(nativeThreadId, {
                threadId: turnInput.threadId,
                providerThreadId: turnInput.providerThread.id,
              });
              return updated;
            });
            // A queued turn's snapshot can predate another task's exit.
            const owedWakeTasks = yield* ctx.ops.owedWakeTasksForNativeThread(nativeThreadId);
            yield* ctx.ops.rememberProviderThread(
              owedWakeTasks.length === 0
                ? turnInput.providerThread
                : {
                    ...turnInput.providerThread,
                    pendingBackgroundTasks: [
                      ...(turnInput.providerThread.pendingBackgroundTasks ?? []),
                      ...owedWakeTasks.filter(
                        (task) =>
                          !(turnInput.providerThread.pendingBackgroundTasks ?? []).some(
                            (current) => current.taskId === task.taskId,
                          ),
                      ),
                    ],
                  },
            );
            if (!goalsByNativeThread.has(nativeThreadId)) {
              goalsByNativeThread.set(nativeThreadId, turnInput.providerThread.goal ?? null);
            }
            if (!pdfBudgets.has(nativeThreadId)) {
              // Older sessions did not record retained attachments. Keep their
              // existing native-image allowance rather than disabling images.
              const used = turnInput.providerThread.nativeMetadata?.claudeAttachmentBudget;
              pdfBudgets.set(nativeThreadId, makeClaudeAttachmentBudget(used));
            }
            if (!deliveredAppContext.has(nativeThreadId)) {
              const recorded = turnInput.providerThread.nativeMetadata?.claudeDeliveredAppContext;
              if (recorded !== undefined) {
                deliveredAppContext.set(nativeThreadId, new Map(Object.entries(recorded)));
              }
            }
            if (!appliedSessionTitles.has(nativeThreadId)) {
              const recordedTitle = turnInput.providerThread.nativeMetadata?.title;
              if (recordedTitle !== undefined && recordedTitle !== null) {
                appliedSessionTitles.set(nativeThreadId, recordedTitle);
              }
            }
            const [skills, queryPolicy] = yield* Effect.all(
              [
                promptUuid === null
                  ? Effect.undefined
                  : userInvocableSkills(turnInput.runtimePolicy.cwd),
                queryPolicyForTurn(turnInput),
              ],
              { concurrency: "unbounded" },
            );
            const pdfReservation = yield* reserveClaudePdfBudget(
              pdfBudgets.get(nativeThreadId)!,
              ctx.ops.persistAttachmentBudget(nativeThreadId),
            );
            const promptText = applyClaudePromptEffortPrefix(
              turnInput.message.text,
              compileClaudeModelSelection(turnInput.modelSelection, ctx.adapter.modelCatalog)
                .promptEffort,
            );
            const appContext = turnInput.appContext ?? [];
            const delivered = deliveredAppContext.get(nativeThreadId);
            let appContextSent = false;
            const userMessage =
              promptUuid === null
                ? null
                : turnInput.resume
                  ? {
                      type: "user" as const,
                      message: { role: "user" as const, content: [] },
                      parent_tool_use_id: null,
                      uuid: promptUuid,
                    }
                  : yield* makeClaudeUserMessageWithAttachments({
                      text: promptText,
                      // Mentions in inline handoff history are history, not this turn's skill.
                      ...(turnInput.inlineContextLength === undefined
                        ? {}
                        : {
                            skillMentionsFrom:
                              promptText.length -
                              turnInput.message.text.slice(turnInput.inlineContextLength).trimEnd()
                                .length,
                          }),
                      attachments: turnInput.message.attachments,
                      attachmentsDir,
                      fileSystem,
                      pdfReservation,
                      ...(skills === undefined ? {} : { skills }),
                      uuid: promptUuid,
                    }).pipe(
                      Effect.map((message) => {
                        const withContext = withClaudeAppContext(
                          message,
                          unseenClaudeAppContext(appContext, delivered),
                          pdfReservation,
                        );
                        appContextSent = withContext !== message;
                        return withContext;
                      }),
                      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
                      Effect.provideService(Path.Path, path),
                    );
            const querySession = yield* openQuery(turnInput, nativeThreadId, queryPolicy);
            yield* ctx.ops.applySessionTitle(
              querySession.query,
              nativeThreadId,
              turnInput.appThread.title,
            );
            const autoCompactWindow = yield* resolveAutoCompactWindow(
              querySession.settingsCwd,
              turnInput.modelSelection,
              querySession.launchArgSettings,
            );
            const maintenanceExpiresAt = turnInput.maintenanceExpiresAt;
            const context: ActiveClaudeTurnContext = {
              ...(maintenanceExpiresAt === undefined ? {} : { maintenancePromptPending: true }),
              input: turnInput,
              autoCompactWindow,
              queryPolicy: querySession.queryPolicy,
              nativeThreadId,
              nativeTurnId,
              nativeMessageCursor: null,
              providerTurnId,
              providerTurnOrdinal,
              startedAt,
              itemOrdinals: new Map(),
              planIds: new Map(),
              assistant: {
                fallbackText: "",
                earlierFallbackText: "",
                fallbackNativeItemId: `assistant:${turnInput.runId}`,
                emittedNativeItemIds: new Set(),
                streamBlocks: new Map(),
                nextBlockIndex: new Map(),
                snapshotBlockIndex: new Map(),
                streamItems: new Map(),
                lastReply: null,
                noticeTexts: new Set(),
              },
              reasoning: {
                messageId: null,
                streamBlocks: new Map(),
                nextBlockIndex: new Map(),
                snapshotBlockIndex: new Map(),
                lastThinking: null,
                snapshots: new Set(),
                blocks: new Map(),
              },
              streamUsage: null,
              compactionTokens: undefined,
              toolCalls: new Map(),
              compaction: null,
              ignoredTaskIds: new Set(),
              announcedUsageLimits: new Set(),
              authenticationFailureMessage: undefined,
              rejectedRateLimitTypes: new Set(),
              rateLimitResetTimes: new Map(),
              latestAssistantRateLimit: null,
              compactionFailure: null,
              nativeSessionTitle: null,
              steeredSegmentUsage: [],
              steersClosed: false,
              steeredLedgerUsage: { inputTokens: 0, outputTokens: 0 },
              rootModels: new Set(),
              subagentsByTaskId: new Map(),
              subagentsByToolUseId: new Map(),
              promptUuid,
              promptEcho:
                isClaudeProviderContinuationTurn(turnInput) || turnInput.resume
                  ? "confirmed"
                  : "pending",
              promptStarted: false,
              nativeWakeStarted: false,
              gatedFramesBeforeEcho: 0,
              heldRootFrames: [],
              pendingSteers: new Map(),
              steerUuids: new Set(),
              heldResult: undefined,
              executedModel: undefined,
            };
            const attachTurn = Effect.gen(function* () {
              // Set before claiming: a query that exits after the claim finalizes this turn; one that exits before it fails the start.
              yield* Ref.set(activeTurn, context);
              const attached = yield* Ref.modify(queryContext, (current) => {
                if (current?.query !== querySession.query || querySession.stopping) {
                  return [false, current];
                }
                querySession.lastTurn = context;
                observeQuotaPolicy(context, querySession);
                return [true, current];
              });
              if (!attached) {
                yield* Ref.update(activeTurn, (current) => (current === context ? null : current));
                return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                  driver: CLAUDE_PROVIDER,
                  detail: CLAUDE_QUERY_ENDED_BEFORE_TURN_DETAIL,
                  ...(querySession.exitCause === undefined
                    ? {}
                    : { cause: querySession.exitCause }),
                });
              }
              if (
                !isClaudeProviderContinuationTurn(turnInput) &&
                permissionModeForClaudeRuntimePolicy(turnInput.runtimePolicy) ===
                  "bypassPermissions" &&
                context.queryPolicy.permissionMode !== "bypassPermissions" &&
                !announcedBypassDowngrades.has(turnInput.threadId)
              ) {
                announcedBypassDowngrades.add(turnInput.threadId);
                if (announcedBypassDowngrades.size > 1000) {
                  const oldest = announcedBypassDowngrades.values().next().value;
                  if (oldest !== undefined) announcedBypassDowngrades.delete(oldest);
                }
                const nativeItemId = `bypass-policy-downgrade:${context.providerTurnId}`;
                const notice =
                  "Hobotnica could not confirm Claude bypass permissions here, so Full access is running with approval checks.";
                yield* ctx.ops.emitProviderEvent({
                  type: "turn_item.updated",
                  driver: CLAUDE_PROVIDER,
                  turnItem: {
                    id: idAllocator.derive.turnItemFromProviderItem({
                      driver: CLAUDE_PROVIDER,
                      nativeItemId,
                    }),
                    threadId: turnInput.threadId,
                    runId: turnInput.runId,
                    nodeId: turnInput.rootNodeId,
                    providerThreadId: turnInput.providerThread.id,
                    providerTurnId: context.providerTurnId,
                    nativeItemRef: {
                      driver: CLAUDE_PROVIDER,
                      nativeId: nativeItemId,
                      strength: "weak",
                    },
                    parentItemId: null,
                    ordinal: yield* ctx.ops.resolveItemOrdinal(context, nativeItemId),
                    type: "system_notice",
                    status: "completed",
                    title: notice,
                    message: notice,
                    startedAt,
                    completedAt: startedAt,
                    updatedAt: startedAt,
                  },
                });
              }
              // An init that arrived before this turn attached, as on a reused session.
              yield* announceAutoFallback(context, querySession);
              yield* ctx.ops.emitProviderEvent({
                type: "provider_turn.updated",
                driver: CLAUDE_PROVIDER,
                providerTurn: ctx.ops.providerTurnPayload({
                  context,
                  status: "running",
                  completedAt: null,
                }),
              });
            });
            // `offer` may call this twice; a second call must not restore notes compaction cleared.
            let offerCommitted = false;
            const commitOffer = () => {
              if (offerCommitted) return;
              offerCommitted = true;
              pdfReservation.commit();
              if (appContextSent) {
                context.appContextOffered = claudeAppContextDigests(appContext);
              }
            };
            const beforeYield =
              maintenanceExpiresAt === undefined
                ? undefined
                : Effect.gen(function* () {
                    const completedAt = yield* DateTime.now;
                    if (
                      (yield* Ref.get(activeTurn)) !== context ||
                      context.finalizing ||
                      context.maintenancePromptPending !== true
                    )
                      return false;
                    context.maintenancePromptPending = false;
                    if (DateTime.toEpochMillis(completedAt) < Date.parse(maintenanceExpiresAt))
                      return true;
                    yield* ctx.ops.finalizeActiveTurn({
                      context,
                      status: "failed",
                      completedAt,
                      failure: makeProviderFailure({
                        class: "provider_error",
                        message: "The prompt cache expired before idle compaction could start.",
                        code: "expired_before_dispatch",
                        retryable: false,
                      }),
                    });
                    return false;
                  }).pipe(Effect.uninterruptible);
            const offerUserMessage =
              userMessage === null
                ? Effect.void
                : ctx.ops
                    .startUserTurnForWakeReports(nativeThreadId)
                    .pipe(
                      Effect.andThen(
                        Effect.uninterruptibleMask((restore) =>
                          restore(
                            querySession.query.offer(userMessage, commitOffer, beforeYield),
                          ).pipe(Effect.tap(() => Effect.sync(commitOffer))),
                        ),
                      ),
                    );
            if (userMessage !== null && !turnInput.resume) {
              yield* attachTurn;
              yield* offerUserMessage;
              return;
            }
            // Transcript reads suspend replay; hold SDK frames until the buffer is applied to preserve order.
            yield* sdkMessageLock.withPermits(1)(
              Effect.gen(function* () {
                yield* attachTurn;
                const buffered = (yield* Ref.get(wakeBuffers)).get(nativeThreadId)?.messages ?? [];
                const latch = (yield* Ref.get(requestedContinuations)).get(nativeThreadId);
                // This run carries the Monitor tag, which starts no delegated follow-up, so a wake
                // buffered behind the Monitor event is left for a continuation of its own.
                const ownEndIndex =
                  latch?.monitorEvent === true && latch.end !== undefined
                    ? buffered.indexOf(latch.end)
                    : -1;
                const leavesLaterWake =
                  ownEndIndex !== -1 &&
                  (yield* ctx.ops.holdsBufferedWake(
                    nativeThreadId,
                    buffered.slice(ownEndIndex + 1),
                  ));
                const drained = leavesLaterWake ? buffered.slice(0, ownEndIndex + 1) : buffered;
                yield* Ref.update(requestedContinuations, (current) => {
                  const updated = new Map(current);
                  updated.delete(nativeThreadId);
                  return updated;
                });
                // A root frame clears the absorbed marker, so behind a split it is the later wake's
                // and stays; the split wake was absorbed when its end is not a result.
                const wakeAbsorbed = leavesLaterWake
                  ? latch?.end?.type !== "result"
                  : (yield* Ref.get(absorbedWakes)).has(nativeThreadId);
                if (!leavesLaterWake) yield* ctx.ops.forgetAbsorbedWake(nativeThreadId);
                if (drained.length === 0) {
                  if (turnInput.resume) return;
                  const completedAt = yield* DateTime.now;
                  yield* ctx.ops.finalizeActiveTurn({ context, status: "completed", completedAt });
                  return;
                }
                // Replay results last to avoid rebuffering later frames. An empty turn's result must not settle a newer running turn.
                const lastResultIndex = drained.findLastIndex((entry) => entry.type === "result");
                const tailResult = drained[lastResultIndex];
                const emptyTurnBeforeNextTurn =
                  tailResult?.type === "result" &&
                  tailResult.num_turns === 0 &&
                  !tailResult.is_error &&
                  terminalStatusFromResult(tailResult) === "completed" &&
                  drained
                    .slice(lastResultIndex + 1)
                    .some((entry) => isClaudeTurnStartMessage(entry));
                // The CLI can append empty task successes after a failure. Filter
                // those for replay without changing the raw-tail successor guard.
                const replayResultIndex = drained.findLastIndex(
                  (entry) =>
                    entry.type === "result" && !isClaudeEmptyTaskNotificationSuccess(entry),
                );
                const lastResult =
                  drained[replayResultIndex === -1 ? lastResultIndex : replayResultIndex];
                const opaqueReplayTombstones = ctx.ops.taskIdSetForNativeThread(
                  yield* Ref.get(opaqueBackgroundTaskReplayTombstonesByNativeThread),
                  nativeThreadId,
                );
                const hasOpaqueTaskNotification = drained.some(
                  (entry) =>
                    entry.type === "system" &&
                    entry.subtype === "task_notification" &&
                    opaqueReplayTombstones.has(entry.task_id),
                );
                for (const entry of drained) {
                  if (
                    !(yield* Ref.get(wakeBuffers)).get(nativeThreadId)?.messages.includes(entry)
                  ) {
                    continue;
                  }
                  if (entry.type !== "result") {
                    yield* handleSdkMessage({ query: querySession.query, message: entry });
                  }
                  yield* Ref.update(wakeBuffers, (current) => {
                    const buffered = current.get(nativeThreadId);
                    if (buffered === undefined) return current;
                    const index = buffered.messages.indexOf(entry);
                    if (index === -1) return current;
                    const messages = [
                      ...buffered.messages.slice(0, index),
                      ...buffered.messages.slice(index + 1),
                    ];
                    const next = new Map(current);
                    if (messages.length === 0) next.delete(nativeThreadId);
                    else next.set(nativeThreadId, { ...buffered, messages });
                    return next;
                  });
                }
                if (lastResult !== undefined && !emptyTurnBeforeNextTurn) {
                  yield* handleSdkMessage({ query: querySession.query, message: lastResult });
                  if (leavesLaterWake) yield* ctx.ops.offerBufferedWake(nativeThreadId);
                  return;
                }
                if (wakeAbsorbed || (hasOpaqueTaskNotification && !context.nativeWakeStarted)) {
                  const completedAt = yield* DateTime.now;
                  yield* ctx.ops.finalizeActiveTurn({ context, status: "completed", completedAt });
                  if (leavesLaterWake) yield* ctx.ops.offerBufferedWake(nativeThreadId);
                } else if (!context.nativeWakeStarted && !turnInput.resume) {
                  yield* Effect.sleep(CLAUDE_WAKE_TURN_START_DEADLINE).pipe(
                    Effect.andThen(
                      sdkMessageLock.withPermits(1)(
                        Effect.gen(function* () {
                          if (
                            (yield* Ref.get(activeTurn)) !== context ||
                            (yield* Ref.get(queryContext)) !== querySession ||
                            querySession.stopping ||
                            context.nativeWakeStarted ||
                            (yield* Ref.get(interruptedTurns)).has(context.providerTurnId)
                          )
                            return;
                          yield* Effect.logWarning(
                            "orchestration-v2.claude-wake-turn-never-opened",
                            {
                              providerTurnId: context.providerTurnId,
                              nativeThreadId,
                            },
                          );
                          const completedAt = yield* DateTime.now;
                          yield* ctx.ops.finalizeActiveTurn({
                            context,
                            status: "completed",
                            completedAt,
                          });
                        }),
                      ),
                    ),
                    Effect.forkIn(sessionScope),
                  );
                }
              }),
            );
            if (userMessage !== null) {
              yield* sdkMessageLock.withPermits(1)(
                Effect.gen(function* () {
                  if ((yield* Ref.get(activeTurn)) === context) yield* offerUserMessage;
                }),
              );
            }
          },
          (effect, turnInput) =>
            effect.pipe(
              Effect.scoped,
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterTurnStartError({
                    driver: CLAUDE_PROVIDER,
                    threadId: turnInput.threadId,
                    providerThreadId: turnInput.providerThread.id,
                    runId: turnInput.runId,
                    cause,
                  }),
              ),
            ),
        );

        const interruptTurn = Effect.fn("ClaudeAdapterV2.interruptTurn")(
          function* (turnInput: ProviderAdapter.ProviderAdapterV2InterruptInput) {
            const existing = yield* Ref.get(queryContext);
            const currentTurn = yield* Ref.get(activeTurn);
            const nativeThreadId = turnInput.providerThread.nativeThreadRef?.nativeId ?? null;
            if (currentTurn === null && turnInput.requestRuntimeRestart === true) {
              if (nativeThreadId === null) return;
              if (existing === null || existing.nativeThreadId !== nativeThreadId) {
                yield* ctx.ops.clearWakeStateForNativeThread(nativeThreadId);
                yield* ctx.ops.resetBackgroundTaskStateForNativeThreadProcess(nativeThreadId, {
                  status: "idle",
                });
                return;
              }
              yield* closeLiveQueryForNativeThread(nativeThreadId);
              const current = yield* Ref.get(queryContext);
              if (current === null || current.query === existing.query) {
                yield* ctx.ops.clearWakeStateForNativeThread(nativeThreadId);
                yield* ctx.ops.resetBackgroundTaskStateForNativeThreadProcess(nativeThreadId, {
                  status: "idle",
                });
              }
              return;
            }
            if (existing === null) {
              return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                driver: CLAUDE_PROVIDER,
                detail: `Claude provider thread ${turnInput.providerThread.id} has no live query.`,
              });
            }
            if (currentTurn?.providerTurnId !== turnInput.providerTurnId) {
              return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                driver: CLAUDE_PROVIDER,
                detail: `Claude provider turn ${turnInput.providerTurnId} is not the active turn.`,
              });
            }
            const queuedOrFinalizingMaintenance =
              currentTurn.maintenancePromptPending === true ||
              (currentTurn.maintenancePromptPending !== undefined && currentTurn.finalizing);
            if (queuedOrFinalizingMaintenance) {
              currentTurn.maintenancePromptPending = false;
              if (turnInput.requestRuntimeRestart !== true) {
                if (currentTurn.finalizing) return;
                return yield* DateTime.now.pipe(
                  Effect.flatMap((completedAt) =>
                    ctx.ops.finalizeActiveTurn({
                      context: currentTurn,
                      status: "interrupted",
                      completedAt,
                    }),
                  ),
                  Effect.uninterruptible,
                );
              }
              // Query exit settles a queued compact. A finalization already in progress
              // owns its terminal outcome.
              existing.stopping = true;
            }
            yield* Ref.update(interruptedTurns, (current) => {
              const next = new Set(current);
              next.add(turnInput.providerTurnId);
              return next;
            });
            if (!(yield* Deferred.isDone(existing.closed))) {
              if (!queuedOrFinalizingMaintenance) {
                yield* existing.query.interrupt.pipe(
                  Effect.timeoutOption("10 seconds"),
                  // Teardown can close the CLI between the check and the write.
                  Effect.catch((error) =>
                    Deferred.isDone(existing.closed).pipe(
                      Effect.flatMap((closed) => (closed ? Effect.void : Effect.fail(error))),
                    ),
                  ),
                );
              }
              yield* existing.query.close.pipe(Effect.ignore);
            }
            const closed = yield* Deferred.await(existing.closed).pipe(
              Effect.timeoutOption(ProviderAdapter.PROVIDER_STOP_CONFIRM_TIMEOUT_MS),
            );
            if (Option.isSome(closed)) {
              return;
            }
            // The turn stays open: the CLI may still be working, and the user decides
            // whether to Force stop it.
            yield* Effect.logWarning("orchestration-v2.claude-query-interrupt-timeout", {
              providerSessionId: input.providerSessionId,
              providerThreadId: turnInput.providerThread.id,
              providerTurnId: turnInput.providerTurnId,
            });
            return yield* new ProviderAdapter.ProviderAdapterInterruptTimeoutError({
              driver: CLAUDE_PROVIDER,
              providerThreadId: turnInput.providerThread.id,
              providerTurnId: turnInput.providerTurnId,
              timeoutMs: ProviderAdapter.PROVIDER_STOP_CONFIRM_TIMEOUT_MS,
            });
          },
          (effect, turnInput) =>
            effect.pipe(
              Effect.mapError((cause) =>
                cause._tag === "ProviderAdapterInterruptTimeoutError"
                  ? cause
                  : new ProviderAdapter.ProviderAdapterInterruptError({
                      driver: CLAUDE_PROVIDER,
                      providerThreadId: turnInput.providerThread.id,
                      providerTurnId: turnInput.providerTurnId,
                      cause,
                    }),
              ),
            ),
        );

        registerOps({ interruptTurn } satisfies Pick<ClaudeOps, "interruptTurn">);

        registerOps(makeClaudeSubagentBackgrounding(ctx));

        const steerTurn = Effect.fn("ClaudeAdapterV2.steerTurn")(
          function* (turnInput: ProviderAdapter.ProviderAdapterV2SteerInput) {
            ctx.adapter.modelCatalog = yield* loadModelCatalog;
            // Measured from the request, not from when the moves are forked:
            // building the message and the moves can take clock time a timer
            // started later would not count, and the steer would wait past it.
            const backgroundDeadline =
              (yield* Clock.currentTimeMillis) + BACKGROUND_MOVE_TIMEOUT_MS;
            const existing = yield* Ref.get(queryContext);
            if (existing === null) {
              return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                driver: CLAUDE_PROVIDER,
                detail: `Claude provider thread ${turnInput.providerThread.id} has no live query.`,
              });
            }
            const currentTurn = yield* Ref.get(activeTurn);
            if (currentTurn?.providerTurnId !== turnInput.providerTurnId) {
              return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                driver: CLAUDE_PROVIDER,
                detail: `Claude provider turn ${turnInput.providerTurnId} is not the active turn.`,
              });
            }
            // Claude echoes this uuid once it accepts the steer.
            const steerUuid = yield* random.uuidV4().pipe(
              Effect.filterOrFail(isClaudePromptUuid),
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterProtocolError({
                    driver: CLAUDE_PROVIDER,
                    detail: "Failed to allocate a Claude prompt uuid.",
                    payload: cause,
                  }),
              ),
            );
            const pdfReservation = yield* reserveClaudePdfBudget(
              pdfBudgets.get(existing.nativeThreadId) ??
                makeClaudeAttachmentBudget({
                  pagesUsed: CLAUDE_ATTACHMENT_MAX_PAGES,
                  bytesUsed: CLAUDE_ATTACHMENT_MAX_BYTES,
                }),
              ctx.ops.persistAttachmentBudget(existing.nativeThreadId),
            );
            // A selection sent with the steer applies to the running turn when the live process can switch to it.
            const steerCatalog =
              turnInput.modelSelection === undefined
                ? undefined
                : yield* routedCatalogFor(existing);
            const steerSelection =
              turnInput.modelSelection === undefined || steerCatalog === undefined
                ? undefined
                : compileClaudeModelSelection(turnInput.modelSelection, steerCatalog);
            const steerToolSearchOverride =
              turnInput.modelSelection === undefined ||
              steerSelection === undefined ||
              steerCatalog === undefined
                ? existing.toolSearchOverride
                : yield* resolveToolSearchOverride(
                    existing.settingsCwd,
                    existing.launchArgSettings,
                    resolveClaudeCatalogContextWindowTokens(
                      steerCatalog,
                      turnInput.modelSelection,
                    ) ??
                      reportedContextWindows.get(steerSelection.apiModelId) ??
                      null,
                  );
            const liveSteerSelection =
              steerSelection !== undefined &&
              existing.selection.queryIdentity !== steerSelection.queryIdentity &&
              existing.toolSearchOverride === steerToolSearchOverride &&
              canApplyClaudeSelectionLive(existing.selection, steerSelection) &&
              (existing.selection.apiModelId === steerSelection.apiModelId ||
                existing.openedPermissionMode === currentTurn.queryPolicy.permissionMode)
                ? steerSelection
                : undefined;
            const steerMessage = yield* makeClaudeUserMessageWithAttachments({
              text: applyClaudePromptEffortPrefix(
                turnInput.message.text,
                (
                  liveSteerSelection ??
                  compileClaudeModelSelection(
                    currentTurn.input.modelSelection,
                    ctx.adapter.modelCatalog,
                  )
                ).promptEffort,
              ),
              attachments: turnInput.message.attachments,
              // "now" makes Claude Code cancel the tool calls in flight and report them as a user refusal.
              priority: "next",
              uuid: steerUuid,
              attachmentsDir,
              fileSystem,
              pdfReservation,
              skills: yield* userInvocableSkills(currentTurn.input.runtimePolicy.cwd),
            }).pipe(
              Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
              Effect.provideService(Path.Path, path),
            );
            // Notes this turn's prompt or an earlier steer already carried are not sent again.
            const appContext = turnInput.appContext ?? [];
            const seenAppContext =
              currentTurn.appContextOffered ?? deliveredAppContext.get(existing.nativeThreadId);
            const userMessage = withClaudeAppContext(
              steerMessage,
              unseenClaudeAppContext(appContext, seenAppContext),
              pdfReservation,
            );
            // `offer` may call this twice; a second call must not restore notes compaction cleared.
            let offerCommitted = false;
            const appContextBefore = currentTurn.appContextOffered;
            const appContextOffered =
              userMessage === steerMessage ? undefined : claudeAppContextDigests(appContext);
            const commitOffer = () => {
              if (offerCommitted) return;
              offerCommitted = true;
              pdfReservation.commit();
              if (appContextOffered !== undefined) {
                currentTurn.appContextOffered = appContextOffered;
              }
            };
            yield* ctx.ops.backgroundForegroundSubagents(existing, backgroundDeadline);
            if (liveSteerSelection !== undefined) {
              yield* applySelectionLive(existing, liveSteerSelection);
            }
            // The turn can end while the moves or the selection change are answered.
            // A steer offered then would start a new turn the orchestrator never
            // asked for, so the steer fails and the orchestrator starts the follow-up turn.
            if (
              (yield* Ref.get(activeTurn))?.providerTurnId !== turnInput.providerTurnId ||
              (yield* Ref.get(queryContext)) !== existing ||
              // No yield between this check and the set below.
              currentTurn.steersClosed
            ) {
              return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                driver: CLAUDE_PROVIDER,
                detail: `Claude provider turn ${turnInput.providerTurnId} ended before the steer was sent.`,
              });
            }
            // Register before offering: Claude can start the steer and end the turn before offer returns.
            const messageId = turnInput.message.messageId;
            currentTurn.steerUuids.add(steerUuid);
            currentTurn.pendingSteers.set(steerUuid, {
              messageId,
              text: turnInput.message.text,
              liveQuery: existing,
              pdfReservation,
              appContextOffered,
              appContextBefore,
            });
            yield* Ref.update(steeredTurns, (current) => {
              const next = new Set(current);
              next.add(turnInput.providerTurnId);
              return next;
            });
            yield* ctx.ops.emitSteerStatus(currentTurn, messageId, "pending");
            yield* Effect.uninterruptibleMask((restore) =>
              restore(existing.query.offer(userMessage, commitOffer)).pipe(
                Effect.tap(() => Effect.sync(commitOffer)),
              ),
            ).pipe(
              Effect.onError(() =>
                currentTurn.pendingSteers.delete(steerUuid)
                  ? ctx.ops.emitSteerStatus(currentTurn, messageId, "completed")
                  : Effect.void,
              ),
            );
          },
          (effect, turnInput) =>
            effect.pipe(
              Effect.scoped,
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterSteerRunError({
                    driver: CLAUDE_PROVIDER,
                    providerThreadId: turnInput.providerThread.id,
                    providerTurnId: turnInput.providerTurnId,
                    cause,
                  }),
              ),
            ),
        );

        const closeSession = Effect.fnUntraced(function* () {
          const existing = yield* Ref.get(queryContext);
          if (existing !== null) {
            // Marked first so a concurrent Stop skips or tolerates writes to the closing CLI;
            // the scope interrupts the stream fiber, so it may never mark its query closed.
            yield* Deferred.succeed(existing.closed, undefined);
            yield* existing.query.close.pipe(Effect.ignore);
          }
          yield* Effect.yieldNow;
          yield* queryRunner.assertComplete.pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("orchestration-v2.claude-query-runner-incomplete", {
                providerSessionId: input.providerSessionId,
                cause,
              }),
            ),
          );
        });

        const closeLiveQueryForNativeThread = Effect.fnUntraced(function* (nativeThreadId: string) {
          const existing = yield* Ref.get(queryContext);
          if (
            existing === null ||
            (existing.nativeThreadId !== nativeThreadId &&
              clearedNativeSessions.get(existing.nativeThreadId) !== nativeThreadId)
          ) {
            return;
          }

          existing.stopping = true;
          yield* existing.query.close.pipe(Effect.ignore);
          const closed = yield* Deferred.await(existing.closed).pipe(
            Effect.timeoutOption("10 seconds"),
          );
          if (Option.isSome(closed)) {
            return;
          }

          yield* Effect.logWarning("orchestration-v2.claude-query-close-timeout-before-fork", {
            providerSessionId: input.providerSessionId,
            nativeThreadId,
          });
          const ownedLiveQuery = yield* Ref.modify(queryContext, (current) =>
            current?.query === existing.query ? [true, null] : [false, current],
          );
          if (ownedLiveQuery) {
            yield* ctx.ops.finalizeActiveTurnAfterQueryExit(existing);
            yield* ctx.ops.endSubagentCallsOfClosedQuery(existing.nativeThreadId, "interrupted");
          } else {
            yield* ctx.ops.endSubagentsOfReplacedQuery(existing);
          }
          yield* Deferred.succeed(existing.closed, undefined);
        });

        yield* Effect.addFinalizer(() => closeSession());

        // Metadata-only transcripts cannot be resumed or recreated; fail resumeThread to trigger a fresh session and handoff.
        const claudeTranscriptState = Effect.fn("ClaudeAdapterV2.claudeTranscriptState")(function* (
          nativeThreadId: string,
        ) {
          const projectsDir = yield* claudeProjectsDir;
          // Any message in any transcript copy means Claude may still resume it.
          let found = false;
          let unreadable = false;
          for (const project of yield* fileSystem.readDirectory(projectsDir)) {
            const transcriptPath = path.join(projectsDir, project, `${nativeThreadId}.jsonl`);
            // Stray files beside the project dirs fail with ENOTDIR.
            if (
              !(yield* fileSystem.exists(transcriptPath).pipe(Effect.orElseSucceed(() => false)))
            ) {
              continue;
            }
            const conversationLine = yield* fileSystem
              .stream(transcriptPath)
              .pipe(
                Stream.decodeText,
                Stream.splitLines,
                Stream.filter(isClaudeConversationLine),
                Stream.runHead,
                Effect.option,
              );
            if (Option.isNone(conversationLine)) {
              unreadable = true;
              continue;
            }
            if (Option.isSome(conversationLine.value)) {
              return "conversation" as const;
            }
            found = true;
          }
          return found && !unreadable ? ("empty" as const) : ("missing" as const);
        });

        const runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime = {
          instanceId: adapterOptions.instanceId,
          driver: CLAUDE_PROVIDER,
          providerSessionId: input.providerSessionId,
          providerSession: session,
          getModelContextWindow: (selection) => claudeContextWindow(selection) ?? undefined,
          events: Stream.fromEffectRepeat(Queue.take(events)),
          backgroundTasksEndWithProcess: true,
          hasPendingBackgroundWork: Effect.gen(function* () {
            // A wakeup can be up to an hour out, past the idle timeout, and dies with the process.
            if (scheduledWakeupsByNativeThread.size > 0) {
              return true;
            }
            for (const roster of (yield* Ref.get(pendingBackgroundTasksByNativeThread)).values()) {
              if (roster.size > 0) {
                return true;
              }
            }
            for (const subagent of (yield* Ref.get(sessionSubagentsByTaskId)).values()) {
              if (subagent.task.status === "running") {
                return true;
              }
            }
            const buffers = yield* Ref.get(wakeBuffers);
            for (const entry of buffers.values()) {
              if (
                entry.messages.some(
                  (message) =>
                    message.type === "user" ||
                    message.type === "assistant" ||
                    message.type === "result",
                )
              ) {
                return true;
              }
            }
            return false;
          }),
          // Untraced: the run's event stream calls this once per provider event.
          hasPendingBackgroundWorkForThread: Effect.fnUntraced(function* (providerThread, options) {
            const nativeThreadId = providerThread.nativeThreadRef?.nativeId;
            if (nativeThreadId === undefined || nativeThreadId === null) {
              return false;
            }
            if (options?.includeSubagents) {
              const live = yield* Ref.get(queryContext);
              if (
                live?.nativeThreadId === nativeThreadId &&
                !live.stopping &&
                (yield* liveProcessRunsBackgroundWork(live))
              )
                return true;
            }
            return (
              ctx.ops.rosterForNativeThread(
                yield* Ref.get(pendingBackgroundTasksByNativeThread),
                nativeThreadId,
              ).size > 0
            );
          }),
          ensureThread: Effect.fn("ClaudeAdapterV2.ensureThread")(
            function* (threadInput: ProviderAdapter.ProviderAdapterV2EnsureThreadInput) {
              const createdAt = yield* DateTime.now;
              const nativeThreadId = yield* queryRunner.allocateSessionId;
              if (threadInput.title !== undefined) {
                appliedSessionTitles.set(nativeThreadId, threadInput.title);
              }
              const providerThread = makeProviderThread({
                idAllocator,
                providerInstanceId: adapterOptions.instanceId,
                appThreadId: threadInput.threadId,
                providerSessionId: input.providerSessionId,
                nativeThreadId,
                ...(threadInput.title !== undefined
                  ? { nativeMetadata: { title: normalizeClaudeSessionTitle(threadInput.title) } }
                  : {}),
                now: createdAt,
              });
              yield* ctx.ops.rememberProviderThread(providerThread);
              return providerThread;
            },
            (effect, threadInput) =>
              effect.pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderAdapter.ProviderAdapterEnsureThreadError({
                      driver: CLAUDE_PROVIDER,
                      threadId: threadInput.threadId,
                      cause,
                    }),
                ),
              ),
          ),
          resumeThread: Effect.fn("ClaudeAdapterV2.resumeThread")(
            function* (threadInput: {
              readonly providerThread: OrchestrationV2ProviderThread;
              readonly importedNativeSession?: boolean;
              readonly requireExistingNativeThread?: boolean;
            }) {
              const nativeThreadId = threadInput.providerThread.nativeThreadRef?.nativeId;
              if (nativeThreadId !== undefined && nativeThreadId !== null) {
                const recordedTitle = threadInput.providerThread.nativeMetadata?.title;
                if (recordedTitle !== undefined && recordedTitle !== null) {
                  appliedSessionTitles.set(nativeThreadId, recordedTitle);
                }
              }
              if (
                nativeThreadId !== undefined &&
                nativeThreadId !== null &&
                // A live process holds the conversation even before saving it.
                (yield* Ref.get(queryContext))?.nativeThreadId !== nativeThreadId
              ) {
                if (missingNativeThreads.has(nativeThreadId)) {
                  return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                    driver: CLAUDE_PROVIDER,
                    detail: `Claude Code has no conversation ${nativeThreadId} to resume.`,
                  });
                }
                // An unreadable transcript leaves the resume to the CLI.
                const transcript = yield* claudeTranscriptState(nativeThreadId).pipe(
                  Effect.orElseSucceed(() => "missing" as const),
                );
                // Opening a missing imported session would start an empty one under its id.
                if (
                  transcript === "empty" ||
                  (transcript === "missing" &&
                    (threadInput.importedNativeSession === true ||
                      threadInput.requireExistingNativeThread === true))
                ) {
                  return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                    driver: CLAUDE_PROVIDER,
                    detail: `Claude session ${nativeThreadId} has no conversation to resume.`,
                  });
                }
                // A session imported from the terminal has history but no T3
                // provider turns; opening it with sessionId fails "already in use".
                if (transcript === "conversation") {
                  yield* Ref.update(openedNativeThreads, (current) =>
                    current.has(nativeThreadId) ? current : new Set(current).add(nativeThreadId),
                  );
                }
              }
              const updatedAt = yield* DateTime.now;
              const appliedTitle =
                nativeThreadId !== undefined && nativeThreadId !== null
                  ? appliedSessionTitles.get(nativeThreadId)
                  : undefined;
              const providerThread: OrchestrationV2ProviderThread = {
                ...threadInput.providerThread,
                providerSessionId: input.providerSessionId,
                status: "idle" as const,
                ...(appliedTitle !== undefined
                  ? {
                      nativeMetadata: {
                        ...threadInput.providerThread.nativeMetadata,
                        title: normalizeClaudeSessionTitle(appliedTitle),
                      },
                    }
                  : {}),
                updatedAt,
              };
              yield* ctx.ops.rememberProviderThread(providerThread);
              return providerThread;
            },
            (effect, threadInput) =>
              effect.pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderAdapter.ProviderAdapterResumeThreadError({
                      driver: CLAUDE_PROVIDER,
                      providerSessionId: input.providerSessionId,
                      providerThreadId: threadInput.providerThread.id,
                      cause,
                    }),
                ),
              ),
          ),
          resumeTurn: (input) => startTurn(ProviderAdapter.resumeTurnInput(input)),
          startTurn,
          compactThread: (turnInput) =>
            startTurn({
              ...turnInput,
              message: { ...turnInput.message, text: "/compact" },
            }),
          steerTurn,
          mcpApps: {
            listTools: Effect.fn("ClaudeAdapterV2.listMcpTools")(function* ({
              providerThread,
              server,
            }) {
              const { liveQuery, statuses } = yield* ctx.ops.mcpAppServerStatuses(
                providerThread,
                server,
              );
              const status = statuses.find((candidate) => candidate.name === server);
              const rules = yield* liveQuery.query.listPermissionRules.pipe(
                Effect.orElseSucceed(() => null),
              );
              return (status?.tools ?? []).map((tool) => claudeMcpToolForApps(tool, rules));
            }),
            callTool: Effect.fn("ClaudeAdapterV2.callMcpTool")(function* (call) {
              const { liveQuery, statuses } = yield* ctx.ops.mcpAppServerStatuses(
                call.providerThread,
                call.server,
              );
              const tool = claudeMcpToolName(call.server, call.tool);
              const sameName = (
                statuses.find((status) => status.name === call.server)?.tools ?? []
              ).filter((candidate) => claudeMcpToolName(call.server, candidate.name) === tool);
              // `refresh.weather` and `refresh_weather` reach Claude as one name, so the checked tool may not be the one run.
              if (sameName.length > 1) {
                return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                  driver: CLAUDE_PROVIDER,
                  detail: "Another tool on this MCP server has the same Claude tool name.",
                });
              }
              // mcp_call skips Claude's permission check, so its deny rules are applied here.
              const rules = yield* liveQuery.query.listPermissionRules.pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderAdapter.ProviderAdapterProtocolError({
                      driver: CLAUDE_PROVIDER,
                      detail: `Claude's permission rules could not be read, so ${tool} was not called.`,
                      cause,
                    }),
                ),
              );
              if (claudeRulesMayCoverMcpTools(rules, ["deny"])) {
                return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                  driver: CLAUDE_PROVIDER,
                  detail: `A Claude deny rule may cover ${tool}, so it was not called.`,
                });
              }
              return claudeMcpCallToolResult(
                yield* liveQuery.query
                  .callMcpTool({
                    tool,
                    arguments: call.arguments,
                  })
                  .pipe(
                    Effect.mapError(
                      (cause) =>
                        new ProviderAdapter.ProviderAdapterProtocolError({
                          driver: CLAUDE_PROVIDER,
                          detail: "Claude MCP tool call failed.",
                          cause,
                        }),
                    ),
                  ),
              );
            }),
            readResource: Effect.fn("ClaudeAdapterV2.readMcpResource")(function* (read) {
              const { liveQuery } = yield* ctx.ops.mcpAppServerStatuses(
                read.providerThread,
                read.server,
              );
              return yield* liveQuery.query
                .readMcpResource({ server: read.server, uri: read.uri })
                .pipe(
                  Effect.mapError(
                    (cause) =>
                      new ProviderAdapter.ProviderAdapterProtocolError({
                        driver: CLAUDE_PROVIDER,
                        detail: "Claude MCP resource read failed.",
                        cause,
                      }),
                  ),
                );
            }),
          },
          applyModelSelection: Effect.fn("ClaudeAdapterV2.applyModelSelection")(function* ({
            providerThread,
            modelSelection,
          }) {
            const live = yield* Ref.get(queryContext);
            if (
              live === null ||
              live.stopping ||
              live.nativeThreadId !== providerThread.nativeThreadRef?.nativeId
            ) {
              return;
            }
            const selection = compileClaudeModelSelection(
              modelSelection,
              yield* routedCatalogFor(live),
            );
            // A model change still waits for the next turn, which checks it against the turn's permission mode.
            if (
              live.selection.queryIdentity === selection.queryIdentity ||
              live.selection.apiModelId !== selection.apiModelId ||
              !canApplyClaudeSelectionLive(live.selection, selection)
            ) {
              return;
            }
            // A failed update clears the live identity, so the next turn applies the selection again.
            yield* applySelectionLive(live, selection).pipe(
              Effect.catch((cause) =>
                Effect.logWarning("orchestration-v2.claude-live-selection-failed", { cause }),
              ),
            );
          }),
          applyThreadTitle: Effect.fn("ClaudeAdapterV2.applyThreadTitle")(function* ({
            providerThread,
            title,
          }) {
            const live = yield* Ref.get(queryContext);
            if (
              live === null ||
              live.stopping ||
              live.nativeThreadId !== providerThread.nativeThreadRef?.nativeId
            ) {
              return;
            }
            yield* ctx.ops.applySessionTitle(live.query, live.nativeThreadId, title);
          }),
          mcpSignIn: {
            start: Effect.fn("ClaudeAdapterV2.mcpSignIn.start")(function* ({
              providerThread,
              server,
            }) {
              const liveQuery = yield* ctx.ops.liveQueryForThread(providerThread);
              const authorizationUrl = yield* liveQuery.query.mcpAuthenticate(server).pipe(
                Effect.mapError(
                  () =>
                    new ProviderMcpSignInError({
                      server,
                      detail: `Claude couldn't start the sign-in to ${server}.`,
                    }),
                ),
              );
              return { authorizationUrl };
            }),
            complete: Effect.fn("ClaudeAdapterV2.mcpSignIn.complete")(function* ({
              providerThread,
              server,
              callbackUrl,
            }) {
              const fail = (detail: string) => new ProviderMcpSignInError({ server, detail });
              const liveQuery = yield* ctx.ops.liveQueryForThread(providerThread);
              const statuses = yield* liveQuery.query.mcpServerStatus.pipe(
                Effect.mapError(() => fail(`Claude couldn't finish the sign-in to ${server}.`)),
              );
              // A browser on this machine may already have finished it on Claude's own page.
              if (statuses.find((status) => status.name === server)?.status === "connected") return;
              const pasted = yield* Effect.try({
                try: () => pastedUrl(callbackUrl).toString(),
                catch: () =>
                  fail("That isn't an address. Paste the whole address from your browser."),
              });
              yield* liveQuery.query
                .mcpSubmitOAuthCallbackUrl({ server, callbackUrl: pasted })
                .pipe(
                  Effect.mapError(() =>
                    fail(
                      "Claude didn't accept that address. Paste the address your browser went to after you approved, or start again.",
                    ),
                  ),
                );
              // The CLI reconnects after its own callback page, but not after a pasted address.
              yield* liveQuery.query
                .reconnectMcpServer(server)
                .pipe(
                  Effect.mapError(() =>
                    fail(
                      `Signed in, but ${server} didn't reconnect. Restart the agent session to use it.`,
                    ),
                  ),
                );
            }),
          },
          stopTask: Effect.fn("ClaudeAdapterV2.stopTask")(function* ({ providerThread, taskId }) {
            const liveQuery = yield* Ref.get(queryContext);
            const task = (yield* Ref.get(sessionSubagentsByTaskId)).get(taskId);
            if (
              liveQuery === null ||
              liveQuery.stopping ||
              liveQuery.nativeThreadId !== providerThread.nativeThreadRef?.nativeId ||
              task === undefined ||
              task.task.threadId !== providerThread.appThreadId ||
              task.task.workflow === undefined ||
              task.task.status !== "running" ||
              liveQuery.subagentsFromEarlierProcesses.has(task)
            ) {
              return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                driver: CLAUDE_PROVIDER,
                detail: "No running workflow task belongs to this provider thread",
              });
            }
            workflowStopRequestedAt.set(taskId, DateTime.toEpochMillis(yield* DateTime.now));
            yield* liveQuery.query.stopTask(taskId).pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterProtocolError({
                    driver: CLAUDE_PROVIDER,
                    detail: "Workflow stop request failed",
                    cause,
                  }),
              ),
              Effect.onError(() => Effect.sync(() => workflowStopRequestedAt.delete(taskId))),
            );
          }),
          awaitBackgroundTasks: Effect.fn("ClaudeAdapterV2.awaitBackgroundTasks")(
            function* ({ providerThread, taskIds, awaited }) {
              const nativeThreadId = providerThread.nativeThreadRef?.nativeId;
              if (nativeThreadId == null) return { matched: [] };
              const roster = ctx.ops.rosterForNativeThread(
                yield* Ref.get(pendingBackgroundTasksByNativeThread),
                nativeThreadId,
              );
              const matched = [...new Set(taskIds)].filter((taskId) => roster.has(taskId));
              if (matched.length === 0) return { matched };
              if (awaited) {
                yield* ctx.ops.addTaskIdsToNativeThreadSet(
                  awaitedBackgroundTasksByNativeThread,
                  nativeThreadId,
                  matched,
                );
              } else {
                for (const taskId of matched) {
                  yield* ctx.ops.clearTaskIdFromNativeThreadSet(
                    awaitedBackgroundTasksByNativeThread,
                    nativeThreadId,
                    taskId,
                  );
                }
              }
              const active = yield* Ref.get(activeTurn);
              yield* ctx.ops.emitRosterUpdate(
                nativeThreadId,
                active?.nativeThreadId === nativeThreadId ? active : null,
              );
              return { matched };
            },
            (effect) => sdkMessageLock.withPermits(1)(effect),
          ),
          interruptTurn,
          stopSubagent: Effect.fn("ClaudeAdapterV2.stopSubagent")(function* (input) {
            const existing = yield* Ref.get(queryContext);
            const nativeThreadId = input.providerThread.nativeThreadRef?.nativeId;
            const subagent = (yield* Ref.get(sessionSubagentsByTaskId)).get(input.nativeTaskId);
            if (subagent?.task.threadId !== input.providerThread.appThreadId) {
              return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                driver: CLAUDE_PROVIDER,
                detail: "Claude subagent has no known owning task to confirm its outcome.",
              });
            }
            if (
              input.requestedAt !== undefined &&
              subagent.task.startedAt !== null &&
              DateTime.toEpochMillis(subagent.task.startedAt) >
                DateTime.toEpochMillis(input.requestedAt)
            )
              return;
            const confirmed = subagent.confirmedOutcome;
            if (confirmed !== undefined) return confirmed;
            if (
              existing === null ||
              existing.nativeThreadId !== nativeThreadId ||
              existing.subagentsFromEarlierProcesses.has(subagent)
            ) {
              return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                driver: CLAUDE_PROVIDER,
                detail: "Claude subagent has no live owning query with task stopping support.",
              });
            }
            const outcome =
              subagentStopOutcomes.get(input.nativeTaskId) ??
              (yield* Deferred.make<ProviderAdapter.ProviderAdapterV2SubagentOutcome>());
            subagentStopOutcomes.set(input.nativeTaskId, outcome);
            const recorded = (yield* Ref.get(sessionSubagentsByTaskId)).get(input.nativeTaskId);
            if (
              recorded?.task.startedAt === subagent.task.startedAt &&
              recorded.confirmedOutcome !== undefined
            ) {
              if (subagentStopOutcomes.get(input.nativeTaskId) === outcome)
                subagentStopOutcomes.delete(input.nativeTaskId);
              return recorded.confirmedOutcome;
            }
            const confirmedOutcome = yield* existing.query.stopTask(input.nativeTaskId).pipe(
              Effect.andThen(Deferred.await(outcome)),
              Effect.timeout("2 seconds"),
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterProtocolError({
                    driver: CLAUDE_PROVIDER,
                    detail: "Claude subagent Stop was not confirmed by a native outcome.",
                    cause,
                  }),
              ),
              Effect.ensuring(
                Effect.sync(() => {
                  if (subagentStopOutcomes.get(input.nativeTaskId) === outcome)
                    subagentStopOutcomes.delete(input.nativeTaskId);
                }),
              ),
            );
            const current = (yield* Ref.get(sessionSubagentsByTaskId)).get(input.nativeTaskId);
            return current?.task.startedAt === subagent.task.startedAt
              ? confirmedOutcome
              : undefined;
          }),
          respondToRuntimeRequest: Effect.fn("ClaudeAdapterV2.respondToRuntimeRequest")(
            function* (requestInput) {
              const pending = yield* pendingRuntimeRequests.get(String(requestInput.requestId));
              if (pending === undefined) {
                return yield* new ProviderAdapter.ProviderAdapterRuntimeRequestResponseError({
                  driver: CLAUDE_PROVIDER,
                  requestId: requestInput.requestId,
                  cause: new ProviderAdapter.ProviderAdapterProtocolError({
                    driver: CLAUDE_PROVIDER,
                    detail: `No pending Claude runtime request ${requestInput.requestId}.`,
                  }),
                });
              }
              if (pending.type === "user_input") {
                yield* Deferred.succeed(pending.answers, requestInput.answers ?? {});
                return;
              }
              if (requestInput.decision === undefined) {
                return yield* new ProviderAdapter.ProviderAdapterRuntimeRequestResponseError({
                  driver: CLAUDE_PROVIDER,
                  requestId: requestInput.requestId,
                  cause: new ProviderAdapter.ProviderAdapterProtocolError({
                    driver: CLAUDE_PROVIDER,
                    detail: `Claude ${pending.requestKind} request ${requestInput.requestId} requires an approval decision.`,
                  }),
                });
              }
              yield* Deferred.succeed(pending.decision, {
                decision: requestInput.decision,
                ...(requestInput.feedback === undefined ? {} : { feedback: requestInput.feedback }),
              });
            },
            (effect, requestInput) =>
              effect.pipe(
                Effect.mapError((cause) =>
                  ProviderAdapter.isProviderAdapterRuntimeRequestResponseError(cause)
                    ? cause
                    : new ProviderAdapter.ProviderAdapterRuntimeRequestResponseError({
                        driver: CLAUDE_PROVIDER,
                        requestId: requestInput.requestId,
                        cause,
                      }),
                ),
              ),
          ),
          readThreadSnapshot: (snapshotInput) =>
            Effect.fail(
              new ProviderAdapter.ProviderAdapterReadThreadSnapshotError({
                driver: CLAUDE_PROVIDER,
                providerThreadId: snapshotInput.providerThread.id,
                cause: "Claude V2 adapter does not implement snapshots.",
              }),
            ),
          prepareRollback: Effect.fn("ClaudeAdapterV2.prepareRollback")(
            function* (rollbackInput) {
              const nativeThreadId = yield* getNativeThreadId(rollbackInput.providerThread);
              const expectedRetainedHead =
                yield* resolveClaudeRollbackResumeSessionAt(rollbackInput);
              if (rollbackInput.target.type === "provider_turn" && expectedRetainedHead === null) {
                return yield* new ProviderAdapter.ProviderAdapterRollbackThreadError({
                  driver: CLAUDE_PROVIDER,
                  providerThreadId: rollbackInput.providerThread.id,
                  cause: "The retained Claude turn has no saved resume marker.",
                });
              }
              return {
                checkpointId: rollbackInput.target.checkpointId,
                nativeThreadId,
                originalHead: rollbackInput.expectedOriginalHead,
                firstRemovedTurn: rollbackInput.firstRemovedTurn,
                expectedRetainedHead,
                ...(rollbackInput.target.type === "thread_start" && expectedRetainedHead === null
                  ? { replacementSessionId: yield* queryRunner.allocateSessionId }
                  : {}),
              };
            },
            (effect, rollbackInput) =>
              effect.pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderAdapter.ProviderAdapterRollbackThreadError({
                      driver: CLAUDE_PROVIDER,
                      providerThreadId: rollbackInput.providerThread.id,
                      cause,
                    }),
                ),
              ),
          ),
          rollbackThread: Effect.fn("ClaudeAdapterV2.rollbackThread")(
            function* (rollbackInput) {
              const currentTurn = yield* Ref.get(activeTurn);
              if (currentTurn !== null) {
                return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                  driver: CLAUDE_PROVIDER,
                  detail: `Cannot roll back Claude provider thread ${rollbackInput.providerThread.id} while provider turn ${currentTurn.providerTurnId} is active.`,
                });
              }

              const nativeThreadId = yield* getNativeThreadId(rollbackInput.providerThread);
              yield* closeLiveQueryForNativeThread(nativeThreadId);
              // The rewound history may no longer hold the turns that carried app notes.
              deliveredAppContext.set(nativeThreadId, new Map());
              const now = yield* DateTime.now;
              const boundary = rollbackInput.boundary;
              if (
                boundary !== undefined &&
                (boundary.nativeThreadId !== nativeThreadId ||
                  boundary.checkpointId !== rollbackInput.target.checkpointId)
              ) {
                return yield* new ProviderAdapter.ProviderAdapterRollbackThreadError({
                  driver: CLAUDE_PROVIDER,
                  providerThreadId: rollbackInput.providerThread.id,
                  cause: "The saved Claude rollback boundary is invalid.",
                });
              }
              const resumeSessionAt =
                boundary === undefined
                  ? yield* resolveClaudeRollbackResumeSessionAt(rollbackInput)
                  : boundary.expectedRetainedHead;

              if (rollbackInput.target.type === "thread_start" && resumeSessionAt === null) {
                const resetNativeThreadId =
                  boundary?.replacementSessionId ?? (yield* queryRunner.allocateSessionId);
                return {
                  providerThread: {
                    ...makeProviderThread({
                      idAllocator,
                      providerInstanceId: adapterOptions.instanceId,
                      appThreadId: rollbackInput.providerThread.appThreadId,
                      ...(rollbackInput.providerThread.ownerNodeId === null
                        ? {}
                        : { ownerNodeId: rollbackInput.providerThread.ownerNodeId }),
                      providerSessionId: input.providerSessionId,
                      nativeThreadId: resetNativeThreadId,
                      ...(rollbackInput.providerThread.forkedFrom === null
                        ? {}
                        : { forkedFrom: rollbackInput.providerThread.forkedFrom }),
                      now,
                    }),
                    handoffIds: rollbackInput.providerThread.handoffIds,
                  },
                  messages: [],
                  runtimeRequests: [],
                };
              }

              const { claudeDeliveredAppContext: _delivered, ...nativeMetadata } =
                rollbackInput.providerThread.nativeMetadata ?? {};
              return {
                providerThread: {
                  ...rollbackInput.providerThread,
                  ...(rollbackInput.providerThread.nativeMetadata === null
                    ? {}
                    : { nativeMetadata }),
                  providerSessionId: input.providerSessionId,
                  nativeConversationHeadRef:
                    resumeSessionAt === null
                      ? null
                      : {
                          driver: CLAUDE_PROVIDER,
                          nativeId: resumeSessionAt,
                          strength: "weak" as const,
                        },
                  status: "idle" as const,
                  lastRunOrdinal: rollbackInput.target.appRunOrdinal || null,
                  ...(rollbackInput.target.type === "thread_start"
                    ? { firstRunOrdinal: null }
                    : {}),
                  updatedAt: now,
                },
                messages: [],
                runtimeRequests: [],
              };
            },
            (effect, rollbackInput) =>
              effect.pipe(
                Effect.mapError((cause) =>
                  isProviderAdapterRollbackThreadError(cause)
                    ? cause
                    : new ProviderAdapter.ProviderAdapterRollbackThreadError({
                        driver: CLAUDE_PROVIDER,
                        providerThreadId: rollbackInput.providerThread.id,
                        cause,
                      }),
                ),
              ),
          ),
          forkThread: Effect.fn("ClaudeAdapterV2.forkThread")(
            function* (forkInput) {
              const currentTurn = yield* Ref.get(activeTurn);
              if (currentTurn !== null) {
                return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                  driver: CLAUDE_PROVIDER,
                  detail: `Cannot fork Claude provider thread ${forkInput.sourceProviderThread.id} while provider turn ${currentTurn.providerTurnId} is active.`,
                });
              }

              const sourceNativeThreadId = yield* getNativeThreadId(forkInput.sourceProviderThread);
              yield* closeLiveQueryForNativeThread(sourceNativeThreadId);
              const upToMessageId = yield* resolveClaudeForkUpToMessageId(forkInput);
              // A moved project still has its transcript under the original cwd.
              // Let the SDK find the session by ID within this Claude home.
              const forkOptions: ForkSessionOptions =
                upToMessageId === undefined ? {} : { upToMessageId };
              const forked = yield* queryRunner.forkSession({
                sessionId: sourceNativeThreadId,
                options: forkOptions,
                environment: adapterOptions.environment,
                threadId: forkInput.targetThreadId,
                providerSessionId: input.providerSessionId,
              });
              yield* Ref.update(openedNativeThreads, (current) => {
                const updated = new Set(current);
                updated.add(forked.sessionId);
                return updated;
              });
              const now = yield* DateTime.now;
              // Native forks retain document/image history. Inherit full current
              // usage even at an earlier fork point; this is conservative.
              const claudeAttachmentBudget =
                forkInput.sourceProviderThread.nativeMetadata?.claudeAttachmentBudget;
              return makeProviderThread({
                idAllocator,
                providerInstanceId: adapterOptions.instanceId,
                appThreadId: forkInput.targetThreadId,
                ownerNodeId: forkInput.ownerNodeId ?? null,
                providerSessionId: input.providerSessionId,
                nativeThreadId: forked.sessionId,
                forkedFrom: {
                  providerThreadId: forkInput.sourceProviderThread.id,
                  ...(forkInput.providerTurnId === undefined
                    ? {}
                    : { providerTurnId: forkInput.providerTurnId }),
                },
                ...(forked.headMessageId === undefined && claudeAttachmentBudget === undefined
                  ? {}
                  : {
                      nativeMetadata: {
                        ...(forked.headMessageId === undefined
                          ? {}
                          : { forkHeadMessageId: forked.headMessageId }),
                        ...(claudeAttachmentBudget === undefined ? {} : { claudeAttachmentBudget }),
                      },
                    }),
                now,
              });
            },
            (effect, forkInput) =>
              effect.pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderAdapter.ProviderAdapterForkThreadError({
                      driver: CLAUDE_PROVIDER,
                      providerThreadId: forkInput.sourceProviderThread.id,
                      cause,
                    }),
                ),
              ),
          ),
        };

        return runtime;
      },
      (effect, input) =>
        effect.pipe(
          Effect.mapError(
            (cause) =>
              new ProviderAdapter.ProviderAdapterOpenSessionError({
                driver: CLAUDE_PROVIDER,
                providerSessionId: input.providerSessionId,
                cause,
              }),
          ),
        ),
    ),
  });
});

export type ClaudeAdapterV2DriverEnv =
  | ChildProcessSpawner.ChildProcessSpawner
  | ClaudeAgentSdkQueryRunner
  | SecureRandom.SecureRandom
  | FileSystem.FileSystem
  | IdAllocator.IdAllocatorV2
  | McpProviderSessions.McpProviderSessions
  | Path.Path
  | ProviderInstallationGate.ProviderInstallationGate
  | ServerConfig.ServerConfig;

export const createClaudeAdapterV2 = Effect.fn("ClaudeAdapterV2Driver.create")(
  function* (
    input: ProviderAdapterDriverCreateInput<ClaudeSettings>,
    hooks: Pick<
      ClaudeAdapterV2Options,
      "scopedLimitNames" | "onUsageLimits" | "onSessionInit" | "modelCatalog" | "routeModelCatalog"
    > = {},
  ) {
    const { instanceId, environment, enabled, config } = input;
    const fileSystem = yield* FileSystem.FileSystem;
    const hostEnvironment = yield* HostProcess.Environment;
    const idAllocator = yield* IdAllocator.IdAllocatorV2;
    const queryRunner = yield* ClaudeAgentSdkQueryRunner;
    const serverConfig = yield* ServerConfig.ServerConfig;
    const continuationRequests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
    const installationGate = yield* ProviderInstallationGate.ProviderInstallationGate;
    const baseEnvironment = yield* mergeClaudeProcessEnvironment(
      config,
      environment,
      hostEnvironment,
    );
    const claudeEnvironment = yield* makeClaudeEnvironment(config, baseEnvironment);
    const path = yield* Path.Path;
    const random = yield* SecureRandom.SecureRandom;
    const binaryPath = yield* resolveClaudeSdkExecutablePath(
      expandHomePath(config.binaryPath, yield* HostProcess.HomeDirectory),
      claudeEnvironment,
    );
    return yield* makeClaudeAdapterV2({
      instanceId,
      settings: { ...config, enabled, binaryPath },
      environment: claudeEnvironment,
      attachmentsDir: serverConfig.attachmentsDir,
      fileSystem,
      path,
      random,
      idAllocator,
      queryRunner,
      continuationRequests,
      installationGate,
      ...hooks,
    });
  },
  (effect, input, _hooks) =>
    effect.pipe(
      Effect.mapError(
        (cause) =>
          new ProviderAdapterDriverCreateError({
            driver: CLAUDE_PROVIDER,
            instanceId: input.instanceId,
            detail: "Failed to create Claude Agent SDK adapter.",
            cause,
          }),
      ),
    ),
);
