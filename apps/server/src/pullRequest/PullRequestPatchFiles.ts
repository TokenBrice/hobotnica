import type { PullRequestOmittedFileStat } from "@hobotnica/contracts";
import { parseDiffFilePaths } from "@hobotnica/source-control-core/server/diffFileRevisions";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";

const MAX_AGE_MS = Duration.toMillis(Duration.days(1));
const PATCH_NAME = /^[a-f0-9]{64}\.patch$/;
// Cleanup must not remove a patch between refreshing its lifetime and returning the path.
const withPatchLock = Semaphore.makeUnsafe(1).withPermits(1);

export const makePatchFiles = Effect.fnUntraced(function* (stateDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = path.join(stateDir, "pull-request-diffs");

  const save = Effect.fn("PullRequestPatchFiles.save")(
    function* (digest: string, bytes: Uint8Array) {
      const name = `${digest}.patch`;
      if (!PATCH_NAME.test(name)) return undefined;
      yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 });
      if ((yield* fs.lstat(directory)).type !== "Directory") return undefined;
      const file = path.join(directory, name);
      const held = yield* fs
        .lstat(file)
        .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(null)));
      if (held !== null && held.type !== "File") return undefined;
      const now = (yield* Clock.currentTimeMillis) / 1000;
      if (
        held !== null &&
        Number(held.size) === bytes.length &&
        (held.mode & 0o077) === 0 &&
        Buffer.compare(yield* fs.readFile(file), bytes) === 0
      ) {
        yield* fs.utimes(file, now, now);
        return file;
      }
      const temp = yield* fs.makeTempFileScoped({ directory });
      yield* fs.chmod(temp, 0o600);
      yield* fs.writeFile(temp, bytes);
      yield* fs.utimes(temp, now, now);
      yield* fs.rename(temp, file);
      return file;
    },
    Effect.scoped,
    withPatchLock,
  );

  const cleanup = Effect.fn("PullRequestPatchFiles.cleanup")(function* (now: number) {
    if (!(yield* fs.exists(directory)) || (yield* fs.lstat(directory)).type !== "Directory") return;
    for (const name of yield* fs.readDirectory(directory)) {
      if (!PATCH_NAME.test(name)) continue;
      const file = path.join(directory, name);
      yield* fs.lstat(file).pipe(
        Effect.flatMap(({ type, mtime }) =>
          type === "File" && Option.isSome(mtime) && mtime.value.getTime() <= now - MAX_AGE_MS
            ? fs.remove(file)
            : Effect.void,
        ),
        withPatchLock,
        Effect.ignore({ log: true }),
      );
    }
  });
  return { save, cleanup };
});

/** Count hunk lines only. GitHub may include a header for a file whose hunks it withheld. */
export function patchFiles(patch: string, omitted: ReadonlyArray<PullRequestOmittedFileStat> = []) {
  const lines = new Map<string, string>();
  const remaining = new Map(omitted.map((stat) => [stat.path, stat]));
  const omittedLine = (stat: PullRequestOmittedFileStat, path = stat.path) =>
    `+${stat.additions} -${stat.deletions}\t${path} (not in the patch)`;
  for (const section of patch.split(/^(?=diff --git )/m)) {
    const hunks = section.search(/^@@ /m);
    const [file] = parseDiffFilePaths(hunks === -1 ? section : section.slice(0, hunks));
    if (file === undefined) continue;
    const { oldPath, newPath } = file;
    const path = newPath ?? oldPath;
    if (path === null) continue;
    const name = oldPath !== null && oldPath !== path ? `${oldPath} => ${path}` : path;
    const stat = remaining.get(path);
    remaining.delete(path);
    if (hunks === -1 && stat !== undefined) {
      lines.set(path, omittedLine(stat, name));
      continue;
    }
    const body = hunks === -1 ? "" : section.slice(hunks);
    const counts =
      hunks === -1 && /^(?:Binary files |GIT binary patch)/m.test(section)
        ? "- -"
        : `+${body.match(/^\+/gm)?.length ?? 0} -${body.match(/^-/gm)?.length ?? 0}`;
    lines.set(path, `${counts}\t${name}`);
  }
  for (const stat of remaining.values()) lines.set(stat.path, omittedLine(stat));
  return [...lines.values()];
}
