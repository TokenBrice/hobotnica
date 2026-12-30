import * as ThreadLaunchService from "./ThreadLaunchService.ts";
import { waveSeatCommandId } from "./WaveCoordinator.ts";
import { CommandId, type RunId } from "@hobotnica/contracts";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import { latestExecutedRun } from "@hobotnica/shared/orchestrationV2ThreadError";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Metric from "effect/Metric";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import {
  increment,
  metricAttributes,
  orchestrationEffectClaimsTotal,
  orchestrationEffectQueueWait,
} from "../observability/Metrics.ts";
import * as RunFinalizationService from "./RunFinalizationService.ts";
import * as ResourceCleanupService from "./ResourceCleanupService.ts";
import { DispatchModeLimit } from "./DispatchModeLimit.ts";
import { ACTIVE_RUN_STATUSES, isActiveRun } from "./CommandPolicy.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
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

const isProviderTurnControlError = Schema.is(ProviderTurnControlService.ProviderTurnControlError);

export class OrchestrationEffectExecutionError extends Schema.TaggedError<OrchestrationEffectExecutionError>()(
  "OrchestrationEffectExecutionError",
  {
    effectId: Schema.String,
    effectType: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

const isOrchestrationEffectExecutionError = Schema.is(OrchestrationEffectExecutionError);

/**
 * Do not apply this to `provider-turn.restart`: that compound effect also runs
 * detach and start. Swallowing a start failure that happens to mention
 * "is not active" would drop the outbox item without ever starting the
 * replacement turn.
 */
function isNonRetryableProviderTurnControlFailure(effectType: string, errorText: string): boolean {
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

// Keep an owner for starting runs when persistence or restart cleanup fails.
const ownsStartingRun = (effectType: EffectOutbox.OrchestrationEffectV2["request"]["type"]) =>
  effectType === "provider-turn.start" || effectType === "provider-turn.restart";

const cannotSettleRun = (cause: Cause.Cause<unknown>) =>
  Cause.findErrorOption(cause).pipe(
    Option.exists(
      (error) =>
        isOrchestrationEffectExecutionError(error) &&
        ProviderTurnStartService.isProviderTurnStartRunStateMissingError(error.cause),
    ),
  );

const isTerminalSteerControlFailure = (cause: Cause.Cause<unknown>) =>
  Cause.findErrorOption(cause).pipe(
    Option.exists(
      (error) =>
        isOrchestrationEffectExecutionError(error) &&
        isProviderTurnControlError(error.cause) &&
        error.cause.turnEnded === true,
    ),
  );

const isRestartInterruptTimeout = (cause: Cause.Cause<unknown>) =>
  Cause.findErrorOption(cause).pipe(
    Option.exists(
      (error) =>
        isOrchestrationEffectExecutionError(error) &&
        isProviderTurnControlError(error.cause) &&
        error.cause.operation === "restart" &&
        error.cause.unresponsive === true,
    ),
  );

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
>()("hobotnica/orchestration-v2/EffectWorker/OrchestrationEffectExecutorV2") {}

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

// A running effect blocks later work on its thread and its lease is never reclaimed in-process,
// so a stop that hangs must give up and fall through to the normal retry/fail path.
const DELEGATED_TASKS_STOP_TIMEOUT = Duration.seconds(30);

const boundExecution =
  (effect: EffectOutbox.OrchestrationEffectV2) =>
  (execution: Effect.Effect<void, OrchestrationEffectExecutionError>) =>
    effect.request.type === "delegated-tasks.stop"
      ? execution.pipe(
          Effect.timeoutOrElse({
            duration: DELEGATED_TASKS_STOP_TIMEOUT,
            orElse: () =>
              Effect.fail(
                new OrchestrationEffectExecutionError({
                  effectId: effect.id,
                  effectType: effect.request.type,
                  cause: `Timed out after ${Duration.format(DELEGATED_TASKS_STOP_TIMEOUT)}.`,
                }),
              ),
          }),
        )
      : execution;

export class OrchestrationEffectWorkerError extends Schema.TaggedError<OrchestrationEffectWorkerError>()(
  "OrchestrationEffectWorkerError",
  {
    operation: Schema.String,
    effectId: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {}

const isOrchestrationEffectWorkerError = Schema.is(OrchestrationEffectWorkerError);

// Only the claiming worker settles its row, and a running row blocks every later effect on its
// thread until the server restarts. onError masks interruption, so retries must restore it.
const retrySettlement = Effect.fn("EffectWorker.retrySettlement")(function* <A>(
  settlement: Effect.Effect<A, EffectOutbox.EffectOutboxError>,
) {
  let nextWarning = yield* DateTime.now;
  return yield* settlement.pipe(
    Effect.catchCauseIf(
      (cause) => !Cause.hasInterruptsOnly(cause),
      (cause) =>
        Effect.gen(function* () {
          const now = yield* DateTime.now;
          if (DateTime.isGreaterThanOrEqualTo(now, nextWarning)) {
            yield* Effect.logWarning("Retrying orchestration effect settlement", { cause });
            nextWarning = DateTime.add(now, { minutes: 10 });
          }
          return yield* Effect.fail(cause);
        }),
    ),
    Effect.retry(
      Schedule.exponential("100 millis").pipe(
        Schedule.modifyDelay(({ duration }) =>
          Effect.succeed(Duration.min(duration, Duration.seconds(30))),
        ),
      ),
    ),
  );
}, Effect.interruptible);

type RunOnceOptions = Omit<
  Parameters<EffectOutbox.EffectOutboxV2Shape["claimNext"]>[0],
  "workerId"
> & {
  readonly onTitleClaimed?: Effect.Effect<unknown>;
};

export interface OrchestrationEffectWorkerV2Shape {
  readonly awaitWork: Effect.Effect<void>;
  readonly runOnce: (
    input?: Omit<RunOnceOptions, "excludeRestartContinuations">,
  ) => Effect.Effect<boolean, OrchestrationEffectWorkerError>;
  readonly nextClaimableAt: (input?: {
    readonly maxRunningTitleGenerations?: number;
  }) => Effect.Effect<Option.Option<DateTime.Utc>, OrchestrationEffectWorkerError>;
  readonly drain: (maxEffects?: number) => Effect.Effect<number, OrchestrationEffectWorkerError>;
}

export class OrchestrationEffectWorkerV2 extends Context.Service<
  OrchestrationEffectWorkerV2,
  OrchestrationEffectWorkerV2Shape
>()("hobotnica/orchestration-v2/EffectWorker/OrchestrationEffectWorkerV2") {}

export interface OrchestrationEffectWorkerOptions {
  readonly workerId?: string;
  readonly maxAttempts?: number;
}

export const layerWithOptions = (
  options: OrchestrationEffectWorkerOptions = {},
): Layer.Layer<
  OrchestrationEffectWorkerV2,
  never,
  EffectOutbox.EffectOutboxV2 | OrchestrationEffectExecutorV2
> =>
  Layer.effect(
    OrchestrationEffectWorkerV2,
    Effect.gen(function* () {
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const executor = yield* OrchestrationEffectExecutorV2;
      const workerId = options.workerId ?? `orchestration-v2:${yield* HostProcess.ProcessId}`;
      const maxAttempts = Math.max(1, options.maxAttempts ?? 5);
      const hasPendingRunFinalize = (runId: RunId) =>
        outbox.get(`effect:run.finalize:${runId}`).pipe(
          Effect.map(
            Option.match({
              onNone: () => false,
              onSome: (row) => row.status === "pending" || row.status === "running",
            }),
          ),
          Effect.orElseSucceed(() => false),
        );
      const notifySettled = (
        effect: EffectOutbox.OrchestrationEffectV2,
        outcome: "succeeded" | "failed",
      ) => executor.onSettled?.(effect, outcome, { hasPendingRunFinalize }) ?? Effect.void;
      const wasCancelled = (effectId: string) =>
        outbox.get(effectId).pipe(
          Effect.map(
            Option.match({
              onNone: () => false,
              onSome: (effect) => effect.status === "cancelled",
            }),
          ),
        );
      const requeueClaim = (
        effect: EffectOutbox.OrchestrationEffectV2,
        cause: Cause.Cause<unknown>,
      ) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.void
          : outbox
              .retry({
                effectId: effect.id,
                workerId,
                error: `Worker failed before settling the claimed effect: ${Cause.pretty(cause)}`,
                delayMs: 0,
              })
              .pipe(
                retrySettlement,
                Effect.flatMap((requeued) =>
                  requeued
                    ? Effect.logWarning("Requeued effect after unexpected worker failure", {
                        effectId: effect.id,
                        effectType: effect.request.type,
                      })
                    : Effect.logWarning("Could not requeue effect after worker lost its lease", {
                        effectId: effect.id,
                        effectType: effect.request.type,
                      }),
                ),
                Effect.catchCause((requeueCause) =>
                  Effect.logError("Failed to requeue effect after unexpected worker failure", {
                    effectId: effect.id,
                    effectType: effect.request.type,
                    error: Cause.pretty(requeueCause),
                  }),
                ),
              );
      const terminalizeClaim = (
        effect: EffectOutbox.OrchestrationEffectV2,
        cause: Cause.Cause<unknown>,
      ) => {
        if (Cause.hasInterruptsOnly(cause)) return Effect.void;
        return outbox
          .fail({
            effectId: effect.id,
            workerId,
            error: `Worker failed to settle a process-bound effect after execution started: ${Cause.pretty(cause)}`,
          })
          .pipe(
            retrySettlement,
            Effect.flatMap((failed) =>
              failed
                ? Effect.logError("Terminalized process-bound effect after settlement failure", {
                    effectId: effect.id,
                    effectType: effect.request.type,
                  })
                : Effect.logWarning(
                    "Could not terminalize process-bound effect after worker lost its lease",
                    {
                      effectId: effect.id,
                      effectType: effect.request.type,
                    },
                  ),
            ),
            Effect.catchCause((failCause) =>
              Effect.logError(
                "Failed to terminalize process-bound effect after settlement failure",
                {
                  effectId: effect.id,
                  effectType: effect.request.type,
                  error: Cause.pretty(failCause),
                },
              ),
            ),
          );
      };
      const recoverPostSuccessSettlement = (
        effect: EffectOutbox.OrchestrationEffectV2,
        cause: Cause.Cause<unknown>,
      ) =>
        EffectOutbox.PROCESS_LOSS_EFFECT_RECOVERY[effect.request.type] === "replay_safe"
          ? requeueClaim(effect, cause)
          : terminalizeClaim(effect, cause);

      // The worker probes for work repeatedly, including when the outbox is empty.
      const runOnce = Effect.fnUntraced(
        function* ({ onTitleClaimed, ...filter }: RunOnceOptions = {}) {
          const claimExit = yield* Effect.exit(outbox.claimNext({ workerId, ...filter }));
          yield* increment(orchestrationEffectClaimsTotal, {
            result: Exit.isFailure(claimExit)
              ? "error"
              : Option.isNone(claimExit.value)
                ? "empty"
                : "claimed",
          });
          if (Exit.isFailure(claimExit)) return yield* Effect.failCause(claimExit.cause);
          const claimed = claimExit.value;
          if (Option.isNone(claimed)) {
            return false;
          }
          const effect = claimed.value;
          // Arm cancellation before rereading durable state to close the read-to-registration race.
          const cancellation = outbox
            .awaitCancellation(effect.id)
            .pipe(Effect.as("cancelled" as const));
          const cancelledBeforeExecution = yield* Effect.gen(function* () {
            const claimedAt = DateTime.toEpochMillis(yield* DateTime.now);
            const eligibleAt = Math.max(
              DateTime.toEpochMillis(DateTime.makeUnsafe(effect.createdAt)),
              DateTime.toEpochMillis(DateTime.makeUnsafe(effect.availableAt)),
            );
            yield* Metric.update(
              Metric.withAttributes(
                orchestrationEffectQueueWait,
                metricAttributes({ effect_type: effect.request.type }),
              ),
              Duration.millis(Math.max(0, claimedAt - eligibleAt)),
            );
            // Recheck durable cancellation after registering the Deferred; cancellation may have committed after claim.
            if (yield* wasCancelled(effect.id)) {
              yield* outbox.clearCancellation(effect.id);
              return true;
            }
            if (effect.request.type === "thread-title.generate" && onTitleClaimed) {
              yield* onTitleClaimed;
            }
            return false;
          }).pipe(
            // An interrupted worker leaves its claim for the next process; a requeue clears the signal.
            Effect.onError((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? outbox.clearCancellation(effect.id)
                : requeueClaim(effect, cause),
            ),
          );
          if (cancelledBeforeExecution) return true;

          const execution = executor
            .execute(effect, { willRetry: effect.attemptCount < maxAttempts })
            .pipe(boundExecution(effect), Effect.as("executed" as const));
          const exit = yield* Effect.exit(Effect.raceFirst(execution, cancellation)).pipe(
            Effect.ensuring(outbox.clearCancellation(effect.id)),
          );
          if (Exit.isSuccess(exit) && exit.value === "cancelled") {
            return true;
          }
          if (Exit.isSuccess(exit)) {
            const settled = yield* Effect.gen(function* () {
              const completed = yield* outbox.succeed({ effectId: effect.id, workerId });
              if (!completed) {
                if (yield* wasCancelled(effect.id)) return false;
                return yield* new OrchestrationEffectWorkerError({
                  operation: "complete",
                  effectId: effect.id,
                  cause: "The worker no longer owns the effect lease.",
                });
              }
              return true;
            }).pipe(Effect.onError((cause) => recoverPostSuccessSettlement(effect, cause)));
            if (settled) {
              yield* notifySettled(effect, "succeeded");
            }
            return true;
          }

          const error = Cause.pretty(exit.cause);
          const nonRetryable = isNonRetryableProviderTurnControlFailure(effect.request.type, error);
          const terminalSteerFailure =
            effect.request.type === "provider-turn.steer" &&
            isTerminalSteerControlFailure(exit.cause);
          const terminalRestartTimeout =
            effect.request.type === "provider-turn.restart" &&
            effect.attemptCount >= maxAttempts &&
            isRestartInterruptTimeout(exit.cause);
          yield* Effect.logWarning("Orchestration effect execution failed", {
            effectId: effect.id,
            effectType: effect.request.type,
            attemptCount: effect.attemptCount,
            nonRetryable: nonRetryable || terminalSteerFailure || terminalRestartTimeout,
            error,
          });
          const settledOutcome = nonRetryable
            ? ("succeeded" as const)
            : terminalSteerFailure ||
                terminalRestartTimeout ||
                (effect.attemptCount >= maxAttempts &&
                  effect.request.type !== "wave.member.prepare" &&
                  effect.request.type !== "run.workspace.prepare" &&
                  effect.request.type !== "run.finalize.recheck" &&
                  (!ownsStartingRun(effect.request.type) || cannotSettleRun(exit.cause)))
              ? ("failed" as const)
              : null;
          if (settledOutcome === "failed") {
            yield* (
              executor
                .onExhausted?.(effect)
                .pipe(Effect.onError((cause) => requeueClaim(effect, cause))) ?? Effect.void
            );
          }
          const updated =
            settledOutcome === "succeeded"
              ? yield* outbox
                  .succeed({ effectId: effect.id, workerId })
                  .pipe(Effect.onError((cause) => terminalizeClaim(effect, cause)))
              : settledOutcome === "failed"
                ? yield* outbox
                    .fail({ effectId: effect.id, workerId, error })
                    .pipe(
                      Effect.onError((cause) =>
                        effect.request.type === "run.finalize"
                          ? requeueClaim(effect, cause)
                          : terminalizeClaim(effect, cause),
                      ),
                    )
                : yield* outbox
                    .retry({
                      effectId: effect.id,
                      workerId,
                      error,
                      delayMs: Math.min(30_000, 100 * 2 ** Math.max(0, effect.attemptCount - 1)),
                    })
                    .pipe(Effect.onError((cause) => requeueClaim(effect, cause)));
          if (!updated) {
            if (yield* wasCancelled(effect.id)) return true;
            return yield* new OrchestrationEffectWorkerError({
              operation: "reschedule",
              effectId: effect.id,
              cause: "The worker no longer owns the effect lease.",
            });
          }
          if (settledOutcome !== null) {
            yield* notifySettled(effect, settledOutcome);
          }
          return true;
        },
        (effect, _options?: RunOnceOptions) =>
          effect.pipe(
            Effect.mapError((cause) =>
              isOrchestrationEffectWorkerError(cause)
                ? cause
                : new OrchestrationEffectWorkerError({ operation: "run", cause }),
            ),
          ),
      );

      return OrchestrationEffectWorkerV2.of({
        awaitWork: outbox.awaitAvailable,
        runOnce,
        // Idle workers poll this; a span per poll would bury useful traces.
        nextClaimableAt: Effect.fnUntraced(
          function* (input) {
            return yield* outbox.nextClaimableAt(input);
          },
          Effect.mapError(
            (cause) =>
              new OrchestrationEffectWorkerError({
                operation: "next-claimable",
                cause,
              }),
          ),
        ),
        drain: Effect.fn("EffectWorker.drain")(function* (maxEffects = Number.MAX_SAFE_INTEGER) {
          let completed = 0;
          while (completed < maxEffects && (yield* runOnce())) {
            completed += 1;
          }
          return completed;
        }),
      });
    }),
  );

export const layer = layerWithOptions();

export interface OrchestrationEffectDaemonOptions {
  readonly concurrency?: number;
  readonly livenessPollIntervalMs?: number;
}

const DEFAULT_EFFECT_WORKER_CONCURRENCY = 4;
const DEFAULT_EFFECT_WORKER_LIVENESS_POLL_INTERVAL_MS = 30_000;
// A provider request can go unanswered indefinitely. After this wait the slot claims other work
// while the execution keeps its running row (which blocks its own thread) and settles it later.
const EFFECT_WORKER_SLOT_WAIT = Duration.seconds(30);

export const runDaemonWithOptions = (options: OrchestrationEffectDaemonOptions = {}) =>
  Effect.scoped(
    Effect.gen(function* () {
      const worker = yield* OrchestrationEffectWorkerV2;
      const scope = yield* Effect.scope;
      const requestedConcurrency = options.concurrency ?? DEFAULT_EFFECT_WORKER_CONCURRENCY;
      const concurrency = Number.isFinite(requestedConcurrency)
        ? Math.max(1, Math.floor(requestedConcurrency))
        : DEFAULT_EFFECT_WORKER_CONCURRENCY;
      const requestedLivenessPollIntervalMs =
        options.livenessPollIntervalMs ?? DEFAULT_EFFECT_WORKER_LIVENESS_POLL_INTERVAL_MS;
      const livenessPollIntervalMs = Number.isFinite(requestedLivenessPollIntervalMs)
        ? Math.max(1, Math.floor(requestedLivenessPollIntervalMs))
        : DEFAULT_EFFECT_WORKER_LIVENESS_POLL_INTERVAL_MS;
      // The outbox caps running titles by row, so they can release their slots before they finish.
      const claimLimits =
        concurrency > 1 ? { maxRunningTitleGenerations: concurrency - 1 } : undefined;
      // Notifications wake promptly; availableAt persists retry timing, and liveness polling recovers missed wakeups.
      const runWorker = Effect.gen(function* () {
        while (true) {
          const slot = yield* Deferred.make<"worked" | "idle" | "failed">();
          yield* worker
            .runOnce(
              claimLimits && { ...claimLimits, onTitleClaimed: Deferred.succeed(slot, "worked") },
            )
            .pipe(
              Effect.map((worked) => (worked ? ("worked" as const) : ("idle" as const))),
              Effect.catchCause((cause) =>
                Effect.logWarning("Orchestration effect worker failed", cause).pipe(
                  Effect.as("failed" as const),
                ),
              ),
              Deferred.into(slot),
              Effect.forkIn(scope),
            );
          const outcome = yield* Deferred.await(slot).pipe(
            Effect.timeoutOption(EFFECT_WORKER_SLOT_WAIT),
            Effect.map(Option.getOrElse(() => "worked" as const)),
          );
          if (outcome === "worked") {
            yield* Effect.yieldNow;
            continue;
          }
          if (outcome === "failed") {
            // Failed claims can leave overdue rows; cool off instead of rescheduling at the one-millisecond floor.
            yield* Effect.sleep(Duration.millis(Math.min(1_000, livenessPollIntervalMs)));
            continue;
          }

          const nextClaimableAt = yield* worker
            .nextClaimableAt(claimLimits)
            .pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning(
                  "Failed to read the next orchestration effect deadline",
                  cause,
                ).pipe(Effect.as(Option.none<DateTime.Utc>())),
              ),
            );
          const now = DateTime.toEpochMillis(yield* DateTime.now);
          const sleepMs = Option.match(nextClaimableAt, {
            onNone: () => livenessPollIntervalMs,
            onSome: (availableAt) => {
              const untilAvailable = DateTime.toEpochMillis(availableAt) - now;
              return Math.min(livenessPollIntervalMs, untilAvailable > 0 ? untilAvailable : 25);
            },
          });
          yield* Effect.raceFirst(
            worker.awaitWork.pipe(Effect.as("notified" as const)),
            Effect.sleep(Duration.millis(sleepMs)).pipe(Effect.as("scheduled" as const)),
          );
        }
      });

      return yield* Effect.all(
        Array.from({ length: concurrency }, () => runWorker),
        {
          concurrency: "unbounded",
          discard: true,
        },
      );
    }),
  );

export const runDaemon = runDaemonWithOptions();
