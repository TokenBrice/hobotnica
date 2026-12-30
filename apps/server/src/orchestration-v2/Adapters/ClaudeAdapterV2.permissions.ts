import { emitClaudeNotice } from "./ClaudeAdapterV2.notice.ts";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import type {
  ActiveClaudeSubagent,
  ClaudeApprovalResponse,
  ActiveClaudeTurnContext,
  ClaudeLiveQueryContext,
  PendingClaudeRuntimeRequest,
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
  type ClaudeRuntimeQueryPolicy,
} from "./claudeRuntimePolicy.ts";
import * as Option from "effect/Option";
import {
  claudeItemPlacement,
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
import {
  runtimeRequestArtifacts,
  strongNativeRef,
} from "@hobotnica/provider-core/server/itemEnvelope";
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
import { claudeLaunchArgPermissionMode } from "./claudeQueryOptions.ts";
import { claudeProposedPlan } from "./ClaudeAdapterV2.tasks.ts";
import * as NodeUtil from "node:util";
import { CLAUDE_HOBOTNICA_MCP_SERVER } from "./ClaudeAdapterV2.mcp.ts";
import { resolveIdleCompaction } from "@hobotnica/contracts";
import {
  formatClaudeResumeCompactionQuestion,
  CLAUDE_RESUME_COMPACTION_COMPACT_ANSWER,
  CLAUDE_RESUME_COMPACTION_NEVER_ANSWER,
} from "@hobotnica/shared/claudeCompaction";

/** The SDK aborts `signal` when Claude withdraws the request, which then settles as `onAbort`. */
export const awaitClaudeAnswer = Effect.fn("awaitClaudeAnswer")(function* <A>(
  answer: Deferred.Deferred<A>,
  signal: AbortSignal,
  onAbort: A,
) {
  if (signal.aborted) return onAbort;
  const cancellation = Effect.callback<A>((resume) => {
    const abort = () => resume(Effect.succeed(onAbort));
    signal.addEventListener("abort", abort, { once: true });
    return Effect.sync(() => signal.removeEventListener("abort", abort));
  });
  return yield* Effect.raceFirst(Deferred.await(answer), cancellation);
});

// MCP servers such as Computer Use ask on every call and expect the client to
// remember a session grant, as Codex does. The CLI drops a reply's `_meta.persist`.
const CLAUDE_MCP_ELICITATION_OPTIONS: ReadonlyArray<ProviderApprovalOption> = [
  { decision: "cancel", label: "Cancel" },
  { decision: "decline", label: "Decline" },
  { decision: "acceptForSession", label: "Always allow this session" },
  { decision: "accept", label: "Approve" },
];

export function makeClaudePermissionPolicy(ctx: ClaudeSessionContext) {
  const { adapterOptions, resolveBypassAvailability, announcedAutoFallbacks } = ctx.adapter;
  const { clearedNativeSessions } = ctx.state;

  // Settings Hobotnica cannot read may disable bypass, so that counts as disabled.
  const modeAvailability = Effect.fnUntraced(function* (cwd: string | null) {
    if (ctx.cell.bypassCache === null || ctx.cell.bypassCache.cwd !== cwd) {
      const resolved = yield* resolveBypassAvailability(cwd).pipe(Effect.option);
      if (Option.isNone(resolved)) return { bypassDisabled: true, autoDisabled: false };
      ctx.cell.bypassCache = { cwd, availability: resolved.value };
    }
    return ctx.cell.bypassCache.availability;
  });

  const queryPolicyForTurn = Effect.fnUntraced(function* (
    turnInput: ProviderAdapter.ProviderAdapterV2TurnInput,
  ) {
    if (permissionModeForClaudeRuntimePolicy(turnInput.runtimePolicy) !== "bypassPermissions") {
      return claudeRuntimeQueryPolicyForRuntimePolicy(turnInput.runtimePolicy);
    }
    return claudeRuntimeQueryPolicyForRuntimePolicy(
      turnInput.runtimePolicy,
      yield* modeAvailability(turnInput.runtimePolicy.cwd),
    );
  });

  const launchArgPermissionLimits = Effect.fnUntraced(function* (
    turnInput: ProviderAdapter.ProviderAdapterV2TurnInput,
    queryPolicy: ClaudeRuntimeQueryPolicy,
  ) {
    const { runtimePolicy } = turnInput;
    if (
      permissionModeForClaudeRuntimePolicy(runtimePolicy) === "bypassPermissions" &&
      queryPolicy.permissionMode !== "bypassPermissions"
    ) {
      // This turn is already downgraded. A second lookup could answer differently.
      return {
        runtimePolicy,
        availability: {
          bypassDisabled: true,
          autoDisabled: queryPolicy.permissionMode !== "auto",
        },
      };
    }
    const requested = claudeLaunchArgPermissionMode(adapterOptions.settings.launchArgs);
    return requested === "bypassPermissions" || requested === "auto"
      ? { runtimePolicy, availability: yield* modeAvailability(runtimePolicy.cwd) }
      : { runtimePolicy };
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
    const availability = yield* resolveBypassAvailability(turn.input.runtimePolicy.cwd).pipe(
      Effect.option,
    );
    yield* emitClaudeNotice(ctx, turn, {
      nativeItemId: `auto-mode-unavailable:${turn.providerTurnId}`,
      title: claudeAutoModeUnavailableNotice(Option.getOrUndefined(availability)?.autoDisabledBy),
      at: yield* DateTime.now,
    });
  });

  return {
    queryPolicyForTurn,
    launchArgPermissionLimits,
    observeQuotaPolicy,
    announceAutoFallback,
  } satisfies Pick<
    ClaudeOps,
    | "queryPolicyForTurn"
    | "launchArgPermissionLimits"
    | "observeQuotaPolicy"
    | "announceAutoFallback"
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
    const nativeRequestRef = strongNativeRef(CLAUDE_PROVIDER, input.nativeRequestId);
    const { node, request, turnItemFields } = runtimeRequestArtifacts({
      placement: {
        ...claudeItemPlacement(input.context),
        parentNodeId:
          input.parentNodeId ??
          idAllocator.derive.nodeFromProviderItem({
            driver: CLAUDE_PROVIDER,
            nativeItemId: input.nativeItemId,
          }),
      },
      requestId,
      nodeId,
      turnItemId: idAllocator.derive.approvalTurnItem({ requestId }),
      nodeKind: input.questions === undefined ? "approval_request" : "user_input_request",
      requestKind: input.requestKind,
      nativeItemRef: nativeRequestRef,
      nativeRequestRef,
      responseCapability: {
        type: "live",
        providerSessionId,
        ...(input.questions === undefined && input.requestKind !== "mcp-elicitation"
          ? { supportsFeedback: true }
          : {}),
      },
      ordinal,
      createdAt,
    });
    const turnItem: OrchestrationV2TurnItem = {
      ...turnItemFields,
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
    sdkMessageLock,
  } = ctx.state;

  /** Shows the request and waits for its answer, or for Claude to withdraw it. */
  const awaitRequestAnswer = Effect.fnUntraced(function* <A>(
    {
      node,
      request,
      turnItem,
    }: Effect.Success<ReturnType<ClaudeOps["buildApprovalRequestArtifacts"]>>,
    pending: PendingClaudeRuntimeRequest,
    answer: Deferred.Deferred<A>,
    signal: AbortSignal,
    onAbort: A,
  ) {
    const requestId = String(request.id);
    yield* pendingRuntimeRequests.register(requestId, pending);
    yield* ctx.ops.emitProviderEvent({ type: "node.updated", driver: CLAUDE_PROVIDER, node });
    yield* ctx.ops.emitProviderEvent({
      type: "runtime_request.updated",
      driver: CLAUDE_PROVIDER,
      runtimeRequest: request,
    });
    yield* ctx.ops.emitProviderEvent({
      type: "turn_item.updated",
      driver: CLAUDE_PROVIDER,
      turnItem,
    });
    return yield* awaitClaudeAnswer(answer, signal, onAbort).pipe(
      Effect.ensuring(pendingRuntimeRequests.unregister(requestId)),
    );
  });

  const prepareToolRequest = Effect.fnUntraced(function* (
    toolName: string,
    nativeToolInput: ReturnType<typeof claudeNativeToolInputFromRecord>,
    callbackOptions: Parameters<CanUseTool>[2],
    options?: { readonly startToolCall?: boolean },
  ) {
    const nativeRequestId = callbackOptions.toolUseID;
    // A background subagent keeps asking after its root turn settles, and while later turns run.
    const requester = yield* claudeToolRequester(ctx, {
      agentId: callbackOptions.agentID,
      toolUseId: nativeRequestId,
    });
    if (requester === null) return null;
    const { context, subagent } = requester;
    const parentToolUseId = subagent?.runToolUseId ?? null;
    // The subagent runs in the live process, so the turn that process now serves sets what it may
    // do, and the held output of that turn is what this answer blocks.
    const liveTurn = (yield* Ref.get(activeTurn)) ?? context;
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
    return { ...requester, liveTurn };
  });

  const canUseToolEffect = Effect.fn("ClaudeAdapterV2.canUseTool")(function* (
    toolName: Parameters<CanUseTool>[0],
    toolInput: Parameters<CanUseTool>[1],
    callbackOptions: Parameters<CanUseTool>[2],
    options?: { readonly startToolCall?: boolean },
  ) {
    const cancelled = {
      behavior: "deny",
      message: "User cancelled tool execution.",
      toolUseID: callbackOptions.toolUseID,
    } satisfies PermissionResult;
    // Claude already withdrew this request, so a card would only flash.
    if (callbackOptions.signal.aborted) return cancelled;
    const nativeRequestId = callbackOptions.toolUseID;
    const nativeToolInput = claudeNativeToolInputFromRecord(toolInput);
    // Shares the frame lock, so the request's tool row never interleaves with the frame that starts
    // it. Released before the user is asked: frames keep arriving while a request waits.
    const requester = yield* sdkMessageLock.withPermits(1)(
      prepareToolRequest(toolName, nativeToolInput, callbackOptions, options),
    );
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
    const { context, subagent, liveTurn } = requester;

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
      const resolvedAnswers = yield* awaitRequestAnswer(
        artifacts,
        { type: "user_input", answers },
        answers,
        callbackOptions.signal,
        {},
      );
      if (!(yield* Deferred.isDone(answers))) yield* ctx.ops.cancelWithdrawnRequest(artifacts);
      return callbackOptions.signal.aborted
        ? cancelled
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
        yield* sdkMessageLock.withPermits(1)(
          ctx.ops.emitClaudePlanProjection({
            context,
            nativeItemId: nativeRequestId,
            kind: "proposed_plan",
            markdown,
          }),
        );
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
    const resolvedDecision = yield* awaitRequestAnswer(
      artifacts,
      { type: "approval", requestKind, decision },
      decision,
      callbackOptions.signal,
      { decision: "cancel" },
    );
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
    yield* sdkMessageLock.withPermits(1)(
      Effect.gen(function* () {
        const turn = yield* Ref.get(activeTurn);
        if (turn !== null && turn.heldRootFrames.length > 0) {
          yield* ctx.ops.releaseHeldRootFrames(turn);
        }
      }),
    );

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
    // Closing the query aborts the signal, so a stopped session settles
    // this as cancel and a late response finds no pending request.
    const { decision: resolved } = yield* awaitRequestAnswer(
      artifacts,
      { type: "approval", requestKind: "mcp-elicitation", decision },
      decision,
      callbackOptions.signal,
      { decision: "cancel" },
    );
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
