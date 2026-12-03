import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { GitCommandError } from "@hobotnica/contracts";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import { gitCommandContext, isUnbornHeadStderr } from "./GitVcsDriverCore.failures.ts";
import { parseNumstat, splitNullSeparatedGitStdoutPaths } from "./GitVcsDriverCore.parsing.ts";
import {
  type GitVcsDriverCoreOps,
  type GitVcsDriverCoreSession,
  REVIEW_METADATA_MAX_OUTPUT_BYTES,
  STATUS_UPSTREAM_REFRESH_CACHE_CAPACITY,
} from "./GitVcsDriverCore.session.ts";

// Temporary-index git add scales poorly (50k files took ~30 s); report incomplete totals above this cap.
const REVIEW_UNTRACKED_MAX_FILES = 5_000;
// git diff reads every untracked byte (~5 ms/MB), so larger untracked input stays out of the review index.
const REVIEW_UNTRACKED_MAX_BYTES = 256 * 1024 * 1024;
// The listing walks the whole untracked tree before the cap applies, so a folder whose listing
// failed (too many files, output limit, timeout) is not listed again on every status poll.
const UNTRACKED_TOTALS_RETRY_MIN_MS = 60_000;
const UNTRACKED_TOTALS_RETRY_MAX_MS = 30 * 60_000;

