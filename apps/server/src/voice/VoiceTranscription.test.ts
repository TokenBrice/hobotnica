import { it, expect } from "@effect/vitest";
import { VOICE_DEFAULT_BASE_URL, VOICE_DEFAULT_MODEL } from "@hobotnica/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import { FetchHttpClient, HttpClient, HttpClientError, HttpClientResponse } from "effect/http";
import * as VoiceTranscription from "./VoiceTranscription.ts";

const input = {
  baseUrl: VOICE_DEFAULT_BASE_URL + "/stt/",
  language: "auto",
  model: VOICE_DEFAULT_MODEL,
  wavBytes: Uint8Array.of(1, 2),
};
const service = (client: HttpClient.HttpClient) =>
  Effect.service(VoiceTranscription.VoiceTranscription).pipe(
    Effect.provide(
      VoiceTranscription.layer.pipe(Layer.provide(Layer.succeed(HttpClient.HttpClient, client))),
    ),
  );

it.effect.each(["auto", " ", "sr"])("sends WAV multipart with language %s", (language) =>
  Effect.gen(function* () {
    const speech = yield* service(
      HttpClient.make((request) =>
        Effect.gen(function* () {
          expect(yield* Effect.serviceOption(FetchHttpClient.RequestInit)).toMatchObject({
            value: { redirect: "error" },
          });
          expect(yield* HttpClient.TracerPropagationEnabled).toBe(false);
          expect(request.method).toBe("POST");
          expect(request.url).toBe(VOICE_DEFAULT_BASE_URL + "/stt/v1/audio/transcriptions");
          if (request.body._tag !== "FormData") return yield* Effect.die("Expected multipart data");
          const form = request.body.formData;
          expect(form.get("file")).toMatchObject({
            name: "recording.wav",
            type: "audio/wav",
            size: 2,
          });
          expect(form.get("model")).toBe(input.model);
          expect(form.get("response_format")).toBe("json");
          expect(form.get("language")).toBe(language === "sr" ? "sr" : null);
          expect(form.get("prompt")).toBe(language === "sr" ? "context" : null);
          return HttpClientResponse.fromWeb(request, Response.json({ text: "  hi " }));
        }),
      ),
    );
    expect(
      yield* speech.transcribe({
        ...input,
        language,
        prompt: language === "sr" ? "context" : "  ",
      }),
    ).toEqual({ text: "hi" });
  }),
);

it.effect("rejects unsafe endpoints before dispatching either request", () =>
  Effect.gen(function* () {
    const speech = yield* service(HttpClient.make(() => Effect.die("Unexpected network request")));
    for (const baseUrl of [
      "http://localhost?q",
      "http://localhost#fragment",
      "http://user@localhost",
      "http://0.0.0.0",
      "http://[::]",
      "http://example.org",
    ]) {
      expect((yield* Effect.flip(speech.transcribe({ ...input, baseUrl }))).code).toBe(
        "invalid_endpoint",
      );
      expect((yield* speech.testEndpoint({ baseUrl })).ok).toBe(false);
    }
  }),
);

it.effect.each([
  [302, "{}", "http_error"],
  [500, "{}", "http_error"],
  [200, "{", "invalid_response"],
  [200, '{"text":1}', "invalid_response"],
  [200, '{"text":" "}', "empty_transcript"],
] as const)("maps status %i and body %s", ([status, body, code]) =>
  Effect.gen(function* () {
    const speech = yield* service(
      HttpClient.make((request) =>
        Effect.succeed(HttpClientResponse.fromWeb(request, new Response(body, { status }))),
      ),
    );
    expect((yield* Effect.flip(speech.transcribe(input))).code).toBe(code);
  }),
);

it.effect(
  "rejects a chunked transcript above the byte limit even with a small character count",
  () =>
    Effect.gen(function* () {
      const encoder = new TextEncoder();
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode('{"text":"'));
          const chunk = encoder.encode("ћ".repeat(256 * 1024));
          controller.enqueue(chunk);
          controller.enqueue(chunk);
          controller.enqueue(encoder.encode('"}'));
          controller.close();
        },
      });
      const speech = yield* service(
        HttpClient.make((request) =>
          Effect.succeed(HttpClientResponse.fromWeb(request, new Response(body))),
        ),
      );
      expect((yield* Effect.flip(speech.transcribe(input))).code).toBe("invalid_response");
    }),
);

it.effect("bounds transcription and endpoint probes independently", () =>
  Effect.gen(function* () {
    const speech = yield* service(HttpClient.make(() => Effect.never));
    const transcription = yield* Effect.forkChild(Effect.flip(speech.transcribe(input)));
    const probe = yield* Effect.forkChild(speech.testEndpoint(input));
    yield* TestClock.adjust("5 seconds");
    expect(yield* Fiber.join(probe)).toMatchObject({ ok: false, latencyMs: 5000 });
    yield* TestClock.adjust("115 seconds");
    expect((yield* Fiber.join(transcription)).code).toBe("timeout");
  }),
);

it.effect.each([200, 302, 404])(
  "probes models with status %i, falling back only on 404",
  (status) =>
    Effect.gen(function* () {
      const paths: string[] = [];
      const speech = yield* service(
        HttpClient.make((request) =>
          Effect.gen(function* () {
            expect(yield* Effect.serviceOption(FetchHttpClient.RequestInit)).toMatchObject({
              value: { redirect: "error" },
            });
            expect(yield* HttpClient.TracerPropagationEnabled).toBe(false);
            expect(request.method).toBe("GET");
            paths.push(new URL(request.url).pathname);
            return HttpClientResponse.fromWeb(
              request,
              new Response(null, { status: paths.length === 1 ? status : 200 }),
            );
          }),
        ),
      );
      expect((yield* speech.testEndpoint(input)).ok).toBe(status !== 302);
      expect(paths).toEqual(
        status === 404 ? ["/stt/v1/models", "/stt/health"] : ["/stt/v1/models"],
      );
    }),
);

it.effect("reports an unreachable service without leaking the transport error", () =>
  Effect.gen(function* () {
    const speech = yield* service(
      HttpClient.make((request) =>
        Effect.fail(
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({ request }),
          }),
        ),
      ),
    );
    expect((yield* speech.testEndpoint(input)).ok).toBe(false);
    expect((yield* Effect.flip(speech.transcribe(input))).code).toBe("network_error");
  }),
);
