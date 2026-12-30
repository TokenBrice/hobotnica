// @effect-diagnostics-next-line nodeBuiltinImport:off -- A synchronous digest of the ref snapshot already in memory.
import * as NodeCrypto from "node:crypto";

import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import type {
  GitManagerServiceError,
  VcsRefreshStatusResult,
  VcsStatusLocalResult,
  VcsStatusRemoteResult,
  VcsStatusResult,
} from "@hobotnica/contracts";
import { mergeGitStatusParts } from "@hobotnica/shared/git";
import * as KeyedLock from "../lib/KeyedLock.ts";

import * as GitManager from "../git/GitManager.ts";
import * as GitVcsDriver from "./GitVcsDriver.ts";
import { VcsAutomaticFetchInterval } from "./VcsAutomaticFetchInterval.ts";

const VCS_STATUS_CACHE_CAPACITY = 256;

interface CachedRemoteStatus {
  readonly branch: string | null;
  readonly value: VcsStatusRemoteResult | null;
}

interface CachedLocalStatus {
  readonly value: VcsStatusLocalResult;
  readonly includesBranchChanges: boolean;
}

interface CachedVcsStatus {
  readonly local: CachedLocalStatus | null;
  readonly remote: CachedRemoteStatus | null;
}

export class VcsStatusBroadcaster extends Context.Service<
  VcsStatusBroadcaster,
  {
    readonly streamBranchChanges: Stream.Stream<{
      readonly cwd: string;
      readonly refName: string | null;
    }>;
    readonly refreshLocalStatus: (
      cwd: string,
    ) => Effect.Effect<VcsStatusLocalResult, GitManagerServiceError>;
    readonly refreshStatus: (
      cwd: string,
      options?: { readonly localOnly?: boolean },
    ) => Effect.Effect<VcsRefreshStatusResult, GitManagerServiceError>;
    readonly refreshPullRequestStatus: (
      cwd: string,
    ) => Effect.Effect<VcsStatusRemoteResult | null, GitManagerServiceError>;
  }
>()("hobotnica/vcs/VcsStatusBroadcaster") {}

const normalizeCwd = (cwd: string) =>
  Effect.service(FileSystem.FileSystem).pipe(
    Effect.flatMap((fs) => fs.realPath(cwd)),
    Effect.orElseSucceed(() => cwd),
  );

