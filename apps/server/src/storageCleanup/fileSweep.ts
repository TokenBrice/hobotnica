// @effect-diagnostics nodeBuiltinImport:off -- rmdir removes empty browser artifact folders without deleting concurrent captures
import * as NodeFSP from "node:fs/promises";
import type {
  ServerSettings,
  ServerSettingsError,
  StorageCleanupReportEntry,
} from "@hobotnica/contracts";
import { withLogRotationLock } from "@hobotnica/shared/logging";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";
import type { PlatformError } from "effect/PlatformError";
import * as Schema from "effect/Schema";

import { isBrowserArtifactThreadDirectoryName } from "../assets/browserArtifactPaths.ts";
import type * as Settings from "../serverSettings.ts";
import { cleanupFailureReason, DAY_MS } from "./policies.ts";

class ArtifactFolderRemoveError extends Schema.TaggedError<ArtifactFolderRemoveError>()(
  "ArtifactFolderRemoveError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not remove an empty browser artifact folder.";
  }
}

// Agents and log rotation delete files while a sweep walks them.
const unlessMissing = <A>(effect: Effect.Effect<A, PlatformError>) =>
  effect.pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(null)));

export function makeFileSweep(deps: {
  readonly browserArtifactsDir: string;
  readonly logsDir: string;
  readonly settingsService: Settings.ServerSettingsService["Service"];
  readonly fs: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly inside: (root: string, target: string) => boolean;
}) {
  const { browserArtifactsDir, logsDir, settingsService, fs, path, inside } = deps;

  const removeRotatedLog = Effect.fn("StorageCleanup.removeRotatedLog")(
    function* (target: string, expected: FileSystem.File.Info) {
      if (Option.isNone(expected.ino) || expected.ino.value === 0n) return false;
      if ((yield* fs.realPath(target)) !== target) return false;
      const current = yield* fs.lstat(target);
      if (
        current.type !== "File" ||
        current.dev !== expected.dev ||
        Option.getOrNull(current.ino) !== expected.ino.value ||
        Option.getOrNull(current.mtime)?.getTime() !== Option.getOrNull(expected.mtime)?.getTime()
      )
        return false;
      yield* fs.remove(target);
      return true;
    },
    Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(false)),
    Effect.uninterruptible,
    withLogRotationLock,
  );

  const cleanFiles = Effect.fn("StorageCleanup.cleanFiles")(function* (
    root: string,
    days: number | null,
    now: number,
    rotatedLogs: boolean,
    removed: { files: number; bytes: number },
  ) {
    if (days === null || !(yield* fs.exists(root))) return removed;
    // A symlinked parent (a linked T3 home) is fine; a symlinked folder is not.
    const realRoot = yield* fs.realPath(root);
    const realParent = yield* fs.realPath(path.dirname(root));
    if (realRoot !== path.join(realParent, path.basename(root))) return removed;
    const cutoff = now - days * DAY_MS;
    const modifiedBefore = (stat: FileSystem.File.Info) =>
      Option.exists(stat.mtime, (mtime) => mtime.getTime() < cutoff);
    const retentionChanged = settingsService.getSettings.pipe(
      Effect.map(
        ({ storageCleanup }) =>
          (rotatedLogs
            ? storageCleanup.logsAfterDays
            : storageCleanup.browserArtifactsAfterDays) !== days,
      ),
    );
    /** Returns false once the retention changed, which ends the whole scan. */
    const visit = Effect.fn("StorageCleanup.visitFiles")(function* (
      directory: string,
    ): Effect.fn.Return<boolean, PlatformError | ServerSettingsError> {
      for (const name of (yield* unlessMissing(fs.readDirectory(directory))) ?? []) {
        const target = path.join(directory, name);
        if (!inside(realRoot, target)) continue;
        const stat = yield* unlessMissing(fs.lstat(target));
        if (stat === null || stat.type === "SymbolicLink") continue;
        // For logs the canonical path is checked under the rotation lock.
        if (
          (!rotatedLogs || stat.type === "Directory") &&
          (yield* unlessMissing(fs.realPath(target))) !== target
        )
          continue;
        if (
          stat.type === "Directory" &&
          (rotatedLogs || (directory === realRoot && isBrowserArtifactThreadDirectoryName(name)))
        ) {
          const removedBefore = removed.files;
          if (!(yield* visit(target))) return false;
          // A new empty folder may be waiting for the capture it was just created for.
          if (rotatedLogs || (removed.files === removedBefore && !modifiedBefore(stat))) continue;
          if ((yield* unlessMissing(fs.readDirectory(target)))?.length !== 0) continue;
          if (yield* retentionChanged) return false;
          // Unlike a recursive remove, rmdir refuses a folder that gained a file meanwhile.
          yield* Effect.tryPromise({
            try: () => NodeFSP.rmdir(target),
            catch: (cause) => new ArtifactFolderRemoveError({ cause }),
          }).pipe(Effect.ignore({ log: true }));
        } else if (stat.type === "File" && (!rotatedLogs || /\.(?:log|ndjson)\.\d+$/.test(name))) {
          if (!modifiedBefore(stat)) continue;
          if (yield* retentionChanged) return false;
          const deleted = rotatedLogs
            ? yield* removeRotatedLog(target, stat)
            : (yield* unlessMissing(fs.remove(target).pipe(Effect.as(true)))) !== null;
          if (!deleted) continue;
          removed.files++;
          removed.bytes += Number(stat.size);
        }
      }
      return true;
    });
    yield* visit(realRoot);
    return removed;
  });

  const sweepFiles = Effect.fnUntraced(function* (
    settings: ServerSettings["storageCleanup"],
    now: number,
    entries: StorageCleanupReportEntry[],
  ) {
    for (const category of [
      {
        kind: "browser-artifacts" as const,
        root: browserArtifactsDir,
        days: settings.browserArtifactsAfterDays,
        label: "browser artifacts",
      },
      {
        kind: "logs" as const,
        root: logsDir,
        days: settings.logsAfterDays,
        label: "rotated logs",
      },
    ]) {
      if (category.days === null) continue;
      const removed = { files: 0, bytes: 0 };
      yield* cleanFiles(category.root, category.days, now, category.kind === "logs", removed).pipe(
        Effect.map(({ files, bytes }) =>
          entries.push({
            kind: category.kind,
            outcome: files > 0 ? "removed" : "kept",
            reason: files === 0 ? "No expired files" : `Removed ${files} ${category.label}`,
            path: null,
            projectPath: null,
            threadId: null,
            threadTitle: null,
            bytes: files > 0 ? bytes : null,
            files: files > 0 ? files : null,
          }),
        ),
        Effect.catch((error) =>
          Effect.gen(function* () {
            entries.push({
              kind: category.kind,
              outcome: "failed",
              reason: cleanupFailureReason(error),
              path: null,
              projectPath: null,
              threadId: null,
              threadTitle: null,
              bytes: removed.files > 0 ? removed.bytes : null,
              files: removed.files > 0 ? removed.files : null,
            });
            yield* Effect.logWarning("storage file cleanup failed", { kind: category.kind, error });
          }),
        ),
      );
    }
  });

  return { sweepFiles };
}
