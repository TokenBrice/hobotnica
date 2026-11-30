import { VcsProcessExitError } from "@hobotnica/contracts";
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
  const run = Effect.fn("managedGit.run")(function* (
    cwd: string,
    args: ReadonlyArray<string>,
    options: Omit<Parameters<Execute>[0], "operation" | "cwd" | "args"> = {},
  ) {
    const environment = { ...env, ...options.env };
    const [first] = args;
    const target = first?.startsWith("--git-dir=") ? [first] : [];
    const configArgs = [
      ...target,
      "config",
      "--null",
      "--name-only",
      "--get-regexp",
      "^hook\\..+\\.(command|event|enabled)$",
    ];
    const listed = yield* execute({
      operation,
      cwd,
      args: configArgs,
      env: environment,
      allowNonZeroExit: true,
      outputMode: "error",
    });
    if (
      listed.stdoutTruncated ||
      listed.stdoutInvalidUtf8 ||
      (listed.exitCode !== 0 && (listed.exitCode !== 1 || listed.stdout !== ""))
    ) {
      return yield* new VcsProcessExitError({
        operation,
        command: "git config",
        cwd,
        exitCode: listed.exitCode,
        detail: "Could not read the hooks in Git's configuration.",
      });
    }
    const hooks = new Set(
      listed.stdout.split("\0").flatMap((key) => {
        const match = /^hook\.(.+)\.(command|event|enabled)$/s.exec(key);
        return match === null ? [] : [match[1]!];
      }),
    );
    return yield* execute({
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
        ...[...hooks].flatMap((name) => ["-c", `hook.${name}.enabled=false`]),
        ...args,
      ],
      env: environment,
    });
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
