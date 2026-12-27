import type * as Cache from "effect/Cache";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import type * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import type * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { ChildProcessSpawner } from "effect/process";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import type { GitCommandError } from "@hobotnica/contracts";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as ServerConfig from "../config.ts";
import type * as GitVcsDriver from "./GitVcsDriver.ts";
import type { GitRepositoryPaths } from "./GitVcsDriverCore.repository.ts";
import { VcsAutomaticFetchInterval } from "./VcsAutomaticFetchInterval.ts";

export const REVIEW_METADATA_MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
export const STATUS_UPSTREAM_REFRESH_CACHE_CAPACITY = 2_048;
export const LIST_REFS_SNAPSHOT_CACHE_CAPACITY = 64;

export interface ExecuteGitOptions {
  stdin?: string | undefined;
  timeoutMs?: number | null | undefined;
  allowNonZeroExit?: boolean | undefined;
  fallbackErrorDetail?: string | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  maxOutputBytes?: number | undefined;
  appendTruncationMarker?: boolean | undefined;
  keepLineCallbacksAfterTruncation?: boolean | undefined;
  progress?: GitVcsDriver.ExecuteGitProgress | undefined;
  writesSharedConfig?: boolean | undefined;
  pushes?: boolean | undefined;
  retryOnceOnStderr?: RegExp | undefined;
}
export type StatusFetchState = {
  phase: "queued" | "running" | "claimed";
  claimed: Deferred.Deferred<void>;
  finished: Deferred.Deferred<boolean>;
};

type DriverService = GitVcsDriver.GitVcsDriver["Service"];

