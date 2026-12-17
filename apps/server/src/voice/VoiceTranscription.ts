import {
  isValidLoopbackSttBaseUrl,
  VoiceTranscriptionError,
  type VoiceTestEndpointResult,
} from "@hobotnica/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";

interface TranscriptionInput {
  readonly wavBytes: Uint8Array;
  readonly baseUrl: string;
  readonly model: string;
  readonly language: string;
  readonly prompt?: string;
}
interface ProbeInput {
  readonly baseUrl: string;
  readonly model?: string;
}

export class VoiceTranscription extends Context.Service<
  VoiceTranscription,
  {
    readonly transcribe: (
      input: TranscriptionInput,
    ) => Effect.Effect<{ readonly text: string }, VoiceTranscriptionError>;
    readonly testEndpoint: (input: ProbeInput) => Effect.Effect<VoiceTestEndpointResult>;
  }
>()("hobotnica/voice/VoiceTranscription") {}

const MAX_TRANSCRIPT_BYTES = 1024 * 1024;
const decodeTranscript = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ text: Schema.String })),
);
const timedOut = () =>
  Effect.fail(
    new VoiceTranscriptionError({ code: "timeout", detail: "The local speech service timed out." }),
  );

const make = Effect.gen(function* () {
  const client = HttpClient.withScope(yield* HttpClient.HttpClient);
  const request = Effect.fn("VoiceTranscription.request")(function* (
    baseUrl: string,
    path: string,
    form?: FormData,
  ) {
    if (!isValidLoopbackSttBaseUrl(baseUrl))
      return yield* new VoiceTranscriptionError({
        code: "invalid_endpoint",
        detail: "Choose an HTTP or HTTPS loopback URL.",
      });
    const url = baseUrl.replace(/\/+$/, "") + path;
    const req = form
      ? HttpClientRequest.post(url).pipe(HttpClientRequest.bodyFormData(form))
      : HttpClientRequest.get(url);
    const response = yield* client.execute(req).pipe(
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
      Effect.provideService(HttpClient.TracerPropagationEnabled, false),
      Effect.mapError(
        (cause) =>
          new VoiceTranscriptionError({
            code: "network_error",
            detail: "Could not reach the local speech service.",
            cause,
          }),
      ),
    );
    if (response.status < 200 || response.status >= 300) {
      if (path === "/v1/models" && response.status === 404) return response;
      return yield* new VoiceTranscriptionError({
        code: "http_error",
        detail: `The local speech service returned HTTP ${response.status}.`,
      });
    }
    return response;
  });
  const transcribe = Effect.fn("VoiceTranscription.transcribe")(
    function* (input: TranscriptionInput) {
      const form = new FormData();
      form.set(
        "file",
        new Blob([new Uint8Array(input.wavBytes)], { type: "audio/wav" }),
        "recording.wav",
      );
      form.set("model", input.model);
      form.set("response_format", "json");
      const language = input.language.trim();
      if (language && language !== "auto") form.set("language", language);
      if (input.prompt?.trim()) form.set("prompt", input.prompt.trim());
      const response = yield* request(input.baseUrl, "/v1/audio/transcriptions", form);
      let bytes = 0;
      const body = yield* response.stream.pipe(
        Stream.tap((chunk) => {
          bytes += chunk.byteLength;
          return bytes > MAX_TRANSCRIPT_BYTES
            ? Effect.fail("Transcript response too large" as const)
            : Effect.void;
        }),
        Stream.decodeText(),
        Stream.mkString,
        Effect.flatMap(decodeTranscript),
        Effect.mapError(
          (cause) =>
            new VoiceTranscriptionError({
              code: "invalid_response",
              detail: "The local speech service returned an invalid transcript.",
              cause,
            }),
        ),
      );
      const text = body.text.trim();
      if (!text)
        return yield* new VoiceTranscriptionError({
          code: "empty_transcript",
          detail: "No speech was detected.",
        });
      return { text };
    },
    Effect.scoped,
    Effect.timeoutOrElse({ duration: "120 seconds", orElse: timedOut }),
  );
  const probe = Effect.fn("VoiceTranscription.probe")(
    function* (baseUrl: string) {
      const response = yield* request(baseUrl, "/v1/models");
      if (response.status === 404) yield* request(baseUrl, "/health");
    },
    Effect.scoped,
    Effect.timeoutOrElse({ duration: "5 seconds", orElse: timedOut }),
  );
  const testEndpoint = Effect.fn("VoiceTranscription.testEndpoint")(function* (input: ProbeInput) {
    const start = yield* Clock.currentTimeMillis;
    const result = yield* Effect.result(probe(input.baseUrl));
    return {
      ok: result._tag === "Success",
      latencyMs: Math.max(0, (yield* Clock.currentTimeMillis) - start),
      detail:
        result._tag === "Success"
          ? "The local speech service is reachable."
          : result.failure.detail,
    };
  });
  return VoiceTranscription.of({ transcribe, testEndpoint });
});

export const layer = Layer.effect(VoiceTranscription, make);
