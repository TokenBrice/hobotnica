import {
  isValidLoopbackSttBaseUrl,
  VoiceTranscriptionError,
  type VoiceTestEndpointResult,
} from "@hobotnica/contracts";
import type * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Socket from "effect/socket/Socket";
import * as Stream from "effect/Stream";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";

interface TranscriptionInput {
  readonly wavBytes: Uint8Array;
  readonly baseUrl: string;
  readonly model: string;
  readonly language: string;
  readonly prompt?: string;
}
export interface StreamTranscriptionInput {
  readonly baseUrl: string;
  readonly model: string;
  readonly language: string;
  readonly prompt?: string;
  readonly pcmChunks: Stream.Stream<Uint8Array>;
}
export type StreamTranscriptionEvent =
  | { readonly type: "partial"; readonly text: string }
  | { readonly type: "final"; readonly text: string };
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
    readonly streamTranscribe: (
      input: StreamTranscriptionInput,
    ) => Stream.Stream<StreamTranscriptionEvent, VoiceTranscriptionError>;
    readonly testEndpoint: (input: ProbeInput) => Effect.Effect<VoiceTestEndpointResult>;
  }
>()("hobotnica/voice/VoiceTranscription") {}

const MAX_TRANSCRIPT_BYTES = 1024 * 1024;
// 100 ms of 16 kHz mono s16le PCM per realtime WebSocket frame.
const REALTIME_CHUNK_BYTES = 3200;
const decodeTranscript = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ text: Schema.String })),
);
const decodeRealtimeFrame = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const isVoiceTranscriptionError = Schema.is(VoiceTranscriptionError);
const timedOut = () =>
  Effect.fail(
    new VoiceTranscriptionError({ code: "timeout", detail: "The local speech service timed out." }),
  );

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function realtimeUrl(baseUrl: string): string {
  const trimmed = baseUrl.replace(/\/+$/, "");
  const wsBase = trimmed.replace(/^http(s?):\/\//i, "ws$1://");
  return `${wsBase}/v1/realtime?intent=transcription`;
}

function joinTranscriptParts(committed: ReadonlyArray<string>, active: string): string {
  let out = "";
  for (const part of committed) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    out = out ? `${out} ${trimmed}` : trimmed;
  }
  const activeTrimmed = active.trimStart();
  if (!activeTrimmed) return out;
  if (!out) return activeTrimmed;
  return /[\s([{«„]$/u.test(out) || /^[\s.,!?;:)\]}»”]/u.test(activeTrimmed)
    ? out + activeTrimmed
    : `${out} ${activeTrimmed}`;
}

function encodeBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
}

function extractErrorDetail(event: Record<string, unknown>): string {
  if (
    isRecord(event.error) &&
    typeof event.error.message === "string" &&
    event.error.message.trim()
  )
    return event.error.message.trim();
  if (typeof event.message === "string" && event.message.trim()) return event.message.trim();
  return "The local realtime speech service returned an error.";
}

