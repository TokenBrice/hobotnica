import type { RunId } from "@hobotnica/contracts";
import * as HostProcess from "@hobotnica/shared/HostProcess";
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
import {
  increment,
  metricAttributes,
  orchestrationEffectClaimsTotal,
  orchestrationEffectQueueWait,
} from "../observability/Metrics.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as ProviderTurnStartService from "./ProviderTurnStartService.ts";
import {
  OrchestrationEffectExecutionError,
  OrchestrationEffectExecutorV2,
  layerExecutor,
  isProviderTurnControlError,
  isNonRetryableProviderTurnControlFailure,
} from "./EffectExecutor.ts";

export type { OrchestrationEffectExecutorV2Shape } from "./EffectExecutor.ts";
export { OrchestrationEffectExecutionError, OrchestrationEffectExecutorV2, layerExecutor };

const isOrchestrationEffectExecutionError = Schema.is(OrchestrationEffectExecutionError);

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
