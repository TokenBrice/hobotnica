import { providerItemEnvelope } from "@hobotnica/provider-core/server/itemEnvelope";
import type {
  OrchestrationV2RuntimeRequest,
  OrchestrationV2TurnItem,
  ProviderApprovalDecision,
  ProviderUserInputAnswers,
} from "@hobotnica/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpProtocol from "effect-acp/protocol";
import type * as EffectAcpSchema from "effect-acp/compat";
import type { AcpMcpOverAcpBridge } from "./mcpOverAcpBridge.ts";
import {
  parsePermissionRequest,
  withTrackedChangedPaths,
  withUnknownChangedPaths,
  withTrackedPermissionToolCall,
  type AcpToolCallState,
} from "./runtimeModel.ts";
import {
  acpClientExecuteDisposition,
  acpMcpToolApprovalElicitationDisposition,
  acpPermissionDisposition,
  unknownRecord,
} from "./clientPolicy.ts";
import {
  parseElicitationForm,
  withOptionalChoices,
  type ElicitationQuestionForm,
} from "./elicitationForm.ts";
import type * as AcpSessionRuntime from "./AcpSessionRuntime.ts";
import type * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import { providerRequestKind, selectPermissionOptionId } from "./acpToolProjection.ts";
import { selectAutoApprovedPermissionOption } from "./acpAdapterHelpers.ts";
import type { AcpAdapterV2UserInputRequest } from "./acpAdapter.types.ts";
import {
  acpItemPlacement,
  type AcpOps,
  type AcpSessionContext,
  type AcpNativeBuildConfiguration,
  type ActiveAcpTurn,
} from "./acpSession.ts";

