import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import { acpPerTurnPromptUsage } from "@hobotnica/provider-acp/server/adapter";
import { makeDeepSeekUsage } from "./usage.ts";

const start = (turn: number, sessionId = "a", promptId = "first") => ({
  kind: "turn_start",
  incarnation: "physical-slot",
  sessionId,
  promptId,
  turn,
});
const step = (turn: number, index: number, sessionId = "a") => ({
  ...start(turn, sessionId),
  kind: "step",
  step: index,
  interrupted: false,
  usage: { inputTokens: 10, cacheReadTokens: 20, cacheWriteTokens: 3, outputTokens: 5 },
});
const end = (turn: number, measuredSteps: number, missingUsageSteps = 0, sessionId = "a") => ({
  ...start(turn, sessionId),
  kind: "turn_end",
  reason: { kind: "completed" },
  expectedSteps: measuredSteps + missingUsageSteps,
  measuredSteps,
  missingUsageSteps,
});

const promptEnd = (turns: number, sessionId = "a", promptId = "first") => ({
  kind: "prompt_end",
  incarnation: "physical-slot",
  sessionId,
  promptId,
  turns,
  ambiguous: false,
});

const setup = () => {
  const receiver = makeDeepSeekUsage();
  receiver.setIncarnation("physical-slot");
  return receiver;
};

it.effect("sums unique steps for each interleaved session and preserves absent counters", () =>
  Effect.gen(function* () {
    const receiver = setup();
    const a = receiver.beginPrompt("a", "first")!;
    const b = receiver.beginPrompt("b", "first")!;
    receiver.onFrame(start(1));
    receiver.onFrame(start(5, "b"));
    receiver.onFrame(step(1, 1));
    receiver.onFrame({ ...step(5, 1, "b"), incarnation: "old-slot" });
    receiver.onFrame(step(5, 1, "b"));
    receiver.onFrame(step(1, 1));
    receiver.onFrame({
      ...step(1, 2),
      usage: { inputTokens: 2, outputTokens: 3, reasoningTokens: 1 },
    });
    receiver.onFrame(end(5, 1, 0, "b"));
    receiver.onFrame(end(1, 2));
    receiver.onFrame(promptEnd(1));
    receiver.onFrame(promptEnd(1, "b"));
    const aSample = a.finish(yield* a.awaitEnd)!;
    const bSample = b.finish(yield* b.awaitEnd)!;
    assert.deepEqual(
      acpPerTurnPromptUsage(aSample.usage, false, "completed", false, aSample.complete),
      {
        usageScope: "main_agent",
        usageStatus: "complete",
        hasSubagents: false,
        inputTokens: 35,
        outputTokens: 8,
        cachedInputTokens: 20,
        cacheCreationTokens: 3,
        reasoningTokens: 1,
      },
    );
    assert.deepEqual(
      acpPerTurnPromptUsage(bSample.usage, false, "completed", false, bSample.complete),
      {
        usageScope: "main_agent",
        usageStatus: "complete",
        hasSubagents: false,
        inputTokens: 33,
        outputTokens: 5,
        cachedInputTokens: 20,
        cacheCreationTokens: 3,
      },
    );
  }),
);

it.effect("marks missing and rejected middle measurements partial", () =>
  Effect.gen(function* () {
    const receiver = setup();
    for (const malformed of [false, true]) {
      const turn = malformed ? 2 : 1;
      const promptId = "prompt-" + turn;
      const prompt = receiver.beginPrompt("a", promptId)!;
      receiver.onFrame(start(turn, "a", promptId));
      receiver.onFrame({ ...step(turn, 1), promptId });
      if (malformed) {
        receiver.onFrame({
          ...step(turn, 2),
          promptId,
          usage: { inputTokens: 10, outputTokens: -1 },
        });
      }
      receiver.onFrame({ ...step(turn, 3), promptId });
      receiver.onFrame({ ...(malformed ? end(turn, 3) : end(turn, 2, 1)), promptId });
      receiver.onFrame(promptEnd(1, "a", promptId));
      const sample = prompt.finish(yield* prompt.awaitEnd)!;
      assert.equal(sample.usage.inputTokens, 66);
      assert.equal(
        acpPerTurnPromptUsage(sample.usage, false, "completed", false, sample.complete).usageStatus,
        "partial",
      );
    }
  }),
);

