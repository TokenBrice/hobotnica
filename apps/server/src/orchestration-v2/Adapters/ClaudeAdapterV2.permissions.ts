import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import type {
  ActiveClaudeSubagent,
  ClaudeApprovalResponse,
  ActiveClaudeTurnContext,
  ClaudeLiveQueryContext,
} from "./ClaudeAdapterV2.types.ts";
import type {
  ProviderApprovalOption,
  ProviderUserInputAnswers,
  OrchestrationV2ExecutionNode,
  OrchestrationV2RuntimeRequest,
  ProviderApprovalPushHooks,
  OrchestrationV2UserInputQuestion,
  OrchestrationV2TurnItem,
  ProviderRequestKind,
} from "@hobotnica/contracts";
import type { ClaudeSessionContext, ClaudeOps } from "./ClaudeAdapterV2.session.ts";
import * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import {
  permissionModeForClaudeRuntimePolicy,
  claudeRuntimeQueryPolicyForRuntimePolicy,
  sandboxPolicyKindForClaudeRuntimePolicy,
  readOnlyPolicyAllowsGlobalReads,
} from "./claudeRuntimePolicy.ts";
import * as Option from "effect/Option";
import {
  isClaudeProviderContinuationTurn,
  requiresClaudeApproval,
} from "./ClaudeAdapterV2.turn.ts";
import { claudeAutoModeUnavailableNotice } from "./ClaudeAdapterV2.launch.ts";
import * as DateTime from "effect/DateTime";
import { CLAUDE_PROVIDER } from "./claudeIdentity.ts";
import {
  claudeApprovalPresentation,
  claudeUserInputQuestions,
  claudeSdkUserInputAnswers,
  permissionResultFromDecision,
  claudeMcpElicitationAcceptance,
} from "./claudeToolProjection.ts";
import { strongNativeRef } from "@hobotnica/provider-core/server/itemEnvelope";
import type {
  CanUseTool,
  PermissionResult,
  ElicitationRequest,
  Options as ClaudeQueryOptions,
  ElicitationResult,
} from "@anthropic-ai/claude-agent-sdk";
import * as Ref from "effect/Ref";
import {
  claudeNativeToolInputFromRecord,
  providerRequestKindFromClaudeTool,
  inputRecordValue,
  summarizeClaudeToolRequest,
} from "./ClaudeAdapterV2.tools.ts";
import { rememberClaudeSubagentLaunch } from "./ClaudeAdapterV2.subagent.ts";
import { claudeElicitationRequester, claudeToolRequester } from "./ClaudeAdapterV2.subagents.ts";
import { claudeProposedPlan } from "./ClaudeAdapterV2.tasks.ts";
import * as NodeUtil from "node:util";
import { CLAUDE_HOBOTNICA_MCP_SERVER } from "./ClaudeAdapterV2.mcp.ts";
import { resolveIdleCompaction } from "@hobotnica/contracts";
import {
  formatClaudeResumeCompactionQuestion,
  CLAUDE_RESUME_COMPACTION_COMPACT_ANSWER,
  CLAUDE_RESUME_COMPACTION_NEVER_ANSWER,
} from "@hobotnica/shared/claudeCompaction";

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

