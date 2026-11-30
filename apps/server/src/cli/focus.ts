import { CockpitFocusRequest, ThreadId } from "@hobotnica/contracts";
import { assertNotStockT3Home } from "@hobotnica/shared/devHome";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Argument, Command, GlobalFlag } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import packageJson from "../../package.json" with { type: "json" };
import * as ServerConfig from "../config.ts";
import {
  findLocalCockpitLauncher,
  launchLocalCockpitThread,
} from "../process/localCockpitLauncher.ts";
import * as LocalAuth from "../security/LocalAuth.ts";
import * as ServerSecretStore from "../security/ServerSecretStore.ts";
import { readLiveServerRuntimeState } from "../serverRuntimeState.ts";
import { authLocationFlags, resolveCliAuthConfig } from "./config.ts";
import { OpenServerNotRunningError, openCommand } from "./open.ts";
import { requireOwnerControlSocket } from "./runningServer.ts";

class FocusError extends Schema.TaggedError<FocusError>()("FocusError", {
  message: Schema.String,
}) {}

const encodeFocusRequest = Schema.encodeEffect(Schema.fromJsonString(CockpitFocusRequest));

const findPeerHelper = Effect.fn("Focus.findPeerHelper")(function* () {
  const env = yield* HostProcess.Environment;
  const home = yield* HostProcess.HomeDirectory;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const candidates =
    env.HOBOTNICA_FOCUS_PEER_BIN !== undefined
      ? [env.HOBOTNICA_FOCUS_PEER_BIN]
      : [
          path.resolve(import.meta.dirname, "../../desktop/target/release/hobotnica-focus-peer"),
          path.resolve(import.meta.dirname, "../../../desktop/target/release/hobotnica-focus-peer"),
          path.join(home, ".local/bin/hobotnica-focus-peer"),
        ];
  for (const candidate of candidates) {
    if (!path.isAbsolute(candidate)) continue;
    yield* assertNotStockT3Home(candidate);
    if (
      yield* fs.stat(candidate).pipe(
        Effect.map((stat) => stat.type === "File" && (stat.mode & 0o111) !== 0),
        Effect.orElseSucceed(() => false),
      )
    ) {
      return candidate;
    }
  }
  return yield* new FocusError({
    message:
      "The Linux focus peer helper is unavailable. Build the desktop binaries or reinstall Hobotnica.",
  });
});

const requestFocus = Effect.fn("Focus.request")(function* (input: {
  readonly helper: string;
  readonly socket: string;
  readonly pid: number;
  readonly port: number;
  readonly body: string;
}) {
  const unconfirmed = new FocusError({
    message:
      "The verified local control socket did not confirm focus. Check the current window before retrying.",
  });
  return yield* Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const child = yield* spawner.spawn(
      ChildProcess.make(input.helper, [input.socket, String(input.pid), String(input.port)], {
        stdin: "pipe",
        stderr: "ignore",
        killSignal: "SIGKILL",
      }),
    );
    let output = "";
    let sent = false;
    yield* child.stdout.pipe(
      Stream.runForEach((chunk) =>
        Effect.gen(function* () {
          if (output.length + chunk.length > 16) return yield* unconfirmed;
          output += new TextDecoder().decode(chunk);
          if (sent || !output.includes("\n")) return;
          if (output !== "ready\n") return yield* unconfirmed;
          const token = yield* LocalAuth.readOwnerToken();
          const secretRequest = new TextEncoder().encode(`${token}\n${input.body}`);
          yield* Stream.run(Stream.succeed(secretRequest), child.stdin);
          sent = true;
        }),
      ),
    );
    if (!sent || (yield* child.exitCode) !== 0) return yield* unconfirmed;
    if (output === "ready\n200\n") return 200;
    if (output === "ready\n202\n") return 202;
    if (output === "ready\n404\n") return 404;
    return yield* unconfirmed;
  }).pipe(
    Effect.scoped,
    Effect.timeout("5 seconds"),
    Effect.mapError(() => unconfirmed),
  );
});

export const makeFocusCommand = (name: "focus" | "open") =>
  Command.make(name, {
    ...authLocationFlags,
    threadId: Argument.String("threadId").pipe(Argument.withSchema(ThreadId)),
  }).pipe(
    Command.withDescription("Focus a thread in the local Cockpit, opening a window if needed."),
    Command.withHandler(({ threadId, baseDir, devUrl }) =>
      Effect.gen(function* () {
        const logLevel = yield* GlobalFlag.LogLevel;
        const config = yield* resolveCliAuthConfig({ baseDir, devUrl }, logLevel);
        if ((yield* HostProcess.Platform) !== "linux") {
          return yield* new FocusError({
            message: "The focus command requires Linux Unix peer credentials.",
          });
        }
        const runtime = yield* readLiveServerRuntimeState(config.serverRuntimeStatePath);
        if (Option.isNone(runtime))
          return yield* new OpenServerNotRunningError({ baseDir: config.baseDir });
        const socket = yield* requireOwnerControlSocket(
          runtime.value,
          config.serverRuntimeStatePath,
        );
        const helper = yield* findPeerHelper();
        const body = yield* encodeFocusRequest({ threadId });
        if (new TextEncoder().encode(body).length > 8 * 1024) {
          return yield* new FocusError({
            message: "The thread ID exceeds the focus request size limit.",
          });
        }
        const status = yield* requestFocus({
          helper,
          socket,
          pid: runtime.value.pid,
          port: runtime.value.port,
          body,
        }).pipe(
          Effect.provide(ServerSecretStore.layer.pipe(Layer.provide(ServerConfig.layer(config)))),
        );
        if (status === 404)
          return yield* new FocusError({ message: `Thread ${threadId} was not found.` });
        if (status === 200) return;

        const launcher = yield* findLocalCockpitLauncher();
        if (launcher !== null) {
          const runtimeDevUrl = runtime.value.devUrl ? new URL(runtime.value.devUrl) : undefined;
          yield* launchLocalCockpitThread(
            launcher,
            threadId,
            config.baseDir,
            runtimeDevUrl ?? new URL(runtime.value.origin),
            runtimeDevUrl,
          );
          return;
        }
        yield* Command.runWith(openCommand, { version: packageJson.version })([
          "--thread",
          threadId,
          ...(Option.isSome(baseDir) ? ["--base-dir", baseDir.value] : []),
          ...(Option.isSome(devUrl) ? ["--dev-url", devUrl.value.href] : []),
        ]);
      }),
    ),
  );
