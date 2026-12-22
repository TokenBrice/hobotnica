import * as Effect from "effect/Effect";
import { GitCommandError, trimAsciiWhitespace } from "@hobotnica/contracts";
import type * as GitVcsDriver from "./GitVcsDriver.ts";
import { gitCommandContext } from "./GitVcsDriverCore.failures.ts";
import type { GitVcsDriverCoreOps, GitVcsDriverCoreSession } from "./GitVcsDriverCore.session.ts";

type DriverService = GitVcsDriver.GitVcsDriver["Service"];

export function makeBranches({ ctx, ops }: GitVcsDriverCoreSession) {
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

  const currentBranch: DriverService["currentBranch"] = Effect.fn("GitVcsDriver.currentBranch")(
    function* (cwd) {
      if ((yield* ops.repositoryRoot(cwd)) === null) return null;
      const args = ["symbolic-ref", "--quiet", "HEAD"];
      const result = yield* ops.executeGit("GitVcsDriver.currentBranch", cwd, args, {
        allowNonZeroExit: true,
        timeoutMs: 5_000,
      });
      if (result.exitCode === 0) {
        return trimAsciiWhitespace(result.stdout).replace(/^refs\/heads\//, "") || null;
      }
      if (result.exitCode === 1) return null;
      return yield* new GitCommandError({
        ...gitCommandContext({ operation: "GitVcsDriver.currentBranch", cwd, args }),
        exitCode: result.exitCode,
        stdoutLength: result.stdout.length,
        stderrLength: result.stderr.length,
        detail: "Failed to read the checked-out branch.",
      });
    },
  );

  const hasCommit: DriverService["hasCommit"] = Effect.fn("GitVcsDriver.hasCommit")(function* ({
    cwd,
    refName,
  }) {
    const args = ["rev-parse", "--verify", `${refName}^{commit}`];
    const { exitCode } = yield* ops.executeGit("GitVcsDriver.hasCommit", cwd, args, {
      allowNonZeroExit: true,
    });
    if (exitCode === 0) return true;
    // Git exits 128 for a missing commit and a missing repository alike.
    if ((yield* ops.repositoryRoot(cwd)) !== null) return false;
    return yield* new GitCommandError({
      ...gitCommandContext({ operation: "GitVcsDriver.hasCommit", cwd, args }),
      exitCode,
      detail: `No git repository was detected at ${cwd}.`,
    });
  });

  const hasRefNamed: DriverService["hasRefNamed"] = Effect.fn("GitVcsDriver.hasRefNamed")(
    function* ({ cwd, refName }) {
      // Pattern characters would widen the ref match.
      if (/[*?[\\]/.test(refName)) return false;
      const { stdout } = yield* ops.executeGit("GitVcsDriver.hasRefNamed", cwd, [
        "for-each-ref",
        "--count=1",
        "--format=%(refname)",
        `refs/**/${refName}`,
      ]);
      return stdout.trim().length > 0;
    },
  );

  const headPath: DriverService["headPath"] = Effect.fn("GitVcsDriver.headPath")(function* (cwd) {
    // Clients keep watching threads whose worktree was removed; spawning there fails noisily.
    if (!(yield* ctx.fileSystem.exists(cwd).pipe(Effect.orElseSucceed(() => true)))) return null;
    return yield* ops
      .runGitStdout("GitVcsDriver.headPath", cwd, [
        "rev-parse",
        "--path-format=absolute",
        "--git-path",
        "HEAD",
      ])
      .pipe(
        Effect.map((stdout) => stdout.trim() || null),
        Effect.orElseSucceed(() => null),
      );
  });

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
  const createBranchAt: GitVcsDriverCoreOps["createBranchAt"] = Effect.fn("createBranchAt")(
    function* (operation, input, onCreated) {
      // `git branch` does not read a lone - as the previous checkout.
      const startPoint = input.startPoint === "-" ? "@{-1}" : input.startPoint;
      const fallbackErrorDetail = "git branch failed";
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
        ops
          .executeGitWithStableDiagnostics(
            operation,
            input.cwd,
            ["branch", "--no-track", "--", input.branch, commit],
            { fallbackErrorDetail },
          )
          .pipe(Effect.tap(() => Effect.sync(() => onCreated(commit)))),
      );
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
    },
  );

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
    currentBranch,
    hasCommit,
    hasRefNamed,
    headPath,
    createBranchAt,
    resolveBranchName,
    deleteLocalBranch,
    renameBranch,
    listLocalBranchNames,
  } satisfies Pick<
    GitVcsDriverCoreOps,
    | "branchExists"
    | "currentBranch"
    | "hasCommit"
    | "hasRefNamed"
    | "headPath"
    | "createBranchAt"
    | "resolveBranchName"
    | "deleteLocalBranch"
    | "renameBranch"
    | "listLocalBranchNames"
  >;
}
