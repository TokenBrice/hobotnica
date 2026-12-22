import { strongNativeRef } from "@hobotnica/provider-core/server/itemEnvelope";
import type { OrchestrationV2ProviderThread } from "@hobotnica/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import type * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import { CODEX_DRIVER_KIND as CODEX_PROVIDER } from "./codexIdentity.ts";
import { toProtocolError } from "./codexAppServer.ts";
import type { ActiveCodexTurnContext, PendingCodexRootTurn } from "./CodexAdapterV2.types.ts";
import { codexTimestamp } from "./CodexAdapterV2.threads.ts";
import type { CodexOps, CodexSessionContext } from "./CodexAdapterV2.session.ts";

export const makeCodexTurnRegistry = (ctx: CodexSessionContext) => {
  const { adapterOptions } = ctx.adapter;
  const { idAllocator } = adapterOptions;
  const {
    activeTurns,
    startingMcpServers,
    capacityContinuations,
    providerRetries,
    continuedRuns,
    limitedTurnItems,
    settledTurns,
    terminalizedNonCompletedNativeTurns,
    nextProviderTurnOrdinals,
    pendingRootTurns,
  } = ctx.state;
  const { ops } = ctx;

  const registerRootTurn = Effect.fn("CodexAdapterV2.registerRootTurn")(function* (input: {
    readonly turnInput: ProviderAdapter.ProviderAdapterV2TurnInput;
    readonly hasPrompt?: boolean;
    readonly nativeTurnId: string;
    readonly startedAt: DateTime.Utc;
    readonly waitForNativeStart?: boolean;
  }) {
    const existing = (yield* Ref.get(activeTurns)).get(input.nativeTurnId);
    if (existing !== undefined) {
      return existing;
    }
    const openingNativeThreadId = input.turnInput.providerThread.nativeThreadRef?.nativeId;
    if (openingNativeThreadId != null && startingMcpServers.delete(openingNativeThreadId)) {
      yield* ops.reportStartupPhase();
    }
    const providerTurnId = idAllocator.derive.providerTurn({
      driver: CODEX_PROVIDER,
      nativeTurnId: input.nativeTurnId,
    });
    const context: ActiveCodexTurnContext = {
      ...(input.waitForNativeStart ? { nativeStartReady: yield* Deferred.make<void>() } : {}),
      ...(input.hasPrompt ? { promptPending: true } : {}),
      input: input.turnInput,
      projectionAppThread: input.turnInput.appThread,
      projectionThreadId: input.turnInput.threadId,
      projectionRunId: input.turnInput.runId,
      nativeTurnId: input.nativeTurnId,
      providerThread: input.turnInput.providerThread,
      providerTurnId,
      providerTurnOrdinal: input.turnInput.providerTurnOrdinal,
      providerNodeId: input.turnInput.rootNodeId,
      providerNodeStartedAt: input.startedAt,
      itemParentNodeId: input.turnInput.rootNodeId,
      rootNodeId: input.turnInput.rootNodeId,
      subagent: null,
      startedAt: input.startedAt,
      itemPositions: new Map(),
      fileChangeKindsByItem: new Map(),
      messagePhases: new Map(),
      asyncMessageIds: new Set(),
      runningCompactionItemIds: new Set(),
      runningWebSearchItems: new Map(),
    };
    const nativeThreadId = input.turnInput.providerThread.nativeThreadRef?.nativeId;
    const continuation =
      nativeThreadId == null ? undefined : capacityContinuations.get(nativeThreadId);
    if (continuation !== undefined) {
      context.capacityRetryAttempt = continuation.context.capacityRetryAttempt ?? 0;
      yield* Ref.update(providerRetries, (current) =>
        new Map(current).set(providerTurnId, continuation.retry),
      );
      const turns = continuedRuns.get(continuation.context.providerTurnId) ?? [
        continuation.context,
      ];
      turns.push(context);
      continuedRuns.set(continuation.context.providerTurnId, turns);
      continuedRuns.set(providerTurnId, turns);
      if (continuation.context.capacityRetryPending !== undefined) {
        yield* Deferred.succeed(continuation.context.capacityRetryPending, context);
      }
    }
    yield* Ref.update(limitedTurnItems, (current) => {
      const next = new Map(current);
      next.delete(context.providerThread.id);
      return next;
    });
    ops.beginTurnTokenUsage(context);
    ops.endSessionApprovalsOnModeChange(context);
    yield* Ref.update(activeTurns, (current) => {
      const updated = new Map(current);
      updated.set(input.nativeTurnId, context);
      return updated;
    });
    if (continuation !== undefined && nativeThreadId != null) {
      capacityContinuations.delete(nativeThreadId);
    }
    yield* ops.emitProviderEvent({
      type: "provider_turn.updated",
      driver: CODEX_PROVIDER,
      threadId: input.turnInput.threadId,
      providerTurn: {
        id: providerTurnId,
        providerThreadId: input.turnInput.providerThread.id,
        nodeId: input.turnInput.rootNodeId,
        runAttemptId: input.turnInput.attemptId,
        nativeTurnRef: strongNativeRef(CODEX_PROVIDER, input.nativeTurnId),
        ordinal: input.turnInput.providerTurnOrdinal,
        status: "running",
        startedAt: input.startedAt,
        completedAt: null,
      },
    });
    yield* ops.rememberRootProviderThread(input.turnInput.providerThread);
    yield* ops.emitMcpStartupFailures(context);
    return context;
  });

  const findActiveTurnByNativeThreadId =
    /* Provider events include streaming deltas; avoid a span for each update. */
    Effect.fnUntraced(function* (nativeThreadId: string) {
      const turns = Array.from((yield* Ref.get(activeTurns)).values());
      return turns.find(
        (context) => context.providerThread.nativeThreadRef?.nativeId === nativeThreadId,
      );
    });

  // Native events can arrive before their turn registers, so lookups retry briefly.
  const awaitRegisteredTurn = Effect.fnUntraced(function* (
    lookup: Effect.Effect<ActiveCodexTurnContext | undefined>,
    attemptsRemaining = 1_000,
  ): Effect.fn.Return<ActiveCodexTurnContext | undefined> {
    const context = yield* lookup;
    if (context !== undefined || attemptsRemaining <= 0) {
      return context;
    }
    yield* Effect.yieldNow;
    return yield* awaitRegisteredTurn(lookup, attemptsRemaining - 1);
  });

  const resolveItemEventContext =
    /* Provider events include streaming deltas; avoid a span for each update. */
    Effect.fnUntraced(function* (nativeTurnId: string) {
      const settledTurn = Ref.get(settledTurns).pipe(
        Effect.map((turns) => turns.get(nativeTurnId)),
      );
      const known = Effect.gen(function* () {
        return (yield* settledTurn) ?? (yield* Ref.get(activeTurns)).get(nativeTurnId);
      });
      const ended =
        (yield* known) === undefined &&
        (yield* Ref.get(terminalizedNonCompletedNativeTurns)).has(nativeTurnId);
      // An ended turn never registers again, so only an unseen one is worth waiting for.
      const context = ended ? undefined : yield* awaitRegisteredTurn(known);
      if (context === undefined) return undefined;
      return (yield* settledTurn) === context
        ? ({ context, settled: true } as const)
        : ({ context, settled: false } as const);
    });

  // Returns at once for a settled turn: callers holding the terminalization permit would
  // otherwise block the registration they wait for.
  const awaitActiveTurn =
    /* Streaming updates repeatedly await this context; avoid a span for each update. */
    Effect.fnUntraced(function* (nativeTurnId: string) {
      const resolved = yield* resolveItemEventContext(nativeTurnId);
      return resolved?.settled === false ? resolved.context : undefined;
    });

  const resolveItemPosition =
    /* Provider events include streaming deltas; avoid a span for each update. */
    Effect.fnUntraced(function* (
      context: ActiveCodexTurnContext,
      nativeItemId: string,
      startedAt?: DateTime.Utc,
    ) {
      // Read the clock first so the lookup and the insert run without yielding.
      const now = startedAt ?? (yield* DateTime.now);
      const existing = context.itemPositions.get(nativeItemId);
      if (existing !== undefined) {
        return existing;
      }
      const position = {
        ordinal: context.providerTurnOrdinal * 100 + context.itemPositions.size + 1,
        startedAt: now,
      };
      context.itemPositions.set(nativeItemId, position);
      return position;
    });

  const resolveItemOrdinal = (context: ActiveCodexTurnContext, nativeItemId: string) =>
    resolveItemPosition(context, nativeItemId).pipe(Effect.map((position) => position.ordinal));

  const nextProviderTurnOrdinal = (
    providerThreadId: OrchestrationV2ProviderThread["id"],
    minimum: number,
  ) =>
    Ref.modify(nextProviderTurnOrdinals, (current) => {
      const previous = current.get(String(providerThreadId));
      const next = previous === undefined ? minimum : Math.max(previous + 1, minimum);
      const updated = new Map(current);
      updated.set(String(providerThreadId), next);
      return [next, updated];
    });

  const reservePendingRootTurn = (threadId: string, pending: PendingCodexRootTurn) =>
    Ref.modify(pendingRootTurns, (current) =>
      current.has(threadId) ? [false, current] : [true, new Map(current).set(threadId, pending)],
    ).pipe(
      Effect.flatMap((reserved) =>
        reserved ? Effect.void : toProtocolError("A Codex turn is still waiting for native start."),
      ),
    );

  const clearPendingRootTurn = (threadId: string, pending: PendingCodexRootTurn) =>
    Ref.update(pendingRootTurns, (current) => {
      if (current.get(threadId) !== pending) return current;
      const next = new Map(current);
      next.delete(threadId);
      return next;
    });

  const admitPendingRootTurn = Effect.fnUntraced(function* (
    threadId: string,
    pending: PendingCodexRootTurn,
    turn: { readonly id: string; readonly startedAt?: number | null },
    waitForNativeStart = false,
  ) {
    const context = yield* registerRootTurn({
      ...pending,
      nativeTurnId: turn.id,
      startedAt: codexTimestamp(turn.startedAt),
      waitForNativeStart,
    });
    yield* clearPendingRootTurn(threadId, pending);
    yield* Deferred.succeed(pending.admitted, context);
  });

  return {
    registerRootTurn,
    findActiveTurnByNativeThreadId,
    awaitRegisteredTurn,
    awaitActiveTurn,
    resolveItemEventContext,
    resolveItemPosition,
    resolveItemOrdinal,
    nextProviderTurnOrdinal,
    reservePendingRootTurn,
    clearPendingRootTurn,
    admitPendingRootTurn,
  } satisfies Pick<
    CodexOps,
    | "registerRootTurn"
    | "findActiveTurnByNativeThreadId"
    | "awaitRegisteredTurn"
    | "awaitActiveTurn"
    | "resolveItemEventContext"
    | "resolveItemPosition"
    | "resolveItemOrdinal"
    | "nextProviderTurnOrdinal"
    | "reservePendingRootTurn"
    | "clearPendingRootTurn"
    | "admitPendingRootTurn"
  >;
};
