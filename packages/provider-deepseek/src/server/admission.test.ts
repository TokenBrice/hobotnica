import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import { deepSeekAdmission } from "./admission.ts";
import { deepSeekPolicy } from "./overlays.ts";

it.effect("a delayed frame from a rejected activation cannot admit a retry of the same ID", () =>
  Effect.gen(function* () {
    const policy = "supervised";
    const { preset, gateActive } = deepSeekPolicy(policy);
    const ready = { kind: "slot_ready", version: 1, policy, preset, gateActive };
    const sessionId = "native-session";
    const frame = { kind: "session_policy", sessionId, ...deepSeekPolicy(policy) };
    const original = deepSeekAdmission(policy).make();
    yield* original.onFrame(ready);
    yield* original.abandon!(sessionId);
    yield* original.onFrame(frame);
    assert.isFalse(original.canResume!(sessionId));
    assert.include(
      (yield* original.awaitSessionAdmitted!(sessionId).pipe(Effect.flip)).message,
      "previous admission ended",
    );

    const fresh = deepSeekAdmission(policy).make();
    yield* fresh.onFrame(ready);
    assert.isTrue(fresh.canResume!(sessionId));
    const retry = yield* fresh.awaitSessionAdmitted!(sessionId).pipe(Effect.flip, Effect.forkChild);
    yield* original.onFrame(frame);
    yield* TestClock.adjust("5 seconds");
    assert.include((yield* Fiber.join(retry)).message, "did not confirm the session policy");
    yield* fresh.onFrame(frame);
    yield* fresh.awaitSessionAdmitted!(sessionId);
  }),
);
