import * as ThreadLaunchService from "./ThreadLaunchService.ts";
import { waveSeatCommandId } from "./WaveCoordinator.ts";
import { CommandId, type RunId } from "@hobotnica/contracts";
import { latestExecutedRun } from "@hobotnica/shared/orchestrationV2ThreadError";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as RunFinalizationService from "./RunFinalizationService.ts";
import * as ResourceCleanupService from "./ResourceCleanupService.ts";
import { DispatchModeLimit } from "./DispatchModeLimit.ts";
import { ACTIVE_RUN_STATUSES, isActiveRun } from "./CommandPolicy.ts";
import type * as EffectOutbox from "./EffectOutbox.ts";
import * as ProjectionMaintenance from "./ProjectionMaintenance.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ProviderTurnControlService from "./ProviderTurnControlService.ts";
import * as ProviderTurnStartService from "./ProviderTurnStartService.ts";
import * as RuntimeRequestService from "./RuntimeRequestService.ts";
import * as ThreadTitleRegenerationService from "./ThreadTitleRegenerationService.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import { ThreadSettlementCleanup } from "./ThreadSettlementService.ts";
import * as ServerSettings from "../serverSettings.ts";
import { continueRestartedRun } from "./RestartContinuation.ts";

export const isProviderTurnControlError = Schema.is(
  ProviderTurnControlService.ProviderTurnControlError,
);

