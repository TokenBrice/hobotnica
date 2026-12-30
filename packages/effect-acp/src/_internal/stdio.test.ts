import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as PlatformError from "effect/PlatformError";
import { ChildProcessSpawner } from "effect/process";

import * as AcpError from "../errors.ts";
import { makeTerminationError } from "./stdio.ts";

describe("ACP child process termination", () => {
  it.effect("retains the process identifier and exact exit-status cause", () =>
    Effect.gen(function* () {
      const rootCause = new Error("private process diagnostics");
      const cause = PlatformError.systemError({
        _tag: "Unknown",
        module: "ChildProcess",
        method: "exitCode",
        cause: rootCause,
      });
      const error = yield* makeTerminationError({
        pid: ChildProcessSpawner.ProcessId(42),
        exitStatus: Effect.fail(cause),
        exitCode: Effect.fail(cause),
      });

      assert.instanceOf(error, AcpError.AcpTransportError);
      assert.equal(error.pid, 42);
      assert.strictEqual(error.cause, cause);
      assert.equal(error.message, "ACP transport operation read-process-exit-status failed.");
      assert.notInclude(error.message, rootCause.message);
    }),
  );

  it.effect("reports the signal that ended the process", () =>
    Effect.gen(function* () {
      const cause = PlatformError.systemError({
        _tag: "Unknown",
        module: "ChildProcess",
        method: "exitCode",
        // The wording is the spawner's own and must not decide the classification.
        cause: new Error("killed"),
      });
      const error = yield* makeTerminationError({
        pid: ChildProcessSpawner.ProcessId(43),
        exitCode: Effect.fail(cause),
        exitStatus: Effect.succeed({ _tag: "Signaled", signal: "SIGKILL" }),
      });

      assert.instanceOf(error, AcpError.AcpProcessExitedError);
      assert.equal(error.signal, "SIGKILL");
      assert.isUndefined(error.code);
      assert.strictEqual(error.cause, cause);
    }),
  );
});
