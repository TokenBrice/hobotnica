import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Result from "effect/Result";
import * as HostProcess from "./HostProcess.ts";
import { resolveSymlinkTarget } from "./symlink.ts";

/** Windows open-file locks block renames; the same codes can mean permanent denial, so bound retries. */
const isWindowsRenameLock = (error: PlatformError.PlatformError) => {
  const code = (error.reason.cause as NodeJS.ErrnoException | undefined)?.code;
  return code === "EBUSY" || code === "EPERM" || code === "EACCES";
};

// Bound denial delays to about two seconds because settings saves hold their write lock.
const LOCKED_RENAME_RETRIES = 20;
const LOCKED_RENAME_RETRY_DELAY = "100 millis";

// Saves keep the replaced file's mode and create new files owner-only; chmod, since the umask narrows an open mode.
const replacedMode = (fs: FileSystem.FileSystem, targetPath: string) =>
  fs.stat(targetPath).pipe(
    Effect.map((info) => info.mode & 0o777),
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeed(0o600),
    ),
  );

const isUnsupportedSync = (error: PlatformError.PlatformError) => {
  const code = (error.reason.cause as NodeJS.ErrnoException | undefined)?.code;
  return code === "EINVAL" || code === "ENOTSUP" || code === "ENOSYS";
};

/** Resolves symlink targets before renaming so writes preserve the link. */
export const writeFileStringAtomically = <E = never, R = never>(input: {
  readonly filePath: string;
  readonly contents: string;
  /** Called on the resolved target after the temporary file closes and before each rename attempt. */
  readonly beforeRename?: (resolvedTarget: string) => Effect.Effect<void, E, R>;
  /** Called after rename, before directory sync, with the original file identity when available. */
  readonly onCommit?: (info: FileSystem.File.Info | undefined) => void;
}) =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const platform = yield* HostProcess.Platform;
      const targetPath = yield* resolveSymlinkTarget(input.filePath);
      const targetDirectory = path.dirname(targetPath);

      yield* fs.makeDirectory(targetDirectory, { recursive: true });
      // Cleanup failure must not fail a write that already landed.
      const tempDirectory = yield* Effect.acquireRelease(
        fs.makeTempDirectory({
          directory: targetDirectory,
          prefix: "hobotnica-write-",
        }),
        (directory) => fs.remove(directory, { recursive: true }).pipe(Effect.ignore({ log: true })),
      );
      const tempPath = path.join(tempDirectory, "contents.tmp");

      // One write-only handle: a reopen fails when the umask or the chmod drops access.
      // Without the sync, a crash soon after the rename can leave the target empty.
      // Closed before the rename, which Windows refuses for open files.
      const info = yield* Effect.scoped(
        Effect.gen(function* () {
          const file = yield* fs.open(tempPath, { flag: "w" });
          yield* file.writeAll(new TextEncoder().encode(input.contents));
          if (platform !== "win32") {
            yield* fs.chmod(tempPath, yield* replacedMode(fs, targetPath));
          }
          yield* file.sync;
          // A stat of the destination after rename can observe someone else's replacement.
          if (input.onCommit) return yield* file.stat.pipe(Effect.orElseSucceed(() => undefined));
          return undefined;
        }),
      );
      const runBeforeRename: Effect.Effect<void, E, R> = input.beforeRename
        ? input.beforeRename(targetPath)
        : Effect.void;
      const rename = fs
        .rename(tempPath, targetPath)
        .pipe(Effect.tap(() => Effect.sync(() => input.onCommit?.(info))));
      if (platform !== "win32") {
        yield* runBeforeRename;
        yield* rename;
        // Persists the rename. A directory without read access cannot be opened to sync, and
        // replacing in one needs only write and search access, so that save stands.
        return yield* fs.open(targetDirectory, { flag: "r" }).pipe(
          Effect.flatMap((directory) => directory.sync),
          Effect.scoped,
          Effect.catchIf(
            (error) => error.reason._tag === "PermissionDenied" || isUnsupportedSync(error),
            (error) => Effect.logWarning(error),
          ),
        );
      }

      // Stop retrying if another save changes the target; read-only targets also return permanent EPERM.
      const targetVersion = fs.stat(targetPath).pipe(
        Effect.map((info) => ({
          id: `${Option.getOrUndefined(info.ino)}:${info.size}:${Option.getOrUndefined(info.mtime)?.getTime()}`,
          readOnly: (info.mode & 0o200) === 0,
        })),
        Effect.catchIf(
          (error) => error.reason._tag === "NotFound",
          () => Effect.succeed({ id: "missing", readOnly: false }),
        ),
        Effect.option,
      );
      const before = yield* targetVersion;
      yield* runBeforeRename;
      const firstAttempt = yield* Effect.result(rename);
      if (Result.isSuccess(firstAttempt)) return;
      const lockError = firstAttempt.failure;
      if (!isWindowsRenameLock(lockError) || Option.isNone(before) || before.value.readOnly) {
        return yield* lockError;
      }
      for (let retry = 0; retry < LOCKED_RENAME_RETRIES; retry += 1) {
        yield* Effect.sleep(LOCKED_RENAME_RETRY_DELAY);
        const current = yield* targetVersion;
        yield* runBeforeRename;
        if (Option.isNone(current) || current.value.id !== before.value.id) break;
        const attempt = yield* Effect.result(rename);
        if (Result.isSuccess(attempt)) return;
        if (!isWindowsRenameLock(attempt.failure)) return yield* attempt.failure;
      }
      return yield* lockError;
    }),
  );
