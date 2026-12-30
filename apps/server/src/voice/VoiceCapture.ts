import {
  VOICE_MAX_DURATION_MS,
  VOICE_PCM_CHANNELS,
  VOICE_PCM_MAX_BYTES,
  VOICE_PCM_SAMPLE_RATE,
  VoiceCaptureError,
  type VoiceAudioDevice,
  type VoiceCancelCaptureResult,
  type VoiceCaptureSessionEvent,
  type VoiceStatusIssue,
  type VoiceStatusResult,
  type VoiceStopCaptureResult,
} from "@hobotnica/contracts";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import type * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { sanitizeStderrSnippet } from "./voiceObservability.ts";
import { computePcm16Levels, encodePcm16Wav } from "./wav.ts";

interface CaptureInput {
  readonly ownerConnection: symbol;
  readonly deviceId: string | null;
  readonly maxDurationMs: number;
}
type Level = Extract<VoiceCaptureSessionEvent, { type: "level" }>;
type Reason = "stop" | "cancel" | "cap" | "eof" | "timeout";
interface Slot {
  readonly ownerConnection: symbol;
  readonly captureId: string;
  readonly finish: Deferred.Deferred<Reason>;
}
interface VoiceActiveCaptureHandle {
  readonly captureId: string;
  readonly startedAtMs: number;
  readonly levels: Stream.Stream<Level>;
  readonly pcmChunks: Stream.Stream<Uint8Array>;
  readonly result: Effect.Effect<
    null | {
      readonly wavBytes: Uint8Array;
      readonly durationMs: number;
      readonly truncatedByCap: boolean;
    },
    VoiceCaptureError
  >;
}

export class VoiceCapture extends Context.Service<
  VoiceCapture,
  {
    readonly getStatus: Effect.Effect<VoiceStatusResult>;
    readonly startCapture: (
      input: CaptureInput,
    ) => Effect.Effect<VoiceActiveCaptureHandle, VoiceCaptureError, Scope.Scope>;
    readonly stopCapture: (
      ownerConnection: symbol,
      captureId?: string,
    ) => Effect.Effect<VoiceStopCaptureResult>;
    readonly cancelCapture: (
      ownerConnection: symbol,
      captureId?: string,
    ) => Effect.Effect<VoiceCancelCaptureResult>;
  }
>()("hobotnica/voice/VoiceCapture") {}

const validDevice = (id: string) =>
  id.trim().length > 0 &&
  id.length <= 256 &&
  !id.trimStart().startsWith("-") &&
  !/[\p{Cc}\p{Cf}]/u.test(id);