export interface GitVcsDriverCoreOps extends Omit<DriverService, "readStatusRefreshRefs"> {
  /** Fails when `.hobotnica/vcs.json` at or above cwd selects a VCS other than Git. */
  readonly refuseOtherVcs: (operation: string, cwd: string) => Effect.Effect<void, GitCommandError>;
  readonly waitForStatusFetchBeforePull: (
    cwd: string,
    remote: string,
    fetchedUpstreamOnly: () => boolean,
  ) => Effect.Effect<void, GitCommandError, Scope.Scope>;
  readonly withSharedConfigLock: <A, E>(
    cwd: string,
    effect: Effect.Effect<A, E>,
  ) => Effect.Effect<A, E>;
  readonly executeGit: (
    operation: string,
    cwd: string,
    args: readonly string[],
    options?: ExecuteGitOptions,
  ) => Effect.Effect<GitVcsDriver.ExecuteGitResult, GitCommandError>;
  readonly executeGitWithStableDiagnostics: (
    operation: string,
    cwd: string,
    args: readonly string[],
    options?: ExecuteGitOptions,
  ) => Effect.Effect<GitVcsDriver.ExecuteGitResult, GitCommandError>;
  readonly runGit: (
    operation: string,
    cwd: string,
    args: readonly string[],
    options?: ExecuteGitOptions,
  ) => Effect.Effect<void, GitCommandError>;
  readonly runGitStdout: (
    operation: string,
    cwd: string,
    args: readonly string[],
    allowNonZeroExit?: boolean,
  ) => Effect.Effect<string, GitCommandError>;
  readonly worktreeBranchPathsCache: Cache.Cache<
    string,
    { paths: Map<string, string>; stamp: string } | null,
    GitCommandError
  >;
  readonly runGitStdoutWithOptions: (
    operation: string,
    cwd: string,
    args: readonly string[],
    options?: ExecuteGitOptions,
  ) => Effect.Effect<string, GitCommandError>;
  readonly branchExists: (cwd: string, refName: string) => Effect.Effect<boolean, GitCommandError>;
  readonly readCurrentUpstreamRef: (cwd: string) => Effect.Effect<string | null, GitCommandError>;
  readonly resolveCurrentUpstream: (
    cwd: string,
    knownUpstreamRef?: string | undefined,
  ) => Effect.Effect<
    { upstreamRef: string; remoteName: string; branchName: string } | null,
    GitCommandError
  >;
  readonly readGitCommonDir: (cwd: string) => Effect.Effect<string | null, GitCommandError>;
  readonly readCurrentBranch: (
    operation: string,
    cwd: string,
  ) => Effect.Effect<string | null, GitCommandError>;
  readonly repositoryPathsCache: Cache.Cache<string, GitRepositoryPaths | null, GitCommandError>;
  readonly repositoryPathsRefreshCache: Cache.Cache<
    string,
    GitRepositoryPaths | null,
    GitCommandError
  >;
  readonly normalizeRepositoryPathsCacheKey: (cwd: string) => string;
  readonly resolveRepositoryPaths: (
    cwd: string,
    refresh?: boolean,
  ) => Effect.Effect<GitRepositoryPaths | null, GitCommandError>;
  readonly primaryRemoteExistsCache: Cache.Cache<string, boolean, GitCommandError>;
  readonly invalidateStatusStaticCaches: (
    cwd: string,
    gitCommonDir?: string | null | undefined,
  ) => Effect.Effect<void>;
  readonly resolveGitCommonDir: (cwd: string) => Effect.Effect<string, GitCommandError>;
  readonly readBranchPickerRefs: DriverService["readStatusRefreshRefs"];
  readonly refreshStatusUpstreamIfStale: (
    cwd: string,
    knownHeadRef?: string | undefined,
  ) => Effect.Effect<string | undefined, GitCommandError>;
  readonly remoteBranchExists: (
    input: GitVcsDriver.GitRemoteBranchExistsInput,
  ) => Effect.Effect<boolean, GitCommandError>;
  readonly resolveDefaultBranchName: (
    cwd: string,
    remoteName: string,
    gitDirArgs?: ReadonlyArray<string>,
  ) => Effect.Effect<string | null, GitCommandError>;
  readonly listRemoteNames: (
    cwd: string,
    gitDirArgs?: ReadonlyArray<string>,
  ) => Effect.Effect<ReadonlyArray<string>, GitCommandError>;
  readonly resolvePublishBranchName: (branchName: string, remoteName: string) => string;
  readonly hasAnyRemote: (cwd: string) => Effect.Effect<boolean, GitCommandError>;
  readonly findPrimaryRemoteName: (cwd: string) => Effect.Effect<string | null, GitCommandError>;
  readonly resolvePrimaryDefaultBranchName: (
    cwd: string,
    gitDirArgs?: readonly string[] | undefined,
  ) => Effect.Effect<string | null, GitCommandError>;
  readonly resolveConfiguredPushRemoteName: (
    cwd: string,
    refName: string,
  ) => Effect.Effect<string | null, GitCommandError>;
  readonly resolvePushRemoteName: (
    cwd: string,
    refName: string,
    fallbackRemoteName?: string | null | undefined,
  ) => Effect.Effect<string | null, GitCommandError>;
  readonly remoteRefContainsHead: (cwd: string, remoteRef: string) => Effect.Effect<boolean>;
  readonly pushesOnlyToFetchUrl: (cwd: string, remoteName: string) => Effect.Effect<boolean>;
  readonly resolveComparisonBaseRef: (
    cwd: string,
    baseRef: string,
  ) => Effect.Effect<{ baseRef: string; comparisonRef: string } | null, GitCommandError>;
  readonly findBaseBranchForNoUpstream: (
    cwd: string,
    refName: string,
    options?: { readonly allowRemoteOfCurrent?: boolean } | undefined,
    trace?: { dependsOnRemoteOfCurrent: boolean; degraded: boolean } | undefined,
  ) => Effect.Effect<{ baseRef: string; comparisonRef: string } | null, GitCommandError>;
  readonly resolveBaseBranchForNoUpstream: (
    cwd: string,
    refName: string,
    options?: { readonly allowRemoteOfCurrent?: boolean } | undefined,
  ) => Effect.Effect<{ baseRef: string; comparisonRef: string } | null, GitCommandError>;
  readonly computeAheadCountAgainstBase: (
    cwd: string,
    refName: string,
  ) => Effect.Effect<number, GitCommandError>;
  readonly readStatusDetailsRemote: (
    cwd: string,
    refreshUpstream: boolean,
    includeAheadOfDefault?: boolean,
  ) => Effect.Effect<Readonly<GitVcsDriver.GitRemoteStatusDetails>, GitCommandError>;
  readonly refreshStatusUpstream: (cwd: string) => Effect.Effect<void>;
  readonly readEmptyTreeHash: (cwd: string) => Effect.Effect<string, GitCommandError>;
  readonly readBranchChangeTotals: (
    cwd: string,
    branch: string | null,
    options?:
      | {
          readonly untrackedRoots: ReadonlyArray<string>;
          readonly headOid: string | null;
          readonly indexPath?: string;
        }
      | undefined,
  ) => Effect.Effect<
    { baseRef: string | null; insertions: number; deletions: number },
    GitCommandError
  >;
  readonly retryWhileConfigLocked: <A>(
    effect: Effect.Effect<A, GitCommandError>,
  ) => Effect.Effect<A, GitCommandError>;
  readonly createBranchAt: (
    operation: string,
    input: { readonly cwd: string; readonly branch: string; readonly startPoint: string },
    onCreated: (commit: string) => void,
  ) => Effect.Effect<void, GitCommandError>;
  readonly resolveBranchBase: (
    cwd: string,
    refName: string,
  ) => Effect.Effect<{ baseRef: string; branchName: string } | null, GitCommandError>;
  readonly currentListRefsGeneration: (gitCommonDir: string) => number;
  readonly bumpListRefsGeneration: (gitCommonDir: string) => number;
  readonly withListRefsInvalidation: <A, E>(
    cwd: string,
    effect: Effect.Effect<A, E>,
  ) => Effect.Effect<A, E>;
  readonly invalidateWorktreeCreationCaches: (cwd: string) => Effect.Effect<void>;
}

export const makeGitVcsDriverCoreSession = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const commandSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const { stateDir, worktreesDir } = yield* ServerConfig.ServerConfig;
  const digest = yield* Digest.Digest;
  const random = yield* SecureRandom.SecureRandom;
  const hostPlatform = yield* HostProcess.Platform;
  const serviceScope = yield* Effect.scope;
  const automaticFetchInterval = yield* VcsAutomaticFetchInterval;
  const statusFetches = new Map<
    string,
    {
      state: StatusFetchState;
      fiber: Fiber.Fiber<void, GitCommandError>;
    }
  >();
  const statusFetchProcesses = yield* Semaphore.make(4);
  const sha256Hex = (text: string) =>
    Effect.map(digest.digest(Digest.sha256, new TextEncoder().encode(text)), Hex.encode);
  return {
    ctx: {
      fileSystem,
      path,
      commandSpawner,
      stateDir,
      worktreesDir,
      digest,
      random,
      hostPlatform,
      automaticFetchInterval,
      sha256Hex,
    },
    state: { serviceScope, statusFetches, statusFetchProcesses },
  };
});

export type GitVcsDriverCoreSession = Effect.Success<typeof makeGitVcsDriverCoreSession> & {
  readonly ops: GitVcsDriverCoreOps;
};
