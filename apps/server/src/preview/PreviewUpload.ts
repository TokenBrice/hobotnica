import { PROVIDER_SEND_TURN_MAX_FILE_BYTES, type ThreadId } from "@hobotnica/contracts";
import { assertNotStockT3Home } from "@hobotnica/shared/devHome";
import { isNetworkPath } from "@hobotnica/shared/path";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Mime from "effect/http/Mime";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import {
  mediaFileRevision,
  openMediaFile,
  readMediaFileBytes,
  statMediaFile,
} from "../assets/MediaFile.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import { ProjectService } from "../project/ProjectService.ts";
import { makeIsServerInternalPath } from "../security/serverInternalPaths.ts";
import { isWithinRoot } from "../workspace/KnownWorkspaces.ts";
import { makeManagedWorktreeFileExclusion } from "../worktreesDirectory.ts";
import { ServerBrowserOperationError } from "./ServerBrowserPage.ts";

const uploadDenied = () =>
  new ServerBrowserOperationError({
    tag: "PreviewAutomationExecutionError",
    message:
      "Upload requires regular, single-link files under 50 MiB total. Below full access, use files in your checkout. Server state and stock T3 files are forbidden.",
  });

export const readPreviewUploads = Effect.fn("PreviewUpload.read")(function* (
  threadId: ThreadId,
  paths: ReadonlyArray<string>,
) {
  if (paths.length === 0) return [];
  const threads = yield* ThreadManagementService;
  const caller = yield* threads.getThreadShell(threadId);
  if (!caller || caller.deletedAt !== null || caller.archivedAt !== null)
    return yield* uploadDenied();
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const internal = yield* makeIsServerInternalPath;
  const checkout = yield* Effect.gen(function* () {
    if (caller.runtimeMode === "full-access") return null;
    let named = caller.worktreePath;
    if (named === null) {
      const projects = yield* ProjectService;
      const project = yield* projects.getById(caller.projectId);
      if (Option.isNone(project)) return yield* uploadDenied();
      named = project.value.workspaceRoot;
    }
    if (!path.isAbsolute(named)) return yield* uploadDenied();
    const root = yield* fs.realPath(named);
    const excludesWorktree = yield* Effect.flatten(makeManagedWorktreeFileExclusion);
    return { named, root, excludesWorktree };
  });

  // Playwright rejects in-memory payloads at 50 MiB across the entire selection.
  let remaining = PROVIDER_SEND_TURN_MAX_FILE_BYTES;
  return yield* Effect.forEach(
    paths,
    Effect.fnUntraced(function* (requested) {
      if (!path.isAbsolute(requested) || isNetworkPath(requested) || requested.includes("\0"))
        return yield* uploadDenied();
      const named = path.resolve(requested);
      const name = path.basename(named);
      if (name.length > 255 || name.trim() !== name || /[\p{Cc}\\]/u.test(name))
        return yield* uploadDenied();
      const canonical = yield* assertNotStockT3Home(named);
      const real = yield* fs.realPath(named);
      if (real !== canonical || (yield* internal(real))) return yield* uploadDenied();
      if (
        checkout &&
        (!(isWithinRoot(path, named, checkout.named) || isWithinRoot(path, named, checkout.root)) ||
          !isWithinRoot(path, real, checkout.root) ||
          checkout.excludesWorktree(real, checkout.root))
      )
        return yield* uploadDenied();

      // A hard link can alias a forbidden file even for a full-access caller.
      const file = yield* openMediaFile(real, undefined, true);
      if (!file || file.info.size < 0n || file.info.size >= BigInt(remaining))
        return yield* uploadDenied();
      const size = Number(file.info.size);
      remaining -= size;
      const bytes = yield* readMediaFileBytes(real, file, size);
      const after = yield* statMediaFile(real, file);
      if (
        bytes.length !== size ||
        after.nlink !== 1n ||
        mediaFileRevision(after) !== mediaFileRevision(file.info)
      )
        return yield* uploadDenied();
      return {
        name,
        mimeType: Option.getOrElse(Mime.getType(name), () => "application/octet-stream"),
        buffer: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength),
      };
    }, Effect.scoped),
  );
}, Effect.mapError(uploadDenied));
