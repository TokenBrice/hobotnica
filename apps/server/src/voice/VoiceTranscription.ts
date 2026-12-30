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
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Pull from "effect/Pull";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Socket from "effect/socket/Socket";
import * as Stream from "effect/Stream";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  type HttpClientResponse,
} from "effect/http";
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
export type StreamTranscriptionDialect = "openai" | "vllm" | "whisperlivekit" | "deepgram";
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
const MAX_CACHE_ENTRIES = 64;
const ENDPOINT_CACHE_TTL_MS = 60_000;
const MAX_LISTEN_CONTEXT_CHARS = 1000;
// About 2 s of 16 kHz mono s16le PCM, kept so a connection that fails early loses no speech.
const MAX_REPLAY_BYTES = 64 * 1024;
const PCM_QUEUE_FRAMES = 16;
const COMMIT_IDLE_MS = 5000;
export const REALTIME_COMMIT_MAX_MS = 12000;
const COMMIT_MAX_MS = REALTIME_COMMIT_MAX_MS;
const monotonicMillis = Effect.map(Clock.monotonicTimeNanos, (nanos) => Number(nanos / 1_000_000n));
// 100 ms of 16 kHz mono s16le PCM per realtime WebSocket frame.
const REALTIME_CHUNK_BYTES = 3200;
const decodeTranscript = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ text: Schema.String })),
);
const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const emptyTranscript = () =>
  new VoiceTranscriptionError({ code: "empty_transcript", detail: "No speech was detected." });
const oversized = () =>
  new VoiceTranscriptionError({
    code: "invalid_response",
    detail: "The local speech service returned an oversized transcript.",
  });
const networkError = (detail: string, cause?: unknown) =>
  new VoiceTranscriptionError({
    code: "network_error",
    detail,
    ...(cause === undefined ? {} : { cause }),
  });
const timedOut = () =>
  Effect.fail(
    new VoiceTranscriptionError({ code: "timeout", detail: "The local speech service timed out." }),
  );

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function normalizeBaseUrl(baseUrl: string): string {
  return (URL.parse(baseUrl)?.href ?? baseUrl).replace(/\/+$/, "");
}

