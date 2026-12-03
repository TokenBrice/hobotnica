// @effect-diagnostics effectFnOpportunity:off -- keep the moved server callbacks untraced.
/* oxlint-disable hobotnica/prefer-effect-fn -- keep the moved server callbacks untraced. */
import { providerItemIds, strongNativeRef } from "@hobotnica/provider-core/server/itemEnvelope";
import type {
  OrchestrationV2ExecutionNode,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2TurnItem,
  ProviderUserInputAnswers,
  ProviderApprovalDecision,
  ProviderApprovalOption,
  ProviderApprovalPushHooks,
  ProviderRequestKind,
} from "@hobotnica/contracts";
import type * as CodexErrors from "effect-codex-app-server/errors";
import * as CodexProtocol from "effect-codex-app-server/protocol";
import type * as CodexSchema from "effect-codex-app-server/schema";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import {
  describeMcpElicitation,
  toMcpElicitationResponse,
} from "../../provider/CodexMcpElicitation.ts";
import * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import { CODEX_DRIVER_KIND as CODEX_PROVIDER } from "./codexIdentity.ts";
import { toProtocolError } from "./codexAppServer.ts";
import {
  codexFileChangeApprovalPrompt,
  codexCommandApprovalPrompt,
  codexPermissionsApprovalPrompt,
  trimText,
  approvalDecisionToLegacyReviewDecision,
  providerRequestKindFromPermissions,
  permissionsResponseFromDecision,
  toCodexUserInputAnswers,
} from "./codexItemProjection.ts";
import type { ActiveCodexTurnContext, PendingCodexRuntimeRequest } from "./CodexAdapterV2.types.ts";
import { CODEX_APP_SERVER_REQUEST_DEADLINE } from "./CodexAdapterV2.failures.ts";
import { CODEX_HOBOTNICA_MCP_SERVERS } from "./CodexAdapterV2.protocol.ts";
import {
  codexNativeItemRef,
  approvalOwnerCodexTurn,
  nonEmptyText,
} from "./CodexAdapterV2.items.ts";
import type { CodexOps, CodexSessionContext } from "./CodexAdapterV2.session.ts";

