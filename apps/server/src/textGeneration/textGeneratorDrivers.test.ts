import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientResponse } from "effect/http";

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
