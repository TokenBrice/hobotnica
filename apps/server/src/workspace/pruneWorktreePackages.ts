import { assertNotStockT3Home } from "@hobotnica/shared/devHome";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { removeEmptyDirectory } from "../vcs/removeEmptyDirectory.ts";
import { isWithinRoot } from "./pathContainment.ts";
import { tryWorkspaceCleanupReservation, tryWorkspaceLeases } from "./workspaceLease.ts";
import { makeCheckWorkspaceProcesses } from "./workspaceProcesses.ts";

// Small installs and hardlinks to a shared store rarely repay the cost of reinstalling.
const MIN_INSTALL_BYTES = 50 * 1024 * 1024;
const MAX_SMALL_INSTALLS = 1024;
const ASIDE_PREFIX = ".hobotnica-prune-";

interface Folder {
  readonly folder: string;
  readonly dev: bigint;
  readonly ino: bigint;
}

const sameFolder = (a: Folder, b: Folder | undefined) =>
  a.folder === b?.folder && a.dev === b.dev && a.ino === b.ino;

export const makePruneWorktreePackages = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const checkProcesses = yield* makeCheckWorkspaceProcesses;
  // Checkout root to the identity of its installs, last measured below MIN_INSTALL_BYTES.
  const smallInstalls = new Map<string, string>();

  const gitOptions = (cwd: string) => ({
    cwd,
    env: { GIT_DIR: path.join(cwd, ".git"), GIT_WORK_TREE: cwd },
    maxOutputBytes: 16 * 1024 * 1024,
    appendTruncationMarker: true,
  });
  /** Untracked names, with a trailing slash for a real folder that holds no tracked file. */
  const listUntracked = Effect.fnUntraced(function* (cwd: string, ignored: boolean) {
    // Include HEAD as well as the index. A staged deletion can leave the only edited copy on disk.
    const listed = yield* git.execute({
      ...gitOptions(cwd),
      operation: "StorageCleanup.listUntracked",
      args: [
        "ls-files",
        "-z",
        "--others",
        ...(ignored ? ["--ignored"] : []),
        "--exclude-standard",
        "--directory",
        "--with-tree=HEAD",
      ],
    });
    if (listed.stdoutTruncated || listed.stderr !== "") return [];
    return listed.stdout.split("\0").filter((name) => !name.includes("\uFFFD"));
  });
  /** The folder's identity, or null when it is a symlink, reached through one, or not a folder. */
  const plainFolder = Effect.fnUntraced(function* (folder: string, cwd: string) {
    if (!isWithinRoot(path, folder, cwd) || (yield* fs.realPath(folder)) !== folder) return null;
    const info = yield* fs.lstat(folder);
    if (info.type !== "Directory" || Option.isNone(info.ino) || info.ino.value === 0n) return null;
    return { folder, dev: info.dev, ino: info.ino.value, mtime: info.mtime };
  });

  const installs = Effect.fn("StorageCleanup.ignoredInstalls")(function* (
    cwd: string,
    cutoff: number,
  ) {
    const names = (yield* listUntracked(cwd, true))
      .filter(
        (name) =>
          /(^|\/)node_modules\/$/u.test(name) &&
          !name.split("/").some((segment) => segment.startsWith(ASIDE_PREFIX)),
      )
      .map((name) => name.slice(0, -1));
    if (names.length === 0) return [];
    // ls-files can collapse a non-ignored folder containing only ignored files, such as .env.
    const ignored = yield* git.execute({
      ...gitOptions(cwd),
      operation: "StorageCleanup.ignoredInstallRoots",
      args: ["check-ignore", "-z", "--stdin"],
      stdin: names.map((name) => name + "\0").join(""),
      allowNonZeroExit: true,
    });
    if (ignored.exitCode !== 0 || ignored.stdoutTruncated || ignored.stderr !== "") return [];
    const checked = new Set(ignored.stdout.split("\0"));
    const folders = [];
    for (const name of names) {
      if (!checked.has(name)) continue;
      const found = yield* plainFolder(path.join(cwd, name), cwd);
      if (found === null) continue;
      // An install is one unit across a monorepo. A fresh package folder keeps the whole set.
      if (!Option.exists(found.mtime, (mtime) => mtime.getTime() < cutoff)) return [];
      folders.push(found);
    }
    return folders;
  });

  /** Asides stranded by an earlier prune that was killed, or could not delete or restore them. */
  const strandedAsides = Effect.fn("StorageCleanup.strandedAsides")(function* (cwd: string) {
    // Ignored folders are the normal case. A prune killed early leaves one Git does not ignore yet.
    const names = new Set([
      ...(yield* listUntracked(cwd, true)),
      ...(yield* listUntracked(cwd, false)),
    ]);
    const folders = [];
    for (const name of names) {
      if (!name.endsWith("/") || !path.basename(name).startsWith(ASIDE_PREFIX)) continue;
      const found = yield* plainFolder(path.join(cwd, name.slice(0, -1)), cwd);
      if (found !== null) folders.push(found);
    }
    return folders;
  });

  /** Removes an aside that no longer holds an install, and keeps one that holds anything. */
  const discardAside = Effect.fnUntraced(
    function* (aside: string) {
      const names = yield* fs.readDirectory(aside);
      if (names.some((name) => name !== ".gitignore")) return;
      yield* fs.remove(path.join(aside, ".gitignore"), { force: true });
      yield* removeEmptyDirectory(aside);
    },
    Effect.ignore({ log: true }),
  );
  const makeAside = Effect.fnUntraced(function* (parent: string) {
    const aside = yield* fs.makeTempDirectory({ directory: parent, prefix: ASIDE_PREFIX });
    yield* fs
      .writeFileString(path.join(aside, ".gitignore"), "*\n")
      .pipe(Effect.onError(() => discardAside(aside)));
    return aside;
  });
  // The ignore file goes last, so a removal that fails partway stays invisible to Git.
  const removeAside = Effect.fnUntraced(function* (aside: string) {
    for (const name of yield* fs.readDirectory(aside))
      if (name !== ".gitignore") yield* fs.remove(path.join(aside, name), { recursive: true });
    yield* fs.remove(aside, { recursive: true });
  });

  return Effect.fn("StorageCleanup.pruneWorktreePackages")(function* <R>(input: {
    readonly checkout: string;
    readonly repository: string;
    readonly workspace: string;
    readonly roots: ReadonlyArray<string>;
    readonly branch: string;
    readonly cutoff: number;
    readonly checkedHead?: string;
    readonly blocked: Effect.Effect<boolean, never, R>;
    readonly inspect: (folders: string[], final: boolean) => Effect.Effect<number | null>;
  }) {
    const { checkout, repository, workspace, branch, cutoff } = input;
    const root = yield* assertNotStockT3Home(checkout);
    const canonicalWorkspace = yield* assertNotStockT3Home(workspace);
    if (
      (yield* fs.lstat(workspace)).type !== "Directory" ||
      !isWithinRoot(path, root, canonicalWorkspace) ||
      root !== path.resolve(canonicalWorkspace, path.relative(workspace, checkout))
    )
      return 0;
    const dotGit = path.join(root, ".git");
    const info = yield* fs.lstat(root);
    if (
      info.type !== "Directory" ||
      Option.isNone(info.ino) ||
      !Option.exists(info.mtime, (mtime) => mtime.getTime() < cutoff) ||
      (yield* fs.lstat(dotGit)).type !== "File"
    )
      return 0;
    // Refuse before any listing or walk. The check repeats right before anything moves.
    const quiet = Effect.isSuccess(checkProcesses(canonicalWorkspace));
    if (!(yield* quiet)) return 0;

    const inode = info.ino.value;
    const common = yield* git.execute({
      operation: "StorageCleanup.packageRepository",
      cwd: repository,
      args: ["rev-parse", "--path-format=absolute", "--git-common-dir"],
    });
    const registrations = path.join(yield* fs.realPath(common.stdout.trimEnd()), "worktrees");
    const admin = (yield* git.execute({
      operation: "StorageCleanup.packageWorktree",
      cwd: root,
      args: ["rev-parse", "--absolute-git-dir"],
    })).stdout.trimEnd();
    if (path.dirname(admin) !== registrations || (yield* fs.realPath(admin)) !== admin) return 0;
    const head =
      input.checkedHead ?? (yield* git.resolveCommit({ cwd: root, revision: "HEAD" })).commitSha;
    // Sweeping an aside touches the root, which must not read as someone else's activity.
    let sweptAt: number | undefined;
    const safe = Effect.fnUntraced(function* (moved = false) {
      const current = yield* fs.lstat(root);
      if (
        current.dev !== info.dev ||
        !Option.contains(current.ino, inode) ||
        (!moved &&
          !Option.exists(
            current.mtime,
            (mtime) => mtime.getTime() < cutoff || mtime.getTime() === sweptAt,
          )) ||
        (yield* fs.realPath(checkout)) !== root ||
        (yield* fs.lstat(dotGit)).type !== "File" ||
        (yield* fs.realPath(admin)) !== admin ||
        (yield* fs.lstat(path.join(admin, "gitdir"))).type !== "File" ||
        (yield* fs.lstat(path.join(admin, "HEAD"))).type !== "File"
      )
        return false;
      const pointer = (yield* fs.readFileString(dotGit)).trimEnd();
      const back = (yield* fs.readFileString(path.join(admin, "gitdir"))).trimEnd();
      if (
        !pointer.startsWith("gitdir: ") ||
        path.resolve(root, pointer.slice(8)) !== admin ||
        path.resolve(admin, back) !== dotGit ||
        (yield* fs.readFileString(path.join(admin, "HEAD"))).trimEnd() !==
          `ref: refs/heads/${branch}` ||
        (yield* fs.readDirectory(admin)).includes("locked") ||
        (yield* git.resolveCommit({ cwd: root, revision: "HEAD" })).commitSha !== head
      )
        return false;
      return !(yield* input.blocked);
    });
    const exclusively = <A, E, R2>(effect: Effect.Effect<A, E, R2>) =>
      tryWorkspaceCleanupReservation(
        fs,
        path,
        input.roots,
        tryWorkspaceLeases([root, canonicalWorkspace, ...input.roots], effect),
      );

    if ((yield* strandedAsides(root)).length > 0 && (yield* safe()))
      yield* exclusively(
        Effect.gen(function* () {
          // A restore gives up when a new install exists, so an aside can hold a nested repository.
          const inspected = yield* Effect.filter(yield* strandedAsides(root), ({ folder }) =>
            Effect.map(input.inspect([folder], true), (bytes) => bytes !== null),
          );
          if (inspected.length === 0 || !(yield* quiet) || !(yield* safe())) return;
          const latest = yield* strandedAsides(root);
          for (const aside of inspected)
            if (latest.some((entry) => sameFolder(aside, entry)))
              yield* removeAside(aside.folder).pipe(Effect.ignore({ log: true }));
          sweptAt = Option.getOrUndefined((yield* fs.lstat(root)).mtime)?.getTime();
        }),
      );

    const folders = yield* installs(root, cutoff);
    if (folders.length === 0) return 0;
    const identity = folders
      .map(({ folder, dev, ino, mtime }) =>
        [folder, dev, ino, Option.getOrUndefined(mtime)?.getTime()].join("\0"),
      )
      .join("\0");
    if (smallInstalls.get(root) === identity || !(yield* safe())) return 0;
    const bytes = yield* input.inspect(
      folders.map(({ folder }) => folder),
      false,
    );
    smallInstalls.delete(root);
    if (bytes === null) return 0;
    if (bytes < MIN_INSTALL_BYTES) {
      smallInstalls.set(root, identity);
      const oldest = smallInstalls.keys().next().value;
      if (smallInstalls.size > MAX_SMALL_INSTALLS && oldest !== undefined)
        smallInstalls.delete(oldest);
      return 0;
    }

    return yield* exclusively(
      Effect.gen(function* () {
        const latest = yield* installs(root, cutoff);
        if (
          latest.length !== folders.length ||
          folders.some((entry, index) => !sameFolder(entry, latest[index]))
        )
          return 0;
        if (!(yield* quiet) || !(yield* safe())) return 0;

        // Move whole directories atomically. An install started later creates new paths which stay.
        const moved: Array<Folder & { aside: string; install: string }> = [];
        let deleting = false;
        const restore = Effect.suspend(() =>
          deleting
            ? Effect.void
            : Effect.forEach(
                moved.toReversed(),
                // An aside kept because a new install exists waits, ignored, for the next sweep.
                ({ folder, aside, install }) =>
                  fs.lstat(folder).pipe(
                    Effect.asVoid,
                    Effect.catchReason("PlatformError", "NotFound", () =>
                      fs.rename(install, folder).pipe(Effect.andThen(discardAside(aside))),
                    ),
                    Effect.ignore({ log: true }),
                  ),
                { discard: true },
              ),
        );
        return yield* Effect.gen(function* () {
          for (const entry of folders) {
            if ((yield* fs.realPath(entry.folder)) !== entry.folder) return 0;
            const aside = yield* makeAside(path.dirname(entry.folder));
            const install = path.join(aside, "node_modules");
            yield* fs.rename(entry.folder, install).pipe(Effect.onError(() => discardAside(aside)));
            moved.push({ ...entry, aside, install });
          }
          if (
            (yield* input.inspect(
              moved.map(({ install }) => install),
              true,
            )) === null ||
            !(yield* quiet) ||
            !(yield* safe(true))
          )
            return 0;
          for (const { install, dev, ino } of moved) {
            const current = yield* plainFolder(install, root);
            if (current === null || current.dev !== dev || current.ino !== ino) return 0;
          }
          deleting = true;
          for (const { aside } of moved) yield* removeAside(aside);
          return bytes;
        }).pipe(Effect.ensuring(restore), Effect.uninterruptible);
      }),
    );
  });
});
