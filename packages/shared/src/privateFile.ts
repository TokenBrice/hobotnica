// @effect-diagnostics nodeBuiltinImport:off -- Effect FileSystem does not expose O_NOFOLLOW, descriptor chmod, or directory fsync.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Path from "effect/Path";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as HostProcess from "./HostProcess.ts";

export class PrivatePathError extends Schema.TaggedError<PrivatePathError>()("PrivatePathError", {
  path: Schema.String,
  operation: Schema.Literals(["directory", "write"]),
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Could not prepare private ${this.operation === "directory" ? "directory" : "file"} ${this.path}.`;
  }
}

export const ensurePrivateDirectory = Effect.fn("PrivateFile.ensureDirectory")(function* (
  directoryPath: string,
  uid: number | undefined,
) {
  const path = yield* Path.Path;
  return yield* Effect.tryPromise({
    try: async () => {
      const parent = path.dirname(directoryPath);
      await NodeFS.promises.mkdir(parent, { recursive: true, mode: 0o700 });
      const target = path.join(
        await NodeFS.promises.realpath(parent),
        path.basename(directoryPath),
      );
      if (target === path.parse(target).root)
        throw new Error("Cannot privatize a filesystem root.");
      await NodeFS.promises.mkdir(target, { mode: 0o700 }).catch((cause: NodeJS.ErrnoException) => {
        if (cause.code !== "EEXIST") throw cause;
      });
      const entry = await NodeFS.promises.lstat(target);
      if (!entry.isDirectory() || (uid !== undefined && entry.uid !== uid)) {
        throw new Error("Expected an owned directory without a symlink.");
      }
      const directory = await NodeFS.promises.open(
        target,
        NodeFS.constants.O_RDONLY | NodeFS.constants.O_DIRECTORY | NodeFS.constants.O_NOFOLLOW,
      );
      try {
        const stat = await directory.stat();
        if (stat.dev !== entry.dev || stat.ino !== entry.ino) throw new Error("Directory changed.");
        if ((stat.mode & 0o7777) !== 0o700) await directory.chmod(0o700);
      } finally {
        await directory.close();
      }
      return target;
    },
    catch: (cause) => new PrivatePathError({ path: directoryPath, operation: "directory", cause }),
  });
}, Effect.uninterruptible);

const IGNORED_DIR_SYNC_CODES = new Set(["EACCES", "EINVAL", "ENOTSUP", "ENOSYS"]);

async function syncParentDirectory(filePath: string): Promise<void> {
  let directory: NodeFS.promises.FileHandle;
  try {
    directory = await NodeFS.promises.open(
      NodePath.dirname(filePath),
      NodeFS.constants.O_RDONLY | NodeFS.constants.O_DIRECTORY,
    );
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException | undefined)?.code;
    if (code !== undefined && IGNORED_DIR_SYNC_CODES.has(code)) return;
    throw cause;
  }
  try {
    await directory.sync();
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException | undefined)?.code;
    if (code !== undefined && IGNORED_DIR_SYNC_CODES.has(code)) return;
    throw cause;
  } finally {
    await directory.close();
  }
}

export const writePrivateFileAtomically = Effect.fn("PrivateFile.writeAtomically")(function* (
  path: string,
  contents: string | Uint8Array,
  options?: {
    readonly platform?: NodeJS.Platform;
    readonly sync?: boolean;
  },
) {
  const random = yield* SecureRandom.SecureRandom;
  const temp = `${path}.${yield* random.uuidV4().pipe(Effect.orDie)}.tmp`;
  const platform = options?.platform ?? (yield* HostProcess.Platform);
  yield* Effect.tryPromise({
    try: async () => {
      const file = await NodeFS.promises.open(
        temp,
        NodeFS.constants.O_WRONLY |
          NodeFS.constants.O_CREAT |
          NodeFS.constants.O_EXCL |
          (NodeFS.constants.O_NOFOLLOW ?? 0),
        0o600,
      );
      try {
        try {
          if (platform !== "win32") {
            await file.chmod(0o600);
          }
          await file.writeFile(contents);
          if (options?.sync === true) {
            await file.sync();
          }
        } finally {
          await file.close();
        }
        const destination = await NodeFS.promises
          .lstat(path)
          .catch((cause: NodeJS.ErrnoException) => {
            if (cause.code !== "ENOENT") throw cause;
          });
        if (destination !== undefined && !destination.isFile()) {
          throw new Error("Expected a regular destination file without a symlink.");
        }
        await NodeFS.promises.rename(temp, path);
        if (options?.sync === true && platform !== "win32") {
          await syncParentDirectory(path);
        }
      } finally {
        await NodeFS.promises.unlink(temp).catch(() => undefined);
      }
    },
    catch: (cause) => new PrivatePathError({ path, operation: "write", cause }),
  });
}, Effect.uninterruptible);