/** @public */
export const make = Effect.gen(function* () {
  const automaticFetchInterval = yield* VcsAutomaticFetchInterval;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const gitManager = yield* GitManager.GitManager;
  const fs = yield* FileSystem.FileSystem;
  const branchChangesPubSub = yield* Effect.acquireRelease(
    PubSub.unbounded<{
      readonly cwd: string;
      readonly refName: string | null;
    }>(),
    (pubsub) => PubSub.shutdown(pubsub),
  );
  const broadcasterScope = yield* Effect.acquireRelease(Scope.make(), (scope) =>
    Scope.close(scope, Exit.void),
  );
  const branches = new Map<
    string,
    {
      readonly refName: string | null;
      readonly isRepo: boolean;
      readonly observation: number;
    }
  >();
  const evictExcessBranches = (retainedCwd?: string) => {
    if (branches.size <= VCS_STATUS_CACHE_CAPACITY) return;
    for (const candidate of branches.keys()) {
      if (branches.size <= VCS_STATUS_CACHE_CAPACITY) break;
      if (candidate !== retainedCwd) branches.delete(candidate);
    }
  };
  let branchObservation = 0;
  const publishBranch = Effect.fn("VcsStatusBroadcaster.publishBranch")(function* (
    cwd: string,
    { refName, isRepo }: { readonly refName: string | null; readonly isRepo: boolean },
    observation: number,
  ) {
    const previous = branches.get(cwd);
    if (previous && previous.observation > observation) return;
    const unchanged = previous?.refName === refName && previous.isRepo === isRepo;
    branches.delete(cwd);
    branches.set(cwd, { refName, isRepo, observation });
    evictExcessBranches(cwd);
    if (unchanged) return;
    yield* PubSub.publish(branchChangesPubSub, { cwd, refName });
  });
  const localRefreshLocks = yield* KeyedLock.make<string>();
  const cacheRef = yield* Ref.make(new Map<string, CachedVcsStatus>());
  // One permit per cwd for remote reads that write the cache. Without it an
  // earlier refresh can finish after a turn-end refresh and overwrite a fresh PR.
  const remoteWriteLocks = yield* KeyedLock.make<string>();
  const activeRemoteReads = new Map<string, number>();
  const withRemoteWriteLock = <A, E, R>(cwd: string, effect: Effect.Effect<A, E, R>) =>
    Effect.acquireUseRelease(
      Effect.sync(() => activeRemoteReads.set(cwd, (activeRemoteReads.get(cwd) ?? 0) + 1)),
      () => remoteWriteLocks.withLock(cwd, effect),
      () =>
        Effect.sync(() => {
          const remaining = (activeRemoteReads.get(cwd) ?? 1) - 1;
          if (remaining === 0) activeRemoteReads.delete(cwd);
          else activeRemoteReads.set(cwd, remaining);
        }).pipe(Effect.andThen(trimCachedStatuses)),
    );
  // A refresh that started after a request saw every change that request could mean, so queued
  // callers share it instead of each running git status again. One count orders every directory's
  // requests, so nothing is kept for a directory that is gone.
  let localRefreshRequests = 0;
  // Upstream details the turn-end refreshLocalStatus just read, handed once to the PR lookup that
  // follows it so the same no-fetch read is not repeated. Any remote write in between drops them.
  const upstreamReads = new Map<string, GitVcsDriver.GitRemoteStatusDetails>();
  const localRefreshResults = new Map<
    string,
    {
      readonly startedAt: number;
      readonly local: VcsStatusLocalResult;
      readonly includesBranchChanges: boolean;
    }
  >();

  // Keep active remote operations coherent until they finish.
  const evictExcessStatuses = (cache: Map<string, CachedVcsStatus>, retainedCwd?: string) => {
    for (const candidate of cache.keys()) {
      if (cache.size <= VCS_STATUS_CACHE_CAPACITY) break;
      if (candidate === retainedCwd || activeRemoteReads.has(candidate)) continue;
      cache.delete(candidate);
      // A queued caller can read git again.
      localRefreshResults.delete(candidate);
      upstreamReads.delete(candidate);
    }
    return cache;
  };
  const trimCachedStatuses = Ref.update(cacheRef, (cache) => evictExcessStatuses(new Map(cache)));
  const retainCachedStatus = (
    cache: ReadonlyMap<string, CachedVcsStatus>,
    cwd: string,
    status: CachedVcsStatus,
  ) => {
    const next = new Map(cache);
    next.delete(cwd);
    next.set(cwd, status);
    return evictExcessStatuses(next, cwd);
  };

  const getCachedStatus = Effect.fn("VcsStatusBroadcaster.getCachedStatus")(function* (
    cwd: string,
  ) {
    return yield* Ref.modify(cacheRef, (cache) => {
      const cached = cache.get(cwd) ?? null;
      return [cached, cached ? retainCachedStatus(cache, cwd, cached) : cache] as const;
    });
  });

  // Only full refreshes show Changes totals; turn-end local refreshes skip them.
  const branchChangesDemand = new Map<string, number>();
  const wantsBranchChanges = (cwd: string) => branchChangesDemand.has(cwd);
  const acquireBranchChangesDemand = (cwd: string) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        branchChangesDemand.set(cwd, (branchChangesDemand.get(cwd) ?? 0) + 1);
      }),
      () =>
        Effect.sync(() => {
          const count = (branchChangesDemand.get(cwd) ?? 1) - 1;
          if (count > 0) branchChangesDemand.set(cwd, count);
          else branchChangesDemand.delete(cwd);
        }),
    );

  const readLocalStatus = Effect.fn("VcsStatusBroadcaster.readLocalStatus")(function* (
    cwd: string,
  ) {
    const includeBranchChanges = wantsBranchChanges(cwd);
    const local = yield* gitManager.localStatus({ cwd }, { includeBranchChanges });
    // A caller that shows totals arrived during the read and must not receive it without them.
    if (!includeBranchChanges && wantsBranchChanges(cwd)) {
      return {
        local: yield* gitManager.localStatus({ cwd }, { includeBranchChanges: true }),
        includesBranchChanges: true,
      };
    }
    return { local, includesBranchChanges: includeBranchChanges };
  });

  const updateCachedLocalStatus = Effect.fn("VcsStatusBroadcaster.updateCachedLocalStatus")(
    function* (
      cwd: string,
      read: { readonly local: VcsStatusLocalResult; readonly includesBranchChanges: boolean },
      observation: number,
    ) {
      const { local, includesBranchChanges } = read;
      const nextLocal = { value: local, includesBranchChanges };
      yield* Ref.update(cacheRef, (cache) => {
        const previous = cache.get(cwd) ?? { local: null, remote: null };
        const remote = previous.remote?.branch === local.refName ? previous.remote : null;
        return retainCachedStatus(cache, cwd, { local: nextLocal, remote });
      });
      yield* publishBranch(cwd, local, observation);
      return local;
    },
  );

  const updateCachedRemoteStatus = Effect.fn("VcsStatusBroadcaster.updateCachedRemoteStatus")(
    function* (cwd: string, remote: CachedRemoteStatus | null) {
      upstreamReads.delete(cwd);
      return yield* Ref.modify(cacheRef, (cache) => {
        const previous = cache.get(cwd) ?? { local: null, remote: null };
        const next = remote?.branch === previous.local?.value.refName ? remote : null;
        return [
          next?.value ?? null,
          retainCachedStatus(cache, cwd, { ...previous, remote: next }),
        ] as const;
      });
    },
  );

  const loadLocalStatus = Effect.fn("VcsStatusBroadcaster.loadLocalStatus")(function* (
    cwd: string,
  ) {
    const observation = ++branchObservation;
    return yield* updateCachedLocalStatus(cwd, yield* readLocalStatus(cwd), observation);
  });

  const getStatusParts = Effect.fn("VcsStatusBroadcaster.getStatusParts")(function* (cwd: string) {
    const cached = yield* getCachedStatus(cwd);
    if (cached?.local) {
      return { local: cached.local.value, remote: cached.remote?.value ?? null };
    }
    const local = yield* localRefreshLocks.withLock(
      cwd,
      Effect.gen(function* () {
        const latest = yield* getCachedStatus(cwd);
        return latest?.local ? latest.local.value : yield* loadLocalStatus(cwd);
      }),
    );
    return { local, remote: null };
  });

  const withFileSystem = Effect.provideService(FileSystem.FileSystem, fs);

  const refreshLocalStatusCore = Effect.fn("VcsStatusBroadcaster.refreshLocalStatusCore")(
    function* (cwd: string) {
      const requestedAt = ++localRefreshRequests;
      return yield* localRefreshLocks.withLock(
        cwd,
        Effect.gen(function* () {
          const shared = localRefreshResults.get(cwd);
          if (
            shared !== undefined &&
            shared.startedAt >= requestedAt &&
            (shared.includesBranchChanges || !wantsBranchChanges(cwd))
          ) {
            return shared.local;
          }
          const startedAt = localRefreshRequests;
          yield* gitManager.invalidateLocalStatus(cwd);
          const observation = ++branchObservation;
          const read = yield* readLocalStatus(cwd);
          localRefreshResults.set(cwd, { startedAt, ...read });
          return yield* updateCachedLocalStatus(cwd, read, observation);
        }),
      );
    },
  );

  const refreshLocalStatus: VcsStatusBroadcaster["Service"]["refreshLocalStatus"] = Effect.fn(
    "VcsStatusBroadcaster.refreshLocalStatus",
  )(function* (rawCwd) {
    const cwd = yield* withFileSystem(normalizeCwd(rawCwd));
    upstreamReads.delete(cwd);
    const local = yield* refreshLocalStatusCore(cwd);
    const cached = yield* getCachedStatus(cwd);
    // Divergence is local Git data; a slow forge lookup must not delay turn-end updates.
    if (cached?.remote?.value?.hasUpstream) {
      const divergence = yield* git.upstreamDivergence(cwd);
      const latest = yield* getCachedStatus(cwd);
      if (divergence && latest?.remote?.value && latest.remote.branch === divergence.refName) {
        const value = {
          ...latest.remote.value,
          aheadCount: divergence.aheadCount,
          behindCount: divergence.behindCount,
        };
        yield* updateCachedRemoteStatus(cwd, { branch: divergence.refName, value });
        upstreamReads.set(cwd, divergence.details);
      }
    }
    return local;
  });

  const readRemoteStatus = Effect.fn("VcsStatusBroadcaster.readRemoteStatus")(function* (
    cwd: string,
    options?: GitManager.GitRemoteStatusOptions,
  ) {
    const branch = yield* git.currentBranch(cwd);
    // GitManager's remote TTL cache is keyed by cwd, not the checked-out branch.
    yield* gitManager.invalidateRemoteStatus(cwd);
    const previousRemote = (yield* getCachedStatus(cwd))?.remote;
    const { statusDetails, ...remoteOptions } = options ?? {};
    // HEAD can move after the turn-end read; GitManager looks up whichever branch the details name.
    const remote = yield* gitManager.remoteStatus(
      { cwd },
      {
        ...remoteOptions,
        ...(statusDetails?.branch === branch ? { statusDetails } : {}),
      },
    );
    const latest = yield* getCachedStatus(cwd);
    // An overlapping turn refresh and fetch can both move divergence during the forge lookup.
    const refreshed =
      remote?.hasUpstream && latest?.remote !== previousRemote && latest?.remote?.branch === branch
        ? yield* git.upstreamDivergence(cwd)
        : null;
    const value =
      remote && refreshed?.refName === branch
        ? { ...remote, aheadCount: refreshed.aheadCount, behindCount: refreshed.behindCount }
        : remote;
    const currentBranch = yield* git.currentBranch(cwd);
    const cached = yield* getCachedStatus(cwd);
    if (branch !== currentBranch || cached?.local?.value.refName !== currentBranch) {
      yield* refreshLocalStatusCore(cwd);
    }
    return {
      remote: branch === currentBranch ? { branch, value } : null,
    };
  });

  const refreshRemoteAndLocalTotals = Effect.fn("VcsStatusBroadcaster.refreshRemoteAndLocalTotals")(
    function* (cwd: string, refsBeforeLocalRead: string | null) {
      return yield* withRemoteWriteLock(
        cwd,
        Effect.gen(function* () {
          const refreshUpstream = !Duration.isZero(yield* automaticFetchInterval);
          // Bump the PR lookup epoch after earlier remote writers have finished.
          yield* gitManager.invalidateStatus(cwd);
          const { remote: remoteRead } = yield* readRemoteStatus(cwd, { refreshUpstream });
          yield* updateCachedRemoteStatus(cwd, remoteRead);
          // A fetch, ours or not, can move the base used for local Changes totals.
          const refs = refsBeforeLocalRead === null ? null : yield* git.readStatusRefreshRefs(cwd);
          if (refs === null || refs !== refsBeforeLocalRead) {
            yield* refreshLocalStatusCore(cwd);
          }
          const parts = yield* getStatusParts(cwd);
          return { status: mergeGitStatusParts(parts.local, parts.remote), refs };
        }),
      );
    },
  );

  const refreshStatus: VcsStatusBroadcaster["Service"]["refreshStatus"] = Effect.fn(
    "VcsStatusBroadcaster.refreshStatus",
  )(function* (rawCwd, options) {
    const cwd = yield* withFileSystem(normalizeCwd(rawCwd));
    yield* acquireBranchChangesDemand(cwd);
    // Lets the client keep its cached branch list when refs and worktree paths match its last refresh.
    const withRefsDigest = (status: VcsStatusResult, refs: string | null) =>
      refs === null
        ? status
        : {
            ...status,
            refsDigest: NodeCrypto.createHash("sha256").update(refs).digest("hex").slice(0, 32),
          };
    if (options?.localOnly) {
      const [refs] = yield* Effect.all([git.readRefSnapshot(cwd), refreshLocalStatusCore(cwd)], {
        concurrency: "unbounded",
      });
      // Never cache a remote here: readers take `value: null` as "read and found no PR".
      const parts = yield* getStatusParts(cwd);
      return withRefsDigest(mergeGitStatusParts(parts.local, parts.remote), refs);
    }
    const refsBeforeLocalRead = yield* git.readStatusRefreshRefs(cwd);
    yield* refreshLocalStatusCore(cwd);
    const { status, refs } = yield* refreshRemoteAndLocalTotals(cwd, refsBeforeLocalRead);
    return withRefsDigest(status, refs === null ? null : yield* git.readRefSnapshot(cwd, refs));
  }, Effect.scoped);

  const refreshPullRequestStatus: VcsStatusBroadcaster["Service"]["refreshPullRequestStatus"] =
    Effect.fn("VcsStatusBroadcaster.refreshPullRequestStatus")(function* (rawCwd) {
      const cwd = yield* withFileSystem(normalizeCwd(rawCwd));
      return yield* withRemoteWriteLock(
        cwd,
        Effect.gen(function* () {
          const cached = yield* getCachedStatus(cwd);
          if (!cached || cached.remote?.value === null) return null;
          // Turn completion must update divergence without fetching upstream.
          const statusDetails = upstreamReads.get(cwd);
          upstreamReads.delete(cwd);
          const { remote: remoteRead } = yield* readRemoteStatus(cwd, {
            refreshUpstream: false,
            refreshMissingPullRequest: true,
            ...(statusDetails ? { statusDetails } : {}),
          });
          return yield* updateCachedRemoteStatus(cwd, remoteRead);
        }),
      );
    });

  // A request made during a refresh needs a read that starts after it, so overlapping requests
  // share one follow-up. Missing means idle; null means running with no follow-up queued.
  type SharedRefresh = Deferred.Deferred<VcsRefreshStatusResult, GitManagerServiceError>;
  const queuedRefreshesRef = yield* Ref.make(new Map<string, SharedRefresh | null>());

  const runQueuedRefreshes = Effect.fn("VcsStatusBroadcaster.runQueuedRefreshes")(function* (
    rawCwd: string,
    first: SharedRefresh,
  ) {
    let next: SharedRefresh | null = first;
    while (next !== null) {
      yield* Deferred.into(refreshStatus(rawCwd), next);
      next = yield* Ref.modify(queuedRefreshesRef, (queued) => {
        const followUp = queued.get(rawCwd) ?? null;
        const nextQueued = new Map(queued);
        if (followUp === null) {
          nextQueued.delete(rawCwd);
        } else {
          nextQueued.set(rawCwd, null);
        }
        return [followUp, nextQueued] as const;
      });
    }
  });

  const shareQueuedRefreshStatus: VcsStatusBroadcaster["Service"]["refreshStatus"] = Effect.fn(
    "VcsStatusBroadcaster.shareQueuedRefreshStatus",
  )(function* (rawCwd, options) {
    if (options?.localOnly) return yield* refreshStatus(rawCwd, options);
    const requested = yield* Deferred.make<VcsRefreshStatusResult, GitManagerServiceError>();
    // Registering and forking together keeps an interrupt from leaving an entry with no worker.
    const shared = yield* Effect.uninterruptible(
      Effect.gen(function* () {
        const followUp = yield* Ref.modify(
          queuedRefreshesRef,
          (queued): readonly [SharedRefresh | undefined, Map<string, SharedRefresh | null>] => {
            if (!queued.has(rawCwd)) return [undefined, new Map(queued).set(rawCwd, null)];
            const followUp = queued.get(rawCwd) ?? requested;
            return [followUp, new Map(queued).set(rawCwd, followUp)];
          },
        );
        if (followUp !== undefined) return followUp;
        // The broadcaster scope owns the work, so one caller's interrupt does not cancel it for the rest.
        yield* runQueuedRefreshes(rawCwd, requested).pipe(Effect.forkIn(broadcasterScope));
        return requested;
      }),
    );
    return yield* Deferred.await(shared);
  });

  return VcsStatusBroadcaster.of({
    streamBranchChanges: Stream.fromPubSub(branchChangesPubSub),
    refreshLocalStatus,
    refreshStatus: shareQueuedRefreshStatus,
    refreshPullRequestStatus,
  });
});

export const layer = Layer.effect(VcsStatusBroadcaster, make);
