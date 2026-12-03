import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import type { AcpOps, AcpSessionContext } from "./acpSession.ts";

export function makeAcpRequestHoldingOps(ctx: AcpSessionContext) {
  const { flavor } = ctx.adapter;
  const { stoppedRunQuarantine, activeTurn, activeSessionId, agentRequests } = ctx.state;

  const awaitRequestTurn = Effect.fnUntraced(function* (generation: number) {
    if (!(ctx.cell.postSettleContinuationEnabled && flavor.wakeOnDetachedRequest)) return true;
    while (true) {
      const waiting = yield* ctx.ops.runRuntimeCallbackAtGeneration(
        generation,
        Effect.gen(function* () {
          if (yield* Ref.get(stoppedRunQuarantine)) return false;
          if ((yield* Ref.get(activeTurn)) !== null) return null;
          const sessionId = yield* Ref.get(activeSessionId);
          if (sessionId !== null) yield* ctx.ops.offerContinuationRun(sessionId);
          return ctx.cell.turnAttached;
        }),
      );
      if (Option.isNone(waiting)) return yield* Effect.never;
      if (waiting.value === false) return false;
      if (waiting.value === null) return true;
      if (!(yield* Deferred.await(waiting.value))) return false;
    }
  });

  const holdingAgentRequest =
    (generation: number) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      Effect.suspend(() =>
        !(ctx.cell.postSettleContinuationEnabled && flavor.wakeOnDetachedRequest)
          ? effect
          : Effect.acquireUseRelease(
              ctx.ops.runRuntimeCallbackAtGeneration(
                generation,
                Effect.sync(() => {
                  const token = {};
                  agentRequests.add(token);
                  return token;
                }),
              ),
              (token) => (Option.isNone(token) ? Effect.never : effect),
              (token) =>
                ctx.ops
                  .runRuntimeCallbackAtGeneration(
                    generation,
                    Effect.gen(function* () {
                      if (Option.isSome(token)) agentRequests.delete(token.value);
                      const context = yield* Ref.get(activeTurn);
                      if (context !== null && flavor.wakeOnDetachedRequest) {
                        // The agent goes on with its reply once the request is answered.
                        if (flavor.replyEndsWithUsageUpdate === true) context.replyOpen = true;
                        yield* ctx.ops.rearmDeferredFinalize(context);
                      }
                    }),
                  )
                  .pipe(Effect.asVoid),
            ),
      );
  return { awaitRequestTurn, holdingAgentRequest } satisfies Pick<
    AcpOps,
    "awaitRequestTurn" | "holdingAgentRequest"
  >;
}
