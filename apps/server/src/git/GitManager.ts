import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import type * as Stream from "effect/Stream";
import type {
  GitCommandError,
  GitManagerServiceError,
  ProjectId,
  PullRequestRef,
  PullRequestDetail,
  ThreadId,
  ThreadPullRequestKey,
  VcsCreateWorktreeInput,
  VcsCreateWorktreeResult,
  VcsStatusInput,
  VcsStatusLocalResult,
  VcsStatusRemoteResult,
  VcsStatusResult,
} from "@hobotnica/contracts";
import type { PullRequestError } from "../pullRequest/PullRequestService.ts";
import type * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { makeHeadContext } from "./GitManager.headContext.ts";
import { makePrLookup } from "./GitManager.prLookup.ts";
import {
  type GitPullRequestNotOpenedError,
  type GitPushHooksUnapprovedError,
  makePullRequests,
} from "./GitManager.pullRequests.ts";
import { type GitManagerOps, makeGitManagerSession } from "./GitManager.session.ts";
import { makeStatus } from "./GitManager.status.ts";

export {
  GitPullRequestNotOpenedError,
  GitPushHooksUnapprovedError,
} from "./GitManager.pullRequests.ts";

export interface GitLocalStatusOptions {
  /** Defaults to true. The branch-wide totals cost about half of a local status read. */
  readonly includeBranchChanges?: boolean;
  readonly fresh?: boolean;
}

export interface GitRemoteStatusOptions extends GitVcsDriver.GitRemoteStatusOptions {
  readonly refreshMissingPullRequest?: boolean;
  /** Details the caller just read without fetching; used instead of reading them again. */
  readonly statusDetails?: GitVcsDriver.GitRemoteStatusDetails;
}

export type GitBranchPullRequest = NonNullable<VcsStatusResult["pr"]> & {
  readonly repositoryKey: string | null;
  readonly updatedAt: string | null;
  readonly closedAt?: string | null;
  readonly mergedAt?: string | null;
  readonly headSha?: string | null;
};

export interface GitCreatePullRequestResult {
  readonly status: "created" | "opened_existing";
  readonly headSha?: string | null;
  /** Absent when the host accepted the PR but did not list it back yet. */
  readonly url?: string;
  readonly number?: number;
  readonly baseBranch: string;
  readonly headBranch: string;
  readonly title: string;
  readonly notDrafted?: string;
}

export class GitManager extends Context.Service<
  GitManager,
  {
    readonly createWorktree: (
      input: VcsCreateWorktreeInput,
      options?: GitVcsDriver.CreateWorktreeOptions,
    ) => Effect.Effect<VcsCreateWorktreeResult, GitCommandError>;
    readonly localStatus: (
      input: VcsStatusInput,
      options?: GitLocalStatusOptions,
    ) => Effect.Effect<VcsStatusLocalResult, GitManagerServiceError>;
    readonly remoteStatus: (
      input: VcsStatusInput,
      options?: GitRemoteStatusOptions,
    ) => Effect.Effect<VcsStatusRemoteResult | null, GitManagerServiceError>;
    /**
     * refresh queries the host; freshGitState rereads only git state and is required before persisting.
     * A merged or closed answer is confirmed against git state unless confirmTerminal is false;
     * callers that opt out confirm before acting on it.
     */
    readonly branchPullRequest: (
      input: { readonly cwd: string; readonly branch: string },
      options?: {
        readonly refresh?: boolean;
        readonly freshGitState?: boolean;
        readonly confirmTerminal?: boolean;
        /** Also accept a pull request merged inside a fork when the host searched upstream. */
        readonly includeHeadRepository?: boolean;
      },
    ) => Effect.Effect<GitBranchPullRequest | null, GitManagerServiceError>;
    /** Whether T3 checked this pull request out onto the branch, which ties it to later threads. */
    readonly checkedOutPullRequest: (input: {
      readonly cwd: string;
      readonly branch: string;
      readonly url: string;
    }) => Effect.Effect<boolean>;
    readonly pullRequestDetail: (input: {
      readonly cwd: string;
      readonly reference: PullRequestRef;
    }) => Effect.Effect<PullRequestDetail, PullRequestError>;
    readonly invalidateLocalStatus: (cwd: string) => Effect.Effect<void, never>;
    readonly invalidateRemoteStatus: (cwd: string) => Effect.Effect<void, never>;
    readonly invalidateStatus: (cwd: string) => Effect.Effect<void, never>;
    /** Pushes the checkout's branch when needed, then opens its PR or returns the one already open. */
    readonly createPullRequest: (input: {
      readonly cwd: string;
      readonly headBranch?: string | undefined;
      readonly projectId: ProjectId;
      readonly threadId?: ThreadId;
      readonly title: string;
      readonly body: string;
      readonly baseBranch?: string | undefined;
      readonly draft?: boolean | undefined;
      /** Refused before anything is pushed: no supported host opens private pull requests. */
      readonly private?: boolean | undefined;
      /**
       * For a caller whose own commands wait for a person: the push runs the repository's hooks
       * only when `approvedDigest` is the digest of what it would run, and otherwise fails with
       * `GitPushHooksUnapprovedError` before pushing. "off", or no hook to run, pushes with none.
       */
      readonly pushHooks?: { readonly approvedDigest: string | null } | "off" | undefined;
    }) => Effect.Effect<
      GitCreatePullRequestResult,
      GitManagerServiceError | GitPushHooksUnapprovedError | GitPullRequestNotOpenedError
    >;
    readonly subscribePullRequestStateChanges: Effect.Effect<
      Stream.Stream<ThreadPullRequestKey>,
      never,
      Scope.Scope
    >;
  }
>()("hobotnica/git/GitManager") {}
export const make = Effect.gen(function* () {
  // Domain operations refer to one another only when the assembled service handles a call.
  const ops = {} as GitManagerOps;
  const session = { ...(yield* makeGitManagerSession), ops };
  Object.assign(ops, makeHeadContext(session));
  Object.assign(ops, yield* makePrLookup(session));
  Object.assign(ops, yield* makeStatus(session));
  Object.assign(ops, makePullRequests(session));

  const {
    createWorktree,
    localStatus,
    remoteStatus,
    branchPullRequest,
    checkedOutPullRequest,
    pullRequestDetail,
    invalidateLocalStatus,
    invalidateRemoteStatus,
    invalidateStatus,
    createPullRequest,
    subscribePullRequestStateChanges,
  } = ops;

  return GitManager.of({
    createWorktree,
    localStatus,
    remoteStatus,
    branchPullRequest,
    checkedOutPullRequest,
    pullRequestDetail,
    invalidateLocalStatus,
    invalidateRemoteStatus,
    invalidateStatus,
    createPullRequest,
    subscribePullRequestStateChanges,
  });
});

export const layer = Layer.effect(GitManager, make);
