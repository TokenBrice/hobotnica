import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { GitCommandError, trimAsciiWhitespace } from "@hobotnica/contracts";
import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";
import {
  appendUnique,
  type BranchHeadContext,
  parseRepositoryNameWithOwnerFromRemoteUrl,
  parseRepositoryOwnerLogin,
  prLookupGitReads,
  publishedRemoteName,
  type SharedPrLookupGitReads,
} from "./GitManager.prMatching.ts";
import {
  type GitManagerOps,
  type GitManagerSession,
  STATUS_RESULT_CACHE_CAPACITY,
} from "./GitManager.session.ts";
import { extractBranchNameFromRemoteRef, parseRemoteNamesInGitOrder } from "../vcs/remoteRefs.ts";

export function makeHeadContext({ ctx, state }: GitManagerSession) {
  const { gitCore, readRemoteUrl, sourceControlProviders, sourceControlProvider } = ctx;
  const { isActivePrLookupGitReads, prLookupEpoch, localStatusGitReads } = state;

  const readLookupRemotes = (cwd: string, operation: string) =>
    Effect.flatMap(prLookupGitReads, (shared) => {
      if (isActivePrLookupGitReads(shared, cwd) && shared.remotes !== undefined) {
        return Effect.succeed(shared.remotes);
      }
      return gitCore
        .execute({
          operation,
          cwd,
          args: ["remote"],
          timeoutMs: 5_000,
        })
        .pipe(
          Effect.map((result) => parseRemoteNamesInGitOrder(result.stdout)),
          Effect.tap((remoteNames) =>
            Effect.sync(() => {
              if (isActivePrLookupGitReads(shared, cwd)) {
                shared.remotes = remoteNames;
              }
            }),
          ),
        );
    });
  const readLookupConfigValue = (cwd: string, key: string) =>
    Effect.flatMap(prLookupGitReads, (shared) => {
      if (isActivePrLookupGitReads(shared, cwd)) {
        const cached = shared.configValues.get(key);
        if (cached !== undefined) return Effect.succeed(cached.value);
      }
      return Clock.currentTimeMillis.pipe(
        Effect.flatMap((readAtMs) =>
          gitCore.readConfigValue(cwd, key).pipe(
            Effect.tap((value) =>
              Effect.sync(() => {
                if (isActivePrLookupGitReads(shared, cwd)) {
                  shared.configValues.set(key, { readAtMs, value });
                }
              }),
            ),
          ),
        ),
      );
    });
  const readLookupRemoteUrl = (cwd: string, remoteName: string) =>
    Effect.flatMap(prLookupGitReads, (shared) => {
      if (isActivePrLookupGitReads(shared, cwd)) {
        const cached = shared.remoteUrls.get(remoteName);
        if (cached !== undefined) return Effect.succeed(cached.value);
      }
      return Clock.currentTimeMillis.pipe(
        Effect.flatMap((readAtMs) =>
          readRemoteUrl(cwd, remoteName).pipe(
            Effect.tap((remoteUrl) =>
              Effect.sync(() => {
                if (isActivePrLookupGitReads(shared, cwd)) {
                  shared.remoteUrls.set(remoteName, { readAtMs, value: remoteUrl });
                }
              }),
            ),
          ),
        ),
      );
    });

  const readConfigValueNullable = (cwd: string, key: string) =>
    readLookupConfigValue(cwd, key).pipe(Effect.orElseSucceed(() => null));
  const readRemoteUrlNullable = (cwd: string, remoteName: string) =>
    readLookupRemoteUrl(cwd, remoteName).pipe(Effect.orElseSucceed(() => null));

  // Whether the remote's host creates change requests in this remote's repository. A host's tools
  // can let configuration, such as gh's default repository, name another one.
  const targetsRemote = Effect.fn("targetsRemote")(function* (
    cwd: string,
    remoteName: string,
    remote: { readonly remoteUrl: string | null; readonly repositoryNameWithOwner: string | null },
  ) {
    const provider =
      remote.remoteUrl === null ? null : sourceControlDefinitions.recognizeRemote(remote.remoteUrl);
    if (remote.remoteUrl === null || provider === null) return true;
    const context = { provider, remoteName, remoteUrl: remote.remoteUrl };
    const handle = yield* sourceControlProviders
      .resolveHandle({ cwd, context })
      .pipe(Effect.orElseSucceed(() => null));
    const createsChangeRequestsIn = handle?.provider.createsChangeRequestsIn;
    if (createsChangeRequestsIn === undefined) return true;
    return yield* createsChangeRequestsIn({
      cwd,
      context: handle?.context ?? context,
      repository: remote.repositoryNameWithOwner,
    });
  });

  const resolveHostingProvider = Effect.fn("resolveHostingProvider")(function* (
    cwd: string,
    branch: string | null,
  ) {
    const preferredRemoteName =
      branch === null
        ? "origin"
        : ((yield* readConfigValueNullable(cwd, `branch.${branch}.remote`)) ?? "origin");
    const remoteUrl =
      (yield* readRemoteUrlNullable(cwd, preferredRemoteName)) ??
      (yield* readRemoteUrlNullable(cwd, "origin"));

    const provider = remoteUrl ? sourceControlDefinitions.recognizeRemote(remoteUrl) : null;
    if (!remoteUrl || provider?.kind !== "unknown") return provider;
    const handle = yield* sourceControlProviders
      .resolveHandle({
        cwd,
        context: { provider, remoteName: preferredRemoteName, remoteUrl },
      })
      .pipe(Effect.orElseSucceed(() => null));
    return handle?.context?.provider ?? provider;
  });
  const resolveHostingProviderForLocalStatus = (cwd: string, branch: string | null) =>
    Effect.suspend(() => {
      const reads: SharedPrLookupGitReads = {
        open: true,
        queriedProvider: false,
        cwd,
        epoch: prLookupEpoch(cwd),
        remotes: undefined,
        configValues: new Map(),
        remoteUrls: new Map(),
      };
      return resolveHostingProvider(cwd, branch).pipe(
        Effect.provideService(prLookupGitReads, reads),
        Effect.ensuring(
          Effect.sync(() => {
            reads.open = false;
            localStatusGitReads.delete(cwd);
            if (localStatusGitReads.size >= STATUS_RESULT_CACHE_CAPACITY) {
              const oldestCwd = localStatusGitReads.keys().next().value;
              if (oldestCwd !== undefined) localStatusGitReads.delete(oldestCwd);
            }
            localStatusGitReads.set(cwd, reads);
          }),
        ),
      );
    });

  const resolveRemoteRepositoryContext = Effect.fn("resolveRemoteRepositoryContext")(function* (
    cwd: string,
    remoteName: string | null,
  ) {
    if (!remoteName) {
      return {
        remoteUrl: null,
        remoteUrlKey: null,
        repositoryNameWithOwner: null,
        ownerLogin: null,
      };
    }

    const remoteUrl = yield* readRemoteUrlNullable(cwd, remoteName);
    let repositoryNameWithOwner = parseRepositoryNameWithOwnerFromRemoteUrl(remoteUrl);
    if (
      remoteUrl !== null &&
      /^https?:\/\//iu.test(remoteUrl) &&
      (repositoryNameWithOwner?.split("/").length ?? 0) > 2
    ) {
      const kind = sourceControlDefinitions.recognizeRemote(remoteUrl)?.kind;
      const provider =
        kind === undefined
          ? undefined
          : yield* (
              kind === "unknown" ? sourceControlProvider(cwd) : sourceControlProviders.get(kind)
            ).pipe(Effect.orElseSucceed(() => undefined));
      repositoryNameWithOwner = parseRepositoryNameWithOwnerFromRemoteUrl(remoteUrl, provider);
    }
    return {
      remoteUrl,
      remoteUrlKey: remoteUrl ? sourceControlDefinitions.repositoryKeyFromRemote(remoteUrl) : null,
      repositoryNameWithOwner,
      ownerLogin: parseRepositoryOwnerLogin(repositoryNameWithOwner),
    };
  });

  const resolveHeadAndOriginContexts = (cwd: string, remoteName: string | null) =>
    remoteName === "origin"
      ? resolveRemoteRepositoryContext(cwd, "origin").pipe(
          Effect.map((origin) => [origin, origin] as const),
        )
      : Effect.all(
          [
            resolveRemoteRepositoryContext(cwd, remoteName),
            resolveRemoteRepositoryContext(cwd, "origin"),
          ],
          { concurrency: "unbounded" },
        );

  const resolveBranchHeadContext = Effect.fn("resolveBranchHeadContext")(function* (
    cwd: string,
    details: { branch: string; upstreamRef: string | null; remoteName?: string },
  ) {
    const branchRemote =
      details.remoteName ??
      (yield* readConfigValueNullable(cwd, `branch.${details.branch}.remote`));
    const remoteName = publishedRemoteName(branchRemote);
    const headBranchFromUpstream =
      details.upstreamRef && branchRemote !== "."
        ? extractBranchNameFromRemoteRef(details.upstreamRef, { remoteName })
        : "";
    const headBranch = headBranchFromUpstream.length > 0 ? headBranchFromUpstream : details.branch;
    const shouldProbeLocalBranchSelector =
      headBranchFromUpstream.length === 0 || headBranch === details.branch;

    const [remoteRepository, originRepository] = yield* resolveHeadAndOriginContexts(
      cwd,
      remoteName,
    );

    // With no origin to compare against, the only remote is the repository change requests
    // are created in unless the host's own configuration names another, so a branch on it is
    // not a fork. With several remotes, or with that other target, it may still be a fork.
    const isOnlyRemote =
      remoteName !== null &&
      remoteName !== "origin" &&
      originRepository.remoteUrlKey === null &&
      (yield* readLookupRemotes(cwd, "GitManager.resolveBranchHeadContext.remotes").pipe(
        Effect.map((remotes) => remotes.length),
        Effect.orElseSucceed(() => 0),
      )) === 1 &&
      (yield* targetsRemote(cwd, remoteName, remoteRepository));
    const isForeignRemote = remoteName !== null && remoteName !== "origin" && !isOnlyRemote;

    const isCrossRepository =
      (remoteRepository.repositoryNameWithOwner !== null &&
      originRepository.repositoryNameWithOwner !== null
        ? remoteRepository.repositoryNameWithOwner.toLowerCase() !==
          originRepository.repositoryNameWithOwner.toLowerCase()
        : isForeignRemote && remoteRepository.repositoryNameWithOwner !== null) ||
      // A fork as origin, with the host targeting another remote such as upstream.
      (remoteName !== null &&
        !isOnlyRemote &&
        remoteRepository.repositoryNameWithOwner !== null &&
        !(yield* targetsRemote(cwd, remoteName, remoteRepository)));

    const ownerHeadSelector =
      remoteRepository.ownerLogin && headBranch.length > 0
        ? `${remoteRepository.ownerLogin}:${headBranch}`
        : null;
    const remoteAliasHeadSelector =
      remoteName && headBranch.length > 0 ? `${remoteName}:${headBranch}` : null;
    const shouldProbeRemoteOwnedSelectors = isCrossRepository || isForeignRemote;

    const headSelectors: string[] = [];
    if (isCrossRepository && shouldProbeRemoteOwnedSelectors) {
      appendUnique(headSelectors, ownerHeadSelector);
      appendUnique(
        headSelectors,
        remoteAliasHeadSelector !== ownerHeadSelector ? remoteAliasHeadSelector : null,
      );
    }
    if (shouldProbeLocalBranchSelector) {
      appendUnique(headSelectors, details.branch);
    }
    appendUnique(headSelectors, headBranch !== details.branch ? headBranch : null);
    if (!isCrossRepository && shouldProbeRemoteOwnedSelectors) {
      appendUnique(headSelectors, ownerHeadSelector);
      appendUnique(
        headSelectors,
        remoteAliasHeadSelector !== ownerHeadSelector ? remoteAliasHeadSelector : null,
      );
    }

    return {
      localBranch: details.branch,
      headBranch,
      headSelectors,
      preferredHeadSelector:
        ownerHeadSelector && isCrossRepository ? ownerHeadSelector : headBranch,
      remoteName,
      headRemoteUrlKey:
        remoteRepository.remoteUrlKey ??
        (remoteName === null ? originRepository.remoteUrlKey : null),
      targetRemoteUrlKey: originRepository.remoteUrlKey,
      headRepositoryNameWithOwner: remoteRepository.repositoryNameWithOwner,
      headRepositoryOwnerLogin: remoteRepository.ownerLogin,
      isCrossRepository,
    } satisfies BranchHeadContext;
  });

  // Remote names can contain slashes; match refs literally.
  const findRemoteTrackingRemote = Effect.fn("findRemoteTrackingRemote")(function* (
    cwd: string,
    branch: string,
    preferredRemoteName: string | null,
  ) {
    if (branch.length === 0) return null;
    return yield* Effect.gen(function* () {
      const remoteNames = yield* readLookupRemotes(
        cwd,
        "GitManager.findRemoteTrackingRemote.remotes",
      );
      if (remoteNames.length === 0) return null;
      const refs = new Set(
        (yield* gitCore.execute({
          operation: "GitManager.findRemoteTrackingRemote.refs",
          cwd,
          args: [
            "for-each-ref",
            "--format=%(refname)",
            ...remoteNames.map((name) => `refs/remotes/${name}/${branch}`),
          ],
          timeoutMs: 5_000,
        })).stdout
          .split("\n")
          .map(trimAsciiWhitespace)
          .filter((ref) => ref.length > 0),
      );
      const matching = remoteNames.filter((name) => refs.has(`refs/remotes/${name}/${branch}`));
      if (preferredRemoteName !== null && matching.includes(preferredRemoteName)) {
        return preferredRemoteName;
      }
      if (matching.includes("origin")) return "origin";
      return matching[0] ?? null;
    });
  });

  const findPublishedBranchRemote = Effect.fn("findPublishedBranchRemote")(function* (
    cwd: string,
    branch: string,
  ) {
    const localRef = `refs/heads/${branch}`;
    const remoteNames = yield* readLookupRemotes(
      cwd,
      "GitManager.findPublishedBranchRemote.remotes",
    );
    if (remoteNames.length === 0) return null;

    const refs = yield* gitCore.execute({
      operation: "GitManager.findPublishedBranchRemote",
      cwd,
      args: [
        "for-each-ref",
        "--format=%(refname)%00%(objectname)",
        localRef,
        ...remoteNames.map((name) => `refs/remotes/${name}/${branch}`),
      ],
      timeoutMs: 5_000,
    });
    const oidByRef = new Map(
      refs.stdout
        .split("\n")
        .map((line) => trimAsciiWhitespace(line).split("\u0000"))
        .filter((entry): entry is [string, string] => entry.length === 2),
    );
    const localOid = oidByRef.get(localRef);
    if (!localOid) return null;

    const remoteRefs = remoteNames.flatMap((name) => {
      const oid = oidByRef.get(`refs/remotes/${name}/${branch}`);
      return oid ? [{ name, oid }] : [];
    });
    const exactRemotes = remoteRefs.filter((remote) => remote.oid === localOid);
    if (exactRemotes.length > 1) return null;
    let remoteName = exactRemotes[0]?.name;
    if (remoteName === undefined) {
      const ancestorRemotes = yield* Effect.forEach(
        remoteRefs,
        (remote) =>
          gitCore
            .execute({
              operation: "GitManager.findPublishedBranchRemote.ancestor",
              cwd,
              args: ["merge-base", "--is-ancestor", remote.oid, localOid],
              allowNonZeroExit: true,
              timeoutMs: 5_000,
            })
            .pipe(
              Effect.flatMap((result) => {
                // Exit 1 means non-ancestor; other failures must reject inference rather than pick another fork.
                if (result.exitCode === 0) return Effect.succeed(remote.name);
                if (result.exitCode === 1) return Effect.succeed(null);
                return new GitCommandError({
                  operation: "GitManager.findPublishedBranchRemote.ancestor",
                  command: "git merge-base --is-ancestor",
                  cwd,
                  exitCode: result.exitCode,
                  detail: "Ancestry probe failed; rejecting ancestry inference.",
                });
              }),
            ),
        { concurrency: "unbounded" },
      );
      const matches = ancestorRemotes.filter((name) => name !== null);
      if (matches.length !== 1) return null;
      remoteName = matches[0];
    }
    if (remoteName === undefined) return null;
    const remoteUrl = yield* readRemoteUrlNullable(cwd, remoteName);
    return remoteUrl === null ? null : remoteName;
  });
  // Whether this checkout holds `commit` and last saw its remotes hold `branch` elsewhere. A
  // commit it never fetched is someone else's push, which is newer than the checkout's view.
  const remoteBranchLeftCommit = Effect.fn("GitManager.remoteBranchLeftCommit")(
    function* (cwd: string, branch: string, commit: string) {
      if (!/^[0-9a-f]{7,64}$/i.test(commit)) return false;
      const remoteNames = yield* readLookupRemotes(
        cwd,
        "GitManager.remoteBranchLeftCommit.remotes",
      );
      if (remoteNames.length === 0) return false;
      const refs = new Set(remoteNames.map((name) => `refs/remotes/${name}/${branch}`));
      const listed = yield* gitCore.execute({
        operation: "GitManager.remoteBranchLeftCommit",
        cwd,
        args: ["for-each-ref", "--format=%(refname)%00%(objectname)", ...refs],
        timeoutMs: 5_000,
      });
      // for-each-ref also lists refs below a pattern, such as origin/feature/x for feature.
      const tracked = listed.stdout
        .split("\n")
        .map((line) => trimAsciiWhitespace(line).split("\u0000"))
        .flatMap(([ref, oid]) => (ref !== undefined && oid && refs.has(ref) ? [oid] : []));
      if (tracked.length === 0 || tracked.some((oid) => oid.startsWith(commit.toLowerCase()))) {
        return false;
      }
      yield* gitCore.resolveCommit({ cwd, revision: commit });
      return true;
    },
    Effect.orElseSucceed(() => false),
  );

  const pullRequestDetail: GitManagerOps["pullRequestDetail"] = Effect.fn(
    "GitManager.pullRequestDetail",
  )(function* ({ cwd, reference }) {
    const startedAt = yield* Clock.currentTimeMillis;
    // Agents pin merges to this headSha, so it must not come from a stale snapshot.
    const read = ctx.pullRequests.detail({ ...reference, allowStale: false });
    const detail = yield* read;
    if (
      detail.state !== "open" ||
      detail.headSha === undefined ||
      detail.observedAt === undefined ||
      detail.observedAt >= startedAt ||
      !(yield* remoteBranchLeftCommit(cwd, detail.headBranch, detail.headSha))
    ) {
      return detail;
    }
    yield* ctx.pullRequests.invalidate({ reference });
    return yield* read;
  });

  return {
    pullRequestDetail,
    readLookupRemotes,
    readLookupConfigValue,
    resolveHostingProviderForLocalStatus,
    resolveBranchHeadContext,
    findRemoteTrackingRemote,
    findPublishedBranchRemote,
  } satisfies Pick<
    GitManagerOps,
    | "pullRequestDetail"
    | "readLookupRemotes"
    | "readLookupConfigValue"
    | "resolveHostingProviderForLocalStatus"
    | "resolveBranchHeadContext"
    | "findRemoteTrackingRemote"
    | "findPublishedBranchRemote"
  >;
}
