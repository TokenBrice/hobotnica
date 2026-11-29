// @effect-diagnostics-next-line nodeBuiltinImport:off -- uses lstatSync/openSync(O_NOFOLLOW)/fstatSync to validate private 0600 token files without following symlinks.
import * as NodeFS from "node:fs";

import * as HostProcess from "@hobotnica/shared/HostProcess";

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