it.effect("discards measurements if only the prompt end reports ambiguous ownership", () =>
  Effect.gen(function* () {
    const receiver = setup();
    const prompt = receiver.beginPrompt("a", "first")!;
    receiver.onFrame(start(1));
    receiver.onFrame({ ...step(1, 1), usage: { inputTokens: 100, outputTokens: 5 } });
    receiver.onFrame(end(1, 1));
    receiver.onFrame(start(2));
    receiver.onFrame(step(2, 1));
    receiver.onFrame(end(2, 1));
    receiver.onFrame({ ...promptEnd(2), ambiguous: true });
    assert.isUndefined(prompt.finish(yield* prompt.awaitEnd));
  }),
);

it.effect(
  "waits for all native turns and reconciles the prompt end against the received turns",
  () =>
    Effect.gen(function* () {
      for (const scenario of ["complete", "lost-start", "lost-end", "lost-prompt-end"] as const) {
        const receiver = setup();
        const prompt = receiver.beginPrompt("a", "first")!;
        receiver.onFrame(start(1));
        receiver.onFrame(step(1, 1));
        receiver.onFrame(end(1, 1));
        const waiting = yield* prompt.awaitEnd.pipe(Effect.forkChild({ startImmediately: true }));
        assert.isUndefined(waiting.pollUnsafe());
        if (scenario !== "lost-start") {
          receiver.onFrame(start(2));
          receiver.onFrame(step(2, 1));
          if (scenario !== "lost-end") receiver.onFrame(end(2, 1));
        }
        if (scenario === "lost-prompt-end") {
          yield* TestClock.adjust("249 millis");
          assert.isUndefined(waiting.pollUnsafe());
          yield* TestClock.adjust("1 millis");
        } else receiver.onFrame(promptEnd(2));
        const sample = prompt.finish(yield* Fiber.join(waiting))!;
        assert.equal(sample.usage.inputTokens, scenario === "lost-start" ? 33 : 66);
        assert.equal(sample.complete, scenario === "complete");
      }
    }),
);

it.effect(
  "flushes accepted steps once and drops frames after an interrupted or cancelled prompt",
  () =>
    Effect.gen(function* () {
      const receiver = setup();
      const first = receiver.beginPrompt("a", "first")!;
      receiver.onFrame(start(1));
      receiver.onFrame(step(1, 1));
      const waiting = yield* first.awaitEnd.pipe(Effect.forkChild({ startImmediately: true }));
      yield* Fiber.interrupt(waiting);
      const flushed = first.finish(false)!;
      assert.equal(flushed.complete, false);
      assert.equal(flushed.usage.inputTokens, 33);
      assert.isUndefined(first.finish(false));

      const next = receiver.beginPrompt("a", "next")!;
      receiver.onFrame(start(1, "a", "next"));
      receiver.onFrame({ ...step(1, 2), promptId: "next" });
      receiver.onFrame(start(2, "a", "next"));
      receiver.onFrame(step(2, 1));
      receiver.onFrame(end(2, 1));
      receiver.onFrame(promptEnd(1));
      receiver.onFrame({ ...step(2, 1), promptId: "next" });
      receiver.onFrame({ ...end(2, 1), promptId: "next" });
      receiver.onFrame(promptEnd(1, "a", "next"));
      const sample = next.finish(yield* next.awaitEnd)!;
      assert.equal(sample.complete, true);
      assert.equal(sample.usage.inputTokens, 33);
    }),
);

it.effect("recovers on the same lease after a pre-start cancellation or an unbound timeout", () =>
  Effect.gen(function* () {
    for (const replied of [false, true]) {
      const receiver = setup();
      const first = receiver.beginPrompt("a", "first")!;
      const waiting = yield* first.awaitEnd.pipe(Effect.forkChild({ startImmediately: true }));
      if (replied) receiver.onFrame(promptEnd(0));
      else yield* TestClock.adjust("250 millis");
      assert.isUndefined(first.finish(yield* Fiber.join(waiting)));

      const next = receiver.beginPrompt("a", "next")!;
      receiver.onFrame(start(1));
      receiver.onFrame(step(1, 1));
      receiver.onFrame(end(1, 1));
      receiver.onFrame(promptEnd(1));
      receiver.onFrame({ ...start(41, "a", "next"), incarnation: "old-slot" });
      receiver.onFrame(start(2, "a", "next"));
      receiver.onFrame({ ...step(2, 1), promptId: "next" });
      receiver.onFrame({ ...end(2, 1), promptId: "next" });
      receiver.onFrame(promptEnd(1, "a", "next"));
      const sample = next.finish(yield* next.awaitEnd)!;
      assert.equal(sample.complete, true);
      assert.equal(sample.usage.inputTokens, 33);
    }
  }),
);