function redactStderrDetails(raw: string, deviceId: string | null): string {
  let redacted = deviceId ? raw.replaceAll(deviceId, "<device>") : raw;
  redacted = redacted.replace(/\b(?:alsa|bluez)_(?:input|output)\.[^\s'":,;]+/gu, "<device>");
  redacted = redacted.replace(/(?:^|[\s'"=(])\/(?:[^\s'":,;]+\/)*[^\s'":,;]+/gu, (match) =>
    match.startsWith("/") ? "<path>" : `${match[0]}<path>`,
  );
  return redacted;
}

const FRAME_BYTES = VOICE_PCM_CHANNELS * 2;
const BYTES_PER_MS = (VOICE_PCM_SAMPLE_RATE * FRAME_BYTES) / 1000;
const MIN_SALVAGE_BYTES = 100 * BYTES_PER_MS;
const STDERR_TAIL_BYTES = 512;
const STDERR_LOG_BYTES = 256;

// Copies, so a large chunk is never retained through a view of its end.
function appendTail(tail: Uint8Array, chunk: Uint8Array): Uint8Array {
  const recent = chunk.subarray(-STDERR_TAIL_BYTES);
  const kept = tail.subarray(Math.max(0, tail.length + recent.length - STDERR_TAIL_BYTES));
  const next = new Uint8Array(kept.length + recent.length);
  next.set(kept);
  next.set(recent, kept.length);
  return next;
}

const terminate = Effect.fn("VoiceCapture.terminate")(function* (
  child: ChildProcessSpawner.ChildProcessHandle,
) {
  const running = child.isRunning.pipe(Effect.orElseSucceed(() => true));
  if (!(yield* running)) return false;
  // The Node spawner may wait for process exit inside kill itself.
  return yield* child.kill({ killSignal: "SIGTERM" }).pipe(
    Effect.ignore,
    Effect.andThen(Effect.ignore(child.exitCode)),
    Effect.as(false),
    Effect.timeoutOrElse({
      duration: "1 second",
      orElse: Effect.fn("VoiceCapture.forceKill")(function* () {
        if (!(yield* running)) return false;
        yield* Effect.ignore(child.kill({ killSignal: "SIGKILL" }));
        return true;
      }),
    }),
  );
});

const Source = Schema.Struct({
  name: Schema.String,
  description: Schema.optionalKey(Schema.NullOr(Schema.String)),
  monitor_source: Schema.optionalKey(Schema.Unknown),
  class: Schema.optionalKey(Schema.String),
  properties: Schema.optionalKey(
    Schema.Struct({ "device.class": Schema.optionalKey(Schema.String) }),
  ),
});
const decodeSources = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(Source)));

/** `pactl` reports an empty or "n/a" monitor source for every real microphone. */
const monitorsSink = (value: unknown) =>
  typeof value === "string"
    ? value.trim().length > 0 && value.trim().toLowerCase() !== "n/a"
    : Boolean(value);

function inputDevices(sources: ReadonlyArray<typeof Source.Type>, defaultId: string) {
  const devices: VoiceAudioDevice[] = [];
  for (const source of sources) {
    const id = source.name;
    if (
      !validDevice(id) ||
      id.endsWith(".monitor") ||
      monitorsSink(source.monitor_source) ||
      /^monitor of\b/iu.test(source.description?.trim() ?? "") ||
      source.class?.toLowerCase() === "monitor" ||
      source.properties?.["device.class"]?.toLowerCase() === "monitor"
    )
      continue;
    devices.push({
      id,
      label: source.description?.trim() || id,
      ...(id === defaultId ? { isDefault: true } : {}),
    });
  }
  return devices;
}

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const platform = yield* HostProcess.Platform;
  const env = yield* HostProcess.Environment;
  const active = yield* Ref.make<Slot | null>(null);

  const executable = Effect.fn("VoiceCapture.executable")(function* (name: string) {
    for (const dir of env.PATH?.split(":") ?? []) {
      if (!path.isAbsolute(dir)) continue;
      const file = path.join(dir, name);
      const usable = yield* fs.stat(file).pipe(
        Effect.map((info) => info.type === "File" && (info.mode & 0o111) !== 0),
        Effect.orElseSucceed(() => false),
      );
      if (usable) return file;
    }
    return null;
  });
  const probe = Effect.fn("VoiceCapture.probe")(function* () {
    const platformSupported = platform === "linux";
    const runtime = env.PIPEWIRE_RUNTIME_DIR || env.XDG_RUNTIME_DIR;
    const remote = env.PIPEWIRE_REMOTE || "pipewire-0";
    const socket = path.isAbsolute(remote) ? remote : runtime ? path.resolve(runtime, remote) : "";
    const pipewireSocketPresent =
      platformSupported &&
      !!socket &&
      (yield* fs.stat(socket).pipe(
        Effect.map((info) => info.type === "Socket"),
        Effect.orElseSucceed(() => false),
      ));
    const recorder = platformSupported ? yield* executable("pw-record") : null;
    const issues: VoiceStatusIssue[] = [];
    if (!platformSupported)
      issues.push({ code: "unsupported_platform", message: "Voice capture requires Linux." });
    else {
      if (!recorder)
        issues.push({
          code: "pw_record_missing",
          message: "Install pw-record and add it to the server PATH.",
        });
      if (!pipewireSocketPresent)
        issues.push({
          code: "pipewire_unavailable",
          message: "Start PipeWire and check the server runtime directory.",
        });
    }
    return { platformSupported, recorder, pipewireSocketPresent, issues };
  });
  const runPactl = Effect.fn("VoiceCapture.runPactl")(
    function* (pactl: string, args: string[]) {
      const child = yield* spawner.spawn(
        ChildProcess.make(pactl, args, {
          shell: false,
          stdin: "ignore",
          stdout: "pipe",
          stderr: "ignore",
          forceKillAfter: "1 second",
        }),
      );
      const output = yield* child.stdout.pipe(Stream.decodeText(), Stream.mkString);
      return (yield* child.exitCode) === 0 ? output : null;
    },
    Effect.scoped,
    Effect.timeout("1 second"),
    Effect.orElseSucceed(() => null),
  );
  /** Null when `pactl` is missing or fails, which says nothing about the devices present. */
  const listDevices = Effect.fn("VoiceCapture.listDevices")(function* () {
    const pactl = yield* executable("pactl");
    if (!pactl) return null;
    const [sources, defaultId] = yield* Effect.all(
      [
        runPactl(pactl, ["-f", "json", "list", "sources"]).pipe(
          Effect.flatMap(decodeSources),
          Effect.catch(() =>
            runPactl(pactl, ["list", "short", "sources"]).pipe(
              Effect.map((output) =>
                output === null
                  ? null
                  : output.split("\n").map((line) => ({ name: line.split("\t")[1] ?? "" })),
              ),
            ),
          ),
        ),
        runPactl(pactl, ["get-default-source"]),
      ],
      { concurrency: 2 },
    );
    return sources && inputDevices(sources, defaultId?.trim() ?? "");
  });
  const getStatus = Effect.fn("VoiceCapture.getStatus")(function* () {
    const { recorder, ...status } = yield* probe();
    const devices = status.pipewireSocketPresent ? ((yield* listDevices()) ?? []) : [];
    return {
      ...status,
      micTestSupported: true,
      devices,
      pwRecordAvailable: recorder !== null,
      activeCaptureId: (yield* Ref.get(active))?.captureId ?? null,
    };
  });

  const record = Effect.fn("VoiceCapture.record")(function* (
    input: CaptureInput,
    slot: Slot,
    ready: Deferred.Deferred<number, VoiceCaptureError>,
    levels: Queue.Queue<Level, Cause.Done>,
    pcmChunks: Queue.Queue<Uint8Array, Cause.Done>,
  ) {
    yield* Effect.acquireRelease(
      Ref.modify(active, (current) => [current === null, current ?? slot] as const).pipe(
        Effect.filterOrFail(
          (claimed) => claimed,
          () =>
            new VoiceCaptureError({ code: "busy", detail: "Another recording is already active." }),
        ),
      ),
      () => Ref.set(active, null),
    );
    const { recorder, issues } = yield* probe();
    if (!recorder || issues.length) {
      const issue = issues[0]!;
      return yield* new VoiceCaptureError({ code: issue.code, detail: issue.message });
    }
    if (input.deviceId !== null) {
      const devices = yield* listDevices();
      if (devices && !devices.some(({ id }) => id === input.deviceId)) {
        return yield* new VoiceCaptureError({
          code: "invalid_device",
          detail: "Choose an available microphone.",
        });
      }
    }
    const stdbuf = yield* executable("stdbuf");
    const args = [
      ...(stdbuf ? ["-o0", recorder] : []),
      "--format",
      "s16",
      "--rate",
      String(VOICE_PCM_SAMPLE_RATE),
      "--channels",
      String(VOICE_PCM_CHANNELS),
      "--quality",
      "10",
      "--raw",
      ...(input.deviceId ? ["--target", input.deviceId] : []),
      "-",
    ];
    const child = yield* Effect.acquireRelease(
      spawner
        .spawn(
          ChildProcess.make(stdbuf ?? recorder, args, {
            shell: false,
            stdin: "ignore",
            stdout: "pipe",
            stderr: "pipe",
            forceKillAfter: "1 second",
          }),
        )
        .pipe(
          Effect.mapError(
            (cause) =>
              new VoiceCaptureError({
                code: "spawn_failed",
                detail: "Could not start pw-record.",
                cause,
              }),
          ),
        ),
      terminate,
    );
    const startedAtMs = yield* Clock.currentTimeMillis;
    const pcm = new Uint8Array(VOICE_PCM_MAX_BYTES);
    let size = 0;
    let streamed = 0;
    let lastLevelAt = -Infinity;
    let levelStart = 0;
    let stderrTail: Uint8Array = new Uint8Array(0);
    const stderrReader = yield* child.stderr.pipe(
      Stream.runForEach((bytes) =>
        Effect.sync(() => {
          stderrTail = appendTail(stderrTail, bytes);
        }),
      ),
      Effect.ignore,
      Effect.forkScoped,
    );
    const logStderr = Effect.fn("VoiceCapture.logStderr")(function* () {
      // stdout can close before the last stderr bytes arrive, and a descendant can hold stderr open.
      yield* Fiber.join(stderrReader).pipe(Effect.timeoutOption("250 millis"));
      const stderr = sanitizeStderrSnippet(
        redactStderrDetails(new TextDecoder().decode(stderrTail), input.deviceId),
        STDERR_LOG_BYTES,
      );
      if (!stderr) return;
      yield* Effect.logWarning("voice.capture.stderr", { captureId: slot.captureId, stderr });
    });
    // Keep reading audio independently of WebSocket acknowledgements.
    const reader = yield* child.stdout.pipe(
      Stream.runForEach((bytes) =>
        Effect.gen(function* () {
          const count = Math.min(bytes.length, pcm.length - size);
          if (!count) return;
          pcm.set(bytes.subarray(0, count), size);
          size += count;
          const alignedEnd = size - (size % FRAME_BYTES);
          if (alignedEnd === streamed) return;
          if (streamed === 0 && !(yield* Deferred.isDone(slot.finish))) {
            yield* Deferred.succeed(ready, startedAtMs);
          }
          const chunk = pcm.subarray(streamed, alignedEnd);
          yield* Queue.offer(pcmChunks, chunk);
          streamed = alignedEnd;
          const now = yield* Clock.currentTimeMillis;
          const elapsedMs = Math.max(0, now - startedAtMs);
          // Show the first signal immediately, but let initial silence fill a window.
          if (now - lastLevelAt >= 50 && (elapsedMs >= 50 || chunk.some((byte) => byte !== 0))) {
            // The capture buffer holds every complete sample since the previous level.
            const level = computePcm16Levels(pcm.subarray(levelStart, alignedEnd));
            levelStart = alignedEnd;
            lastLevelAt = now;
            yield* Queue.offer(levels, {
              type: "level",
              captureId: slot.captureId,
              ...level,
              elapsedMs,
            });
          }
          if (size === pcm.length) yield* Deferred.succeed(slot.finish, "cap");
        }),
      ),
      Effect.mapError(
        (cause) =>
          new VoiceCaptureError({
            code: "capture_failed",
            detail: "Could not read microphone audio.",
            cause,
          }),
      ),
      // Joining the reader preserves its failure even if a stop already won the race.
      Effect.ensuring(Deferred.succeed(slot.finish, "eof")),
      Effect.forkScoped,
    );
    yield* Effect.sleep("3 seconds").pipe(
      Effect.andThen(() =>
        size < FRAME_BYTES ? Deferred.succeed(slot.finish, "timeout") : Effect.void,
      ),
      Effect.forkScoped,
    );
    yield* Effect.sleep(Duration.millis(Math.min(input.maxDurationMs, VOICE_MAX_DURATION_MS))).pipe(
      Effect.andThen(Deferred.succeed(slot.finish, "cap")),
      Effect.forkScoped,
    );
    const reason = yield* Deferred.await(slot.finish);
    const started = yield* Deferred.isDone(ready);
    if (reason === "cancel" && started) return null;
    const forced = yield* terminate(child);
    if (reason === "timeout" || forced) {
      yield* logStderr();
      return yield* new VoiceCaptureError({
        code: "capture_failed",
        detail:
          forced && started
            ? "The recorder did not stop cleanly."
            : "Microphone produced no audio.",
      });
    }
    yield* Fiber.join(reader).pipe(Effect.tapError(logStderr));
    yield* Queue.end(pcmChunks);
    const alignedBytes = size - (size % FRAME_BYTES);
    if (!started || alignedBytes < FRAME_BYTES) {
      yield* logStderr();
      return yield* new VoiceCaptureError({
        code: "capture_failed",
        detail: "Microphone produced no audio.",
      });
    }
    if (reason === "eof") {
      yield* logStderr();
      if (alignedBytes < MIN_SALVAGE_BYTES) {
        return yield* new VoiceCaptureError({
          code: "capture_failed",
          detail: "The recorder stopped unexpectedly.",
        });
      }
    }
    return {
      wavBytes: encodePcm16Wav(pcm.subarray(0, alignedBytes)),
      durationMs: Math.round(alignedBytes / BYTES_PER_MS),
      truncatedByCap: reason === "cap" || reason === "eof",
    };
  }, Effect.scoped);

  const startCapture = Effect.fn("VoiceCapture.startCapture")(function* (input: CaptureInput) {
    if (input.deviceId !== null && !validDevice(input.deviceId))
      return yield* new VoiceCaptureError({
        code: "invalid_device",
        detail: "Choose a valid microphone.",
      });
    const ready = yield* Deferred.make<number, VoiceCaptureError>();
    const levels = yield* Queue.sliding<Level, Cause.Done>(16);
    const pcmChunks = yield* Queue.unbounded<Uint8Array, Cause.Done>();
    const slot: Slot = {
      ownerConnection: input.ownerConnection,
      // @effect-diagnostics-next-line cryptoRandomUUIDInEffect:off -- capture IDs use Web Crypto directly without requiring a SecureRandom layer.
      captureId: crypto.randomUUID(),
      finish: yield* Deferred.make<Reason>(),
    };
    const worker = yield* record(input, slot, ready, levels, pcmChunks).pipe(
      Effect.onError((cause) => Deferred.failCause(ready, cause)),
      Effect.ensuring(Effect.all([Queue.end(levels), Queue.end(pcmChunks)], { discard: true })),
      Effect.forkScoped,
    );
    const startedAtMs = yield* Deferred.await(ready);
    return {
      captureId: slot.captureId,
      startedAtMs,
      levels: Stream.fromQueue(levels),
      pcmChunks: Stream.fromQueue(pcmChunks),
      result: Fiber.join(worker),
    };
  });
  const finish = Effect.fn("VoiceCapture.finish")(function* (
    reason: Reason,
    ownerConnection: symbol,
    captureId?: string,
  ) {
    const slot = yield* Ref.get(active);
    if (
      !slot ||
      slot.ownerConnection !== ownerConnection ||
      (captureId !== undefined && captureId !== slot.captureId)
    )
      return false;
    return yield* Deferred.succeed(slot.finish, reason);
  });
  return VoiceCapture.of({
    getStatus: getStatus(),
    startCapture,
    stopCapture: Effect.fn("VoiceCapture.stopCapture")(function* (ownerConnection, captureId) {
      return { stopping: yield* finish("stop", ownerConnection, captureId) };
    }),
    cancelCapture: Effect.fn("VoiceCapture.cancelCapture")(function* (ownerConnection, captureId) {
      return { cancelled: yield* finish("cancel", ownerConnection, captureId) };
    }),
  });
});
export const layer = Layer.effect(VoiceCapture, make);
