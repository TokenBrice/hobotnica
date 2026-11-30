import { assertNotStockT3Home } from "@hobotnica/shared/devHome";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

export const findLocalCockpitLauncher = Effect.fn("LocalCockpitLauncher.find")(function* () {
  const env = yield* HostProcess.Environment;
  const home = yield* HostProcess.HomeDirectory;
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const launcher = env.HOBOTNICA_OPEN_BIN ?? path.join(home, ".local/bin/hobotnica-open");
  if (!path.isAbsolute(launcher)) return null;
  yield* assertNotStockT3Home(launcher);
  return yield* fs.stat(launcher).pipe(
    Effect.map((stat) => (stat.type === "File" && (stat.mode & 0o111) !== 0 ? launcher : null)),
    Effect.orElseSucceed(() => null),
  );
});

export const launchLocalCockpitThread = Effect.fn("LocalCockpitLauncher.launchThread")(function* (
  launcher: string,
  threadId: string,
  baseDir: string,
  origin: URL,
  devUrl?: URL,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const args = ["--thread", threadId];
  if (devUrl) args.push("--dev-url", devUrl.href);
  yield* spawner
    .spawn(
      ChildProcess.make(launcher, args, {
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
        env: {
          HOBOTNICA_HOME: baseDir,
          HOBOTNICA_HOST: origin.hostname,
          HOBOTNICA_PORT: origin.port || (origin.protocol === "https:" ? "443" : "80"),
          HOBOTNICA_URL: origin.origin,
        },
        extendEnv: true,
      }),
    )
    .pipe(
      Effect.flatMap((handle) => handle.unref),
      Effect.asVoid,
      Effect.scoped,
    );
});