const make = Effect.gen(function* () {
  const client = HttpClient.withScope(yield* HttpClient.HttpClient);
  const wsConstructor = yield* Effect.serviceOption(Socket.WebSocketConstructor);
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
  const streamTranscribe = (
    input: StreamTranscriptionInput,
  ): Stream.Stream<StreamTranscriptionEvent, VoiceTranscriptionError> =>
    Stream.unwrap(
      Effect.gen(function* () {
        if (!isValidLoopbackSttBaseUrl(input.baseUrl)) {
          return Stream.fail(
            new VoiceTranscriptionError({
              code: "invalid_endpoint",
              detail: "Choose an HTTP or HTTPS loopback URL.",
            }),
          );
        }
        if (Option.isNone(wsConstructor)) {
          return Stream.fail(
            new VoiceTranscriptionError({
              code: "network_error",
              detail: "Realtime speech streaming is unavailable.",
            }),
          );
        }
        const events = yield* Queue.unbounded<
          StreamTranscriptionEvent,
          VoiceTranscriptionError | Cause.Done
        >();
        const run = Effect.gen(function* () {
          const socket = yield* Socket.makeWebSocket(realtimeUrl(input.baseUrl), {
            openTimeout: "3 seconds",
          }).pipe(Effect.provideService(Socket.WebSocketConstructor, wsConstructor.value));
          const pull = yield* Socket.readerString(socket).pipe(
            Effect.mapError(
              (cause) =>
                new VoiceTranscriptionError({
                  code: "network_error",
                  detail: "Could not open the local realtime speech stream.",
                  cause,
                }),
            ),
          );
          const writer = yield* socket.writer;
          const sendJson = (payload: Record<string, unknown>) =>
            writer.write(JSON.stringify(payload)).pipe(
              Effect.mapError(
                (cause) =>
                  new VoiceTranscriptionError({
                    code: "network_error",
                    detail: "Could not write to the local realtime speech stream.",
                    cause,
                  }),
              ),
            );
          const commitSent = yield* Deferred.make<void>();
          let committed = false;
          let configured = false;
          let sender: Fiber.Fiber<void, VoiceTranscriptionError> | undefined;

          const startSender = Effect.fn("VoiceTranscription.realtimeSend")(function* (
            openAiDialect: boolean,
          ) {
            const staging = new Uint8Array(REALTIME_CHUNK_BYTES);
            let staged = 0;
            const flush = Effect.fnUntraced(function* (bytes: Uint8Array) {
              if (!bytes.byteLength) return;
              yield* sendJson({ type: "input_audio_buffer.append", audio: encodeBase64(bytes) });
            });
            yield* input.pcmChunks.pipe(
              Stream.runForEach((chunk) =>
                Effect.gen(function* () {
                  let offset = 0;
                  while (offset < chunk.byteLength) {
                    const space = REALTIME_CHUNK_BYTES - staged;
                    const take = Math.min(space, chunk.byteLength - offset);
                    staging.set(chunk.subarray(offset, offset + take), staged);
                    staged += take;
                    offset += take;
                    if (staged === REALTIME_CHUNK_BYTES) {
                      yield* flush(staging);
                      staged = 0;
                    }
                  }
                }),
              ),
            );
            if (staged > 0) {
              yield* flush(staging.subarray(0, staged));
              staged = 0;
            }
            committed = true;
            yield* Deferred.succeed(commitSent, undefined);
            yield* sendJson(
              openAiDialect
                ? { type: "input_audio_buffer.commit" }
                : { type: "input_audio_buffer.commit", final: true },
            );
          });

          // Fail cleanly if the server stops responding after the final commit.
          yield* Deferred.await(commitSent).pipe(
            Effect.andThen(Effect.sleep("30 seconds")),
            Effect.andThen(
              Queue.fail(
                events,
                new VoiceTranscriptionError({
                  code: "timeout",
                  detail: "The local speech service timed out.",
                }),
              ),
            ),
            Effect.forkScoped,
          );

          const committedSegments: string[] = [];
          let activeBuffer = "";
          let receivedBytes = 0;
          let lastEmitted = "";
          const emitPartial = Effect.fnUntraced(function* () {
            const text = joinTranscriptParts(committedSegments, activeBuffer).trim();
            if (text && text !== lastEmitted) {
              lastEmitted = text;
              yield* Queue.offer(events, { type: "partial", text });
            }
          });
          const finalize = Effect.fnUntraced(function* () {
            const text = joinTranscriptParts(committedSegments, activeBuffer).trim();
            if (!text) {
              return yield* new VoiceTranscriptionError({
                code: "empty_transcript",
                detail: "No speech was detected.",
              });
            }
            yield* Queue.offer(events, { type: "final", text });
            yield* Queue.end(events);
          });

          const configureSession = Effect.fnUntraced(function* (
            dialect: "openai" | "vllm" | "whisperlivekit",
          ) {
            if (configured) return;
            configured = true;
            const language = input.language.trim();
            const prompt = input.prompt?.trim();
            if (dialect === "openai") {
              const transcription: Record<string, string> = { model: input.model };
              if (language && language !== "auto") transcription.language = language;
              if (prompt) transcription.prompt = prompt;
              yield* sendJson({
                type: "session.update",
                session: {
                  input_audio_format: "pcm16",
                  input_audio_transcription: transcription,
                  turn_detection: null,
                },
              });
            } else {
              // Both vLLM and WhisperLiveKit switch to 16 kHz PCM16 on top-level session.update.
              const update: Record<string, unknown> = {
                type: "session.update",
                model: input.model,
              };
              if (dialect === "whisperlivekit") {
                if (language && language !== "auto") update.language = language;
                if (prompt) update.prompt = prompt;
              }
              yield* sendJson(update);
              yield* sendJson({ type: "input_audio_buffer.commit" });
            }
            sender = yield* startSender(dialect === "openai").pipe(
              Effect.tapError((error) => Queue.fail(events, error)),
              Effect.forkScoped,
            );
          });

          while (true) {
            const pullEffect = configured
              ? pull
              : pull.pipe(
                  Effect.timeoutOrElse({
                    duration: "3 seconds",
                    orElse: () =>
                      Effect.fail(
                        new VoiceTranscriptionError({
                          code: "timeout",
                          detail: "The local realtime speech handshake timed out.",
                        }),
                      ),
                  }),
                );
            const batchResult = yield* Effect.result(pullEffect);
            if (batchResult._tag === "Failure") {
              const failure = batchResult.failure;
              if (isVoiceTranscriptionError(failure)) return yield* failure;
              if (committed && joinTranscriptParts(committedSegments, activeBuffer).trim()) {
                yield* finalize();
                return;
              }
              return yield* new VoiceTranscriptionError({
                code: "network_error",
                detail: "The local realtime speech stream closed unexpectedly.",
                cause: failure,
              });
            }
            for (const frame of batchResult.success) {
              receivedBytes += Buffer.byteLength(frame, "utf8");
              if (receivedBytes > MAX_TRANSCRIPT_BYTES) {
                return yield* new VoiceTranscriptionError({
                  code: "invalid_response",
                  detail: "The local speech service returned an oversized transcript.",
                });
              }
              const parsed = yield* decodeRealtimeFrame(frame).pipe(
                Effect.mapError(
                  (cause) =>
                    new VoiceTranscriptionError({
                      code: "invalid_response",
                      detail: "The local speech service returned an invalid transcript.",
                      cause,
                    }),
                ),
              );
              if (!isRecord(parsed) || typeof parsed.type !== "string") continue;
              switch (parsed.type) {
                case "session.created":
                  yield* configureSession(
                    !isRecord(parsed.session)
                      ? "vllm"
                      : typeof parsed.id === "string"
                        ? "whisperlivekit"
                        : "openai",
                  );
                  break;
                case "transcription.delta":
                case "transcription.text.delta":
                case "conversation.item.input_audio_transcription.delta":
                case "response.audio_transcript.delta":
                  if (!configured) yield* configureSession("vllm");
                  if (typeof parsed.delta === "string" && parsed.delta) {
                    activeBuffer += parsed.delta;
                    yield* emitPartial();
                  }
                  break;
                case "transcription.done":
                  if (typeof parsed.text === "string" && parsed.text.trim()) {
                    activeBuffer = parsed.text;
                  }
                  yield* finalize();
                  return;
                case "conversation.item.input_audio_transcription.completed":
                  if (typeof parsed.transcript === "string" && parsed.transcript.trim()) {
                    committedSegments.push(parsed.transcript.trim());
                    activeBuffer = "";
                  }
                  if (committed) {
                    yield* finalize();
                    return;
                  }
                  yield* emitPartial();
                  break;
                case "error":
                  return yield* new VoiceTranscriptionError({
                    code: "http_error",
                    detail: extractErrorDetail(parsed),
                  });
              }
            }
            if (sender) {
              const exit = yield* Fiber.await(sender).pipe(
                Effect.timeoutOrElse({
                  duration: "0 millis",
                  orElse: () => Effect.succeed(null),
                }),
              );
              if (exit && exit._tag === "Failure") {
                return yield* Effect.failCause(exit.cause);
              }
            }
          }
        }).pipe(
          Effect.scoped,
          Effect.catch((error) => Queue.fail(events, error)),
          Effect.ensuring(Queue.end(events)),
        );
        yield* Effect.forkScoped(run);
        return Stream.fromQueue(events);
      }),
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
  return VoiceTranscription.of({ transcribe, streamTranscribe, testEndpoint });
});

export const layer = Layer.effect(VoiceTranscription, make);
