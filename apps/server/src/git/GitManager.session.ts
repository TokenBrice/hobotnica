import * as Config from "effect/Config";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import {
  type GitCommandError,
  GitManagerError,
  type SourceControlProviderError,
  type VcsStatusResult,
} from "@hobotnica/contracts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import type {
  BranchHeadContext,
  PullRequestInfo,
  SharedPrLookupGitReads,
} from "./GitManager.prMatching.ts";
import type { GitManager } from "./GitManager.ts";

export const STATUS_RESULT_CACHE_CAPACITY = 2_048;

type ManagerService = GitManager["Service"];

export interface GitManagerOps extends ManagerService {
  readonly lookupStatusPr: (
    cwd: string,
    details: {
      branch: string;
      upstreamRef: string | null;
      defaultBranch: string | null;
      isDefaultBranch: boolean;
    },
    refreshMissingPullRequest?: boolean,
  ) => Effect.Effect<{ pr: VcsStatusResult["pr"]; headSha: string | null }>;
  readonly readLookupRemotes: (
    cwd: string,
    operation: string,
  ) => Effect.Effect<ReadonlyArray<string>, GitCommandError>;
  readonly readLookupConfigValue: (
    cwd: string,
    key: string,
  ) => Effect.Effect<string | null, GitCommandError>;
  readonly resolveHostingProviderForLocalStatus: (
    cwd: string,
    branch: string | null,
  ) => Effect.Effect<NonNullable<VcsStatusResult["sourceControlProvider"]> | null>;
  readonly resolveBranchHeadContext: (
    cwd: string,
    details: { branch: string; upstreamRef: string | null; remoteName?: string },
  ) => Effect.Effect<BranchHeadContext>;
  readonly findRemoteTrackingRemote: (
    cwd: string,
    branch: string,
    preferredRemoteName: string | null,
  ) => Effect.Effect<string | null, GitCommandError>;
  readonly findPublishedBranchRemote: (
    cwd: string,
    branch: string,
  ) => Effect.Effect<string | null, GitCommandError>;
  readonly findOpenPr: (
    cwd: string,
    headContext: Pick<
      BranchHeadContext,
      | "isCrossRepository"
      | "headRepositoryNameWithOwner"
      | "headRepositoryOwnerLogin"
      | "headBranch"
      | "headSelectors"
    >,
    ownerHeadSelector?: string,
    baseBranch?: string,
  ) => Effect.Effect<
    (PullRequestInfo & { readonly state: "open" }) | null,
    SourceControlProviderError
  >;
  readonly forgetPrLookupGitState: (cwd: string) => Effect.Effect<void>;
}

export const makeGitManagerSession = Effect.gen(function* () {
  const gitCore = yield* GitVcsDriver.GitVcsDriver;
  const sourceControlProviders = yield* SourceControlProviderRegistry.SourceControlProviderRegistry;
  const random = yield* SecureRandom.SecureRandom;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const sourceControlProvider = (cwd: string) => sourceControlProviders.resolve({ cwd });
  // Git fetches from a remote's first URL; `config --get` returns the last of several.
  const readRemoteUrl = (cwd: string, remoteName: string) =>
    gitCore
      .execute({
        operation: "GitManager.readRemoteUrl",
        cwd,
        args: ["config", "--get-all", `remote.${remoteName}.url`],
        allowNonZeroExit: true,
      })
      .pipe(Effect.map((result) => result.stdout.split("\n", 1)[0]?.trim() || null));
  const serverSettingsService = yield* ServerSettings.ServerSettingsService;
  const pullRequests = yield* PullRequestService.PullRequestService;
  const threads = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectStore.ProjectStoreV2;

  const randomUUIDv4 = (cwd: string) =>
    random.uuidV4().pipe(
      Effect.mapError(
        (cause) =>
          new GitManagerError({
            operation: "randomUUIDv4",
            cwd,
            detail: "Failed to generate Git operation identifier.",
            cause,
          }),
      ),
    );

  const tempDir = yield* Config.String("TMPDIR").pipe(
    Config.orElse(() => Config.String("TEMP")),
    Config.orElse(() => Config.String("TMP")),
    Config.withDefault("/tmp"),
  );
  const canonicalizeExistingPath = (value: string) =>
    fileSystem.realPath(value).pipe(Effect.orElseSucceed(() => value));
  const normalizeStatusCacheKey = canonicalizeExistingPath;
  const prLookupEpochByCwd = new Map<string, number>();
  const prLookupEpoch = (cwd: string) => prLookupEpochByCwd.get(cwd) ?? 0;
  const bumpPrLookupEpoch = (cwd: string) =>
    normalizeStatusCacheKey(cwd).pipe(
      Effect.map((cacheKey) => {
        prLookupEpochByCwd.set(cacheKey, prLookupEpoch(cacheKey) + 1);
      }),
    );
  const isActivePrLookupGitReads = (
    shared: SharedPrLookupGitReads | null,
    cwd: string,
  ): shared is SharedPrLookupGitReads =>
    shared !== null && shared.open && shared.cwd === cwd && prLookupEpoch(cwd) === shared.epoch;
  // Branch remote and remote URLs that local status just read, reused by the PR lookups that
  // follow it (turn end runs the status lookup and the thread's PR backfill) instead of reading again.
  const localStatusGitReads = new Map<
    string,
    Pick<SharedPrLookupGitReads, "epoch" | "configValues" | "remoteUrls">
  >();
  return {
    ctx: {
      gitCore,
      sourceControlProviders,
      fileSystem,
      path,
      sourceControlProvider,
      readRemoteUrl,
      serverSettingsService,
      pullRequests,
      threads,
      projects,
      randomUUIDv4,
      tempDir,
      normalizeStatusCacheKey,
    },
    state: { prLookupEpoch, bumpPrLookupEpoch, isActivePrLookupGitReads, localStatusGitReads },
  };
});

export type GitManagerSession = Effect.Success<typeof makeGitManagerSession> & {
  readonly ops: GitManagerOps;
};