export function makeClaudePermissionPolicy(ctx: ClaudeSessionContext) {
  const { resolveBypassAvailability, announcedAutoFallbacks, idAllocator } = ctx.adapter;
  const { clearedNativeSessions } = ctx.state;

  const queryPolicyForTurn = Effect.fnUntraced(function* (
    turnInput: ProviderAdapter.ProviderAdapterV2TurnInput,
  ) {
    if (permissionModeForClaudeRuntimePolicy(turnInput.runtimePolicy) !== "bypassPermissions") {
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

  const observeQuotaPolicy = (turn: ActiveClaudeTurnContext, live: ClaudeLiveQueryContext) => {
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
    const nativeSessionId = clearedNativeSessions.get(live.nativeThreadId) ?? live.nativeThreadId;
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

  return { queryPolicyForTurn, observeQuotaPolicy, announceAutoFallback } satisfies Pick<
    ClaudeOps,
    "queryPolicyForTurn" | "observeQuotaPolicy" | "announceAutoFallback"
  >;
}

export function makeClaudeRequestArtifacts(ctx: ClaudeSessionContext) {
  const { idAllocator } = ctx.adapter;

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

  return { buildApprovalRequestArtifacts, cancelWithdrawnRequest } satisfies Pick<
    ClaudeOps,
    "buildApprovalRequestArtifacts" | "cancelWithdrawnRequest"
  >;
}

/**
 * Moves a background subagent's request to the run that launched it. Only that run still ingests
 * the subagent's events; a later run of the thread may have settled since.
 */
const ownedBySubagentRun = (
  artifacts: Effect.Success<ReturnType<ClaudeOps["buildApprovalRequestArtifacts"]>>,
  subagent: ActiveClaudeSubagent | undefined,
): typeof artifacts => {
  if (subagent === undefined) return artifacts;
  const { providerTurnId, rootNodeId } = subagent;
  const { runId } = subagent.task;
  return {
    node: { ...artifacts.node, runId, rootNodeId, providerTurnId },
    request: { ...artifacts.request, providerTurnId },
    turnItem: { ...artifacts.turnItem, runId, providerTurnId },
  };
};

export function makeClaudePermissionCallbacks(ctx: ClaudeSessionContext) {
  const { mcpSessions, serverSettings, adapterOptions } = ctx.adapter;
  const {
    activeTurn,
    pendingSubagentLaunchesByToolUseId,
    pendingRuntimeRequests,
    heldProposedPlansByToolUseId,
    queryContext,
    runPromise,
    mcpElicitationSessionGrants,
  } = ctx.state;

  const canUseToolEffect = Effect.fn("ClaudeAdapterV2.canUseTool")(function* (
    toolName: Parameters<CanUseTool>[0],
    toolInput: Parameters<CanUseTool>[1],
    callbackOptions: Parameters<CanUseTool>[2],
    options?: { readonly startToolCall?: boolean },
  ) {
    // A background subagent keeps asking after its root turn settles, and while later turns run.
    const requester = yield* claudeToolRequester(ctx, {
      agentId: callbackOptions.agentID,
      toolUseId: callbackOptions.toolUseID,
    });
    if (requester === null) {
      return {
        behavior: "deny",
        message:
          callbackOptions.agentID === undefined
            ? "Claude V2 adapter has no active turn for this tool request."
            : "Claude V2 adapter could not match this tool request to a running subagent.",
        toolUseID: callbackOptions.toolUseID,
      } satisfies PermissionResult;
    }
    const { context, subagent } = requester;
    const parentToolUseId = subagent?.runToolUseId ?? null;
    // The subagent runs in the live process, so the turn that process now serves sets what it may
    // do, and the held output of that turn is what this answer blocks.
    const liveTurn = (yield* Ref.get(activeTurn)) ?? context;

    const nativeRequestId = callbackOptions.toolUseID;
    const nativeToolInput = claudeNativeToolInputFromRecord(toolInput);
    const heldForEcho = liveTurn.heldRootFrames.length > 0;
    const startToolCall = toolName !== "Agent" && options?.startToolCall !== false;
    if (toolName === "Agent") {
      rememberClaudeSubagentLaunch(
        ctx.adapter.modelCatalog,
        context,
        pendingSubagentLaunchesByToolUseId,
        nativeRequestId,
        nativeToolInput,
        parentToolUseId,
      );
    } else if (startToolCall && !heldForEcho) {
      yield* ctx.ops.ensureToolCallStarted({
        context,
        nativeItemId: nativeRequestId,
        toolName,
        toolInput: nativeToolInput,
        parentToolUseId,
      });
    }

    if (
      heldForEcho &&
      toolName !== "ExitPlanMode" &&
      (toolName === "AskUserQuestion" || requiresClaudeApproval(liveTurn))
    ) {
      // The SDK blocks prompt echoes on permission answers; release held output except for ExitPlanMode.
      yield* ctx.ops.releaseHeldRootFrames(liveTurn);
      if (startToolCall) {
        yield* ctx.ops.ensureToolCallStarted({
          context,
          nativeItemId: nativeRequestId,
          toolName,
          toolInput: nativeToolInput,
          parentToolUseId,
        });
      }
    }

    if (toolName === "AskUserQuestion") {
      const policy = liveTurn.input.runtimePolicy;
      const sandbox = sandboxPolicyKindForClaudeRuntimePolicy(policy);
      const questions = claudeUserInputQuestions(
        nativeToolInput,
        // The local SDK query includes attachmentsDir in additionalDirectories.
        sandbox !== "externalSandbox" &&
          (sandbox !== "readOnly" || readOnlyPolicyAllowsGlobalReads(policy)),
      );
      const artifacts = ownedBySubagentRun(
        yield* ctx.ops.buildApprovalRequestArtifacts({
          context,
          nativeItemId: nativeRequestId,
          nativeRequestId,
          // No tool node exists for a control request to hang under.
          ...(options?.startToolCall === false ? { parentNodeId: context.input.rootNodeId } : {}),
          requestKind: "user_input",
          questions,
        }),
        subagent,
      );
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
      ).pipe(Effect.ensuring(pendingRuntimeRequests.unregister(String(artifacts.request.id))));
      if (!(yield* Deferred.isDone(answers))) yield* ctx.ops.cancelWithdrawnRequest(artifacts);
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
      if (markdown !== null && ctx.ops.heldToolUseIds(liveTurn).has(nativeRequestId)) {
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
      liveTurn.input.runtimePolicy.interactionMode === "plan" &&
      liveTurn.input.runtimePolicy.approvalPolicy === "never"
    ) {
      return {
        behavior: "deny",
        message:
          "This tool requires approval in Plan mode, but approvals are disabled for this thread.",
        toolUseID: callbackOptions.toolUseID,
      } satisfies PermissionResult;
    }

    if (!requiresClaudeApproval(liveTurn)) {
      return {
        behavior: "allow",
        updatedInput: toolInput,
        toolUseID: callbackOptions.toolUseID,
      } satisfies PermissionResult;
    }

    const activePermissionMode =
      (yield* Ref.get(queryContext))?.permissionMode ?? liveTurn.queryPolicy.permissionMode;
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
    const artifacts = ownedBySubagentRun(
      yield* ctx.ops.buildApprovalRequestArtifacts({
        context,
        nativeItemId: nativeRequestId,
        nativeRequestId,
        requestKind,
        prompt,
        presentation: claudeApprovalPresentation({
          permissionMode: liveTurn.queryPolicy.permissionMode,
          prompt,
          callbackOptions,
        }),
      }),
      subagent,
    );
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
    if (!(yield* Deferred.isDone(decision))) yield* ctx.ops.cancelWithdrawnRequest(artifacts);

    return permissionResultFromDecision({
      toolName,
      ...resolvedDecision,
      toolInput,
      toolUseID: callbackOptions.toolUseID,
      managedCeiling: liveTurn.input.runtimePolicy.maxRuntimeMode !== undefined,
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
    if (callbackOptions.signal.aborted) return { action: "cancel" } satisfies ElicitationResult;
    const acceptance = claudeMcpElicitationAcceptance(request);
    const active = yield* Ref.get(activeTurn);
    const requester = yield* claudeElicitationRequester(ctx, request.serverName);
    if (acceptance === undefined || requester === null) {
      yield* Effect.logWarning("Cancelled an MCP elicitation the approval card cannot answer.", {
        serverName: request.serverName,
        mode: request.mode,
        activeTurn: active !== null,
      });
      // No card was shown, so the user made no choice. MCP reserves
      // "decline" for an explicit no; "cancel" tells the server the
      // request was dismissed and may be asked another way.
      return { action: "cancel" } satisfies ElicitationResult;
    }
    const { context, subagent } = requester;
    // Hobotnica's own tools leave what they ask with the thread's MCP session while they wait.
    // A request is Hobotnica's when it is one of those, whatever a server calls itself.
    const ownRequest =
      request.serverName === CLAUDE_HOBOTNICA_MCP_SERVER
        ? yield* mcpSessions.findApprovalRequest(context.input.threadId, request.message)
        : undefined;
    const grantKey = `${request.serverName}\u0000${request.message}`;
    // Hobotnica asks only when a person has to answer, so its own request is never answered
    // from an earlier answer and offers none to remember.
    if (ownRequest === undefined && (yield* Ref.get(mcpElicitationSessionGrants)).has(grantKey)) {
      return acceptance;
    }
    // The CLI waits on this answer, so a turn held for its prompt echo
    // must show its output now, as canUseTool does.
    if (active !== null && active.heldRootFrames.length > 0) {
      yield* ctx.ops.releaseHeldRootFrames(active);
    }

    // The SDK's requestId names this control request; Hobotnica allocates its own
    // runtime request id from it.
    const nativeRequestId = `mcp-elicitation:${callbackOptions.requestId}`;
    const artifacts = ownedBySubagentRun(
      yield* ctx.ops.buildApprovalRequestArtifacts({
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
      }),
      subagent,
    );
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
        yield* Ref.update(mcpElicitationSessionGrants, (current) => new Set(current).add(grantKey));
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
              Effect.map((settings) => resolveIdleCompaction(settings, adapterOptions.instanceId)),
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

  return { canUseTool, onElicitation, onUserDialog } satisfies Pick<
    ClaudeOps,
    "canUseTool" | "onElicitation" | "onUserDialog"
  >;
}
