import { assert, it } from "@effect/vitest";
import { ProviderInstanceId, TextGenerationError } from "@hobotnica/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import * as Schema from "effect/Schema";

import { decodeJsonReply, fromRunner } from "./textGenerationOperations.ts";

// regression: #23726 a reply that echoes the schema key replaced the seed title with "title"
it.effect("fails a thread title reply that is only the schema key", () =>
  Effect.gen(function* () {
    const textGeneration = fromRunner("Stub", (request) =>
      decodeJsonReply(request, "Stub", '{"title":"title","needsRefinement":false}'),
    );

    const outcome = yield* textGeneration
      .generateThreadTitle({
        cwd: process.cwd(),
        message: "$implement Issue #140",
        modelSelection: {
          instanceId: ProviderInstanceId.make("pi"),
          model: "anthropic/claude-haiku-4-5",
        },
      })
      .pipe(Effect.match({ onFailure: (error) => error, onSuccess: (result) => result }));

    assert.instanceOf(outcome, TextGenerationError);
    assert.strictEqual(outcome.operation, "generateThreadTitle");
  }),
);

it.effect(
  "decodes a JSON object after prose, ignores extra fields and rejects malformed ones",
  () =>
    Effect.gen(function* () {
      const request = {
        operation: "generateThreadTitle",
        outputSchema: Schema.Struct({ title: Schema.String }),
      } as const;
      const result = yield* decodeJsonReply(
        request,
        "Stub",
        'Example {title} or {}.\n{"title":"Fix login"}',
      );
      assert.deepEqual(result, { title: "Fix login" });
      assert.deepEqual(
        yield* decodeJsonReply(request, "Stub", '{"title":"Fix login","extra":true}'),
        { title: "Fix login" },
      );
      for (const text of ['{"title":"Fix login",}', '{"title":42}']) {
        const failure = yield* Effect.flip(decodeJsonReply(request, "Stub", text));
        assert.equal(failure.detail, "Stub returned invalid structured output.");
      }
    }),
);

it.effect("bounds branch answers by default for runners without separate startup", () =>
  Effect.gen(function* () {
    const generation = fromRunner("Stub", () => Effect.never);
    const pending = yield* generation
      .generateBranchName({
        cwd: "/tmp",
        message: "Fix login",
        modelSelection: { instanceId: ProviderInstanceId.make("stub"), model: "stub" },
        responseTimeout: "20 seconds",
      })
      .pipe(Effect.flip, Effect.forkChild);
    yield* TestClock.adjust("20 seconds");
    assert.equal((yield* Fiber.join(pending)).detail, "Timed out after 20 seconds.");
  }),
);
