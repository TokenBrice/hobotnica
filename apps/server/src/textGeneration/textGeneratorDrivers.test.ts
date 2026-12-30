import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as TestClock from "effect/testing/TestClock";

import {
  MAX_TEXT_GENERATOR_RESPONSE_BYTES,
  TEXT_GENERATOR_DRIVERS,
} from "./textGeneratorDrivers.ts";

it.effect.each([
  [200, true],
  [200, false],
  [500, true],
  [500, false],
] as const)("caps HTTP %i text generator bodies with Content-Length=%s", ([status, lengthHeader]) =>
  Effect.gen(function* () {
    const json =
      status === 200
        ? { choices: [{ finish_reason: "stop", message: { content: "reply" } }] }
        : { error: { message: "provider error" } };
    const bytes = new TextEncoder().encode(
      JSON.stringify(json).padEnd(MAX_TEXT_GENERATOR_RESPONSE_BYTES, " "),
    );
    for (const overflow of [false, true]) {
      let pulls = 0;
      let cancelled = false;
      const body = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            pulls++;
            if (pulls === 1) controller.enqueue(bytes);
            else if (pulls === 2 && overflow) controller.enqueue(Uint8Array.of(32));
            else if (!overflow) controller.close();
            else throw new Error("Read continued after the byte limit was exceeded");
          },
          cancel() {
            cancelled = true;
          },
        },
        { highWaterMark: 0 },
      );
      const client = HttpClient.make((request) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(body, {
              status,
              headers: lengthHeader
                ? { "content-length": String(bytes.byteLength + Number(overflow)) }
                : {},
            }),
          ),
        ),
      );
      const result = yield* TEXT_GENERATOR_DRIVERS.openaiCompatible
        .generate({ baseUrl: "https://api.test", label: "Test API", apiKey: "" }, "model", "prompt")
        .pipe(Effect.provideService(HttpClient.HttpClient, client), Effect.result);
      expect(pulls).toBe(2);
      expect(cancelled).toBe(overflow);
      if (overflow) {
        expect(result).toMatchObject({
          _tag: "Failure",
          failure: { _tag: "TextGeneratorResponseTooLargeError", limitBytes: bytes.byteLength },
        });
      } else if (status === 200) {
        expect(result).toMatchObject({ _tag: "Success", success: "reply" });
      } else {
        expect(result).toMatchObject({
          _tag: "Failure",
          failure: {
            _tag: "TextGeneratorRequestError",
            detail: "Test API returned HTTP 500: provider error",
          },
        });
      }
    }
  }),
);

it.effect.each([401, 403, 429])("keeps credentials out of HTTP %i failure details", (status) =>
  Effect.gen(function* () {
    const apiKey = "test+/private=123";
    const message =
      `Invalid ${apiKey} or ${encodeURIComponent(apiKey)}. test%2b%2fprivate%3d123. bEaReR other-token, Bearer%20another-token. `.padEnd(
        292,
        " ",
      ) + apiKey;
    const client = HttpClient.make((request) =>
      Effect.succeed(
        HttpClientResponse.fromWeb(request, Response.json({ error: { message } }, { status })),
      ),
    );
    const failure = yield* TEXT_GENERATOR_DRIVERS.anthropic
      .generate({ baseUrl: "https://api.test", label: "Test API", apiKey }, "model", "prompt")
      .pipe(Effect.provideService(HttpClient.HttpClient, client), Effect.flip);
    if (status !== 429) {
      expect(failure.detail).toBe("Test API rejected the API key.");
    } else {
      expect(failure.detail).toContain("Invalid [REDACTED] or [REDACTED]");
      expect(failure.detail).not.toMatch(/test[+%]|other-token|another-token/);
    }
  }),
);

it.effect("clips scrubbed error details without splitting a surrogate pair", () =>
  Effect.gen(function* () {
    const apiKey = "private-test-key";
    const message = apiKey + "x".repeat(289) + "🚦 extra";
    const client = HttpClient.make((request) =>
      Effect.succeed(
        HttpClientResponse.fromWeb(request, Response.json({ error: { message } }, { status: 500 })),
      ),
    );
    const failure = yield* TEXT_GENERATOR_DRIVERS.openaiCompatible
      .generate({ baseUrl: "https://api.test", label: "Test API", apiKey }, "model", "prompt")
      .pipe(Effect.provideService(HttpClient.HttpClient, client), Effect.flip);
    expect(failure.detail).toBe("Test API returned HTTP 500: [REDACTED]" + "x".repeat(289));
  }),
);

