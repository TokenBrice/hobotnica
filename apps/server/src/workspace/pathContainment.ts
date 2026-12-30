import type * as Path from "effect/Path";

/** Resolve candidate and root consistently before checking containment (inclusive of `root`). */
export const isWithinRoot = (path: Path.Path, candidate: string, root: string): boolean => {
  const relative = path.relative(root, candidate);
  return (
    relative === "" ||
    (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  );
};

/** Resolve candidate and root consistently before checking strict descendant containment. */
export const isStrictChildOfRoot = (path: Path.Path, candidate: string, root: string): boolean => {
  const relative = path.relative(root, candidate);
  return (
    relative !== "" &&
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
};
