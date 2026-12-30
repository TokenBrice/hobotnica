import { it, expect } from "@effect/vitest";
import { VOICE_DEFAULT_BASE_URL, VOICE_DEFAULT_MODEL } from "@hobotnica/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Socket from "effect/socket/Socket";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { FetchHttpClient, HttpClient, HttpClientError, HttpClientResponse } from "effect/http";
import * as VoiceTranscription from "./VoiceTranscription.ts";

class FakeRealtimeSocket implements Socket.WebSocketLike {
  readyState = 0;
  readonly sent: Array<Record<string, unknown>> = [];
  readonly url: string;
  closed = false;
  private readonly listeners = new Map<
    string,
    Set<{ listener: (event: Socket.WebSocketEvent) => void; once?: boolean }>
  >();

  private readonly onSend?: (payload: Record<string, unknown>, socket: FakeRealtimeSocket) => void;
  private readonly onOpen?: (socket: FakeRealtimeSocket) => void;

  constructor(
    url: string,
    onSend?: (payload: Record<string, unknown>, socket: FakeRealtimeSocket) => void,
    onOpen?: (socket: FakeRealtimeSocket) => void,
    refuse = false,
  ) {
    this.url = url;
    if (onSend) this.onSend = onSend;
    if (onOpen) this.onOpen = onOpen;
    queueMicrotask(() => {
      if (this.closed) return;
      if (refuse) {
        this.readyState = 3;
        this.emit("error", {});
        return;
      }
      this.readyState = 1;
      this.emit("open", {});
      this.onOpen?.(this);
    });
  }

  addEventListener(
    type: "open" | "message" | "error" | "close",
    listener: (event: Socket.WebSocketEvent) => void,
    options?: { readonly once?: boolean },
  ): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add({ listener, ...(options?.once ? { once: true } : {}) });
  }

  removeEventListener(
    type: "open" | "message" | "error" | "close",
    listener: (event: Socket.WebSocketEvent) => void,
  ): void {
    const set = this.listeners.get(type);
    if (!set) return;
    for (const entry of set) {
      if (entry.listener === listener) set.delete(entry);
    }
  }

  send(data: string | Uint8Array<ArrayBuffer>): void {
    const parsed: Record<string, unknown> =
      typeof data === "string" ? JSON.parse(data) : { type: "binary", bytes: data };
    this.sent.push(parsed);
    this.onSend?.(parsed, this);
  }

  close(code = 1000, reason = ""): void {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3;
    this.emit("close", { code, reason });
  }

  pushJson(payload: unknown): void {
    this.emit("message", { data: JSON.stringify(payload) });
  }

  pushRaw(data: string): void {
    this.emit("message", { data });
  }

  private emit(type: string, event: Socket.WebSocketEvent): void {
    const set = this.listeners.get(type);
    if (!set) return;
    for (const entry of Array.from(set)) {
      if (entry.once) set.delete(entry);
      entry.listener(event);
    }
  }
}

const input = {
  baseUrl: VOICE_DEFAULT_BASE_URL + "/stt/",
  language: "auto",
  model: VOICE_DEFAULT_MODEL,
  wavBytes: Uint8Array.of(1, 2),
};
const modelsClient = (owner: string | null) =>
  HttpClient.make((request) => {
    if (request.method !== "GET" || !request.url.endsWith("/v1/models"))
      return Effect.die("Unexpected HTTP call");
    return Effect.succeed(
      HttpClientResponse.fromWeb(
        request,
        owner === null
          ? new Response(null, { status: 404 })
          : Response.json({ object: "list", data: [{ id: "model", owned_by: owner }] }),
      ),
    );
  });
const service = (
  client: HttpClient.HttpClient,
  wsConstructor?: (url: string) => Socket.WebSocketLike,
) => {
  const base = Layer.succeed(HttpClient.HttpClient, client);
  const deps = wsConstructor
    ? Layer.merge(base, Layer.succeed(Socket.WebSocketConstructor, wsConstructor))
    : base;
  return Layer.build(VoiceTranscription.layer.pipe(Layer.provide(deps))).pipe(
    Effect.map((context) => Context.get(context, VoiceTranscription.VoiceTranscription)),
  );
};

