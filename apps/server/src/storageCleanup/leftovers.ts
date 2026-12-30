import { GitCommandError, StorageCleanupReportEntry } from "@hobotnica/contracts";
import { writeFileStringAtomically } from "@hobotnica/shared/atomicWrite";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import type * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { worktreeOperationMarkers } from "../vcs/GitVcsDriverCore.ts";
import { cleanupFailureReason } from "./policies.ts";

const WorktreeAdminSchema = Schema.Struct({
  adminDir: Schema.String,
  identity: Schema.optional(Schema.String),
});
export type WorktreeAdmin = typeof WorktreeAdminSchema.Type;

const WorktreeLeftover = Schema.Struct({
  ...WorktreeAdminSchema.fields,
  entry: StorageCleanupReportEntry,
});

const decodeWorktreeLeftovers = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Array(WorktreeLeftover)),
);

export function makeWorktreeLeftovers(deps: {
  readonly stateDir: string;
  readonly git: GitVcsDriver.GitVcsDriver["Service"];
  readonly fs: FileSystem.FileSystem;
  readonly path: Path.Path;
}) {
  const { stateDir, git, fs, path } = deps;

  // Git deletes a checkout before its metadata under `<repository>/.git/worktrees`. When the
  // metadata then cannot be deleted, no checkout is left for a sweep to find and Git may no longer
  // list the worktree, so the leftover is written down here and retried until it is gone.
  const leftoversPath = path.join(stateDir, "storage-cleanup-leftovers.json");
  // Only a missing file is empty: an unreadable one may hold records a write would replace.
  const readLeftovers = fs.readFileString(leftoversPath).pipe(
    Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed("[]")),
    Effect.flatMap(decodeWorktreeLeftovers),
  );
  const writeLeftovers = (leftovers: ReadonlyArray<typeof WorktreeLeftover.Type>) =>
    leftovers.length === 0
      ? fs.remove(leftoversPath, { force: true })
      : writeFileStringAtomically({
          filePath: leftoversPath,
          contents: `${JSON.stringify(leftovers, null, 2)}\n`,
        });
  const worktreeAdminDir = Effect.fn("StorageCleanup.worktreeAdminDir")(function* (
    worktreePath: string,
  ) {
    const gitDir = yield* git.execute({
      operation: "StorageCleanup.worktreeAdminDir",
      cwd: worktreePath,
      args: ["rev-parse", "--absolute-git-dir"],
    });
    return gitDir.stdout.trim();
  });
  const metadataExists = (target: string) =>
    fs.lstat(target).pipe(
      Effect.as(true),
      Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(false)),
    );
  // An inode can be recycled as soon as Git prunes a worktree.
  const adminIdentity = (info: FileSystem.File.Info) =>
    info.type === "Directory" && Option.isSome(info.ino) && info.ino.value !== 0n
      ? `${info.dev}:${info.ino.value}:${Option.getOrNull(info.birthtime)?.getTime() ?? ""}`
      : undefined;
  const inspectWorktreeLock = Effect.fn("StorageCleanup.inspectWorktreeLock")(
    function* (worktreePath: string) {
      const adminDir = yield* worktreeAdminDir(worktreePath);
      if (yield* metadataExists(path.join(adminDir, "locked")))
        return { keep: "Git worktree is locked", admin: null };
      const identity = adminIdentity(yield* fs.lstat(adminDir));
      return { keep: null, admin: { adminDir, identity } };
    },
    Effect.catch((error) => Effect.succeed({ keep: cleanupFailureReason(error), admin: null })),
  );
  const noteLeftover = Effect.fn("StorageCleanup.noteLeftover")(
    function* (admin: WorktreeAdmin, entry: StorageCleanupReportEntry) {
      const { adminDir } = admin;
      if (entry.path === null || path.basename(path.dirname(adminDir)) !== "worktrees") return;
      // A removal Git refused keeps its checkout, and the next sweep looks at it again.
      if (yield* fs.exists(entry.path).pipe(Effect.orElseSucceed(() => true))) return;
      if (!(yield* fs.exists(adminDir).pipe(Effect.orElseSucceed(() => true)))) return;
      const others = (yield* readLeftovers).filter((leftover) => leftover.adminDir !== adminDir);
      yield* writeLeftovers([...others, { ...admin, entry }]);
    },
    Effect.catch((error) =>
      Effect.logWarning("storage cleanup could not record leftover git metadata", { error }),
    ),
  );
  const removeLeftover = Effect.fn("StorageCleanup.removeLeftover")(function* ({
    adminDir,
    identity,
  }: WorktreeAdmin) {
    // Legacy records cannot prove ownership. Pruning by hand can also free the name for reuse.
    if (identity === undefined) return false;
    const initial = yield* fs
      .lstat(adminDir)
      .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(null)));
    if (initial === null || adminIdentity(initial) !== identity) return false;
    const gitFile = yield* fs.readFileString(path.join(adminDir, "gitdir")).pipe(
      Effect.map((gitdir) => path.resolve(adminDir, gitdir.trimEnd())),
      Effect.asSome,
      Effect.catchReason("PlatformError", "NotFound", () => Effect.succeedNone),
    );
    if (Option.isSome(gitFile) && (yield* metadataExists(gitFile.value))) {
      const current = yield* worktreeAdminDir(path.dirname(gitFile.value));
      if ((yield* fs.realPath(current)) === (yield* fs.realPath(adminDir))) return false;
    }
    const refuse = (detail: string) =>
      new GitCommandError({
        operation: "StorageCleanup.removeLeftover",
        command: "git worktree remove",
        cwd: adminDir,
        detail,
      });
    const markers = Option.isNone(gitFile)
      ? ["locked", "HEAD", "index", "index.lock", ...worktreeOperationMarkers]
      : ["locked"];
    for (const marker of markers) {
      if (yield* metadataExists(path.join(adminDir, marker)))
        return yield* refuse(`Git metadata still contains ${marker}.`);
    }
    const current = yield* fs.lstat(adminDir);
    if (adminIdentity(current) !== identity) return false;
    yield* fs.remove(adminDir, { recursive: true });
    return true;
  });
  const retryLeftovers = Effect.fn("StorageCleanup.retryLeftovers")(function* (
    entries: StorageCleanupReportEntry[],
  ) {
    const leftovers = yield* readLeftovers;
    const remaining: Array<(typeof leftovers)[number]> = [];
    for (const leftover of leftovers) {
      const { adminDir, entry } = leftover;
      const failure = yield* removeLeftover(leftover).pipe(
        Effect.map((removed) => {
          if (removed)
            entries.push({
              ...entry,
              outcome: "removed",
              reason: "Deleted git metadata an earlier cleanup left behind",
            });
          return null;
        }),
        Effect.catch((error) => Effect.succeed(error)),
      );
      if (failure === null) continue;
      remaining.push(leftover);
      entries.push({
        ...entry,
        outcome: "failed",
        reason: `Git metadata at ${adminDir} could not be deleted: ${cleanupFailureReason(failure)}`,
      });
      yield* Effect.logWarning("storage cleanup failed for leftover git metadata", {
        threadId: entry.threadId,
        error: failure,
      });
    }
    if (remaining.length !== leftovers.length)
      yield* writeLeftovers(remaining).pipe(
        Effect.catch((error) =>
          Effect.logWarning("storage cleanup could not update leftover git metadata", { error }),
        ),
      );
  });

  return {
    leftoversPath,
    inspectWorktreeLock,
    noteLeftover,
    retryLeftovers,
  };
}
