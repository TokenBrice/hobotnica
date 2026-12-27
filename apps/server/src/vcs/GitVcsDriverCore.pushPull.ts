import * as Effect from "effect/Effect";
import { GitCommandError, trimAsciiWhitespace } from "@hobotnica/contracts";
import type * as GitVcsDriver from "./GitVcsDriver.ts";
import { branchBaseConfigKey } from "./GitVcsDriverCore.baseBranch.ts";
import {
  classifyGitFailure,
  fetchFailureDetail,
  gitCommandContext,
  isRefLockFailure,
} from "./GitVcsDriverCore.failures.ts";
import { AutomaticPullTarget } from "./GitVcsDriverCore.process.ts";
import { branchNameFromHeadRef } from "./GitVcsDriverCore.parsing.ts";
import type { GitVcsDriverCoreOps, GitVcsDriverCoreSession } from "./GitVcsDriverCore.session.ts";

// Differently named upstreams are bases, not publish targets; pushing HEAD there would write features to shared branches.
const isAliasOfUpstreamHead = (branch: string, upstreamBranch: string, upstreamRef: string) =>
  branch === upstreamBranch ||
  (branch.endsWith(`/${upstreamBranch}`) && upstreamRef.endsWith(`/${branch}`));

export function makePushPull(
  { ops }: GitVcsDriverCoreSession,
  mutateCheckout: <A>(
    cwd: string,
    mutation: Effect.Effect<A, GitCommandError>,
  ) => Effect.Effect<A, GitCommandError>,
) {
  // `push -u` exits 0 without the upstream when another writer holds the config lock.
  const recordPushedUpstream = Effect.fn("recordPushedUpstream")(
    function* (cwd: string, branch: string, remoteName: string, publishBranch: string) {
      // Without a prior upstream, Git ignores a merge ref with no remote, so losing the second
      // write leaves none rather than a wrong one.
      yield* ops.writeConfigValue({
        cwd,
        key: `branch.${branch}.merge`,
        value: `refs/heads/${publishBranch}`,
      });
      yield* ops.writeConfigValue({ cwd, key: `branch.${branch}.remote`, value: remoteName });
      // Matches what `push -u` sets for a remote upstream.
      const autoSetupRebase = yield* ops.readConfigValue(cwd, "branch.autoSetupRebase");
      if (autoSetupRebase === "always" || autoSetupRebase === "remote") {
        yield* ops.writeConfigValue({ cwd, key: `branch.${branch}.rebase`, value: "true" });
      }
      return true;
    },
    Effect.catch((cause) =>
      Effect.logWarning("pushed, but could not record the branch upstream", { cause }).pipe(
        Effect.as(false),
      ),
    ),
  );

  // `publishes` is false only when HEAD goes to the head of its current `upstream`.
  const resolvePushDestination = Effect.fn("resolvePushDestination")(function* (
    cwd: string,
    branch: string,
    hasUpstream: boolean,
  ) {
    if (!hasUpstream) {
      // A deleted upstream keeps its config: republish to it when it was this branch's own,
      // otherwise it was the base, so keep that before publishing.
      let goneUpstream: { remoteName: string; branchName: string } | null = null;
      let goneBaseUpstream: { remoteName: string; branchName: string; upstreamRef: string } | null =
        null;
      const mergeRef = yield* ops.readConfigValue(cwd, `branch.${branch}.merge`);
      const mergeBranch = mergeRef?.startsWith("refs/heads/")
        ? mergeRef.slice("refs/heads/".length)
        : null;
      const configuredRemoteName = yield* ops.readConfigValue(cwd, `branch.${branch}.remote`);
      if (mergeBranch && configuredRemoteName && configuredRemoteName !== ".") {
        if (isAliasOfUpstreamHead(branch, mergeBranch, `${configuredRemoteName}/${mergeBranch}`)) {
          goneUpstream = { remoteName: configuredRemoteName, branchName: mergeBranch };
        } else {
          goneBaseUpstream = {
            remoteName: configuredRemoteName,
            branchName: mergeBranch,
            upstreamRef: `${configuredRemoteName}/${mergeBranch}`,
          };
        }
      }
      const remoteName = yield* ops.resolvePushRemoteName(cwd, branch, goneUpstream?.remoteName);
      if (!remoteName) return null;
      // A gone local upstream still gets the full local name, as below.
      const branchName =
        goneUpstream?.branchName ??
        (configuredRemoteName === "." ? branch : ops.resolvePublishBranchName(branch, remoteName));
      return {
        remoteName,
        branchName,
        publishes: true,
        upstream: goneBaseUpstream,
        pushRemote: null,
      };
    }

    if ((yield* ops.readConfigValue(cwd, `branch.${branch}.remote`)) === ".") {
      const localUpstream = yield* ops
        .readCurrentUpstreamRef(cwd)
        .pipe(Effect.orElseSucceed(() => null));
      if (localUpstream === null) return null;
      // A local upstream is a base; publish under the full local name so `origin/main` never lands on remote `main`.
      const remoteName = yield* ops
        .resolvePushRemoteName(cwd, branch)
        .pipe(Effect.orElseSucceed(() => null));
      if (!remoteName) return null;
      return {
        remoteName,
        branchName: branch,
        publishes: true,
        upstream: { remoteName: ".", branchName: localUpstream, upstreamRef: localUpstream },
        pushRemote: null,
      };
    }

    const upstream = yield* ops.resolveCurrentUpstream(cwd).pipe(Effect.orElseSucceed(() => null));
    if (!upstream) return null;
    if (isAliasOfUpstreamHead(branch, upstream.branchName, upstream.upstreamRef)) {
      // A fork workflow pushes to the configured push remote and keeps the upstream for pulls, as plain `git push` does.
      const configuredPushRemote = yield* ops
        .resolveConfiguredPushRemoteName(cwd, branch)
        .pipe(Effect.orElseSucceed(() => null));
      const pushRemote =
        configuredPushRemote && configuredPushRemote !== upstream.remoteName
          ? configuredPushRemote
          : null;
      return {
        remoteName: pushRemote ?? upstream.remoteName,
        branchName: upstream.branchName,
        publishes: false,
        upstream,
        pushRemote,
      };
    }
    const publishRemoteName = yield* ops
      .resolvePushRemoteName(cwd, branch)
      .pipe(Effect.orElseSucceed(() => null));
    const remoteName = publishRemoteName ?? upstream.remoteName;
    return {
      remoteName,
      branchName: ops.resolvePublishBranchName(branch, remoteName),
      publishes: true,
      upstream,
      pushRemote: null,
    };
  });

  const resolvePushTarget: GitVcsDriver.GitVcsDriver["Service"]["resolvePushTarget"] = Effect.fn(
    "resolvePushTarget",
  )(function* (cwd, current) {
    const destination = yield* resolvePushDestination(cwd, current.branch, current.hasUpstream);
    return destination
      ? {
          remoteName: destination.remoteName,
          branchName: destination.branchName,
          viaPushRemote: destination.pushRemote !== null,
        }
      : null;
  });

  const pushCurrentBranch: GitVcsDriver.GitVcsDriver["Service"]["pushCurrentBranch"] = Effect.fn(
    "pushCurrentBranch",
  )(function* (cwd, fallbackBranch, options) {
    const details = yield* ops.readStatusForPush(cwd);
    const expected = options?.expectedBranch;
    if (expected !== undefined && details.branch !== expected) {
      return yield* new GitCommandError({
        ...gitCommandContext({ operation: "GitVcsDriver.pushCurrentBranch", cwd, args: ["push"] }),
        detail: `${expected} is no longer checked out at ${cwd}. Nothing was pushed.`,
      });
    }
    const branch = details.branch ?? fallbackBranch;
    if (!branch) {
      return yield* new GitCommandError({
        ...gitCommandContext({
          operation: "GitVcsDriver.pushCurrentBranch",
          cwd,
          args: ["push"],
        }),
        detail: "Cannot push from detached HEAD.",
      });
    }

    // A checkout change after the status read must never publish another branch's commits.
    const source = expected === undefined ? "HEAD" : `refs/heads/${expected}`;
    const push = (operation: string, remoteName: string, remoteBranch: string) =>
      ops.executeGitWithStableDiagnostics(
        operation,
        cwd,
        ["push", "--", remoteName, `${source}:refs/heads/${remoteBranch}`],
        { timeoutMs: null, pushes: true },
      );
    const hasNoLocalDelta = details.aheadCount === 0 && details.behindCount === 0;
    const destination = yield* resolvePushDestination(cwd, branch, details.hasUpstream);
    if (hasNoLocalDelta && details.hasUpstream) {
      if (!destination?.pushRemote) {
        // A local upstream and a separate push URL both leave the publish destination unchecked.
        if (
          !destination ||
          (destination.upstream?.remoteName !== "." &&
            (yield* ops.pushesOnlyToFetchUrl(cwd, destination.remoteName)))
        ) {
          return {
            status: "skipped_up_to_date" as const,
            branch,
            ...(details.upstreamRef ? { upstreamBranch: details.upstreamRef } : {}),
          };
        }
      } else {
        const { pushRemote, branchName } = destination;
        const pushRemoteRef = `${pushRemote}/${branchName}`;
        // The local ref can be stale when the branch was deleted or rewound elsewhere.
        const pushRemoteHasHead =
          (yield* ops.pushesOnlyToFetchUrl(cwd, pushRemote)) &&
          (yield* ops
            .fetchRemoteTrackingBranch({
              cwd,
              remoteName: pushRemote,
              remoteBranch: branchName,
            })
            .pipe(
              Effect.andThen(ops.remoteRefContainsHead(cwd, pushRemoteRef)),
              Effect.orElseSucceed(() => false),
            ));
        if (pushRemoteHasHead) {
          return {
            status: "skipped_up_to_date" as const,
            branch,
            upstreamBranch: pushRemoteRef,
            pushRemote,
          };
        }
      }
    } else if (hasNoLocalDelta) {
      const comparableBaseBranch = yield* ops
        .resolveBaseBranchForNoUpstream(cwd, branch)
        .pipe(Effect.orElseSucceed(() => null));
      if (comparableBaseBranch) {
        if (!destination) {
          return {
            status: "skipped_up_to_date" as const,
            branch,
          };
        }

        // The configured diff base can contain HEAD while the publish branch is still behind.
        if (
          (yield* ops.remoteRefContainsHead(
            cwd,
            `${destination.remoteName}/${destination.branchName}`,
          )) &&
          (yield* ops.pushesOnlyToFetchUrl(cwd, destination.remoteName))
        ) {
          return {
            status: "skipped_up_to_date" as const,
            branch,
          };
        }
      }
    }

    if (
      !destination &&
      (!details.hasUpstream || (yield* ops.readConfigValue(cwd, `branch.${branch}.remote`)) === ".")
    ) {
      return yield* new GitCommandError({
        ...gitCommandContext({
          operation: "GitVcsDriver.pushCurrentBranch",
          cwd,
          args: ["push"],
        }),
        detail: "Cannot push because no git remote is configured for this repository.",
      });
    }

    if (destination?.publishes) {
      const { remoteName, branchName: publishBranch, upstream } = destination;
      // Publishing retargets the upstream, so preserve its comparison base first.
      if (upstream && (yield* ops.readBranchBase(cwd, branch)) === null) {
        yield* ops.writeConfigValue({
          cwd,
          key: branchBaseConfigKey(branch),
          value: upstream.branchName,
        });
        if (!(yield* ops.readConfigValue(cwd, `branch.${branch}.t3-merge-base-ref`))) {
          yield* ops.writeConfigValue({
            cwd,
            key: `branch.${branch}.t3-merge-base-ref`,
            value:
              upstream.remoteName === "."
                ? `refs/heads/${upstream.branchName}`
                : `refs/remotes/${upstream.upstreamRef}`,
          });
        }
      }
      yield* push(
        upstream
          ? "GitVcsDriver.pushCurrentBranch.pushOwnBranch"
          : "GitVcsDriver.pushCurrentBranch.pushWithUpstream",
        remoteName,
        publishBranch,
      );
      return {
        status: "pushed" as const,
        branch,
        upstreamBranch: `${remoteName}/${publishBranch}`,
        setUpstream: yield* recordPushedUpstream(cwd, branch, remoteName, publishBranch),
      };
    }

    if (destination?.upstream) {
      yield* push(
        "GitVcsDriver.pushCurrentBranch.pushUpstream",
        destination.remoteName,
        destination.branchName,
      );
      return {
        status: "pushed" as const,
        branch,
        ...(destination.pushRemote
          ? {
              upstreamBranch: `${destination.remoteName}/${destination.branchName}`,
              pushRemote: destination.pushRemote,
            }
          : { upstreamBranch: destination.upstream.upstreamRef }),
        setUpstream: false,
      };
    }

    if (expected !== undefined) {
      return yield* new GitCommandError({
        ...gitCommandContext({ operation: "GitVcsDriver.pushCurrentBranch", cwd, args: ["push"] }),
        detail: `Cannot determine the push destination of ${expected}. Nothing was pushed.`,
      });
    }
    yield* ops.executeGitWithStableDiagnostics(
      "GitVcsDriver.pushCurrentBranch.push",
      cwd,
      ["push"],
      {
        timeoutMs: null,
        pushes: true,
      },
    );
    return {
      status: "pushed" as const,
      branch,
      ...(details.upstreamRef ? { upstreamBranch: details.upstreamRef } : {}),
      setUpstream: false,
    };
  });

  const pullBranch = Effect.fnUntraced(function* (
    cwd: string,
    expected: Effect.Success<typeof AutomaticPullTarget>,
  ) {
    const [refName, currentUpstreamRef] = yield* Effect.all(
      [
        ops.readCurrentBranch("GitVcsDriver.pullCurrentBranch.branch", cwd),
        ops.readCurrentUpstreamRef(cwd),
      ],
      { concurrency: 2 },
    );
    const changed = () =>
      new GitCommandError({
        ...gitCommandContext({
          operation: "GitVcsDriver.pullCurrentBranch",
          cwd,
          args: ["pull", "--ff-only"],
        }),
        detail: "The checkout changed before the pull.",
      });
    if (expected && refName !== expected.branch) return yield* changed();
    let upstreamRef = currentUpstreamRef;
    // `@{upstream}` needs the tracking ref, which an unborn branch's first pull has not fetched.
    if (upstreamRef === null && refName) {
      const head = yield* ops.executeGit(
        "GitVcsDriver.pullCurrentBranch.head",
        cwd,
        ["rev-parse", "--verify", "--quiet", "HEAD"],
        { allowNonZeroExit: true },
      );
      if (head.exitCode !== 0) {
        const [configuredRemote, mergeRef] = yield* Effect.all([
          ops.readConfigValue(cwd, `branch.${refName}.remote`),
          ops.readConfigValue(cwd, `branch.${refName}.merge`),
        ]);
        const mergeBranch = mergeRef?.replace(/^refs\/heads\//, "");
        if (configuredRemote && mergeBranch) {
          upstreamRef =
            configuredRemote === "." ? mergeBranch : `${configuredRemote}/${mergeBranch}`;
        }
      }
    }
    if (!refName) {
      return yield* new GitCommandError({
        ...gitCommandContext({
          operation: "GitVcsDriver.pullCurrentBranch",
          cwd,
          args: ["pull", "--ff-only"],
        }),
        detail: "Cannot pull from detached HEAD.",
      });
    }
    if (upstreamRef === null) {
      return yield* new GitCommandError({
        ...gitCommandContext({
          operation: "GitVcsDriver.pullCurrentBranch",
          cwd,
          args: ["pull", "--ff-only"],
        }),
        detail: "Current branch has no upstream configured. Push with upstream first.",
      });
    }
    const remote = yield* ops.readConfigValue(cwd, `branch.${refName}.remote`);
    // The upstream-only retry leaves other remote-tracking refs stale, so a claimed status
    // fetch must still run after it.
    let fetchedUpstreamOnly = false;
    if (remote) {
      yield* ops.waitForStatusFetchBeforePull(cwd, remote, () => fetchedUpstreamOnly);
    }
    if (expected) {
      // Split fetch from fast-forward so the last checkout proof follows all network work.
      const mergeRef = yield* ops.readConfigValue(cwd, `branch.${refName}.merge`);
      if (!remote || !mergeRef?.startsWith("refs/heads/")) return yield* changed();
      fetchedUpstreamOnly = true;
      yield* ops.runGit(
        "GitVcsDriver.pullCurrentBranch.fetch",
        cwd,
        // A concurrent manual pull owns FETCH_HEAD. We merge by commit instead.
        ["fetch", "--no-write-fetch-head", "--", remote, mergeRef],
        {
          timeoutMs: 300_000,
          appendTruncationMarker: true,
          env: {
            GCM_INTERACTIVE: "never",
            GIT_ASKPASS: "",
            GIT_TERMINAL_PROMPT: "0",
            SSH_ASKPASS: "",
            SSH_ASKPASS_REQUIRE: "never",
          },
        },
      );
      return yield* mutateCheckout(
        cwd,
        Effect.gen(function* () {
          const { commitSha } = yield* ops.resolveCommit({
            cwd,
            revision: `${refName}@{upstream}`,
          });
          const status = yield* ops.runGitStdout("GitVcsDriver.pullCurrentBranch.recheck", cwd, [
            "status",
            "--porcelain=v2",
            "--branch",
            "-z",
            "--untracked-files=normal",
            "--ignore-submodules=none",
          ]);
          const records = status.split("\0");
          if (
            !records.includes(`# branch.head ${expected.branch}`) ||
            !records.includes(`# branch.oid ${expected.oid}`) ||
            !records.includes(`# branch.upstream ${upstreamRef}`) ||
            records.some((record) => record !== "" && !record.startsWith("# "))
          )
            return yield* changed();
          yield* ops.runGit(
            "GitVcsDriver.pullCurrentBranch.merge",
            cwd,
            ["merge", "--ff-only", "--no-autostash", "--", commitSha],
            { timeoutMs: null, appendTruncationMarker: true },
          );
          return {
            status:
              commitSha === expected.oid ? ("skipped_up_to_date" as const) : ("pulled" as const),
            refName,
            upstreamRef,
          };
        }),
      );
    }
    if ((yield* ops.readCurrentBranch("GitVcsDriver.pullCurrentBranch.recheck", cwd)) !== refName)
      return yield* changed();
    const beforeSha = yield* ops
      .runGitStdout("GitVcsDriver.pullCurrentBranch.beforeSha", cwd, ["rev-parse", "HEAD"], true)
      .pipe(Effect.map((stdout) => stdout.trim()));
    // After a successful pull, HEAD before and after decides the result, so its output is not
    // needed. A large fast-forward's diffstat can exceed the output cap, which must not fail a
    // pull Git applied.
    // A deadline would kill git mid-checkout (e.g. a slow LFS smudge) and strand a half-updated tree.
    const options = {
      timeoutMs: null,
      appendTruncationMarker: true,
      allowNonZeroExit: true,
    };
    let args = ["pull", "--ff-only"];
    let result = yield* ops.executeGitWithStableDiagnostics(
      "GitVcsDriver.pullCurrentBranch.pull",
      cwd,
      args,
      options,
    );
    if (result.exitCode !== 0 && isRefLockFailure(result.stderr)) {
      const [remote, mergeRefs, currentBranch, currentSha] = yield* Effect.all([
        ops.readConfigValue(cwd, `branch.${refName}.remote`),
        ops
          .runGitStdout(
            "GitVcsDriver.pullCurrentBranch.mergeRefs",
            cwd,
            ["config", "--get-all", `branch.${refName}.merge`],
            true,
          )
          .pipe(Effect.map((stdout) => trimAsciiWhitespace(stdout).split("\n").filter(Boolean))),
        ops
          .runGitStdout(
            "GitVcsDriver.pullCurrentBranch.currentBranch",
            cwd,
            ["symbolic-ref", "--quiet", "HEAD"],
            true,
          )
          .pipe(Effect.map(branchNameFromHeadRef)),
        ops
          .runGitStdout("GitVcsDriver.pullCurrentBranch.currentSha", cwd, ["rev-parse", "HEAD"])
          .pipe(Effect.map((stdout) => stdout.trim())),
      ]);
      // A full fetch can fail on an unrelated branch's lock. Keep that fetch as the
      // default, but retry only the configured upstream before any checkout movement.
      const [mergeRef] = mergeRefs;
      if (
        remote &&
        mergeRef &&
        mergeRefs.length === 1 &&
        currentBranch === refName &&
        currentSha === beforeSha
      ) {
        args = ["pull", "--ff-only", "--", remote, mergeRef];
        fetchedUpstreamOnly = true;
        result = yield* ops.executeGitWithStableDiagnostics(
          "GitVcsDriver.pullCurrentBranch.pull",
          cwd,
          args,
          options,
        );
      }
    }
    if (result.exitCode !== 0) {
      const reason = classifyGitFailure(result.stderr);
      return yield* new GitCommandError({
        ...gitCommandContext({ operation: "GitVcsDriver.pullCurrentBranch.pull", cwd, args }),
        ...(reason === null ? {} : { reason }),
        detail: fetchFailureDetail(result.stderr) ?? "git pull failed",
        exitCode: result.exitCode,
        stdoutLength: result.stdout.length,
        stderrLength: result.stderr.length,
      });
    }
    const afterSha = yield* ops
      .runGitStdout("GitVcsDriver.pullCurrentBranch.afterSha", cwd, ["rev-parse", "HEAD"], true)
      .pipe(Effect.map((stdout) => stdout.trim()));

    return {
      status:
        beforeSha.length > 0 && beforeSha === afterSha
          ? ("skipped_up_to_date" as const)
          : ("pulled" as const),
      refName,
      upstreamRef,
    };
  }, Effect.scoped);
  const pullCurrentBranch: GitVcsDriver.GitVcsDriver["Service"]["pullCurrentBranch"] = Effect.fn(
    "pullCurrentBranch",
  )(function* (cwd) {
    const expected = yield* AutomaticPullTarget;
    const pull = pullBranch(cwd, expected);
    if (expected) return yield* pull;
    return yield* mutateCheckout(cwd, pull);
  });
  return { resolvePushTarget, pushCurrentBranch, pullCurrentBranch } satisfies Pick<
    GitVcsDriverCoreOps,
    "resolvePushTarget" | "pushCurrentBranch" | "pullCurrentBranch"
  >;
}
