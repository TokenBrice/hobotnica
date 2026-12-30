import { CommandId, MessageId, type OrchestrationV2Command } from "@hobotnica/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import type { OrchestrationV2DomainEvent } from "@hobotnica/contracts";
import { forkParked, withoutParentSpan } from "../serverActivation.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import { routineSpan } from "@hobotnica/shared/observability";

const DUE_HINT_MAX_AGE_MS = 10 * 60 * 1_000;

const makeDueHint = () => {
  let version = 0;
  let hint: { readonly dueAtMs: number; readonly checkedAtMs: number } | null = null;
  return {
    invalidate: Effect.sync(() => {
      version++;
      hint = null;
    }),
    version: Effect.sync(() => version),
    isIdle: (nowMs: number) =>
      Effect.sync(
        () =>
          hint !== null && hint.dueAtMs > nowMs && nowMs - hint.checkedAtMs < DUE_HINT_MAX_AGE_MS,
      ),
    record: (readVersion: number, dueAtMs: number, nowMs: number) =>
      Effect.sync(() => {
        if (readVersion === version) hint = { dueAtMs, checkedAtMs: nowMs };
      }),
  };
};

export const MAX_OVERDUE_ARM_MS = 24 * 60 * 60 * 1000;
export const MAX_RECOVERY_ATTEMPTS = 5;
export const INITIAL_RECOVERY_BACKOFF_MS = 10_000;
const MAX_RECOVERY_BACKOFF_MS = 5 * 60 * 1_000;

interface RecoveryRetryState {
  readonly failures: number;
  readonly retryAtMs: number;
  readonly exhausted: boolean;
}

const recoveryBackoffDelayMs = (failures: number) =>
  Math.min(INITIAL_RECOVERY_BACKOFF_MS * 2 ** Math.max(0, failures - 1), MAX_RECOVERY_BACKOFF_MS);

export function limitRecoveryCommand(
  thread: ProjectionStore.ProjectionLimitRecoveryCandidate,
  autoResume: boolean,
  nowMs: number,
): OrchestrationV2Command | null {
  if (
    thread.status !== "failed" ||
    thread.lastErrorClass !== "usage_limit" ||
    !thread.latestRunId ||
    !thread.usageLimitResetAt ||
    thread.archivedAt !== null ||
    thread.settledOverride === "settled" ||
    thread.pendingRuntimeRequest !== null
  )
    return null;
  const resetMs = Date.parse(thread.usageLimitResetAt);
  // An already-expired window reported with a fresh failure cannot start a retry loop.
  if (
    !Number.isFinite(resetMs) ||
    resetMs <= DateTime.toEpochMillis(thread.latestRunCompletedAt ?? thread.updatedAt)
  )
    return null;
  const identity = `${thread.id}:${thread.latestRunId}:${resetMs}`;
  const recovery = thread.limitRecovery;
  if (recovery?.runId !== thread.latestRunId || recovery.resetAt !== thread.usageLimitResetAt) {
    if (nowMs - resetMs > MAX_OVERDUE_ARM_MS) return null;
    if (!autoResume) return null;
    return {
      type: "thread.metadata.update",
      commandId: CommandId.make(`limit-arm:${identity}`),
      threadId: thread.id,
      limitRecovery: {
        runId: thread.latestRunId,
        resetAt: thread.usageLimitResetAt,
        autoResume,
      },
    };
  }
  if (!recovery.autoResume || resetMs > nowMs) return null;
  const deliveryIdentity = `${identity}:${recovery.requestId ?? "legacy"}`;
  return {
    type: "message.dispatch",
    commandId: CommandId.make(`limit-resume:${deliveryIdentity}`),
    messageId: MessageId.make(`limit-resume:${deliveryIdentity}`),
    threadId: thread.id,
    usageLimitContinuationOfRunId: thread.latestRunId,
    ...(recovery.requestId === undefined
      ? {}
      : { usageLimitRecoveryRequestId: recovery.requestId }),
    text: "Continue where you left off.",
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "agent",
    creationSource: "server",
  };
}

// Events that can make a thread a candidate or change its command; streaming items cannot.
const affectsLimitRecovery = (event: OrchestrationV2DomainEvent) =>
  event.type.startsWith("thread.") ||
  event.type === "run.created" ||
  event.type === "run.updated" ||
  event.type === "runtime-request.updated" ||
  event.type.startsWith("provider-session.") ||
  (event.type === "turn-item.updated" && event.payload.type === "error");

