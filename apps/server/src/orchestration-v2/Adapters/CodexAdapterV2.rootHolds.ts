import { classifyCodexManagedError } from "../../provider/CodexManagedErrors.ts";
import { codexUsageLimitResetAt } from "../../provider/codexUsageLimits.ts";
import type {
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderTurn,
  ProviderTurnId,
} from "@hobotnica/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import {
  makeProviderFailure,
  makeProviderFailureTurnItem,
} from "@hobotnica/provider-core/server/failure";
import * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import { CODEX_DRIVER_KIND as CODEX_PROVIDER } from "./codexIdentity.ts";
import {
  providerTurnStatusToTerminal,
  codexTerminalFailureClass,
  withCodexManagedFailure,
  failureResetAt,
  type CodexErrorInfo,
} from "./codexTurnOutcome.ts";
import type {
  ActiveCodexTurnContext,
  ActiveCodexProviderRetry,
  CodexGoalHold,
  CodexRootTerminalEvent,
} from "./CodexAdapterV2.types.ts";
import {
  codexErrorInfoCode,
  codexFailureItemKey,
  codexFailureItemId,
  codexTerminalErrorNeedsEvidence,
} from "./CodexAdapterV2.failures.ts";
import { isDescendantCodexTurn } from "./CodexAdapterV2.items.ts";
import { providerGoalFromCodex, CODEX_GOAL_CONTINUATION_GRACE } from "./CodexAdapterV2.goals.ts";
import type { CodexOps, CodexSessionContext } from "./CodexAdapterV2.session.ts";

