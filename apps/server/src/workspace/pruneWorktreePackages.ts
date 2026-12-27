import { assertNotStockT3Home } from "@hobotnica/shared/devHome";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { removeEmptyDirectory } from "../vcs/removeEmptyDirectory.ts";
import { isWithinRoot } from "./KnownWorkspaces.ts";
import { makeCheckWorkspaceProcesses } from "./TaskFolders.ts";
import { tryWorkspaceCleanupReservation, tryWorkspaceLeases } from "./workspaceLease.ts";

// Small installs and hardlinks to a shared store rarely repay the cost of reinstalling.
const MIN_INSTALL_BYTES = 50 * 1024 * 1024;

export const makePruneWorktreePackages = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const checkProcesses = yield* makeCheckWorkspaceProcesses;

  const installs = Effect.fn("StorageCleanup.ignoredInstalls")(function* (
    cwd: string,
    cutoff: number,
  ) {
    const options = {
      cwd,
      env: { GIT_DIR: path.join(cwd, ".git"), GIT_WORK_TREE: cwd },
      maxOutputBytes: 16 * 1024 * 1024,
      appendTruncationMarker: true,
    };
    // Include HEAD as well as the index. A staged deletion can leave the only edited copy on disk.
    const listed = yield* git.execute({
      ...options,
      operation: "StorageCleanup.ignoredInstalls",
      args: [
        "ls-files",
        "-z",
        "--others",
        "--ignored",
        "--exclude-standard",
        "--directory",
        "--with-tree=HEAD",
      ],
    });
    if (listed.stdoutTruncated || listed.stderr !== "") return [];
    const names = listed.stdout
      .split("\0")
      .filter((name) => /(^|\/)node_modules\/$/u.test(name) && !name.includes("\uFFFD"))
      .map((name) => name.slice(0, -1));
    if (names.length === 0) return [];
    // ls-files can collapse a non-ignored folder containing only ignored files, such as .env.
    const ignored = yield* git.execute({
      ...options,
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
      const folder = path.join(cwd, name);
      if (!isWithinRoot(path, folder, cwd) || (yield* fs.realPath(folder)) !== folder) continue;
      const info = yield* fs.lstat(folder);
      if (info.type !== "Directory" || Option.isNone(info.ino) || info.ino.value === 0n) continue;
      // An install is one unit across a monorepo. A fresh package folder keeps the whole set.
      if (!Option.exists(info.mtime, (mtime) => mtime.getTime() < cutoff)) return [];
      folders.push({ folder, dev: info.dev, ino: info.ino.value });
    }
    return folders;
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
    const safe = Effect.fnUntraced(function* (moved = false) {
      const current = yield* fs.lstat(root);
      if (
        current.dev !== info.dev ||
        !Option.contains(current.ino, inode) ||
        (!moved && !Option.exists(current.mtime, (mtime) => mtime.getTime() < cutoff)) ||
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
    const folders = yield* installs(root, cutoff);
    if (folders.length === 0 || !(yield* safe())) return 0;
    const bytes = yield* input.inspect(
      folders.map(({ folder }) => folder),
      false,
    );
    if (bytes === null || bytes < MIN_INSTALL_BYTES) return 0;

    return yield* tryWorkspaceCleanupReservation(
      fs,
      path,
      input.roots,
      tryWorkspaceLeases(
        [root, canonicalWorkspace, ...input.roots],
        Effect.gen(function* () {
          const latest = yield* installs(root, cutoff);
          if (
            latest.length !== folders.length ||
            folders.some(
              ({ folder, dev, ino }, index) =>
                latest[index]?.folder !== folder ||
                latest[index]?.dev !== dev ||
                latest[index]?.ino !== ino,
            )
          )
            return 0;
          if (!(yield* Effect.isSuccess(checkProcesses(canonicalWorkspace))) || !(yield* safe()))
            return 0;

          // Move whole directories atomically. An install started later creates new paths which stay.
          const moved: Array<{ folder: string; aside: string; dev: bigint; ino: bigint }> = [];
          let deleting = false;
          const restore = Effect.suspend(() =>
            deleting
              ? Effect.void
              : Effect.forEach(
                  moved.toReversed(),
                  ({ folder, aside }) =>
                    fs.lstat(folder).pipe(
                      Effect.asVoid,
                      Effect.catchReason("PlatformError", "NotFound", () =>
                        fs.rename(aside, folder),
                      ),
                      Effect.ignore({ log: true }),
                    ),
                  { discard: true },
                ),
          );
          return yield* Effect.gen(function* () {
            for (const entry of folders) {
              if ((yield* fs.realPath(entry.folder)) !== entry.folder) return 0;
              const aside = yield* fs.makeTempDirectory({
                directory: path.dirname(entry.folder),
                prefix: ".hobotnica-prune-",
              });
              yield* fs
                .rename(entry.folder, aside)
                .pipe(Effect.onError(() => removeEmptyDirectory(aside).pipe(Effect.ignore)));
              moved.push({ ...entry, aside });
            }
            if (
              (yield* input.inspect(
                moved.map(({ aside }) => aside),
                true,
              )) === null ||
              !(yield* Effect.isSuccess(checkProcesses(canonicalWorkspace))) ||
              !(yield* safe(true))
            )
              return 0;
            for (const { aside, dev, ino } of moved) {
              const stat = yield* fs.lstat(aside);
              if (
                stat.type !== "Directory" ||
                stat.dev !== dev ||
                !Option.contains(stat.ino, ino) ||
                (yield* fs.realPath(aside)) !== aside
              )
                return 0;
            }
            deleting = true;
            for (const { aside } of moved) yield* fs.remove(aside, { recursive: true });
            return bytes;
          }).pipe(Effect.ensuring(restore), Effect.uninterruptible);
        }),
      ),
    );
  });
});