export function makeAcpRuntimeRequestOps(ctx: AcpSessionContext) {
  const { input } = ctx;
  const { flavor, idAllocator, driver } = ctx.adapter;
  const { activeTurn, pendingRuntimeRequests } = ctx.state;

  const activeContext = Effect.gen(function* () {
    const context = yield* Ref.get(activeTurn);
    if (context === null) {
      return yield* new EffectAcpErrors.AcpTransportError({
        detail: "ACP agent requested input without an active turn",
        cause: "No active ACP turn",
      });
    }
    return context;
  });

  const beginApprovalRequest = Effect.fnUntraced(function* (
    context: ActiveAcpTurn,
    params: EffectAcpSchema.RequestPermissionRequest,
    generation: number,
    transportRequestId: string,
  ) {
    yield* ctx.ops.closeTextStreams(context);
    const parsed = parsePermissionRequest(params);
    const approvalOptions = flavor.approvalOptions?.(params);
    const nativeRequestId = params.toolCall.toolCallId;
    const requestId = yield* idAllocator.allocate.runtimeRequest({
      driver,
      providerTurnId: context.providerTurnId,
      nativeRequestId,
    });
    const decision = yield* Deferred.make<ProviderApprovalDecision>();
    const nativeResponseAcknowledgement = yield* Deferred.make<void, EffectAcpErrors.AcpError>();
    yield* ctx.ops.registerNativeResponseAcknowledgement(
      generation,
      transportRequestId,
      nativeResponseAcknowledgement,
    );
    const now = yield* DateTime.now;
    const nodeId = idAllocator.derive.approvalNode({ requestId });
    const requestKind = providerRequestKind(parsed.kind);
    const nativeItemRef = { driver, nativeId: nativeRequestId, strength: "weak" as const };
    const ordinal = yield* ctx.ops.resolveItemOrdinal(
      context,
      `${context.nativeTurnId}:approval:${nativeRequestId}`,
    );
    const runtimeRequest: OrchestrationV2RuntimeRequest = {
      id: requestId,
      nodeId,
      providerTurnId: context.providerTurnId,
      nativeRequestRef: nativeItemRef,
      kind: requestKind,
      status: "pending",
      responseCapability: {
        type: "live",
        providerSessionId: input.providerSessionId,
      },
      createdAt: now,
      resolvedAt: null,
    };
    const { node, turnItemFields } = providerItemEnvelope({
      placement: acpItemPlacement(context),
      nodeId,
      turnItemId: idAllocator.derive.approvalTurnItem({ requestId }),
      kind: "approval_request",
      status: "waiting",
      nativeItemRef,
      ordinal,
      startedAt: now,
      completedAt: null,
      updatedAt: now,
      runtimeRequestId: requestId,
    });
    const turnItem: OrchestrationV2TurnItem = {
      ...turnItemFields,
      type: "approval_request",
      requestId,
      requestKind,
      ...(parsed.detail === undefined ? {} : { prompt: parsed.detail }),
      ...(approvalOptions === undefined ? {} : { options: approvalOptions }),
    };
    yield* pendingRuntimeRequests.register(String(requestId), {
      type: "approval",
      generation,
      nativeResponseAcknowledgement,
      requestId,
      transportRequestId,
      decision,
      runtimeRequest,
      node,
      turnItem,
    });
    yield* ctx.ops.emitProviderEvent({
      type: "node.updated",
      driver,
      node,
    });
    yield* ctx.ops.emitProviderEvent({
      type: "runtime_request.updated",
      driver,
      threadId: context.input.threadId,
      runtimeRequest,
    });
    yield* ctx.ops.emitProviderEvent({
      type: "turn_item.updated",
      driver,
      turnItem,
    });
    return {
      context,
      decision,
      nativeResponseAcknowledgement,
      requestId,
      transportRequestId,
    } as const;
  });

  const beginUserInputRequest = Effect.fnUntraced(function* (
    request: AcpAdapterV2UserInputRequest,
    generation: number,
    transportRequestId: string,
  ) {
    const context = yield* activeContext;
    yield* ctx.ops.closeTextStreams(context);
    const requestId = yield* idAllocator.allocate.runtimeRequest({
      driver,
      providerTurnId: context.providerTurnId,
      nativeRequestId: request.nativeRequestId,
    });
    const answers = yield* Deferred.make<ProviderUserInputAnswers | null>();
    const nativeResponseAcknowledgement = yield* Deferred.make<void, EffectAcpErrors.AcpError>();
    yield* ctx.ops.registerNativeResponseAcknowledgement(
      generation,
      transportRequestId,
      nativeResponseAcknowledgement,
    );
    const now = yield* DateTime.now;
    const nodeId = ctx.ops.providerNodeId(request.nativeItemId);
    const turnItemId = ctx.ops.providerTurnItemId(request.nativeItemId);
    const nativeItemRef = {
      driver,
      nativeId: request.nativeItemId,
      strength: "weak" as const,
    };
    const ordinal = yield* ctx.ops.resolveItemOrdinal(context, request.nativeItemId);
    const runtimeRequest: OrchestrationV2RuntimeRequest = {
      id: requestId,
      nodeId,
      providerTurnId: context.providerTurnId,
      nativeRequestRef: {
        driver,
        nativeId: request.nativeRequestId,
        strength: "weak",
      },
      kind: "user_input",
      status: "pending",
      responseCapability: {
        type: "live",
        providerSessionId: input.providerSessionId,
      },
      createdAt: now,
      resolvedAt: null,
    };
    const { node, turnItemFields } = providerItemEnvelope({
      placement: acpItemPlacement(context),
      nodeId,
      turnItemId,
      kind: "user_input_request",
      status: "waiting",
      nativeItemRef,
      ordinal,
      startedAt: now,
      completedAt: null,
      updatedAt: now,
      runtimeRequestId: requestId,
    });
    const turnItem: OrchestrationV2TurnItem = {
      ...turnItemFields,
      type: "user_input_request",
      requestId,
      questions: [...request.questions],
    };
    yield* pendingRuntimeRequests.register(String(requestId), {
      type: "user_input",
      generation,
      nativeResponseAcknowledgement,
      requestId,
      transportRequestId,
      answers,
      runtimeRequest,
      node,
      turnItem,
    });
    yield* ctx.ops.emitProviderEvent({
      type: "node.updated",
      driver,
      node,
    });
    yield* ctx.ops.emitProviderEvent({
      type: "runtime_request.updated",
      driver,
      threadId: context.input.threadId,
      runtimeRequest,
    });
    yield* ctx.ops.emitProviderEvent({
      type: "turn_item.updated",
      driver,
      turnItem,
    });
    return {
      answers,
      context,
      nativeResponseAcknowledgement,
      requestId,
      transportRequestId,
    } as const;
  });

  const requestUserInputWithAdmission = Effect.fn("AcpAdapterV2.requestUserInputWithAdmission")(
    function* (
      generation: number,
      request: Effect.Effect<AcpAdapterV2UserInputRequest>,
      transportRequestId: string,
    ) {
      if (!(yield* ctx.ops.awaitRequestTurn(generation))) {
        return { answers: null, acknowledgeNativeResponse: Effect.void };
      }
      return yield* ctx.ops
        .runRuntimeCallbackAtGeneration(
          generation,
          request.pipe(
            Effect.flatMap((value) => beginUserInputRequest(value, generation, transportRequestId)),
          ),
        )
        .pipe(
          Effect.flatMap((pending) => {
            if (Option.isNone(pending)) return Effect.never;
            const { answers, requestId, transportRequestId } = pending.value;
            return Deferred.await(answers).pipe(
              Effect.flatMap((result) =>
                ctx.ops.runRuntimeCallbackAtGeneration(generation, Effect.succeed(result)).pipe(
                  Effect.flatMap((checked) =>
                    Option.isSome(checked)
                      ? Effect.succeed({
                          acknowledgeNativeResponse: ctx.ops.acknowledgeNativeResponse(
                            generation,
                            transportRequestId,
                          ),
                          answers: checked.value,
                        })
                      : Effect.never,
                  ),
                ),
              ),
              Effect.ensuring(
                ctx.ops
                  .runRuntimeCallbackAtGeneration(
                    generation,
                    pendingRuntimeRequests.unregister(String(requestId)),
                  )
                  .pipe(Effect.asVoid),
              ),
            );
          }),
        );
    },
    Effect.mapError(
      (cause) =>
        new EffectAcpErrors.AcpTransportError({
          detail: "Failed to handle ACP user input request",
          cause,
        }),
    ),
  );

  const cancelPendingRuntimeRequests = Effect.fnUntraced(function* (
    options: { readonly stopMcpCalls: boolean } = { stopMcpCalls: true },
  ) {
    const waiting = ctx.cell.turnAttached;
    ctx.cell.turnAttached = yield* Deferred.make<boolean>();
    yield* Deferred.succeed(waiting, false);
    // session/cancel does not end the agent's MCP calls; T3 runs them, so it stops them.
    if (options.stopMcpCalls && ctx.cell.runtimeMcpBridge !== undefined) {
      yield* ctx.cell.runtimeMcpBridge.stopCalls;
    }
    const requests = yield* pendingRuntimeRequests.takeAll;
    if (requests.length === 0) return;

    const now = yield* DateTime.now;
    yield* Effect.forEach(
      requests,
      (request) =>
        Effect.gen(function* () {
          const cancelled = yield* request.type === "approval"
            ? Deferred.succeed(request.decision, "cancel")
            : Deferred.succeed(request.answers, null);
          if (!cancelled) return;

          yield* ctx.ops.emitProviderEvent({
            type: "runtime_request.updated",
            driver,
            threadId: request.node.threadId,
            runtimeRequest: {
              ...request.runtimeRequest,
              status: "cancelled",
              resolvedAt: now,
            },
          });
          yield* ctx.ops.emitProviderEvent({
            type: "node.updated",
            driver,
            node: {
              ...request.node,
              status: "cancelled",
              completedAt: now,
            },
          });
          yield* ctx.ops.emitProviderEvent({
            type: "turn_item.updated",
            driver,
            turnItem: {
              ...request.turnItem,
              status: "cancelled",
              completedAt: now,
              updatedAt: now,
            },
          });
        }),
      { concurrency: 1, discard: true },
    );
  });
  return {
    activeContext,
    beginApprovalRequest,
    requestUserInputWithAdmission,
    cancelPendingRuntimeRequests,
  } satisfies Pick<
    AcpOps,
    | "activeContext"
    | "beginApprovalRequest"
    | "requestUserInputWithAdmission"
    | "cancelPendingRuntimeRequests"
  >;
}

