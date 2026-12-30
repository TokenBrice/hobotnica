import * as Effect from "effect/Effect";
import * as Sink from "effect/Sink";
import * as Stdio from "effect/Stdio";
import { ChildProcessSpawner } from "effect/process";

import * as AcpError from "../errors.ts";

const encoder = new TextEncoder();

export const makeChildStdio = (handle: ChildProcessSpawner.ChildProcessHandle) =>
  Stdio.make({
    args: Effect.succeed([]),
    stdin: handle.stdout,
    stdout: () =>
      Sink.mapInput(handle.stdin, (chunk: string | Uint8Array) =>
        typeof chunk === "string" ? encoder.encode(chunk) : chunk,
      ),
    stderr: () => Sink.drain,
  });

type ChildProcessTerminationHandle = Pick<
  ChildProcessSpawner.ChildProcessHandle,
  "exitCode" | "exitStatus" | "pid"
>;

export const makeTerminationError = (
  handle: ChildProcessTerminationHandle,
): Effect.Effect<AcpError.AcpError> =>
  Effect.matchEffect(handle.exitStatus, {
    onFailure: (cause) =>
      Effect.succeed(
        new AcpError.AcpTransportError({
          operation: "read-process-exit-status",
          pid: handle.pid,
          cause,
        }),
      ),
    onSuccess: (status) =>
      status._tag === "Exited"
        ? Effect.succeed(new AcpError.AcpProcessExitedError({ code: status.code, pid: handle.pid }))
        : // `exitCode` fails for a signal, and that failure is kept as the diagnostic cause.
          Effect.match(handle.exitCode, {
            onFailure: (cause) =>
              new AcpError.AcpProcessExitedError({
                signal: status.signal,
                pid: handle.pid,
                cause,
              }),
            onSuccess: () =>
              new AcpError.AcpProcessExitedError({ signal: status.signal, pid: handle.pid }),
          }),
  });
