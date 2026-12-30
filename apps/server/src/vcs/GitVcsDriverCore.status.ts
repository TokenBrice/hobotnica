import * as Cache from "effect/Cache";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Path from "effect/Path";
import { GitCommandError, trimAsciiWhitespace } from "@hobotnica/contracts";
import type * as GitVcsDriver from "./GitVcsDriver.ts";
import {
  gitCommandContext,
  isMissingGitCwdError,
  isNonRepositoryGitStderr,
  isUnbornHeadStderr,
} from "./GitVcsDriverCore.failures.ts";
import {
  branchNameFromHeadRef,
  parseBranchAb,
  parseNumstat,
  parsePorcelainPath,
  untrackedFilesHiddenByConfig,
} from "./GitVcsDriverCore.parsing.ts";
import {
  type GitVcsDriverCoreOps,
  type GitVcsDriverCoreSession,
  REVIEW_METADATA_MAX_OUTPUT_BYTES,
} from "./GitVcsDriverCore.session.ts";

const STATUS_DEFAULT_BRANCH_CACHE_TTL = Duration.minutes(5);
const STATUS_ORIGIN_EXISTS_CACHE_TTL = Duration.minutes(5);
const NON_REPOSITORY_STATUS_DETAILS = Object.freeze<GitVcsDriver.GitStatusDetails>({
  isRepo: false,
  hasOriginRemote: false,
  isDefaultBranch: false,
  branch: null,
  upstreamRef: null,
  hasWorkingTreeChanges: false,
  workingTree: { files: [], insertions: 0, deletions: 0 },
  hasUpstream: false,
  aheadCount: 0,
  behindCount: 0,
  aheadOfDefaultCount: 0,
});
const NON_REPOSITORY_REMOTE_STATUS_DETAILS = Object.freeze<GitVcsDriver.GitRemoteStatusDetails>({
  isRepo: false,
  hasPrimaryRemote: false,
  defaultBranch: null,
  isDefaultBranch: false,
  branch: null,
  upstreamRef: null,
  hasUpstream: false,
  aheadCount: 0,
  behindCount: 0,
  aheadOfDefaultCount: 0,
});

