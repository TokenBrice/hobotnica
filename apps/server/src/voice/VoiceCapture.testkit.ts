import * as HostProcess from "@hobotnica/shared/HostProcess";
import type * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as Queue from "effect/Queue";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as VoiceCapture from "./VoiceCapture.ts";

export const makeRecorder = Effect.fn("VoiceTest.makeRecorder")(function* (
  options: {
    readonly stubborn?: boolean;
    readonly platform?: NodeJS.Platform;
    readonly missing?: boolean;
    readonly slowDevices?: boolean;
    readonly noInitialAudio?: boolean;
    readonly noStdbuf?: boolean;
    readonly noPactl?: boolean;
    readonly sourcesJson?: string;
    readonly defaultSource?: string;
    readonly shortSources?: string;
    readonly stderr?: ReadonlyArray<Uint8Array>;
    /** Keeps stderr open after its chunks, as a descendant holding the pipe would. */
    readonly stderrStaysOpen?: boolean;
    readonly spawnError?: PlatformError.PlatformError;
    /** Fails stdout, instead of ending it, once the audio closes. */
    readonly stdoutError?: PlatformError.PlatformError;
  } = {},
) {
  const commands: ChildProcess.StandardCommand[] = [];
  const signals = yield* Queue.unbounded<string>();
  const audio = yield* Queue.unbounded<
    { bytes: Uint8Array; consumed: Deferred.Deferred<void> },
    Cause.Done
  >();
  const exited = yield* Deferred.make<void>();
  const exitCode = Deferred.await(exited).pipe(Effect.as(ChildProcessSpawner.ExitCode(0)));
  const chunks = Stream.fromQueue(audio).pipe(
    Stream.flatMap(({ bytes, consumed }) =>
      Stream.concat(
        Stream.succeed(bytes),
        Stream.fromEffect(Deferred.succeed(consumed, undefined)).pipe(Stream.drain),
      ),
    ),
  );
  const pcm = options.noInitialAudio
    ? chunks
    : Stream.concat(Stream.make(Uint8Array.of(0, 0)), chunks);
  const stdout = options.stdoutError ? Stream.concat(pcm, Stream.fail(options.stdoutError)) : pcm;
  const stderrChunks = Stream.fromIterable(options.stderr ?? []);
  const stderr = options.stderrStaysOpen ? Stream.concat(stderrChunks, Stream.never) : stderrChunks;
  const pactlOutput: Record<string, string> = {
    "-f json list sources": options.sourcesJson ?? '[{"name":"mic","description":"Microphone"}]',
    "list short sources": options.shortSources ?? "10\tmic\tPipeWire\n",
    "get-default-source": options.defaultSource ?? "mic\n",
  };
  const spawner = ChildProcessSpawner.make((command) =>
    Effect.gen(function* () {
      if (!ChildProcess.isStandardCommand(command)) return yield* Effect.die("Unexpected pipeline");
      commands.push(command);
      const listing = command.command === "/tools/pactl";
      if (!listing && options.spawnError) return yield* options.spawnError;
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(7),
        stdin: Sink.drain,
        stderr: listing ? Stream.empty : stderr,
        all: Stream.empty,
        unref: Effect.succeed(Effect.void),
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
        isRunning: listing
          ? Effect.succeed(false)
          : Effect.map(Deferred.isDone(exited), (done) => !done),
        exitCode: listing ? Effect.succeed(ChildProcessSpawner.ExitCode(0)) : exitCode,
        exitStatus: Effect.map(
          listing ? Effect.succeed(ChildProcessSpawner.ExitCode(0)) : exitCode,
          (code) => ({ _tag: "Exited" as const, code }),
        ),
        stdout: listing
          ? options.slowDevices
            ? Stream.never
            : Stream.make(new TextEncoder().encode(pactlOutput[command.args.join(" ")]))
          : stdout,
        kill: (killOptions) =>
          Effect.gen(function* () {
            const killSignal = killOptions?.killSignal;
            yield* Queue.offer(signals, killSignal ?? "SIGTERM");
            if (options.stubborn && killSignal === "SIGTERM") return yield* Deferred.await(exited);
            yield* Queue.end(audio);
            yield* Deferred.succeed(exited, undefined);
          }),
      });
    }),
  );
  const layer = VoiceCapture.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(HostProcess.Platform, options.platform ?? "linux"),
        Layer.succeed(HostProcess.Environment, {
          PATH: "/tools",
          XDG_RUNTIME_DIR: "/wrong",
          PIPEWIRE_RUNTIME_DIR: "/run/voice",
          PIPEWIRE_REMOTE: "test",
        }),
        Path.layer,
        FileSystem.layerNoop({
          stat: (file) =>
            Effect.succeed({
              type: file === "/run/voice/test" && !options.missing ? "Socket" : "File",
              mode:
                options.missing ||
                (options.noStdbuf && file === "/tools/stdbuf") ||
                (options.noPactl && file === "/tools/pactl")
                  ? 0o644
                  : 0o755,
            } as FileSystem.File.Info),
        }),
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
      ),
    ),
  );
  const write = Effect.fn("VoiceTest.write")(function* (bytes: Uint8Array) {
    const consumed = yield* Deferred.make<void>();
    yield* Queue.offer(audio, { bytes, consumed });
    yield* Deferred.await(consumed);
  });
  return { layer, commands, write, signals, close: Queue.end(audio) };
});
