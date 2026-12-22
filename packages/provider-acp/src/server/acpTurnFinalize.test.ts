import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as TestClock from "effect/testing/TestClock";
import type { AcpSessionContext, ActiveAcpTurn } from "./acpSession.ts";
import { makeAcpDeferredFinalizeOps } from "./acpTurnFinalize.ts";

it.effect.each(["scheduleDeferredFinalize", "schedulePostSettleHoldExpiry"] as const)(
  "%s waits for a running native callback and honors the work it reports",
  (schedule) =>
    Effect.gen(function* () {
      const runtimeCallbackPermit = yield* Semaphore.make(1);
      let backgroundWork = false;
      let finalized = 0;
      const context = {
        promptSettled: true,
        promptSettledStatus: "completed",
        finalized: false,
        interrupted: false,
        backgroundFinalizeGeneration: 0,
        replyOpen: false,
        lastProgressAt: 0,
        tools: new Map([["command", { status: "inProgress" }]]),
      } as unknown as ActiveAcpTurn;
      const ops = makeAcpDeferredFinalizeOps({
        adapter: {
          flavor: {
            postSettleCommandHold: { timeout: Duration.seconds(3), isCommand: () => true },
          },
          options: {},
        },
        state: { sessionScope: yield* Scope.Scope, runtimeCallbackPermit },
        cell: { defersFinalizeForBackgroundWork: true },
        ops: {
          hasDeferredBackgroundWork: () => backgroundWork,
          finalizeTurn: () =>
            Effect.sync(() => {
              context.finalized = true;
              finalized += 1;
            }),
        },
      } as unknown as AcpSessionContext);

      const entered = yield* Deferred.make<void>();
      const report = yield* Deferred.make<void>();
      const callback = yield* runtimeCallbackPermit
        .withPermit(
          Deferred.succeed(entered, undefined).pipe(
            Effect.andThen(Deferred.await(report)),
            Effect.andThen(
              Effect.sync(() => {
                backgroundWork = true;
              }),
            ),
          ),
        )
        .pipe(Effect.forkChild);
      yield* Deferred.await(entered);

      yield* ops[schedule](context);
      yield* TestClock.adjust("3 seconds");
      assert.equal(finalized, 0, "finalized while a callback held the permit");

      yield* Deferred.succeed(report, undefined);
      yield* Fiber.join(callback);
      // The timer queued for the permit first, so it has decided once this gets a turn.
      yield* runtimeCallbackPermit.withPermit(Effect.void);
      assert.equal(finalized, 0, "finalized over background work the callback reported");
    }).pipe(Effect.scoped),
);
