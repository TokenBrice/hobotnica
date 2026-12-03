import * as Effect from "effect/Effect";
import { GitCommandError, trimAsciiWhitespace } from "@hobotnica/contracts";
import { parseRemoteNames, parseRemoteRefWithRemoteNames } from "../git/remoteRefs.ts";
import type * as GitVcsDriver from "./GitVcsDriver.ts";
import {
  checkoutFailureDetail,
  classifyGitFailure,
  gitCommandContext,
  refuseOptionLikeRefName,
} from "./GitVcsDriverCore.failures.ts";
import {
  deriveLocalBranchNameFromRemoteRef,
  parseTrackingBranchByUpstreamRef,
} from "./GitVcsDriverCore.parsing.ts";
import type { GitVcsDriverCoreOps, GitVcsDriverCoreSession } from "./GitVcsDriverCore.session.ts";

export function makeBranches({ ops }: GitVcsDriverCoreSession) {
  const branchExists = (cwd: string, refName: string): Effect.Effect<boolean, GitCommandError> =>
    ops
      .executeGit(
        "GitVcsDriver.branchExists",
        cwd,
        ["show-ref", "--verify", "--quiet", `refs/heads/${refName}`],
        {
          allowNonZeroExit: true,
          timeoutMs: 5_000,
        },
      )
      .pipe(Effect.map((result) => result.exitCode === 0));

  const resolveAvailableBranchName = Effect.fn("resolveAvailableBranchName")(function* (
    cwd: string,
    requestedBranch: string,
  ) {
    // Exceeding the limit fails the command, so the set is never built from a partial list.
    const { stdout } = yield* ops.executeGit(
      "GitVcsDriver.resolveAvailableBranchName",
      cwd,
      ["for-each-ref", "--format=%(refname:strip=2)", "refs/heads/"],
      { maxOutputBytes: 16 * 1024 * 1024 },
    );
    // Reserve case variants too: loose refs can live on case-insensitive filesystems.
    const branches = new Set(
      stdout
        .split("\n")
        .filter(Boolean)
        .map((name) => name.toLowerCase()),
    );
    // A branch nested under a name (`t3-fix/child`) blocks it as surely as one with the name.
    const blockedNames = new Set(branches);
    for (const branch of branches) {
      const segments = branch.split("/");
      for (let index = 1; index < segments.length; index += 1) {
        blockedNames.add(segments.slice(0, index).join("/"));
      }
    }
    // An ancestor ref blocks every suffix beneath it, so flatten to a sibling.
    const segments = requestedBranch.split("/");
    const blockedByParent = segments.some(
      (_, index) => index > 0 && branches.has(segments.slice(0, index).join("/").toLowerCase()),
    );
    const desiredBranch = blockedByParent ? segments.join("-") : requestedBranch;
    if (!blockedNames.has(desiredBranch.toLowerCase())) return desiredBranch;
    for (let suffix = 1; suffix <= 100; suffix += 1) {
      const candidate = `${desiredBranch}-${suffix}`;
      if (!blockedNames.has(candidate.toLowerCase())) return candidate;
    }

    return yield* new GitCommandError({
      ...gitCommandContext({
        operation: "GitVcsDriver.renameBranch",
        cwd,
        args: ["branch", "-m", "--", desiredBranch],
      }),
      detail: `Could not find an available branch name for '${desiredBranch}'.`,
    });
  });

  // `git branch` writes a remote start point's upstream itself and fails outright if the
  // config is locked, so tracking is recorded afterwards by a write that retries.
  const createBranchAt = Effect.fn("createBranchAt")(function* (
    operation: string,
    input: GitVcsDriver.GitCreateBranchInput,
    fallbackErrorDetail: string,
    onCreated?: (commit: string) => void,
  ) {
    // `git branch` does not read a lone - as the previous checkout.
    const startPoint = input.startPoint === "-" ? "@{-1}" : input.startPoint;
    const create = (revision: string) =>
      ops.executeGitWithStableDiagnostics(
        operation,
        input.cwd,
        ["branch", "--no-track", "--", input.branch, revision],
        { fallbackErrorDetail },
      );
    if (onCreated) {
      // A :/ search already resolves to a commit and treats a suffix as part of its pattern.
      const revision = startPoint.startsWith(":/") ? startPoint : `${startPoint}^{commit}`;
      const commit = (yield* ops.executeGitWithStableDiagnostics(
        operation,
        input.cwd,
        ["rev-parse", "--verify", revision],
        { fallbackErrorDetail },
      )).stdout.trim();
      // Pin the OID used by the branch command and record ownership before cancellation can land.
      yield* Effect.uninterruptible(
        create(commit).pipe(Effect.tap(() => Effect.sync(() => onCreated(commit)))),
      );
    } else {
      yield* create(startPoint);
    }
    const startRef = yield* ops
      .executeGit(
        `${operation}.resolveStartPoint`,
        input.cwd,
        ["rev-parse", "--symbolic-full-name", startPoint],
        { allowNonZeroExit: true },
      )
      .pipe(
        Effect.map((result) => (result.exitCode === 0 ? trimAsciiWhitespace(result.stdout) : "")),
      );
    if (!startRef.startsWith("refs/remotes/")) return;
    yield* ops
      .executeGitWithStableDiagnostics(
        `${operation}.track`,
        input.cwd,
        ["branch", `--set-upstream-to=${startRef}`, "--", input.branch],
        { writesSharedConfig: true },
      )
      .pipe(
        ops.retryWhileConfigLocked,
        Effect.catch((cause) =>
          Effect.logWarning("created the branch without tracking its start point", { cause }),
        ),
      );
  });

  const createBranch: GitVcsDriver.GitVcsDriver["Service"]["createBranch"] = Effect.fn(
    "createBranch",
  )(function* (input) {
    yield* refuseOptionLikeRefName("GitVcsDriver.createBranch", input.cwd, input.startPoint);
    yield* createBranchAt("GitVcsDriver.createBranch", input, "git branch create failed");
  });

  const resolveBranchName = Effect.fn("GitVcsDriver.resolveBranchName")(function* (
    cwd: string,
    refName: string,
  ) {
    const base = yield* ops.resolveBranchBase(cwd, refName);
    return base?.branchName ?? null;
  });

  const deleteLocalBranch: GitVcsDriver.GitVcsDriver["Service"]["deleteLocalBranch"] = Effect.fn(
    "deleteLocalBranch",
  )(function* (input) {
    yield* ops.executeGit(
      "GitVcsDriver.deleteLocalBranch",
      input.cwd,
      ["branch", input.force === true ? "-D" : "-d", "--", input.refName],
      {
        timeoutMs: 10_000,
        fallbackErrorDetail: "git branch delete failed",
        // Under contention Git deletes the ref but keeps its config section.
        writesSharedConfig: true,
      },
    );
  });

  const renameBranch: GitVcsDriver.GitVcsDriver["Service"]["renameBranch"] = Effect.fn(
    "renameBranch",
  )(function* (input) {
    if (input.oldBranch === input.newBranch) {
      return { branch: input.newBranch };
    }
    // Parallel launches often generate the same name; picking it under the lock that serializes
    // the renames keeps a second launch from choosing a name the first is about to take.
    return yield* ops.withSharedConfigLock(
      input.cwd,
      Effect.gen(function* () {
        const targetBranch = input.exactName
          ? input.newBranch
          : yield* resolveAvailableBranchName(input.cwd, input.newBranch);

        yield* ops
          .executeGit(
            "GitVcsDriver.renameBranch",
            input.cwd,
            ["branch", "-m", "--", input.oldBranch, targetBranch],
            {
              timeoutMs: 10_000,
              fallbackErrorDetail: "git branch rename failed",
            },
          )
          .pipe(
            // Git exits non-zero after moving the ref when it cannot rewrite the locked config.
            Effect.catch((error) =>
              Effect.all(
                [branchExists(input.cwd, input.oldBranch), branchExists(input.cwd, targetBranch)],
                { concurrency: "unbounded" },
              ).pipe(
                Effect.orElseSucceed(() => [true, false] as const),
                Effect.flatMap(([oldExists, newExists]) =>
                  !oldExists && newExists
                    ? Effect.logWarning(
                        "GitVcsDriver.renameBranch: renamed the branch but could not move its config entries",
                      )
                    : Effect.fail(error),
                ),
              ),
            ),
          );

        return { branch: targetBranch };
      }),
    );
  });

  const switchRef: GitVcsDriver.GitVcsDriver["Service"]["switchRef"] = Effect.fn("switchRef")(
    function* (input) {
      const [localInputExists, remoteExists] = yield* Effect.all(
        [
          ops
            .executeGit(
              "GitVcsDriver.switchRef.localInputExists",
              input.cwd,
              ["show-ref", "--verify", "--quiet", `refs/heads/${input.refName}`],
              {
                timeoutMs: 5_000,
                allowNonZeroExit: true,
              },
            )
            .pipe(Effect.map((result) => result.exitCode === 0)),
          ops
            .executeGit(
              "GitVcsDriver.switchRef.remoteExists",
              input.cwd,
              ["show-ref", "--verify", "--quiet", `refs/remotes/${input.refName}`],
              {
                timeoutMs: 5_000,
                allowNonZeroExit: true,
              },
            )
            .pipe(Effect.map((result) => result.exitCode === 0)),
        ],
        { concurrency: "unbounded" },
      );

      const localTrackingBranch =
        remoteExists && !localInputExists
          ? yield* ops
              .executeGit(
                "GitVcsDriver.switchRef.localTrackingBranch",
                input.cwd,
                // `:short` prefixes a name a tag shares with `heads/`, so names are unambiguous here.
                ["for-each-ref", "--format=%(refname:lstrip=2)\t%(upstream)", "refs/heads"],
                {
                  timeoutMs: 5_000,
                  allowNonZeroExit: true,
                },
              )
              .pipe(
                Effect.map((result) =>
                  result.exitCode === 0
                    ? parseTrackingBranchByUpstreamRef(
                        result.stdout,
                        `refs/remotes/${input.refName}`,
                      )
                    : null,
                ),
              )
          : null;

      const localTrackedBranchCandidate =
        remoteExists && !localInputExists && !localTrackingBranch
          ? yield* ops
              .executeGit("GitVcsDriver.switchRef.remoteNames", input.cwd, ["remote"], {
                timeoutMs: 5_000,
                allowNonZeroExit: true,
              })
              .pipe(
                Effect.map((result) => {
                  const remoteNames = result.exitCode === 0 ? parseRemoteNames(result.stdout) : [];
                  return (
                    parseRemoteRefWithRemoteNames(input.refName, remoteNames)?.branchName ??
                    deriveLocalBranchNameFromRemoteRef(input.refName)
                  );
                }),
              )
          : null;
      const localTrackedBranchTargetExists =
        localTrackedBranchCandidate !== null
          ? yield* ops
              .executeGit(
                "GitVcsDriver.switchRef.localTrackedBranchTargetExists",
                input.cwd,
                ["show-ref", "--verify", "--quiet", `refs/heads/${localTrackedBranchCandidate}`],
                {
                  timeoutMs: 5_000,
                  allowNonZeroExit: true,
                },
              )
              .pipe(Effect.map((result) => result.exitCode === 0))
          : false;

      const newTrackingBranch =
        localTrackedBranchCandidate !== null && !localTrackedBranchTargetExists
          ? localTrackedBranchCandidate
          : null;

      const checkoutArgs = localInputExists
        ? ["checkout", input.refName]
        : newTrackingBranch
          ? ["checkout", newTrackingBranch]
          : remoteExists && !localTrackingBranch
            ? localTrackedBranchCandidate
              ? [
                  "checkout",
                  "--track",
                  "-b",
                  localTrackedBranchCandidate,
                  `refs/remotes/${input.refName}`,
                ]
              : ["checkout", "--track", input.refName]
            : remoteExists && localTrackingBranch
              ? ["checkout", localTrackingBranch]
              : ["checkout", input.refName];

      yield* refuseOptionLikeRefName("GitVcsDriver.switchRef", input.cwd, checkoutArgs.at(-1));

      // Created before the checkout so the shared-config lock is not held while files are written.
      // Not rolled back on failure: Git may already have switched HEAD to it (post-checkout hooks).
      if (newTrackingBranch) {
        const startRef = `refs/remotes/${input.refName}`;
        yield* ops.executeGitWithStableDiagnostics(
          "GitVcsDriver.switchRef.createTrackingBranch",
          input.cwd,
          ["branch", "--no-track", "--", newTrackingBranch, startRef],
          { fallbackErrorDetail: "git branch create failed" },
        );
        // An untracked branch of this name would make every later switch to the remote detach.
        yield* ops
          .executeGitWithStableDiagnostics(
            "GitVcsDriver.switchRef.trackRemote",
            input.cwd,
            ["branch", `--set-upstream-to=${startRef}`, "--", newTrackingBranch],
            { writesSharedConfig: true },
          )
          .pipe(
            ops.retryWhileConfigLocked,
            Effect.tapError(() =>
              ops.executeGit(
                "GitVcsDriver.switchRef.removeUntrackedBranch",
                input.cwd,
                ["update-ref", "-d", `refs/heads/${newTrackingBranch}`, startRef],
                { allowNonZeroExit: true },
              ),
            ),
          );
      }

      // A stale ref must not turn into a path checkout that discards local edits.
      const checkoutResult = yield* ops.executeGitWithStableDiagnostics(
        "GitVcsDriver.switchRef.checkout",
        input.cwd,
        [...checkoutArgs, "--"],
        {
          // Killing a checkout midway (large or LFS repos) leaves a half-updated working tree.
          timeoutMs: null,
          allowNonZeroExit: true,
          // Creating a branch writes its upstream; Git also guesses a remote branch for a missing name.
          writesSharedConfig: checkoutArgs[1] === "--track" || (!localInputExists && !remoteExists),
        },
      );
      if (checkoutResult.exitCode !== 0) {
        const reason = classifyGitFailure(checkoutResult.stderr);
        return yield* new GitCommandError({
          ...gitCommandContext({
            operation: "GitVcsDriver.switchRef.checkout",
            cwd: input.cwd,
            args: [...checkoutArgs, "--"],
          }),
          ...(reason === null ? {} : { reason }),
          detail: checkoutFailureDetail(checkoutResult.stderr),
          ...(checkoutResult.exitCode === null ? {} : { exitCode: checkoutResult.exitCode }),
          stdoutLength: checkoutResult.stdout.length,
          stderrLength: checkoutResult.stderr.length,
        });
      }

      const refName = yield* ops
        .runGitStdout("GitVcsDriver.switchRef.currentBranch", input.cwd, [
          "branch",
          "--show-current",
        ])
        .pipe(Effect.map((stdout) => trimAsciiWhitespace(stdout) || null));

      return { refName };
    },
  );

  const listLocalBranchNames: GitVcsDriver.GitVcsDriver["Service"]["listLocalBranchNames"] = (
    cwd,
  ) =>
    ops
      .runGitStdout("GitVcsDriver.listLocalBranchNames", cwd, [
        "branch",
        "--list",
        "--no-column",
        "--format=%(refname:lstrip=2)",
      ])
      .pipe(
        Effect.map((stdout) => {
          const branchNames: Array<string> = [];
          for (const line of stdout.split("\n")) {
            const branchName = trimAsciiWhitespace(line);
            if (branchName.length > 0) {
              branchNames.push(branchName);
            }
          }
          return branchNames;
        }),
      );
  return {
    branchExists,
    createBranchAt,
    createBranch,
    resolveBranchName,
    deleteLocalBranch,
    renameBranch,
    switchRef,
    listLocalBranchNames,
  } satisfies Pick<
    GitVcsDriverCoreOps,
    | "branchExists"
    | "createBranchAt"
    | "createBranch"
    | "resolveBranchName"
    | "deleteLocalBranch"
    | "renameBranch"
    | "switchRef"
    | "listLocalBranchNames"
  >;
}
