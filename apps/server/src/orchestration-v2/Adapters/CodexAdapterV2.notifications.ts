// @effect-diagnostics effectFnOpportunity:off -- keep the moved server callbacks untraced.
/* oxlint-disable hobotnica/prefer-effect-fn -- keep the moved server callbacks untraced. */
import { emitItemArtifacts, strongNativeRef } from "@hobotnica/provider-core/server/itemEnvelope";
import { accumulateCodexTurnTokenUsage } from "../../provider/CodexTurnTokenUsage.ts";
import { codexRateLimitsToUpdate, mergeCodexRateLimits } from "../../provider/codexUsageLimits.ts";
import {
  isOrchestrationV2WorkActive,
  type OrchestrationV2ProviderRetry,
} from "@hobotnica/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";
import { backgroundWorkNotification } from "@hobotnica/provider-core/server/notification";
import {
  makeProviderFailure,
  PROVIDER_RETRY_BUDGET_MS,
} from "@hobotnica/provider-core/server/failure";
import { CODEX_DRIVER_KIND as CODEX_PROVIDER } from "./codexIdentity.ts";
import { codexItemStatus, codexBackgroundCommandDetail, trimText } from "./codexItemProjection.ts";
import {
  codexProviderTurnTokenUsage,
  mapCodexTurnStatus,
  parseCodexRetryProgress,
  codexUsageLimitError,
  codexTerminalFailureClass,
  withCodexManagedFailure,
  failureResetAt,
} from "./codexTurnOutcome.ts";
import type {
  ActiveCodexTurnContext,
  CodexMcpStartupFailure,
  ActiveCodexProviderRetry,
} from "./CodexAdapterV2.types.ts";
import {
  codexRetryTurnItem,
  codexErrorInfoCode,
  codexFailureItemKey,
  codexFailureItemId,
} from "./CodexAdapterV2.failures.ts";
import { codexTimestamp } from "./CodexAdapterV2.threads.ts";
import {
  nonEmptyText,
  codexPlanStepStatus,
  codexMcpAppResourceUri,
} from "./CodexAdapterV2.items.ts";
import { providerGoalFromCodex } from "./CodexAdapterV2.goals.ts";
import type { CodexOps, CodexSessionContext } from "./CodexAdapterV2.session.ts";

