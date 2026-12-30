import { emitItemArtifacts, strongNativeRef } from "@hobotnica/provider-core/server/itemEnvelope";
import { completeCodexTurnTokenUsage } from "../../provider/CodexTurnTokenUsage.ts";
import type { OrchestrationV2ProviderTurn } from "@hobotnica/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Function from "effect/Function";
import * as Ref from "effect/Ref";
import { backgroundWorkNotification } from "@hobotnica/provider-core/server/notification";
import { makeProviderFailure } from "@hobotnica/provider-core/server/failure";
import * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import { CODEX_DRIVER_KIND as CODEX_PROVIDER } from "./codexIdentity.ts";
import { providerTurnStatusToTerminal, type CodexErrorInfo } from "./codexTurnOutcome.ts";
import type { ActiveCodexTurnContext, ActiveCodexProviderRetry } from "./CodexAdapterV2.types.ts";
import {
  codexRetryTurnItem,
  codexErrorInfoCode,
  codexFailureItemKey,
  codexFailureItemId,
  codexErrorHttpStatus,
} from "./CodexAdapterV2.failures.ts";
import { getNativeThreadId } from "./CodexAdapterV2.protocol.ts";
import { codexNativeSubagentDetail, codexNativeSubagentLabel } from "./CodexAdapterV2.items.ts";
import type { CodexOps, CodexSessionContext } from "./CodexAdapterV2.session.ts";

const CODEX_CAPACITY_MAX_RETRIES = 5;
const MAX_TERMINALIZED_NON_COMPLETED_TURNS = 4_096;