export class OrchestrationEffectExecutionError extends Schema.TaggedError<OrchestrationEffectExecutionError>()(
  "OrchestrationEffectExecutionError",
  {
    effectId: Schema.String,
    effectType: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

/**
 * Do not apply this to `provider-turn.restart`: that compound effect also runs
 * detach and start. Swallowing a start failure that happens to mention
 * "is not active" would drop the outbox item without ever starting the
 * replacement turn.
 */
export function isNonRetryableProviderTurnControlFailure(
  effectType: string,
  errorText: string,
): boolean {
  if (effectType !== "provider-turn.interrupt") {
    return false;
  }
  return (
    /is not active/i.test(errorText) ||
    /hard teardown is already in progress/i.test(errorText) ||
    /treating as already interrupted/i.test(errorText) ||
    /treating as already stopped/i.test(errorText)
  );
}

export interface OrchestrationEffectExecutorV2Shape {
  readonly execute: (
    effect: EffectOutbox.OrchestrationEffectV2,
    options?: { readonly willRetry: boolean },
  ) => Effect.Effect<void, OrchestrationEffectExecutionError>;
  readonly onExhausted?: (
    effect: EffectOutbox.OrchestrationEffectV2,
  ) => Effect.Effect<void, OrchestrationEffectExecutionError>;
  readonly onSettled?: (
    effect: EffectOutbox.OrchestrationEffectV2,
    outcome: "succeeded" | "failed",
    context: {
      readonly hasPendingRunFinalize: (runId: RunId) => Effect.Effect<boolean>;
    },
  ) => Effect.Effect<void>;
}

export class OrchestrationEffectExecutorV2 extends Context.Service<
  OrchestrationEffectExecutorV2,
  OrchestrationEffectExecutorV2Shape
>()(
  // @effect-diagnostics-next-line deterministicKeys:off -- Preserve the existing service key for callers of the EffectWorker facade.
  "hobotnica/orchestration-v2/EffectWorker/OrchestrationEffectExecutorV2",
) {}

export const layerExecutor: Layer.Layer<
  OrchestrationEffectExecutorV2,
  never,
  | ProviderSessionManager.ProviderSessionManagerV2
  | RunFinalizationService.RunFinalizationService
  | ProviderTurnControlService.ProviderTurnControlServiceV2
  | ProviderTurnStartService.ProviderTurnStartServiceV2
  | RuntimeRequestService.RuntimeRequestServiceV2
  | ThreadTitleRegenerationService.ThreadTitleRegenerationService
  | ThreadManagementService.ThreadManagementService
  | ProjectionStore.ProjectionStoreV2
  | ProjectionMaintenance.ProjectionMaintenanceV2
  | ServerSettings.ServerSettingsService
> = Layer.effect(
  OrchestrationEffectExecutorV2,
  Effect.gen(function* () {
    const scope = yield* Effect.scope;
    const runFinalization = yield* RunFinalizationService.RunFinalizationService;
    const resourceCleanup = yield* ResourceCleanupService.ResourceCleanupService;
    const providerSessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
    const providerTurnControl = yield* ProviderTurnControlService.ProviderTurnControlServiceV2;
    const providerTurnStart = yield* ProviderTurnStartService.ProviderTurnStartServiceV2;
    const runtimeRequests = yield* RuntimeRequestService.RuntimeRequestServiceV2;
    const threadTitleRegeneration =
      yield* ThreadTitleRegenerationService.ThreadTitleRegenerationService;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
    const projectionMaintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
    const settings = yield* ServerSettings.ServerSettingsService;
    const settlementCleanup = yield* Effect.serviceOption(ThreadSettlementCleanup);
    const threadLaunch = yield* Effect.serviceOption(ThreadLaunchService.ThreadLaunchService);
    const startRun = (
      effect: EffectOutbox.OrchestrationEffectV2,
      runId: RunId,
      willRetry: boolean,
    ) =>
      providerTurnStart.start({ threadId: effect.threadId, runId, willRetry }).pipe(
        Effect.catchCauseIf(
          (cause) => !willRetry && !Cause.hasInterruptsOnly(cause),
          (cause) =>
            Effect.logWarning(
              "Last run start attempt failed",
              { effectId: effect.id, effectType: effect.request.type, runId },
              cause,
            ).pipe(
              Effect.andThen(
                Effect.suspend(() => {
                  const failure = Option.getOrUndefined(Cause.findErrorOption(cause));
                  // A failed read cannot identify the attempt. Keep retry ownership
                  // rather than settling whichever attempt happens to be current.
                  if (
                    !ProviderTurnStartService.isProviderTurnStartError(failure) ||
                    failure.attemptId === undefined ||
                    failure.rootNodeId === undefined
                  ) {
                    return Effect.failCause(cause);
                  }
                  return providerTurnStart.failStartingRun({
                    threadId: effect.threadId,
                    runId,
                    attemptId: failure.attemptId,
                    rootNodeId: failure.rootNodeId,
                  });
                }),
              ),
            ),
        ),
      );
    const interruptRestart = Effect.fn("OrchestrationEffectExecutorV2.interruptRestart")(
      function* (
        effect: EffectOutbox.OrchestrationEffectV2,
        request: Extract<
          EffectOutbox.OrchestrationEffectRequestV2,
          { type: "provider-turn.interrupt" }
        >,
      ) {
        const restart = request.restart;
        if (restart === undefined) return;
        const target = {
          threadId: effect.threadId,
          providerThreadId: request.providerThreadId,
          providerTurnId: request.providerTurnId,
        };
        const settle = threads.dispatch({
          ...target,
          type: "thread.background-work.settle",
          commandId: CommandId.make(`${effect.id}:background-work-settled`),
        });
        const run = yield* projectionStore.getRun(effect.threadId, restart.runId);
        if (run?.status !== "starting" || run.activeAttemptId !== restart.attemptId) return;
        const interrupt = providerTurnControl.interruptAndAwaitTerminal({
          ...target,
          providerSessionId: request.providerSessionId,
          interruptedAttemptId: restart.interruptedAttemptId,
          ...(restart.replacementProviderSessionId === undefined
            ? {}
            : {
                replacementProviderSessionId: restart.replacementProviderSessionId,
              }),
          requestRuntimeRestart: true,
        });
        const stopped = yield* Effect.result(interrupt);
        if (stopped._tag === "Success") {
          yield* settle;
          return;
        }
        const flagged = yield* threads.dispatch({
          ...target,
          type: "thread.interrupt.unresponsive",
          commandId: CommandId.make(`${effect.id}:unresponsive`),
        });
        if (stopped.failure.turnEnded || (flagged.storedEvents.length === 0 && !flagged.replayed))
          return;
        const settleLate = Effect.gen(function* () {
          const latest = yield* projectionStore.getRun(effect.threadId, restart.runId);
          if (latest?.status !== "starting" || latest.activeAttemptId !== restart.attemptId) return;
          // A late root acknowledgement still needs the same background cleanup.
          yield* interrupt;
          yield* settle;
        });
        // Superseded turns no longer finalize their run. Watch for a late acknowledgement
        // without blocking this thread's outbox, including Force stop and queued work.
        const current = yield* projectionStore.getProviderControlContext(effect.threadId, target);
        if (
          current.providerTurn === undefined ||
          current.providerTurn.runAttemptId !== restart.interruptedAttemptId
        )
          return;
        if (
          current.providerTurn.status !== "running" &&
          current.providerTurn.status !== "pending"
        ) {
          yield* settleLate;
          return;
        }
        yield* threads
          .streamStoredEventsFrom({
            threadId: effect.threadId,
            afterSequence: flagged.sequence,
          })
          .pipe(
            Stream.filter(
              ({ event }) =>
                (event.type === "provider-turn.updated" &&
                  event.payload.id === target.providerTurnId &&
                  event.payload.status !== "running" &&
                  event.payload.status !== "pending") ||
                (event.type === "run.updated" &&
                  event.payload.id === restart.runId &&
                  (event.payload.activeAttemptId !== restart.attemptId ||
                    event.payload.status !== "starting")),
            ),
            Stream.runHead,
            Effect.flatMap((next) =>
              Option.isSome(next) && next.value.event.type === "provider-turn.updated"
                ? settleLate
                : Effect.void,
            ),
            Effect.catchCauseIf(
              (cause) => !Cause.hasInterruptsOnly(cause),
              (cause) =>
                Effect.logWarning("Failed to settle late restart Stop", {
                  cause,
                  ...target,
                }),
            ),
            Effect.forkIn(scope),
          );
      },
      (execution, effect) =>
        execution.pipe(
          Effect.mapError(
            (cause) =>
              new OrchestrationEffectExecutionError({
                effectId: effect.id,
                effectType: effect.request.type,
                cause,
              }),
          ),
        ),
    );
    return OrchestrationEffectExecutorV2.of({
      onExhausted: Effect.fn("OrchestrationEffectExecutorV2.onExhausted")(function* (effect) {
        if (effect.request.type !== "wave.member.launch") return;
        const { waveId, seatIndex } = effect.request;
        yield* threads
          .dispatch({
            type: "wave.member.launch",
            commandId: CommandId.make(`${waveSeatCommandId(waveId, seatIndex)}:failed`),
            parentThreadId: effect.threadId,
            waveId,
            seatIndex,
            launchFailed: true,
          })
          .pipe(
            Effect.mapError(
              (cause) =>
                new OrchestrationEffectExecutionError({
                  effectId: effect.id,
                  effectType: effect.request.type,
                  cause,
                }),
            ),
          );
      }),
      execute: Effect.fn("OrchestrationEffectExecutorV2.execute")(function (effect, options) {
        const willRetry = options?.willRetry ?? false;
        switch (effect.request.type) {
          case "wave.member.launch": {
            const { waveId, seatIndex } = effect.request;
            return threads
              .dispatch({
                type: "wave.member.launch",
                commandId: waveSeatCommandId(waveId, seatIndex),
                parentThreadId: effect.threadId,
                waveId,
                seatIndex,
                finalAttempt: !willRetry,
              })
              .pipe(
                Effect.asVoid,
                Effect.mapError(
                  (cause) =>
                    new OrchestrationEffectExecutionError({
                      effectId: effect.id,
                      effectType: effect.request.type,
                      cause,
                    }),
                ),
              );
          }
          case "wave.member.prepare":
          case "run.workspace.prepare": {
            if (Option.isNone(threadLaunch)) {
              return Effect.fail(
                new OrchestrationEffectExecutionError({
                  effectId: effect.id,
                  effectType: effect.request.type,
                  cause: "Workspace preparation service is unavailable.",
                }),
              );
            }
            return threadLaunch.value
              .prepareDurableRun({
                commandId: effect.commandId,
                threadId: effect.threadId,
                runId: effect.request.runId,
              })
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new OrchestrationEffectExecutionError({
                      effectId: effect.id,
                      effectType: effect.request.type,
                      cause,
                    }),
                ),
              );
          }
          case "provider-runtime.continue": {
            const sourceRunId = effect.request.sourceRunId;
            return continueRestartedRun({
              threadId: effect.threadId,
              sourceRunId,
              ...(effect.request.processLossCount === undefined
                ? {}
                : { processLossCount: effect.request.processLossCount }),
              ...(effect.request.cause === undefined ? {} : { cause: effect.request.cause }),
            }).pipe(
              Effect.provideService(ThreadManagementService.ThreadManagementService, threads),
              Effect.provideService(ServerSettings.ServerSettingsService, settings),
              Effect.tapError(() =>
                willRetry
                  ? Effect.void
                  : threads.recoverDelegatedTask(effect.threadId, { sourceRunId }),
              ),
              Effect.mapError(
                (cause) =>
                  new OrchestrationEffectExecutionError({
                    effectId: effect.id,
                    effectType: effect.request.type,
                    cause,
                  }),
              ),
            );
          }
          case "provider-session.detach":
            return providerSessions
              .detach({
                providerSessionId: effect.request.providerSessionId,
                threadId: effect.threadId,
                ...(effect.request.detail === undefined ? {} : { detail: effect.request.detail }),
                ...(effect.request.revokeMcpCredential === undefined
                  ? {}
                  : { revokeMcpCredential: effect.request.revokeMcpCredential }),
              })
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new OrchestrationEffectExecutionError({
                      effectId: effect.id,
                      effectType: effect.request.type,
                      cause,
                    }),
                ),
              );
          case "provider-session.apply-model-selection":
            return providerTurnControl
              .applyModelSelection({
                threadId: effect.threadId,
                providerSessionId: effect.request.providerSessionId,
                providerThreadId: effect.request.providerThreadId,
                modelSelection: effect.request.modelSelection,
              })
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new OrchestrationEffectExecutionError({
                      effectId: effect.id,
                      effectType: effect.request.type,
                      cause,
                    }),
                ),
              );
          case "provider-session.apply-thread-title":
            return providerTurnControl
              .applyThreadTitle({ threadId: effect.threadId, title: effect.request.title })
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new OrchestrationEffectExecutionError({
                      effectId: effect.id,
                      effectType: effect.request.type,
                      cause,
                    }),
                ),
              );
          case "provider-turn.start":
            return startRun(effect, effect.request.runId, willRetry).pipe(
              Effect.mapError(
                (cause) =>
                  new OrchestrationEffectExecutionError({
                    effectId: effect.id,
                    effectType: effect.request.type,
                    cause,
                  }),
              ),
            );
          case "provider-turn.interrupt": {
            const request = effect.request;
            if (request.restart !== undefined) return interruptRestart(effect, request);
            return providerTurnControl
              .interrupt({
                threadId: effect.threadId,
                providerSessionId: request.providerSessionId,
                providerThreadId: request.providerThreadId,
                providerTurnId: request.providerTurnId,
                ...(request.subagent === undefined
                  ? {}
                  : {
                      subagent: {
                        ...request.subagent,
                        requestedAt: DateTime.makeUnsafe(effect.createdAt),
                      },
                    }),
              })
              .pipe(
                Effect.tapError((cause) =>
                  request.subagent === undefined
                    ? Effect.void
                    : Effect.logWarning("orchestration-v2.subagent-stop-failed", {
                        effectId: effect.id,
                        cause,
                      }),
                ),
                Effect.map((outcome) => ({ unresponsive: false, outcome }) as const),
                // Settling here would end the run while the agent may still be running; the
                // user decides with Force stop instead.
                Effect.catchIf(
                  (cause) => request.subagent === undefined && cause.unresponsive === true,
                  () => Effect.succeed({ unresponsive: true, outcome: undefined } as const),
                ),
                Effect.catchIf(
                  (cause) =>
                    request.subagent === undefined &&
                    isNonRetryableProviderTurnControlFailure(
                      request.type,
                      Cause.pretty(Cause.fail(cause)),
                    ),
                  () => Effect.succeed({ unresponsive: false, outcome: undefined } as const),
                ),
                Effect.andThen(({ unresponsive, outcome }) =>
                  unresponsive
                    ? threads.dispatch({
                        type: "thread.interrupt.unresponsive",
                        commandId: CommandId.make(`${effect.id}:unresponsive`),
                        threadId: effect.threadId,
                        providerThreadId: request.providerThreadId,
                        providerTurnId: request.providerTurnId,
                      })
                    : request.subagent !== undefined && outcome === undefined
                      ? Effect.void
                      : threads.dispatch({
                          type: "thread.background-work.settle",
                          commandId: CommandId.make(`${effect.id}:background-work-settled`),
                          ...(request.subagent === undefined || outcome === undefined
                            ? {}
                            : {
                                subagent: {
                                  id: request.subagent.id,
                                  stoppedAt: DateTime.makeUnsafe(effect.createdAt),
                                  outcome,
                                },
                              }),
                          threadId: effect.threadId,
                          providerThreadId: request.providerThreadId,
                          providerTurnId: request.providerTurnId,
                        }),
                ),
                Effect.mapError(
                  (cause) =>
                    new OrchestrationEffectExecutionError({
                      effectId: effect.id,
                      effectType: request.type,
                      cause,
                    }),
                ),
              );
          }
          case "provider-turn.steer": {
            const request = effect.request;
            const readMessage = () =>
              threads
                .getThreadRecords(effect.threadId, ["messages"], {
                  messageIds: [request.messageId],
                })
                .pipe(
                  Effect.map(({ messages }) =>
                    messages.find((row) => row.id === request.messageId),
                  ),
                );
            return providerTurnControl
              .steer({
                threadId: effect.threadId,
                providerSessionId: request.providerSessionId,
                providerThreadId: request.providerThreadId,
                providerTurnId: request.providerTurnId,
                messageId: request.messageId,
                ...(request.modelSelection === undefined
                  ? {}
                  : { modelSelection: request.modelSelection }),
              })
              .pipe(
                Effect.tap(() =>
                  Effect.gen(function* () {
                    const message = yield* readMessage();
                    if (message?.delegatedCompletion === undefined) return;
                    yield* threads.dispatch({
                      type: "notification.delivery.accept",
                      commandId: CommandId.make(`command:mailbox-accepted:${effect.id}`),
                      threadId: effect.threadId,
                      messageId: message.id,
                    });
                  }),
                ),
                Effect.catch((error) =>
                  Effect.gen(function* () {
                    if (
                      !isProviderTurnControlError(error) ||
                      (!error.turnCompleted && !error.steerDeclined && !error.stalePullRequestWatch)
                    ) {
                      return yield* error;
                    }
                    const message = yield* readMessage();
                    if (message?.runId == null) return yield* error;
                    const run = yield* projectionStore.getRun(effect.threadId, message.runId);
                    if (run === undefined) return yield* error;
                    // Notifications must be queued messages.
                    const queued =
                      message.delegatedCompletion !== undefined ||
                      message.notification !== undefined ||
                      error.steerDeclined === true;
                    // Reuse message ids and receipts so retries cannot duplicate messages or follow-ups.
                    yield* threads
                      .dispatch({
                        type: "message.dispatch",
                        commandId: CommandId.make(`command:steer-follow-up:${effect.id}`),
                        threadId: effect.threadId,
                        messageId: message.id,
                        ...(error.steerDeclined ? { steerFollowUpOfRunId: run.id } : {}),
                        ...(request.steerFollowUpAfterRunOrdinal !== undefined
                          ? {
                              steerFollowUpAfterRunOrdinal: request.steerFollowUpAfterRunOrdinal,
                            }
                          : error.stalePullRequestWatch
                            ? { steerFollowUpAfterRunOrdinal: run.ordinal }
                            : {}),
                        text: message.text,
                        ...(message.suppressedRosterIds === undefined
                          ? {}
                          : { suppressedRosterIds: message.suppressedRosterIds }),
                        ...(message.context ? { context: message.context } : {}),
                        attachments: message.attachments,
                        ...(error.steerDeclined && request.modelSelection !== undefined
                          ? { modelSelection: request.modelSelection }
                          : message.delegatedCompletion === undefined
                            ? {}
                            : { modelSelection: run.modelSelection }),
                        dispatchMode: {
                          type: queued ? "queue_after_active" : "start_immediately",
                        },
                        createdBy: message.createdBy,
                        creationSource: message.creationSource,
                        ...(message.delegatedCompletion === undefined
                          ? {}
                          : { delegatedCompletion: message.delegatedCompletion }),
                        ...(message.notification === undefined
                          ? {}
                          : { notification: message.notification }),
                        ...(message.scheduledTaskId === undefined
                          ? {}
                          : { scheduledTaskId: message.scheduledTaskId }),
                        ...(message.senderThreadId === undefined
                          ? {}
                          : { senderThreadId: message.senderThreadId }),
                        ...(message.linkedSender === undefined
                          ? {}
                          : { linkedSender: message.linkedSender }),
                      })
                      .pipe(
                        // A disabled instance cannot retry this completed turn; its result stands.
                        Effect.catchTags({
                          ThreadManagementProviderInstanceDisabledError: (disabledError) =>
                            Effect.logInfo(
                              "orchestration-v2.effect-worker.steer-follow-up-disabled",
                              {
                                threadId: effect.threadId,
                                messageId: message.id,
                                projectId: disabledError.projectId,
                                instanceId: disabledError.instanceId,
                              },
                            ),
                        }),
                      );
                  }),
                ),
                Effect.mapError(
                  (cause) =>
                    new OrchestrationEffectExecutionError({
                      effectId: effect.id,
                      effectType: request.type,
                      cause,
                    }),
                ),
              );
          }
          case "provider-turn.restart": {
            const request = effect.request;
            return providerTurnControl
              .interruptAndAwaitTerminal({
                threadId: effect.threadId,
                providerSessionId: effect.request.providerSessionId,
                providerThreadId: effect.request.providerThreadId,
                providerTurnId: effect.request.providerTurnId,
                interruptedAttemptId: effect.request.interruptedAttemptId,
                ...(effect.request.sessionTransition?.type === "replace"
                  ? {
                      replacementProviderSessionId:
                        effect.request.sessionTransition.replacementProviderSessionId,
                    }
                  : {}),
              })
              .pipe(
                Effect.catch((error) =>
                  Effect.gen(function* () {
                    if (!willRetry && error.unresponsive === true) {
                      const run = yield* projectionStore.getRun(effect.threadId, request.runId);
                      if (
                        run?.status === "starting" &&
                        run.rootNodeId !== null &&
                        run.activeAttemptId !== null &&
                        run.activeAttemptId !== request.interruptedAttemptId
                      ) {
                        yield* providerTurnStart.failStartingRun({
                          threadId: effect.threadId,
                          runId: run.id,
                          attemptId: run.activeAttemptId,
                          rootNodeId: run.rootNodeId,
                        });
                      }
                    }
                    return yield* error;
                  }),
                ),
                Effect.andThen(
                  effect.request.sessionTransition?.type === "replace"
                    ? providerSessions.detach({
                        providerSessionId: effect.request.providerSessionId,
                        threadId: effect.threadId,
                        detail: "Selection change requires a provider session restart.",
                      })
                    : effect.request.sessionTransition?.type === "detach"
                      ? providerSessions.detach({
                          providerSessionId: effect.request.providerSessionId,
                          threadId: effect.threadId,
                          detail: "Provider thread handoff replaced this session binding.",
                        })
                      : Effect.void,
                ),
                Effect.andThen(
                  // Failed interruption or detach must not report the old process stopped.
                  startRun(effect, effect.request.runId, willRetry),
                ),
                Effect.mapError(
                  (cause) =>
                    new OrchestrationEffectExecutionError({
                      effectId: effect.id,
                      effectType: effect.request.type,
                      cause,
                    }),
                ),
              );
          }
          case "thread.settle-cleanup": {
            const { settledAtMs, scriptClaimed } = effect.request;
            const { id: effectId, leaseOwner: workerId, threadId } = effect;
            if (scriptClaimed === true) {
              return Effect.logWarning(
                "Settle script launch skipped after an interrupted claim with an uncertain outcome",
                { threadId, effectId, settledAtMs },
              );
            }
            if (Option.isNone(settlementCleanup) || workerId === null) {
              return Effect.fail(
                new OrchestrationEffectExecutionError({
                  effectId,
                  effectType: effect.request.type,
                  cause: "Settlement cleanup requires a configured handler and an active lease.",
                }),
              );
            }
            return settlementCleanup.value
              .cleanUpSettledThread({ threadId, settledAtMs, effectId, workerId })
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new OrchestrationEffectExecutionError({
                      effectId,
                      effectType: effect.request.type,
                      cause,
                    }),
                ),
              );
          }
          case "runtime-request.respond": {
            const requestId = effect.request.requestId;
            return runtimeRequests
              .respond({
                threadId: effect.threadId,
                providerSessionId: effect.request.providerSessionId,
                requestId: effect.request.requestId,
                ...(effect.request.decision === undefined
                  ? {}
                  : { decision: effect.request.decision }),
                ...(effect.request.feedback === undefined
                  ? {}
                  : { feedback: effect.request.feedback }),
                ...(effect.request.answers === undefined
                  ? {}
                  : { answers: effect.request.answers }),
                ...(effect.request.attachmentsByQuestionId === undefined
                  ? {}
                  : { attachmentsByQuestionId: effect.request.attachmentsByQuestionId }),
              })
              .pipe(
                Effect.tapCause((cause) =>
                  willRetry || Cause.hasInterruptsOnly(cause)
                    ? Effect.void
                    : threads
                        .dispatch({
                          type: "runtime-request.delivery.fail",
                          commandId: CommandId.make(`${effect.commandId}:delivery-failed`),
                          threadId: effect.threadId,
                          requestId,
                        })
                        .pipe(
                          Effect.catchCause((recordCause) =>
                            Effect.logWarning("Failed to record answer delivery failure", {
                              effectId: effect.id,
                              cause: recordCause,
                            }),
                          ),
                        ),
                ),
                Effect.mapError(
                  (cause) =>
                    new OrchestrationEffectExecutionError({
                      effectId: effect.id,
                      effectType: effect.request.type,
                      cause,
                    }),
                ),
              );
          }
          case "run.finalize":
            return runFinalization
              .finalize({
                threadId: effect.threadId,
                runId: effect.request.runId,
                scopeId: effect.request.scopeId,
              })
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new OrchestrationEffectExecutionError({
                      effectId: effect.id,
                      effectType: effect.request.type,
                      cause,
                    }),
                ),
              );
          case "run.finalize.recheck":
            return threads
              .recoverDelegatedTask(effect.threadId, {
                completedRunId: effect.request.runId,
              })
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new OrchestrationEffectExecutionError({
                      effectId: effect.id,
                      effectType: effect.request.type,
                      cause,
                    }),
                ),
              );
          case "preview.cleanup":
            return resourceCleanup.cleanupPreviews(effect.threadId).pipe(
              Effect.mapError(
                (cause) =>
                  new OrchestrationEffectExecutionError({
                    effectId: effect.id,
                    effectType: effect.request.type,
                    cause,
                  }),
              ),
            );
          case "attachment.cleanup": {
            const request = effect.request;
            return Effect.gen(function* () {
              // Another message or answer may share the file, or a stale queued edit may restore it.
              const referenced = new Set(
                request.skipReferenced
                  ? yield* projectionStore.getThreadAttachmentIds(effect.threadId, {
                      includeShownByLiveFork: true,
                    })
                  : [],
              );
              yield* resourceCleanup.cleanupAttachments(
                request.attachmentIds.filter((id) => !referenced.has(id)),
              );
            }).pipe(
              (cleanup) => ResourceCleanupService.withAttachmentLock(effect.threadId, cleanup),
              Effect.mapError(
                (cause) =>
                  new OrchestrationEffectExecutionError({
                    effectId: effect.id,
                    effectType: effect.request.type,
                    cause,
                  }),
              ),
            );
          }
          case "thread-content.purge":
            return projectionMaintenance.purgeDeletedThread(effect.threadId).pipe(
              Effect.asVoid,
              Effect.mapError(
                (cause) =>
                  new OrchestrationEffectExecutionError({
                    effectId: effect.id,
                    effectType: effect.request.type,
                    cause,
                  }),
              ),
            );
          case "thread-title.generate":
            return threadTitleRegeneration
              .execute({
                threadId: effect.threadId,
                requestId: effect.commandId,
                kind: effect.request.kind,
              })
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new OrchestrationEffectExecutionError({
                      effectId: effect.id,
                      effectType: effect.request.type,
                      cause,
                    }),
                ),
              );
          case "delegated-tasks.stop":
            return threads
              .stopDelegatedTasks({
                threadId: effect.threadId,
                commandId: effect.commandId,
                reason: effect.request.reason,
                waveId: effect.request.waveId,
                ownerRunIds: effect.request.ownerRunIds,
              })
              .pipe(
                Effect.provideService(DispatchModeLimit, effect.request.modeLimit),
                Effect.mapError(
                  (cause) =>
                    new OrchestrationEffectExecutionError({
                      effectId: effect.id,
                      effectType: effect.request.type,
                      cause,
                    }),
                ),
              );
        }
      }),
      onSettled: Effect.fn("OrchestrationEffectExecutorV2.onSettled")(
        function* (effect, _outcome, context) {
          const request = effect.request;
          if (request.type !== "provider-turn.steer") return;
          yield* Effect.gen(function* () {
            const { runs } = yield* projectionStore.getThreadRecords(effect.threadId, ["runs"], {
              runStatuses: ACTIVE_RUN_STATUSES,
              includeLatestExecutedRun: true,
            });
            if (runs.some(isActiveRun)) return;
            const latestRun = latestExecutedRun(runs);
            if (latestRun === null) return;
            if (yield* context.hasPendingRunFinalize(latestRun.id)) return;
            yield* threads.recoverDelegatedTask(effect.threadId, { completedRunId: latestRun.id });
          }).pipe(
            Effect.catch((error) =>
              Effect.logWarning("Failed to recheck queue after effect settlement", {
                effectId: effect.id,
                threadId: effect.threadId,
                error,
              }),
            ),
            Effect.catchDefect((defect) =>
              Effect.logWarning("Failed to recheck queue after effect settlement", {
                effectId: effect.id,
                threadId: effect.threadId,
                defect,
              }),
            ),
          );
        },
      ),
    });
  }),
);
