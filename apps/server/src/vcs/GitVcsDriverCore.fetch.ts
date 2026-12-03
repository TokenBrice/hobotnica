import * as Cache from "effect/Cache";
import * as Clock from "effect/Clock";
import * as Data from "effect/Data";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import { GitCommandError, trimAsciiWhitespace } from "@hobotnica/contracts";
import { parseRemoteRefWithRemoteNames } from "../git/remoteRefs.ts";
import type * as GitVcsDriver from "./GitVcsDriver.ts";
import {
  classifyGitFailure,
  fetchFailureDetail,
  gitCommandContext,
  gitFailureDetail,
  isRefLockFailure,
} from "./GitVcsDriverCore.failures.ts";
import { AwaitStatusFetch } from "./GitVcsDriverCore.process.ts";
import {
  type GitVcsDriverCoreOps,
  type GitVcsDriverCoreSession,
  STATUS_UPSTREAM_REFRESH_CACHE_CAPACITY,
  type StatusFetchState,
} from "./GitVcsDriverCore.session.ts";

// The fetch before `git worktree add` downloads everything the remote gained since
// the last fetch; on busy repositories that alone outlasts the 30s default.
const FETCH_REMOTE_TIMEOUT_MS = Duration.toMillis(Duration.minutes(5));
const STATUS_UPSTREAM_REFRESH_INTERVAL = Duration.seconds(15);
const STATUS_UPSTREAM_REFRESH_TIMEOUT = Duration.seconds(5);
const STATUS_UPSTREAM_FETCH_TIMEOUT = Duration.minutes(5);

const STATUS_UPSTREAM_REFRESH_FAILURE_BASE_COOLDOWN = Duration.seconds(30);
const STATUS_UPSTREAM_REFRESH_FAILURE_MAX_COOLDOWN = Duration.minutes(15);
const STATUS_UPSTREAM_REFRESH_ENV = Object.freeze({
  GCM_INTERACTIVE: "never",
  GIT_ASKPASS: "",
  GIT_TERMINAL_PROMPT: "0",
  SSH_ASKPASS: "",
  SSH_ASKPASS_REQUIRE: "never",
} satisfies NodeJS.ProcessEnv);

class StatusRemoteRefreshCacheKey extends Data.Class<{
  gitCommonDir: string;
  remoteName: string;
}> {}

function statusUpstreamRefreshFailureCooldown(consecutiveFailures: number): Duration.Duration {
  const exponent = Math.max(0, consecutiveFailures - 1);
  const cooldownMs =
    Duration.toMillis(STATUS_UPSTREAM_REFRESH_FAILURE_BASE_COOLDOWN) * Math.pow(2, exponent);
  return Duration.min(Duration.millis(cooldownMs), STATUS_UPSTREAM_REFRESH_FAILURE_MAX_COOLDOWN);
}

