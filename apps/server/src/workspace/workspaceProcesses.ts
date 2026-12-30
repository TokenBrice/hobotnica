import { TaskFolderError } from "@hobotnica/contracts";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";

import { isWithinRoot } from "./pathContainment.ts";

export const failureDetail = (cause: unknown) =>
  typeof cause === "object" &&
  cause !== null &&
  "detail" in cause &&
  typeof cause.detail === "string"
    ? cause.detail
    : cause instanceof Error
      ? cause.message
      : String(cause);

export const makeCheckWorkspaceProcesses = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const hostPlatform = yield* HostProcess.Platform;
  const refuse = (detail: string) => new TaskFolderError({ operation: "remove", detail });
  const processInspectionFailed = (cause: unknown) =>
    new TaskFolderError({
      operation: "remove",
      detail: `Could not verify process quiescence: ${failureDetail(cause)}`,
      cause,
    });
  const skipUnavailable = <A>(effect: Effect.Effect<A, PlatformError.PlatformError>) =>
    effect.pipe(
      Effect.asSome,
      Effect.catchIf(
        (error) =>
          error.reason._tag === "NotFound" ||
          error.reason._tag === "PermissionDenied" ||
          (typeof error.reason.cause === "object" &&
            error.reason.cause !== null &&
            "code" in error.reason.cause &&
            error.reason.cause.code === "ESRCH"),
        () => Effect.succeedNone,
      ),
      Effect.mapError(processInspectionFailed),
    );
  return Effect.fn("TaskFolders.checkWorkspaceProcesses")(function* (canonicalRoot: string) {
    if (hostPlatform !== "linux")
      return yield* refuse("Process quiescence verification is unavailable on this platform.");
    const uid = yield* HostProcess.UserId;
    if (uid === undefined)
      return yield* refuse("Could not verify process quiescence: own UID is unavailable.");
    const pids = yield* fileSystem
      .readDirectory("/proc")
      .pipe(Effect.mapError(processInspectionFailed));
    yield* Effect.forEach(
      pids,
      Effect.fnUntraced(function* (pid: string) {
        if (!/^\d+$/u.test(pid)) return;
        const proc = path.join("/proc", pid);
        const info = yield* skipUnavailable(fileSystem.stat(proc));
        if (Option.isNone(info)) return;
        if (Option.isNone(info.value.uid))
          return yield* refuse("Could not verify process quiescence: process UID is unavailable.");
        if (info.value.uid.value !== uid) return;
        const cwd = yield* skipUnavailable(fileSystem.readLink(path.join(proc, "cwd")));
        if (
          Option.isSome(cwd) &&
          isWithinRoot(path, cwd.value.replace(/ \(deleted\)$/u, ""), canonicalRoot)
        ) {
          const comm = (yield* fileSystem
            .readFileString(path.join(proc, "comm"))
            .pipe(Effect.orElseSucceed(() => "")))
            .replace(/\s+/gu, " ")
            .trim()
            .slice(0, 32);
          return yield* refuse(
            `A process or terminal is still in the workspace: pid ${pid}${comm === "" ? "" : ` (${comm})`}.`,
          );
        }
      }),
      { concurrency: 16, discard: true },
    );
  });
});
