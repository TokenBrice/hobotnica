// @effect-diagnostics nodeBuiltinImport:off -- Git's index lock must be acquired and released synchronously.
import * as NodeFS from "node:fs";

import * as Cache from "effect/Cache";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Digest from "effect/crypto/Digest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import { GitCommandError, PROJECT_FILE_NAMES } from "@hobotnica/contracts";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import { parseProjectFile } from "@hobotnica/shared/projectFile";
import { resolveProjectFileBackedSetting } from "@hobotnica/shared/projectSettings";
import { resolveWorktreesDirectory } from "../worktreesDirectory.ts";
import type * as GitVcsDriver from "./GitVcsDriver.ts";
import { branchBaseConfigKey } from "./GitVcsDriverCore.baseBranch.ts";
import {
  gitCommandContext,
  isMissingWorktreeStderr,
  refuseOptionLikeRefName,
  worktreeOperationMarkers,
} from "./GitVcsDriverCore.failures.ts";
import {
  parseGitCheckoutProgressLine,
  parseWorktreeBranchPaths,
  splitNullSeparatedGitStdoutPaths,
  splitNullSeparatedPaths,
} from "./GitVcsDriverCore.parsing.ts";
import {
  type ExecuteGitOptions,
  type GitVcsDriverCoreOps,
  type GitVcsDriverCoreSession,
  LIST_REFS_SNAPSHOT_CACHE_CAPACITY,
} from "./GitVcsDriverCore.session.ts";
import { removeEmptyDirectory, type RemoveEmptyDirectoryError } from "./removeEmptyDirectory.ts";
import { removeLinkedWorktree } from "./worktreeRemoval.ts";

const WORKTREE_INDEX_REFRESH_TIMEOUT_MS = Duration.toMillis(Duration.minutes(5));
const WORKTREE_REMOVE_TIMEOUT_MS = Duration.toMillis(Duration.minutes(5));

// Git can read a sibling's empty commondir before writing anything or running a hook.
const STOPPED_AT_UNFINISHED_WORKTREE =
  /^(?:Preparing worktree [^\r\n]*\r?\n)?fatal: failed to read (?:[^\r\n]*\/)?worktrees\/[^/\r\n]+\/commondir: [^\r\n]+\r?\n?$/;