export const makeCodexFinalize = (ctx: CodexSessionContext) => {
  const { scope, client, adapterOptions } = ctx.adapter;
  const { continuationRequests } = adapterOptions;
  const {
    turnTerminalizationPermit,
    activeTurns,
    providerRetries,
    interruptingNativeTurns,
    terminalizedNonCompletedNativeTurns,
    continuedRuns,
    reasoningParts,
    imageTurns,
    goalActivations,
    goalsByNativeThread,
    capacityContinuations,
    turnWaiters,
    settledTurns,
    runningCommandItemsByTurn,
    runningDynamicToolsByTurn,
    completedFinalAnswerTextsByTurn,
    finalAnswerItemIdsByTurn,
    goalStops,
  } = ctx.state;
  const { ops } = ctx;

  const finalizeCodexTurn = (input: {
    readonly context: ActiveCodexTurnContext;
    readonly nativeTurnId: string;
    readonly status: OrchestrationV2ProviderTurn["status"];
    readonly completedAt: DateTime.Utc;
    readonly promptDropped?: true;
    readonly failureMessage?: string;
    readonly failureErrorInfo?: CodexErrorInfo;
    readonly continueRun?: boolean;
    readonly replayingChild?: true;
    readonly holdingPermit?: true;
    readonly stalledRetry?: {
      readonly state: ActiveCodexProviderRetry;
      readonly failure: NonNullable<ActiveCodexTurnContext["latestProviderFailure"]>;
    };
  }) =>
    // Capacity continuation, child registration, and pending-root admission already hold the permit.
    (input.continueRun || input.replayingChild || input.holdingPermit
      ? Function.identity
      : turnTerminalizationPermit.withPermits(1))(
      Effect.gen(function* () {
        const current = (yield* Ref.get(activeTurns)).get(input.nativeTurnId);
        if (current !== input.context) {
          return false;
        }
        if (input.stalledRetry !== undefined) {
          // Checked under the permit so item/started cannot clear the retry mid-finalize.
          const retries = yield* Ref.get(providerRetries);
          if (
            retries.get(input.context.providerTurnId) !== input.stalledRetry.state ||
            (yield* Ref.get(interruptingNativeTurns)).has(input.nativeTurnId)
          )
            return false;
          input.context.latestProviderFailure ??= input.stalledRetry.failure;
        }
        input.context.fileChangeKindsByItem.clear();
        const providerRetry = yield* Ref.modify(providerRetries, (current) => {
          const retry = current.get(input.context.providerTurnId);
          if (retry === undefined) {
            return [undefined, current] as const;
          }
          const updated = new Map(current);
          updated.delete(input.context.providerTurnId);
          return [retry, updated] as const;
        });
        if (
          providerRetry?.expiryWatch !== undefined &&
          input.stalledRetry?.state !== providerRetry
        ) {
          yield* Fiber.interrupt(providerRetry.expiryWatch);
        }
        if (
          providerRetry !== undefined &&
          !input.continueRun &&
          (providerRetry.context !== undefined ||
            input.status !== "failed" ||
            input.context.subagent !== null)
        ) {
          yield* ops.emitProviderEvent({
            type: "turn_item.updated",
            driver: CODEX_PROVIDER,
            turnItem: codexRetryTurnItem(
              input.context,
              providerRetry,
              input.status === "failed" &&
                providerRetry.context !== input.context &&
                providerRetry.context !== undefined
                ? "interrupted"
                : providerTurnStatusToTerminal(input.status),
              input.completedAt,
            ),
          });
        }
        if (input.status !== "completed" && !input.continueRun) {
          yield* Ref.update(terminalizedNonCompletedNativeTurns, (current) => {
            const updated = new Set(current);
            for (const turn of continuedRuns.get(input.context.providerTurnId) ?? [input.context]) {
              updated.delete(turn.nativeTurnId);
              updated.add(turn.nativeTurnId);
            }
            while (updated.size > MAX_TERMINALIZED_NON_COMPLETED_TURNS) {
              const oldest = updated.values().next().value;
              if (oldest === undefined) break;
              updated.delete(oldest);
            }
            return updated;
          });
        }
        yield* ops.agentMessageDeltas.flushTurn(input.nativeTurnId);
        yield* ops.reasoningDeltas.flushTurn(input.nativeTurnId);
        yield* ops.planDeltas.flushTurn(input.nativeTurnId);
        for (const [key, part] of reasoningParts) {
          if (part.turnId === input.nativeTurnId) reasoningParts.delete(key);
        }
        // Failed compaction can end the turn without item/completed.
        for (const nativeItemId of input.context.runningCompactionItemIds) {
          yield* ops.emitCompactionItem(
            input.context,
            nativeItemId,
            providerTurnStatusToTerminal(input.status),
            input.completedAt,
          );
        }
        yield* ops.projectGeneratedImages(input.context, input.nativeTurnId);
        if (input.status !== "completed") {
          yield* ops.clearImageWork(input.context);
        } else {
          const images = imageTurns.get(input.nativeTurnId);
          if (images !== undefined) {
            yield* ops.emitImageWorkState(input.context, images.running.size > 0);
          }
        }
        const nativeThreadId = input.context.providerThread.nativeThreadRef?.nativeId;
        const activation = nativeThreadId == null ? undefined : goalActivations.get(nativeThreadId);
        const holdsForGoal =
          input.context.subagent === null &&
          input.status === "completed" &&
          nativeThreadId != null &&
          (goalsByNativeThread.get(nativeThreadId)?.status === "active" ||
            (activation !== undefined && !activation.stopped));
        const executedModel = ops.reportedTurnModel(nativeThreadId ?? "", input.nativeTurnId);
        const completedTurn: OrchestrationV2ProviderTurn = {
          id: input.context.providerTurnId,
          providerThreadId: input.context.providerThread.id,
          nodeId: input.context.providerNodeId,
          runAttemptId: input.context.subagent === null ? input.context.input.attemptId : null,
          nativeTurnRef: strongNativeRef(CODEX_PROVIDER, input.nativeTurnId),
          ordinal: input.context.providerTurnOrdinal,
          status: input.status,
          startedAt: input.context.startedAt,
          completedAt: input.completedAt,
          ...(input.promptDropped === true ? { promptDropped: true } : {}),
          turnTokenUsage: completeCodexTurnTokenUsage(
            ops.usageStateForThread(
              input.context.providerThread.nativeThreadRef?.nativeId ??
                String(input.context.providerThread.id),
            ),
            input.nativeTurnId,
            input.status === "completed",
            executedModel,
          ),
          ...(executedModel === undefined ? {} : { model: executedModel }),
        };
        if (!holdsForGoal) {
          yield* ops.emitProviderEvent({
            type: "provider_turn.updated",
            driver: CODEX_PROVIDER,
            threadId: input.context.projectionThreadId,
            providerTurn: completedTurn,
          });
        }
        if (input.context.subagent !== null) {
          yield* ops.emitProviderEvent({
            type: "node.updated",
            driver: CODEX_PROVIDER,
            node: {
              id: input.context.providerNodeId,
              threadId: input.context.projectionThreadId,
              runId: null,
              parentNodeId: null,
              rootNodeId: input.context.rootNodeId,
              kind: "root_turn",
              status: input.status,
              countsForRun: false,
              providerThreadId: input.context.providerThread.id,
              providerTurnId: input.context.providerTurnId,
              nativeItemRef: input.context.subagent.task.nativeTaskRef,
              runtimeRequestId: null,
              checkpointScopeId: null,
              startedAt: input.context.providerNodeStartedAt,
              completedAt: input.completedAt,
            },
          });
          yield* ops.emitProviderEvent({
            type: "provider_thread.updated",
            driver: CODEX_PROVIDER,
            providerThread: {
              ...input.context.providerThread,
              status: "idle",
              updatedAt: input.completedAt,
            },
          });
          yield* ops.emitProviderEvent({
            type: "node.updated",
            driver: CODEX_PROVIDER,
            node: {
              id: input.context.subagent.subagentNodeId,
              threadId: input.context.subagent.parentContext.projectionThreadId,
              runId: input.context.subagent.parentContext.projectionRunId,
              parentNodeId: input.context.subagent.parentContext.itemParentNodeId,
              rootNodeId: input.context.subagent.parentContext.rootNodeId,
              kind: "subagent",
              status: input.status,
              countsForRun: false,
              providerThreadId: input.context.providerThread.id,
              providerTurnId: input.context.subagent.parentContext.providerTurnId,
              nativeItemRef: input.context.subagent.task.nativeTaskRef,
              runtimeRequestId: null,
              checkpointScopeId: null,
              startedAt: input.context.subagent.startedAt,
              completedAt: input.completedAt,
            },
          });
          yield* ops.emitSubagentTaskUpdate({
            subagent: input.context.subagent,
            status: input.status,
            completedAt: input.completedAt,
          });
          // Codex does not wake a completed parent turn, leaving child results unread.
          // Only direct children wake an idle root turn; grandchildren report to their
          // own parent, and running root turns receive results natively.
          const parent = input.context.subagent.parentContext;
          const parentNativeThreadId = parent.providerThread.nativeThreadRef?.nativeId;
          if (
            continuationRequests !== undefined &&
            parent.subagent === null &&
            (input.status === "completed" || input.status === "failed") &&
            !(yield* Ref.get(terminalizedNonCompletedNativeTurns)).has(parent.nativeTurnId) &&
            (parentNativeThreadId == null || !capacityContinuations.has(parentNativeThreadId)) &&
            ![...(yield* Ref.get(activeTurns)).values()].some(
              (active) =>
                active.subagent === null && active.providerThread.id === parent.providerThread.id,
            )
          ) {
            const task = input.context.subagent.task;
            yield* continuationRequests.offer({
              threadId: parent.projectionThreadId,
              providerThreadId: parent.providerThread.id,
              driver: CODEX_PROVIDER,
              detail: codexNativeSubagentDetail(task),
              // The detail is the whole wake; Codex buffers no output for it.
              delivery: "message_text",
              notification: backgroundWorkNotification([
                {
                  kind: "subagent",
                  label: codexNativeSubagentLabel(task),
                  outcome: input.status,
                  childThreadId: input.context.subagent.childThreadId,
                },
              ]),
            });
          }
        }
        if (input.status === "interrupted" || input.status === "failed") {
          yield* ops.terminalizeRunningCommandItems(
            input.context,
            input.nativeTurnId,
            input.status,
            input.completedAt,
          );
          yield* ops.terminalizeMcpAppCaptures(input.context, input.nativeTurnId);
        }
        const unfinishedToolStatus: "cancelled" | "interrupted" | "failed" =
          input.status === "interrupted" || input.status === "failed" ? input.status : "cancelled";
        // A completed turn does not establish whether an unfinished search succeeded.
        for (const item of input.context.runningWebSearchItems.values()) {
          const artifacts = yield* ops.buildWebSearchArtifacts({
            context: input.context,
            item,
            status: unfinishedToolStatus,
            updatedAt: input.completedAt,
          });
          yield* emitItemArtifacts(ops.emitProviderEvent, CODEX_PROVIDER, artifacts);
        }
        input.context.runningWebSearchItems.clear();
        yield* ops.terminalizeRunningDynamicTools(
          input.context,
          input.nativeTurnId,
          unfinishedToolStatus,
          input.completedAt,
          input.status === "interrupted" || input.status === "failed",
        );
        if (input.context.subagent === null && !input.continueRun) {
          yield* ops.emitOrDeferRootTerminal({
            ...input,
            ...(providerRetry === undefined ? {} : { providerRetry }),
            ...(holdsForGoal ? { goalHoldTurn: completedTurn } : {}),
          });
        }
        const waiter = (yield* Ref.get(turnWaiters)).get(input.nativeTurnId);
        if (waiter !== undefined) {
          yield* Deferred.succeed(waiter, undefined);
        }
        const interruptInProgress = (yield* Ref.get(interruptingNativeTurns)).has(
          input.nativeTurnId,
        );
        const retainSettledContext =
          input.status === "completed" &&
          (yield* ops.turnHasRetainedBackgroundWork(input.nativeTurnId));
        if (retainSettledContext) {
          yield* Ref.update(settledTurns, (current) => {
            const updated = new Map(current);
            updated.set(input.nativeTurnId, input.context);
            return updated;
          });
          // Recheck after recording settlement; background work may have finished before a settled turn existed to release.
          yield* ops.releaseSettledTurnIfIdle(input.nativeTurnId);
          const commands = (yield* Ref.get(runningCommandItemsByTurn)).get(input.nativeTurnId);
          if (nativeThreadId != null && commands !== undefined && commands.size > 0) {
            // Fork requests off the notification reader so it can read their responses.
            yield* ops
              .settleExitedCommandItems(nativeThreadId, input.nativeTurnId)
              .pipe(Effect.forkIn(scope, { startImmediately: true }));
          }
        }
        yield* Ref.update(activeTurns, (current) => {
          const updated = new Map(current);
          updated.delete(input.nativeTurnId);
          return updated;
        });
        if (input.context.nativeStartReady !== undefined) {
          yield* Deferred.succeed(input.context.nativeStartReady, undefined);
        }
        if (!input.continueRun && input.context.capacityRetryPending !== undefined) {
          yield* Deferred.succeed(input.context.capacityRetryPending, undefined);
        }
        yield* ops.flushReadyRootTerminals();
        if (!retainSettledContext && !interruptInProgress) {
          yield* Ref.update(runningCommandItemsByTurn, (current) => {
            if (!current.has(input.nativeTurnId)) {
              return current;
            }
            const updated = new Map(current);
            updated.delete(input.nativeTurnId);
            return updated;
          });
          yield* Ref.update(runningDynamicToolsByTurn, (current) => {
            if (!current.has(input.nativeTurnId)) {
              return current;
            }
            const updated = new Map(current);
            updated.delete(input.nativeTurnId);
            return updated;
          });
        }
        if (!retainSettledContext) {
          yield* Ref.update(completedFinalAnswerTextsByTurn, (current) => {
            if (!current.has(input.nativeTurnId)) {
              return current;
            }
            const updated = new Map(current);
            updated.delete(input.nativeTurnId);
            return updated;
          });
          imageTurns.delete(input.nativeTurnId);
          yield* Ref.update(finalAnswerItemIdsByTurn, (current) => {
            if (!current.has(input.nativeTurnId)) {
              return current;
            }
            const updated = new Map(current);
            updated.delete(input.nativeTurnId);
            return updated;
          });
        }
        return true;
      }),
    );

  // A retry that ends on 429 is the same exhaustion responseTooManyFailedAttempts reports.
  const failStalledProviderRetry = Effect.fn("CodexAdapterV2.failStalledProviderRetry")(function* (
    context: ActiveCodexTurnContext,
    state: ActiveCodexProviderRetry,
    errorInfo: CodexErrorInfo | null | undefined,
  ) {
    const finalized = yield* finalizeCodexTurn({
      context,
      nativeTurnId: context.nativeTurnId,
      status: "failed",
      completedAt: yield* DateTime.now,
      stalledRetry: {
        state,
        failure: {
          nativeMessage: state.nativeMessage,
          nativeCode: state.nativeCode,
          failure: {
            ...state.failure,
            retryable: false,
            ...(codexErrorHttpStatus(errorInfo) === 429 ? { class: "usage_limit" } : {}),
          },
        },
      },
    });
    if (!finalized) return;
    const nativeThreadId = yield* getNativeThreadId(context.providerThread);
    yield* client
      .request("turn/interrupt", { threadId: nativeThreadId, turnId: context.nativeTurnId })
      .pipe(
        Effect.timeout("10 seconds"),
        Effect.catch((cause) =>
          Effect.logWarning("orchestration-v2.codex-stalled-retry-interrupt-failed", {
            nativeThreadId,
            nativeTurnId: context.nativeTurnId,
            cause,
          }),
        ),
      );
  });

  // Codex can end an overloaded turn without retry advice. Continue its
  // persisted history with empty input instead of resending the user message.
  const retryCapacityFailure = Effect.fn("CodexAdapterV2.retryCapacityFailure")(function* (
    terminal: Parameters<typeof finalizeCodexTurn>[0],
    holdingPermit = false,
  ) {
    const context = terminal.context;
    const code =
      terminal.failureErrorInfo == null
        ? context.latestProviderFailure?.nativeCode
        : codexErrorInfoCode(terminal.failureErrorInfo);
    if (
      terminal.status !== "failed" ||
      code !== "serverOverloaded" ||
      context.subagent !== null ||
      (context.input.delegatedCapacityRetry && context.input.retryDelegatedTurn === undefined) ||
      (context.input.message.attachments.length === 0 &&
        context.input.message.text.trim().toLowerCase() === "/compact")
    )
      return false;

    return yield* (holdingPermit ? Function.identity : turnTerminalizationPermit.withPermits(1))(
      Effect.gen(function* () {
        if ((yield* Ref.get(activeTurns)).get(terminal.nativeTurnId) !== context) return true;
        if (context.capacityRetryPending !== undefined) return true;
        if (
          (context.capacityRetryAttempt ?? 0) >= CODEX_CAPACITY_MAX_RETRIES ||
          (yield* Ref.get(interruptingNativeTurns)).has(terminal.nativeTurnId)
        )
          return false;

        const attempt = (context.capacityRetryAttempt ?? 0) + 1;
        context.capacityRetryAttempt = attempt;
        const pending = yield* Deferred.make<ActiveCodexTurnContext | undefined>();
        context.capacityRetryPending = pending;
        const retryDelayMs = Math.min(2_000 * 2 ** (attempt - 1), 30_000);
        const now = yield* DateTime.now;
        const previous = (yield* Ref.get(providerRetries)).get(context.providerTurnId);
        if (previous?.expiryWatch !== undefined) {
          yield* Fiber.interrupt(previous.expiryWatch);
        }
        const state: ActiveCodexProviderRetry = {
          context: previous?.context ?? context,
          nativeMessage:
            terminal.failureMessage ??
            context.latestProviderFailure?.nativeMessage ??
            "Selected model is at capacity.",
          nativeCode: code,
          failure: makeProviderFailure({
            message: context.latestProviderFailure?.failure.message ?? terminal.failureMessage,
            code,
            class: "provider_error",
            retryable: true,
          }),
          retry: { attempt, maxAttempts: CODEX_CAPACITY_MAX_RETRIES, retryDelayMs },
          itemOrdinal:
            previous?.itemOrdinal ??
            (yield* ops.resolveItemOrdinal(context, codexFailureItemKey(context))),
          id: previous === undefined ? codexFailureItemId(context) : previous.id,
          startedAt: previous?.startedAt ?? now,
        };
        yield* Ref.update(providerRetries, (current) =>
          new Map(current).set(context.providerTurnId, state),
        );
        yield* ops.emitProviderEvent({
          type: "turn_item.updated",
          driver: CODEX_PROVIDER,
          turnItem: codexRetryTurnItem(context, state, "running", now),
        });
        yield* Effect.sleep(retryDelayMs).pipe(
          Effect.andThen(
            Effect.gen(function* () {
              const nativeThreadId = yield* getNativeThreadId(context.providerThread);
              const claimed = yield* turnTerminalizationPermit.withPermits(1)(
                Effect.gen(function* () {
                  if (
                    (yield* Ref.get(activeTurns)).get(terminal.nativeTurnId) !== context ||
                    goalStops.has(nativeThreadId) ||
                    (yield* Ref.get(interruptingNativeTurns)).has(terminal.nativeTurnId)
                  )
                    return false;
                  capacityContinuations.set(nativeThreadId, { context, retry: state });
                  yield* finalizeCodexTurn({ ...terminal, continueRun: true });
                  return true;
                }),
              );
              if (!claimed) return;
              // Notifications before the RPC response also take the terminalization permit.
              const retryInput = {
                ...context.input,
                // A speed changed during the failed attempt outlives the retry.
                ...(context.appliedServiceTier === undefined
                  ? {}
                  : {
                      modelSelection: {
                        ...context.input.modelSelection,
                        options: [
                          ...(context.input.modelSelection.options ?? []).filter(
                            (option) => option.id !== "serviceTier" && option.id !== "fastMode",
                          ),
                          { id: "serviceTier", value: context.appliedServiceTier },
                        ],
                      },
                    }),
                providerTurnOrdinal: context.providerTurnOrdinal + 1,
              };
              const submit = Effect.fnUntraced(
                function* (
                  next: ProviderAdapter.ProviderAdapterV2TurnInput,
                  replayPrompt: boolean,
                ) {
                  const nextNativeThreadId = yield* getNativeThreadId(next.providerThread);
                  capacityContinuations.set(nextNativeThreadId, { context, retry: state });
                  yield* Effect.gen(function* () {
                    if (replayPrompt) {
                      yield* ops.emitProviderEvent({
                        type: "provider_thread.updated",
                        driver: CODEX_PROVIDER,
                        providerThread: next.providerThread,
                      });
                      yield* ops.applyThreadName(nextNativeThreadId, next.appThread.title);
                    }
                    const codexInput = replayPrompt ? yield* ops.toCodexInput(next) : [];
                    yield* ops.startNativeTurn(next, codexInput);
                  }).pipe(
                    Effect.ensuring(
                      Effect.sync(() => {
                        if (capacityContinuations.get(nextNativeThreadId)?.context === context)
                          capacityContinuations.delete(nextNativeThreadId);
                      }),
                    ),
                  );
                },
                Effect.mapError(
                  (cause) =>
                    new ProviderAdapter.ProviderAdapterTurnStartError({
                      driver: CODEX_PROVIDER,
                      threadId: retryInput.threadId,
                      providerThreadId: retryInput.providerThread.id,
                      runId: retryInput.runId,
                      cause,
                    }),
                ),
              );
              yield* (
                context.input.retryDelegatedTurn?.(retryInput, submit) ?? submit(retryInput, false)
              ).pipe(
                Effect.catch((cause) =>
                  Effect.gen(function* () {
                    if (yield* Deferred.isDone(pending)) return;
                    yield* Effect.logWarning("orchestration-v2.codex-capacity-retry-start-failed", {
                      providerTurnId: context.providerTurnId,
                      cause,
                    });
                    yield* ops.emitProviderEvent({
                      type: "turn_item.updated",
                      driver: CODEX_PROVIDER,
                      turnItem: codexRetryTurnItem(context, state, "failed", yield* DateTime.now),
                    });
                    yield* Deferred.succeed(pending, undefined);
                    yield* turnTerminalizationPermit.withPermits(1)(
                      ops.emitOrDeferRootTerminal({ ...terminal, providerRetry: state }),
                    );
                  }),
                ),
                Effect.ensuring(
                  Effect.sync(() => {
                    if (capacityContinuations.get(nativeThreadId)?.context === context)
                      capacityContinuations.delete(nativeThreadId);
                  }),
                ),
              );
            }),
          ),
          Effect.forkIn(scope, { startImmediately: true }),
        );
        return true;
      }),
    );
  });

  return { finalizeCodexTurn, failStalledProviderRetry, retryCapacityFailure } satisfies Pick<
    CodexOps,
    "finalizeCodexTurn" | "failStalledProviderRetry" | "retryCapacityFailure"
  >;
};