it.effect.each(["auto", " ", "sr"])("sends WAV multipart with language %s", (language) =>
  Effect.gen(function* () {
    const speech = yield* service(
      HttpClient.make((request) =>
        Effect.gen(function* () {
          expect(yield* Effect.serviceOption(FetchHttpClient.RequestInit)).toMatchObject({
            value: {
              redirect: "error",
              dispatcher: expect.objectContaining({ dispatch: expect.any(Function) }),
            },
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
    let opened = false;
    const speech = yield* service(
      HttpClient.make(() => Effect.die("Unexpected network request")),
      (url) => {
        opened = true;
        return new FakeRealtimeSocket(url, undefined, undefined, true);
      },
    );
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
    expect(opened).toBe(false);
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
              value: {
                redirect: "error",
                dispatcher: expect.objectContaining({ dispatch: expect.any(Function) }),
              },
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

it.effect.each([
  ["small", true],
  ["backend/small", true],
  ["whisper-small", true],
  ["not-small", false],
] as const)("checks the configured model against %s without needing a WebSocket", ([id, matched]) =>
  Effect.gen(function* () {
    const data = [
      null,
      { id: 2 },
      {},
      { id },
      ...Array.from({ length: 64 }, (_, i) => ({ id: String(i) })),
    ];
    const speech = yield* service(
      HttpClient.make((request) =>
        Effect.succeed(HttpClientResponse.fromWeb(request, Response.json({ data }))),
      ),
    );
    const result = yield* speech.testEndpoint({ ...input, model: " small " });
    expect(result).toMatchObject({ ok: true, modelMatched: matched });
    expect(result.loadedModels).toEqual([id, ...Array.from({ length: 63 }, (_, i) => String(i))]);
    expect(result).not.toHaveProperty("realtimeReady");
    expect(yield* speech.testEndpoint({ ...input, model: " " })).not.toHaveProperty("modelMatched");
    if (matched) {
      const sixtyFifth = yield* speech.testEndpoint({ ...input, model: "63" });
      expect(sixtyFifth.modelMatched).toBe(true);
      expect(sixtyFifth.loadedModels).toHaveLength(64);
    }
  }),
);

it.effect("waits for session.created and closes without sending audio or configuration", () =>
  Effect.gen(function* () {
    const opened = Promise.withResolvers<FakeRealtimeSocket>();
    const speech = yield* service(
      modelsClient("local"),
      (url) => new FakeRealtimeSocket(url, undefined, opened.resolve),
    );
    const probe = yield* Effect.forkChild(speech.testEndpoint(input));
    const socket = yield* Effect.promise(() => opened.promise);
    expect(socket.url).toBe(
      input.baseUrl.replace("http:", "ws:") + "v1/realtime?intent=transcription",
    );
    socket.pushJson({ type: "keepalive" });
    yield* TestClock.adjust(250);
    expect(socket.closed).toBe(false);
    socket.pushJson({ type: "session.created" });
    expect(yield* Fiber.join(probe)).toMatchObject({
      ok: true,
      latencyMs: 0,
      loadedModels: ["model"],
      realtimeReady: true,
      realtimeDetail: "Realtime handshake ready (streaming endpoint accepted session).",
    });
    expect(socket.closed).toBe(true);
    expect(socket.sent).toEqual([]);
  }),
);

it.effect.each(["refused", "error frame", "constructor error"] as const)(
  "keeps HTTP diagnostics when the streaming handshake fails with %s",
  (failure) =>
    Effect.gen(function* () {
      const speech = yield* service(modelsClient("local"), (url) => {
        if (failure === "constructor error") throw new Error("socket unavailable");
        return new FakeRealtimeSocket(
          url,
          undefined,
          (socket) => socket.pushJson({ type: "error" }),
          failure === "refused",
        );
      });
      expect(yield* speech.testEndpoint(input)).toMatchObject({
        ok: true,
        loadedModels: ["model"],
        realtimeReady: false,
      });
    }),
);

it.effect("limits the handshake to three seconds after the health fallback", () =>
  Effect.gen(function* () {
    const opened = Promise.withResolvers<FakeRealtimeSocket>();
    const speech = yield* service(
      HttpClient.make((request) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(null, {
              status: request.url.endsWith("/health") ? 200 : 404,
            }),
          ),
        ).pipe(Effect.delay(100)),
      ),
      (url) => new FakeRealtimeSocket(url, undefined, opened.resolve),
    );
    const probe = yield* Effect.forkChild(speech.testEndpoint(input));
    yield* TestClock.adjust(200);
    const socket = yield* Effect.promise(() => opened.promise);
    yield* TestClock.adjust(2999);
    expect(socket.closed).toBe(false);
    yield* TestClock.adjust(1);
    const result = yield* Fiber.join(probe);
    expect(result).toMatchObject({
      ok: true,
      latencyMs: 200,
      realtimeReady: false,
      realtimeDetail: "Realtime handshake unavailable; batch transcription will be used.",
    });
    expect(result).not.toHaveProperty("modelMatched");
    expect(socket.closed).toBe(true);
    expect(socket.sent).toEqual([]);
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

it.effect("streams PCM over vLLM /v1/realtime dialect and emits live partials and final text", () =>
  Effect.gen(function* () {
    let fake: FakeRealtimeSocket | undefined;
    let appendCount = 0;
    const speech = yield* service(modelsClient(null), (url) => {
      fake = new FakeRealtimeSocket(
        url,
        (payload, sock) => {
          if (payload.type === "input_audio_buffer.append") {
            appendCount += 1;
            sock.pushJson({ type: "transcription.done", text: "premature" });
            sock.pushJson({
              type: "transcription.delta",
              delta: appendCount === 1 ? "Hel" : "lo world",
            });
          }
          if (payload.type === "input_audio_buffer.commit" && payload.final === true) {
            sock.pushJson({ type: "transcription.done", text: "Hello world!" });
          }
        },
        (sock) => {
          sock.pushJson({ type: "session.created", id: "sess-1" });
        },
      );
      return fake;
    });
    const events = yield* Stream.runCollect(
      speech.streamTranscribe({
        baseUrl: VOICE_DEFAULT_BASE_URL + "/stt/",
        model: VOICE_DEFAULT_MODEL,
        language: "en",
        prompt: "Hobotnica",
        pcmChunks: Stream.make(new Uint8Array(1600), new Uint8Array(2000)),
      }),
    );
    expect(fake?.url).toBe("ws://127.0.0.1:8000/stt/v1/realtime?intent=transcription");
    expect(fake?.sent[0]).toEqual({ type: "session.update", model: VOICE_DEFAULT_MODEL });
    expect(fake?.sent[1]).toEqual({ type: "input_audio_buffer.commit" });
    const appends = fake?.sent.filter((frame) => frame.type === "input_audio_buffer.append") ?? [];
    expect(appends).toHaveLength(2);
    expect(Buffer.from(String(appends[0]?.audio), "base64").byteLength).toBe(3200);
    expect(Buffer.from(String(appends[1]?.audio), "base64").byteLength).toBe(400);
    expect(fake?.sent.at(-1)).toEqual({ type: "input_audio_buffer.commit", final: true });
    expect(events).toEqual([
      { type: "dialect", dialect: "vllm" },
      { type: "partial", text: "Hel" },
      { type: "partial", text: "Hello world" },
      { type: "final", text: "Hello world!" },
    ]);
  }),
);

it.effect("streams PCM over OpenAI / Speaches / WhisperLiveKit /v1/realtime dialect", () =>
  Effect.gen(function* () {
    let fake: FakeRealtimeSocket | undefined;
    const speech = yield* service(modelsClient(null), (url) => {
      fake = new FakeRealtimeSocket(
        url,
        (payload, sock) => {
          if (payload.type === "input_audio_buffer.append") {
            sock.pushJson({
              type: "conversation.item.input_audio_transcription.delta",
              delta: "Fix",
            });
            sock.pushJson({
              type: "conversation.item.input_audio_transcription.completed",
              transcript: "Fix the bug.",
            });
            sock.pushJson({
              type: "conversation.item.input_audio_transcription.delta",
              delta: "Now",
            });
          }
          if (payload.type === "input_audio_buffer.commit") {
            sock.pushJson({
              type: "conversation.item.input_audio_transcription.completed",
              transcript: "Now please.",
            });
          }
        },
        (sock) => {
          sock.pushJson({ type: "session.created", session: { id: "oa-1" } });
        },
      );
      return fake;
    });
    const events = yield* Stream.runCollect(
      speech.streamTranscribe({
        baseUrl: VOICE_DEFAULT_BASE_URL,
        model: "large-v3-turbo",
        language: "fr",
        prompt: "Effect.fn, hobotnica",
        pcmChunks: Stream.make(new Uint8Array(640)),
      }),
    );
    expect(fake?.sent[0]).toEqual({
      type: "session.update",
      session: {
        input_audio_format: "pcm16",
        input_audio_transcription: {
          model: "large-v3-turbo",
          language: "fr",
          prompt: "Effect.fn, hobotnica",
        },
        turn_detection: null,
      },
    });
    expect(fake?.sent.at(-1)).toEqual({ type: "input_audio_buffer.commit" });
    expect(events).toEqual([
      { type: "dialect", dialect: "openai" },
      { type: "partial", text: "Fix" },
      { type: "partial", text: "Fix the bug." },
      { type: "partial", text: "Fix the bug. Now" },
      { type: "final", text: "Fix the bug. Now please." },
    ]);
  }),
);

it.effect("uses 16 kHz top-level session.update with language and prompt for WhisperLiveKit", () =>
  Effect.gen(function* () {
    let fake: FakeRealtimeSocket | undefined;
    const speech = yield* service(modelsClient(null), (url) => {
      fake = new FakeRealtimeSocket(
        url,
        (payload, sock) => {
          if (payload.type === "input_audio_buffer.append") {
            sock.pushJson({ type: "transcription.delta", delta: "Live " });
          }
          if (payload.type === "input_audio_buffer.commit" && payload.final === true) {
            sock.pushJson({ type: "transcription.done", text: "Live text" });
          }
        },
        (sock) => {
          sock.pushJson({
            type: "session.created",
            id: "sess_wlk_1",
            created: 1700000000,
            session: {
              type: "transcription",
              object: "realtime.transcription_session",
              id: "sess_wlk_1",
            },
          });
        },
      );
      return fake;
    });
    const events = yield* Stream.runCollect(
      speech.streamTranscribe({
        baseUrl: VOICE_DEFAULT_BASE_URL,
        model: "large-v3-turbo",
        language: "en",
        prompt: "Hobotnica, Effect.fn",
        pcmChunks: Stream.make(new Uint8Array(640)),
      }),
    );
    expect(fake?.sent[0]).toEqual({
      type: "session.update",
      model: "large-v3-turbo",
      language: "en",
      prompt: "Hobotnica, Effect.fn",
    });
    expect(fake?.sent[1]).toEqual({ type: "input_audio_buffer.commit" });
    expect(fake?.sent.at(-1)).toEqual({ type: "input_audio_buffer.commit", final: true });
    expect(events).toEqual([
      { type: "dialect", dialect: "whisperlivekit" },
      { type: "partial", text: "Live" },
      { type: "final", text: "Live text" },
    ]);
  }),
);

it.effect("rejects non-loopback realtime URLs", () =>
  Effect.gen(function* () {
    const speech = yield* service(HttpClient.make(() => Effect.die("Unexpected HTTP call")));
    expect(
      (yield* Effect.flip(
        Stream.runDrain(
          speech.streamTranscribe({
            baseUrl: "http://example.org",
            model: VOICE_DEFAULT_MODEL,
            language: "en",
            pcmChunks: Stream.empty,
          }),
        ),
      )).code,
    ).toBe("invalid_endpoint");
  }),
);

const realtime = Effect.fnUntraced(function* (
  onCommit: (socket: FakeRealtimeSocket) => void,
  onOpen: (socket: FakeRealtimeSocket) => void = (socket) =>
    socket.pushJson({ type: "session.created" }),
) {
  const speech = yield* service(
    modelsClient(null),
    (url) =>
      new FakeRealtimeSocket(
        url,
        (payload, socket) => {
          if (payload.type === "input_audio_buffer.commit" && payload.final === true)
            onCommit(socket);
        },
        onOpen,
      ),
  );
  return speech.streamTranscribe({ ...input, pcmChunks: Stream.make(new Uint8Array(4)) });
});

it.effect.each([1000, 1011])("rejects a partial transcript on post-commit close %i", (code) =>
  Effect.gen(function* () {
    const stream = yield* realtime((socket) => {
      socket.pushJson({ type: "transcription.delta", delta: "truncated" });
      socket.close(code);
    });
    const seen: VoiceTranscription.StreamTranscriptionEvent[] = [];
    const failure = yield* Effect.flip(
      Stream.runForEach(stream, (event) =>
        Effect.sync(() => {
          seen.push(event);
        }),
      ),
    );
    expect(failure.code).toBe("network_error");
    expect(seen).toEqual([
      { type: "dialect", dialect: "vllm" },
      { type: "partial", text: "truncated" },
    ]);
  }),
);

it.effect("ignores premature done and foreign events, then takes the full terminal text", () =>
  Effect.gen(function* () {
    const stream = yield* realtime(
      (socket) => socket.pushJson({ type: "transcription.done", text: "One two" }),
      (socket) => {
        socket.pushJson({ type: "session.created" });
        socket.pushJson({ type: "transcription.done", text: "premature" });
        socket.pushJson({
          type: "conversation.item.input_audio_transcription.completed",
          transcript: "Foreign",
        });
        socket.pushJson({ type: "transcription.delta", delta: "One" });
      },
    );
    expect(yield* Stream.runCollect(stream)).toEqual([
      { type: "dialect", dialect: "vllm" },
      { type: "partial", text: "One" },
      { type: "final", text: "One two" },
    ]);
  }),
);

it.effect.each([
  [{ type: "transcription.done", text: " " }, "empty_transcript"],
  [{ type: "error", error: "  CUDA out of memory " }, "http_error"],
] as const)("rejects terminal failure %j even after a partial", ([frame, code]) =>
  Effect.gen(function* () {
    const stream = yield* realtime((socket) => {
      socket.pushJson({ type: "transcription.delta", delta: "partial" });
      socket.pushJson(frame);
    });
    const failure = yield* Effect.flip(Stream.runDrain(stream));
    expect(failure.code).toBe(code);
    if (frame.type === "error") expect(failure.detail).toBe("CUDA out of memory");
  }),
);

it.effect("times out the handshake after four seconds despite keepalives", () =>
  Effect.gen(function* () {
    const opened = Promise.withResolvers<FakeRealtimeSocket>();
    const stream = yield* realtime(() => {
      throw new Error("Unexpected commit");
    }, opened.resolve);
    const fiber = yield* Effect.forkChild(Effect.flip(Stream.runDrain(stream)));
    const socket = yield* Effect.promise(() => opened.promise);
    yield* TestClock.adjust("2 seconds");
    socket.pushJson({ type: "keepalive" });
    yield* TestClock.adjust("1999 millis");
    expect(socket.closed).toBe(false);
    yield* TestClock.adjust("1 millis");
    expect(socket.closed).toBe(true);
    expect((yield* Fiber.join(fiber)).code).toBe("timeout");
  }),
);

it.effect.each([0, 1, 2])("bounds the wait after commit with %i late deltas", (deltas) =>
  Effect.gen(function* () {
    const committed = Promise.withResolvers<FakeRealtimeSocket>();
    const stream = yield* realtime(committed.resolve);
    const fiber = yield* Effect.forkChild(Effect.flip(Stream.runDrain(stream)));
    const socket = yield* Effect.promise(() => committed.promise);
    for (let i = 0; i < deltas; i++) {
      yield* TestClock.adjust("4 seconds");
      socket.pushJson({ type: "transcription.delta", delta: "more" });
    }
    yield* TestClock.adjust(deltas === 2 ? "3999 millis" : "4999 millis");
    expect(socket.closed).toBe(false);
    socket.pushJson({ type: "keepalive" });
    yield* TestClock.adjust("1 millis");
    expect(socket.closed).toBe(true);
    expect((yield* Fiber.join(fiber)).code).toBe("timeout");
  }),
);

it.effect.each(["malformed JSON", "oversized frame", "oversized UTF-8 text"])(
  "rejects %s",
  (kind) =>
    Effect.gen(function* () {
      const stream = yield* realtime((socket) => {
        if (kind === "malformed JSON") socket.pushRaw("{");
        else if (kind === "oversized frame")
          socket.pushJson({ type: "keepalive", padding: "x".repeat(65536) });
        else {
          for (let i = 0; i < 2; i++)
            socket.pushJson({ type: "transcription.delta", delta: "ћ".repeat(16385) });
        }
        socket.pushJson({ type: "transcription.done", text: "done" });
      });
      expect((yield* Effect.flip(Stream.runDrain(stream))).code).toBe("invalid_response");
    }),
);

it.effect.each([20, 70])(
  "bounds cumulative wire bytes independently of text for %i frames",
  (frames) =>
    Effect.gen(function* () {
      const frame = JSON.stringify({
        type: "transcription.delta",
        delta: "a",
        padding: "x".repeat(60 * 1024),
      });
      let socket: FakeRealtimeSocket;
      const stream = yield* realtime((connected) => {
        socket = connected;
        socket.pushRaw(frame);
      });
      const result = yield* Effect.result(
        stream.pipe(
          Stream.tap((event) =>
            Effect.sync(() => {
              if (event.type !== "partial") return;
              if (event.text.length < frames) socket.pushRaw(frame);
              else socket.pushJson({ type: "transcription.done", text: event.text });
            }),
          ),
          Stream.runCollect,
        ),
      );
      if (frames === 20) {
        expect(result._tag === "Success" && result.success.at(-1)).toEqual({
          type: "final",
          text: "a".repeat(frames),
        });
      } else expect(result._tag === "Failure" && result.failure.code).toBe("invalid_response");
    }),
);

it.effect.each([200, 400])(
  "retries without prompt once and caches only a successful retry (%i)",
  (status) =>
    Effect.gen(function* () {
      const prompts: Array<ReturnType<FormData["get"]>> = [];
      const speech = yield* service(
        HttpClient.make((request) =>
          Effect.sync(() => {
            if (request.body._tag !== "FormData") throw new Error("Expected multipart");
            const prompt = request.body.formData.get("prompt");
            prompts.push(prompt);
            return HttpClientResponse.fromWeb(
              request,
              Response.json({ text: "ok" }, { status: prompt ? 400 : status }),
            );
          }),
        ),
      );
      const prompted = { ...input, prompt: "hint" };
      for (const baseUrl of [input.baseUrl, input.baseUrl.slice(0, -1)]) {
        const result = yield* Effect.result(speech.transcribe({ ...prompted, baseUrl }));
        expect(result._tag).toBe(status === 200 ? "Success" : "Failure");
      }
      expect(prompts).toEqual(status === 200 ? ["hint", null, null] : ["hint", null, "hint", null]);
    }),
);

it.effect(
  "retries a context rejection once and remembers it across transports for that endpoint and model",
  () =>
    Effect.gen(function* () {
      const wsPrompts: unknown[] = [];
      const httpPrompts: unknown[] = [];
      const speech = yield* service(
        HttpClient.make((request) =>
          Effect.sync(() => {
            if (request.method === "GET")
              return HttpClientResponse.fromWeb(request, new Response(null, { status: 404 }));
            if (request.body._tag !== "FormData") throw new Error("Expected multipart");
            httpPrompts.push(request.body.formData.get("prompt"));
            return HttpClientResponse.fromWeb(request, Response.json({ text: "ok" }));
          }),
        ),
        (url) =>
          new FakeRealtimeSocket(
            url,
            (payload, socket) => {
              if (payload.type === "session.update") {
                wsPrompts.push(payload.prompt);
                if (payload.prompt)
                  socket.pushJson({ type: "error", error: "Context unsupported" });
              }
              if (payload.final === true)
                socket.pushJson({ type: "transcription.done", text: "ok" });
            },
            (socket) => socket.pushJson({ type: "session.created", id: "wlk", session: {} }),
          ),
      );
      const prompted = { ...input, prompt: "hint", pcmChunks: Stream.make(new Uint8Array(3200)) };
      const disabled = { ...prompted, sendPrompt: false };
      yield* Stream.runDrain(speech.streamTranscribe(disabled));
      yield* speech.transcribe(disabled);
      expect(yield* Stream.runCollect(speech.streamTranscribe(prompted))).toEqual([
        { type: "dialect", dialect: "whisperlivekit" },
        { type: "final", text: "ok" },
      ]);
      yield* speech.transcribe(prompted);
      yield* Stream.runDrain(speech.streamTranscribe(prompted));
      yield* speech.transcribe({ ...prompted, baseUrl: VOICE_DEFAULT_BASE_URL });
      yield* speech.transcribe({ ...prompted, model: "other" });
      expect(wsPrompts).toEqual([undefined, "hint", undefined, undefined]);
      expect(httpPrompts).toEqual([null, null, "hint", "hint"]);
    }),
);

it.effect(
  "waits for the committed OpenAI item_id and preserves prior committed segments on empty trailing silence",
  () =>
    Effect.gen(function* () {
      const speech = yield* service(
        modelsClient(null),
        (url) =>
          new FakeRealtimeSocket(
            url,
            (payload, socket) => {
              if (payload.type === "input_audio_buffer.commit") {
                socket.pushJson({ type: "input_audio_buffer.committed", item_id: "item-b" });
                socket.pushJson({
                  type: "conversation.item.input_audio_transcription.completed",
                  item_id: "item-a",
                  transcript: "First sentence.",
                });
                socket.pushJson({
                  type: "conversation.item.input_audio_transcription.completed",
                  item_id: "item-b",
                  transcript: "   ",
                });
              }
            },
            (socket) => socket.pushJson({ type: "session.created", session: {} }),
          ),
      );
      const events = yield* Stream.runCollect(
        speech.streamTranscribe({ ...input, pcmChunks: Stream.make(new Uint8Array(4)) }),
      );
      expect(events.find((event) => event.type === "dialect")).toEqual({
        type: "dialect",
        dialect: "openai",
      });
      expect(events.at(-1)).toEqual({ type: "final", text: "First sentence." });
    }),
);

const results = (transcript: string, isFinal = false) => ({
  type: "Results",
  is_final: isFinal,
  channel: { alternatives: [{ transcript }] },
});
const greeting = { type: "Metadata", duration: 0 };
const summary = { type: "Metadata", duration: 1 };
/** 16-bit PCM whose samples count up from `start`, so lost or repeated audio is visible. */
const ramp = (samples: number, start = 0) =>
  new Uint8Array(Int16Array.from({ length: samples }, (_, i) => start + i).buffer);
const binary = (socket: FakeRealtimeSocket | undefined) =>
  Buffer.concat(
    socket?.sent.flatMap(({ bytes }) => (bytes instanceof Uint8Array ? [bytes] : [])) ?? [],
  );
const appended = (socket: FakeRealtimeSocket | undefined) =>
  Buffer.concat(
    socket?.sent.flatMap(({ type, audio }) =>
      type === "input_audio_buffer.append" ? [Buffer.from(String(audio), "base64")] : [],
    ) ?? [],
  );

it.effect("streams raw PCM over Deepgram /v1/listen when WhisperLiveKit is detected", () =>
  Effect.gen(function* () {
    const sockets: FakeRealtimeSocket[] = [];
    let frames = 0;
    const speech = yield* service(modelsClient("whisperlivekit"), (url) => {
      const socket = new FakeRealtimeSocket(
        url,
        (payload, sock) => {
          if (payload.type === "binary") {
            frames += 1;
            if (frames === 1) sock.pushJson(results("Fix the"));
            else {
              sock.pushJson(results("Fix the bug", true));
              sock.pushJson(results(".", true));
              sock.pushJson(results("Now"));
            }
          }
          if (payload.type === "CloseStream") {
            sock.pushJson(results("Now please.", true));
            sock.pushJson(results("", true));
            sock.pushJson(summary);
          }
        },
        (sock) => sock.pushJson(greeting),
      );
      sockets.push(socket);
      return socket;
    });
    const pcm = ramp(1800);
    const events = yield* Stream.runCollect(
      speech.streamTranscribe({
        ...input,
        language: "fr",
        prompt: ` Hobotnica & co${"x".repeat(1200)}`,
        pcmChunks: Stream.make(pcm.subarray(0, 1600), new Uint8Array(0), pcm.subarray(1600)),
      }),
    );
    expect(sockets).toHaveLength(1);
    const url = new URL(sockets[0]!.url);
    expect(url.origin + url.pathname).toBe("ws://127.0.0.1:8000/stt/v1/listen");
    const { context, ...query } = Object.fromEntries(url.searchParams);
    expect(query).toEqual({
      encoding: "linear16",
      sample_rate: "16000",
      channels: "1",
      interim_results: "true",
      endpointing: "false",
      language: "fr",
    });
    expect(context).toMatch(/^Hobotnica & cox+$/);
    expect(context).toHaveLength(1000);
    expect(
      sockets[0]!.sent.map(({ type, bytes }) => [type, (bytes as Uint8Array)?.length]),
    ).toEqual([
      ["binary", 3200],
      ["binary", 400],
      ["CloseStream", undefined],
    ]);
    expect(binary(sockets[0]).equals(pcm)).toBe(true);
    expect(events).toEqual([
      { type: "dialect", dialect: "deepgram" },
      { type: "partial", text: "Fix the" },
      { type: "partial", text: "Fix the bug" },
      { type: "partial", text: "Fix the bug." },
      { type: "partial", text: "Fix the bug. Now" },
      { type: "partial", text: "Fix the bug. Now please." },
      { type: "final", text: "Fix the bug. Now please." },
    ]);
  }),
);

const listening = Effect.fnUntraced(function* (onClose: (socket: FakeRealtimeSocket) => void) {
  const speech = yield* service(
    modelsClient("whisperlivekit"),
    (url) =>
      new FakeRealtimeSocket(url, (payload, socket) => {
        if (payload.type === "CloseStream") onClose(socket);
      }),
  );
  return speech.streamTranscribe({ ...input, pcmChunks: Stream.make(ramp(2)) });
});

it.effect("fails a Deepgram stream that closes without summary metadata", () =>
  Effect.gen(function* () {
    const stream = yield* listening((socket) => {
      socket.pushJson(results("truncated", true));
      socket.close(1000);
    });
    const seen: VoiceTranscription.StreamTranscriptionEvent[] = [];
    const failure = yield* Effect.flip(
      Stream.runForEach(stream, (event) => Effect.sync(() => seen.push(event))),
    );
    expect(failure.code).toBe("network_error");
    expect(failure.cause).toBeUndefined();
    expect(seen).toEqual([
      { type: "dialect", dialect: "deepgram" },
      { type: "partial", text: "truncated" },
    ]);
  }),
);

it.effect("ignores a Deepgram greeting that arrives after the capture has committed", () =>
  Effect.gen(function* () {
    const stream = yield* listening((socket) => {
      for (const frame of [greeting, results("Late", true), summary]) socket.pushJson(frame);
    });
    expect((yield* Stream.runCollect(stream)).at(-1)).toEqual({ type: "final", text: "Late" });
  }),
);

it.effect.each([
  [[summary], "empty_transcript", "No speech was detected."],
  [[{ type: "Error", description: "Overloaded" }], "http_error", "Overloaded"],
  [
    [results("ћ".repeat(16385), true), results("ћ".repeat(16385), true), summary],
    "invalid_response",
    "The local speech service returned an oversized transcript.",
  ],
] as const)("maps terminal Deepgram frames %#", ([frames, code, detail]) =>
  Effect.gen(function* () {
    const stream = yield* listening((socket) => {
      for (const frame of frames) socket.pushJson(frame);
    });
    expect(yield* Effect.flip(Stream.runDrain(stream))).toMatchObject({ code, detail });
  }),
);

it.effect("bounds the Deepgram wait after CloseStream and extends it on results", () =>
  Effect.gen(function* () {
    const committed = Promise.withResolvers<FakeRealtimeSocket>();
    const stream = yield* listening(committed.resolve);
    const fiber = yield* Effect.forkChild(Effect.flip(Stream.runDrain(stream)));
    const socket = yield* Effect.promise(() => committed.promise);
    yield* TestClock.adjust("4 seconds");
    socket.pushJson(results("more"));
    yield* TestClock.adjust("4999 millis");
    expect(socket.closed).toBe(false);
    yield* TestClock.adjust("1 millis");
    expect(socket.closed).toBe(true);
    expect((yield* Fiber.join(fiber)).code).toBe("timeout");
  }),
);

it.effect("falls back to /v1/realtime with all audio while /v1/listen cannot be opened", () =>
  Effect.gen(function* () {
    const sockets: FakeRealtimeSocket[] = [];
    const speech = yield* service(modelsClient("whisperlivekit"), (url) => {
      const socket = new FakeRealtimeSocket(
        url,
        (payload, sock) => {
          if (payload.final === true) sock.pushJson({ type: "transcription.done", text: "ok" });
        },
        (sock) => sock.pushJson({ type: "session.created", id: "wlk", session: {} }),
        url.includes("/v1/listen"),
      );
      sockets.push(socket);
      return socket;
    });
    const pcm = ramp(2000);
    const run = () =>
      Stream.runCollect(speech.streamTranscribe({ ...input, pcmChunks: Stream.make(pcm) }));
    expect(yield* run()).toEqual([
      { type: "dialect", dialect: "whisperlivekit" },
      { type: "final", text: "ok" },
    ]);
    expect(appended(sockets[1]).equals(pcm)).toBe(true);
    yield* run();
    yield* TestClock.adjust("60 seconds");
    yield* run();
    expect(sockets.map(({ url }) => new URL(url).pathname)).toEqual([
      "/stt/v1/listen",
      "/stt/v1/realtime",
      "/stt/v1/realtime",
      "/stt/v1/listen",
      "/stt/v1/realtime",
    ]);
  }),
);

it.effect.each(["whisperlivekit", null])(
  "replays the first PCM once without context after a pre-partial rejection (owner %s)",
  (owner) =>
    Effect.gen(function* () {
      const sockets: FakeRealtimeSocket[] = [];
      const speech = yield* service(modelsClient(owner), (url) => {
        const first = sockets.length === 0;
        const socket = new FakeRealtimeSocket(
          url,
          (payload, sock) => {
            const audio = payload.type === "binary" || payload.type === "input_audio_buffer.append";
            if (first && audio) {
              sock.pushJson(
                owner
                  ? { type: "Error", description: "context is not supported" }
                  : { type: "error", error: { message: "prompt is not supported" } },
              );
            }
            if (first) return;
            if (payload.type === "CloseStream") {
              sock.pushJson(results("ok", true));
              sock.pushJson(summary);
            }
            if (payload.final === true) sock.pushJson({ type: "transcription.done", text: "ok" });
          },
          (sock) => {
            if (!owner) sock.pushJson({ type: "session.created", id: "wlk", session: {} });
          },
        );
        sockets.push(socket);
        return socket;
      });
      const pcm = ramp(4000);
      const events = yield* Stream.runCollect(
        speech.streamTranscribe({ ...input, prompt: "hint", pcmChunks: Stream.make(pcm) }),
      );
      expect(events.filter(({ type }) => type !== "partial")).toEqual([
        { type: "dialect", dialect: owner ? "deepgram" : "whisperlivekit" },
        { type: "final", text: "ok" },
      ]);
      expect(sockets).toHaveLength(2);
      const prompts = sockets.map((socket) =>
        owner ? new URL(socket.url).searchParams.get("context") : (socket.sent[0]?.prompt ?? null),
      );
      expect(prompts).toEqual(["hint", null]);
      expect((owner ? binary : appended)(sockets[1]).equals(pcm)).toBe(true);
    }),
);

it.effect.each(["a partial", "64 KiB of audio"])(
  "does not retry a context rejection after %s",
  (kind) =>
    Effect.gen(function* () {
      let opened = 0;
      let frames = 0;
      const partial = kind === "a partial";
      const speech = yield* service(modelsClient("whisperlivekit"), (url) => {
        opened += 1;
        return new FakeRealtimeSocket(url, (payload, socket) => {
          if (payload.type !== "binary") return;
          frames += 1;
          if (partial && frames === 1) socket.pushJson(results("Hello"));
          if (frames === 21) socket.pushJson({ type: "Error", description: "context too long" });
        });
      });
      const failure = yield* Effect.flip(
        Stream.runDrain(
          speech.streamTranscribe({
            ...input,
            prompt: "hint",
            pcmChunks: Stream.make(new Uint8Array(21 * 3200)),
          }),
        ),
      );
      expect(failure).toMatchObject({ code: "http_error", detail: "context too long" });
      expect(opened).toBe(1);
    }),
);

it.effect("probes models once per minute and gives up after 1.5 seconds", () =>
  Effect.gen(function* () {
    let probes = 0;
    const paths: string[] = [];
    const probing = Promise.withResolvers<void>();
    const speech = yield* service(
      HttpClient.make(() =>
        Effect.suspend(() => {
          probes += 1;
          probing.resolve();
          return Effect.never;
        }),
      ),
      (url) => {
        paths.push(new URL(url).pathname);
        return new FakeRealtimeSocket(
          url,
          (payload, socket) => {
            if (payload.final === true) socket.pushJson({ type: "transcription.done", text: "ok" });
          },
          (socket) => socket.pushJson({ type: "session.created" }),
        );
      },
    );
    const run = (baseUrl: string) =>
      Stream.runDrain(
        speech.streamTranscribe({ ...input, baseUrl, pcmChunks: Stream.make(ramp(2)) }),
      );
    const fiber = yield* Effect.forkChild(run(input.baseUrl));
    yield* Effect.promise(() => probing.promise);
    yield* TestClock.adjust("1499 millis");
    expect(paths).toEqual([]);
    yield* TestClock.adjust("1 millis");
    yield* Fiber.join(fiber);
    yield* run(input.baseUrl.slice(0, -1));
    expect(probes).toBe(1);
    yield* TestClock.adjust("60 seconds");
    const later = yield* Effect.forkChild(run(input.baseUrl));
    yield* TestClock.adjust("1500 millis");
    yield* Fiber.join(later);
    expect(probes).toBe(2);
    expect(paths).toEqual(Array(3).fill("/stt/v1/realtime"));
  }),
);

it.effect.each(["openai", "vllm", "whisperlivekit"] as const)(
  "sends %s audio at its native sample rate",
  (dialect) =>
    Effect.gen(function* () {
      let fake: FakeRealtimeSocket | undefined;
      const speech = yield* service(modelsClient(null), (url) => {
        fake = new FakeRealtimeSocket(
          url,
          (payload, socket) => {
            if (payload.type !== "input_audio_buffer.commit") return;
            if (dialect === "openai")
              socket.pushJson({
                type: "conversation.item.input_audio_transcription.completed",
                transcript: "ok",
              });
            else if (payload.final === true)
              socket.pushJson({ type: "transcription.done", text: "ok" });
          },
          (socket) =>
            socket.pushJson({
              type: "session.created",
              ...(dialect === "openai" ? {} : { id: "session" }),
              ...(dialect === "vllm" ? {} : { session: {} }),
            }),
        );
        return fake;
      });
      const samples = Int16Array.from({ length: 3202 }, (_, i) =>
        i < 3200 ? i * 3 : i === 3200 ? 32767 : -32768,
      );
      const pcm = new Uint8Array(samples.buffer);
      const events = yield* Stream.runCollect(
        speech.streamTranscribe({
          ...input,
          pcmChunks: Stream.make(pcm.subarray(0, 1002), pcm.subarray(1002)),
        }),
      );
      expect(events[0]).toEqual({ type: "dialect", dialect });
      const sent = appended(fake);
      if (dialect !== "openai") {
        expect(sent.equals(pcm)).toBe(true);
        return;
      }
      expect(sent.byteLength).toBe(pcm.byteLength * 1.5);
      const out = Array.from({ length: sent.byteLength / 2 }, (_, i) => sent.readInt16LE(i * 2));
      // A 3-per-sample ramp becomes 2-per-sample, with no step where wire frames meet.
      expect(out.slice(1, 4800)).toEqual(Array.from({ length: 4799 }, (_, i) => 1 + i * 2));
      expect(out.slice(-3)).toEqual([25044, 10922, -32768]);
    }),
);

it.effect.each([
  [["l'", "application"], "l'application"],
  [["d’", "accord"], "d’accord"],
  [["aujourd'", "hui", "."], "aujourd'hui."],
  [["ouvre l", "'application", "peut", "-être"], "ouvre l'application peut-être"],
  [["I don", "'t know"], "I don't know"],
  [["Oui", ", bien", " ?", "« ", "Non", " »", "(", "si", ")"], "Oui, bien? «Non» (si)"],
  [["One", "two"], "One two"],
] as const)("joins transcript segments %j as %s", ([segments, text]) =>
  Effect.gen(function* () {
    const stream = yield* listening((socket) => {
      for (const segment of segments) socket.pushJson(results(segment, true));
      socket.pushJson(summary);
    });
    expect((yield* Stream.runCollect(stream)).at(-1)).toEqual({ type: "final", text });
  }),
);
