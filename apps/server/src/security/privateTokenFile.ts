// @effect-diagnostics-next-line nodeBuiltinImport:off -- uses lstatSync/openSync(O_NOFOLLOW)/fstatSync to validate private 0600 token files without following symlinks.
import * as NodeFS from "node:fs";

import { assertNotStockT3Home } from "@hobotnica/shared/devHome";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";

const MAX_TOKEN_FILE_BYTES = 4096;

type PrivateTokenFileInspection =
  | { readonly status: "valid"; readonly token: string }
  | { readonly status: "missing" }
  | { readonly status: "unsafe"; readonly reason: string };

export function inspectPrivateTokenFile(
  tokenPath: string,
  options: {
    readonly platform: NodeJS.Platform;
    readonly uid: number | undefined;
  },
): PrivateTokenFileInspection {
  let lstat: NodeFS.Stats;
  try {
    lstat = NodeFS.lstatSync(tokenPath);
  } catch (error: unknown) {
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      (error as { readonly code?: unknown }).code === "ENOENT"
    ) {
      return { status: "missing" };
    }
    return {
      status: "unsafe",
      reason: error instanceof Error ? error.message : String(error),
    };
  }

  if (lstat.isSymbolicLink()) {
    return { status: "unsafe", reason: "token path must not be a symlink" };
  }
  if (!lstat.isFile()) {
    return { status: "unsafe", reason: "token path must be a regular file" };
  }
  if (options.platform !== "win32") {
    if ((lstat.mode & 0o777) !== 0o600) {
      return { status: "unsafe", reason: "token file permissions must be 0600" };
    }
    if (options.uid !== undefined && lstat.uid !== options.uid) {
      return { status: "unsafe", reason: "token file must be owned by the current user" };
    }
  }
  if (lstat.size <= 0 || lstat.size > MAX_TOKEN_FILE_BYTES) {
    return {
      status: "unsafe",
      reason: `token file size must be between 1 and ${MAX_TOKEN_FILE_BYTES} bytes`,
    };
  }

  const openFlags =
    NodeFS.constants.O_RDONLY |
    (NodeFS.constants.O_NOFOLLOW ?? 0) |
    (NodeFS.constants.O_NONBLOCK ?? 0);
  let fd: number | undefined;
  try {
    fd = NodeFS.openSync(tokenPath, openFlags);
    const fdStat = NodeFS.fstatSync(fd);
    if (!fdStat.isFile()) {
      return { status: "unsafe", reason: "token path must be a regular file" };
    }
    if (options.platform !== "win32") {
      if ((fdStat.mode & 0o777) !== 0o600) {
        return { status: "unsafe", reason: "token file permissions must be 0600" };
      }
      if (options.uid !== undefined && fdStat.uid !== options.uid) {
        return { status: "unsafe", reason: "token file must be owned by the current user" };
      }
    }
    if (fdStat.size <= 0 || fdStat.size > MAX_TOKEN_FILE_BYTES) {
      return {
        status: "unsafe",
        reason: `token file size must be between 1 and ${MAX_TOKEN_FILE_BYTES} bytes`,
      };
    }
    const bytes = Buffer.alloc(MAX_TOKEN_FILE_BYTES + 1);
    let length = 0;
    while (length < bytes.length) {
      const read = NodeFS.readSync(fd, bytes, length, bytes.length - length, null);
      if (read === 0) break;
      length += read;
    }
    if (length > MAX_TOKEN_FILE_BYTES) {
      return { status: "unsafe", reason: "token file exceeds the size limit" };
    }
    const token = bytes.toString("utf8", 0, length).trim();
    if (token.length === 0) {
      return { status: "unsafe", reason: "token file must not be empty" };
    }
    return { status: "valid", token };
  } catch (error: unknown) {
    return {
      status: "unsafe",
      reason: error instanceof Error ? error.message : String(error),
    };
  } finally {
    if (fd !== undefined) {
      try {
        NodeFS.closeSync(fd);
      } catch {
        // Ignore close failure on already-failed descriptor.
      }
    }
  }
}

export function readValidatedPrivateTokenFile(
  tokenPath: string,
  options?: {
    readonly platform?: NodeJS.Platform;
    readonly uid?: number | undefined;
  },
): string | null {
  const inspection = inspectPrivateTokenFile(tokenPath, {
    platform: options?.platform ?? HostProcess.Platform.defaultValue(),
    uid: options && "uid" in options ? options.uid : HostProcess.UserId.defaultValue(),
  });
  return inspection.status === "valid" ? inspection.token : null;
}

export const ensurePrivateTokenDirectory = Effect.fn(
  "PrivateTokenFile.ensurePrivateTokenDirectory",
)(function* (
  tokenPath: string,
  options?: {
    readonly tightenDirectory?: string | undefined;
  },
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* assertNotStockT3Home(tokenPath).pipe(Effect.orDie);
  const dir = path.dirname(tokenPath);
  const dirExisted = yield* fs.exists(dir).pipe(Effect.orElseSucceed(() => false));
  yield* fs.makeDirectory(dir, { recursive: true, mode: 0o700 });
  if (
    !dirExisted ||
    (options?.tightenDirectory !== undefined &&
      path.resolve(dir) === path.resolve(options.tightenDirectory))
  ) {
    yield* fs.chmod(dir, 0o700).pipe(Effect.ignore);
  }
});

const isAlreadyExistsError = (error: PlatformError.PlatformError): boolean =>
  error.reason._tag === "AlreadyExists" ||
  ("cause" in error.reason &&
    typeof error.reason.cause === "object" &&
    error.reason.cause !== null &&
    "code" in error.reason.cause &&
    (error.reason.cause as { readonly code?: unknown }).code === "EEXIST");

/**
 * Atomically create a 0600 private token file without overwriting an existing file (`wx` + `link`).
 * If another process creates a valid token concurrently (`AlreadyExists`), adopt and return it.
 */
export const createPrivateTokenFile = Effect.fn("PrivateTokenFile.createPrivateTokenFile")(
  function* (
    tokenPath: string,
    token: string,
    options?: {
      readonly tightenDirectory?: string | undefined;
    },
  ) {
    const fs = yield* FileSystem.FileSystem;
    const random = yield* SecureRandom.SecureRandom;
    const platform = yield* HostProcess.Platform;
    const uid = yield* HostProcess.UserId;
    yield* ensurePrivateTokenDirectory(tokenPath, options);
    const tempPath = `${tokenPath}.${yield* random.uuidV4().pipe(Effect.orDie)}.tmp`;
    return yield* fs.writeFileString(tempPath, `${token}\n`, { flag: "wx", mode: 0o600 }).pipe(
      Effect.andThen(fs.chmod(tempPath, 0o600)),
      Effect.andThen(
        fs.link(tempPath, tokenPath).pipe(
          Effect.as(token),
          Effect.catchIf(isAlreadyExistsError, (error) =>
            Effect.sync(() => inspectPrivateTokenFile(tokenPath, { platform, uid })).pipe(
              Effect.flatMap((inspection) =>
                inspection.status === "valid"
                  ? Effect.succeed(inspection.token)
                  : Effect.fail(error),
              ),
            ),
          ),
        ),
      ),
      Effect.ensuring(fs.remove(tempPath, { force: true }).pipe(Effect.ignore)),
    );
  },
);