export function makeAcpRuntimeHandlerOps(ctx: AcpSessionContext) {
  const { input } = ctx;
  const { flavor } = ctx.adapter;
  const {
    activeTurn,
    clientPolicyGrants,
    clientTerminals,
    activeSessionSetup,
    activeSelection,
    activeInteractionMode,
    nativeBuildConfigurationBySessionId,
    lateSessionSetup,
    sessionScope,
    activeSessionId,
    unreadToolCalls,
    pendingRuntimeRequests,
    nextElicitationOrdinal,
    stoppedRunQuarantine,
    handledBackgroundTaskIdsInActiveTurn,
  } = ctx.state;

  // Post-settle background work retains the latest turn policy.
  const clientPolicyContext = Effect.map(Ref.get(activeTurn), (context) => ({
    policy: context?.input.runtimePolicy ?? ctx.cell.latestRuntimePolicy,
    turnKey: context === null ? null : String(context.providerTurnId),
  }));

  const denyClientRequest = (operation: string, disposition: "ask" | "deny") =>
    Effect.logWarning("ACP client policy denied a client-mediated operation", {
      operation,
      disposition,
    }).pipe(
      Effect.andThen(
        Effect.fail(
          EffectAcpErrors.AcpRequestError.internalError(
            disposition === "ask"
              ? `The active Hobotnica runtime policy requires approval for ${operation}. Request permission with session/request_permission before retrying.`
              : `The active Hobotnica runtime policy does not allow ${operation}.`,
          ),
        ),
      ),
    );

  const guardClientTerminalCreate = clientPolicyContext.pipe(
    Effect.flatMap(({ policy, turnKey }) => {
      const disposition = acpClientExecuteDisposition(policy);
      if (
        disposition === "allow" ||
        (disposition === "ask" && clientPolicyGrants.allowsExecute(turnKey))
      ) {
        return Effect.void;
      }
      return denyClientRequest("terminal/create", disposition);
    }),
  );

  const wireAcpRuntimeTerminalHandlers = Effect.fnUntraced(function* (
    targetRuntime: AcpSessionRuntime.AcpSessionRuntime["Service"],
  ) {
    if (clientTerminals === undefined) return;
    yield* targetRuntime.handleCreateTerminal((request) =>
      guardClientTerminalCreate.pipe(Effect.andThen(clientTerminals.create(request))),
    );
    yield* targetRuntime.handleTerminalOutput(clientTerminals.output);
    yield* targetRuntime.handleTerminalWaitForExit(clientTerminals.waitForExit);
    yield* targetRuntime.handleTerminalKill(clientTerminals.kill);
    yield* targetRuntime.handleTerminalRelease(clientTerminals.release);
  });

  const wireAcpRuntimeMcpHandlers = Effect.fnUntraced(function* (
    targetRuntime: AcpSessionRuntime.AcpSessionRuntime["Service"],
    mcpBridge: AcpMcpOverAcpBridge | undefined,
  ) {
    if (mcpBridge === undefined) return;
    const mapMcpBridgeError = Effect.mapError(
      (error: Error) =>
        new EffectAcpErrors.AcpRequestError({
          code: -32603,
          errorMessage: error.message,
          cause: error,
        }),
    );
    yield* targetRuntime.handleMcpConnect((request) =>
      Effect.flatMap(targetRuntime.nativeMcpToolExposure ?? Effect.undefined, (toolExposure) =>
        mcpBridge.connect(request, {
          toolExposure,
          notify: (message) => targetRuntime.notify("mcp/message", message),
        }),
      ).pipe(mapMcpBridgeError),
    );
    yield* targetRuntime.handleMcpMessage((request) =>
      mcpBridge.message(request).pipe(mapMcpBridgeError),
    );
    yield* targetRuntime.handleMcpNotification((request) =>
      mcpBridge.notification(request).pipe(mapMcpBridgeError),
    );
    yield* targetRuntime.handleMcpDisconnect((request) =>
      mcpBridge.disconnect(request).pipe(mapMcpBridgeError),
    );
  });

  // The adopted response never passes through the raw session-update
  // handler, so this is its one catalog publication.
  const adoptLateSessionSetup = Effect.fnUntraced(function* (
    targetRuntime: AcpSessionRuntime.AcpSessionRuntime["Service"],
    result: AcpSessionRuntime.AcpSessionRuntimeStartResult,
    provisionalBuildSnapshot: AcpNativeBuildConfiguration | undefined,
  ) {
    const current = yield* Ref.get(activeSessionSetup);
    if (current === null || current.sessionId !== result.sessionId) {
      return;
    }
    yield* Ref.set(activeSessionSetup, result);
    yield* ctx.ops.resetPublishedCatalogKey;
    // The selection was configured against the provisional setup's
    // options, so the next turn re-applies it against the real ones.
    yield* Ref.set(activeSelection, null);
    yield* Ref.set(activeInteractionMode, null);
    // A build snapshot saved before the adoption was seen holds the
    // provisional state; one saved by a deferred openSession
    // configuration already read the adopted options and stays.
    if (
      provisionalBuildSnapshot !== undefined &&
      nativeBuildConfigurationBySessionId.get(result.sessionId) === provisionalBuildSnapshot
    ) {
      nativeBuildConfigurationBySessionId.delete(result.sessionId);
    }
    yield* ctx.cell.refreshModelSwitchCapability;
    yield* ctx.ops.publishSessionConfiguration(targetRuntime);
  });

  const wireAcpRuntimeHandlers = Effect.fnUntraced(function* (
    targetRuntime: AcpSessionRuntime.AcpSessionRuntime["Service"],
    handlerGeneration: number,
    handlerOptions: {
      readonly sessionUpdates?: boolean;
      readonly terminals?: boolean;
      readonly mcp?: boolean;
      readonly scope?: Scope.Scope;
    } = {},
  ) {
    yield* targetRuntime.getEvents().pipe(
      Stream.runForEach((event) => {
        if (event._tag === "EventStreamBarrier") {
          return Deferred.succeed(event.acknowledge, undefined).pipe(Effect.asVoid);
        }
        return ctx.ops
          .runRuntimeCallbackAtGeneration(
            handlerGeneration,
            Effect.andThen(
              event._tag === "ConfigOptionsUpdated"
                ? ctx.cell.refreshModelSwitchCapability
                : event._tag === "SessionSetupAdopted"
                  ? Effect.suspend(() => {
                      const adopt = adoptLateSessionSetup(
                        targetRuntime,
                        event.result,
                        nativeBuildConfigurationBySessionId.get(event.result.sessionId),
                      );
                      if (lateSessionSetup.openSessionConfigured) return adopt;
                      lateSessionSetup.pending = adopt;
                      return Effect.void;
                    })
                  : Effect.void,
              flavor.onSessionEvent?.(event, input.runtimePolicy.cwd ?? process.cwd()) ??
                Effect.void,
            ),
          )
          .pipe(Effect.asVoid);
      }),
      Effect.forkIn(handlerOptions.scope ?? ctx.cell.runtimeScope ?? sessionScope),
    );
    const requestUserInput = (
      request: AcpAdapterV2UserInputRequest,
      requestContext: EffectAcpProtocol.AcpRequestContext,
    ) =>
      ctx.ops.requestUserInputWithAdmission(
        handlerGeneration,
        Effect.succeed(request),
        requestContext.requestId,
      );
    const clientFileSystem = flavor.clientFileSystem;
    if (clientFileSystem !== undefined) {
      yield* targetRuntime.handleReadTextFile((request) =>
        clientPolicyContext.pipe(
          Effect.flatMap(({ policy }) => clientFileSystem.readTextFile(request, policy.cwd)),
        ),
      );
      const writeTextFile = clientFileSystem.writeTextFile;
      if (writeTextFile !== undefined) {
        yield* targetRuntime.handleWriteTextFile((request) =>
          clientPolicyContext.pipe(
            Effect.flatMap(({ policy }) => writeTextFile(request, policy.cwd)),
          ),
        );
      }
    }
    if (handlerOptions.mcp !== false) {
      yield* wireAcpRuntimeMcpHandlers(targetRuntime, ctx.cell.runtimeMcpBridge);
    }
    if (handlerOptions.terminals !== false) {
      yield* wireAcpRuntimeTerminalHandlers(targetRuntime);
    }
    if (handlerOptions.sessionUpdates !== false) {
      yield* targetRuntime.handleSessionUpdate((rawNotification) =>
        ctx.ops.projectAcpRuntimeSessionUpdate(handlerGeneration, rawNotification),
      );
    }
    yield* targetRuntime.handleRequestPermission((nativeParams, requestContext) =>
      Effect.gen(function* () {
        if (
          ctx.cell.postSettleContinuationEnabled &&
          flavor.wakeOnDetachedRequest &&
          nativeParams.sessionId !== (yield* Ref.get(activeSessionId))
        ) {
          return { outcome: { outcome: "cancelled" } } as const;
        }
        const trackedTurn = yield* Ref.get(activeTurn);
        const params =
          trackedTurn !== null && nativeParams.sessionId === (yield* Ref.get(activeSessionId))
            ? withTrackedPermissionToolCall(
                nativeParams,
                trackedTurn.tools.get(nativeParams.toolCall.toolCallId),
              )
            : nativeParams;
        const transportRequestId = requestContext.requestId;
        const permissionQuestion = flavor.extractPermissionQuestion?.(params);
        if (permissionQuestion !== undefined) {
          const userInput = yield* ctx.ops.requestUserInputWithAdmission(
            handlerGeneration,
            Effect.succeed({
              nativeItemId: `${params.sessionId}:question:${params.toolCall.toolCallId}`,
              nativeMethod: "session/request_permission",
              nativeRequestId: params.toolCall.toolCallId,
              nativeSessionId: params.sessionId,
              questions: [permissionQuestion.question],
            }),
            transportRequestId,
          );
          const response =
            userInput.answers === null ? undefined : permissionQuestion.respond(userInput.answers);
          yield* userInput.acknowledgeNativeResponse;
          return response ?? ({ outcome: { outcome: "cancelled" } } as const);
        }
        const answerableParams =
          flavor.answerablePermissionOptions === undefined
            ? params
            : { ...params, options: flavor.answerablePermissionOptions(params) };
        const dispositionFor = (
          policy: ProviderAdapter.ProviderAdapterV2RuntimePolicy,
          request: EffectAcpSchema.RequestPermissionRequest,
        ) => (flavor.permissionDisposition ?? acpPermissionDisposition)(policy, request);
        // Kiro leaves the kind off the permission request for a `tool_call` it already
        // sent, so policy takes it and the call's changed paths from that tool. Tool ids
        // are only unique within a session and these are the root session's tools, so
        // callers pass no tool for another session's request.
        const policyRequest = (knownTool: AcpToolCallState | undefined) =>
          withTrackedChangedPaths(
            params.toolCall.kind == null && knownTool?.kind !== undefined
              ? { ...params, toolCall: { ...params.toolCall, kind: knownTool.kind } }
              : params,
            unreadToolCalls.has(params.sessionId, params.toolCall.toolCallId)
              ? withUnknownChangedPaths(knownTool, params.toolCall.toolCallId)
              : knownTool,
          );
        if (ctx.cell.postSettleContinuationEnabled && flavor.wakeOnDetachedRequest) {
          if (!(yield* ctx.ops.awaitRequestTurn(handlerGeneration)))
            return { outcome: { outcome: "cancelled" } } as const;
        }
        const admitted = yield* ctx.ops.runRuntimeCallbackAtGeneration(
          handlerGeneration,
          Effect.gen(function* () {
            const context = yield* ctx.ops.activeContext;
            const disposition = dispositionFor(
              context?.input.runtimePolicy ?? ctx.cell.latestRuntimePolicy,
              policyRequest(
                params.sessionId === (yield* Ref.get(activeSessionId))
                  ? context?.tools.get(params.toolCall.toolCallId)
                  : undefined,
              ),
            );
            if (disposition === "allow") {
              const optionId = selectAutoApprovedPermissionOption(answerableParams);
              return {
                _tag: "Immediate" as const,
                response:
                  optionId === undefined
                    ? ({ outcome: { outcome: "cancelled" } } as const)
                    : ({ outcome: { outcome: "selected", optionId } } as const),
              };
            }
            if (disposition === "deny") {
              const optionId = selectPermissionOptionId(answerableParams, "decline");
              return {
                _tag: "Immediate" as const,
                response:
                  optionId === undefined
                    ? ({ outcome: { outcome: "cancelled" } } as const)
                    : ({ outcome: { outcome: "selected", optionId } } as const),
              };
            }
            return {
              _tag: "Pending" as const,
              pending: yield* ctx.ops.beginApprovalRequest(
                yield* ctx.ops.activeContext,
                params,
                handlerGeneration,
                transportRequestId,
              ),
            };
          }),
        );
        if (Option.isNone(admitted)) {
          return yield* Effect.never;
        }
        if (admitted.value._tag === "Immediate") {
          const response = admitted.value.response;
          const checked = yield* ctx.ops.runRuntimeCallbackAtGeneration(
            handlerGeneration,
            Effect.gen(function* () {
              const nativeResponseAcknowledgement = yield* Deferred.make<
                void,
                EffectAcpErrors.AcpError
              >();
              yield* ctx.ops.registerNativeResponseAcknowledgement(
                handlerGeneration,
                transportRequestId,
                nativeResponseAcknowledgement,
              );
              return response;
            }),
          );
          return Option.isSome(checked) ? checked.value : yield* Effect.never;
        }
        const {
          context,
          decision: pendingDecision,
          requestId,
          transportRequestId: pendingTransportRequestId,
        } = admitted.value.pending;
        const parsedPermission = parsePermissionRequest(params);
        const answered = yield* Deferred.await(pendingDecision).pipe(
          Effect.ensuring(
            ctx.ops
              .runRuntimeCallbackAtGeneration(
                handlerGeneration,
                pendingRuntimeRequests.unregister(String(requestId)),
              )
              .pipe(Effect.asVoid),
          ),
        );
        // A card that never offered "this session" (Kiro's, whose
        // allow_always saves a workspace rule) cannot be answered with
        // it by a stale client or a hand-made respond call.
        const offeredOptions = flavor.approvalOptions?.(params);
        const decision =
          answered === "acceptForSession" &&
          offeredOptions !== undefined &&
          !offeredOptions.some((option) => option.decision === "acceptForSession")
            ? "accept"
            : answered;
        if (decision === "accept" || decision === "acceptForSession") {
          clientPolicyGrants.recordApproval({
            toolKind: parsedPermission.kind,
            scope: decision === "acceptForSession" ? "session" : "turn",
            turnKey: String(context.providerTurnId),
          });
        }
        const response = (() => {
          if (decision === "cancel") {
            return { outcome: { outcome: "cancelled" } } as const;
          }
          const optionId = selectPermissionOptionId(answerableParams, decision);
          return optionId === undefined
            ? ({ outcome: { outcome: "cancelled" } } as const)
            : ({ outcome: { outcome: "selected", optionId } } as const);
        })();
        const checked = yield* ctx.ops.runRuntimeCallbackAtGeneration(
          handlerGeneration,
          Effect.succeed(response),
        );
        if (Option.isNone(checked)) return yield* Effect.never;
        yield* ctx.ops.acknowledgeNativeResponse(handlerGeneration, pendingTransportRequestId);
        return checked.value;
      }).pipe(
        Effect.mapError(
          (cause) =>
            new EffectAcpErrors.AcpTransportError({
              detail: "Failed to handle an ACP permission request",
              cause,
            }),
        ),
        ctx.ops.holdingAgentRequest(handlerGeneration),
      ),
    );
    yield* targetRuntime.handleElicitation((params, requestContext) =>
      Effect.gen(function* () {
        const transportRequestId = requestContext.requestId;
        if (
          params.mode === "form" &&
          (unknownRecord(params._meta)?.codex_approval_kind === "mcp_tool_call" ||
            transportRequestId.startsWith("mcp_tool_call_approval_"))
        ) {
          const mcpApprovalDisposition = yield* ctx.ops.runRuntimeCallbackAtGeneration(
            handlerGeneration,
            Effect.gen(function* () {
              const context = yield* ctx.ops.activeContext;
              const disposition = acpMcpToolApprovalElicitationDisposition(
                context.input.runtimePolicy,
                params,
                transportRequestId,
              );
              if (disposition === undefined || disposition === "ask") {
                return disposition;
              }
              const nativeResponseAcknowledgement = yield* Deferred.make<
                void,
                EffectAcpErrors.AcpError
              >();
              yield* ctx.ops.registerNativeResponseAcknowledgement(
                handlerGeneration,
                transportRequestId,
                nativeResponseAcknowledgement,
              );
              return disposition;
            }),
          );
          if (Option.isNone(mcpApprovalDisposition)) return yield* Effect.never;
          if (mcpApprovalDisposition.value === "allow") {
            return { action: "accept", content: {} } as const;
          }
        }
        if (
          params.mode === "url" &&
          "url" in params &&
          typeof params.url === "string" &&
          "elicitationId" in params &&
          typeof params.elicitationId === "string"
        ) {
          const { elicitationId, url } = params;
          const admitted = yield* ctx.ops.runRuntimeCallbackAtGeneration(
            handlerGeneration,
            Effect.gen(function* () {
              const nativeResponseAcknowledgement = yield* Deferred.make<
                void,
                EffectAcpErrors.AcpError
              >();
              yield* ctx.ops.registerNativeResponseAcknowledgement(
                handlerGeneration,
                transportRequestId,
                nativeResponseAcknowledgement,
              );
              const accepted = yield* (
                flavor.onUrlElicitation?.({
                  elicitationId,
                  url,
                  message: params.message,
                }) ?? Effect.succeed(false)
              );
              return accepted ? ({ action: "accept" } as const) : ({ action: "decline" } as const);
            }),
          );
          if (Option.isNone(admitted)) return yield* Effect.never;
          return admitted.value;
        }
        if (params.mode !== "form" || !("requestedSchema" in params)) {
          return { action: "decline" } as const;
        }
        const nativeForm = flavor.extractElicitationForm?.(params);
        const parsedForm =
          nativeForm === undefined
            ? parseElicitationForm(params.requestedSchema, params.message, {
                allowOther: unknownRecord(params._meta)?.["cognition.ai/allowOther"] === true,
              })
            : undefined;
        const form: ElicitationQuestionForm | undefined =
          nativeForm !== undefined
            ? withOptionalChoices(nativeForm, params.requestedSchema)
            : parsedForm === undefined
              ? undefined
              : {
                  questions: parsedForm.questions,
                  respond: (answers) => {
                    const content = parsedForm.content(answers);
                    return content === undefined
                      ? { action: "cancel" }
                      : { action: "accept", content };
                  },
                };
        if (form === undefined) return { action: "decline" } as const;
        const elicitationScopeId =
          "sessionId" in params ? params.sessionId : `request:${params.requestId}`;

        const userInput = yield* ctx.ops.requestUserInputWithAdmission(
          handlerGeneration,
          Effect.gen(function* () {
            const ordinal = yield* Ref.getAndUpdate(
              nextElicitationOrdinal,
              (current) => current + 1,
            );
            const nativeRequestId = `${elicitationScopeId}:elicitation:${ordinal}`;
            return {
              nativeItemId: nativeRequestId,
              nativeRequestId,
              questions: form.questions,
            };
          }),
          transportRequestId,
        );
        const response =
          userInput.answers === null
            ? ({ action: "cancel" } as const)
            : form.respond(userInput.answers);
        yield* userInput.acknowledgeNativeResponse;
        return response;
      }).pipe(ctx.ops.holdingAgentRequest(handlerGeneration)),
    );
    if (flavor.registerExtensions !== undefined) {
      yield* flavor.registerExtensions({
        runtime: targetRuntime,
        reportProviderRetry: (notice) =>
          ctx.ops
            .runRuntimeCallbackAtGeneration(handlerGeneration, ctx.ops.reportProviderRetry(notice))
            .pipe(Effect.asVoid),
        requestUserInput,
        captureProposedPlan: ctx.ops.captureProposedPlan,
        lastProposedPlanMarkdown: ctx.ops.lastProposedPlanMarkdown,
        finishSubagent: (notice) =>
          ctx.ops
            .runRuntimeCallbackAtGeneration(
              handlerGeneration,
              Effect.gen(function* () {
                if (yield* Ref.get(stoppedRunQuarantine)) return;
                if ((yield* Ref.get(activeSessionId)) !== notice.sessionId) return;
                yield* ctx.ops.finishSubagentFromNotice(notice);
              }),
            )
            .pipe(Effect.asVoid),
        markSessionCompacted: (sessionId) =>
          ctx.ops
            .runRuntimeCallbackAtGeneration(
              handlerGeneration,
              ctx.ops.markSessionCompacted(sessionId),
            )
            .pipe(Effect.asVoid),
        reportForegroundWork: (notice) =>
          ctx.ops
            .runRuntimeCallbackAtGeneration(
              handlerGeneration,
              Effect.gen(function* () {
                if (yield* Ref.get(stoppedRunQuarantine)) return;
                if ((yield* Ref.get(activeSessionId)) === notice.sessionId) {
                  ctx.cell.rootForegroundWork = notice.state;
                }
                const context = yield* Ref.get(activeTurn);
                if (
                  context === null ||
                  context.finalized ||
                  context.interrupted ||
                  context.nativeThreadId !== notice.sessionId
                )
                  return;
                if (notice.state === "running") {
                  context.workAccepted = true;
                } else if (context.workAccepted) {
                  yield* Deferred.succeed(context.foregroundIdle, undefined);
                  yield* ctx.ops.finalizeTurn(context, "completed");
                }
              }),
            )
            .pipe(Effect.asVoid),
        applyBackgroundTaskMutation: (incoming) =>
          ctx.ops
            .runRuntimeCallbackAtGeneration(
              handlerGeneration,
              Effect.gen(function* () {
                if (yield* Ref.get(stoppedRunQuarantine)) return;
                if ((yield* Ref.get(activeSessionId)) !== incoming.sessionId) return;
                const context = yield* ctx.ops.backgroundCommandTurn(incoming.taskId);
                let mutation = incoming;
                if (
                  incoming.status !== "running" &&
                  context !== undefined &&
                  (incoming.report?.kind === "command" ||
                    context.backgroundCommands.has(incoming.taskId))
                ) {
                  const previous = context.backgroundCommands.get(incoming.taskId);
                  const toolCallId = context.toolCallIdsByBackgroundTaskId.get(incoming.taskId);
                  const tool = toolCallId === undefined ? undefined : context.tools.get(toolCallId);
                  const output =
                    incoming.output ??
                    previous?.output ??
                    (tool === undefined ? undefined : ctx.ops.toolOutputText(tool));
                  // Missing exit codes decode as success; they cannot undo a known failure.
                  const completion = {
                    status: previous?.status === "failed" ? "failed" : incoming.status,
                    ...(output === undefined ? {} : { output }),
                  };
                  context.backgroundCommands.set(incoming.taskId, completion);
                  mutation = { ...incoming, ...completion };
                }
                if (
                  mutation.status !== "running" &&
                  mutation.report !== undefined &&
                  !(yield* Ref.get(handledBackgroundTaskIdsInActiveTurn)).has(mutation.taskId)
                ) {
                  yield* ctx.ops.recordWakeReport(mutation.taskId, {
                    ...mutation.report,
                    outcome: mutation.status,
                  });
                }
                yield* ctx.ops.applyLateBackgroundMutation(mutation.sessionId, mutation);
                if (mutation.status !== "running") {
                  yield* ctx.ops.finishRegisteredBackgroundTool({
                    taskId: mutation.taskId,
                    status: mutation.status,
                    ...(mutation.output === undefined ? {} : { output: mutation.output }),
                  });
                }
              }),
            )
            .pipe(Effect.asVoid),
      });
    }
  });
  return {
    wireAcpRuntimeTerminalHandlers,
    wireAcpRuntimeMcpHandlers,
    wireAcpRuntimeHandlers,
  } satisfies Pick<
    AcpOps,
    "wireAcpRuntimeTerminalHandlers" | "wireAcpRuntimeMcpHandlers" | "wireAcpRuntimeHandlers"
  >;
}
