import { assert, it } from "@effect/vitest";
import { ProviderInstanceId } from "@hobotnica/contracts";
import type { AcpSessionRuntime } from "@hobotnica/provider-acp/server/AcpSessionRuntime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import { AcpRequestError } from "effect-acp/errors";
import * as Coordinator from "./AcpRegistryRuntimeCoordinator.ts";
import { runHiddenPrompt } from "./textGeneration.ts";

const instanceId = ProviderInstanceId.make("glm-test");
const input = {
  request: { operation: "generateThreadTitle" as const, prompt: "title" },
  instanceId,
  sessionId: "root",
  failureOptions: { glm: true },
};

it.effect.each(["rpc", "idle"] as const)(
  "shares admission and %s rate limits with foreground GLM prompts",
  (kind) =>
    Effect.gen(function* () {
      const coordinator = yield* Coordinator.AcpRegistryRuntimeCoordinator;
      yield* coordinator.recordRateLimit(instanceId);
      let calls = 0;
      const generation = yield* runHiddenPrompt({
        ...input,
        coordinator,
        runtime: {
          handleSessionUpdate: () => Effect.void,
          prompt: () => {
            calls++;
            const message = "429 Too Many Requests";
            return kind === "rpc"
              ? Effect.fail(AcpRequestError.internalError(message))
              : Effect.succeed({ stopReason: "error", error: { code: -32603, message } });
          },
        },
      }).pipe(Effect.exit, Effect.forkChild);
      yield* TestClock.adjust("2 seconds");
      assert.equal(calls, 0);
      yield* TestClock.adjust("1 second");
      yield* Fiber.join(generation);
      assert.equal(calls, 1);
      assert.equal(yield* coordinator.rateLimitEpoch(instanceId), 2);
      const foreground = yield* coordinator
        .awaitRateLimitCooldown(instanceId)
        .pipe(Effect.forkChild);
      yield* TestClock.adjust("7 seconds");
      assert.isUndefined(foreground.pollUnsafe());
      yield* TestClock.adjust("1 second");
      yield* Fiber.join(foreground);
    }).pipe(Effect.provide(Coordinator.layer)),
);

it.effect("collects only the root reply during hidden generation", () =>
  Effect.gen(function* () {
    let emit: Parameters<AcpSessionRuntime["Service"]["handleSessionUpdate"]>[0] = () =>
      Effect.die("missing handler");
    const chunk = (sessionId: string, text: string) =>
      emit({
        sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
      });
    const { text } = yield* runHiddenPrompt({
      ...input,
      coordinator: undefined,
      runtime: {
        handleSessionUpdate: (handler) => {
          emit = handler;
          return chunk("root", "before prompt").pipe(Effect.orDie);
        },
        prompt: () =>
          Effect.gen(function* () {
            yield* chunk("root", '{"title":"');
            yield* chunk("child", "foreign");
            yield* emit({
              sessionId: "child",
              update: {
                sessionUpdate: "agent_message",
                messageId: "1",
                content: [{ type: "text", text: "overwritten" }],
              },
            });
            yield* chunk("root", 'correct"}');
            return { stopReason: "end_turn" };
          }),
      },
    });
    assert.equal(text, '{"title":"correct"}');
  }),
);

it.effect("starts the branch timeout only when the hidden ACP prompt is sent", () =>
  Effect.gen(function* () {
    const ready = yield* Deferred.make<void>();
    const sent = yield* Deferred.make<void>();
    const request = yield* runHiddenPrompt({
      ...input,
      request: { operation: "generateBranchName", prompt: "name", responseTimeout: "20 seconds" },
      coordinator: undefined,
      runtime: {
        handleSessionUpdate: () => Deferred.await(ready),
        prompt: () => Deferred.succeed(sent, undefined).pipe(Effect.andThen(Effect.never)),
      },
    }).pipe(Effect.flip, Effect.forkChild);
    yield* TestClock.adjust("21 seconds");
    assert.isUndefined(request.pollUnsafe());
    yield* Deferred.succeed(ready, undefined);
    yield* Deferred.await(sent);
    yield* TestClock.adjust("20 seconds");
    assert.isDefined(request.pollUnsafe());
    assert.match((yield* Fiber.join(request)).message, /Timed out after 20 seconds/);
  }),
);