const makeSweep = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const due = makeDueHint();
  const retryStates = new Map<string, RecoveryRetryState>();
  const providers = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
  if (Option.isSome(providers)) {
    yield* forkParked(
      providers.value.streamChanges.pipe(
        Stream.map((snapshots) =>
          JSON.stringify(
            snapshots.map((provider) => [
              provider.instanceId,
              provider.driver,
              provider.enabled,
              provider.status,
              provider.auth,
              provider.installed,
              provider.supportedRuntimeModes,
              provider.showInteractionModeToggle,
              provider.usageLimits,
              provider.models,
              provider.workspaceSnapshots,
            ]),
          ),
        ),
        Stream.changes,
        Stream.runForEach(() => due.invalidate),
      ),
    );
  }
  yield* forkParked(
    Stream.runForEach(orchestrator.streamReactorEvents("withTurnItems"), (event) =>
      affectsLimitRecovery(event) ? due.invalidate : Effect.void,
    ),
  );
  yield* forkParked(Stream.runForEach(settings.streamChanges, () => due.invalidate));
  return Effect.fn("UsageLimitRecoveryWorker.sweep", { attributes: routineSpan })(function* () {
    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    if (yield* due.isIdle(nowMs)) return;
    const readVersion = yield* due.version;
    const preferences = yield* settings.getSettings;
    const autoSwitch =
      preferences.quotaFailoverMode !== "manual" && preferences.quotaFailoverChain.length > 0;
    const candidates = yield* projections.getLimitRecoveryCandidates({
      now,
      autoResume: preferences.autoResumeLimitedThreads,
      autoSwitch,
    });
    let acted = false;
    let earliestRetryAtMs = Infinity;
    const seenKeys = new Set<string>();
    const recordFailure = (key: string): RecoveryRetryState => {
      const failures = (retryStates.get(key)?.failures ?? 0) + 1;
      const exhausted = failures >= MAX_RECOVERY_ATTEMPTS;
      const state: RecoveryRetryState = {
        failures,
        retryAtMs: exhausted ? Infinity : nowMs + recoveryBackoffDelayMs(failures),
        exhausted,
      };
      retryStates.set(key, state);
      if (!exhausted) earliestRetryAtMs = Math.min(earliestRetryAtMs, state.retryAtMs);
      return state;
    };
    const isDeferredByBackoff = (key: string): boolean => {
      seenKeys.add(key);
      const state = retryStates.get(key);
      if (state === undefined) return false;
      if (state.exhausted) return true;
      if (nowMs < state.retryAtMs) {
        earliestRetryAtMs = Math.min(earliestRetryAtMs, state.retryAtMs);
        return true;
      }
      return false;
    };

    for (const thread of candidates) {
      if (autoSwitch && (thread.nextEligibleSwitchAt ?? 0) <= nowMs) {
        const switchKey = `switch:${thread.id}:${thread.latestRunId ?? "none"}`;
        if (!isDeferredByBackoff(switchKey)) {
          const result = yield* orchestrator.autoSwitchLimitRecovery(thread).pipe(Effect.result);
          if (result._tag === "Failure") {
            const state = recordFailure(switchKey);
            yield* Effect.logWarning(
              state.exhausted
                ? "orchestration-v2.limit-recovery.switch-exhausted"
                : "orchestration-v2.limit-recovery.switch-failed",
              {
                threadId: thread.id,
                attempts: state.failures,
                cause: result.failure,
              },
            );
          } else {
            retryStates.delete(switchKey);
            if (result.success) {
              acted = true;
              continue;
            }
          }
        }
      }
      const command = limitRecoveryCommand(thread, preferences.autoResumeLimitedThreads, nowMs);
      if (command === null) continue;
      const commandKey = `command:${command.commandId}`;
      if (isDeferredByBackoff(commandKey)) continue;
      const dispatchExit = yield* Effect.exit(
        command.type === "thread.metadata.update" && command.limitRecovery != null
          ? orchestrator.autoArmLimitRecovery({
              commandId: command.commandId,
              threadId: command.threadId,
              limitRecovery: command.limitRecovery,
            })
          : threads.dispatch(command),
      );
      if (dispatchExit._tag === "Success") {
        retryStates.delete(commandKey);
        acted = true;
        continue;
      }
      const state = recordFailure(commandKey);
      yield* Effect.logWarning(
        state.exhausted
          ? "orchestration-v2.limit-recovery.dispatch-exhausted"
          : "orchestration-v2.limit-recovery.dispatch-failed",
        {
          threadId: thread.id,
          attempts: state.failures,
          cause: dispatchExit.cause,
        },
      );
      if (
        state.exhausted &&
        command.type === "message.dispatch" &&
        thread.latestRunId != null &&
        thread.usageLimitResetAt != null
      ) {
        // Surface exhaustion on the thread by disarming auto-resume so the user can recover manually.
        yield* threads
          .dispatch({
            type: "thread.metadata.update",
            commandId: CommandId.make(`limit-give-up:${command.commandId}`),
            threadId: thread.id,
            limitRecovery: {
              runId: thread.latestRunId,
              resetAt: thread.usageLimitResetAt,
              autoResume: false,
            },
          })
          .pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("orchestration-v2.limit-recovery.give-up-failed", {
                threadId: thread.id,
                cause,
              }),
            ),
          );
      }
    }
    for (const key of retryStates.keys()) {
      if (!seenKeys.has(key)) retryStates.delete(key);
    }
    // A sweep that successfully mutated state re-checks on the next tick; failed attempts wait for backoff.
    if (acted) return;
    const wakeAt = yield* projections.getLimitRecoveryWakeAt(now, autoSwitch);
    yield* due.record(readVersion, Math.min(wakeAt ?? Infinity, earliestRetryAtMs), nowMs);
  });
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const sweep = yield* makeSweep;
    const permit = yield* Semaphore.make(1);
    const runSweep = sweep().pipe(
      withoutParentSpan,
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.void
          : Effect.logWarning("UsageLimitRecoveryWorker sweep failed", { cause }),
      ),
      permit.withPermitsIfAvailable(1),
      Effect.asVoid,
    );
    yield* forkParked(runSweep.pipe(Effect.andThen(Effect.sleep("5 seconds")), Effect.forever));
  }),
);
