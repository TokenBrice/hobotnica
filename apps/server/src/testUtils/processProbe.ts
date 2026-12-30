// @effect-diagnostics nodeBuiltinImport:off -- a socket observes fixture processes after their parent exits.
import * as NodeNet from "node:net";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

const killIfRunning = (pid: number) => {
  try {
    process.kill(pid, "SIGKILL");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
};

export const makeProcessProbe = Effect.gen(function* () {
  const started = yield* Deferred.make<number>();
  const exited = yield* Deferred.make<void>();
  // An open socket means the process that reported its PID over it is still alive.
  const sockets = new Map<NodeNet.Socket, number | undefined>();
  const server = NodeNet.createServer((socket) => {
    sockets.set(socket, undefined);
    let output = "";
    socket.on("data", (chunk) => {
      output += chunk.toString();
      if (output.includes("\n")) {
        const pid = Number(output.trim());
        if (Number.isSafeInteger(pid) && pid > 0) {
          sockets.set(socket, pid);
          Deferred.doneUnsafe(started, Effect.succeed(pid));
        }
      }
    });
    // A killed process resets the connection; "close" follows and reports the exit.
    socket.on("error", () => {});
    socket.on("close", () => {
      sockets.delete(socket);
      Deferred.doneUnsafe(exited, Effect.void);
    });
  });
  yield* Effect.acquireRelease(
    Effect.callback<void, Error>((resume) => {
      server.once("error", (error) => resume(Effect.fail(error)));
      server.listen(0, "127.0.0.1", () => resume(Effect.void));
    }),
    () =>
      Effect.sync(() => {
        for (const [socket, pid] of sockets) {
          // Only a PID reported by this fixture is eligible for cleanup.
          if (pid !== undefined) killIfRunning(pid);
          socket.destroy();
        }
        server.close();
      }),
  );
  const address = server.address();
  if (address === null || typeof address === "string") {
    return yield* Effect.die("Missing process probe port");
  }
  return {
    port: address.port,
    started: Deferred.await(started).pipe(Effect.timeout("4 seconds"), TestClock.withLive),
    exited: Deferred.await(exited).pipe(Effect.timeout("4 seconds"), TestClock.withLive),
  };
});

/** The process also ends itself with the probe, in case the scope closes before its PID arrives. */
export const processProbeSource = (port: number) => `
  const { createConnection } = await import("node:net");
  const probe = createConnection(${port}, "127.0.0.1", () => {
    probe.write(process.pid + "\\n");
  });
  probe.on("error", () => {});
  probe.on("close", () => process.kill(process.pid, "SIGKILL"));
`;