export function makeReview({ ctx, ops }: GitVcsDriverCoreSession) {
  const { path, fileSystem } = ctx;

  const untrackedTotalsFailures = new Map<
    string,
    {
      readonly roots: string;
      readonly count: number;
      readonly retryAt: number;
      readonly detail: string;
    }
  >();
  // Keyed by cwd: the HEAD and merge base whose totals diff failed, retried after a backoff.
  const branchTotalsDiffFailures = new Map<
    string,
    {
      readonly key: string;
      readonly count: number;
      readonly retryAt: number;
      readonly detail: string;
    }
  >();

  const prepareReviewIndex = Effect.fn("prepareReviewIndex")(function* (
    cwd: string,
    untrackedPaths: ReadonlyArray<string>,
    allowPartial: boolean,
    knownIndexPath: string | undefined,
    isolated: boolean,
  ) {
    const [stagedDeletionsStdout, indexValue] = yield* Effect.all(
      [
        isolated
          ? Effect.succeed("")
          : ops.runGitStdoutWithOptions(
              "GitVcsDriver.readUnifiedWorkingTreeReviewDiff.stagedDeletions",
              cwd,
              [
                "diff",
                "--cached",
                "--no-renames",
                "--name-only",
                "--diff-filter=D",
                "-z",
                "HEAD",
                "--",
              ],
              { allowNonZeroExit: true, maxOutputBytes: REVIEW_METADATA_MAX_OUTPUT_BYTES },
            ),
        isolated || knownIndexPath !== undefined
          ? Effect.succeed(knownIndexPath ?? "")
          : ops.runGitStdout("GitVcsDriver.readUnifiedWorkingTreeReviewDiff.indexPath", cwd, [
              "rev-parse",
              "--git-path",
              "index",
            ]),
      ],
      { concurrency: 2 },
    );
    const stagedDeletions = new Set(stagedDeletionsStdout.split("\0").filter(Boolean));
    // Staged deletions never enter the index, so their worktree copies must not spend the budget.
    // A nested repository (listed with a trailing slash) with no commits cannot be indexed:
    // Git before 2.53 fails the add, and later versions accept it and then fail every diff.
    const candidates = yield* Effect.filter(
      untrackedPaths.filter((relativePath) => !stagedDeletions.has(relativePath)),
      (relativePath) =>
        relativePath.endsWith("/")
          ? ops
              .executeGit(
                "GitVcsDriver.readUnifiedWorkingTreeReviewDiff.nestedRepositoryHead",
                path.resolve(cwd, relativePath),
                ["rev-parse", "--verify", "--quiet", "HEAD"],
                { allowNonZeroExit: true },
              )
              .pipe(Effect.map((result) => result.exitCode !== 1))
          : Effect.succeed(true),
      { concurrency: 16 },
    );
    const sizes = yield* Effect.forEach(
      candidates,
      (relativePath) =>
        fileSystem.lstat(path.resolve(cwd, relativePath)).pipe(
          Effect.map((info) => (info.type === "File" ? Number(info.size) : 0)),
          Effect.orElseSucceed(() => 0),
          Effect.map((size) => ({ relativePath, size })),
        ),
      { concurrency: 16 },
    );
    // Smallest first, so which files fit does not depend on how their names sort.
    const pathsToAdd: string[] = [];
    let bytes = 0;
    for (const { relativePath, size } of sizes.toSorted((left, right) => left.size - right.size)) {
      bytes += size;
      if (bytes > REVIEW_UNTRACKED_MAX_BYTES) break;
      pathsToAdd.push(relativePath);
    }
    const omitted = pathsToAdd.length < candidates.length;
    if (pathsToAdd.length === 0 || (omitted && !allowPartial)) return { env: undefined, omitted };

    const prefix = `hobotnica-review-index-${process.pid}-`;
    // The pathspec excludes every other entry, so an index holding only the added paths diffs
    // the same as a copy of the real one. Git reads the missing file as an empty index.
    const tempIndexPath = isolated
      ? path.join(yield* fileSystem.makeTempDirectoryScoped({ prefix }), "index")
      : yield* fileSystem.makeTempFileScoped({ prefix });
    const env = { GIT_INDEX_FILE: tempIndexPath } satisfies NodeJS.ProcessEnv;
    const tempIndexConfig = [
      "-c",
      "core.splitIndex=false",
      "-c",
      "splitIndex.sharedIndexExpire=never",
    ];
    if (!isolated) {
      const indexPath = knownIndexPath ?? path.resolve(cwd, indexValue.replace(/\n$/, ""));
      const indexExists = yield* fileSystem.exists(indexPath);
      if (indexExists) {
        const { mtime } = yield* fileSystem.stat(indexPath);
        yield* fileSystem.copyFile(indexPath, tempIndexPath);
        // stat truncates bigint times to ms; floor seconds to avoid making preceding-second files racy.
        const indexTime = Option.isSome(mtime)
          ? Math.max(0, Math.floor(mtime.value.getTime() / 1000))
          : 0;
        yield* fileSystem.utimes(tempIndexPath, indexTime, indexTime);
      } else {
        yield* ops.executeGit("GitVcsDriver.review.emptyIndex", cwd, ["read-tree", "--empty"], {
          env,
        });
      }
      yield* ops.executeGit(
        "GitVcsDriver.readUnifiedWorkingTreeReviewDiff.expandSplitIndex",
        cwd,
        [...tempIndexConfig, "update-index", "--no-split-index"],
        { env },
      );
    }
    yield* ops.executeGit(
      "GitVcsDriver.readUnifiedWorkingTreeReviewDiff.addUntracked",
      cwd,
      [
        ...tempIndexConfig,
        // Avoid redundant tracked-entry pathspec matching in this disposable index.
        "-c",
        "core.preloadIndex=false",
        // Sparse checkout refuses to add untracked files outside the cone, failing the whole review.
        "-c",
        "core.sparseCheckout=false",
        "--literal-pathspecs",
        "add",
        "--intent-to-add",
        "--pathspec-from-file=-",
        "--pathspec-file-nul",
      ],
      { env, stdin: `${pathsToAdd.join("\0")}\0` },
    );
    return { env, omitted };
  });

  const readEmptyTreeHash = Effect.fn("readEmptyTreeHash")(function* (cwd: string) {
    const stdout = yield* ops.runGitStdout("GitVcsDriver.review.emptyTree", cwd, [
      "hash-object",
      "-t",
      "tree",
      (yield* HostProcess.Platform) === "win32" ? "NUL" : "/dev/null",
    ]);
    return stdout.trim();
  });

  const prepareUntrackedReviewIndexOrReason = Effect.fn("prepareUntrackedReviewIndex")(function* (
    cwd: string,
    pathArgs: ReadonlyArray<string>,
    onlyPath: string | undefined,
    allowPartial: boolean,
    knownIndexPath?: string,
  ) {
    // Only the untracked path itself in the pathspec: a rename's tracked previous path needs its
    // real index entry.
    const isolated = onlyPath !== undefined && pathArgs.length === 1;
    const listUntracked = (withTree: boolean) =>
      ops.executeGit(
        "GitVcsDriver.review.listUntracked",
        cwd,
        [
          "ls-files",
          "--others",
          "--exclude-standard",
          ...(withTree ? ["--with-tree=HEAD"] : []),
          "-z",
          "--",
          ...pathArgs,
        ],
        { maxOutputBytes: REVIEW_METADATA_MAX_OUTPUT_BYTES, allowNonZeroExit: withTree },
      );
    // An isolated index skips prepareReviewIndex's staged-deletion read, so --with-tree drops them
    // here. It fails only without a HEAD, where nothing can be a staged deletion.
    const untracked = yield* (
      isolated
        ? listUntracked(true).pipe(
            Effect.filterOrElse(
              (result) => result.exitCode === 0,
              () => listUntracked(false),
            ),
          )
        : listUntracked(false)
    ).pipe(
      Effect.catchTags({
        GitCommandError: (error) =>
          Effect.succeed({ unavailable: `Could not list untracked files: ${error.detail}` }),
      }),
    );
    if ("unavailable" in untracked) return untracked;
    // ls-files lists a nested repository with a trailing slash; its diff path has none.
    const paths = splitNullSeparatedGitStdoutPaths(untracked).filter(
      (candidate) =>
        onlyPath === undefined || candidate === onlyPath || candidate === `${onlyPath}/`,
    );
    if (paths.length === 0) return { env: undefined, omitted: false };
    if (paths.length > REVIEW_UNTRACKED_MAX_FILES)
      return { unavailable: "Too many untracked files to count." };
    const index = yield* prepareReviewIndex(
      cwd,
      paths,
      allowPartial,
      knownIndexPath,
      isolated,
    ).pipe(
      Effect.catchTags({
        PlatformError: (cause) =>
          Effect.fail(
            new GitCommandError({
              operation: "GitVcsDriver.prepareReviewIndex",
              cwd,
              command: "git diff",
              detail: "Could not prepare the review index.",
              cause,
            }),
          ),
      }),
    );
    if (index.omitted && !allowPartial)
      return { unavailable: "Untracked files are too large to count." };
    return index;
  });
  const resolveReviewMergeBase = Effect.fn("resolveReviewMergeBase")(function* (
    cwd: string,
    branch: string | null,
    explicitBaseRef?: string,
  ) {
    const base =
      explicitBaseRef !== undefined
        ? ((yield* ops.resolveComparisonBaseRef(cwd, explicitBaseRef)) ?? {
            baseRef: explicitBaseRef,
            comparisonRef:
              !explicitBaseRef.startsWith("refs/") &&
              (yield* ops.branchExists(cwd, explicitBaseRef))
                ? `refs/heads/${explicitBaseRef}`
                : explicitBaseRef,
          })
        : branch
          ? yield* ops
              .resolveBaseBranchForNoUpstream(cwd, branch, {
                allowRemoteOfCurrent: true,
              })
              .pipe(Effect.orElseSucceed(() => null))
          : null;
    if (base === null) return { baseRef: null, mergeBase: "HEAD" };
    const { baseRef, comparisonRef } = base;
    const args = ["merge-base", "--end-of-options", comparisonRef, "HEAD"];
    const result = yield* ops.executeGit("GitVcsDriver.resolveReviewMergeBase", cwd, args, {
      allowNonZeroExit: true,
    });
    const mergeBase = result.stdout.trim();
    if (result.exitCode !== 0 || mergeBase.length === 0) {
      const head = yield* ops.executeGit(
        "GitVcsDriver.resolveReviewMergeBase.head",
        cwd,
        ["rev-parse", "--verify", "--quiet", "HEAD"],
        { allowNonZeroExit: true },
      );
      if (explicitBaseRef === undefined && head.exitCode !== 0) {
        return { baseRef: null, mergeBase: "HEAD" };
      }
      return yield* new GitCommandError({
        ...gitCommandContext({ operation: "GitVcsDriver.resolveReviewMergeBase", cwd, args }),
        detail: `Could not find a common commit between '${baseRef}' and HEAD.`,
        exitCode: result.exitCode,
      });
    }
    return { baseRef, mergeBase };
  });

  const readBranchChangeTotals = Effect.fn("readBranchChangeTotals")(function* (
    cwd: string,
    branch: string | null,
    options?: {
      readonly untrackedRoots: ReadonlyArray<string>;
      readonly headOid: string | null;
      readonly indexPath?: string;
    },
  ) {
    const resolved = yield* resolveReviewMergeBase(cwd, branch);
    // A rename after `git status` read HEAD moves the base config away, so the base was guessed.
    const { baseRef, mergeBase } =
      branch === null || (yield* ops.branchExists(cwd, branch))
        ? resolved
        : { baseRef: null, mergeBase: "HEAD" };
    // A moved HEAD or merge base skips the backoff and diffs again.
    const diffKey = options?.headOid ? `${options.headOid}\0${mergeBase}` : null;
    const diffFailure = branchTotalsDiffFailures.get(cwd);
    if (
      diffFailure !== undefined &&
      diffFailure.key === diffKey &&
      (yield* Clock.currentTimeMillis) < diffFailure.retryAt
    ) {
      return yield* new GitCommandError({
        operation: "GitVcsDriver.readBranchChangeTotals",
        command: "git diff --numstat",
        cwd,
        detail: diffFailure.detail,
      });
    }
    const roots = options?.untrackedRoots ?? [];
    // Bound pathspec matching work and stay below Windows' command-line limit.
    const pathspecs =
      roots.length <= 128 && roots.reduce((length, root) => length + root.length + 16, 0) < 8_000
        ? roots.map((root) => `:(top,literal)${root}`)
        : [];
    // Changed untracked roots skip the backoff and scan again.
    const rootsKey = roots.join("\0");
    const remembered = untrackedTotalsFailures.get(cwd);
    if (
      remembered !== undefined &&
      remembered.roots === rootsKey &&
      (yield* Clock.currentTimeMillis) < remembered.retryAt
    ) {
      return yield* new GitCommandError({
        operation: "GitVcsDriver.readBranchChangeTotals",
        command: "git ls-files",
        cwd,
        detail: remembered.detail,
      });
    }
    // Status always lists untracked files, so no roots means there are none to scan.
    const untracked =
      roots.length === 0
        ? { env: undefined, omitted: false }
        : yield* prepareUntrackedReviewIndexOrReason(
            cwd,
            pathspecs,
            undefined,
            false,
            options?.indexPath,
          );
    if ("unavailable" in untracked) {
      const count = remembered?.roots === rootsKey ? remembered.count + 1 : 1;
      untrackedTotalsFailures.delete(cwd);
      untrackedTotalsFailures.set(cwd, {
        roots: rootsKey,
        count,
        retryAt:
          (yield* Clock.currentTimeMillis) +
          Math.min(UNTRACKED_TOTALS_RETRY_MIN_MS * 2 ** (count - 1), UNTRACKED_TOTALS_RETRY_MAX_MS),
        detail: untracked.unavailable,
      });
      if (untrackedTotalsFailures.size > STATUS_UPSTREAM_REFRESH_CACHE_CAPACITY) {
        const oldestKey = untrackedTotalsFailures.keys().next().value;
        if (oldestKey !== undefined) untrackedTotalsFailures.delete(oldestKey);
      }
      return yield* new GitCommandError({
        operation: "GitVcsDriver.readBranchChangeTotals",
        command: "git ls-files",
        cwd,
        detail: untracked.unavailable,
      });
    }
    untrackedTotalsFailures.delete(cwd);
    const readNumstat = (ref: string) =>
      ops.executeGit(
        "GitVcsDriver.readBranchChangeTotals",
        cwd,
        // Plumbing: porcelain diff refreshes and rewrites the real index, taking index.lock.
        ["diff-index", "-M", "--numstat", "-z", ref, "--"],
        {
          allowNonZeroExit: true,
          maxOutputBytes: REVIEW_METADATA_MAX_OUTPUT_BYTES,
          env: untracked.env,
        },
      );
    let result = yield* readNumstat(mergeBase).pipe(
      Effect.tapError((error) =>
        Effect.gen(function* () {
          if (diffKey === null) return;
          const count = diffFailure?.key === diffKey ? diffFailure.count + 1 : 1;
          branchTotalsDiffFailures.delete(cwd);
          branchTotalsDiffFailures.set(cwd, {
            key: diffKey,
            count,
            retryAt:
              (yield* Clock.currentTimeMillis) +
              Math.min(
                UNTRACKED_TOTALS_RETRY_MIN_MS * 2 ** (count - 1),
                UNTRACKED_TOTALS_RETRY_MAX_MS,
              ),
            detail: error.detail,
          });
          if (branchTotalsDiffFailures.size > STATUS_UPSTREAM_REFRESH_CACHE_CAPACITY) {
            const oldestKey = branchTotalsDiffFailures.keys().next().value;
            if (oldestKey !== undefined) branchTotalsDiffFailures.delete(oldestKey);
          }
        }),
      ),
    );
    branchTotalsDiffFailures.delete(cwd);
    if (result.exitCode !== 0 && mergeBase === "HEAD" && isUnbornHeadStderr(result.stderr)) {
      result = yield* readNumstat(yield* readEmptyTreeHash(cwd));
    }
    if (result.exitCode !== 0) {
      return yield* new GitCommandError({
        operation: "GitVcsDriver.readBranchChangeTotals",
        command: "git diff --numstat",
        cwd,
        detail: "Could not read Changes totals.",
        exitCode: result.exitCode,
      });
    }
    let insertions = 0;
    let deletions = 0;
    for (const file of parseNumstat(result.stdout)) {
      insertions += file.additions;
      deletions += file.deletions;
    }
    return { baseRef, insertions, deletions };
  }, Effect.scoped);
  return { readEmptyTreeHash, readBranchChangeTotals } satisfies Pick<
    GitVcsDriverCoreOps,
    "readEmptyTreeHash" | "readBranchChangeTotals"
  >;
}
