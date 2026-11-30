import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as Effect from "effect/Effect";

import type { VcsDriver } from "./VcsDriver.ts";

type Execute = VcsDriver["Service"]["execute"];

export const makeManagedGit = Effect.fn("makeManagedGit")(function* <E>(
  execute: (input: Parameters<Execute>[0]) => Effect.Effect<Effect.Success<ReturnType<Execute>>, E>,
  operation: string,
  allowLocalTransport = false,
) {
  const hostEnv = yield* HostProcess.Environment;
  const env = {
    ...Object.fromEntries(
      Object.keys(hostEnv)
        .filter((key) => /^GIT_/i.test(key))
        .map((key) => [key, undefined]),
    ),
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_NO_LAZY_FETCH: "1",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_ALLOW_PROTOCOL: allowLocalTransport ? "file" : "",
    GIT_TERMINAL_PROMPT: "0",
  };
  const run = (
    cwd: string,
    args: ReadonlyArray<string>,
    options: Omit<Parameters<Execute>[0], "operation" | "cwd" | "args"> = {},
  ) =>
    execute({
      ...options,
      operation,
      cwd,
      args: [
        "-c",
        "core.fsmonitor=false",
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "submodule.recurse=false",
        "-c",
        "core.untrackedCache=false",
        ...args,
      ],
      env: { ...env, ...options.env },
    });
  const config = Effect.fn("managedGit.config")(function* (
    cwd: string,
    args: ReadonlyArray<string>,
  ) {
    const read = { outputMode: "error" as const };
    const result = yield* run(cwd, ["config", "--null", ...args], {
      ...read,
      allowNonZeroExit: true,
    });
    if (result.exitCode > 1) return (yield* run(cwd, ["config", "--null", ...args], read)).stdout;
    return result.stdout;
  });
  const disableFilters = (cwd: string) =>
    config(cwd, ["--name-only", "--get-regexp", "^filter\\."]).pipe(
      Effect.map((keys) =>
        [...new Set(keys.split("\0").filter(Boolean))].flatMap((key) => ["-c", key + "="]),
      ),
    );
  return { run, hostEnv, config, disableFilters };
});
