import * as Effect from "effect/Effect";
import * as KeyedLock from "../lib/KeyedLock.ts";
import type { GitCommandError } from "@hobotnica/contracts";
import type * as GitVcsDriver from "./GitVcsDriver.ts";
import { makeBaseBranch } from "./GitVcsDriverCore.baseBranch.ts";
import { makeBranches } from "./GitVcsDriverCore.branches.ts";
import { makeDetection } from "./GitVcsDriverCore.detection.ts";
import { type MakeExecuteOptions, makeExecute } from "./GitVcsDriverCore.execute.ts";
import { makeFetch } from "./GitVcsDriverCore.fetch.ts";
import { makePushPull } from "./GitVcsDriverCore.pushPull.ts";
import { makeRefs } from "./GitVcsDriverCore.refs.ts";
import { makeRemotes } from "./GitVcsDriverCore.remotes.ts";
import { makeRepository } from "./GitVcsDriverCore.repository.ts";
import { makeReview } from "./GitVcsDriverCore.review.ts";
import {
  type GitVcsDriverCoreOps,
  makeGitVcsDriverCoreSession,
} from "./GitVcsDriverCore.session.ts";
import { makeStatus } from "./GitVcsDriverCore.status.ts";
import { makeWorktrees } from "./GitVcsDriverCore.worktrees.ts";

export { worktreeOperationMarkers, isNonRepositoryGitStderr } from "./GitVcsDriverCore.failures.ts";

