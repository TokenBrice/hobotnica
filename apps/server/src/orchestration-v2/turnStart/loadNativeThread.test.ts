import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { openNativeSession } from "./loadNativeThread.ts";

it.effect.each([true, false])(
  "confirms every abandoned turn before repair (second fails: %s)",
  (fails) =>
    Effect.gen(function* () {
      const stopped: string[] = [];
      const repaired: string[] = [];
      const turns = ["first", "second"].map((id) => ({
        id,
        providerThreadId: "native",
        status: "running",
        runAttemptId: id,
      }));
      const input = {
        providerThread: { id: "native" },
        providerSessionId: "session",
        run: { id: "new", ordinal: 2 },
        attempt: { id: "next" },
        projection: {
          thread: { id: "thread" },
          providerSessions: [],
          providerTurns: turns,
          runs: [
            {
              id: "old",
              ordinal: 1,
              status: "failed",
              providerThreadId: "native",
              activeAttemptId: "second",
            },
          ],
          attempts: turns.map((turn) => ({ id: turn.id, runId: "old" })),
        },
        providerSessions: {
          get: () =>
            Effect.succeedSome({
              interruptTurn: ({ providerTurnId }: { providerTurnId: string }) =>
                Effect.sync(() => {
                  stopped.push(providerTurnId);
                }).pipe(
                  Effect.andThen(
                    fails && providerTurnId === "second" ? Effect.fail("rejected") : Effect.void,
                  ),
                ),
            }),
        },
        settleStartFailure: () => Effect.void,
        idAllocator: { allocate: { event: () => Effect.succeed("event") } },
        eventSink: {
          writeIfRunCurrent: ({ events }: { events: { payload: { id: string } }[] }) =>
            Effect.sync(() => {
              repaired.push(...events.map((event) => event.payload.id));
              return { committed: false };
            }),
        },
      } as unknown as Parameters<typeof openNativeSession>[0];
      yield* openNativeSession(input);
      assert.deepEqual(stopped, ["first", "second"]);
      assert.deepEqual(repaired, fails ? [] : ["first", "second"]);
    }),
);
