import * as Cache from "effect/Cache";
import * as Effect from "effect/Effect";
import { GitCommandError, trimAsciiWhitespace } from "@hobotnica/contracts";
import {
  parseRemoteNames,
  parseRemoteNamesInGitOrder,
  parseRemoteRefWithRemoteNames,
} from "../git/remoteRefs.ts";
import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";
import type * as GitVcsDriver from "./GitVcsDriver.ts";
import { gitCommandContext } from "./GitVcsDriverCore.failures.ts";
import {
  parseDefaultBranchFromRemoteHeadRef,
  parseRemoteFetchUrls,
  parseUpstreamRefByFirstSeparator,
  parseUpstreamRefWithRemoteNames,
  sanitizeRemoteName,
} from "./GitVcsDriverCore.parsing.ts";
import type { GitVcsDriverCoreOps, GitVcsDriverCoreSession } from "./GitVcsDriverCore.session.ts";

export function makeRemotes({ ops }: GitVcsDriverCoreSession) {
  // `--abbrev-ref` prints `remotes/origin/<name>` when a local `origin/<name>` branch exists.
  const readCurrentUpstreamRef = Effect.fn("readCurrentUpstreamRef")(function* (cwd: string) {
    const upstreamRef = yield* ops
      .runGitStdout(
        "GitVcsDriver.resolveCurrentUpstream",
        cwd,
        ["rev-parse", "--symbolic-full-name", "@{upstream}"],
        true,
      )
      .pipe(
        Effect.map((stdout) =>
          trimAsciiWhitespace(stdout).replace(/^refs\/(?:remotes|heads)\//, ""),
        ),
      );

    if (upstreamRef.length === 0 || upstreamRef === "@{upstream}") {
      return null;
    }
    return upstreamRef;
  });

  const resolveCurrentUpstream = Effect.fn("resolveCurrentUpstream")(function* (
    cwd: string,
    knownUpstreamRef?: string,
  ) {
    const upstreamRef = knownUpstreamRef ?? (yield* readCurrentUpstreamRef(cwd));
    if (upstreamRef === null) {
      return null;
    }

    const remoteNames = yield* ops
      .runGitStdout("GitVcsDriver.listRemoteNames", cwd, ["remote"])
      .pipe(
        Effect.map(parseRemoteNames),
        Effect.orElseSucceed((): ReadonlyArray<string> => []),
      );
    return (
      parseUpstreamRefWithRemoteNames(upstreamRef, remoteNames) ??
      parseUpstreamRefByFirstSeparator(upstreamRef)
    );
  });

  const resolveDefaultBranchName = (
    cwd: string,
    remoteName: string,
    gitDirArgs: ReadonlyArray<string> = [],
  ): Effect.Effect<string | null, GitCommandError> =>
    ops
      .executeGit(
        "GitVcsDriver.resolveDefaultBranchName",
        cwd,
        // Unlike `symbolic-ref`, this fails when the remote deleted the branch HEAD points at.
        [
          ...gitDirArgs,
          "rev-parse",
          "--verify",
          "--quiet",
          "--symbolic-full-name",
          `refs/remotes/${remoteName}/HEAD`,
        ],
        { allowNonZeroExit: true },
      )
      .pipe(
        Effect.map((result) => {
          if (result.exitCode !== 0) {
            return null;
          }
          return parseDefaultBranchFromRemoteHeadRef(result.stdout, remoteName);
        }),
      );

  const remoteBranchExists = (
    input: GitVcsDriver.GitRemoteBranchExistsInput,
  ): Effect.Effect<boolean, GitCommandError> =>
    ops
      .executeGit(
        "GitVcsDriver.remoteBranchExists",
        input.cwd,
        ["show-ref", "--verify", "--quiet", `refs/remotes/${input.remoteName}/${input.refName}`],
        {
          allowNonZeroExit: true,
        },
      )
      .pipe(Effect.map((result) => result.exitCode === 0));

  const remoteExists = (
    input: GitVcsDriver.GitRemoteExistsInput,
  ): Effect.Effect<boolean, GitCommandError> =>
    ops
      .executeGit(
        "GitVcsDriver.remoteExists",
        input.cwd,
        ["remote", "get-url", "--", input.remoteName],
        {
          allowNonZeroExit: true,
        },
      )
      .pipe(Effect.map((result) => result.exitCode === 0));

  const originRemoteExists = (cwd: string): Effect.Effect<boolean, GitCommandError> =>
    remoteExists({ cwd, remoteName: "origin" });

  const listRemoteNames = (
    cwd: string,
    gitDirArgs: ReadonlyArray<string> = [],
  ): Effect.Effect<ReadonlyArray<string>, GitCommandError> =>
    ops
      .runGitStdout("GitVcsDriver.listRemoteNames", cwd, [...gitDirArgs, "remote"])
      .pipe(Effect.map(parseRemoteNamesInGitOrder));

  // Only the destination remote's prefix is dropped; `alice/fix` pushed to origin keeps its full name.
  const resolvePublishBranchName = (branchName: string, remoteName: string) =>
    parseRemoteRefWithRemoteNames(branchName, [remoteName])?.branchName ?? branchName;

  const hasAnyRemote = (cwd: string) =>
    ops.resolveRepositoryPaths(cwd).pipe(
      Effect.orElseSucceed(() => null),
      Effect.flatMap((paths) =>
        paths === null
          ? listRemoteNames(cwd).pipe(Effect.map((remoteNames) => remoteNames.length > 0))
          : Cache.get(ops.primaryRemoteExistsCache, paths.gitCommonDir),
      ),
    );

  // Local-only repositories are normal and status polls them, so the span succeeds with null.
  // Callers that need a remote fail in their own span.
  const findPrimaryRemoteName = Effect.fn("resolvePrimaryRemoteName")(function* (cwd: string) {
    if (!(yield* hasAnyRemote(cwd))) {
      return null;
    }
    if (yield* originRemoteExists(cwd)) {
      return "origin";
    }
    const [firstRemote] = yield* listRemoteNames(cwd);
    return firstRemote ?? null;
  });

  const resolvePrimaryDefaultBranchName = Effect.fn("GitVcsDriver.resolvePrimaryDefaultBranchName")(
    function* (cwd: string, gitDirArgs: ReadonlyArray<string> = []) {
      const originDefault = yield* resolveDefaultBranchName(cwd, "origin", gitDirArgs);
      if (originDefault !== null) return originDefault;
      const remoteNames = yield* listRemoteNames(cwd, gitDirArgs);
      const [firstRemote] = remoteNames;
      return firstRemote === undefined || remoteNames.includes("origin")
        ? null
        : yield* resolveDefaultBranchName(cwd, firstRemote, gitDirArgs);
    },
  );

  const resolvePrimaryRemoteName = (cwd: string) =>
    findPrimaryRemoteName(cwd).pipe(
      Effect.filterOrFail(
        (remoteName): remoteName is string => remoteName !== null,
        () =>
          new GitCommandError({
            ...gitCommandContext({
              operation: "GitVcsDriver.resolvePrimaryRemoteName",
              cwd,
              args: ["remote"],
            }),
            detail: "No git remote is configured for this repository.",
          }),
      ),
    );

  const resolveConfiguredPushRemoteName = Effect.fn("resolveConfiguredPushRemoteName")(function* (
    cwd: string,
    refName: string,
  ) {
    const branchPushRemote = yield* ops
      .runGitStdout(
        "GitVcsDriver.resolvePushRemoteName.branchPushRemote",
        cwd,
        ["config", "--get", `branch.${refName}.pushRemote`],
        true,
      )
      .pipe(Effect.map(trimAsciiWhitespace));
    if (branchPushRemote.length > 0) {
      return branchPushRemote;
    }

    const pushDefaultRemote = yield* ops
      .runGitStdout(
        "GitVcsDriver.resolvePushRemoteName.remotePushDefault",
        cwd,
        ["config", "--get", "remote.pushDefault"],
        true,
      )
      .pipe(Effect.map(trimAsciiWhitespace));
    return pushDefaultRemote.length > 0 ? pushDefaultRemote : null;
  });

  const resolvePushRemoteName = Effect.fn("resolvePushRemoteName")(function* (
    cwd: string,
    refName: string,
    fallbackRemoteName: string | null = null,
  ) {
    const configuredRemote = yield* resolveConfiguredPushRemoteName(cwd, refName);
    if (configuredRemote) {
      return configuredRemote;
    }

    if (fallbackRemoteName) {
      return fallbackRemoteName;
    }

    return yield* resolvePrimaryRemoteName(cwd).pipe(Effect.orElseSucceed(() => null));
  });

  const remoteRefContainsHead = (cwd: string, remoteRef: string) =>
    ops
      .executeGit(
        "GitVcsDriver.pushCurrentBranch.publishContainsHead",
        cwd,
        ["merge-base", "--is-ancestor", "HEAD", `refs/remotes/${remoteRef}`],
        { allowNonZeroExit: true },
      )
      .pipe(
        Effect.map((result) => result.exitCode === 0),
        Effect.orElseSucceed(() => false),
      );

  // A fetch reads only the remote's first url, while a push writes every push URL (pushurl, else
  // each url). A fetched ref is evidence of the push destination only when those are the same one.
  const pushesOnlyToFetchUrl = Effect.fn("GitVcsDriver.pushesOnlyToFetchUrl")(
    function* (cwd: string, remoteName: string) {
      const [fetchUrl, pushUrls] = yield* Effect.all([
        ops.runGitStdout("GitVcsDriver.pushesOnlyToFetchUrl.fetchUrl", cwd, [
          "remote",
          "get-url",
          "--",
          remoteName,
        ]),
        ops.runGitStdout("GitVcsDriver.pushesOnlyToFetchUrl.pushUrls", cwd, [
          "remote",
          "get-url",
          "--push",
          "--all",
          "--",
          remoteName,
        ]),
      ]);
      // Preserve whitespace in URLs and reject ambiguous multiline fetch URLs.
      return (
        fetchUrl.endsWith("\n") && !fetchUrl.slice(0, -1).includes("\n") && pushUrls === fetchUrl
      );
    },
    Effect.orElseSucceed(() => false),
  );

  const ensureRemote: GitVcsDriver.GitVcsDriver["Service"]["ensureRemote"] = Effect.fn(
    "ensureRemote",
  )(function* (input) {
    const preferredName = sanitizeRemoteName(input.preferredName);
    const normalizedTargetUrl = sourceControlDefinitions.repositoryKeyFromRemote(input.url);
    const listRemoteFetchUrls = ops
      .runGitStdout("GitVcsDriver.ensureRemote.listRemoteUrls", input.cwd, ["remote", "-v"])
      .pipe(Effect.map((stdout) => parseRemoteFetchUrls(stdout)));
    const findMatchingRemote = (remoteFetchUrls: Map<string, string>) =>
      Array.from(remoteFetchUrls.entries()).find(
        ([, remoteUrl]) =>
          sourceControlDefinitions.repositoryKeyFromRemote(remoteUrl) === normalizedTargetUrl,
      )?.[0];

    const remoteFetchUrls = yield* listRemoteFetchUrls;
    const existing = findMatchingRemote(remoteFetchUrls);
    if (existing !== undefined) return existing;

    let remoteName = preferredName;
    let suffix = 1;
    while (remoteFetchUrls.has(remoteName)) {
      remoteName = `${preferredName}-${suffix}`;
      suffix += 1;
    }

    return yield* ops
      .executeGitWithStableDiagnostics(
        "GitVcsDriver.ensureRemote.add",
        input.cwd,
        ["remote", "add", "--", remoteName, input.url],
        { writesSharedConfig: true },
      )
      .pipe(
        ops.retryWhileConfigLocked,
        Effect.as(remoteName),
        // A parallel launch for the same fork may have added it since the listing above.
        Effect.catch((error) =>
          listRemoteFetchUrls.pipe(
            Effect.flatMap((current) => {
              const added = findMatchingRemote(current);
              return added === undefined ? Effect.fail(error) : Effect.succeed(added);
            }),
          ),
        ),
      );
  });

  const setBranchUpstream: GitVcsDriver.GitVcsDriver["Service"]["setBranchUpstream"] = Effect.fn(
    "setBranchUpstream",
  )(
    function* (input) {
      const args = [
        "branch",
        "--set-upstream-to",
        `refs/remotes/${input.remoteName}/${input.remoteBranch}`,
        "--",
        input.branch,
      ];
      const result = yield* ops.executeGitWithStableDiagnostics(
        "GitVcsDriver.setBranchUpstream",
        input.cwd,
        args,
        { allowNonZeroExit: true },
      );
      if (result.exitCode === 0) return;
      // Git requires a configured fetch mapping even when the tracking ref already exists. The
      // mapping is a glob because an exact source fails every later fetch once the branch is deleted.
      if (
        /^fatal: cannot set up tracking information; starting point '.+' is not a branch$/m.test(
          result.stderr,
        )
      ) {
        yield* ops
          .executeGitWithStableDiagnostics(
            "GitVcsDriver.setBranchUpstream.addFetchMapping",
            input.cwd,
            [
              "config",
              "--add",
              `remote.${input.remoteName}.fetch`,
              `+refs/heads/${input.remoteBranch}*:refs/remotes/${input.remoteName}/${input.remoteBranch}*`,
            ],
          )
          .pipe(ops.retryWhileConfigLocked);
      }
      yield* ops
        .executeGitWithStableDiagnostics("GitVcsDriver.setBranchUpstream", input.cwd, args)
        .pipe(ops.retryWhileConfigLocked);
    },
    // Keep mapping detection and both writes under the same lock across sibling worktrees.
    (effect, input) => ops.withSharedConfigLock(input.cwd, effect),
  );
  return {
    readCurrentUpstreamRef,
    resolveCurrentUpstream,
    resolveDefaultBranchName,
    remoteBranchExists,
    listRemoteNames,
    resolvePublishBranchName,
    hasAnyRemote,
    findPrimaryRemoteName,
    resolvePrimaryDefaultBranchName,
    resolvePrimaryRemoteName,
    resolveConfiguredPushRemoteName,
    resolvePushRemoteName,
    remoteRefContainsHead,
    pushesOnlyToFetchUrl,
    ensureRemote,
    setBranchUpstream,
  } satisfies Pick<
    GitVcsDriverCoreOps,
    | "readCurrentUpstreamRef"
    | "resolveCurrentUpstream"
    | "resolveDefaultBranchName"
    | "remoteBranchExists"
    | "listRemoteNames"
    | "resolvePublishBranchName"
    | "hasAnyRemote"
    | "findPrimaryRemoteName"
    | "resolvePrimaryDefaultBranchName"
    | "resolvePrimaryRemoteName"
    | "resolveConfiguredPushRemoteName"
    | "resolvePushRemoteName"
    | "remoteRefContainsHead"
    | "pushesOnlyToFetchUrl"
    | "ensureRemote"
    | "setBranchUpstream"
  >;
}
