import * as NodeDns from "node:dns";
import type * as NodeNet from "node:net";

import {
  isValidLoopbackSttBaseUrl,
  VoiceTranscriptionError,
  type VoiceTestEndpointResult,
} from "@hobotnica/contracts";
import { isLoopbackIpAddress } from "@hobotnica/shared/hostClassification";
import type * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Socket from "effect/socket/Socket";
import * as Stream from "effect/Stream";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { Agent, WebSocket } from "undici";

interface SpeechInput {
  readonly baseUrl: string;
  readonly model: string;
  readonly language: string;
  readonly prompt?: string;
  readonly sendPrompt?: boolean;
}
interface TranscriptionInput extends SpeechInput {
  readonly wavBytes: Uint8Array;
}
export interface StreamTranscriptionInput extends SpeechInput {
  readonly pcmChunks: Stream.Stream<Uint8Array>;
}
export type StreamTranscriptionDialect = "openai" | "vllm" | "whisperlivekit";
export type StreamTranscriptionEvent =
  | { readonly type: "dialect"; readonly dialect: StreamTranscriptionDialect }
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
const MAX_WS_FRAME_BYTES = 64 * 1024;
const MAX_TRANSCRIPT_TEXT_BYTES = 64 * 1024;
const MAX_WS_WIRE_BYTES = 4 * 1024 * 1024;
const MAX_PROMPT_REJECTIONS = 64;
const COMMIT_IDLE_MS = 5000;
export const REALTIME_COMMIT_MAX_MS = 12000;
const COMMIT_MAX_MS = REALTIME_COMMIT_MAX_MS;
const monotonicMillis = Effect.map(Clock.monotonicTimeNanos, (nanos) => Number(nanos / 1_000_000n));
// 100 ms of 16 kHz mono s16le PCM per realtime WebSocket frame.
const REALTIME_CHUNK_BYTES = 3200;
const decodeTranscript = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ text: Schema.String })),
);
const decodeRealtimeFrame = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const emptyTranscript = () =>
  new VoiceTranscriptionError({ code: "empty_transcript", detail: "No speech was detected." });
const oversized = () =>
  new VoiceTranscriptionError({
    code: "invalid_response",
    detail: "The local speech service returned an oversized transcript.",
  });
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
  if (typeof event.error === "string" && event.error.trim()) return event.error.trim();
  if (typeof event.message === "string" && event.message.trim()) return event.message.trim();
  return "The local realtime speech service returned an error.";
}

const lookupLoopback: NodeNet.LookupFunction = (hostname, options, callback) => {
  NodeDns.lookup(hostname, { ...options, all: true }, (error, addresses) => {
    if (error) return callback(error, "");
    const local = addresses.filter(({ address }) => isLoopbackIpAddress(address));
    const first = local[0];
    if (!first) return callback(new Error("No loopback address for speech service"), "");
    if (options.all) return callback(null, local);
    callback(null, first.address, first.family);
  });
};