export const makeCodexRequests = (ctx: CodexSessionContext) => {
  const { client, mcpSessions, adapterOptions } = ctx.adapter;
  const { idAllocator } = adapterOptions;
  const { sessionApprovals, pendingRuntimeRequests } = ctx.state;
  const { ops } = ctx;

  /** Bind answers to the request's approval set so mode changes invalidate late answers. */
  const endSessionApprovalsOnModeChange = (context: ActiveCodexTurnContext) => {
    const nativeThreadId = context.providerThread.nativeThreadRef?.nativeId;
    if (
      nativeThreadId != null &&
      sessionApprovals.get(nativeThreadId)?.runtimeMode !== context.input.runtimePolicy.runtimeMode
    ) {
      sessionApprovals.delete(nativeThreadId);
    }
  };

  const sessionAllowance = (
    nativeThreadId: string,
    context: ActiveCodexTurnContext,
  ): Set<ProviderRequestKind> => {
    const runtimeMode = context.input.runtimePolicy.runtimeMode;
    const allowed = sessionApprovals.get(nativeThreadId);
    if (allowed?.runtimeMode === runtimeMode) return allowed.kinds;
    if (allowed !== undefined) return new Set();
    const kinds = new Set<ProviderRequestKind>();
    sessionApprovals.set(nativeThreadId, { runtimeMode, kinds });
    return kinds;
  };

  const buildApprovalRequestArtifacts = Effect.fn("CodexAdapterV2.buildApprovalRequestArtifacts")(
    function* (input: {
      readonly context: ActiveCodexTurnContext;
      readonly nativeItemId: string;
      readonly nativeRequestId: string;
      readonly requestKind: ProviderRequestKind;
      readonly prompt?: string | null;
      readonly reason?: string | null | undefined;
      readonly appName?: string;
      readonly pushHooks?: ProviderApprovalPushHooks | undefined;
      readonly options?: ReadonlyArray<ProviderApprovalOption>;
    }) {
      const createdAt = yield* DateTime.now;
      const reason = trimText(input.reason);
      const { owner, subagent } = approvalOwnerCodexTurn(input.context);
      const parentNodeId =
        subagent?.subagentNodeId ??
        idAllocator.derive.nodeFromProviderItem({
          driver: CODEX_PROVIDER,
          nativeItemId: input.nativeItemId,
        });
      const ordinal = yield* ops.resolveItemOrdinal(
        owner,
        `${input.nativeItemId}:approval:${input.nativeRequestId}`,
      );
      const requestId = yield* idAllocator.allocate.runtimeRequest({
        driver: CODEX_PROVIDER,
        providerTurnId: owner.providerTurnId,
        nativeRequestId: input.nativeRequestId,
      });
      const nodeId = idAllocator.derive.approvalNode({ requestId });
      const providerSessionId = owner.input.providerThread.providerSessionId;
      if (providerSessionId === null) {
        return yield* toProtocolError(
          `Provider thread ${owner.providerThread.id} is missing a provider session id.`,
        );
      }
      const node: OrchestrationV2ExecutionNode = {
        id: nodeId,
        threadId: owner.projectionThreadId,
        runId: owner.projectionRunId,
        parentNodeId,
        rootNodeId: owner.rootNodeId,
        kind: "approval_request",
        status: "waiting",
        countsForRun: false,
        providerThreadId: owner.providerThread.id,
        providerTurnId: owner.providerTurnId,
        nativeItemRef: codexNativeItemRef(input.nativeItemId),
        runtimeRequestId: requestId,
        checkpointScopeId: null,
        startedAt: createdAt,
        completedAt: null,
      };
      const request: OrchestrationV2RuntimeRequest = {
        id: requestId,
        nodeId,
        providerTurnId: owner.providerTurnId,
        nativeRequestRef: strongNativeRef(CODEX_PROVIDER, input.nativeRequestId),
        kind: input.requestKind,
        status: "pending",
        responseCapability: {
          type: "live",
          providerSessionId,
        },
        createdAt,
        resolvedAt: null,
      };
      const turnItem: OrchestrationV2TurnItem = {
        id: idAllocator.derive.approvalTurnItem({ requestId }),
        threadId: owner.projectionThreadId,
        runId: owner.projectionRunId,
        nodeId,
        providerThreadId: owner.providerThread.id,
        providerTurnId: owner.providerTurnId,
        nativeItemRef: codexNativeItemRef(input.nativeItemId),
        parentItemId: null,
        ordinal,
        status: "waiting",
        title: null,
        startedAt: createdAt,
        completedAt: null,
        updatedAt: createdAt,
        type: "approval_request",
        requestId,
        requestKind: input.requestKind,
        ...(input.prompt === null || input.prompt === undefined ? {} : { prompt: input.prompt }),
        ...(reason === undefined ? {} : { reason }),
        ...(input.appName === undefined ? {} : { appName: input.appName }),
        ...(input.pushHooks === undefined ? {} : { pushHooks: input.pushHooks }),
        ...(input.options === undefined ? {} : { options: input.options }),
      };
      return { node, request, turnItem };
    },
  );

  const buildUserInputRequestArtifacts = Effect.fn("CodexAdapterV2.buildUserInputRequestArtifacts")(
    function* (input: {
      readonly context: ActiveCodexTurnContext;
      readonly nativeItemId: string;
      readonly nativeRequestId: string;
      readonly questions: ReadonlyArray<CodexSchema.ToolRequestUserInputParams__ToolRequestUserInputQuestion>;
      readonly responseMode?: "message";
    }) {
      const createdAt = yield* DateTime.now;
      const requestId = yield* idAllocator.allocate.runtimeRequest({
        driver: CODEX_PROVIDER,
        providerTurnId: input.context.providerTurnId,
        nativeRequestId: input.nativeRequestId,
      });
      const providerSessionId = input.context.input.providerThread.providerSessionId;
      if (providerSessionId === null) {
        return yield* toProtocolError(
          `Provider thread ${input.context.providerThread.id} is missing a provider session id.`,
        );
      }
      const nativeQuestionIds = new Map(
        input.questions.map((question, index) => [
          nonEmptyText(question.id, `question-${index + 1}`),
          question.id,
        ]),
      );
      const questions = input.questions.map((question, index) => {
        const choiceOnly = question.isOther !== true && (question.options?.length ?? 0) > 0;
        const allowsAttachments = !choiceOnly && question.isSecret !== true;
        return {
          id: nonEmptyText(question.id, `question-${index + 1}`),
          header: nonEmptyText(question.header, "Question"),
          question: nonEmptyText(question.question, "Choose an answer."),
          ...(choiceOnly ? { allowCustomAnswer: false } : {}),
          // Live paths are not proven readable under Codex sandbox policies.
          attachmentsAllowed: input.responseMode === "message" && allowsAttachments,
          ...(allowsAttachments ? { attachmentsAllowedInMessage: true as const } : {}),
          options:
            question.options?.map((option, optionIndex) => ({
              label: nonEmptyText(option.label, `Option ${optionIndex + 1}`),
              description: nonEmptyText(option.description, option.label),
            })) ?? [],
        };
      });
      const { nodeId, turnItemId } = providerItemIds(idAllocator.derive, {
        driver: CODEX_PROVIDER,
        nativeItemId: input.nativeItemId,
      });
      const ordinal = yield* ops.resolveItemOrdinal(input.context, input.nativeItemId);
      const node: OrchestrationV2ExecutionNode = {
        id: nodeId,
        threadId: input.context.projectionThreadId,
        runId: input.context.projectionRunId,
        parentNodeId: input.context.itemParentNodeId,
        rootNodeId: input.context.rootNodeId,
        kind: "user_input_request",
        status: "waiting",
        countsForRun: false,
        providerThreadId: input.context.providerThread.id,
        providerTurnId: input.context.providerTurnId,
        nativeItemRef: codexNativeItemRef(input.nativeItemId),
        runtimeRequestId: requestId,
        checkpointScopeId: null,
        startedAt: createdAt,
        completedAt: null,
      };
      const request: OrchestrationV2RuntimeRequest = {
        id: requestId,
        nodeId,
        providerTurnId: input.context.providerTurnId,
        nativeRequestRef: strongNativeRef(CODEX_PROVIDER, input.nativeRequestId),
        kind: "user_input",
        status: "pending",
        responseCapability:
          input.responseMode === "message"
            ? { type: "message" }
            : { type: "live", providerSessionId },
        createdAt,
        resolvedAt: null,
      };
      const turnItem: OrchestrationV2TurnItem = {
        id: turnItemId,
        threadId: input.context.projectionThreadId,
        runId: input.context.projectionRunId,
        nodeId,
        providerThreadId: input.context.providerThread.id,
        providerTurnId: input.context.providerTurnId,
        nativeItemRef: codexNativeItemRef(input.nativeItemId),
        parentItemId: null,
        ordinal,
        status: "waiting",
        title: null,
        startedAt: createdAt,
        completedAt: null,
        updatedAt: createdAt,
        type: "user_input_request",
        requestId,
        questions,
        ...(input.responseMode === undefined ? {} : { responseMode: input.responseMode }),
      };
      return { node, request, turnItem, nativeQuestionIds };
    },
  );

  const awaitRuntimeResponse = Effect.fnUntraced(function* <A>(
    artifacts: {
      readonly request: OrchestrationV2RuntimeRequest;
      readonly node: OrchestrationV2ExecutionNode;
      readonly turnItem: OrchestrationV2TurnItem;
    },
    pending: PendingCodexRuntimeRequest,
    answer: Deferred.Deferred<A>,
  ) {
    const key = String(artifacts.request.id);
    yield* CodexProtocol.trackServerRequestResponse(pending.written);
    return yield* Effect.acquireUseRelease(
      pendingRuntimeRequests.register(key, pending),
      () =>
        ops
          .emitProviderEvent({
            type: "node.updated",
            driver: CODEX_PROVIDER,
            node: artifacts.node,
          })
          .pipe(
            Effect.andThen(
              ops.emitProviderEvent({
                type: "turn_item.updated",
                driver: CODEX_PROVIDER,
                turnItem: artifacts.turnItem,
              }),
            ),
            Effect.andThen(
              ops.emitProviderEvent({
                type: "runtime_request.updated",
                driver: CODEX_PROVIDER,
                threadId: artifacts.node.threadId,
                runtimeRequest: artifacts.request,
              }),
            ),
            Effect.andThen(Deferred.await(answer)),
          ),
      () => pendingRuntimeRequests.unregister(key, pending),
    );
  });

  const onCommandApproval: CodexOps["onCommandApproval"] = (payload) =>
    Effect.gen(function* () {
      const context = yield* ops.awaitActiveTurn(payload.turnId);
      if (context === undefined) {
        return yield* toProtocolError(
          `No active Codex turn context for approval turn ${payload.turnId}.`,
          payload,
        );
      }
      // T3's Full access policy is granular, under which Codex still asks before commands it
      // deems dangerous. Managed-network asks enforce the user's allowlist, so they still ask.
      if (
        context.input.runtimePolicy.runtimeMode === "full-access" &&
        context.input.runtimePolicy.approvalPolicy === undefined &&
        context.input.runtimePolicy.sandboxPolicy === undefined &&
        payload.networkApprovalContext == null &&
        (payload.proposedNetworkPolicyAmendments ?? []).length === 0
      ) {
        return {
          decision: "accept",
        } satisfies CodexSchema.CommandExecutionRequestApprovalResponse;
      }
      const allowance = sessionAllowance(payload.threadId, context);
      if (allowance.has("command")) {
        return {
          decision: "acceptForSession",
        } satisfies CodexSchema.CommandExecutionRequestApprovalResponse;
      }

      const nativeRequestId = payload.approvalId ?? payload.itemId;
      const artifacts = yield* buildApprovalRequestArtifacts({
        context,
        nativeItemId: payload.itemId,
        nativeRequestId,
        requestKind: "command",
        prompt: codexCommandApprovalPrompt(payload) ?? null,
        reason: payload.reason,
      });
      const decision = yield* Deferred.make<ProviderApprovalDecision, never>();
      const written = yield* Deferred.make<void, CodexErrors.CodexAppServerError>();
      const resolved = yield* awaitRuntimeResponse(
        artifacts,
        {
          type: "approval",
          written,
          requestKind: "command",
          decision,
        },
        decision,
      );
      if (resolved === "acceptForSession" || resolved === "acceptAlways") {
        allowance.add("command");
      }
      return {
        decision: resolved === "acceptAlways" ? "acceptForSession" : resolved,
      } satisfies CodexSchema.CommandExecutionRequestApprovalResponse;
    }).pipe(Effect.orDie);

  const onFileChangeApproval: CodexOps["onFileChangeApproval"] = (payload) =>
    Effect.gen(function* () {
      const context = yield* ops.awaitActiveTurn(payload.turnId);
      if (context === undefined) {
        return yield* toProtocolError(
          `No active Codex turn context for file change approval turn ${payload.turnId}.`,
          payload,
        );
      }
      const allowance = sessionAllowance(payload.threadId, context);
      if (allowance.has("file-change")) {
        return {
          decision: "acceptForSession",
        } satisfies CodexSchema.FileChangeRequestApprovalResponse;
      }

      const artifacts = yield* buildApprovalRequestArtifacts({
        context,
        nativeItemId: payload.itemId,
        nativeRequestId: payload.itemId,
        requestKind: "file-change",
        prompt:
          codexFileChangeApprovalPrompt({
            ...payload,
            fileChanges: context.fileChangeKindsByItem.get(payload.itemId) ?? {},
          }) ?? null,
        reason: payload.reason,
      });
      const decision = yield* Deferred.make<ProviderApprovalDecision, never>();
      const written = yield* Deferred.make<void, CodexErrors.CodexAppServerError>();
      const resolved = yield* awaitRuntimeResponse(
        artifacts,
        {
          type: "approval",
          written,
          requestKind: "file-change",
          decision,
        },
        decision,
      );
      if (resolved === "acceptForSession" || resolved === "acceptAlways") {
        allowance.add("file-change");
      }
      return {
        decision: resolved === "acceptAlways" ? "acceptForSession" : resolved,
      } satisfies CodexSchema.FileChangeRequestApprovalResponse;
    }).pipe(Effect.orDie);

  const onPermissionsApproval: CodexOps["onPermissionsApproval"] = (payload) =>
    Effect.gen(function* () {
      const context = yield* ops.awaitActiveTurn(payload.turnId);
      if (context === undefined) {
        return yield* toProtocolError(
          `No active Codex turn context for permissions approval turn ${payload.turnId}.`,
          payload,
        );
      }

      const requestKind = providerRequestKindFromPermissions(payload.permissions);
      const artifacts = yield* buildApprovalRequestArtifacts({
        context,
        nativeItemId: payload.itemId,
        nativeRequestId: payload.itemId,
        requestKind,
        prompt: codexPermissionsApprovalPrompt(payload.permissions) ?? null,
        reason: payload.reason,
      });
      const decision = yield* Deferred.make<ProviderApprovalDecision, never>();
      const written = yield* Deferred.make<void, CodexErrors.CodexAppServerError>();
      const resolved = yield* awaitRuntimeResponse(
        artifacts,
        {
          type: "approval",
          written,
          requestKind,
          decision,
        },
        decision,
      );
      return permissionsResponseFromDecision({
        decision: resolved,
        permissions: payload.permissions,
      });
    }).pipe(Effect.orDie);

  const onMcpElicitation: CodexOps["onMcpElicitation"] = (payload) =>
    Effect.gen(function* () {
      const acceptance = toMcpElicitationResponse(payload, "accept");
      if (acceptance.action !== "accept") {
        yield* Effect.logWarning("Cancelled an unsupported MCP elicitation.", {
          serverName: payload.serverName,
          mode: payload.mode,
        });
        return {
          action: "cancel",
        } satisfies CodexSchema.McpServerElicitationRequestResponse;
      }
      const context =
        payload.turnId === undefined || payload.turnId === null
          ? yield* ops.awaitRegisteredTurn(ops.findActiveTurnByNativeThreadId(payload.threadId))
          : yield* ops.awaitActiveTurn(payload.turnId);
      if (context === undefined) {
        yield* Effect.logWarning(
          "Cancelled an MCP elicitation without an active Codex turn context.",
          { serverName: payload.serverName },
        );
        return {
          action: "cancel",
        } satisfies CodexSchema.McpServerElicitationRequestResponse;
      }

      // Hobotnica's own tools leave what they ask with the thread's MCP session while they wait.
      // A request is Hobotnica's when it is one of those, whatever a server calls itself.
      const ownRequest = CODEX_HOBOTNICA_MCP_SERVERS.has(payload.serverName)
        ? yield* mcpSessions.findApprovalRequest(context.input.threadId, payload.message)
        : undefined;
      // Hobotnica asks only when a person has to answer, so its own request is never
      // answered here: a turn's runtime mode alone does not say the thread is in Full access.
      if (ownRequest === undefined && context.input.runtimePolicy.runtimeMode === "full-access") {
        return acceptance;
      }

      const nativeRequestId =
        payload.mode === "url" ? payload.elicitationId : `mcp-elicitation:${payload.serverName}`;
      const described = describeMcpElicitation(payload);
      const artifacts = yield* buildApprovalRequestArtifacts({
        context,
        nativeItemId: nativeRequestId,
        nativeRequestId,
        requestKind: "mcp-elicitation",
        prompt: payload.message,
        // Hobotnica asking is the app itself, so there is no other app to name.
        ...(ownRequest === undefined
          ? { appName: described.appName }
          : { pushHooks: ownRequest.pushHooks }),
        options: described.options,
      });
      const decision = yield* Deferred.make<ProviderApprovalDecision, never>();
      const written = yield* Deferred.make<void, CodexErrors.CodexAppServerError>();
      const resolved = yield* awaitRuntimeResponse(
        artifacts,
        {
          type: "approval",
          written,
          requestKind: "mcp-elicitation",
          decision,
        },
        decision,
      );
      const response = toMcpElicitationResponse(payload, resolved);
      // The person's answer in the app is what Hobotnica's own request goes by, so it is
      // left with the request before Codex carries a reply back.
      if (ownRequest !== undefined) {
        yield* mcpSessions.answerApprovalRequests(
          context.input.threadId,
          payload.message,
          response.action === "accept",
        );
      }
      return response;
    }).pipe(Effect.orDie);

  const onLegacyCommandApproval: CodexOps["onLegacyCommandApproval"] = (payload) =>
    Effect.gen(function* () {
      const context = yield* ops.findActiveTurnByNativeThreadId(payload.conversationId);
      if (context === undefined) {
        return yield* toProtocolError(
          `No active Codex turn context for exec approval thread ${payload.conversationId}.`,
          payload,
        );
      }
      const allowance = sessionAllowance(payload.conversationId, context);
      if (allowance.has("command")) {
        return {
          decision: "approved_for_session",
        } satisfies CodexSchema.ExecCommandApprovalResponse;
      }

      const nativeRequestId = payload.approvalId ?? payload.callId;
      const artifacts = yield* buildApprovalRequestArtifacts({
        context,
        nativeItemId: payload.callId,
        nativeRequestId,
        requestKind: "command",
        prompt:
          codexCommandApprovalPrompt({
            command: payload.command.join(" "),
            cwd: payload.cwd,
          }) ?? null,
        reason: payload.reason,
      });
      const decision = yield* Deferred.make<ProviderApprovalDecision, never>();
      const written = yield* Deferred.make<void, CodexErrors.CodexAppServerError>();
      const resolved = yield* awaitRuntimeResponse(
        artifacts,
        {
          type: "approval",
          written,
          requestKind: "command",
          decision,
        },
        decision,
      );
      if (resolved === "acceptForSession" || resolved === "acceptAlways") {
        allowance.add("command");
      }
      return {
        decision: approvalDecisionToLegacyReviewDecision(resolved),
      } satisfies CodexSchema.ExecCommandApprovalResponse;
    }).pipe(Effect.orDie);

  const onLegacyPatchApproval: CodexOps["onLegacyPatchApproval"] = (payload) =>
    Effect.gen(function* () {
      const context = yield* ops.findActiveTurnByNativeThreadId(payload.conversationId);
      if (context === undefined) {
        return yield* toProtocolError(
          `No active Codex turn context for apply patch approval thread ${payload.conversationId}.`,
          payload,
        );
      }
      const allowance = sessionAllowance(payload.conversationId, context);
      if (allowance.has("file-change")) {
        return {
          decision: "approved_for_session",
        } satisfies CodexSchema.ApplyPatchApprovalResponse;
      }

      const artifacts = yield* buildApprovalRequestArtifacts({
        context,
        nativeItemId: payload.callId,
        nativeRequestId: payload.callId,
        requestKind: "file-change",
        prompt: codexFileChangeApprovalPrompt(payload) ?? null,
        reason: payload.reason,
      });
      const decision = yield* Deferred.make<ProviderApprovalDecision, never>();
      const written = yield* Deferred.make<void, CodexErrors.CodexAppServerError>();
      const resolved = yield* awaitRuntimeResponse(
        artifacts,
        {
          type: "approval",
          written,
          requestKind: "file-change",
          decision,
        },
        decision,
      );
      if (resolved === "acceptForSession" || resolved === "acceptAlways") {
        allowance.add("file-change");
      }
      return {
        decision: approvalDecisionToLegacyReviewDecision(resolved),
      } satisfies CodexSchema.ApplyPatchApprovalResponse;
    }).pipe(Effect.orDie);

  const onUserInputRequest: CodexOps["onUserInputRequest"] = (payload) =>
    Effect.gen(function* () {
      const context = yield* ops.awaitActiveTurn(payload.turnId);
      if (context === undefined) {
        return yield* toProtocolError(
          `No active Codex turn context for user input request turn ${payload.turnId}.`,
          payload,
        );
      }

      const artifacts = yield* buildUserInputRequestArtifacts({
        context,
        nativeItemId: payload.itemId,
        nativeRequestId: payload.itemId,
        questions: payload.questions,
      });
      const answers = yield* Deferred.make<ProviderUserInputAnswers, never>();
      const written = yield* Deferred.make<void, CodexErrors.CodexAppServerError>();
      const resolved = yield* awaitRuntimeResponse(
        artifacts,
        {
          type: "user_input",
          written,
          answers,
        },
        answers,
      );
      return {
        answers: toCodexUserInputAnswers(resolved, artifacts.nativeQuestionIds),
      } satisfies CodexSchema.ToolRequestUserInputResponse;
    }).pipe(Effect.orDie);

  const respondToRuntimeRequest = Effect.fn("CodexAdapterV2.respondToRuntimeRequest")(
    function* (requestInput: ProviderAdapter.ProviderAdapterV2RuntimeRequestResponseInput) {
      const pending = yield* pendingRuntimeRequests.get(String(requestInput.requestId));
      if (pending === undefined) {
        return yield* new ProviderAdapter.ProviderAdapterRuntimeRequestResponseError({
          driver: CODEX_PROVIDER,
          requestId: requestInput.requestId,
          cause: toProtocolError(`No pending Codex runtime request ${requestInput.requestId}.`),
        });
      }
      const waitForWrite = Effect.raceFirst(
        Deferred.await(pending.written),
        client.awaitTermination,
      ).pipe(Effect.timeout(CODEX_APP_SERVER_REQUEST_DEADLINE));
      if (pending.type === "user_input") {
        if (requestInput.answers === undefined) {
          return yield* new ProviderAdapter.ProviderAdapterRuntimeRequestResponseError({
            driver: CODEX_PROVIDER,
            requestId: requestInput.requestId,
            cause: toProtocolError(
              `Codex user input request ${requestInput.requestId} requires answers.`,
            ),
          });
        }
        yield* Deferred.succeed(pending.answers, requestInput.answers);
        return yield* waitForWrite;
      }
      if (requestInput.decision === undefined) {
        return yield* new ProviderAdapter.ProviderAdapterRuntimeRequestResponseError({
          driver: CODEX_PROVIDER,
          requestId: requestInput.requestId,
          cause: toProtocolError(
            `Codex ${pending.requestKind} request ${requestInput.requestId} requires an approval decision.`,
          ),
        });
      }
      yield* Deferred.succeed(pending.decision, requestInput.decision);
      yield* waitForWrite;
    },
    (effect, requestInput) =>
      effect.pipe(
        Effect.mapError((cause) =>
          ProviderAdapter.isProviderAdapterRuntimeRequestResponseError(cause)
            ? cause
            : new ProviderAdapter.ProviderAdapterRuntimeRequestResponseError({
                driver: CODEX_PROVIDER,
                requestId: requestInput.requestId,
                cause,
              }),
        ),
      ),
  );

  return {
    endSessionApprovalsOnModeChange,
    buildUserInputRequestArtifacts,
    onCommandApproval,
    onFileChangeApproval,
    onPermissionsApproval,
    onMcpElicitation,
    onLegacyCommandApproval,
    onLegacyPatchApproval,
    onUserInputRequest,
    respondToRuntimeRequest,
  } satisfies Pick<
    CodexOps,
    | "endSessionApprovalsOnModeChange"
    | "buildUserInputRequestArtifacts"
    | "onCommandApproval"
    | "onFileChangeApproval"
    | "onPermissionsApproval"
    | "onMcpElicitation"
    | "onLegacyCommandApproval"
    | "onLegacyPatchApproval"
    | "onUserInputRequest"
    | "respondToRuntimeRequest"
  >;
};