export const makeStatus = Effect.fnUntraced(function* ({ ctx, ops }: GitVcsDriverCoreSession) {
  const { path, fileSystem } = ctx;

  const defaultBranchCache = yield* Cache.makeWith(
    (gitCommonDir: string) =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const fetchCwd =
          path.basename(gitCommonDir) === ".git" ? path.dirname(gitCommonDir) : gitCommonDir;
        return yield* ops.resolvePrimaryDefaultBranchName(fetchCwd, ["--git-dir", gitCommonDir]);
      }),
    {
      capacity: 2_048,
      timeToLive: Exit.match({
        onSuccess: () => STATUS_DEFAULT_BRANCH_CACHE_TTL,
        onFailure: () => Duration.zero,
      }),
    },
  );
  const primaryRemoteExistsCache = yield* Cache.makeWith(
    (gitCommonDir: string) =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const fetchCwd =
          path.basename(gitCommonDir) === ".git" ? path.dirname(gitCommonDir) : gitCommonDir;
        return yield* ops
          .executeGit(
            "GitVcsDriver.statusDetails.primaryRemoteExists",
            fetchCwd,
            ["--git-dir", gitCommonDir, "remote"],
            { allowNonZeroExit: true },
          )
          .pipe(Effect.map((result) => result.exitCode === 0 && result.stdout.trim().length > 0));
      }),
    {
      capacity: 2_048,
      // A remote added outside Hobotnica must show on the next status read, so only a hit is kept.
      timeToLive: Exit.match({
        onSuccess: (exists) => (exists ? STATUS_ORIGIN_EXISTS_CACHE_TTL : Duration.zero),
        onFailure: () => Duration.zero,
      }),
    },
  );
  const invalidateStatusStaticCaches = Effect.fn("GitVcsDriverCore.invalidateStatusStaticCaches")(
    function* (cwd: string, gitCommonDir?: string | null) {
      const commonDir =
        gitCommonDir === undefined
          ? yield* ops
              .readGitCommonDir(cwd)
              .pipe(Effect.catchTags({ GitCommandError: () => Effect.succeed(null) }))
          : gitCommonDir;
      const cacheKey = commonDir ?? ops.normalizeRepositoryPathsCacheKey(cwd);
      yield* Cache.invalidate(defaultBranchCache, cacheKey);
      yield* Cache.invalidate(primaryRemoteExistsCache, cacheKey);
    },
  );

  const statusDetailsRemote = Effect.fn("statusDetailsRemote")(function* (
    cwd: string,
    options: GitVcsDriver.GitRemoteStatusOptions = {},
    forPush = false,
  ) {
    const includeAheadOfDefault = options.includeAheadOfDefault !== false;
    const requireDivergence = forPush || options.requireUpstreamDivergence === true;
    const refreshUpstream = options.refreshUpstream !== false;
    // A checkout may change during the fetch. Read the branch afterwards for push decisions.
    if (refreshUpstream && requireDivergence) yield* refreshStatusUpstream(cwd);
    const branchResult = yield* ops
      .executeGitWithStableDiagnostics(
        "GitVcsDriver.statusDetailsRemote.branch",
        cwd,
        ["rev-parse", "--symbolic-full-name", "HEAD"],
        { allowNonZeroExit: true },
      )
      .pipe(
        Effect.catchTags({
          GitCommandError: (error) =>
            isMissingGitCwdError(error) ? Effect.succeed(null) : Effect.fail(error),
        }),
      );

    if (branchResult === null) {
      return NON_REPOSITORY_REMOTE_STATUS_DETAILS;
    }
    let branch: string | null;
    let headRef: string;
    if (branchResult.exitCode !== 0) {
      if (isNonRepositoryGitStderr(branchResult.stderr)) {
        return NON_REPOSITORY_REMOTE_STATUS_DETAILS;
      }
      if (!isUnbornHeadStderr(branchResult.stderr)) {
        return yield* new GitCommandError({
          ...gitCommandContext({
            operation: "GitVcsDriver.statusDetailsRemote.branch",
            cwd,
            args: ["rev-parse", "--symbolic-full-name", "HEAD"],
          }),
          detail: "Git branch lookup failed.",
          exitCode: branchResult.exitCode,
          stdoutLength: branchResult.stdout.length,
          stderrLength: branchResult.stderr.length,
        });
      }

      const branchValue = yield* ops.runGitStdout(
        "GitVcsDriver.statusDetailsRemote.unbornBranch",
        cwd,
        ["symbolic-ref", "--quiet", "HEAD"],
      );
      branch = branchNameFromHeadRef(branchValue);
      // An unborn branch has no ref, so for-each-ref below cannot report its upstream.
      headRef = "";
    } else {
      branch = branchNameFromHeadRef(branchResult.stdout);
      headRef = trimAsciiWhitespace(branchResult.stdout);
    }
    let upstreamRemoteName: string | undefined;
    if (refreshUpstream && !requireDivergence) {
      // A detached HEAD prints `HEAD`, which has no upstream to refresh.
      yield* ops.refreshStatusUpstreamIfStale(cwd, headRef.startsWith("refs/") ? headRef : "").pipe(
        Effect.map((remoteName) => {
          upstreamRemoteName = remoteName;
        }),
        Effect.catchTags({
          GitCommandError: (error) =>
            isMissingGitCwdError(error) ? Effect.void : Effect.fail(error),
        }),
        Effect.ignoreCause({ log: true }),
      );
    }
    // `%(upstream:remotename)` is empty exactly when `@{upstream}` does not resolve.
    const currentUpstreamRef =
      upstreamRemoteName === "" ? null : yield* ops.readCurrentUpstreamRef(cwd);
    let upstreamRef = currentUpstreamRef;
    // Trimming a remote that starts with Unicode whitespace can leave a leading slash.
    if (currentUpstreamRef?.startsWith("/")) {
      upstreamRef =
        (yield* ops.resolveCurrentUpstream(cwd, currentUpstreamRef))?.upstreamRef ?? null;
    }
    let aheadCount = 0;
    let behindCount = 0;

    if (upstreamRef) {
      const divergence = yield* ops.executeGit(
        "GitVcsDriver.statusDetailsRemote.divergence",
        cwd,
        ["rev-list", "--left-right", "--count", "HEAD...@{upstream}"],
        { allowNonZeroExit: true },
      );
      const counts = /^(\d+)\s+(\d+)$/.exec(divergence.stdout.trim());
      if (divergence.exitCode === 0 && counts) {
        aheadCount = Number(counts[1]);
        behindCount = Number(counts[2]);
      } else if (requireDivergence) {
        return yield* new GitCommandError({
          ...gitCommandContext({
            operation: "GitVcsDriver.statusDetailsRemote.divergence",
            cwd,
            args: ["rev-list", "--left-right", "--count", "HEAD...@{upstream}"],
          }),
          detail: `Could not compare ${branch ?? "HEAD"} with ${upstreamRef}.`,
          exitCode: divergence.exitCode,
          stdoutLength: divergence.stdout.length,
          stderrLength: divergence.stderr.length,
        });
      }
    } else if (branch && (includeAheadOfDefault || forPush)) {
      // A push without an upstream still needs to decide whether there is anything to publish.
      aheadCount = yield* ops
        .computeAheadCountAgainstBase(cwd, branch)
        .pipe(Effect.orElseSucceed(() => 0));
    }

    const hasPrimaryRemote = yield* ops.hasAnyRemote(cwd);
    const defaultBranch = hasPrimaryRemote ? yield* ops.resolvePrimaryDefaultBranchName(cwd) : null;
    const isDefaultBranch =
      branch !== null &&
      (branch === defaultBranch ||
        (defaultBranch === null && (branch === "main" || branch === "master")));
    const aheadOfDefaultCount =
      branch && !isDefaultBranch && includeAheadOfDefault
        ? upstreamRef === null
          ? aheadCount
          : yield* ops.computeAheadCountAgainstBase(cwd, branch).pipe(Effect.orElseSucceed(() => 0))
        : 0;

    return {
      isRepo: true,
      hasPrimaryRemote,
      defaultBranch,
      isDefaultBranch,
      branch,
      upstreamRef,
      hasUpstream: upstreamRef !== null,
      aheadCount,
      behindCount,
      aheadOfDefaultCount,
    };
  });

  const readStatusDetailsLocal = Effect.fn("readStatusDetailsLocal")(function* (
    cwd: string,
    options?: GitVcsDriver.GitLocalStatusOptions,
  ) {
    const includeDivergence = options?.includeDivergence !== false;
    // Hidden untracked files could not be committed; `all` stays as configured.
    const untrackedFilesHidden = untrackedFilesHiddenByConfig(
      yield* ops
        .readConfigValue(cwd, "status.showUntrackedFiles")
        .pipe(Effect.orElseSucceed(() => null)),
    );
    const statusArgs = [
      "status",
      "--porcelain=2",
      "--branch",
      "-z",
      ...(untrackedFilesHidden ? ["--untracked-files=normal"] : []),
      ...(includeDivergence ? [] : ["--no-ahead-behind"]),
    ];
    const readPaths = (...args: string[]) =>
      ops
        .executeGitWithStableDiagnostics(
          "GitVcsDriver.statusDetails.indexPath",
          cwd,
          ["rev-parse", ...args],
          { allowNonZeroExit: true },
        )
        .pipe(
          Effect.catchTags({
            GitCommandError: (error) =>
              isMissingGitCwdError(error) ? Effect.succeed(null) : Effect.fail(error),
          }),
        );
    const paths = yield* readPaths(
      "--path-format=absolute",
      "--git-path",
      "index",
      "--git-common-dir",
      "--show-toplevel",
    );
    if (paths === null || (paths.exitCode !== 0 && isNonRepositoryGitStderr(paths.stderr))) {
      return NON_REPOSITORY_STATUS_DETAILS;
    }
    // Older Git may echo the flag. Newlines in paths also require the separate lookups.
    const fields = paths.stdout.replace(/\n$/, "").split("\n");
    const [index, commonDir, root] =
      paths.exitCode === 0 && fields.length === 3 && fields.every(path.isAbsolute) ? fields : [];
    const indexResult = index === undefined ? yield* readPaths("--git-path", "index") : undefined;
    if (indexResult === null) return NON_REPOSITORY_STATUS_DETAILS;
    const indexPath =
      index ?? (indexResult?.exitCode === 0 ? indexResult.stdout.replace(/\n$/, "") : undefined);
    if (indexPath) {
      const lockPath = `${path.resolve(cwd, indexPath)}.lock`;
      const lockError = new GitCommandError({
        operation: "GitVcsDriver.statusDetails.indexPath",
        command: "git",
        cwd,
        detail: "Git index is locked. Status will resume when the index lock is removed.",
      });
      // Status can succeed while locked, repeatedly running LFS clean filters without caching.
      if (
        yield* fileSystem.exists(lockPath).pipe(
          Effect.mapError(
            (cause) =>
              new GitCommandError({
                ...lockError,
                detail: "Failed to check the Git index lock.",
                cause,
              }),
          ),
        )
      ) {
        return yield* lockError;
      }
    }
    const repositoryPaths =
      commonDir && root
        ? {
            gitCommonDir: yield* fileSystem
              .realPath(commonDir)
              .pipe(Effect.orElseSucceed(() => path.normalize(commonDir))),
            worktreeRoot: path.normalize(root),
          }
        : yield* ops
            .resolveRepositoryPaths(cwd)
            .pipe(Effect.catchTags({ GitCommandError: () => Effect.succeed(null) }));
    const statusCacheKey = repositoryPaths?.gitCommonDir;
    const refsGeneration =
      statusCacheKey === undefined ? undefined : ops.currentListRefsGeneration(statusCacheKey);
    const readStatus = ops
      .executeGitWithStableDiagnostics("GitVcsDriver.statusDetails.status", cwd, statusArgs, {
        allowNonZeroExit: true,
        maxOutputBytes: REVIEW_METADATA_MAX_OUTPUT_BYTES,
      })
      .pipe(
        Effect.catchTags({
          GitCommandError: (error) =>
            isMissingGitCwdError(error) ? Effect.succeed(null) : Effect.fail(error),
        }),
      );
    // Porcelain diff rewrites indexes despite GIT_OPTIONAL_LOCKS=0; plumbing with -M preserves rename detection.
    const readNumstat = (ref: string) =>
      ops.executeGitWithStableDiagnostics(
        "GitVcsDriver.statusDetails.numstat",
        cwd,
        ["diff-index", "-M", "--numstat", "-z", ref, "--"],
        { allowNonZeroExit: true, maxOutputBytes: REVIEW_METADATA_MAX_OUTPUT_BYTES },
      );
    // diff-index does not read status output, so both spawn together; a non-repository discards it.
    const [statusResult, numstatResult, [hasPrimaryRemote, defaultBranch]] = yield* Effect.all(
      [
        readStatus,
        readNumstat("HEAD").pipe(
          Effect.filterOrElse(
            (result) => result.exitCode === 0 || !isUnbornHeadStderr(result.stderr),
            () => Effect.flatMap(ops.readEmptyTreeHash(cwd), readNumstat),
          ),
          Effect.flatMap((result) => {
            if (result.exitCode === 0) return Effect.succeed(parseNumstat(result.stdout));
            return Effect.fail(
              new GitCommandError({
                ...gitCommandContext({
                  operation: "GitVcsDriver.statusDetails.numstat",
                  cwd,
                  args: ["diff-index", "-M", "--numstat", "-z", "HEAD", "--"],
                }),
                detail: "git diff-index HEAD --numstat failed.",
                exitCode: result.exitCode,
                stdoutLength: result.stdout.length,
                stderrLength: result.stderr.length,
              }),
            );
          }),
          Effect.result,
        ),
        (statusCacheKey
          ? Cache.get(primaryRemoteExistsCache, statusCacheKey)
          : ops.listRemoteNames(cwd).pipe(Effect.map((remoteNames) => remoteNames.length > 0))
        ).pipe(
          Effect.orElseSucceed(() => false),
          Effect.flatMap((hasRemote) =>
            (hasRemote
              ? statusCacheKey
                ? Cache.get(defaultBranchCache, statusCacheKey)
                : ops.resolvePrimaryDefaultBranchName(cwd)
              : Effect.succeed(null)
            ).pipe(
              Effect.orElseSucceed(() => null),
              Effect.map((defaultBranch) => [hasRemote, defaultBranch] as const),
            ),
          ),
        ),
      ],
      { concurrency: "unbounded" },
    );
    if (statusResult === null) {
      return NON_REPOSITORY_STATUS_DETAILS;
    }

    if (statusResult.exitCode !== 0) {
      if (isNonRepositoryGitStderr(statusResult.stderr)) {
        return NON_REPOSITORY_STATUS_DETAILS;
      }
      return yield* new GitCommandError({
        ...gitCommandContext({
          operation: "GitVcsDriver.statusDetails.status",
          cwd,
          args: statusArgs,
        }),
        detail: "Git status failed.",
        exitCode: statusResult.exitCode,
        stdoutLength: statusResult.stdout.length,
        stderrLength: statusResult.stderr.length,
      });
    }

    const numstatEntries = yield* Effect.fromResult(numstatResult);
    const statusStdout = statusResult.stdout;

    let refName: string | null = null;
    let upstreamRef: string | null = null;
    // Git omits branch.ab when the upstream ref is gone, e.g. deleted after its PR merged,
    // and also for an unborn HEAD, which can still track a fetched upstream.
    let upstreamRefExists = false;
    let isUnbornHead = false;
    let headOid: string | null = null;
    let aheadCount = 0;
    let behindCount = 0;
    let aheadOfDefaultCount = 0;
    let hasWorkingTreeChanges = false;
    const changedFilesWithoutNumstat = new Set<string>();
    const untrackedRoots: string[] = [];

    const statusRecords = statusStdout.split("\0");
    for (let index = 0; index < statusRecords.length; index++) {
      const line = statusRecords[index]!;
      if (line === "# branch.oid (initial)") {
        isUnbornHead = true;
        continue;
      }
      if (line.startsWith("# branch.oid ")) {
        headOid = line.slice("# branch.oid ".length).trim();
        continue;
      }
      if (line.startsWith("# branch.head ")) {
        const value = trimAsciiWhitespace(line.slice("# branch.head ".length));
        // `(unknown)` is printed while HEAD names no resolvable branch, e.g. mid-`git clone`.
        refName = value === "(detached)" || value === "(unknown)" ? null : value;
        continue;
      }
      if (line.startsWith("# branch.upstream ")) {
        const value = trimAsciiWhitespace(line.slice("# branch.upstream ".length));
        upstreamRef = value.length > 0 ? value : null;
        continue;
      }
      if (line.startsWith("# branch.ab ")) {
        upstreamRefExists = true;
        if (includeDivergence) {
          const parsed = parseBranchAb(line.slice("# branch.ab ".length).trim());
          aheadCount = parsed.ahead;
          behindCount = parsed.behind;
        }
        continue;
      }
      if (line.length > 0 && !line.startsWith("#")) {
        hasWorkingTreeChanges = true;
        const pathValue = parsePorcelainPath(line);
        if (pathValue) {
          changedFilesWithoutNumstat.add(pathValue);
          if (line.startsWith("? ")) untrackedRoots.push(pathValue);
        }
        // A rename record is followed by its original path as a separate record. Listing it
        // keeps the deletion selectable when committing only some files.
        if (line.startsWith("2 ")) {
          const originalPath = statusRecords[++index];
          if (originalPath) changedFilesWithoutNumstat.add(originalPath);
        }
      }
    }

    if (commonDir && root && repositoryPaths?.worktreeRoot) {
      const { gitCommonDir, worktreeRoot } = repositoryPaths;
      const cacheKey = ops.normalizeRepositoryPathsCacheKey(cwd);
      if (!(yield* Cache.has(ops.repositoryPathsCache, cacheKey))) {
        const isAtRepositoryRoot = yield* fileSystem.realPath(cwd).pipe(
          Effect.map((physicalCwd) => path.relative(worktreeRoot, physicalCwd) === ""),
          Effect.orElseSucceed(() => undefined),
        );
        if (
          ops.currentListRefsGeneration(gitCommonDir) === refsGeneration &&
          !(yield* Cache.has(ops.repositoryPathsCache, cacheKey))
        ) {
          yield* Cache.set(ops.repositoryPathsCache, cacheKey, {
            gitCommonDir,
            worktreeRoot,
            isAtRepositoryRoot,
          });
        }
      }
    }

    if (!upstreamRefExists && !isUnbornHead) upstreamRef = null;

    const isDefaultBranch =
      refName !== null &&
      (refName === defaultBranch ||
        (defaultBranch === null && (refName === "main" || refName === "master")));
    const needsFallbackAhead = includeDivergence && !upstreamRef && refName !== null;
    const needsAheadOfDefault = includeDivergence && refName !== null && !isDefaultBranch;
    const [baseAheadCount, branchChanges] = yield* Effect.all(
      [
        refName !== null && (needsFallbackAhead || needsAheadOfDefault)
          ? ops.computeAheadCountAgainstBase(cwd, refName).pipe(Effect.orElseSucceed(() => 0))
          : Effect.succeed(0),
        options?.includeBranchChanges
          ? ops
              .readBranchChangeTotals(repositoryPaths?.worktreeRoot ?? cwd, refName, {
                untrackedRoots,
                headOid,
                ...(index ? { indexPath: index } : {}),
              })
              .pipe(Effect.orElseSucceed(() => undefined))
          : Effect.undefined,
      ],
      { concurrency: "unbounded" },
    );

    if (needsFallbackAhead) {
      aheadCount = baseAheadCount;
      behindCount = 0;
    }
    if (needsAheadOfDefault) {
      aheadOfDefaultCount = baseAheadCount;
    }

    const fileStatMap = new Map<string, { insertions: number; deletions: number }>();
    for (const entry of numstatEntries) {
      const stat = fileStatMap.get(entry.path) ?? { insertions: 0, deletions: 0 };
      stat.insertions += entry.additions;
      stat.deletions += entry.deletions;
      fileStatMap.set(entry.path, stat);
    }

    let insertions = 0;
    let deletions = 0;
    const files = Array.from(fileStatMap.entries()).map(([filePath, stat]) => {
      insertions += stat.insertions;
      deletions += stat.deletions;
      return { path: filePath, insertions: stat.insertions, deletions: stat.deletions };
    });

    for (const filePath of changedFilesWithoutNumstat) {
      if (fileStatMap.has(filePath)) continue;
      files.push({ path: filePath, insertions: 0, deletions: 0 });
    }
    files.sort((a, b) => a.path.localeCompare(b.path));

    return {
      isRepo: true,
      hasOriginRemote: hasPrimaryRemote,
      isDefaultBranch,
      branch: refName,
      upstreamRef,
      hasWorkingTreeChanges,
      workingTree: {
        ...(repositoryPaths?.worktreeRoot ? { rootPath: repositoryPaths.worktreeRoot } : {}),
        files,
        insertions,
        deletions,
      },
      ...(branchChanges ? { branchChanges } : {}),
      hasUpstream: upstreamRef !== null,
      aheadCount,
      behindCount,
      aheadOfDefaultCount,
    };
  });

  const statusDetailsLocal: GitVcsDriver.GitVcsDriver["Service"]["statusDetailsLocal"] = Effect.fn(
    "statusDetailsLocal",
  )(function* (cwd, options) {
    return yield* readStatusDetailsLocal(cwd, options);
  });

  const refreshStatusUpstream = (cwd: string) =>
    ops.refreshStatusUpstreamIfStale(cwd).pipe(
      Effect.catchTags({
        GitCommandError: (error) =>
          isMissingGitCwdError(error) ? Effect.void : Effect.fail(error),
      }),
      Effect.ignoreCause({ log: true }),
    );

  const statusDetails: GitVcsDriver.GitVcsDriver["Service"]["statusDetails"] = Effect.fn(
    "statusDetails",
  )(function* (cwd) {
    yield* refreshStatusUpstream(cwd);
    return yield* readStatusDetailsLocal(cwd);
  });

  const upstreamDivergence: GitVcsDriver.GitVcsDriver["Service"]["upstreamDivergence"] = Effect.fn(
    "GitVcsDriver.upstreamDivergence",
  )(function* (cwd) {
    const details = yield* statusDetailsRemote(cwd, { refreshUpstream: false });
    return details.hasUpstream && details.branch !== null
      ? {
          refName: details.branch,
          aheadCount: details.aheadCount,
          behindCount: details.behindCount,
          details,
        }
      : null;
  });

  return {
    upstreamDivergence,
    primaryRemoteExistsCache,
    invalidateStatusStaticCaches,
    statusDetailsLocal,
    statusDetails,
    statusDetailsRemote,
    readStatusForPush: (cwd) => statusDetailsRemote(cwd, { includeAheadOfDefault: false }, true),
  } satisfies Pick<
    GitVcsDriverCoreOps,
    | "upstreamDivergence"
    | "primaryRemoteExistsCache"
    | "invalidateStatusStaticCaches"
    | "statusDetailsLocal"
    | "statusDetails"
    | "statusDetailsRemote"
    | "readStatusForPush"
  >;
});
