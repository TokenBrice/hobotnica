import type { OrchestrationV2ProviderThread } from "@hobotnica/contracts";
import { modelSelectionsEqual, SLASH_COMMAND_PATTERN } from "@hobotnica/shared/model";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpSchema from "effect-acp/compat";
import { unknownRecord } from "./clientPolicy.ts";
import type { AcpSidebandPromptUsage } from "./AcpSharedProcessPool.ts";
import { makeProviderFailure } from "@hobotnica/provider-core/server/failure";
import { providerMessageTextWithAttachmentPaths } from "@hobotnica/provider-core/server/attachmentPrompt";
import * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import { addAcpUsage } from "./acpUsage.ts";
import { acpProcessFailure } from "./acpProcessFailure.ts";
import {
  isAgentBusyPromptError,
  acpUnfinishedStopMessage,
  isAcpPlanModeId,
  isCompactionMessage,
  unsentAcpAppContext,
  type AcpAppContextEntry,
  mergeAcpAppContext,
  nativeThreadId,
  isAcpModelSelectionError,
} from "./acpAdapterHelpers.ts";
import type { PromptOutcomeCheck } from "./acpAdapter.types.ts";
import { confirmInstructions } from "./acpInstructionDelivery.ts";
import {
  acpIsProviderContinuationMessage,
  acpIsAppOwnedWakeTurn,
  acpTurnStartShouldPreserveContinuation,
} from "./acpPostSettle.ts";
import type { AcpOps, AcpSessionContext, ActiveAcpSubagent, ActiveAcpTurn } from "./acpSession.ts";

const ACP_BUSY_PROMPT_DEADLINE_MS = 60_000;

// Agents such as omp advertise a loaded session's commands shortly after answering session/load.
const ACP_LOADED_COMMANDS_WAIT: Duration.Input = "2 seconds";

type AcpPromptError = EffectAcpErrors.AcpError | ProviderAdapter.ProviderAdapterProtocolError;

const isBusyPromptError = (error: AcpPromptError) =>
  error._tag !== "ProviderAdapterProtocolError" && isAgentBusyPromptError(error);

function sendPromptWhenIdle<A>(
  turn: Pick<ActiveAcpTurn, "interrupted" | "finalized" | "promptDispatched">,
  assertPolicy: () => Effect.Effect<void, ProviderAdapter.ProviderAdapterProtocolError>,
  prompt: () => Effect.Effect<A, AcpPromptError>,
  superseded: () => boolean = () => false,
): Effect.Effect<A, AcpPromptError> {
  // A Stop, mode change, or prompt-steer can land before or during a busy wait,
  // so policy and stop state are rechecked before every outbound attempt.
  const stopped = () => turn.interrupted || turn.finalized || superseded();
  return Effect.gen(function* () {
    let deadline: number | undefined;
    let delay = 1_000;
    while (true) {
      yield* assertPolicy();
      const result = yield* Effect.result(prompt());
      if (Result.isSuccess(result)) return result.success;
      const error = result.failure;
      if (!isBusyPromptError(error)) return yield* error;
      yield* Deferred.succeed(turn.promptDispatched, undefined);
      const now = yield* Clock.currentTimeMillis;
      deadline ??= now + ACP_BUSY_PROMPT_DEADLINE_MS;
      if (stopped() || now >= deadline) return yield* error;
      yield* Effect.sleep(Math.min(delay, deadline - now));
      if (stopped() || (yield* Clock.currentTimeMillis) >= deadline) return yield* error;
      delay = Math.min(delay * 2, 8_000);
    }
  });
}

const isProviderCompactionUnsupportedError = Schema.is(
  ProviderAdapter.ProviderCompactionUnsupportedError,
);

/**
 * Turn-start refusals that leave the session usable. Other start failures, such as a session that
 * cannot be reopened or a setup step that fails, can mean the agent lost the session, so the
 * server keeps its recovery for them.
 */
const refusedWithSessionIntact = (cause: unknown) =>
  isAcpModelSelectionError(cause) || isProviderCompactionUnsupportedError(cause);

export function makeAcpPromptFailureOps(ctx: AcpSessionContext) {
  const { flavor } = ctx.adapter;

  const idleErrorFailure = (error: EffectAcpSchema.PromptResponse["error"]) =>
    flavor.promptFailure?.(
      new EffectAcpErrors.AcpRequestError({
        code: error?.code ?? -32603,
        errorMessage: error?.message ?? "Provider turn failed.",
        ...(error?.data === undefined ? {} : { data: error.data }),
      }),
    ) ??
    makeProviderFailure({
      message: error?.message,
      code: error == null ? null : String(error.code),
      class: "provider_error",
    });
  const turnLimitFailure = (
    stopReason: EffectAcpSchema.StopReason | null | undefined,
    errorData: unknown,
    meta?: unknown,
  ) => {
    const data = unknownRecord(errorData);
    if (stopReason !== "max_turn_requests" && data?.code !== "max_turn_requests") {
      return undefined;
    }
    const metadata = unknownRecord(meta);
    const turnCount = data?.turnCount ?? metadata?.turnCount;
    const turnLimit = data?.turnLimit ?? metadata?.turnLimit;
    return makeProviderFailure({
      class: "turn_limit_reached",
      code: "max_turn_requests",
      message: acpUnfinishedStopMessage("max_turn_requests"),
      turnLimit: {
        canContinueInSession: ctx.cell.canContinueCappedSession,
        ...(typeof turnCount === "number" && Number.isSafeInteger(turnCount) && turnCount >= 0
          ? { turnCount }
          : {}),
        ...(typeof turnLimit === "number" && Number.isSafeInteger(turnLimit) && turnLimit > 0
          ? { turnLimit }
          : {}),
      },
    });
  };

  const stopReasonFailure = (
    stopReason: EffectAcpSchema.StopReason | null | undefined,
    error: EffectAcpSchema.PromptResponse["error"],
    meta?: unknown,
  ) => {
    const capped = turnLimitFailure(stopReason, error?.data, meta);
    if (capped !== undefined) return capped;
    if (stopReason === "error") return idleErrorFailure(error);
    const message =
      flavor.unfinishedStopMessage?.(stopReason) ?? acpUnfinishedStopMessage(stopReason);
    return message === undefined
      ? undefined
      : makeProviderFailure({ message, code: stopReason, class: "provider_error" });
  };
  return { turnLimitFailure, stopReasonFailure } satisfies Pick<
    AcpOps,
    "turnLimitFailure" | "stopReasonFailure"
  >;
}