it.effect.each([{}, { content: null }])("reports missing completion text for %j", (message) =>
  Effect.gen(function* () {
    const client = HttpClient.make((request) =>
      Effect.succeed(
        HttpClientResponse.fromWeb(request, Response.json({ choices: [{ message }] })),
      ),
    );
    const failure = yield* TEXT_GENERATOR_DRIVERS.openaiCompatible
      .generate({ baseUrl: "https://api.test", label: "Test API", apiKey: "" }, "model", "prompt")
      .pipe(Effect.provideService(HttpClient.HttpClient, client), Effect.flip);
    expect(failure.detail).toBe("Test API returned no text.");
  }),
);

const connection = { baseUrl: "https://api.test", label: "Test API", apiKey: "" };
const cleanupOptions = { systemPrompt: "Edit only.", temperature: 0, jsonMode: true };

/** Answers each request with the next reply and records the JSON bodies it was sent. */
const scriptedClient = (replies: ReadonlyArray<{ status: number; json: unknown }>) => {
  const bodies: unknown[] = [];
  const client = HttpClient.make((request) =>
    Effect.sync(() => {
      const { status, json } = replies[bodies.length]!;
      if (request.body._tag !== "Uint8Array") throw new Error("Expected a JSON body");
      bodies.push(JSON.parse(new TextDecoder().decode(request.body.body)));
      return HttpClientResponse.fromWeb(request, Response.json(json, { status }));
    }),
  );
  return { bodies, client };
};

const rejected = { status: 400, json: { error: { message: "unsupported parameter" } } };

const cleanupApis = [
  {
    kind: "openaiCompatible",
    reply: { status: 200, json: { choices: [{ message: { content: "reply" } }] } },
    basic: {
      model: "model",
      messages: [
        { role: "system", content: "Edit only." },
        { role: "user", content: "prompt" },
      ],
    },
    tuning: { temperature: 0, response_format: { type: "json_object" } },
  },
  {
    kind: "anthropic",
    reply: { status: 200, json: { content: [{ type: "text", text: "reply" }] } },
    basic: {
      model: "model",
      max_tokens: 8192,
      system: "Edit only.",
      messages: [{ role: "user", content: "prompt" }],
    },
    tuning: { temperature: 0 },
  },
] as const;

it.effect.each(cleanupApis)(
  "$kind sends the system prompt and tuning, and retries a 400 once without the tuning",
  ({ kind, reply, basic, tuning }) =>
    Effect.gen(function* () {
      const generate = (client: HttpClient.HttpClient) =>
        TEXT_GENERATOR_DRIVERS[kind]
          .generate(connection, "model", "prompt", cleanupOptions)
          .pipe(Effect.provideService(HttpClient.HttpClient, client));

      const accepted = scriptedClient([reply]);
      expect(yield* generate(accepted.client)).toBe("reply");
      expect(accepted.bodies).toEqual([{ ...basic, ...tuning }]);

      const retried = scriptedClient([rejected, reply]);
      expect(yield* generate(retried.client)).toBe("reply");
      expect(retried.bodies).toEqual([{ ...basic, ...tuning }, basic]);

      const refused = scriptedClient([rejected, rejected]);
      expect((yield* Effect.flip(generate(refused.client))).detail).toBe(
        "Test API returned HTTP 400: unsupported parameter",
      );
      expect(refused.bodies).toHaveLength(2);

      const failing = scriptedClient([{ status: 500, json: {} }]);
      yield* Effect.flip(generate(failing.client));
      expect(failing.bodies).toHaveLength(1);
    }),
);

it.effect.each(["openaiCompatible", "anthropic"] as const)(
  "%s does not retry a 400 when no tuning was sent",
  (kind) =>
    Effect.gen(function* () {
      const { bodies, client } = scriptedClient([rejected]);
      yield* TEXT_GENERATOR_DRIVERS[kind]
        .generate(connection, "model", "prompt")
        .pipe(Effect.provideService(HttpClient.HttpClient, client), Effect.flip);
      expect(bodies).toHaveLength(1);
    }),
);

it.effect.each([
  ["openaiCompatible", "3 seconds"],
  ["anthropic", "3 seconds"],
  ["openaiCompatible", undefined],
  ["anthropic", undefined],
] as const)("%s gives up after a response timeout of %s", ([kind, responseTimeout]) =>
  Effect.gen(function* () {
    const pending = yield* TEXT_GENERATOR_DRIVERS[kind]
      .generate(connection, "model", "prompt", { responseTimeout })
      .pipe(
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make(() => Effect.never),
        ),
        Effect.flip,
        Effect.forkChild,
      );
    yield* TestClock.adjust(responseTimeout ? "2999 millis" : "119999 millis");
    expect(pending.pollUnsafe()).toBeUndefined();
    yield* TestClock.adjust("1 millis");
    expect((yield* Fiber.join(pending)).detail).toBe("Test API took too long to respond.");
  }),
);
