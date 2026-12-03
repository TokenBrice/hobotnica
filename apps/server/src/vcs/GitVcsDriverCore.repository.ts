import * as Cache from "effect/Cache";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { GitCommandError } from "@hobotnica/contracts";
import type * as GitVcsDriver from "./GitVcsDriver.ts";
import { gitCommandContext, isNonRepositoryGitStderr } from "./GitVcsDriverCore.failures.ts";
import { branchNameFromHeadRef } from "./GitVcsDriverCore.parsing.ts";
import type { GitVcsDriverCoreOps, GitVcsDriverCoreSession } from "./GitVcsDriverCore.session.ts";

export const REPOSITORY_PATHS_CACHE_CAPACITY = 2_048;
const REPOSITORY_PATHS_CACHE_TTL = Duration.minutes(10);
const REPOSITORY_PATHS_REFRESH_COALESCE_TTL = Duration.seconds(5);
const NON_REPOSITORY_PATHS_CACHE_TTL = Duration.seconds(1);

export interface GitRepositoryPaths {
  readonly gitCommonDir: string;
  readonly worktreeRoot: string | null;
  readonly isAtRepositoryRoot: boolean | undefined;
}

export const makeRepository = Effect.fnUntraced(function* ({ ctx, ops }: GitVcsDriverCoreSession) {
  const { fileSystem, path } = ctx;

  const resolveGitCommonDirOutput = Effect.fn("resolveGitCommonDirOutput")(function* (
    cwd: string,
    commonDirOutput: string,
  ) {
    // Git reports relative paths from the physical cwd, which can differ from a symlink.
    const physicalCwd = yield* fileSystem.realPath(cwd).pipe(Effect.orElseSucceed(() => cwd));
    const resolvedGitCommonDir = path.isAbsolute(commonDirOutput)
      ? path.normalize(commonDirOutput)
      : path.resolve(physicalCwd, commonDirOutput);
    return yield* fileSystem
      .realPath(resolvedGitCommonDir)
      .pipe(Effect.orElseSucceed(() => resolvedGitCommonDir));
  });

  const readGitCommonDir = Effect.fn("readGitCommonDir")(function* (cwd: string) {
    const commonDirResult = yield* ops.executeGitWithStableDiagnostics(
      "GitVcsDriver.resolveRepositoryPaths.commonDir",
      cwd,
      ["rev-parse", "--git-common-dir"],
      {
        timeoutMs: 5_000,
        allowNonZeroExit: true,
      },
    );
    if (commonDirResult.exitCode !== 0) {
      const stderr = commonDirResult.stderr.trim();
      if (isNonRepositoryGitStderr(stderr)) {
        return null;
      }
      return yield* new GitCommandError({
        ...gitCommandContext({
          operation: "GitVcsDriver.resolveRepositoryPaths.commonDir",
          cwd,
          args: ["rev-parse", "--git-common-dir"],
        }),
        detail: "Failed to resolve the Git common directory.",
        exitCode: commonDirResult.exitCode,
        stdoutLength: commonDirResult.stdout.length,
        stderrLength: commonDirResult.stderr.length,
      });
    }

    return yield* resolveGitCommonDirOutput(cwd, commonDirResult.stdout.replace(/\n$/, ""));
  });

  const normalizeWorktreeRootOutput = (cwd: string, output: string) =>
    output.length > 0
      ? path.normalize(path.isAbsolute(output) ? output : path.resolve(cwd, output))
      : null;

  const readWorktreeRoot = Effect.fn("readWorktreeRoot")(function* (cwd: string) {
    const result = yield* ops.executeGit(
      "GitVcsDriver.resolveRepositoryPaths.worktreeRoot",
      cwd,
      ["rev-parse", "--show-toplevel"],
      {
        timeoutMs: 5_000,
        allowNonZeroExit: true,
      },
    );
    // Git terminates --show-toplevel with exactly one "\n" on every platform (stdout is
    // binary mode on Windows). Whitespace before it belongs to the path and must survive,
    // because this root becomes the editor target for every repository-relative status path.
    const output = result.stdout.endsWith("\n") ? result.stdout.slice(0, -1) : result.stdout;
    return result.exitCode === 0 ? normalizeWorktreeRootOutput(cwd, output) : null;
  });

  const readCurrentBranch = (operation: string, cwd: string) =>
    ops
      .executeGit(operation, cwd, ["symbolic-ref", "--quiet", "HEAD"], {
        timeoutMs: 5_000,
        allowNonZeroExit: true,
      })
      .pipe(
        Effect.map((result) =>
          result.exitCode === 0 ? branchNameFromHeadRef(result.stdout) : null,
        ),
      );

  const resolveRepositoryPathsUncached = Effect.fn("resolveRepositoryPathsUncached")(function* (
    cwd: string,
  ) {
    const layout = yield* ops.executeGitWithStableDiagnostics(
      "GitVcsDriver.resolveRepositoryPaths.layout",
      cwd,
      ["rev-parse", "--git-common-dir", "--show-toplevel"],
      { timeoutMs: 5_000, allowNonZeroExit: true },
    );
    // --show-toplevel fails outside a work tree (a bare repository), and a newline in either
    // path splits the output further; both fall back to separate reads.
    const fields = layout.stdout.replace(/\n$/, "").split("\n");
    const [commonDirOutput, worktreeRootOutput] =
      layout.exitCode === 0 && fields.length === 2 && fields.every((field) => field.length > 0)
        ? fields
        : [];
    const gitCommonDir =
      commonDirOutput === undefined
        ? yield* readGitCommonDir(cwd)
        : yield* resolveGitCommonDirOutput(cwd, commonDirOutput);
    if (gitCommonDir === null) return null;
    const worktreeRoot =
      worktreeRootOutput !== undefined
        ? normalizeWorktreeRootOutput(cwd, worktreeRootOutput)
        : layout.exitCode === 0
          ? yield* readWorktreeRoot(cwd)
          : null;
    // Git reports physical roots, so resolve project aliases before comparing.
    const isAtRepositoryRoot =
      worktreeRoot === null
        ? undefined
        : yield* fileSystem.realPath(cwd).pipe(
            Effect.map((physicalCwd) => path.relative(worktreeRoot, physicalCwd) === ""),
            Effect.orElseSucceed(() => undefined),
          );

    return {
      gitCommonDir,
      worktreeRoot,
      isAtRepositoryRoot,
    } satisfies GitRepositoryPaths;
  });

  const repositoryPathsCache = yield* Cache.makeWith(
    (cwd: string) => resolveRepositoryPathsUncached(cwd),
    {
      capacity: REPOSITORY_PATHS_CACHE_CAPACITY,
      timeToLive: Exit.match({
        onSuccess: (repositoryPaths) =>
          repositoryPaths === null ? NON_REPOSITORY_PATHS_CACHE_TTL : REPOSITORY_PATHS_CACHE_TTL,
        onFailure: () => Duration.zero,
      }),
    },
  );
  const repositoryPathsRefreshCache = yield* Cache.makeWith(
    (cwd: string) =>
      Cache.invalidate(repositoryPathsCache, cwd).pipe(
        Effect.andThen(Cache.get(repositoryPathsCache, cwd)),
      ),
    {
      capacity: REPOSITORY_PATHS_CACHE_CAPACITY,
      timeToLive: Exit.match({
        onSuccess: (repositoryPaths) =>
          repositoryPaths === null
            ? NON_REPOSITORY_PATHS_CACHE_TTL
            : REPOSITORY_PATHS_REFRESH_COALESCE_TTL,
        onFailure: () => Duration.zero,
      }),
    },
  );
  const normalizeRepositoryPathsCacheKey = (cwd: string) => path.normalize(path.resolve(cwd));
  const resolveRepositoryPaths = (cwd: string, refresh = false) => {
    const cacheKey = normalizeRepositoryPathsCacheKey(cwd);
    return Cache.get(refresh ? repositoryPathsRefreshCache : repositoryPathsCache, cacheKey);
  };

  const resolveGitCommonDir = Effect.fn("resolveGitCommonDir")(function* (cwd: string) {
    const repositoryPaths = yield* resolveRepositoryPaths(cwd);
    if (repositoryPaths !== null) {
      return repositoryPaths.gitCommonDir;
    }
    return yield* new GitCommandError({
      ...gitCommandContext({
        operation: "GitVcsDriver.resolveGitCommonDir",
        cwd,
        args: ["rev-parse", "--git-common-dir"],
      }),
      detail: "Cannot resolve a Git common directory outside a repository.",
    });
  });

  const resolveCommit: GitVcsDriver.GitVcsDriver["Service"]["resolveCommit"] = Effect.fn(
    "resolveCommit",
  )(function* (input) {
    const commitSha = yield* ops
      .runGitStdout("GitVcsDriver.resolveCommit", input.cwd, [
        "rev-parse",
        "--verify",
        `${input.revision}^{commit}`,
      ])
      .pipe(Effect.map((stdout) => stdout.trim()));

    return { commitSha };
  });
  return {
    readGitCommonDir,
    readCurrentBranch,
    repositoryPathsCache,
    repositoryPathsRefreshCache,
    normalizeRepositoryPathsCacheKey,
    resolveRepositoryPaths,
    resolveGitCommonDir,
    resolveCommit,
  } satisfies Pick<
    GitVcsDriverCoreOps,
    | "readGitCommonDir"
    | "readCurrentBranch"
    | "repositoryPathsCache"
    | "repositoryPathsRefreshCache"
    | "normalizeRepositoryPathsCacheKey"
    | "resolveRepositoryPaths"
    | "resolveGitCommonDir"
    | "resolveCommit"
  >;
});