export const makeCodexRootHolds = (ctx: CodexSessionContext) => {
  const { codexZone, scope, mcpSessions, client } = ctx.adapter;
  const {
    continuedRuns,
    rootProviderThreads,
    goalsByNativeThread,
    goalUpdatesHeld,
    rateLimitSnapshot,
    limitedTurnItems,
    terminalizedNonCompletedNativeTurns,
    turnTerminalizationPermit,
    activeTurns,
    deferredRootTerminals,
    goalHolds,
    goalStops,
    goalsPausedForWake,
  } = ctx.state;
  const { ops } = ctx;

  const latestRunTurnId = (providerTurnId: ProviderTurnId) =>
    continuedRuns.get(providerTurnId)?.at(-1)?.providerTurnId ?? providerTurnId;

  const isContinuedRunDescendant = (
    candidate: ActiveCodexTurnContext,
    context: ActiveCodexTurnContext,
  ) =>
    (continuedRuns.get(context.providerTurnId) ?? [context]).some((ancestor) =>
      isDescendantCodexTurn(candidate, ancestor),
    );

  const emitGoalUpdate = Effect.fnUntraced(function* (nativeThreadId: string) {
    const providerThread = rootProviderThreads.get(nativeThreadId);
    if (
      providerThread === undefined ||
      !goalsByNativeThread.has(nativeThreadId) ||
      goalUpdatesHeld.has(nativeThreadId)
    ) {
      return;
    }
    const goal = goalsByNativeThread.get(nativeThreadId) ?? null;
    if (ProviderAdapter.providerGoalsEqual(providerThread.goal ?? null, goal)) return;
    const updated = { ...providerThread, goal, updatedAt: yield* DateTime.now };
    rootProviderThreads.set(nativeThreadId, updated);
    yield* ops.emitProviderEvent({
      type: "provider_thread.updated",
      driver: CODEX_PROVIDER,
      providerThread: updated,
    });
  });

  const rememberRootProviderThread = Effect.fnUntraced(function* (
    providerThread: OrchestrationV2ProviderThread,
  ) {
    const nativeThreadId = providerThread.nativeThreadRef?.nativeId;
    if (nativeThreadId == null) return;
    rootProviderThreads.set(nativeThreadId, providerThread);
    yield* emitGoalUpdate(nativeThreadId);
  });

  const releaseGoalUpdates = (nativeThreadId: string) =>
    Effect.suspend(() => {
      goalUpdatesHeld.delete(nativeThreadId);
      return emitGoalUpdate(nativeThreadId);
    });

  const makeRootTerminalEvent = Effect.fn("CodexAdapterV2.makeRootTerminalEvent")(
    function* (input: {
      readonly context: ActiveCodexTurnContext;
      readonly status: OrchestrationV2ProviderTurn["status"];
      readonly completedAt: DateTime.Utc;
      readonly promptDropped?: true;
      readonly failureMessage?: string;
      readonly failureErrorInfo?: CodexErrorInfo;
      readonly providerRetry?: ActiveCodexProviderRetry;
    }): Effect.fn.Return<CodexRootTerminalEvent> {
      const terminalStatus = providerTurnStatusToTerminal(input.status);
      if (terminalStatus === "failed") {
        const previousFailure = input.context.latestProviderFailure ?? input.providerRetry;
        const failureCode =
          input.failureErrorInfo === undefined
            ? undefined
            : codexErrorInfoCode(input.failureErrorInfo);
        const failureClass = codexTerminalFailureClass(input.failureErrorInfo, failureCode ?? null);
        // Retry exhaustion without a status cannot replace the notification's evidence.
        const completionHasClass =
          failureCode != null &&
          !codexTerminalErrorNeedsEvidence(input.failureErrorInfo, failureCode);
        let failure =
          previousFailure !== undefined &&
          (input.failureMessage === undefined ||
            input.failureMessage === previousFailure.nativeMessage) &&
          (failureCode === undefined || failureCode === previousFailure.nativeCode) &&
          (!completionHasClass || previousFailure.failure.class === failureClass)
            ? previousFailure.failure
            : withCodexManagedFailure(
                makeProviderFailure({
                  message: input.failureMessage,
                  code: failureCode,
                  class: failureClass,
                }),
                input.failureMessage,
              );
        const retry = input.providerRetry;
        const notification = input.context.latestProviderFailure;
        // Codex 0.164 reports an exhausted stream error as `other` with the same details.
        if (
          codexTerminalErrorNeedsEvidence(input.failureErrorInfo, failure.code) &&
          failure.class === "provider_error" &&
          (notification === undefined ||
            notification.failure.class === "transport_error" ||
            codexTerminalErrorNeedsEvidence(notification.errorInfo, notification.nativeCode)) &&
          ((retry !== undefined &&
            input.failureMessage !== undefined &&
            input.failureMessage === retry.nativeDetails &&
            codexTerminalFailureClass(retry.errorInfo, retry.nativeCode) === "transport_error") ||
            (notification?.failure.class === "transport_error" &&
              input.failureMessage === notification.nativeMessage))
        ) {
          failure = { ...failure, class: "transport_error" };
        }
        const failureItemId = codexFailureItemId(input.context);
        return {
          type: "turn.terminal",
          driver: CODEX_PROVIDER,
          providerThreadId: input.context.providerThread.id,
          providerTurnId: input.context.providerTurnId,
          runOrdinal: input.context.input.runOrdinal,
          failureItemOrdinal: yield* ops.resolveItemOrdinal(
            input.context,
            codexFailureItemKey(input.context),
          ),
          ...(failureItemId === undefined ? {} : { failureItemId }),
          status: terminalStatus,
          failure:
            failure.class === "usage_limit"
              ? {
                  ...failure,
                  resetAt: failureResetAt(failure, yield* Ref.get(rateLimitSnapshot), {
                    failedAt: input.completedAt,
                    zone: codexZone,
                  }),
                }
              : failure,
          ...(input.providerRetry === undefined
            ? {}
            : {
                retry: input.providerRetry.retry,
                retryStartedAt: input.providerRetry.startedAt,
              }),
          threadDisposition: "reusable",
        };
      }
      return {
        type: "turn.terminal",
        driver: CODEX_PROVIDER,
        providerThreadId: input.context.providerThread.id,
        providerTurnId: input.context.providerTurnId,
        runOrdinal: input.context.input.runOrdinal,
        status: terminalStatus,
        failure: null,
        ...(input.promptDropped === true ? { promptDropped: true } : {}),
        ...(input.context.hookStopReason !== undefined
          ? { reason: input.context.hookStopReason }
          : {}),
        threadDisposition: "reusable",
      };
    },
  );

  const publishRootTerminal = Effect.fnUntraced(function* (
    context: ActiveCodexTurnContext,
    event: CodexRootTerminalEvent,
  ) {
    const current =
      event.status === "failed" && event.failure.class === "usage_limit"
        ? {
            ...event,
            failure: {
              ...event.failure,
              resetAt:
                event.failure.resetAt ??
                failureResetAt(event.failure, yield* Ref.get(rateLimitSnapshot)),
            },
          }
        : event;
    yield* ops.emitProviderEvent(current);
    if (current.status === "failed" && current.failure.class === "usage_limit") {
      const item = makeProviderFailureTurnItem({
        ...(current.failureItemId === undefined ? {} : { id: current.failureItemId }),
        driver: CODEX_PROVIDER,
        threadId: context.input.threadId,
        runId: context.input.runId,
        nodeId: context.input.rootNodeId,
        providerThreadId: current.providerThreadId,
        providerTurnId: current.providerTurnId,
        itemOrdinal: current.failureItemOrdinal,
        failure: current.failure,
        occurredAt: yield* DateTime.now,
      });
      yield* Ref.update(limitedTurnItems, (items) =>
        new Map(items).set(context.providerThread.id, item),
      );
    }
  });

  const emitRootTerminal = Effect.fnUntraced(function* (
    context: ActiveCodexTurnContext,
    event: CodexRootTerminalEvent,
  ) {
    const awaitsReset =
      event.status === "failed" &&
      event.failure.class === "usage_limit" &&
      event.failure.resetAt == null &&
      // The account read only reports the ordinary allowance, never a sharing cap's reset.
      !classifyCodexManagedError(event.failure.code)?.usageLimit &&
      codexUsageLimitResetAt(yield* Ref.get(rateLimitSnapshot)) === null;
    if (!awaitsReset) yield* publishRootTerminal(context, event);
    const continued = continuedRuns.get(context.providerTurnId) ?? [context];
    if (event.status !== "completed") {
      yield* Ref.update(
        terminalizedNonCompletedNativeTurns,
        (nativeTurns) => new Set([...nativeTurns, ...continued.map((turn) => turn.nativeTurnId)]),
      );
    }
    for (const turn of continued) {
      continuedRuns.delete(turn.providerTurnId);
    }
    const nativeThreadId = context.providerThread.nativeThreadRef?.nativeId;
    const rootProviderThread =
      nativeThreadId == null ? undefined : rootProviderThreads.get(nativeThreadId);
    if (nativeThreadId != null && rootProviderThread !== undefined) {
      rootProviderThreads.set(nativeThreadId, { ...rootProviderThread, status: "idle" });
    }
    // Notification handlers block response routing, so the read and terminal get a fiber.
    if (awaitsReset) {
      yield* ops.readUsageLimitReset.pipe(
        Effect.andThen(
          turnTerminalizationPermit.withPermits(1)(publishRootTerminal(context, event)),
        ),
        Effect.forkIn(scope, { startImmediately: true }),
      );
    }
  });

  const emitOrDeferRootTerminal = Effect.fn("CodexAdapterV2.emitOrDeferRootTerminal")(
    function* (input: {
      readonly context: ActiveCodexTurnContext;
      readonly nativeTurnId: string;
      readonly status: OrchestrationV2ProviderTurn["status"];
      readonly completedAt: DateTime.Utc;
      readonly promptDropped?: true;
      readonly failureMessage?: string;
      readonly failureErrorInfo?: CodexErrorInfo;
      readonly providerRetry?: ActiveCodexProviderRetry;
      readonly goalHoldTurn?: OrchestrationV2ProviderTurn;
    }) {
      const event = yield* makeRootTerminalEvent(input);
      const hasActiveDescendants = Array.from((yield* Ref.get(activeTurns)).values()).some(
        (candidate) => isContinuedRunDescendant(candidate, input.context),
      );
      // Failed roots leave native children working and must settle without them.
      // Interrupted roots wait for descendants because Stop interrupts the whole lineage.
      if (event.status === "failed" && hasActiveDescendants) {
        yield* emitRootTerminal(input.context, { ...event, childTurnsContinue: true });
        return;
      }
      if (event.status !== "completed" && hasActiveDescendants) {
        yield* Ref.update(deferredRootTerminals, (current) => {
          const updated = new Map(current);
          updated.set(input.nativeTurnId, { context: input.context, event });
          return updated;
        });
        return;
      }
      const nativeThreadId = input.context.providerThread.nativeThreadRef?.nativeId;
      if (
        input.goalHoldTurn !== undefined &&
        event.status === "completed" &&
        nativeThreadId != null
      ) {
        const hasPendingWake = (yield* mcpSessions.read(input.context.input.threadId))
          ?.hasPendingWake;
        // Decided under the permit before the hold exists, so no continuation can adopt it first.
        const waitsForWake = hasPendingWake === undefined ? false : yield* hasPendingWake;
        goalHolds.set(nativeThreadId, {
          context: input.context,
          event,
          completedTurn: input.goalHoldTurn,
          next: yield* Deferred.make<ActiveCodexTurnContext | undefined>(),
        });
        // A continuation turn would only report that the delegated task is still running.
        const claimed = waitsForWake ? claimGoalHold(nativeThreadId, event) : undefined;
        if (claimed !== undefined) {
          yield* pauseClaimedGoal(nativeThreadId, claimed, true).pipe(Effect.forkIn(scope));
          return;
        }
        yield* Effect.sleep(CODEX_GOAL_CONTINUATION_GRACE).pipe(
          Effect.andThen(
            Effect.suspend(() => {
              const hold = claimGoalHold(nativeThreadId, event);
              return hold === undefined
                ? Effect.void
                : pauseClaimedGoal(nativeThreadId, hold, false);
            }),
          ),
          Effect.andThen(
            turnTerminalizationPermit.withPermits(1)(releaseGoalHold(nativeThreadId, event)),
          ),
          // The grace window starts when the turn completes, not when the fiber is scheduled.
          Effect.forkIn(scope, { startImmediately: true }),
        );
        return;
      }
      yield* emitRootTerminal(input.context, event);
    },
  );

  // A goal must not read as active once its run ends. Claiming the hold first
  // makes a turn Codex starts during the pause an orphan, which is stopped.
  const claimGoalHold = (nativeThreadId: string, expected: CodexRootTerminalEvent) => {
    const hold = goalHolds.get(nativeThreadId);
    if (
      hold?.event !== expected ||
      goalStops.has(nativeThreadId) ||
      goalsByNativeThread.get(nativeThreadId)?.status !== "active"
    ) {
      return undefined;
    }
    goalHolds.delete(nativeThreadId);
    // Keeps a turn Codex starts before settlement an orphan once the goal reads paused.
    goalStops.set(nativeThreadId, (goalStops.get(nativeThreadId) ?? 0) + 1);
    return hold;
  };

  const pauseClaimedGoal = Effect.fnUntraced(function* (
    nativeThreadId: string,
    hold: CodexGoalHold,
    waitsForWake: boolean,
  ) {
    if (!waitsForWake) {
      yield* Effect.logWarning("orchestration-v2.codex-goal-continuation-expired", {
        nativeThreadId,
      });
    }
    yield* client.request("thread/goal/set", { threadId: nativeThreadId, status: "paused" }).pipe(
      // The hold is already claimed, so an unanswered pause must not keep the run open.
      Effect.timeout("10 seconds"),
      Effect.flatMap(({ goal }) => {
        goalsByNativeThread.set(nativeThreadId, providerGoalFromCodex(goal));
        if (waitsForWake && goal.status === "paused") goalsPausedForWake.add(nativeThreadId);
        return emitGoalUpdate(nativeThreadId);
      }),
      Effect.catch((cause) =>
        Effect.logWarning("orchestration-v2.codex-goal-pause-failed", { cause }),
      ),
      Effect.ensuring(turnTerminalizationPermit.withPermits(1)(settleGoalHold(hold, "completed"))),
      Effect.ensuring(
        Effect.sync(() => {
          const stops = (goalStops.get(nativeThreadId) ?? 1) - 1;
          if (stops > 0) goalStops.set(nativeThreadId, stops);
          else goalStops.delete(nativeThreadId);
        }),
      ),
    );
  });

  /** Hold the terminalization permit and remove the goalHolds entry before calling. */
  const settleGoalHold = Effect.fnUntraced(function* (
    hold: CodexGoalHold,
    status: "completed" | "interrupted",
  ) {
    yield* ops.emitProviderEvent({
      type: "provider_turn.updated",
      driver: CODEX_PROVIDER,
      threadId: hold.context.projectionThreadId,
      providerTurn: hold.completedTurn,
    });
    yield* emitRootTerminal(hold.context, { ...hold.event, status });
    yield* Deferred.succeed(hold.next, undefined);
    const nativeThreadId = hold.context.providerThread.nativeThreadRef?.nativeId;
    if (status === "completed" && nativeThreadId != null) {
      yield* ops
        .samplePromptSuggestion(hold.context, nativeThreadId, hold.context.nativeTurnId)
        .pipe(Effect.forkIn(scope));
    }
  });

  const releaseGoalHold = Effect.fnUntraced(function* (
    nativeThreadId: string,
    expected?: CodexRootTerminalEvent,
  ) {
    const hold = goalHolds.get(nativeThreadId);
    if (hold === undefined || goalStops.has(nativeThreadId)) return;
    if (expected !== undefined && hold.event !== expected) return;
    goalHolds.delete(nativeThreadId);
    yield* settleGoalHold(hold, "completed");
  });

  const flushReadyRootTerminals = Effect.fn("CodexAdapterV2.flushReadyRootTerminals")(function* () {
    const activeTurnContexts = Array.from((yield* Ref.get(activeTurns)).values());
    const readyEvents = yield* Ref.modify(deferredRootTerminals, (current) => {
      const updated = new Map(current);
      const ready: Array<{
        context: ActiveCodexTurnContext;
        event: CodexRootTerminalEvent;
      }> = [];
      for (const [nativeTurnId, deferred] of current) {
        if (
          !activeTurnContexts.some((candidate) =>
            isContinuedRunDescendant(candidate, deferred.context),
          )
        ) {
          updated.delete(nativeTurnId);
          ready.push(deferred);
        }
      }
      return [ready, updated] as const;
    });
    for (const ready of readyEvents) {
      yield* emitRootTerminal(ready.context, ready.event);
    }
  });

  return {
    latestRunTurnId,
    emitGoalUpdate,
    rememberRootProviderThread,
    releaseGoalUpdates,
    emitRootTerminal,
    emitOrDeferRootTerminal,
    settleGoalHold,
    releaseGoalHold,
    flushReadyRootTerminals,
  } satisfies Pick<
    CodexOps,
    | "latestRunTurnId"
    | "emitGoalUpdate"
    | "rememberRootProviderThread"
    | "releaseGoalUpdates"
    | "emitRootTerminal"
    | "emitOrDeferRootTerminal"
    | "settleGoalHold"
    | "releaseGoalHold"
    | "flushReadyRootTerminals"
  >;
};
