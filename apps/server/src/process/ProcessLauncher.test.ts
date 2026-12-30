import * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
import type * as NodeNet from "node:net";
import * as NodeStream from "node:stream";

import * as NodeChildProcessSpawner from "@effect/platform-node-shared/NodeChildProcessSpawner";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { vi } from "vite-plus/test";

import * as ProcessLauncher from "./ProcessLauncher.ts";
import type { LauncherEvent } from "./processLauncherWorker.ts";

vi.mock("node:child_process", { spy: true });

const startLauncher = Effect.fn("test.startLauncher")(function* () {
  const context = yield* ProcessLauncher.make();
  const spawner = Context.get(context, ChildProcessSpawner.ChildProcessSpawner);
  const pid = yield* Context.get(context, ProcessLauncher.ProcessLauncher).currentPid;
  const worker = vi
    .mocked(NodeChildProcess.spawn)
    .mock.results.find((result) => result.type === "return" && result.value.pid === pid);
  if (worker?.type !== "return") throw new Error("Launcher did not start");
  return { spawner, worker: worker.value };
});

it.effect("releases unreferenced pipes once whether the child is lost before or after close", () =>
  Effect.gen(function* () {
    for (const order of ["lost then close", "close then lost", "close then exit"]) {
      const stdout = new NodeStream.PassThrough();
      const child = Object.assign(new NodeEvents.EventEmitter(), {
        pid: 1,
        exitCode: null,
        signalCode: null,
        lost: false,
        stdin: null,
        stdout,
        stderr: null,
        stdio: [null, stdout, null],
        ref: vi.fn(),
        unref: vi.fn(),
        kill: vi.fn(() => false),
      });
      const layer = NodeChildProcessSpawner.layerWithSpawn(() => {
        queueMicrotask(() => child.emit("spawn"));
        return child;
      });
      const scope = yield* Scope.fork(yield* Effect.scope);
      const handle = yield* ChildProcess.make("fixture", [], { detached: false }).pipe(
        Effect.provide(layer),
        Scope.provide(scope),
      );
      yield* Effect.asVoid(handle.unref);
      const listeners = () => [child.listenerCount("exit"), child.listenerCount("lost")];
      const initial = listeners();
      const lose = () => {
        child.lost = true;
        child.emit("lost", new Error("Launcher disconnected"));
      };
      if (order === "lost then close") lose();
      yield* Scope.close(scope, Exit.void);
      if (order !== "lost then close") {
        expect(stdout.destroyed).toBe(false);
        if (order === "close then lost") lose();
        else child.emit("exit", 0, null);
      }
      expect(stdout.destroyed).toBe(true);
      expect(listeners()).toEqual(initial);
      expect(child.kill).not.toHaveBeenCalled();
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

// Above Node's 128 KiB PassThrough buffer (so unread output keeps sockets open until destroyed),
// written in 32 KiB chunks so libuv's 128 KiB AF_UNIX SO_SNDBUF on Node 26.13 never deadlocks
// waiting to free a partially consumed single-write sk_buff.
const UNREAD_OUTPUT_BYTES = 160 * 1024;
const UNREAD_OUTPUT_CHUNK_BYTES = 32 * 1024;
const unreadOutputScript = (waitForStdin: boolean) => `
  const fs = require("node:fs");
  ${waitForStdin ? "fs.readFileSync(0);" : ""}
  const chunk = Buffer.alloc(${UNREAD_OUTPUT_CHUNK_BYTES}, "x");
  for (const fd of [1, 2, 3]) {
    for (let left = ${UNREAD_OUTPUT_BYTES}; left > 0; ) {
      left -= fs.writeSync(fd, chunk, 0, Math.min(left, chunk.length));
    }
  }
`;

it.effect.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
  "closes every launcher socket when large child output goes unread",
  () =>
    Effect.gen(function* () {
      const { spawner, worker } = yield* startLauncher();
      const sockets: NodeNet.Socket[] = [];
      const closed: Promise<unknown>[] = [];
      worker.on("message", (event: LauncherEvent, socket: NodeNet.Socket | undefined) => {
        if (event.type === "stdio" && socket) {
          sockets.push(socket);
          closed.push(NodeEvents.once(socket, "close"));
        }
      });
      const command = ChildProcess.make(
        yield* HostProcess.ExecutablePath,
        ["-e", unreadOutputScript(false)],
        { additionalFds: { fd3: { type: "output" } } },
      );
      for (const readBeforeClose of [false, true]) {
        const scope = yield* Scope.fork(yield* Effect.scope);
        const child = yield* spawner.spawn(command).pipe(Scope.provide(scope));
        const outputs = [child.stdout, child.stderr, child.getOutputFd(3)];
        expect(yield* child.exitCode).toBe(0);
        if (readBeforeClose) {
          for (const output of outputs) {
            expect(yield* output.pipe(Stream.decodeText(), Stream.mkString)).toHaveLength(
              UNREAD_OUTPUT_BYTES,
            );
          }
        }
        yield* Scope.close(scope, Exit.void);
        expect(sockets.filter((socket) => !socket.destroyed)).toHaveLength(0);
        yield* Effect.promise(() => Promise.all(closed));
        if (!readBeforeClose) {
          for (const output of outputs) {
            const error = yield* Effect.flip(Stream.runDrain(output));
            expect(error.reason.cause).toMatchObject({
              message: "The scope of the command was closed before its output was read",
            });
          }
        }
      }
      expect(sockets).toHaveLength(8);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

for (const { order, reading } of [
  { order: "exit then close", reading: false },
  { order: "close then exit", reading: false },
  { order: "exit then close", reading: true },
  { order: "close then exit", reading: true },
] as const) {
  it.effect.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
    `releases an unreferenced child's pipes after both events (${order}, reading=${reading})`,
    () =>
      Effect.gen(function* () {
        const { spawner, worker } = yield* startLauncher();
        const sockets: NodeNet.Socket[] = [];
        const closed: Promise<unknown>[] = [];
        worker.on("message", (event: LauncherEvent, socket: NodeNet.Socket | undefined) => {
          if (event.type === "stdio" && socket) {
            sockets.push(socket);
            closed.push(NodeEvents.once(socket, "close"));
          }
        });
        const scope = yield* Scope.fork(yield* Effect.scope);
        const child = yield* spawner
          .spawn(
            ChildProcess.make(yield* HostProcess.ExecutablePath, ["-e", unreadOutputScript(true)], {
              detached: true,
              additionalFds: { fd3: { type: "output" } },
            }),
          )
          .pipe(Scope.provide(scope));
        yield* Effect.asVoid(child.unref);
        const reader = reading
          ? yield* child.stdout.pipe(
              Stream.decodeText(),
              Stream.mkString,
              Effect.forkChild({ startImmediately: true }),
            )
          : undefined;
        const exit = Stream.run(Stream.empty, child.stdin).pipe(Effect.andThen(child.exitCode));

        if (order === "exit then close") {
          expect(yield* exit).toBe(0);
          yield* Scope.close(scope, Exit.void);
        } else {
          yield* Scope.close(scope, Exit.void);
          expect(sockets.filter((socket) => socket.destroyed)).toHaveLength(0);
          expect(yield* exit).toBe(0);
        }

        if (reader !== undefined) {
          expect(yield* Fiber.join(reader)).toHaveLength(UNREAD_OUTPUT_BYTES);
        }
        yield* Effect.promise(() => Promise.all(closed));
        expect(sockets).toHaveLength(4);
        for (const output of [
          ...(reading ? [] : [child.stdout]),
          child.stderr,
          child.getOutputFd(3),
        ]) {
          const error = yield* Effect.flip(Stream.runDrain(output));
          expect(error.reason.cause).toMatchObject({
            message: "The scope of the command was closed before its output was read",
          });
        }
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
}

it.effect.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
  "leaves unreferenced apps alive on launcher shutdown and kills managed children",
  () =>
    Effect.gen(function* () {
      const launcherScope = yield* Scope.fork(yield* Effect.scope);
      const { spawner, worker } = yield* startLauncher().pipe(Scope.provide(launcherScope));
      const exited = NodeEvents.once(worker, "exit");
      const managed = yield* spawner.spawn(
        ChildProcess.make("/bin/sh", ["-c", "read value || echo survived"], { detached: true }),
      );
      const ref = yield* managed.unref;
      yield* ref;
      const app = yield* spawner.spawn(ChildProcess.make("/bin/cat", [], { detached: true })).pipe(
        Effect.tap((child) => child.unref),
        Effect.scoped,
      );

      yield* Scope.close(launcherScope, Exit.void);
      yield* Effect.promise(() => exited);
      yield* Stream.run(Stream.encodeText(Stream.make("still running\n")), app.stdin);
      expect(yield* app.stdout.pipe(Stream.decodeText(), Stream.mkString)).toBe("still running\n");
      // Closing stdin alone would have printed "survived".
      expect(yield* managed.stdout.pipe(Stream.decodeText(), Stream.mkString)).toBe("");
      expect((yield* Effect.flip(managed.exitCode)).reason.cause).toMatchObject({
        message: expect.stringContaining("SIGKILL"),
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
  "kills a managed child outside its own group when the launcher is lost",
  () =>
    Effect.gen(function* () {
      const { spawner, worker } = yield* startLauncher();
      const kill = vi.spyOn(process, "kill");
      yield* Effect.addFinalizer(() => Effect.sync(() => kill.mockRestore()));
      const child = yield* spawner.spawn(
        ChildProcess.make("/bin/sleep", ["60"], { detached: false, stdin: "ignore" }),
      );
      const exited = NodeEvents.once(worker, "exit");
      worker.kill("SIGKILL");
      yield* Effect.promise(() => exited);
      expect(kill.mock.calls).toContainEqual([Number(child.pid), "SIGKILL"]);
      // Its output only ends once the process is gone.
      expect(yield* child.stdout.pipe(Stream.decodeText(), Stream.mkString)).toBe("");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
  "holds no reply deadline for a command that has started or failed",
  () =>
    Effect.gen(function* () {
      const { spawner } = yield* startLauncher();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      yield* Effect.addFinalizer(() => Effect.sync(() => vi.useRealTimers()));
      const child = yield* spawner.spawn(ChildProcess.make("/bin/cat", [], { detached: true }));
      expect(vi.getTimerCount()).toBe(0);
      yield* Stream.run(Stream.empty, child.stdin);
      expect(yield* child.exitCode).toBe(0);
      yield* Effect.flip(spawner.spawn(ChildProcess.make("hobotnica-missing-command-25245")));
      expect(vi.getTimerCount()).toBe(0);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