export function makeAcpTurnControlOps(ctx: AcpSessionContext) {
  const { input } = ctx;
  const { flavor, options, driver, host } = ctx.adapter;
  const {
    compactionMarkers,
    runtimeRestartRequired,
    sessionScope,
    activeTurn,
    activeSessionId,
    loadingSessionId,
    activeSelection,
    activeInteractionMode,
    configuredRuntimeMode,
    activeSessionSetup,
    advertisedCommandNames,
    lastTurnRoute,
    suppressPostSettleMonitorPrompt,
    handledBackgroundTaskIdsInActiveTurn,
    midTurnUnreportedCompletedTaskIds,
    continuationPermit,
    continuationRequested,
    wakeBuffer,
    wakeReports,
    noWakeReports,
    continuationGeneration,
    contextUsageBySessionId,
    nativeMetadataBySessionId,
    deliveredAppContext,
    carryoverSubagents,
    stoppedRunQuarantine,
    providerThreadByNativeSessionId,
    runtimeCallbackPermit,
    runtimeCallbackGeneration,
    promptInactivityTimeoutMillis,
    runtimeTransitionPermit,
  } = ctx.state;

  const recordPromptUsage = (context: ActiveAcpTurn, sample: AcpSidebandPromptUsage) => {
    if (context.finalized) return;
    if (sample.complete) context.reportedPromptUsageSegments++;
    context.promptUsage = addAcpUsage(context.promptUsage, sample.usage);
  };

  /** Follows a turn's `session/prompt`; a prompt-steer's prompt supersedes the one before. */
  const followPrompt = (
    context: ActiveAcpTurn,
    prompt: (
      superseded: () => boolean,
    ) => Effect.Effect<EffectAcpSchema.PromptResponse, AcpPromptError>,
    settle: {
      readonly generation: number;
      readonly checkPromptOutcome: PromptOutcomeCheck | undefined;
      readonly promptParts: Effect.Success<ReturnType<typeof ctx.ops.resolvePromptParts>> | null;
      readonly appContext?:
        | {
            readonly entries: ReadonlyArray<AcpAppContextEntry>;
            readonly offered: ReadonlyMap<string, string> | undefined;
            readonly before: ReadonlyMap<string, string> | undefined;
            readonly compactionMarker: symbol | undefined;
            readonly sequence: number;
          }
        | undefined;
    },
  ): Effect.Effect<void> => {
    const sequence = ++context.promptSequence;
    const superseded = () => context.promptSequence !== sequence;
    const rollbackOfferedAppContext = () => {
      if (
        settle.appContext?.offered !== undefined &&
        context.appContextOffered === settle.appContext.offered
      ) {
        context.appContextOffered = settle.appContext.before;
      }
    };
    return prompt(superseded).pipe(
      // Settle the wire before the completion callback's permit so a settled-soft
      // Stop sees the native return. Capture usage only before finalize: a late
      // response must not flip a settled turn.
      Effect.tap((result) =>
        Effect.suspend(() => {
          if (flavor.reportsPerTurnPromptUsage === true && result.usage != null) {
            recordPromptUsage(context, { usage: result.usage, complete: true });
          }
          return superseded()
            ? Effect.void
            : Deferred.succeed(context.promptWireSettled, undefined).pipe(Effect.asVoid);
        }),
      ),
      Effect.tap(() => options.testHooks?.afterPromptWireSettled?.() ?? Effect.void),
      Effect.flatMap((result) =>
        ctx.ops
          .runRuntimeCallbackAtGeneration(
            settle.generation,
            Effect.gen(function* () {
              // Record delivery only for this runtime: a replacement can reuse the session id.
              // Grok cancels locally, refusals discard the prompt, and errors need a retry.
              if (
                result.stopReason !== "cancelled" &&
                result.stopReason !== "refusal" &&
                result.stopReason !== "error"
              ) {
                const promptParts = settle.promptParts;
                confirmInstructions(promptParts?.sentInstructions);
                if (
                  !context.interrupted &&
                  !(context.finalized && context.finalizedStatus !== "completed")
                ) {
                  if (settle.appContext !== undefined) {
                    yield* ctx.ops.commitAcpAppContext({
                      context,
                      entries: settle.appContext.entries,
                      compactionMarker: settle.appContext.compactionMarker,
                      sequence: settle.appContext.sequence,
                    });
                  }
                } else {
                  rollbackOfferedAppContext();
                }
                const remindedAfterCompaction = yield* Ref.modify(
                  compactionMarkers,
                  (current): [boolean, Map<string, symbol>] => {
                    const observedMarker = promptParts?.compactionMarker;
                    if (
                      promptParts?.sentInstructions.instructions === undefined ||
                      observedMarker === undefined ||
                      current.get(context.nativeThreadId) !== observedMarker
                    )
                      return [false, current];
                    const updated = new Map(current);
                    updated.delete(context.nativeThreadId);
                    return [true, updated];
                  },
                );
                // The settled turn's closing snapshot still counted the instructions as lost.
                if (
                  remindedAfterCompaction &&
                  context.finalized &&
                  (yield* Ref.get(activeTurn))?.finalized !== false
                ) {
                  yield* ctx.ops.publishProviderThreadState(context.nativeThreadId, null);
                }
              } else {
                if (settle.promptParts !== null) yield* ctx.ops.rejectOpeningInstructions(context);
                rollbackOfferedAppContext();
              }
              if (context.finalized || superseded()) return;
              // ACP v2 reports a failed prompt through its idle stop reason, not an RPC error.
              const reportedCap = context.interrupted
                ? undefined
                : ctx.ops.turnLimitFailure(result.stopReason, result.error?.data, result._meta);
              const outcome =
                settle.checkPromptOutcome === undefined ||
                reportedCap !== undefined ||
                context.interrupted ||
                result.stopReason === "error" ||
                result.stopReason === "cancelled"
                  ? undefined
                  : yield* settle.checkPromptOutcome(result);
              const hiddenFailure = outcome === "completed" ? undefined : outcome;
              const resumeWith = hiddenFailure?.resumeWith;
              if (
                hiddenFailure !== undefined &&
                resumeWith !== undefined &&
                hiddenFailure.failure.class !== "usage_limit" &&
                !context.interrupted &&
                ctx.cell.negotiated.steersWithPrompt &&
                !context.outcomeResumed
              ) {
                context.outcomeResumed = true;
                yield* ctx.ops.reportProviderRetry({
                  sessionId: context.nativeThreadId,
                  failure: hiddenFailure.failure,
                });
                yield* steerWithPrompt({
                  threadId: context.input.threadId,
                  runId: context.input.runId,
                  providerThread: context.input.providerThread,
                  providerTurnId: context.providerTurnId,
                  message: { ...context.input.message, text: resumeWith, attachments: [] },
                }).pipe(
                  Effect.catchCause(() =>
                    ctx.ops.runRuntimeCallbackAtGeneration(
                      settle.generation,
                      Effect.gen(function* () {
                        if (context.finalized || context.interrupted) return;
                        yield* Ref.set(runtimeRestartRequired, true);
                        yield* ctx.ops.terminalizeOpenForegroundTools(context, "failed");
                        yield* ctx.ops.finalizeTurn(context, "failed", hiddenFailure.failure, {
                          childTurnsContinue: ctx.ops.hasSurvivingBackgroundWork(context),
                          threadDisposition: hiddenFailure.threadDisposition,
                        });
                      }),
                    ),
                  ),
                  Effect.forkIn(sessionScope),
                );
                return;
              }
              if (hiddenFailure !== undefined) {
                yield* Ref.set(runtimeRestartRequired, true);
              }
              const failure =
                reportedCap ??
                hiddenFailure?.failure ??
                (context.interrupted
                  ? undefined
                  : result.stopReason === "cancelled"
                    ? flavor.unsolicitedCancelFailure?.(context.assistant.tail)
                    : ctx.ops.stopReasonFailure(result.stopReason, result.error, result._meta));
              const status =
                failure !== undefined
                  ? "failed"
                  : result.stopReason === "cancelled"
                    ? context.interrupted
                      ? "interrupted"
                      : "cancelled"
                    : "completed";
              if (ctx.cell.defersFinalizeForBackgroundWork && !context.interrupted) {
                context.promptSettled = true;
                context.promptSettledStatus = status;
                for (const [taskId, completion] of context.backgroundCommands) {
                  if (completion === null) continue;
                  yield* ctx.ops.finishRegisteredBackgroundTool({ taskId, ...completion });
                }
              }
              if (failure !== undefined) {
                yield* ctx.ops.terminalizeOpenForegroundTools(context, "failed");
                // Unlike an RPC failure, the agent survives an idle error, so its
                // background tools and subagents keep reporting to this run.
                yield* ctx.ops.finalizeTurn(context, "failed", failure, {
                  childTurnsContinue: ctx.ops.hasSurvivingBackgroundWork(context),
                  ...(hiddenFailure === undefined
                    ? {}
                    : { threadDisposition: hiddenFailure.threadDisposition }),
                });
                return;
              }
              yield* ctx.ops.reconcileSubagents(context);
              if (context.finalized) return;
              const deferredBackgroundWork =
                ctx.cell.defersFinalizeForBackgroundWork &&
                !context.interrupted &&
                ctx.ops.hasDeferredBackgroundWork(context);
              const pendingReply =
                !deferredBackgroundWork &&
                ctx.cell.defersFinalizeForBackgroundWork &&
                status === "completed" &&
                !context.interrupted &&
                flavor.hasPendingReply !== undefined
                  ? yield* flavor.hasPendingReply(context.nativeThreadId)
                  : false;
              if (context.finalized) return;
              if (deferredBackgroundWork || pendingReply) {
                yield* ctx.ops.closeTextStreams(context);
                yield* ctx.ops.schedulePostSettleHoldExpiry(context);
                if (pendingReply) {
                  context.replyOpen = true;
                  yield* ctx.cell.scheduleDeferredFinalize(context);
                }
                yield* options.testHooks?.afterPromptSettledWithBackgroundWork?.() ?? Effect.void;
                return;
              }
              if (status === "cancelled") {
                yield* ctx.ops.scheduleUnrequestedCancelFinalize(context);
                return;
              }
              yield* ctx.ops.finalizeTurn(context, status);
            }),
          )
          .pipe(Effect.asVoid),
      ),
      Effect.catchCause((cause) =>
        ctx.ops
          .runRuntimeCallbackAtGeneration(
            settle.generation,
            Effect.gen(function* () {
              rollbackOfferedAppContext();
              const error = Cause.findError(cause);
              // An agent that answered with an error may still finish tools it started,
              // never pending ones; any other failure means its process or pipe is gone.
              const agentAnswered =
                Result.isSuccess(error) && error.success._tag === "AcpRequestError";
              // An idle report can settle the turn, and count its instructions as read, first.
              if (agentAnswered && settle.promptParts !== null) {
                yield* ctx.ops.rejectOpeningInstructions(context);
              }
              if (context.finalized || superseded()) return;
              const interrupted = context.interrupted;
              const failure = Cause.squash(cause);
              // A resumed prompt stands in for an outcome failure, which always restarts.
              if (!interrupted && context.outcomeResumed) {
                yield* Ref.set(runtimeRestartRequired, true);
              }
              // Some agents reuse the auth-required code for busy refusals.
              const busyFailure =
                Result.isSuccess(error) && isBusyPromptError(error.success)
                  ? makeProviderFailure({
                      class: "provider_error",
                      code: "agent_busy",
                      message:
                        "The agent is still processing another prompt. Wait for it to finish, then retry.",
                      retryable: false,
                    })
                  : undefined;
              if (!interrupted) {
                yield* ctx.ops.terminalizeOpenForegroundTools(context, "failed", {
                  unstartedOnly: agentAnswered,
                });
              }
              yield* ctx.ops
                .finalizeTurn(
                  context,
                  interrupted ? "interrupted" : "failed",
                  (Result.isSuccess(error) && error.success._tag === "AcpRequestError"
                    ? ctx.ops.turnLimitFailure(undefined, error.success.data)
                    : undefined) ??
                    busyFailure ??
                    acpProcessFailure(failure) ??
                    flavor.promptFailure?.(failure) ??
                    makeProviderFailure({
                      cause: failure,
                      class: "provider_error",
                    }),
                )
                .pipe(
                  Effect.andThen(
                    Effect.logWarning("orchestration-v2.acp-prompt-failed", {
                      driver,
                      providerSessionId: input.providerSessionId,
                      providerThreadId: context.input.providerThread.id,
                      providerTurnId: context.providerTurnId,
                      cause,
                    }),
                  ),
                );
            }),
          )
          .pipe(Effect.asVoid),
      ),
    );
  };

  const startTurnUnlocked = Effect.fn("AcpAdapterV2.startTurn")(
    function* (turnInput: ProviderAdapter.ProviderAdapterV2TurnInput) {
      yield* ctx.ops.awaitRuntimeTeardown();
      const existing = yield* Ref.get(activeTurn);
      if (existing !== null) {
        return yield* new ProviderAdapter.ProviderAdapterProtocolError({
          driver,
          detail: `ACP provider turn ${existing.providerTurnId} is still active`,
          reason: "previous_turn_active",
        });
      }
      ctx.ops.useProviderThreadIdentity(turnInput.providerThread);
      // load/resume can invoke client methods; install the incoming policy before activation.
      ctx.cell.latestRuntimePolicy = turnInput.runtimePolicy;
      const requestedSessionId = yield* nativeThreadId(driver, turnInput.providerThread);
      yield* ctx.ops.retireRuntimeForToolRole(turnInput);
      const runtimeRestarted = yield* ctx.ops.restartRuntimeAfterTeardownIfRequired(
        turnInput.threadId,
      );
      const needsSessionActivation =
        (yield* Ref.get(activeSessionId)) !== requestedSessionId || runtimeRestarted;
      if (needsSessionActivation) {
        const activated = yield* ctx.ops.activateSession(requestedSessionId, turnInput.threadId);
        yield* Ref.set(activeSessionId, activated.sessionId);
        yield* Ref.set(loadingSessionId, null);
        yield* ctx.ops.setActiveSessionSetup(activated);
        ctx.cell.listedToolsRole = turnInput.appThread.chiefOfStaffScope ?? null;
        // A reopened session can lack a usable model list. Reactivate on the next send.
        yield* ctx.ops
          .configureSession(activated, turnInput.modelSelection, turnInput.runtimePolicy)
          .pipe(Effect.onError(() => Ref.set(activeSessionId, null)));
        yield* Ref.set(activeSelection, turnInput.modelSelection);
        yield* Ref.set(activeInteractionMode, turnInput.runtimePolicy.interactionMode);
      } else {
        const configuredSelection = yield* Ref.get(activeSelection);
        const configuredInteractionMode = yield* Ref.get(activeInteractionMode);
        // The agent may leave a policy-owned mode mid-session (`current_mode_update` or a mode
        // `config_option_update`); restore it before the next prompt. Plan mode only narrows it.
        const policyMode = yield* ctx.ops.resolvePolicySessionMode(turnInput.runtimePolicy);
        const liveModeId =
          policyMode === undefined
            ? undefined
            : (yield* ctx.cell.runtime.getModeState)?.currentModeId;
        if (
          (liveModeId !== undefined && liveModeId !== policyMode && !isAcpPlanModeId(liveModeId)) ||
          configuredSelection === null ||
          !modelSelectionsEqual(configuredSelection, turnInput.modelSelection) ||
          configuredInteractionMode !== turnInput.runtimePolicy.interactionMode ||
          (yield* Ref.get(configuredRuntimeMode)) !== turnInput.runtimePolicy.runtimeMode
        ) {
          const currentSessionSetup = yield* Ref.get(activeSessionSetup);
          if (currentSessionSetup === null) {
            return yield* new ProviderAdapter.ProviderAdapterProtocolError({
              driver,
              detail: `ACP session ${requestedSessionId} has no active setup metadata`,
            });
          }
          yield* ctx.ops.configureSession(
            currentSessionSetup,
            turnInput.modelSelection,
            turnInput.runtimePolicy,
          );
          yield* Ref.set(activeSelection, turnInput.modelSelection);
          yield* Ref.set(activeInteractionMode, turnInput.runtimePolicy.interactionMode);
        }
      }
      // Checked after activation: a loaded session advertises its own commands.
      const sessionCommandNames =
        flavor.compactViaAdvertisedCommand === true && isCompactionMessage(turnInput.message)
          ? yield* SubscriptionRef.changes(advertisedCommandNames).pipe(
              Stream.map((names) => names.get(requestedSessionId)),
              Stream.filter((names) => names !== undefined),
              Stream.runHead,
              Effect.timeoutOption(ACP_LOADED_COMMANDS_WAIT),
              Effect.map(Option.flatten),
            )
          : Option.none<ReadonlySet<string>>();
      if (
        isCompactionMessage(turnInput.message) &&
        flavor.compactViaAdvertisedCommand === true &&
        !Option.exists(sessionCommandNames, (names) => names.has("compact"))
      ) {
        return yield* new ProviderAdapter.ProviderCompactionUnsupportedError({
          driver,
          providerThreadId: turnInput.providerThread.id,
        });
      }
      yield* ctx.ops.validateModelSelection(turnInput.modelSelection);
      yield* Ref.set(lastTurnRoute, {
        threadId: turnInput.threadId,
        providerThreadId: turnInput.providerThread.id,
      });
      yield* Ref.set(suppressPostSettleMonitorPrompt, false);
      yield* Ref.set(handledBackgroundTaskIdsInActiveTurn, new Set());
      // Continuations consume existing wake traffic without re-prompting ACP.
      const isContinuationTurn =
        ctx.cell.postSettleContinuationEnabled &&
        acpIsProviderContinuationMessage(turnInput.message);
      const isAppOwnedWakeTurn = acpIsAppOwnedWakeTurn(turnInput.message);
      if (!isAppOwnedWakeTurn) {
        yield* Ref.set(midTurnUnreportedCompletedTaskIds, new Set());
      }
      const continuationWasRequested = yield* continuationPermit.withPermit(
        Effect.gen(function* () {
          const wasRequested = yield* Ref.get(continuationRequested);
          const preserveBufferedContinuation = acpTurnStartShouldPreserveContinuation({
            continuationRequested: wasRequested,
            isContinuationTurn,
            wakeBufferLength: (yield* Ref.get(wakeBuffer)).length,
          });
          if (!isContinuationTurn && !isAppOwnedWakeTurn && !preserveBufferedContinuation) {
            yield* Ref.set(wakeBuffer, []);
            yield* Ref.set(wakeReports, noWakeReports);
          }
          if (preserveBufferedContinuation) return wasRequested;
          yield* Ref.update(continuationGeneration, (value) => value + 1);
          yield* Ref.set(continuationRequested, false);
          return wasRequested;
        }),
      );
      const promptParts = isContinuationTurn
        ? null
        : yield* ctx.ops.resolvePromptParts(turnInput, requestedSessionId);
      const startedAt = yield* DateTime.now;
      const nativeTurnId = `${requestedSessionId}:turn:${turnInput.providerTurnOrdinal}`;
      const providerTurnId = ctx.ops.deriveProviderTurnId(nativeTurnId);
      const completed = yield* Deferred.make<void, never>();
      const promptWireSettled = yield* Deferred.make<void, never>();
      const promptDispatched = yield* Deferred.make<void, never>();
      const rememberedContextUsage = (yield* Ref.get(contextUsageBySessionId)).get(
        requestedSessionId,
      );
      const rememberedNativeMetadata = (yield* Ref.get(nativeMetadataBySessionId)).get(
        requestedSessionId,
      );
      const initialNativeMetadata =
        rememberedNativeMetadata === undefined
          ? (turnInput.providerThread.nativeMetadata ?? null)
          : {
              ...turnInput.providerThread.nativeMetadata,
              ...rememberedNativeMetadata,
            };
      if (initialNativeMetadata !== null) {
        yield* Ref.update(nativeMetadataBySessionId, (current) =>
          new Map(current).set(requestedSessionId, initialNativeMetadata),
        );
      }
      const context: ActiveAcpTurn = {
        input: turnInput,
        providerTurnId,
        nativeThreadId: requestedSessionId,
        nativeTurnId,
        startedAt,
        completed,
        itemOrdinals: new Map(),
        outgoingPrompt:
          (yield* Ref.get(activeSessionSetup))?.initializeResult.protocolVersion === 2
            ? promptParts?.prompt
            : undefined,
        appContextOffered:
          promptParts !== null &&
          promptParts.appContextEntries.length > 0 &&
          (yield* Ref.get(compactionMarkers)).get(requestedSessionId) ===
            promptParts.compactionMarker
            ? mergeAcpAppContext(
                (yield* Ref.get(deliveredAppContext)).get(requestedSessionId),
                promptParts.appContextEntries,
              )
            : undefined,
        appContextCommittedSequence: new Map(),
        appContextSequence: 0,
        user: { current: null, nextSegment: 0, closedNamedSegments: new Map(), tail: "" },
        assistant: { current: null, nextSegment: 0, closedNamedSegments: new Map(), tail: "" },
        reasoning: { current: null, nextSegment: 0, closedNamedSegments: new Map(), tail: "" },
        contextUsage: rememberedContextUsage ?? turnInput.providerThread.contextUsage ?? null,
        nativeMetadata: initialNativeMetadata,
        tools: new Map(),
        claimedToolResults: new Map(),
        drainedToolResultKeys: new Set(),
        blockedInputRecoveryKeys: new Set(),
        attemptedInputRecoveryKeys: new Set(),
        toolUpdatesSkipped: new Map(),
        toolStartedAt: new Map(),
        liveCommandRows: new Map(),
        heldOutput: new Map(),
        liveOutputSources: new Map(),
        subagents: new Map(),
        subagentsBySessionId: new Map(),
        pendingSubagentNotifications: new Map(),
        toolCallIdsByBackgroundTaskId: new Map(),
        backgroundCommands: new Map(),
        persistentBackgroundTaskIds: new Set(),
        awaitingBackgroundHydration: new Set(),
        pendingInjectedReport: new Set(),
        earlyInjectedReportObserved: false,
        plans: new Map(),
        interrupted: false,
        finalized: false,
        finalizedStatus: null,
        promptSettled: false,
        promptSettledStatus: null,
        workAccepted: false,
        promptWireSettled,
        promptDispatched,
        promptAdmissionAborted: yield* Deferred.make<void, never>(),
        awaitingPromptAdmission: false,
        foregroundIdle: yield* Deferred.make<void>(),
        promptSequence: 0,
        openingInstructions: promptParts?.sentInstructions,
        outcomeResumed: false,
        turnOutcomeCheck: undefined,
        promptSentAt: null,
        promptUsage: undefined,
        reportedPromptUsageSegments: 0,
        backgroundFinalizeGeneration: 0,
        replyOpen: false,
        lastProgressAt: 0,
        inactivityWatchdog: undefined,
      };
      const carryover = yield* Ref.getAndSet(carryoverSubagents, null);
      let rehydratedCarryoverSubagents: ReadonlyArray<ActiveAcpSubagent> = [];
      if (carryover !== null && carryover.sessionId === requestedSessionId) {
        rehydratedCarryoverSubagents = carryover.subagents;
        for (const subagent of carryover.subagents) {
          const nativeId = subagent.task.nativeTaskRef?.nativeId ?? null;
          if (nativeId !== null) {
            context.subagents.set(nativeId, subagent);
          }
          if (subagent.childSessionId !== null) {
            context.subagentsBySessionId.set(subagent.childSessionId, subagent);
          }
        }
      }
      yield* Ref.set(activeTurn, context);
      yield* Ref.set(stoppedRunQuarantine, false);
      const runningTurn = ctx.ops.providerTurnPayload(context, "running", null);
      yield* ctx.ops.emitProviderEvent({
        type: "provider_turn.updated",
        driver,
        threadId: turnInput.threadId,
        providerTurn: runningTurn,
      });
      const activeProviderThread: OrchestrationV2ProviderThread = {
        ...turnInput.providerThread,
        providerSessionId: input.providerSessionId,
        status: "active",
        contextUsage: context.contextUsage,
        nativeMetadata: context.nativeMetadata,
        updatedAt: startedAt,
      };
      yield* Ref.update(providerThreadByNativeSessionId, (current) =>
        new Map(current).set(requestedSessionId, activeProviderThread),
      );
      yield* ctx.ops.emitProviderEvent({
        type: "provider_thread.updated",
        driver,
        providerThread: activeProviderThread,
      });
      if (ctx.state.snapshot !== undefined)
        yield* ctx.ops.rememberSnapshotMessage({
          createdBy: turnInput.message.createdBy,
          creationSource: turnInput.message.creationSource,
          ...(turnInput.message.scheduledTaskId === undefined
            ? {}
            : { scheduledTaskId: turnInput.message.scheduledTaskId }),
          ...(turnInput.message.senderThreadId === undefined
            ? {}
            : { senderThreadId: turnInput.message.senderThreadId }),
          id: turnInput.message.messageId,
          threadId: turnInput.threadId,
          runId: turnInput.runId,
          nodeId: turnInput.rootNodeId,
          role: "user",
          text: turnInput.message.text,
          attachments: [...turnInput.message.attachments],
          streaming: false,
          createdAt: startedAt,
          updatedAt: startedAt,
        });
      const attached = ctx.cell.turnAttached;
      ctx.cell.turnAttached = yield* Deferred.make<boolean>();
      yield* Deferred.succeed(attached, true);
      // Every attach ends the deferred-terminal contract, but only the
      // queued provider continuation owns wake traffic. A user turn may
      // start before that continuation and must leave its buffer intact.
      yield* ctx.ops.projectDeferredCarryoverTerminals(rehydratedCarryoverSubagents);
      // Retain projected terminals during wake drain so monotonic guards reject replayed spawns.
      if (isContinuationTurn) {
        yield* Ref.set(continuationRequested, false);
        yield* Ref.update(wakeReports, ({ reports, offered }) => ({
          reports: new Map([...reports].filter(([key]) => !offered.has(key))),
          offered: noWakeReports.offered,
        }));
        const takeWakeBuffer = Ref.modify(wakeBuffer, (current) => {
          const next: Array<EffectAcpSchema.SessionNotification> = [];
          return [
            current.filter((notification) => notification.sessionId === requestedSessionId),
            next,
          ] as const;
        });
        const drainedWakeCount = yield* takeWakeBuffer.pipe(
          Effect.tap((drained) =>
            Effect.forEach(drained, ctx.ops.handleSessionUpdate, {
              concurrency: 1,
              discard: true,
            }),
          ),
          Effect.map((drained) => drained.length),
        );
        // A root woken after foreground idle ends on its next idle report.
        if (drainedWakeCount > 0 && ctx.cell.rootForegroundWork !== undefined) {
          yield* runtimeCallbackPermit.withPermit(
            Effect.suspend(() => {
              if (ctx.cell.rootForegroundWork === "idle")
                return ctx.ops.finalizeTurn(context, "completed");
              context.workAccepted = true;
              return Effect.void;
            }),
          );
          return;
        }
        context.promptSettled = true;
        context.promptSettledStatus = "completed";
        // The replayed reply ended before the prompt counted as settled.
        yield* ctx.ops.reconcileSubagents(context);
        if (drainedWakeCount === 0) {
          if (continuationWasRequested && ctx.cell.defersFinalizeForBackgroundWork) {
            if (ctx.ops.hasDeferredBackgroundWork(context)) {
              yield* ctx.ops.rearmDeferredFinalize(context);
            } else {
              yield* ctx.cell.scheduleDeferredFinalize(context);
            }
          } else {
            yield* ctx.ops.finalizeTurn(context, "completed");
          }
          return;
        }
        if (!context.finalized) {
          yield* ctx.ops.schedulePostSettleHoldExpiry(context);
          if (ctx.ops.hasDeferredBackgroundWork(context)) {
            yield* ctx.ops.rearmDeferredFinalize(context);
          } else {
            yield* ctx.cell.scheduleDeferredFinalize(context);
          }
        }
        return;
      }
      const checkPromptOutcome =
        flavor.watchPromptOutcome === undefined
          ? undefined
          : yield* flavor.watchPromptOutcome(requestedSessionId);
      context.turnOutcomeCheck = checkPromptOutcome;
      const promptGeneration = yield* Ref.get(runtimeCallbackGeneration);
      const promptOptions = {
        dispatched: context.promptDispatched,
        released: context.foregroundIdle,
        onUsage: (sample: AcpSidebandPromptUsage) => recordPromptUsage(context, sample),
      };
      // Builds and starts the prompt; it counts as sent, and its sequence is taken, only here.
      const dispatchPrompt = Effect.gen(function* () {
        context.promptSentAt = yield* Clock.currentTimeMillis;
        const initialAppContext =
          promptParts !== null && promptParts.appContextEntries.length > 0
            ? {
                entries: promptParts.appContextEntries,
                offered: context.appContextOffered,
                before: undefined,
                compactionMarker: promptParts.compactionMarker,
                sequence: ++context.appContextSequence,
              }
            : undefined;
        const sendPrompt = followPrompt(
          context,
          (superseded) =>
            sendPromptWhenIdle(
              context,
              () => ctx.ops.assertPolicyModePermitted(context.input.runtimePolicy),
              () => ctx.cell.runtime.prompt({ prompt: promptParts!.prompt }, promptOptions),
              superseded,
            ),
          {
            generation: promptGeneration,
            checkPromptOutcome,
            promptParts,
            appContext: initialAppContext,
          },
        );
        if (promptInactivityTimeoutMillis !== undefined) {
          context.inactivityWatchdog = yield* ctx.ops
            .watchPromptInactivity(
              context,
              promptGeneration,
              promptInactivityTimeoutMillis,
              checkPromptOutcome,
            )
            .pipe(Effect.forkIn(sessionScope));
        }
        return sendPrompt;
      });
      const admission = flavor.awaitPromptAdmission;
      if (admission === undefined) {
        yield* (yield* dispatchPrompt).pipe(Effect.forkIn(sessionScope));
        return;
      }
      context.awaitingPromptAdmission = true;
      yield* Effect.raceFirst(
        admission.pipe(Effect.as(true)),
        Deferred.await(context.promptAdmissionAborted).pipe(Effect.as(false)),
      ).pipe(
        Effect.tap(() => Effect.sync(() => void (context.awaitingPromptAdmission = false))),
        Effect.flatMap((admitted) =>
          admitted && !context.interrupted && !context.finalized
            ? dispatchPrompt.pipe(Effect.flatten)
            : ctx.ops
                .runRuntimeCallbackAtGeneration(
                  promptGeneration,
                  Effect.suspend(() =>
                    context.finalized ? Effect.void : ctx.ops.finalizeTurn(context, "interrupted"),
                  ),
                )
                .pipe(Effect.asVoid),
        ),
        Effect.forkIn(sessionScope),
      );
    },
    (effect, turnInput) =>
      effect.pipe(
        Effect.mapError(
          (cause) =>
            new ProviderAdapter.ProviderAdapterTurnStartError({
              driver,
              threadId: turnInput.threadId,
              providerThreadId: turnInput.providerThread.id,
              runId: turnInput.runId,
              cause,
              // The prompt is sent from a forked fiber, and its failures settle the turn
              // instead of reaching here, so no prompt was sent when this fails.
              ...(refusedWithSessionIntact(cause) ? { refusedBeforePrompt: true } : {}),
            }),
        ),
      ),
  );

  const startTurn = Effect.fn("AcpAdapterV2.startTurn.transition")(function* (
    turnInput: ProviderAdapter.ProviderAdapterV2TurnInput,
  ) {
    return yield* runtimeTransitionPermit.withPermit(startTurnUnlocked(turnInput));
  });

  const steerWithPrompt = Effect.fn("AcpAdapterV2.steerWithPrompt")(function* (
    turnInput: ProviderAdapter.ProviderAdapterV2SteerInput,
  ) {
    const isNativeSlashCommand = SLASH_COMMAND_PATTERN.test(turnInput.message.text.trimStart());
    const text = yield* providerMessageTextWithAttachmentPaths({
      text: turnInput.message.text,
      attachments: turnInput.message.attachments,
      resolveAttachmentPath: host.resolveAttachmentPath,
      resolveExtractedTextPath: host.resolveExtractedTextPath,
    });
    const attachmentBlocks = yield* ctx.ops.promptAttachmentBlocks(
      text,
      turnInput.message.attachments,
    );
    const [dispatched, dispatchFailed, context, fiber] = yield* runtimeTransitionPermit.withPermit(
      Effect.gen(function* () {
        const context = yield* Ref.get(activeTurn);
        if (
          context === null ||
          context.finalized ||
          context.interrupted ||
          context.providerTurnId !== turnInput.providerTurnId
        ) {
          return yield* new ProviderAdapter.ProviderAdapterProtocolError({
            driver,
            detail: `Provider turn ${turnInput.providerTurnId} is not active and cannot be steered.`,
          });
        }
        const generation = yield* Ref.get(runtimeCallbackGeneration);
        const checkPromptOutcome =
          flavor.watchPromptOutcome === undefined
            ? undefined
            : yield* flavor.watchPromptOutcome(context.nativeThreadId, context.turnOutcomeCheck);
        const dispatched = yield* Deferred.make<void, never>();
        const dispatchFailed = yield* Deferred.make<
          never,
          ProviderAdapter.ProviderAdapterProtocolError
        >();
        const steered = yield* ctx.ops.runRuntimeCallbackAtGeneration(
          generation,
          Effect.gen(function* () {
            if (context.finalized || context.interrupted) return undefined;
            const compactionMarker = (yield* Ref.get(compactionMarkers)).get(
              context.nativeThreadId,
            );
            const seenAppContext =
              context.appContextOffered ??
              (yield* Ref.get(deliveredAppContext)).get(context.nativeThreadId);
            const appContextEntries = unsentAcpAppContext(
              turnInput.appContext,
              seenAppContext,
              isNativeSlashCommand,
            );
            const appContextBefore = context.appContextOffered;
            const appContextOffered =
              appContextEntries.length === 0
                ? undefined
                : mergeAcpAppContext(seenAppContext, appContextEntries);
            const steerAppContext =
              appContextOffered === undefined
                ? undefined
                : {
                    entries: appContextEntries,
                    offered: appContextOffered,
                    before: appContextBefore,
                    compactionMarker,
                    sequence: ++context.appContextSequence,
                  };
            if (appContextOffered !== undefined) {
              context.appContextOffered = appContextOffered;
            }
            const steerPrompt: Array<EffectAcpSchema.ContentBlock> = [
              ...appContextEntries.map((entry) => ({
                type: "text" as const,
                text: ProviderAdapter.formatExternalAppContextBlock(entry),
              })),
              { type: "text", text },
              ...attachmentBlocks,
            ];
            // The steer prompt carries the turn on, also past a prompt that already settled.
            context.turnOutcomeCheck ??= checkPromptOutcome;
            const released = context.foregroundIdle;
            context.foregroundIdle = yield* Deferred.make<void>();
            if (yield* Deferred.isDone(context.promptWireSettled)) {
              context.promptWireSettled = yield* Deferred.make<void, never>();
            }
            context.promptSettled = false;
            context.promptSettledStatus = null;
            context.backgroundFinalizeGeneration += 1;
            context.promptSentAt = yield* Clock.currentTimeMillis;
            context.lastProgressAt = context.promptSentAt;
            const watchdog = context.inactivityWatchdog;
            context.inactivityWatchdog = undefined;
            if (watchdog !== undefined) {
              yield* Fiber.interrupt(watchdog).pipe(Effect.forkDetach, Effect.asVoid);
            }
            if (promptInactivityTimeoutMillis !== undefined) {
              context.inactivityWatchdog = yield* ctx.ops
                .watchPromptInactivity(
                  context,
                  generation,
                  promptInactivityTimeoutMillis,
                  checkPromptOutcome,
                )
                .pipe(Effect.forkIn(sessionScope));
            }
            const releasedForSteer = context.foregroundIdle;
            const fiber = yield* followPrompt(
              context,
              (superseded) =>
                sendPromptWhenIdle(
                  context,
                  () => ctx.ops.assertPolicyModePermitted(context.input.runtimePolicy),
                  () =>
                    ctx.cell.runtime.prompt(
                      { prompt: steerPrompt },
                      {
                        dispatched,
                        released: releasedForSteer,
                        steer: true,
                        onUsage: (sample) => recordPromptUsage(context, sample),
                      },
                    ),
                  superseded,
                ).pipe(
                  Effect.tapError((error) =>
                    error._tag === "ProviderAdapterProtocolError"
                      ? Deferred.fail(dispatchFailed, error).pipe(Effect.asVoid)
                      : Effect.void,
                  ),
                ),
              {
                generation,
                checkPromptOutcome,
                promptParts: null,
                appContext: steerAppContext,
              },
            ).pipe(Effect.forkIn(sessionScope));
            yield* Deferred.succeed(released, undefined);
            return fiber;
          }),
        );
        if (Option.isNone(steered) || steered.value === undefined) {
          return yield* new ProviderAdapter.ProviderAdapterProtocolError({
            driver,
            detail: `Provider turn ${turnInput.providerTurnId} ended before it could be steered.`,
          });
        }
        return [dispatched, dispatchFailed, context, steered.value] as const;
      }),
    );
    // The prompt can end unsent: a dead transport, a defect, or a closing session.
    const endedUnsent = Fiber.await(fiber).pipe(
      Effect.andThen(Deferred.isDone(dispatched)),
      Effect.flatMap((sent) =>
        sent
          ? Effect.void
          : Effect.fail(
              new ProviderAdapter.ProviderAdapterProtocolError({
                driver,
                detail: `Provider turn ${turnInput.providerTurnId} ended before the steer was sent.`,
              }),
            ),
      ),
    );
    yield* Effect.raceFirst(
      Effect.raceFirst(Deferred.await(dispatched), Deferred.await(dispatchFailed)),
      endedUnsent,
    );
    // A wake run sent no prompt, so its inactivity watchdog waits for this one.
    yield* Deferred.succeed(context.promptDispatched, undefined);
  });
  return { startTurn, steerWithPrompt } satisfies Pick<AcpOps, "startTurn" | "steerWithPrompt">;
}
