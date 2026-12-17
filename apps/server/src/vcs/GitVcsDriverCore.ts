import * as Effect from "effect/Effect";
import * as KeyedLock from "../lib/KeyedLock.ts";
import type * as GitVcsDriver from "./GitVcsDriver.ts";
import { makeBaseBranch } from "./GitVcsDriverCore.baseBranch.ts";
import { makeBranches } from "./GitVcsDriverCore.branches.ts";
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
  Object.assign(ops, makeExecute(session, options));
  Object.assign(ops, yield* makeRepository(session));
  Object.assign(ops, makeRemotes(session));
  Object.assign(ops, makeBranches(session));
  Object.assign(ops, yield* makeBaseBranch(session));
  Object.assign(ops, yield* makeWorktrees(session));
  Object.assign(ops, yield* makeRefs(session));
  Object.assign(ops, yield* makeFetch(session));
  Object.assign(ops, makeReview(session));
  Object.assign(ops, yield* makeStatus(session));
  Object.assign(ops, makePushPull(session));

  const {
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
    ensureRemote,
    resolvePrimaryRemoteName,
    resolveDefaultBranchName,
    resolveRemoteTrackingCommit,
    resolveWorktreeBaseRemote,
    fetchWorktreeBaseCommit,
    fetchRemoteBranch,
    fetchRemoteTrackingBranch,
    setBranchUpstream,
    createBranch,
    writeConfigValue,
    removeWorktree,
    pruneWorktrees,
    deleteLocalBranch,
    renameBranch,
    switchRef,
    invalidateRefs,
    listLocalBranchNames,
    listWorktreePaths,
  } = ops;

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

  // Forwarders retain the underlying Git operation spans.
  const driver: GitVcsDriver.GitVcsDriver["Service"] = {
    execute,
    statusDetails,
    statusDetailsLocal,
    statusDetailsRemote,
    readStatusPoll,
    readStatusRefreshRefs: (cwd, options) =>
      options === undefined
        ? readBranchPickerRefs(cwd)
        : resolveCommit({ cwd, revision: `refs/heads/${options.branch}` }).pipe(
            Effect.map(({ commitSha }) => commitSha),
            Effect.orElseSucceed(() => null),
          ),
    readRefSnapshot,
    pushHooks,
    resolvePushTarget,
    pushCurrentBranch: Effect.fnUntraced(function* (cwd, fallbackBranch, options) {
      return yield* withListRefsInvalidation(cwd, pushCurrentBranch(cwd, fallbackBranch, options));
    }),
    pullCurrentBranch: Effect.fnUntraced(function* (cwd) {
      return yield* withListRefsInvalidation(cwd, mutateCheckout(cwd, pullCurrentBranch(cwd)));
    }),
    readConfigValue,
    readBranchBase,
    resolveBranchName,
    listRefs,
    createWorktree: Effect.fnUntraced(function* (input, options) {
      return yield* createWorktree(input, options).pipe(
        Effect.ensuring(invalidateWorktreeCreationCaches(input.cwd)),
      );
    }),
    resolveCommit,
    ensureRemote: Effect.fnUntraced(function* (input) {
      return yield* withListRefsInvalidation(input.cwd, ensureRemote(input));
    }),
    resolvePrimaryRemoteName,
    resolveDefaultBranchName,
    resolveRemoteTrackingCommit,
    resolveWorktreeBaseRemote,
    fetchWorktreeBaseCommit: Effect.fnUntraced(function* (input) {
      return yield* withListRefsInvalidation(input.cwd, fetchWorktreeBaseCommit(input));
    }),
    fetchRemoteBranch: Effect.fnUntraced(function* (input) {
      return yield* withListRefsInvalidation(input.cwd, fetchRemoteBranch(input));
    }),
    fetchRemoteTrackingBranch: Effect.fnUntraced(function* (input) {
      return yield* withListRefsInvalidation(input.cwd, fetchRemoteTrackingBranch(input));
    }),
    setBranchUpstream: Effect.fnUntraced(function* (input) {
      return yield* withListRefsInvalidation(input.cwd, setBranchUpstream(input));
    }),
    createBranch: Effect.fnUntraced(function* (input) {
      return yield* withListRefsInvalidation(input.cwd, createBranch(input));
    }),
    writeConfigValue,
    removeWorktree: Effect.fnUntraced(function* (input) {
      return yield* withListRefsInvalidation(input.cwd, removeWorktree(input));
    }),
    pruneWorktrees: Effect.fnUntraced(function* (input) {
      return yield* withListRefsInvalidation(input.cwd, pruneWorktrees(input));
    }),
    deleteLocalBranch: Effect.fnUntraced(function* (input) {
      return yield* withListRefsInvalidation(input.cwd, deleteLocalBranch(input));
    }),
    renameBranch: Effect.fnUntraced(function* (input) {
      return yield* withListRefsInvalidation(
        input.cwd,
        mutateCheckout(input.cwd, renameBranch(input)),
      );
    }),
    switchRef: Effect.fnUntraced(function* (input) {
      return yield* withListRefsInvalidation(
        input.cwd,
        mutateCheckout(input.cwd, switchRef(input)),
      );
    }),
    invalidateRefs,
    listLocalBranchNames,
    listWorktreePaths,
  };
  return driver;
});