export const makeGitVcsDriverCore = Effect.fn("makeGitVcsDriverCore")(function* (
  options: MakeExecuteOptions = {},
) {
  // Domain operations refer to one another only when the assembled service handles a call.
  const ops = {} as GitVcsDriverCoreOps;
  const session = { ...(yield* makeGitVcsDriverCoreSession), ops };
  Object.assign(ops, yield* makeExecute(session, options));
  Object.assign(ops, yield* makeDetection(session));
  Object.assign(ops, yield* makeRepository(session));
  Object.assign(ops, makeRemotes(session));
  Object.assign(ops, makeBranches(session));
  Object.assign(ops, yield* makeBaseBranch(session));
  Object.assign(ops, yield* makeWorktrees(session));
  Object.assign(ops, yield* makeRefs(session));
  Object.assign(ops, yield* makeFetch(session));
  Object.assign(ops, makeReview(session));
  Object.assign(ops, yield* makeStatus(session));

  const checkoutLocks = yield* KeyedLock.make<string>();
  const mutateCheckout = <A, E>(cwd: string, mutation: Effect.Effect<A, E>) =>
    ops
      .resolveRepositoryPaths(cwd)
      .pipe(
        Effect.flatMap((paths) =>
          checkoutLocks.withLock(
            paths?.worktreeRoot ?? ops.normalizeRepositoryPathsCacheKey(cwd),
            mutation,
          ),
        ),
      );
  Object.assign(ops, makePushPull(session, mutateCheckout));

  const {
    refuseOtherVcs,
    repositoryRoot,
    detectRepository,
    listRemotes,
    headPath,
    currentBranch,
    hasCommit,
    hasRefNamed,
    upstreamDivergence,
    execute,
    statusDetails,
    statusDetailsLocal,
    statusDetailsRemote,
    readStatusPoll,
    readBranchPickerRefs,
    readRefSnapshot,
    pushHooks,
    resolvePushTarget,
    withListRefsInvalidation,
    pushCurrentBranch,
    pullCurrentBranch,
    readConfigValue,
    readBranchBase,
    resolveBranchName,
    listRefs,
    createWorktree,
    invalidateWorktreeCreationCaches,
    resolveCommit,
    resolvePrimaryRemoteName,
    resolveDefaultBranchName,
    resolveRemoteTrackingCommit,
    resolveWorktreeBaseRemote,
    fetchWorktreeBaseCommit,
    fetchRemoteTrackingBranch,
    writeConfigValue,
    removeWorktree,
    pruneWorktrees,
    deleteLocalBranch,
    renameBranch,
    invalidateRefs,
    listLocalBranchNames,
    listWorktreePaths,
  } = ops;

  // A checkout that selects another VCS must not be read or changed through its colocated Git.
  // Only the public service is guarded, so driver internals do not repeat the check.
  const gitOnly =
    <Args extends readonly [string | { readonly cwd: string }, ...ReadonlyArray<unknown>], A>(
      name: string,
      run: (...args: Args) => Effect.Effect<A, GitCommandError>,
    ) =>
    (...args: Args) =>
      refuseOtherVcs(
        `GitVcsDriver.${name}`,
        typeof args[0] === "string" ? args[0] : args[0].cwd,
      ).pipe(Effect.flatMap(() => run(...args)));

  // Status reads that cannot fail report null, their answer for an unreadable checkout.
  const gitOnlyOrNull =
    <Args extends readonly [string, ...ReadonlyArray<unknown>], A>(
      name: string,
      run: (...args: Args) => Effect.Effect<A | null>,
    ) =>
    (...args: Args) =>
      refuseOtherVcs(`GitVcsDriver.${name}`, args[0]).pipe(
        Effect.matchEffect({
          onFailure: () => Effect.succeed(null),
          onSuccess: () => run(...args),
        }),
      );

  // Forwarders retain the underlying Git operation spans.
  const driver: GitVcsDriver.GitVcsDriver["Service"] = {
    execute,
    repositoryRoot,
    detectRepository,
    listRemotes,
    headPath: gitOnlyOrNull("headPath", headPath),
    currentBranch: gitOnly("currentBranch", currentBranch),
    hasCommit: gitOnly("hasCommit", hasCommit),
    hasRefNamed: gitOnly("hasRefNamed", hasRefNamed),
    upstreamDivergence: gitOnly("upstreamDivergence", upstreamDivergence),
    statusDetails,
    statusDetailsLocal,
    statusDetailsRemote,
    readStatusPoll: gitOnlyOrNull("readStatusPoll", readStatusPoll),
    readStatusRefreshRefs: gitOnlyOrNull("readStatusRefreshRefs", (cwd, options) =>
      options === undefined
        ? readBranchPickerRefs(cwd)
        : resolveCommit({ cwd, revision: `refs/heads/${options.branch}` }).pipe(
            Effect.map(({ commitSha }) => commitSha),
            Effect.orElseSucceed(() => null),
          ),
    ),
    readRefSnapshot: gitOnlyOrNull("readRefSnapshot", readRefSnapshot),
    pushHooks,
    resolvePushTarget,
    pushCurrentBranch: gitOnly("pushCurrentBranch", (cwd, fallbackBranch, options) =>
      withListRefsInvalidation(cwd, pushCurrentBranch(cwd, fallbackBranch, options)),
    ),
    pullCurrentBranch: gitOnly("pullCurrentBranch", (cwd) =>
      withListRefsInvalidation(cwd, pullCurrentBranch(cwd)),
    ),
    readConfigValue,
    readBranchBase,
    resolveBranchName,
    listRefs: gitOnly("listRefs", listRefs),
    createWorktree: gitOnly("createWorktree", (input, options) =>
      createWorktree(input, options).pipe(
        Effect.ensuring(invalidateWorktreeCreationCaches(input.cwd)),
      ),
    ),
    resolveCommit,
    resolvePrimaryRemoteName: gitOnly("resolvePrimaryRemoteName", resolvePrimaryRemoteName),
    resolveDefaultBranchName: gitOnly("resolveDefaultBranchName", resolveDefaultBranchName),
    resolveRemoteTrackingCommit: gitOnly(
      "resolveRemoteTrackingCommit",
      resolveRemoteTrackingCommit,
    ),
    resolveWorktreeBaseRemote: gitOnly("resolveWorktreeBaseRemote", resolveWorktreeBaseRemote),
    fetchWorktreeBaseCommit: gitOnly("fetchWorktreeBaseCommit", (input) =>
      withListRefsInvalidation(input.cwd, fetchWorktreeBaseCommit(input)),
    ),
    fetchRemoteTrackingBranch: gitOnly("fetchRemoteTrackingBranch", (input) =>
      withListRefsInvalidation(input.cwd, fetchRemoteTrackingBranch(input)),
    ),
    writeConfigValue: gitOnly("writeConfigValue", writeConfigValue),
    removeWorktree: gitOnly("removeWorktree", (input) =>
      withListRefsInvalidation(input.cwd, removeWorktree(input)),
    ),
    pruneWorktrees: gitOnly("pruneWorktrees", (input) =>
      withListRefsInvalidation(input.cwd, pruneWorktrees(input)),
    ),
    deleteLocalBranch: gitOnly("deleteLocalBranch", (input) =>
      withListRefsInvalidation(input.cwd, deleteLocalBranch(input)),
    ),
    renameBranch: gitOnly("renameBranch", (input) =>
      withListRefsInvalidation(input.cwd, mutateCheckout(input.cwd, renameBranch(input))),
    ),
    invalidateRefs,
    listLocalBranchNames: gitOnly("listLocalBranchNames", listLocalBranchNames),
    listWorktreePaths,
  };
  return driver;
});