const make = Effect.gen(function* () {
  const client = HttpClient.withScope(yield* HttpClient.HttpClient);
  const dispatcher = yield* Effect.acquireRelease(
    Effect.sync(() => new Agent({ allowH2: false, connect: { lookup: lookupLoopback } })),
    (agent) => Effect.promise(() => agent.destroy()),
  );
  // Effect's global constructor rejects options objects. Only replace that implementation.
  const globalConstructor = yield* Effect.service(Socket.WebSocketConstructor).pipe(
    Effect.provide(Socket.layerWebSocketConstructorGlobal),
  );
  const wsConstructor = Option.map(
    yield* Effect.serviceOption(Socket.WebSocketConstructor),
    (construct) =>
      construct === globalConstructor
        ? (url: string) => new WebSocket(url, { dispatcher })
        : construct,
  );
  const rejectedPrompts = new Set<string>();
  const promptFor = (input: SpeechInput) => {
    const key = JSON.stringify([URL.parse(input.baseUrl)?.href.replace(/\/+$/, ""), input.model]);
    const prompt =
      input.sendPrompt !== false && !rejectedPrompts.has(key) ? input.prompt?.trim() : undefined;
    return { key, prompt };
  };
  const rememberRejection = (key: string) => {
    rejectedPrompts.add(key);
    if (rejectedPrompts.size > MAX_PROMPT_REJECTIONS) {
      rejectedPrompts.delete(rejectedPrompts.values().next().value!);
    }
  };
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
      Effect.provideService(FetchHttpClient.RequestInit, {
        redirect: "error",
        // Node fetch and the installed Undici share the dispatcher protocol.
        dispatcher: dispatcher as unknown as NonNullable<RequestInit["dispatcher"]>,
      }),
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
      if (response.status === 400 && form?.has("prompt")) return response;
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
      const { key, prompt } = promptFor(input);
      if (prompt) form.set("prompt", prompt);
      let response = yield* request(input.baseUrl, "/v1/audio/transcriptions", form);
      const retry = response.status === 400 && !!prompt;
      if (retry) {
        form.delete("prompt");
        response = yield* request(input.baseUrl, "/v1/audio/transcriptions", form);
      }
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
      if (!text) return yield* emptyTranscript();
      if (retry) rememberRejection(key);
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
            highWaterMark: 256 * 1024,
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
          const readFrames = pull.pipe(
            Effect.mapError(
              (cause) =>
                new VoiceTranscriptionError({
                  code: "network_error",
                  detail: "The local realtime speech stream closed unexpectedly.",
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
          let committed = false;
          let configured = false;
          let idleDeadline = 0;
          let promptSent = false;
          const { key, prompt } = promptFor(input);
          const handshake = yield* Effect.sleep("4 seconds").pipe(
            Effect.andThen(
              Queue.fail(
                events,
                new VoiceTranscriptionError({
                  code: "timeout",
                  detail: "The local realtime speech handshake timed out.",
                }),
              ),
            ),
            Effect.forkScoped,
          );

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
            const now = yield* monotonicMillis;
            const hardDeadline = now + COMMIT_MAX_MS;
            idleDeadline = now + COMMIT_IDLE_MS;
            committed = true;
            yield* sendJson(
              openAiDialect
                ? { type: "input_audio_buffer.commit" }
                : { type: "input_audio_buffer.commit", final: true },
            );
            while (true) {
              const remaining = Math.min(idleDeadline, hardDeadline) - (yield* monotonicMillis);
              if (remaining <= 0) return yield* timedOut();
              yield* Effect.sleep(remaining);
            }
          });

          const committedSegments: string[] = [];
          let activeBuffer = "";
          let receivedBytes = 0;
          let lastEmitted = "";
          const renderedText = Effect.fnUntraced(function* () {
            const text = joinTranscriptParts(committedSegments, activeBuffer);
            if (
              Buffer.byteLength(activeBuffer) > MAX_TRANSCRIPT_TEXT_BYTES ||
              Buffer.byteLength(text) > MAX_TRANSCRIPT_TEXT_BYTES
            )
              return yield* oversized();
            return text.trim();
          });
          const emitPartial = Effect.fnUntraced(function* () {
            const text = yield* renderedText();
            if (text && text !== lastEmitted) {
              lastEmitted = text;
              yield* Queue.offer(events, { type: "partial", text });
            }
          });
          const finalize = Effect.fnUntraced(function* () {
            const text = yield* renderedText();
            if (!text) {
              return yield* emptyTranscript();
            }
            yield* Queue.offer(events, { type: "final", text });
            yield* Queue.end(events);
          });

          const configureSession = Effect.fnUntraced(function* (
            dialect: StreamTranscriptionDialect,
          ) {
            if (configured) return;
            configured = true;
            yield* Fiber.interrupt(handshake);
            yield* Queue.offer(events, { type: "dialect", dialect });
            const language = input.language.trim();
            promptSent = dialect !== "vllm" && !!prompt;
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
            yield* startSender(dialect === "openai").pipe(
              Effect.catchCause((cause) => Queue.failCause(events, cause)),
              Effect.forkScoped,
            );
          });

          let committedItemId: string | null = null;
          while (true) {
            for (const frame of yield* readFrames) {
              const frameBytes = Buffer.byteLength(frame);
              receivedBytes += frameBytes;
              if (frameBytes > MAX_WS_FRAME_BYTES || receivedBytes > MAX_WS_WIRE_BYTES)
                return yield* oversized();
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
                case "input_audio_buffer.committed":
                  if (committed && typeof parsed.item_id === "string" && parsed.item_id) {
                    committedItemId = parsed.item_id;
                  }
                  break;
                case "transcription.delta":
                case "transcription.text.delta":
                case "conversation.item.input_audio_transcription.delta":
                case "response.audio_transcript.delta":
                  if (!configured) yield* configureSession("vllm");
                  if (typeof parsed.delta === "string" && parsed.delta) {
                    if (committed) idleDeadline = (yield* monotonicMillis) + COMMIT_IDLE_MS;
                    activeBuffer += parsed.delta;
                    yield* emitPartial();
                  }
                  break;
                case "transcription.done":
                  if (!committed) break;
                  committedSegments.length = 0;
                  activeBuffer = typeof parsed.text === "string" ? parsed.text : "";
                  yield* finalize();
                  return;
                case "conversation.item.input_audio_transcription.completed":
                  if (typeof parsed.transcript === "string" && parsed.transcript.trim()) {
                    committedSegments.push(parsed.transcript.trim());
                    activeBuffer = "";
                  } else if (committed) {
                    activeBuffer = "";
                  }
                  if (
                    committed &&
                    (committedItemId === null || parsed.item_id === committedItemId)
                  ) {
                    yield* finalize();
                    return;
                  }
                  if (committed) idleDeadline = (yield* monotonicMillis) + COMMIT_IDLE_MS;
                  yield* emitPartial();
                  break;
                case "error": {
                  const detail = extractErrorDetail(parsed);
                  if (
                    promptSent &&
                    !activeBuffer &&
                    committedSegments.length === 0 &&
                    /prompt|context/i.test(detail)
                  )
                    rememberRejection(key);
                  return yield* new VoiceTranscriptionError({ code: "http_error", detail });
                }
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