export const makeCodexNotifications = (ctx: CodexSessionContext) => {
  const { client, adapterOptions, scope } = ctx.adapter;
  const { idAllocator, continuationRequests } = adapterOptions;
  const {
    activeTurns,
    settledTurns,
    rateLimitSnapshot,
    limitedTurnItems,
    reroutedThreads,
    reroutedTurnModels,
    startingMcpServers,
    mcpStartupFailures,
    pendingRootTurns,
    pendingSubagentTurns,
    subagentThreads,
    subagentSelections,
    nextProviderTurnOrdinals,
    turnTokenUsageByThread,
    additionalContextByThread,
    sessionApprovals,
    goalHolds,
    goalActivations,
    goalUpdatesHeld,
    goalsPausedForWake,
    continuedRuns,
    rootProviderThreads,
    appThreadByNativeThread,
    goalsByNativeThread,
    goalStops,
    turnTerminalizationPermit,
    providerRetries,
    threadClosings,
    runningCommandItemsByTurn,
    finalAnswerItemIdsByTurn,
    interruptingNativeTurns,
    threadsAwaitingContextRestore,
    terminalizedNonCompletedNativeTurns,
    unknownOutcomeCommandItemsByTurn,
    offeredContinuationItemsByTurn,
    completedFinalAnswerTextsByTurn,
  } = ctx.state;
  const { ops } = ctx;

  const MAX_OFFERED_CONTINUATION_TURNS = 4_096;

  const withActiveOrBufferedTurn = (
    nativeThreadId: string,
    nativeTurnId: string,
    handle: () => Effect.Effect<void>,
  ) =>
    turnTerminalizationPermit.withPermits(1)(
      Effect.gen(function* () {
        if ((yield* Ref.get(activeTurns)).has(nativeTurnId)) {
          yield* handle();
          return;
        }
        yield* ops.bufferEarlyTurnEvent(nativeThreadId, nativeTurnId, handle);
      }),
    );

  const lookupItemEventContext = Effect.fnUntraced(function* (nativeTurnId: string) {
    const settled = (yield* Ref.get(settledTurns)).get(nativeTurnId);
    if (settled !== undefined) return { context: settled, settled: true };
    const context = (yield* Ref.get(activeTurns)).get(nativeTurnId);
    return context === undefined ? undefined : { context, settled: false };
  });

  const onAgentMessageDelta: CodexOps["onAgentMessageDelta"] = (payload) =>
    withActiveOrBufferedTurn(payload.threadId, payload.turnId, () =>
      Effect.gen(function* () {
        const context = (yield* Ref.get(activeTurns)).get(payload.turnId);
        if (context === undefined) return;
        yield* ops.completeProviderRetry(context, yield* DateTime.now);
        yield* ops.agentMessageDeltas.append({
          turnId: payload.turnId,
          itemId: payload.itemId,
          delta: payload.delta,
        });
      }),
    );

  const emitCommandOutputDelta = (
    payload: Parameters<CodexOps["onCommandOutputDelta"]>[0],
    context: ActiveCodexTurnContext,
  ) =>
    ops.emitProviderEvent({
      type: "command_output.delta",
      driver: CODEX_PROVIDER,
      threadId: context.projectionThreadId,
      itemId: idAllocator.derive.turnItemFromProviderItem({
        driver: CODEX_PROVIDER,
        nativeItemId: payload.itemId,
      }),
      chunk: payload.delta,
    });

  const onCommandOutputDelta: CodexOps["onCommandOutputDelta"] = (payload) =>
    turnTerminalizationPermit.withPermits(1)(
      Effect.gen(function* () {
        // Background commands emit deltas after settlement; item/started already registered their turn.
        const context =
          (yield* Ref.get(activeTurns)).get(payload.turnId) ??
          (yield* Ref.get(settledTurns)).get(payload.turnId);
        if (context !== undefined) {
          yield* emitCommandOutputDelta(payload, context);
          return;
        }
        yield* ops.bufferEarlyTurnEvent(payload.threadId, payload.turnId, () =>
          Effect.gen(function* () {
            const registered =
              (yield* Ref.get(activeTurns)).get(payload.turnId) ??
              (yield* Ref.get(settledTurns)).get(payload.turnId);
            if (registered !== undefined) {
              yield* emitCommandOutputDelta(payload, registered);
            }
          }),
        );
      }),
    );

  const onReasoningSummaryDelta: CodexOps["onReasoningSummaryDelta"] = (payload) =>
    withActiveOrBufferedTurn(payload.threadId, payload.turnId, () =>
      ops.appendReasoning(payload, "summary", payload.summaryIndex),
    );

  const onReasoningTextDelta: CodexOps["onReasoningTextDelta"] = (payload) =>
    withActiveOrBufferedTurn(payload.threadId, payload.turnId, () =>
      ops.appendReasoning(payload, "content", payload.contentIndex),
    );

  const onPlanDelta: CodexOps["onPlanDelta"] = (payload) =>
    withActiveOrBufferedTurn(payload.threadId, payload.turnId, () =>
      Effect.gen(function* () {
        const context = (yield* Ref.get(activeTurns)).get(payload.turnId);
        if (context === undefined) {
          return;
        }
        yield* ops.completeProviderRetry(context, yield* DateTime.now);
        yield* ops.planDeltas.append({
          turnId: payload.turnId,
          itemId: payload.itemId,
          delta: payload.delta,
        });
      }),
    ).pipe(Effect.orDie);

  const onPlanUpdated: CodexOps["onPlanUpdated"] = (payload) =>
    withActiveOrBufferedTurn(payload.threadId, payload.turnId, () =>
      Effect.gen(function* () {
        const context = (yield* Ref.get(activeTurns)).get(payload.turnId);
        if (context === undefined) {
          return;
        }
        yield* ops.completeProviderRetry(context, yield* DateTime.now);
        const steps = payload.plan.map((step, index) => ({
          id: `step-${index + 1}`,
          text: nonEmptyText(step.step, `Step ${index + 1}`),
          status: codexPlanStepStatus(step.status),
        }));
        const explanation = trimText(payload.explanation);
        const artifacts = yield* ops.buildPlanArtifacts({
          context,
          nativeItemId: `turn-plan:${payload.turnId}`,
          // Each update is a complete snapshot; nothing later completes the item.
          completed: true,
          content: { kind: "todo_list", steps, explanation },
        });
        yield* emitItemArtifacts(ops.emitProviderEvent, CODEX_PROVIDER, artifacts);
      }).pipe(Effect.orDie),
    );

  const readStringArrayProperty = (value: unknown, key: string): ReadonlyArray<string> => {
    if (typeof value !== "object" || value === null) return [];
    const candidate = Reflect.get(value, key);
    return Array.isArray(candidate)
      ? candidate.filter((entry): entry is string => typeof entry === "string")
      : [];
  };

  const onRateLimitsUpdated: CodexOps["onRateLimitsUpdated"] = (payload) =>
    Effect.gen(function* () {
      const previous = yield* Ref.getAndUpdate(rateLimitSnapshot, (previous) =>
        mergeCodexRateLimits(previous, payload.rateLimits),
      );
      const snapshot = yield* Ref.get(rateLimitSnapshot);
      for (const item of (yield* Ref.get(limitedTurnItems)).values()) {
        const resetAt = failureResetAt(item.failure, snapshot);
        if (resetAt === null || item.failure.resetAt != null) continue;
        const updated = {
          ...item,
          updatedAt: yield* DateTime.now,
          failure: { ...item.failure, resetAt },
        };
        yield* Ref.update(limitedTurnItems, (current) =>
          new Map(current).set(item.providerThreadId!, updated),
        );
        yield* ops.emitProviderEvent({
          type: "turn_item.updated",
          driver: CODEX_PROVIDER,
          turnItem: updated,
        });
      }
      const isMainAllowance = !payload.rateLimits.limitId || payload.rateLimits.limitId === "codex";
      if (!isMainAllowance || snapshot === undefined || !adapterOptions.onUsageLimits) {
        return;
      }
      // Compute updates from the merged main-allowance snapshot so sparse ticks keep planType.
      const update = codexRateLimitsToUpdate(snapshot, previous);
      const clearedWindowIds: Array<string> = [];
      if (payload.rateLimits.primary === null && previous?.primary !== null) {
        clearedWindowIds.push("primary");
      }
      if (payload.rateLimits.secondary === null && previous?.secondary !== null) {
        clearedWindowIds.push("secondary");
      }
      if (payload.rateLimits.individualLimit === null && previous?.individualLimit !== null) {
        clearedWindowIds.push("individual");
      }
      const removedWindowIds = Array.from(
        new Set([...readStringArrayProperty(update, "removedWindowIds"), ...clearedWindowIds]),
      );
      const windows = update?.windows ?? [];
      if (windows.length > 0 || removedWindowIds.length > 0) {
        const checkedAt = DateTime.formatIso(yield* DateTime.now);
        const report: Parameters<NonNullable<typeof adapterOptions.onUsageLimits>>[0] & {
          readonly removedWindowIds?: ReadonlyArray<string>;
        } = {
          windows,
          checkedAt,
          ...(removedWindowIds.length > 0 ? { removedWindowIds } : {}),
        };
        yield* adapterOptions.onUsageLimits(report);
      }
    }).pipe(Effect.orDie);

  const onTokenUsageUpdated: CodexOps["onTokenUsageUpdated"] = (payload) =>
    Effect.gen(function* () {
      accumulateCodexTurnTokenUsage(
        ops.usageStateForThread(payload.threadId),
        payload.turnId,
        payload.tokenUsage,
      );
      yield* withActiveOrBufferedTurn(payload.threadId, payload.turnId, () =>
        Effect.gen(function* () {
          const context = (yield* Ref.get(activeTurns)).get(payload.turnId);
          if (context === undefined) {
            return;
          }
          const now = yield* DateTime.now;
          yield* ops.emitProviderEvent({
            type: "provider_turn.updated",
            driver: CODEX_PROVIDER,
            threadId: context.projectionThreadId,
            providerTurn: {
              id: context.providerTurnId,
              providerThreadId: context.providerThread.id,
              nodeId: context.providerNodeId,
              runAttemptId: context.subagent === null ? context.input.attemptId : null,
              nativeTurnRef: strongNativeRef(CODEX_PROVIDER, payload.turnId),
              ordinal: context.providerTurnOrdinal,
              status: "running",
              startedAt: context.startedAt,
              completedAt: null,
              tokenUsage: codexProviderTurnTokenUsage(payload.tokenUsage, DateTime.formatIso(now)),
            },
          });
        }),
      );
    }).pipe(Effect.orDie);

  const onThreadSettingsUpdated: CodexOps["onThreadSettingsUpdated"] = (payload) =>
    Effect.sync(() => reroutedThreads.delete(payload.threadId)).pipe(
      Effect.andThen(
        ops.updateSubagentSelection(
          payload.threadId,
          payload.threadSettings.model,
          payload.threadSettings.effort,
          payload.threadSettings.serviceTier,
        ),
      ),
    );

  const onModelRerouted: CodexOps["onModelRerouted"] = (payload) =>
    Effect.sync(() => {
      reroutedTurnModels.set(payload.turnId, payload.toModel);
      reroutedThreads.add(payload.threadId);
    }).pipe(Effect.andThen(ops.updateSubagentSelection(payload.threadId, payload.toModel)));

  const onMcpStartupStatusUpdated: CodexOps["onMcpStartupStatusUpdated"] = (payload) =>
    Effect.gen(function* () {
      if (payload.threadId == null) return;
      const starting = startingMcpServers.get(payload.threadId) ?? new Set<string>();
      if (payload.status === "starting") starting.add(payload.name);
      else starting.delete(payload.name);
      const turnOpen = (yield* ops.findActiveTurnByNativeThreadId(payload.threadId)) !== undefined;
      if (starting.size === 0 || turnOpen) startingMcpServers.delete(payload.threadId);
      else startingMcpServers.set(payload.threadId, starting);
      yield* ops.reportStartupPhase();
      const failures =
        mcpStartupFailures.get(payload.threadId) ?? new Map<string, CodexMcpStartupFailure>();
      if (payload.status === "failed") {
        failures.set(payload.name, {
          message: payload.error?.trim() || `MCP server ${payload.name} failed to start.`,
        });
        mcpStartupFailures.set(payload.threadId, failures);
      } else {
        failures.delete(payload.name);
        if (failures.size === 0) mcpStartupFailures.delete(payload.threadId);
        return;
      }
      const context = yield* ops.findActiveTurnByNativeThreadId(payload.threadId);
      if (context !== undefined) yield* ops.emitMcpStartupFailures(context);
    });

  const onHookCompleted: CodexOps["onHookCompleted"] = (payload) =>
    Effect.gen(function* () {
      if (payload.turnId == null || payload.run.status !== "stopped") return;
      const context = (yield* Ref.get(activeTurns)).get(payload.turnId);
      if (context?.providerThread.nativeThreadRef?.nativeId !== payload.threadId) return;
      const reason = payload.run.entries
        .filter((entry) => entry.kind === "stop")
        .map((entry) => entry.text.trim())
        .filter(Boolean)
        .join("\n");
      if (!reason) return;
      const source = payload.run.source === undefined ? "" : ` (${payload.run.source})`;
      context.hookStopReason = `${payload.run.eventName} hook${source}: ${reason}`;
    });

  const onTurnStarted: CodexOps["onTurnStarted"] = (payload) =>
    Effect.gen(function* () {
      const context = (yield* Ref.get(activeTurns)).get(payload.turn.id);
      if (context !== undefined) {
        if (context.nativeStartReady !== undefined) {
          yield* Deferred.succeed(context.nativeStartReady, undefined);
        }
        return;
      }
      const pendingRootTurn = (yield* Ref.get(pendingRootTurns)).get(payload.threadId);
      if (pendingRootTurn !== undefined) {
        yield* ops.admitPendingRootTurn(payload.threadId, pendingRootTurn, payload.turn);
        return;
      }
      const goalHold = goalHolds.get(payload.threadId);
      if (goalHold !== undefined) {
        goalHolds.delete(payload.threadId);
        yield* ops.emitProviderEvent({
          type: "provider_turn.updated",
          driver: CODEX_PROVIDER,
          threadId: goalHold.context.projectionThreadId,
          providerTurn: goalHold.completedTurn,
        });
        const next = yield* ops.registerRootTurn({
          turnInput: {
            ...goalHold.context.input,
            providerTurnOrdinal: goalHold.context.providerTurnOrdinal + 1,
          },
          nativeTurnId: payload.turn.id,
          startedAt: codexTimestamp(payload.turn.startedAt),
        });
        const goalRun = continuedRuns.get(goalHold.context.providerTurnId) ?? [goalHold.context];
        goalRun.push(next);
        continuedRuns.set(goalHold.context.providerTurnId, goalRun);
        continuedRuns.set(next.providerTurnId, goalRun);
        yield* Deferred.succeed(goalHold.next, next);
        return;
      }
      // Pause orphan goal turns so they cannot work without an owning run.
      if (
        rootProviderThreads.has(payload.threadId) &&
        (goalsByNativeThread.get(payload.threadId)?.status === "active" ||
          goalStops.has(payload.threadId))
      ) {
        yield* Effect.logWarning("orchestration-v2.codex-goal-turn-without-run", {
          nativeThreadId: payload.threadId,
          nativeTurnId: payload.turn.id,
        });
        yield* client
          .request("thread/goal/set", { threadId: payload.threadId, status: "paused" })
          .pipe(
            ops.withAppServerDeadline("thread/goal/set"),
            Effect.catch((cause) =>
              Effect.logWarning("orchestration-v2.codex-goal-pause-failed", { cause }),
            ),
            Effect.andThen(
              client
                .request("turn/interrupt", {
                  threadId: payload.threadId,
                  turnId: payload.turn.id,
                })
                .pipe(ops.withAppServerDeadline("turn/interrupt")),
            ),
            Effect.catch((cause) =>
              Effect.logWarning("orchestration-v2.codex-goal-turn-stop-failed", { cause }),
            ),
            Effect.forkIn(scope),
          );
        return;
      }
      yield* ops.rememberSubagentTurnStarted({
        nativeThreadId: payload.threadId,
        nativeTurnId: payload.turn.id,
        startedAt: codexTimestamp(payload.turn.startedAt),
      });
    }).pipe(Effect.orDie, turnTerminalizationPermit.withPermits(1));

  const onGoalUpdated: CodexOps["onGoalUpdated"] = (payload) =>
    Effect.gen(function* () {
      goalsByNativeThread.set(payload.threadId, providerGoalFromCodex(payload.goal));
      yield* ops.emitGoalUpdate(payload.threadId);
      if (payload.goal.status !== "active") yield* ops.releaseGoalHold(payload.threadId);
    }).pipe(turnTerminalizationPermit.withPermits(1));

  const onGoalCleared: CodexOps["onGoalCleared"] = (payload) =>
    Effect.gen(function* () {
      goalsByNativeThread.set(payload.threadId, null);
      yield* ops.emitGoalUpdate(payload.threadId);
      yield* ops.releaseGoalHold(payload.threadId);
    }).pipe(turnTerminalizationPermit.withPermits(1));

  const onError: CodexOps["onError"] = (payload) =>
    withActiveOrBufferedTurn(payload.threadId, payload.turnId, () =>
      Effect.gen(function* () {
        const context = (yield* Ref.get(activeTurns)).get(payload.turnId);
        if (context === undefined) {
          return;
        }
        const notificationCode = codexErrorInfoCode(payload.error.codexErrorInfo);
        if (!payload.willRetry) {
          context.latestProviderFailure = {
            nativeMessage: payload.error.message,
            nativeCode: notificationCode,
            ...(payload.error.codexErrorInfo === undefined
              ? {}
              : { errorInfo: payload.error.codexErrorInfo }),
            failure: withCodexManagedFailure(
              makeProviderFailure({
                message: payload.error.additionalDetails?.trim() || payload.error.message,
                code: notificationCode,
                class: codexTerminalFailureClass(payload.error.codexErrorInfo, notificationCode),
              }),
              payload.error,
            ),
          };
          return;
        }
        const updatedAt = yield* DateTime.now;
        const previous = (yield* Ref.get(providerRetries)).get(context.providerTurnId);
        if (previous?.expiryWatch !== undefined) {
          yield* Fiber.interrupt(previous.expiryWatch);
        }
        const progress = parseCodexRetryProgress(payload.error.message);
        const retry: OrchestrationV2ProviderRetry = {
          attempt: progress?.attempt ?? (previous?.retry.attempt ?? 0) + 1,
          // Codex drops the count once it starts waiting for the network, which has no limit.
          maxAttempts: progress?.maxAttempts ?? null,
          retryDelayMs: null,
        };
        const code = codexErrorInfoCode(payload.error.codexErrorInfo);
        const additionalDetails = payload.error.additionalDetails?.trim();
        const failure = withCodexManagedFailure(
          makeProviderFailure({
            message:
              additionalDetails === undefined || additionalDetails.length === 0
                ? payload.error.message
                : additionalDetails,
            code,
            class: codexUsageLimitError(code, payload.error.codexErrorInfo)
              ? "usage_limit"
              : code?.startsWith("http") === true || code?.startsWith("responseStream") === true
                ? "transport_error"
                : "provider_error",
            retryable: true,
          }),
          payload.error,
        );
        const itemOrdinal =
          previous?.itemOrdinal ??
          (yield* ops.resolveItemOrdinal(context, codexFailureItemKey(context)));
        const state: ActiveCodexProviderRetry = {
          id: previous === undefined ? codexFailureItemId(context) : previous.id,
          ...(previous?.context === undefined ? {} : { context: previous.context }),
          nativeMessage: payload.error.message,
          nativeCode: code,
          nativeDetails: additionalDetails
            ? (payload.error.additionalDetails ?? additionalDetails)
            : payload.error.message,
          ...(payload.error.codexErrorInfo === undefined
            ? {}
            : { errorInfo: payload.error.codexErrorInfo }),
          retry,
          failure,
          startedAt: previous?.startedAt ?? updatedAt,
          itemOrdinal,
        };
        yield* Ref.update(providerRetries, (current) => {
          const updated = new Map(current);
          updated.set(context.providerTurnId, state);
          return updated;
        });
        const expiryWatch = yield* ops
          .failStalledProviderRetry(context, state, payload.error.codexErrorInfo)
          .pipe(
            // Every notice aims at the same deadline, so repeated notices cannot extend it.
            Effect.delay(
              Math.max(
                0,
                PROVIDER_RETRY_BUDGET_MS -
                  (DateTime.toEpochMillis(updatedAt) - DateTime.toEpochMillis(state.startedAt)),
              ),
            ),
            Effect.forkIn(scope, { startImmediately: true }),
          );
        state.expiryWatch = expiryWatch;
        yield* ops.emitProviderEvent({
          type: "turn_item.updated",
          driver: CODEX_PROVIDER,
          turnItem: codexRetryTurnItem(context, state, "running", updatedAt),
        });
      }),
    ).pipe(Effect.orDie);

  const evictNativeThreadState: CodexOps["evictNativeThreadState"] = Effect.fnUntraced(function* (
    nativeThreadId: string,
  ) {
    ctx.state.deferredThreadNames.delete(nativeThreadId);
    ctx.state.appliedThreadNames.delete(nativeThreadId);
    mcpStartupFailures.delete(nativeThreadId);
    if (startingMcpServers.delete(nativeThreadId)) {
      yield* ops.reportStartupPhase();
    }
    reroutedThreads.delete(nativeThreadId);
    sessionApprovals.delete(nativeThreadId);
    subagentSelections.delete(nativeThreadId);
    goalUpdatesHeld.delete(nativeThreadId);
    goalsPausedForWake.delete(nativeThreadId);
    if (!goalHolds.has(nativeThreadId) && !goalActivations.has(nativeThreadId)) {
      goalsByNativeThread.delete(nativeThreadId);
    }
    yield* Ref.update(threadsAwaitingContextRestore, (current) => {
      if (!current.has(nativeThreadId)) return current;
      const next = new Set(current);
      next.delete(nativeThreadId);
      return next;
    });
    yield* Ref.update(additionalContextByThread, (current) => {
      if (!current.has(nativeThreadId)) return current;
      const next = new Map(current);
      next.delete(nativeThreadId);
      return next;
    });
    yield* Ref.update(pendingSubagentTurns, (current) => {
      if (!current.has(nativeThreadId)) return current;
      const next = new Map(current);
      next.delete(nativeThreadId);
      return next;
    });
    const active = yield* Ref.get(activeTurns);
    const settled = yield* Ref.get(settledTurns);
    const hasActiveTurn = Array.from(active.values()).some(
      (context) => context.providerThread.nativeThreadRef?.nativeId === nativeThreadId,
    );
    const hasSettledTurn = Array.from(settled.values()).some(
      (context) => context.providerThread.nativeThreadRef?.nativeId === nativeThreadId,
    );
    if (!hasActiveTurn) {
      turnTokenUsageByThread.delete(nativeThreadId);
    }
    if (!hasActiveTurn && !hasSettledTurn) {
      rootProviderThreads.delete(nativeThreadId);
      appThreadByNativeThread.delete(nativeThreadId);
    }
    const evictedProviderThreadIds: Array<string> = [];
    yield* Ref.update(subagentThreads, (current) => {
      let changed = false;
      const next = new Map(current);
      for (const [childNativeId, entry] of current) {
        const belongs =
          childNativeId === nativeThreadId ||
          entry.parentContext.providerThread.nativeThreadRef?.nativeId === nativeThreadId;
        if (!belongs || isOrchestrationV2WorkActive(entry.task.status)) continue;
        const childHasLiveTurn = Array.from(entry.nativeTurnIds).some(
          (turnId) => active.has(turnId) || settled.has(turnId),
        );
        if (childHasLiveTurn) continue;
        next.delete(childNativeId);
        evictedProviderThreadIds.push(String(entry.providerThread.id));
        changed = true;
      }
      return changed ? next : current;
    });
    if (evictedProviderThreadIds.length > 0) {
      yield* Ref.update(nextProviderTurnOrdinals, (current) => {
        let changed = false;
        const next = new Map(current);
        for (const providerThreadId of evictedProviderThreadIds) {
          if (next.delete(providerThreadId)) changed = true;
        }
        return changed ? next : current;
      });
    }
    for (const [turnId, turns] of continuedRuns) {
      const allForThread = turns.every(
        (context) =>
          context.providerThread.nativeThreadRef?.nativeId === nativeThreadId &&
          !active.has(context.nativeTurnId) &&
          !settled.has(context.nativeTurnId),
      );
      if (allForThread) continuedRuns.delete(turnId);
    }
  });

  // Unloading an idle thread kills its terminals without completing
  // their command items, while the shared provider session stays alive.
  const onThreadClosed: CodexOps["onThreadClosed"] = (payload) =>
    Effect.gen(function* () {
      const closing = threadClosings.get(payload.threadId);
      threadClosings.delete(payload.threadId);
      if (ctx.state.loadedBackgroundCompaction.get(payload.threadId) !== "unloaded") {
        ctx.state.loadedBackgroundCompaction.delete(payload.threadId);
      }
      if (closing !== undefined) yield* Deferred.succeed(closing, undefined);
      const completedAt = yield* DateTime.now;
      const settled = yield* Ref.get(settledTurns);
      for (const [turnId, routes] of unknownOutcomeCommandItemsByTurn) {
        // A native turn belongs to one native thread. Other persistent tools
        // can still retain its context and see late command notifications.
        if (routes.values().next().value?.nativeThreadId !== payload.threadId) continue;
        unknownOutcomeCommandItemsByTurn.delete(turnId);
        const context = settled.get(turnId);
        if (context) context.closedCommandItemIds = new Set(routes.keys());
      }
      for (const context of settled.values()) {
        if (context.providerThread.nativeThreadRef?.nativeId !== payload.threadId) continue;
        const commands = (yield* Ref.get(runningCommandItemsByTurn)).get(context.nativeTurnId);
        if (commands !== undefined) {
          context.closedCommandItemIds = new Set([
            ...(context.closedCommandItemIds ?? []),
            ...commands.keys(),
          ]);
        }
        yield* ops.terminalizeRunningCommandItems(
          context,
          context.nativeTurnId,
          "interrupted",
          completedAt,
        );
        yield* Ref.update(runningCommandItemsByTurn, (current) => {
          const updated = new Map(current);
          updated.delete(context.nativeTurnId);
          return updated;
        });
        yield* ops.releaseSettledTurnIfIdle(context.nativeTurnId);
      }
      yield* evictNativeThreadState(payload.threadId);
    }).pipe(Effect.orDie, turnTerminalizationPermit.withPermits(1));

  const markSteerRecorded = (
    context: ActiveCodexTurnContext,
    threadId: string,
    clientId: string | null | undefined,
  ) => {
    if (
      clientId == null ||
      context.subagent !== null ||
      context.providerThread.nativeThreadRef?.nativeId !== threadId
    )
      return Effect.void;
    const steer = context.pendingSteers?.get(clientId);
    if (steer === undefined) return Effect.void;
    context.pendingSteers?.delete(clientId);
    return ops.emitProviderEvent({ ...steer, status: "completed" });
  };

  const handleItemStarted = (payload: Parameters<CodexOps["onItemStarted"]>[0]) =>
    Effect.gen(function* () {
      const context = (yield* Ref.get(activeTurns)).get(payload.turnId);
      if (context === undefined) {
        return;
      }

      if (payload.item.type === "contextCompaction") {
        yield* ops.emitCompactionItem(
          context,
          payload.item.id,
          "running",
          DateTime.makeUnsafe(payload.startedAtMs),
        );
        return;
      }

      if (payload.item.type === "userMessage") {
        context.promptPending = false;
        yield* markSteerRecorded(context, payload.threadId, payload.item.clientId);
        yield* ops.emitSubagentUserMessage(
          context,
          payload.item,
          DateTime.makeUnsafe(payload.startedAtMs),
        );
        return;
      }

      if (payload.item.type === "subAgentActivity") {
        ops.markSubagentUsage(context);
        yield* ops.registerSubagentActivity({
          context,
          item: payload.item,
        });
        return;
      }

      yield* ops.completeProviderRetry(context, yield* DateTime.now);
      if (payload.item.type !== "reasoning") {
        yield* ops.resolveItemPosition(
          context,
          payload.item.id,
          DateTime.makeUnsafe(payload.startedAtMs),
        );
      }

      if (payload.item.type === "fileChange") {
        context.fileChangeKindsByItem.set(
          payload.item.id,
          Object.fromEntries(payload.item.changes.map(({ path, kind }) => [path, kind])),
        );
        return;
      }

      if (payload.item.type === "agentMessage") {
        if (payload.item.phase != null)
          context.messagePhases.set(payload.item.id, payload.item.phase);
        if (payload.item.delivery === "async") context.asyncMessageIds.add(payload.item.id);
        if (
          payload.item.delivery !== "async" &&
          (payload.item.phase == null || payload.item.phase === "final_answer")
        ) {
          yield* Ref.update(finalAnswerItemIdsByTurn, (current) => {
            const updated = new Map(current);
            const itemIds = new Set(updated.get(payload.turnId) ?? []);
            itemIds.add(payload.item.id);
            updated.set(payload.turnId, itemIds);
            return updated;
          });
        }
        return;
      }

      if (payload.item.type === "imageGeneration") {
        if (!(yield* Ref.get(interruptingNativeTurns)).has(payload.turnId)) {
          ops.imageTurn(payload.turnId).running.set(payload.item.id, {
            revisedPrompt: payload.item.revisedPrompt ?? null,
            transparentBackground: payload.item.transparentBackground ?? null,
          });
          yield* ops.emitImageGenerationItem(context, payload.item, false);
          yield* ops.emitImageWorkState(context, true);
        }
        return;
      }

      if (payload.item.type === "commandExecution") {
        if (!codexItemStatus(payload.item.status).completed) {
          yield* ops.trackRunningCommandItem(payload.turnId, {
            id: payload.item.id,
            command: payload.item.command,
            ...(payload.item.aggregatedOutput === null ||
            payload.item.aggregatedOutput === undefined
              ? {}
              : { aggregatedOutput: payload.item.aggregatedOutput }),
            ...(typeof payload.item.processId === "string"
              ? { processId: payload.item.processId }
              : {}),
          });
        }
        const artifacts = yield* ops.buildCommandExecutionArtifacts(context, payload.item);
        yield* emitItemArtifacts(ops.emitProviderEvent, CODEX_PROVIDER, artifacts);
        yield* ops.reportSubagentProgress(context, payload.item.command);
        return;
      }

      if (payload.item.type === "mcpToolCall" || payload.item.type === "dynamicToolCall") {
        if (!codexItemStatus(payload.item.status).completed) {
          yield* ops.trackRunningDynamicTool(payload.turnId, payload.item);
        }
        const artifacts = yield* ops.buildDynamicToolArtifacts(context, payload.item);
        yield* emitItemArtifacts(ops.emitProviderEvent, CODEX_PROVIDER, artifacts);
        if (artifacts.turnItem.type === "dynamic_tool") {
          yield* ops.reportSubagentProgress(
            context,
            artifacts.turnItem.title ?? artifacts.turnItem.toolName,
          );
        }
        return;
      }

      if (payload.item.type !== "webSearch") {
        return;
      }

      context.runningWebSearchItems.set(payload.item.id, payload.item);
      const artifacts = yield* ops.buildWebSearchArtifacts({
        context,
        item: payload.item,
        status: "running",
      });
      yield* emitItemArtifacts(ops.emitProviderEvent, CODEX_PROVIDER, artifacts);
    });

  const onItemStarted: CodexOps["onItemStarted"] = (payload) =>
    withActiveOrBufferedTurn(payload.threadId, payload.turnId, () =>
      handleItemStarted(payload).pipe(Effect.orDie),
    );

  // Child lifecycle updates and commands routed after settlement carry their own target.
  const itemCompletionNeedsTurn = ({
    item,
    turnId,
  }: Parameters<CodexOps["onItemCompleted"]>[0]): boolean => {
    if (item.type === "subAgentActivity") return item.kind === "started";
    if (item.type === "collabAgentToolCall") return item.tool === "spawnAgent";
    return unknownOutcomeCommandItemsByTurn.get(turnId)?.has(item.id) !== true;
  };

  const handleItemCompleted = (payload: Parameters<CodexOps["onItemCompleted"]>[0]) =>
    Effect.gen(function* () {
      if (payload.item.type === "contextCompaction")
        yield* Ref.update(threadsAwaitingContextRestore, (current) =>
          new Set(current).add(payload.threadId),
        );
      if (
        (payload.item.type === "subAgentActivity" || payload.item.type === "collabAgentToolCall") &&
        (yield* Ref.get(terminalizedNonCompletedNativeTurns)).has(payload.turnId)
      )
        return;
      // Child lifecycle notifications outlive the parent's turn context.
      if (payload.item.type === "subAgentActivity" && payload.item.kind !== "started") {
        yield* ops.registerSubagentActivity({ item: payload.item });
        return;
      }
      if (payload.item.type === "collabAgentToolCall" && payload.item.tool !== "spawnAgent") {
        yield* ops.updateSubagentStates({ item: payload.item });
        return;
      }
      if (payload.item.type === "commandExecution") {
        const routes = unknownOutcomeCommandItemsByTurn.get(payload.turnId);
        const route = routes?.get(payload.item.id);
        if (route && route.nativeThreadId !== payload.threadId) return;
        const resolved = route
          ? { context: route, settled: true }
          : yield* lookupItemEventContext(payload.turnId);
        if (resolved === undefined) return;
        const { context, settled } = resolved;
        if ("closedCommandItemIds" in context && context.closedCommandItemIds?.has(payload.item.id))
          return;
        const turnDrained = yield* ops.clearRunningCommandItem(payload.turnId, payload.item.id);
        if (route && routes) {
          routes.delete(payload.item.id);
          if (!routes.size) unknownOutcomeCommandItemsByTurn.delete(payload.turnId);
        }
        const artifacts = yield* ops.buildCommandExecutionArtifacts(context, payload.item);
        yield* ops.emitProviderEvent({
          type: "node.updated",
          driver: CODEX_PROVIDER,
          node: artifacts.node,
        });
        yield* ops.emitProviderEvent({
          type: "turn_item.updated",
          driver: CODEX_PROVIDER,
          turnItem: artifacts.turnItem,
          ...(route !== undefined ? { sessionScoped: true } : {}),
        });
        if (settled) {
          if (
            ("placement" in context ? context.root : context.subagent === null) &&
            continuationRequests !== undefined &&
            !(yield* Ref.get(interruptingNativeTurns)).has(payload.turnId)
          ) {
            const alreadyOffered = yield* Ref.modify(offeredContinuationItemsByTurn, (current) => {
              const items = current.get(payload.turnId);
              if (items !== undefined && items.has(payload.item.id)) {
                return [true, current] as const;
              }
              const updated = new Map(current);
              const updatedItems = new Set(items ?? []);
              updatedItems.add(payload.item.id);
              updated.set(payload.turnId, updatedItems);
              while (updated.size > MAX_OFFERED_CONTINUATION_TURNS) {
                const oldest = updated.keys().next().value;
                if (oldest === undefined) break;
                updated.delete(oldest);
              }
              return [false, updated] as const;
            });
            if (!alreadyOffered) {
              yield* continuationRequests.offer({
                threadId:
                  "placement" in context ? context.placement.threadId : context.projectionThreadId,
                providerThreadId:
                  "placement" in context
                    ? context.placement.providerThreadId
                    : context.providerThread.id,
                driver: CODEX_PROVIDER,
                // Codex starts a new turn from this text, so nothing is buffered.
                delivery: "message_text",
                detail: codexBackgroundCommandDetail(payload.item),
                notification: {
                  ...backgroundWorkNotification([
                    {
                      kind: "command",
                      label: payload.item.command,
                      outcome:
                        payload.item.exitCode === 0
                          ? "completed"
                          : payload.item.exitCode == null
                            ? "unknown"
                            : "failed",
                      exitCode: payload.item.exitCode ?? undefined,
                    },
                  ]),
                  detail: payload.item.command,
                },
              });
            }
          }
          if (turnDrained) {
            yield* ops.releaseSettledTurnIfIdle(payload.turnId);
          }
        }
        return;
      }

      const resolved = yield* lookupItemEventContext(payload.turnId);
      if (resolved === undefined) {
        return;
      }
      const { context, settled } = resolved;

      if (payload.item.type === "reasoning") {
        yield* ops.completeReasoning(payload.turnId, payload.item);
        return;
      }

      if (payload.item.type === "contextCompaction") {
        yield* ops.emitCompactionItem(
          context,
          payload.item.id,
          "completed",
          DateTime.makeUnsafe(payload.completedAtMs),
        );
        return;
      }

      if (payload.item.type === "userMessage") {
        context.promptPending = false;
        if (!settled) yield* markSteerRecorded(context, payload.threadId, payload.item.clientId);
        if (yield* ops.emitSubagentUserMessage(context, payload.item)) {
          return;
        }
      }

      if (payload.item.type === "mcpToolCall" || payload.item.type === "dynamicToolCall") {
        yield* ops.clearRunningDynamicTool(payload.turnId, payload.item.id);
        const appResourceUri = codexMcpAppResourceUri(payload.item);
        if (appResourceUri !== undefined && payload.item.type === "mcpToolCall") {
          yield* ops.captureMcpApp(context, payload.turnId, payload.item, appResourceUri);
          return;
        }
        const artifacts = yield* ops.buildDynamicToolArtifacts(context, payload.item);
        yield* emitItemArtifacts(ops.emitProviderEvent, CODEX_PROVIDER, artifacts);
        if (settled) {
          yield* ops.releaseSettledTurnIfIdle(payload.turnId);
        }
        return;
      }

      if (payload.item.type === "fileChange") {
        context.fileChangeKindsByItem.delete(payload.item.id);
        const artifacts = yield* ops.buildFileChangeArtifacts(context, payload.item);
        if (artifacts === null) {
          return;
        }
        yield* emitItemArtifacts(ops.emitProviderEvent, CODEX_PROVIDER, artifacts);
        return;
      }

      if (payload.item.type === "webSearch") {
        context.runningWebSearchItems.delete(payload.item.id);
        const artifacts = yield* ops.buildWebSearchArtifacts({
          context,
          item: payload.item,
          status: "completed",
        });
        yield* emitItemArtifacts(ops.emitProviderEvent, CODEX_PROVIDER, artifacts);
        return;
      }

      if (payload.item.type === "plan") {
        yield* ops.planDeltas.complete({
          turnId: payload.turnId,
          itemId: payload.item.id,
          ...(payload.item.text.length > 0 ? { finalText: payload.item.text } : {}),
        });
        return;
      }

      if (payload.item.type === "collabAgentToolCall") {
        if (payload.item.tool === "spawnAgent") ops.markSubagentUsage(context);
        yield* ops.registerSubagentThreads({
          context,
          item: payload.item,
        });
        yield* ops.updateSubagentStates({
          item: payload.item,
        });
        return;
      }

      if (payload.item.type === "subAgentActivity") {
        ops.markSubagentUsage(context);
        yield* ops.registerSubagentActivity({
          context,
          item: payload.item,
        });
        return;
      }

      if (payload.item.type === "imageGeneration") {
        if ((yield* Ref.get(interruptingNativeTurns)).has(payload.turnId)) return;
        yield* ops.emitImageGenerationItem(context, payload.item, true);
        const { id, savedPath, status, failure } = payload.item;
        const state = ops.imageTurn(payload.turnId);
        if (savedPath?.trim() && status === "completed" && failure == null) {
          state.saved.set(id, savedPath);
        }
        // Idle release runs concurrently, so keep this work pending through projection.
        if (settled) {
          yield* ops.projectGeneratedImages(context, payload.turnId);
        }
        state.running.delete(id);
        yield* ops.emitImageWorkState(context, state.running.size > 0 || state.saved.size > 0);
        if (settled) {
          yield* ops.releaseSettledTurnIfIdle(payload.turnId);
        }
        return;
      }

      if (payload.item.type === "imageView") {
        const artifacts = yield* ops.buildDynamicToolArtifacts(context, {
          type: "dynamicToolCall",
          id: payload.item.id,
          tool: "view_image",
          arguments: { path: payload.item.path },
          status: "completed",
        });
        yield* ops.emitProviderEvent({
          type: "node.updated",
          driver: CODEX_PROVIDER,
          node: artifacts.node,
        });
        yield* ops.emitProviderEvent({
          type: "turn_item.updated",
          driver: CODEX_PROVIDER,
          turnItem: { ...artifacts.turnItem, viewedImagePath: payload.item.path },
        });
        return;
      }

      if (payload.item.type !== "agentMessage") {
        return;
      }

      if (payload.item.delivery === "async" && payload.item.questions?.length) {
        const artifacts = yield* ops.buildUserInputRequestArtifacts({
          context,
          nativeItemId: payload.item.id,
          nativeRequestId: `async:${payload.item.id}`,
          responseMode: "message",
          questions: payload.item.questions.map((question, index) => ({
            id: String(index),
            header: "Question",
            question: question.title,
            isOther: true,
            options: (question.options ?? []).map((label) => ({ label, description: "" })),
          })),
        });
        yield* emitItemArtifacts(ops.emitProviderEvent, CODEX_PROVIDER, artifacts);
        yield* ops.emitProviderEvent({
          type: "runtime_request.updated",
          driver: CODEX_PROVIDER,
          threadId: artifacts.node.threadId,
          runtimeRequest: artifacts.request,
        });
        yield* Ref.update(finalAnswerItemIdsByTurn, (current) => {
          const ids = current.get(payload.turnId);
          if (!ids?.has(payload.item.id)) return current;
          const next = new Map(current);
          const remaining = new Set(ids);
          remaining.delete(payload.item.id);
          if (remaining.size === 0) next.delete(payload.turnId);
          else next.set(payload.turnId, remaining);
          return next;
        });
        return;
      }

      if (payload.item.phase != null)
        context.messagePhases.set(payload.item.id, payload.item.phase);
      if (payload.item.delivery === "async") context.asyncMessageIds.add(payload.item.id);
      const finalAnswer =
        !context.asyncMessageIds.has(payload.item.id) &&
        (payload.item.phase == null || payload.item.phase === "final_answer");
      if (finalAnswer) {
        yield* Ref.update(finalAnswerItemIdsByTurn, (current) => {
          const updated = new Map(current);
          const itemIds = new Set(updated.get(payload.turnId) ?? []);
          itemIds.add(payload.item.id);
          updated.set(payload.turnId, itemIds);
          return updated;
        });
      }
      const completedTextsBefore =
        (yield* Ref.get(completedFinalAnswerTextsByTurn)).get(payload.turnId) ?? new Set<string>();
      const text = yield* ops.agentMessageDeltas.complete({
        turnId: payload.turnId,
        itemId: payload.item.id,
        ...(payload.item.text ? { finalText: payload.item.text } : {}),
      });
      yield* Ref.update(finalAnswerItemIdsByTurn, (current) => {
        const itemIds = current.get(payload.turnId);
        if (itemIds === undefined || !itemIds.has(payload.item.id)) {
          return current;
        }
        const updated = new Map(current);
        const remainingItemIds = new Set(itemIds);
        remainingItemIds.delete(payload.item.id);
        if (remainingItemIds.size === 0) {
          updated.delete(payload.turnId);
        } else {
          updated.set(payload.turnId, remainingItemIds);
        }
        return updated;
      });
      const emitted =
        !finalAnswer ||
        completedTextsBefore.size === 0 ||
        (text.length > 0 && !completedTextsBefore.has(text));
      if (emitted && context.subagent !== null && finalAnswer) {
        yield* ops.emitSubagentTaskUpdate({
          subagent: context.subagent,
          status: context.subagent.task.status,
          result: text,
        });
      }
    });

  const onItemCompleted: CodexOps["onItemCompleted"] = (payload) =>
    turnTerminalizationPermit
      .withPermits(1)(
        Effect.gen(function* () {
          if (payload.item.type === "contextCompaction") {
            yield* Ref.update(threadsAwaitingContextRestore, (current) =>
              new Set(current).add(payload.threadId),
            );
          }
          if (
            !itemCompletionNeedsTurn(payload) ||
            (yield* lookupItemEventContext(payload.turnId)) !== undefined
          ) {
            yield* handleItemCompleted(payload);
            return;
          }
          yield* ops.bufferEarlyTurnEvent(payload.threadId, payload.turnId, () =>
            handleItemCompleted(payload).pipe(Effect.orDie),
          );
        }),
      )
      .pipe(Effect.orDie);

  const onTurnCompleted: CodexOps["onTurnCompleted"] = (payload) =>
    Effect.gen(function* () {
      const compacted = yield* Ref.modify(threadsAwaitingContextRestore, (current) => {
        if (!current.has(payload.threadId)) return [false, current] as const;
        const next = new Set(current);
        next.delete(payload.threadId);
        return [true, next] as const;
      });
      if (compacted && !ctx.cell.compactionKeepsAdditionalContext)
        // Fork requests off the notification reader so it can read their responses.
        yield* ops
          .restoreAdditionalContext(payload.threadId)
          .pipe(Effect.forkIn(scope, { startImmediately: true }));
      const nativeStatus = mapCodexTurnStatus(payload.turn.status);
      const status =
        nativeStatus === "completed" &&
        (yield* Ref.get(interruptingNativeTurns)).has(payload.turn.id)
          ? "interrupted"
          : nativeStatus;
      const outcome = {
        status,
        completedAt: codexTimestamp(payload.turn.completedAt),
        ...(payload.turn.error?.message === undefined
          ? {}
          : {
              failureMessage: payload.turn.error.message,
              ...(payload.turn.error.codexErrorInfo == null
                ? {}
                : { failureErrorInfo: payload.turn.error.codexErrorInfo }),
            }),
      };
      const promptDroppedCandidate =
        nativeStatus === "interrupted" &&
        !payload.turn.items.some((item) => item.type === "userMessage");
      const context = yield* turnTerminalizationPermit.withPermits(1)(
        Effect.gen(function* () {
          const active = (yield* Ref.get(activeTurns)).get(payload.turn.id);
          if (active !== undefined) {
            return active;
          }
          const pendingRoot = (yield* Ref.get(pendingRootTurns)).get(payload.threadId);
          if (pendingRoot !== undefined) {
            pendingRoot.terminal = {
              nativeTurnId: payload.turn.id,
              ...outcome,
              promptDroppedCandidate,
            };
            return undefined;
          }
          // Only retain a terminal for a matching child start awaiting its spawn record.
          yield* Ref.update(pendingSubagentTurns, (current) => {
            const starts = current.get(payload.threadId);
            if (!starts?.some((start) => start.nativeTurnId === payload.turn.id)) return current;
            return new Map(current).set(
              payload.threadId,
              starts.map((start) =>
                start.nativeTurnId === payload.turn.id ? { ...start, terminal: outcome } : start,
              ),
            );
          });
          return undefined;
        }),
      );
      if (context === undefined) {
        return;
      }
      // Codex can acknowledge turn/start before recording the user message.
      const promptDropped = promptDroppedCandidate && context.promptPending === true;
      const terminal = {
        context,
        nativeTurnId: payload.turn.id,
        ...outcome,
        ...(promptDropped ? { promptDropped: true as const } : {}),
      };
      if (!(yield* ops.retryCapacityFailure(terminal))) yield* ops.finalizeCodexTurn(terminal);
    });

  return {
    evictNativeThreadState,
    onAgentMessageDelta,
    onCommandOutputDelta,
    onReasoningSummaryDelta,
    onReasoningTextDelta,
    onPlanDelta,
    onPlanUpdated,
    onRateLimitsUpdated,
    onTokenUsageUpdated,
    onThreadSettingsUpdated,
    onModelRerouted,
    onMcpStartupStatusUpdated,
    onHookCompleted,
    onTurnStarted,
    onGoalUpdated,
    onGoalCleared,
    onError,
    onThreadClosed,
    onItemStarted,
    onItemCompleted,
    onTurnCompleted,
  } satisfies Pick<
    CodexOps,
    | "evictNativeThreadState"
    | "onAgentMessageDelta"
    | "onCommandOutputDelta"
    | "onReasoningSummaryDelta"
    | "onReasoningTextDelta"
    | "onPlanDelta"
    | "onPlanUpdated"
    | "onRateLimitsUpdated"
    | "onTokenUsageUpdated"
    | "onThreadSettingsUpdated"
    | "onModelRerouted"
    | "onMcpStartupStatusUpdated"
    | "onHookCompleted"
    | "onTurnStarted"
    | "onGoalUpdated"
    | "onGoalCleared"
    | "onError"
    | "onThreadClosed"
    | "onItemStarted"
    | "onItemCompleted"
    | "onTurnCompleted"
  >;
};