export const makeFetch = Effect.fnUntraced(function* ({
  ctx,
  state,
  ops,
}: GitVcsDriverCoreSession) {
  const { hostPlatform, fileSystem, path, automaticFetchInterval } = ctx;
  const { statusFetches, statusFetchProcesses, serviceScope } = state;

  // Makes Git write new objects to `privateObjects` and read the repository's. Lists every object
  // directory Git resolved (`count-objects -v` output) flat, since nesting the repository's objects
  // one level deeper can pass Git's depth limit.
  const privateObjectDirectoryEnv = (
    privateObjects: string,
    repositoryObjects: string,
    countObjects: string,
  ) => {
    // Git prints an entry C-quoted when it needs quoting; quote the rest the same way, so a
    // path holding the list separator stays one entry (Git 2.11.1+).
    const quoted = (entry: string) =>
      entry.startsWith('"') ? entry : `"${entry.replace(/[\\"]/g, "\\$&")}"`;
    const alternates = [
      repositoryObjects,
      ...countObjects
        .split("\n")
        .flatMap((line) =>
          line.startsWith("alternate: ") ? [line.slice("alternate: ".length)] : [],
        ),
    ];
    return {
      GIT_OBJECT_DIRECTORY: privateObjects,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: alternates
        .map(quoted)
        .join(hostPlatform === "win32" ? ";" : ":"),
    } satisfies NodeJS.ProcessEnv;
  };

  // Moves finished packs and loose objects into the repository, as Git's own quarantine does. A
  // pack's index goes last: Git reads a pack as soon as it sees the index.
  const adoptPrivateObjects = Effect.fn("GitVcsDriver.adoptPrivateObjects")(function* (
    privateObjects: string,
    repositoryObjects: string,
  ) {
    for (const directory of yield* fileSystem.readDirectory(privateObjects)) {
      if (directory !== "pack" && !/^[0-9a-f]{2}$/.test(directory)) continue;
      const names = (yield* fileSystem.readDirectory(path.join(privateObjects, directory)))
        .filter((name) => !name.startsWith("tmp_"))
        .toSorted((a, b) => Number(a.endsWith(".idx")) - Number(b.endsWith(".idx")));
      if (names.length === 0) continue;
      yield* fileSystem.makeDirectory(path.join(repositoryObjects, directory), {
        recursive: true,
      });
      for (const name of names) {
        const target = path.join(repositoryObjects, directory, name);
        if (yield* fileSystem.exists(target)) continue;
        yield* fileSystem.rename(path.join(privateObjects, directory, name), target);
      }
    }
  });

  const fetchRemoteForStatus = Effect.fn("GitVcsDriver.fetchRemoteForStatus.wait")(function* (
    gitCommonDir: string,
    remoteName: string,
  ) {
    const fetchCwd =
      path.basename(gitCommonDir) === ".git" ? path.dirname(gitCommonDir) : gitCommonDir;
    const fetchArgs = (mode: "--dry-run" | "--quiet") => [
      "--git-dir",
      gitCommonDir,
      "fetch",
      mode,
      "--no-tags",
      // FETCH_HEAD is written without a lock; overlapping a user's `git pull` makes that pull fail.
      "--no-write-fetch-head",
      "--",
      remoteName,
    ];
    const objectsPath = path.join(gitCommonDir, "objects");
    const fetchOptions = {
      fallbackErrorDetail: "Background Git fetch exited with a non-zero status.",
      timeoutMs: Duration.toMillis(STATUS_UPSTREAM_FETCH_TIMEOUT),
    };
    // A failed or killed fetch leaves its partial `tmp_pack_*` behind, and nothing tells it apart
    // from another Git process's. So the download goes to a directory only this fetch writes to,
    // named like Git's own quarantine so `git gc` prunes one a crash left. A dry run downloads
    // without moving refs, which must not point at objects the repository does not hold yet.
    const isolatedFetch = Effect.acquireUseRelease(
      fileSystem.makeTempDirectory({ directory: objectsPath, prefix: "tmp_objdir-hobotnica-" }),
      Effect.fnUntraced(function* (privateObjects) {
        const objectDirectories = yield* ops.runGitStdout(
          "GitVcsDriver.fetchRemoteForStatus.alternates",
          fetchCwd,
          ["--git-dir", gitCommonDir, "count-objects", "-v"],
        );
        const options = (writableObjects: string) => ({
          ...fetchOptions,
          env: {
            ...STATUS_UPSTREAM_REFRESH_ENV,
            ...privateObjectDirectoryEnv(writableObjects, objectsPath, objectDirectories),
          },
        });
        const { stderr } = yield* ops.executeGit(
          "GitVcsDriver.fetchRemoteForStatus.download",
          fetchCwd,
          fetchArgs("--dry-run"),
          options(privateObjects),
        );
        yield* adoptPrivateObjects(privateObjects, objectsPath);
        // A dry run names each ref it would move on stderr and is silent when none would.
        if (stderr.trim() === "") return;
        // This fetch may only move refs to objects the repository now holds. If the remote moved
        // on since the dry run it would download, so it gets an object directory where `pack` is
        // a file and every transfer is a pack: it then fails, moves nothing, and the next poll
        // downloads. Git reports the unreadable `pack` on stderr and carries on.
        const sealedObjects = path.join(privateObjects, "sealed");
        yield* fileSystem.makeDirectory(sealedObjects);
        yield* fileSystem.writeFileString(path.join(sealedObjects, "pack"), "");
        yield* ops
          .executeGit(
            "GitVcsDriver.fetchRemoteForStatus",
            fetchCwd,
            ["-c", "fetch.unpackLimit=1", ...fetchArgs("--quiet")],
            options(sealedObjects),
          )
          .pipe(
            Effect.ensuring(
              Effect.sync(() => {
                // A fetch may have moved some refs before returning an error.
                ops.bumpListRefsGeneration(gitCommonDir);
              }),
            ),
          );
      }),
      (privateObjects) =>
        fileSystem
          .remove(privateObjects, { recursive: true, force: true })
          .pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning(
                "Could not remove a background Git fetch's object directory",
                cause,
              ),
            ),
          ),
    ).pipe(
      Effect.mapError((error) =>
        error._tag === "GitCommandError"
          ? error
          : new GitCommandError({
              operation: "GitVcsDriver.fetchRemoteForStatus",
              command: "git fetch",
              cwd: fetchCwd,
              detail: "Background Git fetch could not use its object directory.",
              cause: error,
            }),
      ),
    );
    const key = `${gitCommonDir}\0${remoteName}`;
    const failure = statusRemoteRefreshFailures.get(key);
    if (failure && (yield* Clock.currentTimeMillis) < failure.retryAt) return;
    const fiber = yield* Effect.uninterruptible(
      Effect.gen(function* () {
        const pending = statusFetches.get(key);
        if (pending) return pending.fiber;
        const claimed = yield* Deferred.make<void>();
        const finished = yield* Deferred.make<boolean>();
        const state: StatusFetchState = { phase: "queued", claimed, finished };
        // Frequent poll deadlines and disconnected clients must not interrupt a
        // healthy writer. A separate safety limit prevents a hung transport from
        // occupying its worker slot indefinitely.
        const fetch = isolatedFetch.pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              statusRemoteRefreshFailures.delete(key);
            }),
          ),
          Effect.tapError(() => recordStatusRemoteRefreshFailure(key)),
          Effect.tapCause((cause) => Effect.logWarning("Background Git fetch failed", cause)),
        );
        const started = yield* Effect.raceFirst(
          Effect.uninterruptibleMask((restore) =>
            Effect.gen(function* () {
              if (state.phase !== "queued") return false;
              state.phase = "running";
              yield* restore(fetch);
              return true;
            }),
          ).pipe(statusFetchProcesses.withPermits(1)),
          Deferred.await(claimed).pipe(Effect.as(false)),
        ).pipe(
          Effect.flatMap((completed) =>
            completed
              ? Effect.void
              : Deferred.await(finished).pipe(
                  Effect.flatMap((succeeded) =>
                    succeeded ? Effect.void : fetch.pipe(statusFetchProcesses.withPermits(1)),
                  ),
                ),
          ),
          Effect.onExit(() =>
            Effect.sync(() => {
              if (statusFetches.get(key)?.state === state) statusFetches.delete(key);
            }),
          ),
          Effect.forkIn(serviceScope, { startImmediately: false, uninterruptible: false }),
        );
        statusFetches.set(key, { state, fiber: started });
        return started;
      }),
    );
    yield* Effect.annotateCurrentSpan("statusFetch.joining", true);
    const result = yield* Fiber.join(fiber).pipe(
      Effect.timeoutOption(STATUS_UPSTREAM_REFRESH_TIMEOUT),
    );
    if (Option.isNone(result)) {
      yield* Effect.logDebug(
        "Background Git fetch is still running; using the last fetched references.",
      );
    }
  });

  const statusRemoteRefreshFailures = new Map<string, { count: number; retryAt: number }>();
  const statusRemoteRefreshFailureKey = (cacheKey: StatusRemoteRefreshCacheKey) =>
    `${cacheKey.gitCommonDir}\0${cacheKey.remoteName}`;
  const recordStatusRemoteRefreshFailure = Effect.fn(
    "GitVcsDriver.recordStatusRemoteRefreshFailure",
  )(function* (key: string) {
    const nextCount = (statusRemoteRefreshFailures.get(key)?.count ?? 0) + 1;
    const now = yield* Clock.currentTimeMillis;
    statusRemoteRefreshFailures.delete(key);
    statusRemoteRefreshFailures.set(key, {
      count: nextCount,
      retryAt: now + Duration.toMillis(statusUpstreamRefreshFailureCooldown(nextCount)),
    });
    if (statusRemoteRefreshFailures.size > STATUS_UPSTREAM_REFRESH_CACHE_CAPACITY) {
      const oldestKey = statusRemoteRefreshFailures.keys().next().value;
      if (oldestKey !== undefined) {
        statusRemoteRefreshFailures.delete(oldestKey);
      }
    }
  });
  const refreshStatusRemoteCacheEntry = Effect.fn("refreshStatusRemoteCacheEntry")(function* (
    cacheKey: StatusRemoteRefreshCacheKey,
  ) {
    return yield* fetchRemoteForStatus(cacheKey.gitCommonDir, cacheKey.remoteName).pipe(
      Effect.as(true as const),
    );
  });

  const statusRemoteRefreshCache = yield* Cache.makeWith(refreshStatusRemoteCacheEntry, {
    capacity: STATUS_UPSTREAM_REFRESH_CACHE_CAPACITY,
    // Cache/back off failed fetches while status uses old refs; repeated mounts must not cause subprocess storms.
    timeToLive: (exit, cacheKey) =>
      Exit.isSuccess(exit)
        ? STATUS_UPSTREAM_REFRESH_INTERVAL
        : statusUpstreamRefreshFailureCooldown(
            statusRemoteRefreshFailures.get(statusRemoteRefreshFailureKey(cacheKey))?.count ?? 1,
          ),
  });

  // Returns the upstream remote name it read, or undefined when it did not read one.
  const refreshStatusUpstreamIfStale = Effect.fn("refreshStatusUpstreamIfStale")(function* (
    cwd: string,
    knownHeadRef?: string,
  ) {
    if (Duration.isZero(yield* automaticFetchInterval)) return undefined;
    const headRef =
      knownHeadRef ??
      (yield* ops
        .runGitStdout(
          "GitVcsDriver.refreshStatusUpstreamIfStale.headRef",
          cwd,
          ["symbolic-ref", "--quiet", "HEAD"],
          true,
        )
        .pipe(Effect.map(trimAsciiWhitespace)));
    if (headRef.length === 0) return undefined;
    const upstreamRemote = yield* ops.executeGit(
      "GitVcsDriver.refreshStatusUpstreamIfStale.upstreamRemote",
      cwd,
      ["for-each-ref", "--format=%(upstream:remotename)", headRef],
      { allowNonZeroExit: true },
    );
    if (upstreamRemote.exitCode !== 0) return undefined;
    const remoteName = trimAsciiWhitespace(upstreamRemote.stdout);
    // Empty means no upstream; `.` means the upstream is a local branch.
    if (remoteName.length === 0 || remoteName === ".") return remoteName;
    const gitCommonDir = yield* ops.resolveGitCommonDir(cwd);
    yield* Cache.get(
      statusRemoteRefreshCache,
      new StatusRemoteRefreshCacheKey({ gitCommonDir, remoteName }),
    ).pipe(Effect.ignore);
    if (!(yield* AwaitStatusFetch)) return;
    // The cache returns after five seconds while the fetch keeps running.
    const pending = statusFetches.get(`${gitCommonDir}\0${remoteName}`);
    if (pending) yield* Fiber.await(pending.fiber);
    return remoteName;
  });

  // Resolves false when the remote has no such branch.
  const fetchRemote = Effect.fn("fetchRemote")(function* (input: GitVcsDriver.GitFetchRemoteInput) {
    const branch =
      parseRemoteRefWithRemoteNames(input.refName, [input.remoteName])?.branchName ?? input.refName;
    const args = [
      "fetch",
      "--quiet",
      "--no-tags",
      "--",
      input.remoteName,
      `+refs/heads/${branch}:refs/remotes/${input.remoteName}/${branch}`,
    ];
    const fallbackErrorDetail = `git fetch ${input.remoteName} failed`;
    const run = ops.executeGitWithStableDiagnostics("GitVcsDriver.fetchRemote", input.cwd, args, {
      env: STATUS_UPSTREAM_REFRESH_ENV,
      fallbackErrorDetail,
      timeoutMs: FETCH_REMOTE_TIMEOUT_MS,
      allowNonZeroExit: true,
    });
    // Another fetch in the same repository, such as the background status
    // poll, can win the race for a remote-tracking ref. The loser fails, but
    // the ref is free again by the time a rerun needs it, so retry once.
    const result = yield* run.pipe(
      Effect.filterOrElse(
        (result) => !(result.exitCode !== 0 && isRefLockFailure(result.stderr)),
        (_result) => run,
      ),
    );
    if (result.exitCode === 0) return true;
    if (
      result.stderr.split(/\r?\n/).includes(`fatal: couldn't find remote ref refs/heads/${branch}`)
    ) {
      return false;
    }
    return yield* new GitCommandError({
      ...gitCommandContext({ operation: "GitVcsDriver.fetchRemote", cwd: input.cwd, args }),
      detail: fetchFailureDetail(result.stderr) ?? fallbackErrorDetail,
      ...(result.exitCode === null ? {} : { exitCode: result.exitCode }),
      stdoutLength: result.stdout.length,
      stderrLength: result.stderr.length,
    });
  });

  const resolveRemoteTrackingCommit: GitVcsDriver.GitVcsDriver["Service"]["resolveRemoteTrackingCommit"] =
    Effect.fn("resolveRemoteTrackingCommit")(function* (input) {
      const remoteNames = yield* ops.listRemoteNames(input.cwd);
      const parsedRemoteRef = parseRemoteRefWithRemoteNames(
        input.refName,
        remoteNames.toSorted((left, right) => right.length - left.length),
      );
      const remoteRefName =
        parsedRemoteRef?.remoteRef ?? `${input.fallbackRemoteName}/${input.refName}`;
      const commitSha = yield* ops
        .runGitStdout("GitVcsDriver.resolveRemoteTrackingCommit", input.cwd, [
          "rev-parse",
          "--verify",
          `refs/remotes/${remoteRefName}^{commit}`,
        ])
        .pipe(Effect.map((stdout) => stdout.trim()));

      return { commitSha, remoteRefName };
    });

  const resolveWorktreeBaseRemote: GitVcsDriver.GitVcsDriver["Service"]["resolveWorktreeBaseRemote"] =
    Effect.fn("resolveWorktreeBaseRemote")(function* (input) {
      const remoteNames = (yield* ops.listRemoteNames(input.cwd)).toSorted(
        (left, right) => right.length - left.length,
      );
      // Upstream atoms read config even before the tracking ref has been fetched.
      // Match the exact local ref: for-each-ref also returns its descendants.
      const localBranch = yield* ops
        .runGitStdout("GitVcsDriver.resolveWorktreeBaseRemote", input.cwd, [
          "for-each-ref",
          "--format=%(refname)\t%(upstream:remotename)\t%(upstream:remoteref)",
          `refs/heads/${input.refName}`,
        ])
        .pipe(
          Effect.map((stdout) =>
            stdout
              .split("\n")
              .map((line) => line.split("\t"))
              .find(([refName]) => refName === `refs/heads/${input.refName}`),
          ),
        );
      let target: { remoteName: string; branchName: string } | null;
      if (localBranch) {
        // A remote of "." tracks another local branch; it is not a remote name.
        const [, remoteName = "", merge = ""] = localBranch;
        target =
          remoteNames.includes(remoteName) && merge.startsWith("refs/heads/")
            ? { remoteName, branchName: merge.slice("refs/heads/".length) }
            : null;
      } else {
        target = parseRemoteRefWithRemoteNames(input.refName, remoteNames);
      }
      const { remoteName, branchName } = target ?? {
        remoteName: "origin",
        branchName: input.refName,
      };
      // `<remote>/HEAD` is the remote's default-branch pointer, not a branch it can serve, and
      // a revision expression such as `HEAD~1`, `@{-1}` or `:/text` is no branch name at all.
      return remoteNames.includes(remoteName) &&
        branchName !== "HEAD" &&
        !branchName.startsWith("-") &&
        !/[\x00-\x20\x7f~^:?*[\\]|\.\.|@\{/.test(branchName)
        ? { remoteName, branchName }
        : null;
    });

  const fetchWorktreeBaseCommit: GitVcsDriver.GitVcsDriver["Service"]["fetchWorktreeBaseCommit"] =
    Effect.fn("fetchWorktreeBaseCommit")(function* (input) {
      const target = input.remote ?? (yield* resolveWorktreeBaseRemote(input));
      if (target === null) return null;
      const { remoteName, branchName } = target;
      const remoteRefName = `${remoteName}/${branchName}`;
      // A missing remote branch can leave a stale tracking ref; never resolve it.
      if (!(yield* fetchRemote({ cwd: input.cwd, remoteName, refName: remoteRefName }))) {
        return null;
      }
      const resolved = yield* ops.executeGit(
        "GitVcsDriver.fetchWorktreeBaseCommit",
        input.cwd,
        ["rev-parse", "--verify", "--quiet", `refs/remotes/${remoteRefName}^{commit}`],
        { allowNonZeroExit: true },
      );
      return resolved.exitCode === 0 ? { commitSha: resolved.stdout.trim(), remoteRefName } : null;
    });

  const fetchRemoteBranch: GitVcsDriver.GitVcsDriver["Service"]["fetchRemoteBranch"] = Effect.fn(
    "fetchRemoteBranch",
  )(function* (input) {
    yield* ops.runGit("GitVcsDriver.fetchRemoteBranch.fetch", input.cwd, [
      "fetch",
      "--quiet",
      "--no-tags",
      "--",
      input.remoteName,
      `+refs/heads/${input.remoteBranch}:refs/remotes/${input.remoteName}/${input.remoteBranch}`,
    ]);

    const localBranchAlreadyExists = yield* ops.branchExists(input.cwd, input.localBranch);
    const targetRef = `${input.remoteName}/${input.remoteBranch}`;
    if (!localBranchAlreadyExists) {
      return yield* ops.createBranchAt(
        "GitVcsDriver.fetchRemoteBranch.materialize",
        { cwd: input.cwd, branch: input.localBranch, startPoint: targetRef },
        "git branch create failed",
      );
    }
    yield* ops.runGit(
      "GitVcsDriver.fetchRemoteBranch.materialize",
      input.cwd,
      ["branch", "--force", "--", input.localBranch, targetRef],
      { writesSharedConfig: true },
    );
  });

  const fetchRemoteTrackingBranch: GitVcsDriver.GitVcsDriver["Service"]["fetchRemoteTrackingBranch"] =
    Effect.fn("fetchRemoteTrackingBranch")(function* (input) {
      // Storage cleanup runs this every sweep, and a killed fetch strands a `tmp_pack_*`.
      const args = [
        "fetch",
        "--quiet",
        "--no-tags",
        "--",
        input.remoteName,
        `+refs/heads/${input.remoteBranch}:refs/remotes/${input.remoteName}/${input.remoteBranch}`,
      ];
      const result = yield* ops.executeGitWithStableDiagnostics(
        "GitVcsDriver.fetchRemoteTrackingBranch",
        input.cwd,
        args,
        { timeoutMs: FETCH_REMOTE_TIMEOUT_MS, allowNonZeroExit: true },
      );
      if (result.exitCode === 0) return;
      const reason = classifyGitFailure(result.stderr);
      return yield* new GitCommandError({
        ...gitCommandContext({
          operation: "GitVcsDriver.fetchRemoteTrackingBranch",
          cwd: input.cwd,
          args,
        }),
        ...(reason === null ? {} : { reason }),
        detail: fetchFailureDetail(result.stderr) ?? gitFailureDetail(reason),
        ...(result.exitCode === null ? {} : { exitCode: result.exitCode }),
        stdoutLength: result.stdout.length,
        stderrLength: result.stderr.length,
      });
    });
  // The pull owns the span and the scope that completes the claim.
  const waitForStatusFetchBeforePull = Effect.fnUntraced(function* (
    cwd: string,
    remote: string,
    fetchedUpstreamOnly: () => boolean,
  ) {
    const gitCommonDir = yield* ops.resolveGitCommonDir(cwd);
    const pending = statusFetches.get(`${gitCommonDir}\0${remote}`);
    // The status wait can finish while its fetch still owns reference locks.
    // Let our existing writer finish before starting the pull's fetch.
    if (pending) {
      const claimed = yield* Effect.uninterruptible(
        Effect.gen(function* () {
          if (pending.state.phase !== "queued") return false;
          pending.state.phase = "claimed";
          yield* Effect.addFinalizer((exit) =>
            Deferred.succeed(
              pending.state.finished,
              Exit.isSuccess(exit) && !fetchedUpstreamOnly(),
            ),
          );
          yield* Deferred.succeed(pending.state.claimed, undefined);
          return true;
        }),
      );
      if (!claimed) yield* Fiber.await(pending.fiber);
    }
  });

  return {
    waitForStatusFetchBeforePull,
    refreshStatusUpstreamIfStale,
    resolveRemoteTrackingCommit,
    resolveWorktreeBaseRemote,
    fetchWorktreeBaseCommit,
    fetchRemoteBranch,
    fetchRemoteTrackingBranch,
  } satisfies Pick<
    GitVcsDriverCoreOps,
    | "waitForStatusFetchBeforePull"
    | "refreshStatusUpstreamIfStale"
    | "resolveRemoteTrackingCommit"
    | "resolveWorktreeBaseRemote"
    | "fetchWorktreeBaseCommit"
    | "fetchRemoteBranch"
    | "fetchRemoteTrackingBranch"
  >;
});
