import type * as Path from "effect/Path";

/** Where No project threads keep their folders, whether or not this Hobotnica home allows them. */
export const scratchFolderRoot = (baseDir: string, path: Path.Path) =>
  path.resolve(baseDir, "scratch");
