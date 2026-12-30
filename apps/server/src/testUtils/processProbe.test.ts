import * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";

import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { makeProcessProbe, processProbeSource } from "./processProbe.ts";

it.effect("kills a connected process when the scope closes before anyone awaits its start", () =>
  Effect.gen(function* () {
    const child = yield* Effect.gen(function* () {
      const probe = yield* makeProcessProbe;
      const source = `
        process.on("SIGTERM", () => {});
        setInterval(() => {}, 1_000);
        ${processProbeSource(probe.port)}
        probe.once("connect", () => process.stdout.write("connected"));
      `;
      const spawned = NodeChildProcess.spawn(
        process.execPath,
        ["--input-type=module", "-e", source],
        { stdio: ["ignore", "pipe", "inherit"] },
      );
      yield* Effect.promise(() => NodeEvents.once(spawned.stdout, "data"));
      return { exit: NodeEvents.once(spawned, "exit"), pid: spawned.pid };
    }).pipe(Effect.scoped);
    assert.isDefined(child.pid);
    assert.deepEqual(yield* Effect.promise(() => child.exit), [null, "SIGKILL"]);
  }),
);
