import * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { vi } from "vite-plus/test";

import * as ProcessLauncher from "./ProcessLauncher.ts";

vi.mock("node:child_process", { spy: true });

it.live.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
  "leaves unreferenced apps alive on launcher shutdown and kills managed children",
  () =>
    Effect.gen(function* () {
      const launcherScope = yield* Scope.fork(yield* Effect.scope);
      const context = yield* ProcessLauncher.make().pipe(Scope.provide(launcherScope));
      const spawner = Context.get(context, ChildProcessSpawner.ChildProcessSpawner);
      const pid = yield* Context.get(context, ProcessLauncher.ProcessLauncher).currentPid;
      const worker = vi
        .mocked(NodeChildProcess.spawn)
        .mock.results.find((result) => result.type === "return" && result.value.pid === pid);
      if (worker?.type !== "return") throw new Error("Launcher did not start");
      const exited = NodeEvents.once(worker.value, "exit");
      const managed = yield* spawner.spawn(
        ChildProcess.make("/bin/sh", ["-c", "read value || echo survived"], { detached: true }),
      );
      const ref = yield* managed.unref;
      yield* ref;
      const app = yield* spawner.spawn(ChildProcess.make("/bin/cat", [], { detached: true }));
      yield* Effect.asVoid(app.unref);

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
