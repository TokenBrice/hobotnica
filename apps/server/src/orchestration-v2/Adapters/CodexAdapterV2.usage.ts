import {
  makeCodexTurnTokenUsageState,
  getCodexTurnAccumulator,
} from "../../provider/CodexTurnTokenUsage.ts";
import { mergeCodexRateLimits } from "../../provider/codexUsageLimits.ts";
import * as Cause from "effect/Cause";
import type * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";
import { CODEX_DRIVER_KIND as CODEX_PROVIDER } from "./codexIdentity.ts";
import type { ActiveCodexTurnContext } from "./CodexAdapterV2.types.ts";
import { codexRetryTurnItem } from "./CodexAdapterV2.failures.ts";
import type { CodexOps, CodexSessionContext } from "./CodexAdapterV2.session.ts";

export const makeCodexUsage = (ctx: CodexSessionContext) => {
  const { client } = ctx.adapter;
  const {
    turnTokenUsageByThread,
    reroutedTurnModels,
    reroutedThreads,
    subagentSelections,
    providerRetries,
    rateLimitSnapshot,
  } = ctx.state;
  const { ops } = ctx;

  const usageStateForThread = (nativeThreadId: string) => {
    let state = turnTokenUsageByThread.get(nativeThreadId);
    if (!state) {
      state = makeCodexTurnTokenUsageState();
      turnTokenUsageByThread.set(nativeThreadId, state);
    }
    return state;
  };

  const beginTurnTokenUsage = (context: ActiveCodexTurnContext) => {
    const nativeThreadId = context.providerThread.nativeThreadRef?.nativeId;
    if (!nativeThreadId) return;
    const state = usageStateForThread(nativeThreadId);
    if (state.activeTurnId !== context.nativeTurnId) {
      state.byTurnId.clear();
      state.activeTurnId = context.nativeTurnId;
      getCodexTurnAccumulator(state, context.nativeTurnId);
    }
  };

  const markSubagentUsage = (context: ActiveCodexTurnContext) => {
    const nativeThreadId = context.providerThread.nativeThreadRef?.nativeId;
    if (!nativeThreadId) return;
    getCodexTurnAccumulator(
      usageStateForThread(nativeThreadId),
      context.nativeTurnId,
    ).hasSubagents = true;
  };

  const reportedTurnModel = (nativeThreadId: string, nativeTurnId: string) => {
    const rerouted = reroutedTurnModels.get(nativeTurnId);
    reroutedTurnModels.delete(nativeTurnId);
    if (rerouted !== undefined) return rerouted;
    return reroutedThreads.has(nativeThreadId)
      ? undefined
      : subagentSelections.get(nativeThreadId)?.model;
  };

  // Only new model output proves recovery; local item/completed can arrive during upstream retries.
  // Runs on every model output frame and is almost always a no-op; only a pending retry gets a span.
  const completeProviderRetry = Effect.fnUntraced(function* (
    context: ActiveCodexTurnContext,
    updatedAt: DateTime.Utc,
  ) {
    const providerRetry = yield* Ref.modify(providerRetries, (current) => {
      const retry = current.get(context.providerTurnId);
      if (retry === undefined) {
        return [undefined, current] as const;
      }
      const updated = new Map(current);
      updated.delete(context.providerTurnId);
      return [retry, updated] as const;
    });
    if (providerRetry === undefined) {
      return;
    }
    if (providerRetry.expiryWatch !== undefined) {
      yield* Fiber.interrupt(providerRetry.expiryWatch);
    }
    context.recoveredProviderRetries = (context.recoveredProviderRetries ?? 0) + 1;
    yield* ops
      .emitProviderEvent({
        type: "turn_item.updated",
        driver: CODEX_PROVIDER,
        turnItem: codexRetryTurnItem(context, providerRetry, "completed", updatedAt),
      })
      .pipe(Effect.withSpan("CodexAdapterV2.completeProviderRetry"));
  });

  // A run's first request can 429 before Codex pushes a codex snapshot.
  const readUsageLimitReset = Effect.gen(function* () {
    const sent = yield* Ref.get(rateLimitSnapshot);
    const response = yield* client
      .request("account/rateLimits/read", null)
      .pipe(Effect.timeout("10 seconds"));
    const read = response.rateLimitsByLimitId?.codex ?? response.rateLimits;
    // A notification that landed during the read is newer than it.
    yield* Ref.update(rateLimitSnapshot, (current) =>
      current === sent ? mergeCodexRateLimits(current, read) : current,
    );
  }).pipe(
    // The terminal waits on this read, so no failure may skip it; interruption ends both.
    Effect.catchCauseIf(
      (cause) => !Cause.hasInterrupts(cause),
      (cause) =>
        Effect.logWarning("orchestration-v2.codex-usage-limit-reset-read-failed", { cause }),
    ),
  );

  return {
    usageStateForThread,
    beginTurnTokenUsage,
    markSubagentUsage,
    reportedTurnModel,
    completeProviderRetry,
    readUsageLimitReset,
  } satisfies Pick<
    CodexOps,
    | "usageStateForThread"
    | "beginTurnTokenUsage"
    | "markSubagentUsage"
    | "reportedTurnModel"
    | "completeProviderRetry"
    | "readUsageLimitReset"
  >;
};