function webSocketUrl(baseUrl: string, path: string): string {
  return baseUrl.replace(/\/+$/, "").replace(/^http(s?):\/\//i, "ws$1://") + path;
}

function listenUrl(input: SpeechInput, context: string | undefined): string {
  const query = new URLSearchParams({
    encoding: "linear16",
    sample_rate: "16000",
    channels: "1",
    interim_results: "true",
    endpointing: "false",
  });
  const language = input.language.trim();
  if (language && language !== "auto") query.set("language", language);
  if (context) query.set("context", context);
  return webSocketUrl(input.baseUrl, `/v1/listen?${query}`);
}

function joinTranscriptParts(parts: ReadonlyArray<string>): string {
  let out = "";
  for (const part of parts) {
    const text = part.trim();
    if (!text) continue;
    // Attach French elisions ("l'" + "application"), contractions/splits before apostrophe or
    // hyphen ("ouvre l" + "'application", "I don" + "'t", "peut" + "-être"), and punctuation.
    const attached =
      !out ||
      /[([{«„'’]$/u.test(out) ||
      /^[.,!?;:)\]}»”]/u.test(text) ||
      (/[\p{L}\p{N}]$/u.test(out) && /^['’-][\p{L}\p{N}]/u.test(text));
    out += attached ? text : ` ${text}`;
  }
  return out;
}

function encodePcm16(samples: Int16Array): Uint8Array {
  const bytes = new Uint8Array(samples.length * 2);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < samples.length; i++) view.setInt16(i * 2, samples[i]!, true);
  return bytes;
}

/**
 * Linear 16 kHz to 24 kHz resampler. Outputs sit 2/3 of an input sample apart and trail the newest
 * input, so every sample pair yields three outputs at once and no chunk boundary needs lookahead.
 */
function makeUpsampler(): (pcm: Uint8Array) => Uint8Array {
  let previous: number | undefined;
  let second = false;
  return (pcm) => {
    const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
    const count = Math.floor(pcm.byteLength / 2);
    const out = new Int16Array(count + Math.floor((count + (second ? 1 : 0)) / 2));
    let written = 0;
    const push = (sample: number) => {
      out[written++] = Math.max(-32768, Math.min(32767, Math.round(sample)));
    };
    for (let i = 0; i < count; i++) {
      const sample = view.getInt16(i * 2, true);
      const from = previous ?? sample;
      push(from + ((sample - from) * (second ? 1 : 2)) / 3);
      if (second) push(sample);
      second = !second;
      previous = sample;
    }
    return encodePcm16(out);
  };
}

function encodeBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
}

function extractErrorDetail(event: Record<string, unknown>): string {
  if (typeof event.description === "string" && event.description.trim())
    return event.description.trim();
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

function listenTranscript(event: Record<string, unknown>): string | null {
  if (!isRecord(event.channel) || !Array.isArray(event.channel.alternatives)) return null;
  const best: unknown = event.channel.alternatives[0];
  return isRecord(best) && typeof best.transcript === "string" ? best.transcript : null;
}

function remember<A>(cache: Map<string, A>, key: string, value: A): void {
  cache.delete(key);
  cache.set(key, value);
  if (cache.size > MAX_CACHE_ENTRIES) cache.delete(cache.keys().next().value!);
}

type StreamEvents = Queue.Queue<StreamTranscriptionEvent, VoiceTranscriptionError | Cause.Done>;

/** Rechunks the capture into fixed frames and replays the first ones when a connection is retried. */
const makeAudioSource = Effect.fnUntraced(function* (pcmChunks: Stream.Stream<Uint8Array>) {
  const frames = yield* Queue.bounded<Uint8Array, Cause.Done>(PCM_QUEUE_FRAMES);
  const staging = new Uint8Array(REALTIME_CHUNK_BYTES);
  let staged = 0;
  yield* pcmChunks.pipe(
    Stream.runForEach((chunk) =>
      Effect.gen(function* () {
        let offset = 0;
        while (offset < chunk.byteLength) {
          const take = Math.min(REALTIME_CHUNK_BYTES - staged, chunk.byteLength - offset);
          staging.set(chunk.subarray(offset, offset + take), staged);
          staged += take;
          offset += take;
          if (staged === REALTIME_CHUNK_BYTES) {
            staged = 0;
            yield* Queue.offer(frames, staging.slice());
          }
        }
      }),
    ),
    Effect.andThen(
      Effect.suspend(() =>
        staged > 0 ? Queue.offer(frames, staging.slice(0, staged)) : Effect.void,
      ),
    ),
    Effect.andThen(Queue.end(frames)),
    Effect.catchCause((cause) => Queue.failCause(frames, cause)),
    Effect.forkScoped,
  );
  let replay: Uint8Array[] | null = [];
  let replayBytes = 0;
  // A frame taken by a sender that is being interrupted must still reach the replay buffer.
  const next = Effect.uninterruptibleMask((restore) =>
    restore(Queue.take(frames)).pipe(
      Effect.map((frame) => {
        replayBytes += frame.byteLength;
        if (replayBytes > MAX_REPLAY_BYTES) replay = null;
        replay?.push(frame);
        return frame;
      }),
    ),
  );
  return {
    canReplay: () => replay !== null,
    dropReplay: () => {
      replay = null;
    },
    /** Sends every frame from the start of the capture, returning once the capture has ended. */
    sendAll: Effect.fnUntraced(
      function* (send: (frame: Uint8Array) => Effect.Effect<void, VoiceTranscriptionError>) {
        for (const frame of replay ?? []) yield* send(frame);
        while (true) yield* send(yield* next);
      },
      Pull.catchDone(() => Effect.void),
    ),
  };
});
type AudioSource = Effect.Success<ReturnType<typeof makeAudioSource>>;

function makeTranscript(events: StreamEvents, audio: AudioSource) {
  const committedSegments: string[] = [];
  let activeBuffer = "";
  let lastEmitted = "";
  const renderedText = Effect.fnUntraced(function* () {
    const text = joinTranscriptParts([...committedSegments, activeBuffer]);
    if (
      Buffer.byteLength(activeBuffer) > MAX_TRANSCRIPT_TEXT_BYTES ||
      Buffer.byteLength(text) > MAX_TRANSCRIPT_TEXT_BYTES
    )
      return yield* oversized();
    return text;
  });
  return {
    isEmpty: () => !lastEmitted && !activeBuffer && committedSegments.length === 0,
    append: (delta: string) => {
      activeBuffer += delta;
    },
    setActive: (text: string) => {
      activeBuffer = text;
    },
    commit: (text: string) => {
      if (text.trim()) committedSegments.push(text.trim());
      activeBuffer = "";
    },
    replace: (text: string) => {
      committedSegments.length = 0;
      activeBuffer = text;
    },
    emitPartial: Effect.fnUntraced(function* () {
      const text = yield* renderedText();
      if (!text || text === lastEmitted) return;
      lastEmitted = text;
      audio.dropReplay();
      yield* Queue.offer(events, { type: "partial", text });
    }),
    finalize: Effect.fnUntraced(function* () {
      const text = yield* renderedText();
      if (!text) return yield* emptyTranscript();
      yield* Queue.offer(events, { type: "final", text });
      yield* Queue.end(events);
    }),
  };
}

/** Tracks the wait for the final transcript once the capture has ended. */
function makeCommitDeadline() {
  let committed = false;
  let idleDeadline = 0;
  return {
    committed: () => committed,
    refresh: Effect.fnUntraced(function* () {
      if (committed) idleDeadline = (yield* monotonicMillis) + COMMIT_IDLE_MS;
    }),
    /** Sends the end-of-audio message, then fails if the service stops making progress. */
    commit: Effect.fnUntraced(function* (send: Effect.Effect<void, VoiceTranscriptionError>) {
      const now = yield* monotonicMillis;
      const hardDeadline = now + COMMIT_MAX_MS;
      idleDeadline = now + COMMIT_IDLE_MS;
      committed = true;
      yield* send;
      while (true) {
        const remaining = Math.min(idleDeadline, hardDeadline) - (yield* monotonicMillis);
        if (remaining <= 0) return yield* timedOut();
        yield* Effect.sleep(remaining);
      }
    }),
  };
}

/** Reads bounded JSON events until the handler returns an outcome. */
const readEvents = Effect.fnUntraced(function* <A>(
  readFrames: Effect.Effect<ReadonlyArray<string>, VoiceTranscriptionError>,
  handle: (
    event: Record<string, unknown>,
  ) => Effect.Effect<A | undefined, VoiceTranscriptionError, Scope.Scope>,
) {
  let receivedBytes = 0;
  while (true) {
    for (const frame of yield* readFrames) {
      const frameBytes = Buffer.byteLength(frame);
      receivedBytes += frameBytes;
      if (frameBytes > MAX_WS_FRAME_BYTES || receivedBytes > MAX_WS_WIRE_BYTES)
        return yield* oversized();
      const event = yield* decodeJson(frame).pipe(
        Effect.mapError(
          (cause) =>
            new VoiceTranscriptionError({
              code: "invalid_response",
              detail: "The local speech service returned an invalid transcript.",
              cause,
            }),
        ),
      );
      if (!isRecord(event)) continue;
      const outcome = yield* handle(event);
      if (outcome !== undefined) return outcome;
    }
  }
});

const openSocket = (url: string, construct: Socket.WebSocketConstructor["Service"]) =>
  Socket.makeWebSocket(url, {
    openTimeout: "3 seconds",
    highWaterMark: 256 * 1024,
  }).pipe(Effect.provideService(Socket.WebSocketConstructor, construct));

const openRealtime = Effect.fnUntraced(function* (
  baseUrl: string,
  construct: Socket.WebSocketConstructor["Service"],
) {
  const socket = yield* openSocket(
    webSocketUrl(baseUrl, "/v1/realtime?intent=transcription"),
    construct,
  );
  const readFrames = (yield* Socket.readerString(socket).pipe(
    Effect.mapError((cause) =>
      networkError("Could not open the local realtime speech stream.", cause),
    ),
  )).pipe(
    Effect.mapError((cause) =>
      networkError("The local realtime speech stream closed unexpectedly.", cause),
    ),
  );
  return { socket, readFrames };
});

const probeRealtime = Effect.fn("VoiceTranscription.probeRealtime")(
  function* (baseUrl: string, construct: Socket.WebSocketConstructor["Service"]) {
    // A WebSocket constructor can throw synchronously before it emits any socket errors.
    const { readFrames } = yield* openRealtime(baseUrl, construct).pipe(
      Effect.catchDefect(() => Effect.fail(networkError("Could not open the realtime probe."))),
    );
    return yield* readEvents(readFrames, (event) =>
      Effect.succeed(
        event.type === "session.created" ? true : event.type === "error" ? false : undefined,
      ),
    );
  },
  Effect.scoped,
  Effect.timeoutOrElse({ duration: "3 seconds", orElse: () => Effect.succeed(false) }),
  Effect.orElseSucceed(() => false),
);

function modelDiagnostics(body: unknown, model: string | undefined) {
  if (!isRecord(body) || !Array.isArray(body.data)) return {};
  const loadedModels: string[] = [];
  const configured = model?.trim();
  let modelMatched = false;
  let totalModels = 0;
  for (const entry of body.data) {
    if (!isRecord(entry) || typeof entry.id !== "string") continue;
    totalModels += 1;
    if (loadedModels.length < 64) loadedModels.push(entry.id);
    if (
      configured &&
      !modelMatched &&
      (entry.id === configured ||
        entry.id.endsWith("/" + configured) ||
        entry.id === "whisper-" + configured)
    ) {
      modelMatched = true;
    }
  }
  if (!totalModels || !configured) return { loadedModels };
  return { loadedModels, modelMatched };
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
  const rawWsConstructor = yield* Effect.serviceOption(Socket.WebSocketConstructor);
  const wsConstructor = Option.map(rawWsConstructor, (construct) =>
    construct === globalConstructor
      ? (url: string) => new WebSocket(url, { dispatcher })
      : construct,
  );
  const rejectedPrompts = new Map<string, true>();
  const whisperLiveKitEndpoints = new Map<
    string,
    { readonly detected: boolean; readonly expiresAt: number }
  >();
  const listenUnsupportedUntil = new Map<string, number>();
  const promptFor = (input: SpeechInput) => {
    const key = JSON.stringify([normalizeBaseUrl(input.baseUrl), input.model]);
    const prompt =
      input.sendPrompt !== false && !rejectedPrompts.has(key) ? input.prompt?.trim() : undefined;
    return { key, prompt };
  };
  const rememberRejection = (key: string) => remember(rejectedPrompts, key, true);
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
  const readBody = Effect.fnUntraced(function* (response: HttpClientResponse.HttpClientResponse) {
    let bytes = 0;
    return yield* response.stream.pipe(
      Stream.tap((chunk) => {
        bytes += chunk.byteLength;
        return bytes > MAX_TRANSCRIPT_BYTES
          ? Effect.fail("Speech service response too large" as const)
          : Effect.void;
      }),
      Stream.decodeText(),
      Stream.mkString,
    );
  });
  const isWhisperLiveKit = Effect.fn("VoiceTranscription.isWhisperLiveKit")(function* (
    baseUrl: string,
  ) {
    const key = normalizeBaseUrl(baseUrl);
    const cached = whisperLiveKitEndpoints.get(key);
    if (cached && (yield* Clock.currentTimeMillis) < cached.expiresAt) return cached.detected;
    const detected = yield* request(baseUrl, "/v1/models").pipe(
      Effect.flatMap(readBody),
      Effect.flatMap(decodeJson),
      Effect.map(
        (body) =>
          isRecord(body) &&
          Array.isArray(body.data) &&
          body.data.some((model) => isRecord(model) && model.owned_by === "whisperlivekit"),
      ),
      Effect.scoped,
      Effect.timeoutOrElse({ duration: "1500 millis", orElse: timedOut }),
      Effect.orElseSucceed(() => false),
    );
    remember(whisperLiveKitEndpoints, key, {
      detected,
      expiresAt: (yield* Clock.currentTimeMillis) + (detected ? ENDPOINT_CACHE_TTL_MS : 5_000),
    });
    return detected;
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
      const body = yield* readBody(response).pipe(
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
        const endpoint = normalizeBaseUrl(input.baseUrl);
        const run = Effect.gen(function* () {
          const audio = yield* makeAudioSource(input.pcmChunks);
          let lastDialect: StreamTranscriptionDialect | null = null;
          const announce = Effect.fnUntraced(function* (dialect: StreamTranscriptionDialect) {
            if (dialect === lastDialect) return;
            lastDialect = dialect;
            yield* Queue.offer(events, { type: "dialect", dialect });
          });
          const failTranscription = Effect.fnUntraced(function* (
            event: Record<string, unknown>,
            transcript: ReturnType<typeof makeTranscript>,
            promptSent: boolean,
          ) {
            const detail = extractErrorDetail(event);
            if (promptSent && transcript.isEmpty() && /prompt|context/i.test(detail)) {
              rememberRejection(promptFor(input).key);
              if (audio.canReplay()) return "prompt_rejected" as const;
            }
            return yield* new VoiceTranscriptionError({ code: "http_error", detail });
          });

          const listen = Effect.fn("VoiceTranscription.listen")(function* (
            prompt: string | undefined,
          ) {
            const context = prompt?.slice(0, MAX_LISTEN_CONTEXT_CHARS).trim();
            const socket = yield* openSocket(listenUrl(input, context), wsConstructor.value);
            const opened = yield* Effect.result(Socket.readerString(socket));
            if (opened._tag === "Failure") {
              remember(
                listenUnsupportedUntil,
                endpoint,
                (yield* Clock.currentTimeMillis) + ENDPOINT_CACHE_TTL_MS,
              );
              return "unavailable" as const;
            }
            yield* announce("deepgram");
            // Socket causes hold the URL, whose query carries the prompt, so none are attached here.
            const readFrames = opened.success.pipe(
              Effect.mapError(() =>
                networkError("The local realtime speech stream closed unexpectedly."),
              ),
            );
            const writer = yield* socket.writer;
            const send = (data: string | Uint8Array) =>
              writer
                .write(data)
                .pipe(
                  Effect.mapError(() =>
                    networkError("Could not write to the local realtime speech stream."),
                  ),
                );
            const transcript = makeTranscript(events, audio);
            const deadline = makeCommitDeadline();
            const senderFailure = yield* Deferred.make<never, VoiceTranscriptionError>();
            yield* audio.sendAll(send).pipe(
              Effect.andThen(deadline.commit(send('{"type":"CloseStream"}'))),
              Effect.catchCause((cause) => Deferred.failCause(senderFailure, cause)),
              Effect.forkScoped,
            );
            let greeted = false;
            const outcome = yield* Effect.result(
              readEvents(
                readFrames,
                Effect.fnUntraced(function* (event) {
                  switch (event.type) {
                    case "Results": {
                      const text = listenTranscript(event);
                      if (text === null) return;
                      if (event.is_final === true) transcript.commit(text);
                      else transcript.setActive(text);
                      yield* deadline.refresh();
                      yield* transcript.emitPartial();
                      return;
                    }
                    case "Metadata":
                      // WhisperLiveKit greets with zero-duration metadata, which can arrive after a
                      // short capture has already committed. Only the later summary ends the stream.
                      if (!greeted && event.duration === 0) {
                        greeted = true;
                        return;
                      }
                      if (!deadline.committed()) return;
                      yield* transcript.finalize();
                      return "done" as const;
                    case "Error":
                      return yield* failTranscription(event, transcript, !!context);
                  }
                }),
              ).pipe(Effect.raceFirst(Deferred.await(senderFailure))),
            );
            if (outcome._tag === "Success") return outcome.success;
            if (
              outcome.failure.code === "network_error" &&
              transcript.isEmpty() &&
              !deadline.committed() &&
              audio.canReplay()
            ) {
              remember(
                listenUnsupportedUntil,
                endpoint,
                (yield* Clock.currentTimeMillis) + ENDPOINT_CACHE_TTL_MS,
              );
              return "unavailable" as const;
            }
            return yield* outcome.failure;
          }, Effect.scoped);

          const realtime = Effect.fn("VoiceTranscription.realtime")(function* (
            prompt: string | undefined,
          ) {
            const { socket, readFrames } = yield* openRealtime(input.baseUrl, wsConstructor.value);
            const writer = yield* socket.writer;
            const sendJson = (payload: Record<string, unknown>) =>
              writer
                .write(JSON.stringify(payload))
                .pipe(
                  Effect.mapError((cause) =>
                    networkError("Could not write to the local realtime speech stream.", cause),
                  ),
                );
            const transcript = makeTranscript(events, audio);
            const deadline = makeCommitDeadline();
            const senderFailure = yield* Deferred.make<never, VoiceTranscriptionError>();
            const handshake = yield* Effect.sleep("4 seconds").pipe(
              Effect.andThen(
                Deferred.fail(
                  senderFailure,
                  new VoiceTranscriptionError({
                    code: "timeout",
                    detail: "The local realtime speech handshake timed out.",
                  }),
                ),
              ),
              Effect.forkScoped,
            );
            let configured: StreamTranscriptionDialect | null = null;
            let promptSent = false;
            const configureSession = Effect.fnUntraced(function* (
              dialect: "openai" | "vllm" | "whisperlivekit",
            ) {
              if (configured) return;
              configured = dialect;
              yield* Fiber.interrupt(handshake);
              yield* announce(dialect);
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
              // OpenAI's pcm16 input format is fixed at 24 kHz.
              const upsample = dialect === "openai" ? makeUpsampler() : undefined;
              yield* audio
                .sendAll((frame) =>
                  sendJson({
                    type: "input_audio_buffer.append",
                    audio: encodeBase64(upsample ? upsample(frame) : frame),
                  }),
                )
                .pipe(
                  Effect.andThen(
                    deadline.commit(
                      sendJson(
                        dialect === "openai"
                          ? { type: "input_audio_buffer.commit" }
                          : { type: "input_audio_buffer.commit", final: true },
                      ),
                    ),
                  ),
                  Effect.catchCause((cause) => Deferred.failCause(senderFailure, cause)),
                  Effect.forkScoped,
                );
            });
            const appendDelta = Effect.fnUntraced(function* (delta: unknown) {
              if (typeof delta !== "string" || !delta) return;
              yield* deadline.refresh();
              transcript.append(delta);
              yield* transcript.emitPartial();
            });

            let committedItemId: string | null = null;
            const handleOpenAi = Effect.fnUntraced(function* (event: Record<string, unknown>) {
              switch (event.type) {
                case "input_audio_buffer.committed":
                  if (deadline.committed() && typeof event.item_id === "string" && event.item_id)
                    committedItemId = event.item_id;
                  return;
                case "conversation.item.input_audio_transcription.delta":
                case "response.audio_transcript.delta":
                  return yield* appendDelta(event.delta);
                case "conversation.item.input_audio_transcription.completed": {
                  const text = typeof event.transcript === "string" ? event.transcript : "";
                  if (text.trim() || deadline.committed()) transcript.commit(text);
                  if (
                    deadline.committed() &&
                    (committedItemId === null || event.item_id === committedItemId)
                  ) {
                    yield* transcript.finalize();
                    return "done" as const;
                  }
                  yield* deadline.refresh();
                  yield* transcript.emitPartial();
                  return;
                }
              }
            });
            const handleTranscription = Effect.fnUntraced(function* (
              event: Record<string, unknown>,
            ) {
              switch (event.type) {
                case "transcription.delta":
                case "transcription.text.delta":
                  yield* configureSession("vllm");
                  return yield* appendDelta(event.delta);
                case "transcription.done":
                  if (!deadline.committed()) return;
                  transcript.replace(typeof event.text === "string" ? event.text : "");
                  yield* transcript.finalize();
                  return "done" as const;
              }
            });
            return yield* readEvents(
              readFrames,
              Effect.fnUntraced(function* (event) {
                if (event.type === "error")
                  return yield* failTranscription(event, transcript, promptSent);
                if (event.type === "session.created")
                  return yield* configureSession(
                    !isRecord(event.session)
                      ? "vllm"
                      : typeof event.id === "string"
                        ? "whisperlivekit"
                        : "openai",
                  );
                return yield* configured === "openai"
                  ? handleOpenAi(event)
                  : handleTranscription(event);
              }),
            ).pipe(Effect.raceFirst(Deferred.await(senderFailure)));
          }, Effect.scoped);

          if (
            (yield* isWhisperLiveKit(input.baseUrl)) &&
            (yield* Clock.currentTimeMillis) >= (listenUnsupportedUntil.get(endpoint) ?? 0)
          ) {
            let outcome = yield* listen(promptFor(input).prompt);
            if (outcome === "prompt_rejected") outcome = yield* listen(undefined);
            if (outcome === "done") return;
          }
          if ((yield* realtime(promptFor(input).prompt)) === "prompt_rejected")
            yield* realtime(undefined);
        }).pipe(
          Effect.scoped,
          Effect.catchCause((cause) => Queue.failCause(events, cause)),
          Effect.ensuring(Queue.end(events)),
        );
        yield* Effect.forkScoped(run);
        return Stream.fromQueue(events);
      }),
    );
  const probe = Effect.fn("VoiceTranscription.probe")(
    function* ({ baseUrl, model }: ProbeInput) {
      const response = yield* request(baseUrl, "/v1/models");
      if (response.status === 404) {
        yield* request(baseUrl, "/health");
        return {};
      }
      // A reachable service may not expose an OpenAI-compatible model list.
      return yield* readBody(response).pipe(
        Effect.flatMap(decodeJson),
        Effect.map((body) => modelDiagnostics(body, model)),
        Effect.orElseSucceed(() => ({})),
      );
    },
    Effect.scoped,
    Effect.timeoutOrElse({ duration: "5 seconds", orElse: timedOut }),
  );
  const testEndpoint = Effect.fn("VoiceTranscription.testEndpoint")(function* (input: ProbeInput) {
    const start = yield* monotonicMillis;
    const result = yield* Effect.result(probe(input));
    const latencyMs = Math.max(0, (yield* monotonicMillis) - start);
    const realtimeReady =
      result._tag === "Success" && Option.isSome(rawWsConstructor)
        ? yield* Effect.scoped(
            Effect.gen(function* () {
              const construct = rawWsConstructor.value;
              if (construct !== globalConstructor) {
                return yield* probeRealtime(input.baseUrl, construct);
              }
              // Give each probe its own Agent so hard destroy closes TCP sockets even if a peer ignores WS close frames.
              const probeAgent = yield* Effect.acquireRelease(
                Effect.sync(
                  () => new Agent({ allowH2: false, connect: { lookup: lookupLoopback } }),
                ),
                (agent) => Effect.promise(() => agent.destroy()),
              );
              return yield* probeRealtime(
                input.baseUrl,
                (url: string) => new WebSocket(url, { dispatcher: probeAgent }),
              );
            }),
          )
        : undefined;
    return {
      ok: result._tag === "Success",
      latencyMs,
      detail:
        result._tag === "Success"
          ? "The local speech service is reachable."
          : result.failure.detail,
      ...(result._tag === "Success" ? result.success : {}),
      ...(realtimeReady === undefined
        ? {}
        : {
            realtimeReady,
            realtimeDetail: realtimeReady
              ? "Realtime handshake ready (streaming endpoint accepted session)."
              : "Realtime handshake unavailable; batch transcription will be used.",
          }),
    };
  });
  return VoiceTranscription.of({ transcribe, streamTranscribe, testEndpoint });
});

export const layer = Layer.effect(VoiceTranscription, make);
