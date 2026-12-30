import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as HostProcess from "./HostProcess.ts";

it.effect("defaults ProcessId to the running process and accepts an override", () =>
  Effect.gen(function* () {
    assert.strictEqual(yield* HostProcess.ProcessId, process.pid);
    const overridden = yield* Effect.provideService(
      HostProcess.ProcessId,
      HostProcess.ProcessId,
      process.pid + 1,
    );
    assert.strictEqual(overridden, process.pid + 1);
  }),
);