export const makeWorktrees = Effect.fnUntraced(function* ({
  ctx,
  state,
  ops,
}: GitVcsDriverCoreSession) {
  const { path, fileSystem, worktreesDir, digest, random } = ctx;
  const { serviceScope } = state;

  // Pre-2.36 Git rejects worktree list -z; normalize its line fallback to NUL records.
  const executeWorktreeList = Effect.fn("executeWorktreeList")(function* (
    operation: string,
    cwd: string,
    gitArgs: readonly string[],
    options: ExecuteGitOptions = {},
  ) {
    const args = [...gitArgs, "worktree", "list", "--porcelain"];
    const result = yield* ops.executeGit(operation, cwd, [...args, "-z"], {
      ...options,
      allowNonZeroExit: true,
    });
    if (result.exitCode === 0) return result;
    const lineResult = yield* ops.executeGit(operation, cwd, args, options);
    return { ...lineResult, stdout: lineResult.stdout.replaceAll("\n", "\0") };
  });

  const readWorktreeBranchPaths = Effect.fn("GitVcsDriver.readWorktreeBranchPaths")(function* (
    gitCommonDir: string,
  ) {
    const cwd = path.basename(gitCommonDir) === ".git" ? path.dirname(gitCommonDir) : gitCommonDir;
    const result = yield* executeWorktreeList(
      "GitVcsDriver.readWorktreeBranchPaths",
      cwd,
      ["--git-dir", gitCommonDir],
      { allowNonZeroExit: true, maxOutputBytes: 16 * 1024 * 1024 },
    );
    if (result.exitCode !== 0) return null;

    const entries = [...parseWorktreeBranchPaths(result.stdout)].map(
      ([branchName, worktreePath]) =>
        [branchName, path.normalize(path.resolve(worktreePath))] as const,
    );
    // Without core.worktree, Git reports a separate git dir as the main checkout.
    const normalizedGitCommonDir = path.normalize(path.resolve(gitCommonDir));
    const existing = yield* Effect.filter(
      entries,
      ([, worktreePath]) =>
        worktreePath === normalizedGitCommonDir
          ? Effect.succeed(false)
          : fileSystem.stat(worktreePath).pipe(
              Effect.as(true),
              Effect.orElseSucceed(() => false),
            ),
      { concurrency: 16 },
    );
    return {
      paths: new Map(existing),
      stamp: existing
        .map((entry) => JSON.stringify(entry))
        .sort()
        .join("\n"),
    };
  });

  // Share overlapping reads without retaining occupancy across external Git commands.
  const worktreeBranchPathsCache = yield* Cache.makeWith(readWorktreeBranchPaths, {
    capacity: LIST_REFS_SNAPSHOT_CACHE_CAPACITY,
    timeToLive: () => Duration.zero,
  });

  // A new worktree has no files yet, so hobotnica.json / t3.json and its pattern file come from the ref itself.
  const readProjectFileFromRef = Effect.fn("readProjectFileFromRef")(function* (
    cwd: string,
    ref: string,
  ) {
    for (const fileName of PROJECT_FILE_NAMES) {
      const result = yield* ops.executeGit(
        "GitVcsDriver.createWorktree.readProjectFile",
        cwd,
        ["show", `${ref}:${fileName}`],
        { allowNonZeroExit: true },
      );
      if (result.exitCode === 0) return { fileName, stdout: result.stdout };
    }
    return null;
  });

  const readWorktreeSparsePatterns = Effect.fn("readWorktreeSparsePatterns")(function* (
    cwd: string,
    refName: string,
  ) {
    // `git show` does not read a lone - as the previous checkout either.
    const ref = refName === "-" ? "@{-1}" : refName;
    const projectFile = yield* readProjectFileFromRef(cwd, ref);
    if (projectFile === null) return null;
    const file = parseProjectFile(projectFile.stdout);
    if (file === null) {
      yield* Effect.logWarning(
        `${projectFile.fileName} is invalid; checking out the full worktree`,
        {
          cwd,
          ref,
        },
      );
      return null;
    }
    if (file.worktreeSparsePatternsPath === undefined) return null;
    // Git reads <ref>:./path from the working directory, so keep the path repository-relative.
    const patternsPath = file.worktreeSparsePatternsPath.replace(/^(?:\.\/)+/, "");
    const patterns = patternsPath.split("/").includes("..")
      ? null
      : yield* ops.executeGit(
          "GitVcsDriver.createWorktree.readSparsePatterns",
          cwd,
          ["cat-file", "blob", `${ref}:${patternsPath}`],
          { allowNonZeroExit: true },
        );
    if (patterns === null || patterns.exitCode !== 0) {
      return yield* new GitCommandError({
        operation: "GitVcsDriver.createWorktree",
        command: "git worktree add",
        cwd,
        detail: `${projectFile.fileName} names the sparse-checkout pattern file "${file.worktreeSparsePatternsPath}", which is not a file in ${refName}.`,
      });
    }
    return patterns.stdout;
  });

  // A checkout stamps most files in the second it writes the index, and Git re-reads every file
  // stamped in the index's own second or later ("racily clean") on each status, diff and add.
  // T3's own git calls never rewrite a worktree's index, so refresh it once.
  const refreshNewWorktreeIndex = Effect.fn("refreshNewWorktreeIndex")(function* (
    worktreePath: string,
  ) {
    const indexPath = path.resolve(
      worktreePath,
      (yield* ops.runGitStdout("GitVcsDriver.createWorktree.indexPath", worktreePath, [
        "rev-parse",
        "--git-path",
        "index",
      ])).trim(),
    );
    const indexSecond = fileSystem.stat(indexPath).pipe(
      Effect.map(({ mtime }) => Option.map(mtime, (date) => Math.floor(date.getTime() / 1000))),
      Effect.orElseSucceed(() => Option.none<number>()),
    );
    // Older Git (such as 2.30) skips the write when racy entries merely check out clean.
    // A refresh re-reads every checked-out file, so allow five minutes outside shared permits.
    const refresh = (env?: NodeJS.ProcessEnv) =>
      ops.runGit(
        "GitVcsDriver.createWorktree.refreshIndex",
        worktreePath,
        ["update-index", "-q", "--refresh", "--force-write-index"],
        { timeoutMs: WORKTREE_INDEX_REFRESH_TIMEOUT_MS, env },
      );
    const checkoutSecond = yield* indexSecond;
    yield* refresh();
    const refreshedSecond = yield* indexSecond;
    if (
      Option.isNone(checkoutSecond) ||
      Option.isNone(refreshedSecond) ||
      refreshedSecond.value > checkoutSecond.value
    ) {
      return;
    }
    // The refresh finished within the checkout's second, so its index is just as racy. Wait that
    // second out (file timestamps can trail the clock by a kernel tick) and refresh again. Two
    // seconds or more means this clock does not match the file timestamps, as on a share stamped
    // by another machine, so it cannot say when that second ends.
    const checkoutTime = checkoutSecond.value;
    const delay = (checkoutTime + 1) * 1000 + 50 - (yield* Clock.currentTimeMillis);
    if (delay >= 2_000) return;
    if (delay <= 0) return yield* refresh();
    // Waiting here would hold up the thread's agent, and refreshing in place later would hold the
    // index lock while its setup script and agent run Git. So refresh a copy in the background and
    // take the lock only to swap it in, unless Git holds it or the index changed since the copy.
    const copyPath = `${indexPath}.t3-refresh`;
    const lockPath = `${indexPath}.lock`;
    const stamp = () => {
      const info = NodeFS.statSync(indexPath);
      return `${info.size}:${info.ino}:${info.mtimeMs}`;
    };
    const swapFailed = (cause: unknown) =>
      new GitCommandError({
        operation: "GitVcsDriver.createWorktree.swapRefreshedIndex",
        command: "swap refreshed index",
        cwd: worktreePath,
        detail: "Failed to swap the refreshed worktree index.",
        cause,
      });
    yield* Effect.gen(function* () {
      yield* Effect.sleep(Duration.millis(delay));
      const copied = yield* Effect.try({ try: stamp, catch: swapFailed });
      yield* fileSystem.copyFile(indexPath, copyPath);
      // Keep the checkout's timestamp so this refresh still re-reads the files stamped in it.
      yield* fileSystem.utimes(copyPath, checkoutTime, checkoutTime);
      yield* refresh({ GIT_INDEX_FILE: copyPath });
      // Synchronous, so a busy event loop cannot stretch the time a Git command finds the lock.
      // link fails when the lock exists; once it is ours, release it on any failure.
      yield* Effect.try({
        try: () => {
          NodeFS.linkSync(copyPath, lockPath);
          try {
            if (stamp() === copied) NodeFS.renameSync(lockPath, indexPath);
            else NodeFS.rmSync(lockPath);
          } catch (cause) {
            NodeFS.rmSync(lockPath, { force: true });
            throw cause;
          }
        },
        catch: swapFailed,
      });
    }).pipe(
      Effect.ensuring(fileSystem.remove(copyPath).pipe(Effect.ignore)),
      Effect.ignore({ log: "Debug" }),
      Effect.forkIn(serviceScope),
    );
  });

  // Git writes the lock reason during registration, before checkout or user hooks can run.
  const releaseWorktreeRegistration = Effect.fn("releaseWorktreeRegistration")(function* (
    cwd: string,
    reason: string,
    discard?: { path: string; ref: string; commit: string },
  ) {
    const commonDir = yield* ops.readGitCommonDir(cwd);
    if (commonDir === null) return;
    const registrations = path.join(commonDir, "worktrees");
    const entries = yield* fileSystem.readDirectory(registrations).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed([]),
      ),
    );
    for (const entry of entries) {
      const adminDir = path.join(registrations, entry);
      const locked = yield* fileSystem
        .readFileString(path.join(adminDir, "locked"))
        .pipe(Effect.orElseSucceed(() => ""));
      if (locked.replace(/\r?\n$/, "") !== reason) continue;
      // gitdir can be relative to the registration with worktree.useRelativePaths enabled.
      const gitdir = yield* fileSystem.readFileString(path.join(adminDir, "gitdir"));
      const gitFile = path.resolve(adminDir, gitdir.replace(/\r?\n$/, ""));
      const registered = path.dirname(gitFile);
      const clean =
        discard !== undefined &&
        (yield* Effect.gen(function* () {
          if (path.basename(gitFile) !== ".git") return false;
          if (
            (yield* fileSystem.realPath(registered)) !== (yield* fileSystem.realPath(discard.path))
          )
            return false;
          const actual = yield* ops.runGitStdout("GitVcsDriver.createWorktree.gitDir", registered, [
            "rev-parse",
            "--absolute-git-dir",
          ]);
          if (
            (yield* fileSystem.realPath(actual.replace(/\r?\n$/, ""))) !==
            (yield* fileSystem.realPath(adminDir))
          )
            return false;
          const head = yield* ops.runGitStdout("GitVcsDriver.createWorktree.headRef", registered, [
            "symbolic-ref",
            "--quiet",
            "HEAD",
          ]);
          if (head.trimEnd() !== discard.ref) return false;
          if (
            (yield* ops.resolveCommit({ cwd: registered, revision: "HEAD" })).commitSha !==
            discard.commit
          )
            return false;
          const state = yield* fileSystem.readDirectory(adminDir);
          if (
            state.includes("index.lock") ||
            worktreeOperationMarkers.some((marker) => state.includes(marker))
          )
            return false;
          const gitArgs = ["--git-dir", adminDir, "--work-tree", registered];
          const status = yield* ops.executeGit(
            "GitVcsDriver.createWorktree.checkClean",
            registered,
            [
              ...gitArgs,
              "status",
              "--porcelain",
              "-z",
              "--untracked-files=all",
              "--ignored=matching",
              "--ignore-submodules=none",
            ],
          );
          if (status.stdoutTruncated || status.stdout !== "" || status.stderr !== "") return false;
          // Status skips assume-unchanged entries and files outside the sparse checkout.
          const indexed = yield* ops.executeGit(
            "GitVcsDriver.createWorktree.checkIndex",
            registered,
            [...gitArgs, "ls-files", "-v", "-z"],
          );
          if (indexed.stdoutTruncated || indexed.stderr !== "") return false;
          for (const entry of splitNullSeparatedGitStdoutPaths(indexed)) {
            if (/^[a-z] /.test(entry)) return false;
            if (!entry.startsWith("S ")) continue;
            const file = entry.slice(2);
            if (file.includes("\uFFFD")) return false;
            if (
              yield* fileSystem.lstat(path.join(registered, file)).pipe(
                Effect.as(true),
                Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(false)),
              )
            )
              return false;
          }
          return true;
        }).pipe(Effect.orElseSucceed(() => false)));
      yield* ops.runGit("GitVcsDriver.createWorktree.unlock", cwd, [
        "worktree",
        "unlock",
        "--",
        registered,
      ]);
      if (clean) yield* removeWorktree({ cwd, path: registered, force: false });
    }
  });

  const createWorktree: GitVcsDriver.GitVcsDriver["Service"]["createWorktree"] = Effect.fn(
    "createWorktree",
  )(function* (input, options) {
    yield* refuseOptionLikeRefName("GitVcsDriver.createWorktree", input.cwd, input.refName);
    yield* refuseOptionLikeRefName("GitVcsDriver.createWorktree", input.cwd, input.newRefName);
    const targetBranch = input.newRefName ?? input.refName;
    // Resolve sub/.. before taking the basename.
    const repoName = path.basename(path.resolve(input.cwd));
    let worktreePath = input.path;
    if (worktreePath == null) {
      const parentDir = resolveWorktreesDirectory(
        options?.worktreesDirectory ?? "",
        worktreesDir,
        path,
        yield* HostProcess.HomeDirectory,
      );
      if (parentDir === null) {
        return yield* new GitCommandError({
          operation: "GitVcsDriver.createWorktree",
          command: "git worktree add",
          cwd: input.cwd,
          detail: `The worktree location "${options?.worktreesDirectory}" must be an absolute folder on this machine, not a drive root. Change worktreesDirectory in userdata/settings.json (Settings → General → System).`,
        });
      }
      const identity = `${yield* ops.readGitCommonDir(input.cwd)}\0${targetBranch}`;
      const hash = yield* digest.digest(Digest.sha256, new TextEncoder().encode(identity));
      // UTF-8 bytes bound UTF-16 length too, leaving room for files on Windows.
      let prefix = "";
      for (const character of targetBranch.replace(/\//g, "-")) {
        if (Buffer.byteLength(prefix + character) > 23) break;
        prefix += character;
      }
      const basePath = path.join(parentDir, repoName, `${prefix}-${Hex.encode(hash).slice(0, 16)}`);
      // The name is stable per branch, so a folder left by an earlier worktree must not block it.
      worktreePath = basePath;
      for (
        let suffix = 2;
        yield* fileSystem.exists(worktreePath).pipe(Effect.orElseSucceed(() => false));
        suffix++
      ) {
        worktreePath = `${basePath}-${suffix}`;
      }
    }
    // Later steps run git inside the worktree, so resolve a relative path the way worktree add does.
    worktreePath = path.resolve(input.cwd, worktreePath);
    // Read before the branch exists, so a missing pattern file leaves nothing behind.
    const sparsePatterns = yield* readWorktreeSparsePatterns(input.cwd, input.refName);
    const newRefName = input.newRefName;
    // Older Git still creates worktrees normally, but cannot prove ownership for cancellation.
    const addHelp =
      newRefName || sparsePatterns !== null
        ? yield* ops.executeGit(
            "GitVcsDriver.createWorktree.capabilities",
            input.cwd,
            ["worktree", "add", "-h"],
            { allowNonZeroExit: true },
          )
        : null;
    const lockReason =
      addHelp && `${addHelp.stdout}\n${addHelp.stderr}`.includes("--reason")
        ? `t3-create-${yield* random.uuidV4()}`
        : undefined;

    const checkoutRef = newRefName ?? input.refName;
    const progress = options?.progress;
    const onCheckoutProgress = progress?.onCheckoutProgress;
    const checkoutProgressOptions: ExecuteGitOptions = onCheckoutProgress
      ? {
          // Git only prints checkout progress when stderr is a tty or the
          // delay elapsed. GIT_PROGRESS_DELAY=0 forces it through the pipe.
          env: { GIT_PROGRESS_DELAY: "0" },
          progress: {
            onStderrLine: (line) => {
              const parsed = parseGitCheckoutProgressLine(line);
              return parsed ? onCheckoutProgress(parsed) : Effect.void;
            },
          },
        }
      : {};

    // Both reads leave the repository alone, so they share one round trip before the checkout.
    const [configuredCheckoutWorkers, base] = yield* Effect.all(
      [
        ops.readConfigValue(input.cwd, "checkout.workers"),
        input.newRefName && input.baseRefName
          ? ops.resolveBranchBase(input.cwd, input.baseRefName)
          : Effect.succeed(null),
      ],
      { concurrency: "unbounded" },
    );
    const checkoutWorkers = configuredCheckoutWorkers ?? "0";
    const checkoutBranchRef = `refs/heads/${checkoutRef}`;
    let expectedCommit: string | undefined;
    let createdBranch = false;
    if (newRefName === undefined && lockReason !== undefined) {
      const existing = yield* ops
        .resolveCommit({ cwd: input.cwd, revision: checkoutBranchRef })
        .pipe(Effect.option);
      expectedCommit = Option.getOrUndefined(existing)?.commitSha;
    }
    let sparseCheckoutStarted = false;
    // Set inside the claim's uninterruptible region: a pending cancel still surfaces as it ends.
    let claimed = false;
    yield* Effect.addFinalizer((exit) =>
      Effect.gen(function* () {
        const failed = Exit.isFailure(exit) && !claimed;
        const discard =
          failed &&
          (Cause.hasInterrupts(exit.cause) || sparseCheckoutStarted) &&
          expectedCommit !== undefined
            ? { path: worktreePath, ref: checkoutBranchRef, commit: expectedCommit }
            : undefined;
        if (lockReason && (newRefName === undefined || expectedCommit !== undefined))
          yield* releaseWorktreeRegistration(input.cwd, lockReason, discard);
        if (!failed || !createdBranch || newRefName === undefined || expectedCommit === undefined)
          return;
        const current = yield* ops.executeGit(
          "GitVcsDriver.createWorktree.branchCommit",
          input.cwd,
          ["show-ref", "--verify", "--hash", "--", checkoutBranchRef],
          { allowNonZeroExit: true },
        );
        if (current.exitCode !== 0 || current.stdout.trim() !== expectedCommit) return;
        yield* ops.executeGit(
          "GitVcsDriver.createWorktree.deleteBranch",
          input.cwd,
          ["branch", "-d", "--", newRefName],
          { allowNonZeroExit: true },
        );
      }).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("could not clean up a worktree registration or its branch", {
            cause,
          }),
        ),
      ),
    );
    if (newRefName) {
      const reserved = options?.resumeReservedBranch
        ? yield* ops
            .resolveCommit({ cwd: input.cwd, revision: checkoutBranchRef })
            .pipe(Effect.option)
        : Option.none();
      if (Option.isSome(reserved)) {
        const start = yield* ops.resolveCommit({
          cwd: input.cwd,
          revision: input.refName === "-" ? "@{-1}" : input.refName,
        });
        if (reserved.value.commitSha !== start.commitSha) {
          return yield* new GitCommandError({
            operation: "GitVcsDriver.createWorktree",
            command: "git worktree add",
            cwd: input.cwd,
            detail: "The reserved branch no longer points at the checkout start commit.",
          });
        }
        expectedCommit = start.commitSha;
      } else {
        // Kept apart from the checkout so the shared-config lock only covers the tracking write.
        yield* ops.createBranchAt(
          "GitVcsDriver.createWorktree.createBranch",
          { cwd: input.cwd, branch: newRefName, startPoint: input.refName },
          (commit) => {
            expectedCommit = commit;
            createdBranch = true;
          },
        );
        if (expectedCommit !== undefined)
          yield* progress?.onBranchCreated?.(expectedCommit) ?? Effect.void;
      }
    }
    const stockCheckout = ops.executeGitWithStableDiagnostics(
      "GitVcsDriver.createWorktree",
      input.cwd,
      [
        "-c",
        `checkout.workers=${checkoutWorkers}`,
        "worktree",
        "add",
        ...(sparsePatterns === null ? [] : ["--no-checkout"]),
        ...(lockReason ? ["--lock", "--reason", lockReason] : []),
        "--",
        worktreePath,
        checkoutRef,
      ],
      {
        fallbackErrorDetail: "git worktree add failed",
        retryOnceOnStderr: STOPPED_AT_UNFINISHED_WORKTREE,
        // Large checkouts and post-checkout hooks can legitimately run for many
        // minutes; a fixed deadline kills them and leaves an orphaned worktree.
        timeoutMs: null,
        // Hooks and filter drivers may print without bound; only progress lines are read.
        appendTruncationMarker: true,
        keepLineCallbacksAfterTruncation: true,
        ...(sparsePatterns === null ? checkoutProgressOptions : {}),
      },
    );
    const sparseCheckout =
      sparsePatterns === null
        ? Effect.void
        : Effect.gen(function* () {
            sparseCheckoutStarted = true;
            // The first sparse-checkout in a repository enables extensions.worktreeConfig.
            yield* ops.runGit(
              "GitVcsDriver.createWorktree.sparseCheckout",
              worktreePath,
              ["sparse-checkout", "set", "--no-cone", "--stdin"],
              { stdin: sparsePatterns, writesSharedConfig: true },
            );
            yield* ops.executeGitWithStableDiagnostics(
              "GitVcsDriver.createWorktree.checkout",
              worktreePath,
              ["-c", `checkout.workers=${checkoutWorkers}`, "checkout"],
              {
                fallbackErrorDetail: "git checkout failed",
                timeoutMs: null,
                appendTruncationMarker: true,
                keepLineCallbacksAfterTruncation: true,
                ...checkoutProgressOptions,
              },
            );
          });
    const onWorktreeClaimed = progress?.onWorktreeClaimed;
    yield* stockCheckout.pipe(
      Effect.andThen(sparseCheckout),
      Effect.andThen(
        onWorktreeClaimed
          ? Effect.uninterruptible(
              onWorktreeClaimed(worktreePath).pipe(
                Effect.andThen(
                  Effect.sync(() => {
                    claimed = true;
                  }),
                ),
              ),
            )
          : Effect.void,
      ),
    );

    // worktree add leaves submodules empty, potentially omitting project skills, tools or source.
    // Ask HEAD, because sparse patterns can leave .gitmodules out of the working tree.
    const hasSubmodules = yield* ops
      .runGit("GitVcsDriver.createWorktree.findSubmodules", worktreePath, [
        "cat-file",
        "-e",
        "HEAD:.gitmodules",
      ])
      .pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );
    // Read HEAD for the same reason: sparse patterns can leave the project file out too.
    const projectFile =
      hasSubmodules && options?.submodules == null
        ? yield* readProjectFileFromRef(worktreePath, "HEAD").pipe(Effect.orElseSucceed(() => null))
        : null;
    const file = projectFile === null ? null : parseProjectFile(projectFile.stdout);
    if (projectFile !== null && file === null) {
      yield* Effect.logWarning(
        `${projectFile.fileName} is invalid; initializing submodules recursively`,
        {
          worktreePath,
        },
      );
    }
    const submoduleMode = resolveProjectFileBackedSetting(
      "worktreeSubmodules",
      options?.submodules ?? null,
      file,
      projectFile?.fileName,
    );
    if (hasSubmodules && submoduleMode.value === "none" && progress?.onSubmodulesDisabled) {
      yield* progress.onSubmodulesDisabled({
        source: submoduleMode.source === "environment" ? "settings" : submoduleMode.source,
      });
    }
    if (hasSubmodules && submoduleMode.value !== "none") {
      if (progress?.onSubmodulesStarted) {
        yield* progress.onSubmodulesStarted();
      }
      const onSubmoduleLine = progress?.onSubmoduleLine;
      const updateSubmodules = (paths: readonly string[]) =>
        ops.runGit(
          "GitVcsDriver.createWorktree.updateSubmodules",
          worktreePath,
          [
            "submodule",
            "update",
            "--init",
            ...(submoduleMode.value === "recursive" ? ["--recursive"] : []),
            // Git reports transfer progress to a pipe only when forced.
            ...(onSubmoduleLine ? ["--progress"] : []),
            // A clone left by a failed update already has HEAD at the gitlink, so Git would skip it.
            ...(paths.length > 0 ? ["--force", "--", ...paths] : []),
          ],
          {
            // Cloning scales with remote size; let it finish or be cancelled, like worktree add.
            timeoutMs: null,
            ...(onSubmoduleLine
              ? {
                  env: { LANGUAGE: "C" },
                  progress: { onStdoutLine: onSubmoduleLine, onStderrLine: onSubmoduleLine },
                  // Progress for many submodules can pass the output cap; truncate instead of failing.
                  appendTruncationMarker: true,
                  keepLineCallbacksAfterTruncation: true,
                }
              : {}),
          },
        );
      // One failed clone stops Git before it checks out any submodule, leaving the cloned ones
      // as empty working trees that read as modified; check those out on their own.
      const checkOutClonedSubmodules = Effect.gen(function* () {
        // Records are "submodule.<name>.path\n<path>".
        const submodulePaths = splitNullSeparatedPaths(
          yield* ops.runGitStdout("GitVcsDriver.createWorktree.listSubmodules", worktreePath, [
            "config",
            "-z",
            // HEAD, not the working tree: sparse patterns can leave .gitmodules out.
            "--blob",
            "HEAD:.gitmodules",
            "--get-regexp",
            "^submodule\\..*\\.path$",
          ]),
          false,
        ).flatMap((record) => {
          const newline = record.indexOf("\n");
          return newline === -1 ? [] : [record.slice(newline + 1)];
        });
        const clonedPaths = yield* Effect.filter(submodulePaths, (submodulePath) =>
          fileSystem
            .exists(path.join(worktreePath, submodulePath, ".git"))
            .pipe(Effect.orElseSucceed(() => false)),
        );
        if (clonedPaths.length > 0) {
          yield* updateSubmodules(clonedPaths);
        }
      });
      // Registering submodule URLs writes the shared config; the clones that follow do not.
      yield* ops
        .runGit("GitVcsDriver.createWorktree.initSubmodules", worktreePath, ["submodule", "init"], {
          writesSharedConfig: true,
        })
        .pipe(
          Effect.andThen(updateSubmodules([])),
          Effect.matchEffect({
            onFailure: (cause) =>
              Effect.logWarning(
                "worktree submodule checkout failed; submodules may be incomplete",
                {
                  worktreePath,
                  cause,
                },
              ).pipe(
                Effect.andThen(
                  checkOutClonedSubmodules.pipe(
                    Effect.catch((retryCause) =>
                      Effect.logWarning("could not check out the submodules that did clone", {
                        worktreePath,
                        cause: retryCause,
                      }),
                    ),
                  ),
                ),
                Effect.andThen(
                  progress?.onSubmodulesFinished
                    ? progress.onSubmodulesFinished({ ok: false, detail: cause.message })
                    : Effect.void,
                ),
              ),
            onSuccess: () =>
              progress?.onSubmodulesFinished
                ? progress.onSubmodulesFinished({ ok: true, detail: null })
                : Effect.void,
          }),
        );
    }

    // Before the worktree is returned: a refresh holds index.lock, so running it in the
    // background would race the setup script's and the agent's own git commands.
    yield* refreshNewWorktreeIndex(worktreePath).pipe(
      Effect.catch((cause) =>
        Effect.logWarning(
          "worktree index refresh failed; Git keeps re-reading its files until the index is rewritten",
          { worktreePath, cause },
        ),
      ),
    );

    if (newRefName && base) {
      yield* Effect.gen(function* () {
        yield* ops.writeConfigValue({
          cwd: input.cwd,
          key: branchBaseConfigKey(newRefName),
          value: base.branchName,
        });
        if (base.baseRef.startsWith("refs/remotes/")) {
          // The base key names a branch on the host; this one keeps the remote it came from.
          yield* ops.writeConfigValue({
            cwd: input.cwd,
            key: `branch.${newRefName}.t3-merge-base-ref`,
            value: base.baseRef,
          });
        }
      }).pipe(
        Effect.catchTags({
          GitCommandError: () =>
            Effect.logWarning("worktree base-ref configuration failed; using base-branch fallback"),
        }),
      );
    }

    return {
      worktree: {
        path: worktreePath,
        refName: targetBranch,
      },
    };
  }, Effect.scoped);

  /**
   * Unlinks links under `target` without following them and removes the
   * directories that leaves empty. Returns false when anything else remains.
   */
  // Recursive filesystem traversal can visit many entries; removeWorktree owns the operation span.
  const removeLeftoverLinks = Effect.fnUntraced(function* (
    target: string,
  ): Effect.fn.Return<boolean, PlatformError.PlatformError | RemoveEmptyDirectoryError> {
    if (Option.isSome(yield* fileSystem.readLink(target).pipe(Effect.option))) {
      yield* fileSystem.remove(target);
      return true;
    }
    if ((yield* fileSystem.stat(target)).type !== "Directory") return false;
    let empty = true;
    for (const name of yield* fileSystem.readDirectory(target)) {
      if (!(yield* removeLeftoverLinks(path.join(target, name)))) empty = false;
    }
    // Only an empty directory goes, so files written since the listing stay.
    return empty && (yield* removeEmptyDirectory(target));
  });

  const removeWorktree: GitVcsDriver.GitVcsDriver["Service"]["removeWorktree"] = Effect.fn(
    "removeWorktree",
  )(function* (input) {
    // Git also matches a worktree by its short name, which can name a different
    // folder than this path. Resolving it once keeps Git, the Windows deletion
    // in removeLinkedWorktree, and the leftover cleanup below on one directory.
    const target = path.resolve(input.cwd, input.path);
    const result = yield* removeLinkedWorktree({
      operation: "GitVcsDriver.removeWorktree",
      cwd: input.cwd,
      worktreePath: target,
      force: input.force === true,
      execute: ops.execute,
      run: (args) =>
        ops
          .executeGitWithStableDiagnostics("GitVcsDriver.removeWorktree", input.cwd, args, {
            timeoutMs: WORKTREE_REMOVE_TIMEOUT_MS,
            allowNonZeroExit: true,
          })
          .pipe(Effect.map((result) => ({ ...result, args }))),
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );
    if (result.exitCode === 0) {
      // Git for Windows reports success without removing NTFS junctions or their parent directories.
      // Log leftover cleanup failures: Git already unregistered the worktree, so removal cannot be retried.
      if (yield* fileSystem.exists(target).pipe(Effect.orElseSucceed(() => false))) {
        const removed = yield* removeLeftoverLinks(target).pipe(
          Effect.catch((error) =>
            Effect.logWarning("GitVcsDriver.removeWorktree: failed to delete leftover links", {
              path: target,
              error,
            }).pipe(Effect.as(true)),
          ),
        );
        if (!removed) {
          yield* Effect.logWarning(
            "GitVcsDriver.removeWorktree: kept files written after git removed the worktree",
            { path: target },
          );
        }
      }
      return;
    }
    // Threads share paths and outside Git can remove worktrees; already-gone removals are no-ops.
    const alreadyGone =
      isMissingWorktreeStderr(result.stderr) &&
      !(yield* fileSystem.exists(target).pipe(Effect.orElseSucceed(() => false)));
    if (alreadyGone) return;
    yield* Effect.logWarning(
      `GitVcsDriver.removeWorktree: git worktree remove exited with code ${result.exitCode} for ${input.path} (stderr length ${result.stderr.length}).`,
    );
    return yield* new GitCommandError({
      ...gitCommandContext({
        operation: "GitVcsDriver.removeWorktree",
        cwd: input.cwd,
        args: result.args,
      }),
      detail: "git worktree remove failed",
      ...(result.exitCode === null ? {} : { exitCode: result.exitCode }),
      stdoutLength: result.stdout.length,
      stderrLength: result.stderr.length,
    });
  });

  const pruneWorktrees: GitVcsDriver.GitVcsDriver["Service"]["pruneWorktrees"] = Effect.fn(
    "pruneWorktrees",
  )(function* (input) {
    yield* ops.executeGit("GitVcsDriver.pruneWorktrees", input.cwd, ["worktree", "prune"], {
      timeoutMs: 15_000,
      fallbackErrorDetail: "git worktree prune failed",
    });
  });

  const listWorktreePaths: GitVcsDriver.GitVcsDriver["Service"]["listWorktreePaths"] = (cwd) =>
    executeWorktreeList("GitVcsDriver.listWorktreePaths", cwd, []).pipe(
      // A `prunable` record's directory is gone; another checkout may now sit there.
      Effect.map(({ stdout }) =>
        stdout.split("\0\0").flatMap((record) => {
          const fields = record.split("\0");
          const worktree = fields.find((field) => field.startsWith("worktree "));
          return worktree === undefined || fields.some((field) => field.startsWith("prunable"))
            ? []
            : [path.resolve(cwd, worktree.slice("worktree ".length))];
        }),
      ),
    );
  return {
    worktreeBranchPathsCache,
    createWorktree,
    removeWorktree,
    pruneWorktrees,
    listWorktreePaths,
  } satisfies Pick<
    GitVcsDriverCoreOps,
    | "worktreeBranchPathsCache"
    | "createWorktree"
    | "removeWorktree"
    | "pruneWorktrees"
    | "listWorktreePaths"
  >;
});
