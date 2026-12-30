import { SourceControlProviderKind } from "@hobotnica/contracts";
import { assert, it, describe } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Scheduler from "effect/Scheduler";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import type { VcsStatusLocalResult, VcsStatusRemoteResult } from "@hobotnica/contracts";
import { GitManagerError } from "@hobotnica/contracts";

import * as VcsAutomaticFetchInterval from "./VcsAutomaticFetchInterval.ts";
import * as VcsStatusBroadcaster from "./VcsStatusBroadcaster.ts";
import { mockGit, type MockedGit } from "../testUtils/mockGit.ts";
import { symlinksSupported } from "@hobotnica/shared/testing/symlinks";

const baseLocalStatus: VcsStatusLocalResult = {
  isRepo: true,
  sourceControlProvider: {
    kind: SourceControlProviderKind.make("github"),
    name: "GitHub",
    baseUrl: "https://github.com",
  },
  hasPrimaryRemote: true,
  isDefaultRef: false,
  refName: "feature/status-broadcast",
  hasWorkingTreeChanges: false,
  workingTree: { files: [], insertions: 0, deletions: 0 },
};

const baseRemoteStatus: VcsStatusRemoteResult = {
  hasUpstream: true,
  aheadCount: 0,
  behindCount: 0,
  pr: null,
};

const remoteStatusWithPr: VcsStatusRemoteResult = {
  ...baseRemoteStatus,
  pr: {
    number: 2978,
    title: "[codex] Rewrite client connection architecture",
    url: "https://github.com/pingdotgg/t3code/pull/2978",
    baseRef: "main",
    headRef: "upstream-topic",
    state: "open",
  },
};

function layerTestFor(state: {
  currentLocalStatus: VcsStatusLocalResult;
  currentRemoteStatus: VcsStatusRemoteResult | null;
  currentDivergence?: Pick<VcsStatusRemoteResult, "aheadCount" | "behindCount">;
  localStatusCalls: number;
  remoteStatusCalls: number;
  localInvalidationCalls: number;
  remoteInvalidationCalls: number;
  remoteStatusRefreshUpstreamValues?: Array<boolean | undefined>;
  remoteStatusReusedDetails?: Array<boolean>;
  lookedUpBranches?: Array<string | null>;
  localStatusBranchChanges?: Array<boolean>;
  refSnapshot?: string | null;
  worktreeStamp?: string | null;
  digestReads?: Array<string | undefined>;
  remoteStatusError?: GitManagerError;
  automaticFetchInterval?: Effect.Effect<Duration.Duration>;
  beforeRemoteStatus?: Effect.Effect<void, GitManagerError>;
  beforeLocalStatus?: Effect.Effect<void>;
  fileSystem?: FileSystem.FileSystem;
}) {
  return VcsStatusBroadcaster.layer.pipe(
    Layer.provideMerge(
      state.fileSystem
        ? Layer.merge(Layer.succeed(FileSystem.FileSystem, state.fileSystem), Path.layer)
        : NodeServices.layer,
    ),
    Layer.provide(
      Layer.succeed(
        VcsAutomaticFetchInterval.VcsAutomaticFetchInterval,
        state.automaticFetchInterval ?? Effect.succeed(Duration.seconds(30)),
      ),
    ),
    Layer.provide(
      mockGit({
        localStatus: (_input, options) =>
          Effect.suspend(() => {
            state.localStatusCalls += 1;
            const includeBranchChanges = options?.includeBranchChanges !== false;
            state.localStatusBranchChanges?.push(includeBranchChanges);
            const { branchChanges: _branchChanges, ...withoutBranchChanges } =
              state.currentLocalStatus;
            return (state.beforeLocalStatus ?? Effect.void).pipe(
              Effect.as(includeBranchChanges ? state.currentLocalStatus : withoutBranchChanges),
            );
          }),
        currentBranch: () => Effect.sync(() => state.currentLocalStatus.refName),
        readStatusRefreshRefs: () =>
          Effect.sync(() => (state.refSnapshot === undefined ? "refs" : state.refSnapshot)),
        readRefSnapshot: (_cwd, refs) =>
          Effect.sync(() => {
            state.digestReads?.push(refs);
            const localRefs =
              refs ?? (state.refSnapshot === undefined ? "refs" : state.refSnapshot);
            return localRefs === null || state.worktreeStamp === null
              ? null
              : `${localRefs}\0${state.worktreeStamp ?? ""}`;
          }),
        upstreamDivergence: () =>
          Effect.sync(() => {
            const refName = state.currentLocalStatus.refName;
            if (!state.currentRemoteStatus?.hasUpstream || refName === null) return null;
            const { aheadCount, behindCount } =
              state.currentDivergence ?? state.currentRemoteStatus;
            return {
              refName,
              aheadCount,
              behindCount,
              details: {
                isRepo: true,
                hasPrimaryRemote: true,
                defaultBranch: "main",
                isDefaultBranch: false,
                branch: refName,
                upstreamRef: `origin/${refName}`,
                hasUpstream: true,
                aheadCount,
                behindCount,
                aheadOfDefaultCount: aheadCount,
              },
            };
          }),
        remoteStatus: (_input, options) =>
          Effect.suspend(() =>
            (state.beforeRemoteStatus ?? Effect.void).pipe(
              Effect.andThen(
                Effect.sync(() => {
                  state.remoteStatusCalls += 1;
                  state.remoteStatusRefreshUpstreamValues?.push(options?.refreshUpstream);
                  state.remoteStatusReusedDetails?.push(options?.statusDetails !== undefined);
                  // GitManager trusts the details it is handed over the checked-out branch.
                  state.lookedUpBranches?.push(
                    options?.statusDetails?.branch ?? state.currentLocalStatus.refName,
                  );
                  return state.currentRemoteStatus;
                }),
              ),
              Effect.tap(() =>
                state.remoteStatusError ? Effect.fail(state.remoteStatusError) : Effect.void,
              ),
            ),
          ),
        invalidateLocalStatus: () =>
          Effect.sync(() => {
            state.localInvalidationCalls += 1;
          }),
        invalidateRemoteStatus: () =>
          Effect.sync(() => {
            state.remoteInvalidationCalls += 1;
          }),
        invalidateStatus: () =>
          Effect.sync(() => {
            state.localInvalidationCalls += 1;
            state.remoteInvalidationCalls += 1;
          }),
      }),
    ),
  );
}

describe("VcsStatusBroadcaster", () => {
  it.effect.each(["local refreshes", "full refreshes"] as const)(
    "bounds historical snapshots from %s while retaining recently touched entries",
    (source) => {
      const state = {
        currentLocalStatus: baseLocalStatus,
        currentRemoteStatus: baseRemoteStatus,
        localStatusCalls: 0,
        remoteStatusCalls: 0,
        localInvalidationCalls: 0,
        remoteInvalidationCalls: 0,
        fileSystem: FileSystem.makeNoop({ realPath: (cwd) => Effect.succeed(cwd) }),
      };

      return Effect.gen(function* () {
        const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
        yield* broadcaster.refreshStatus("/hot-repo");
        for (let index = 0; index < 300; index += 1) {
          const cwd = `/visited-repo-${index}`;
          if (source === "local refreshes") {
            yield* broadcaster.refreshLocalStatus(cwd);
          } else {
            yield* broadcaster.refreshStatus(cwd);
          }
          // Touching /hot-repo keeps it within the LRU window.
          yield* broadcaster.refreshLocalStatus("/hot-repo");
        }

        // /hot-repo and the newest visited repo stay cached; /visited-repo-0 was evicted.
        assert.isNotNull(yield* broadcaster.refreshPullRequestStatus("/hot-repo"));
        assert.isNotNull(yield* broadcaster.refreshPullRequestStatus("/visited-repo-299"));
        assert.isNull(yield* broadcaster.refreshPullRequestStatus("/visited-repo-0"));
      }).pipe(Effect.provide(layerTestFor(state)));
    },
  );

  it.effect("keeps an active refresh coherent while other directories fill the cache", () => {
    const remoteStarted = Deferred.makeUnsafe<void>();
    const releaseRemote = Deferred.makeUnsafe<void>();
    const state: Parameters<typeof layerTestFor>[0] = {
      currentLocalStatus: baseLocalStatus,
      currentRemoteStatus: { ...remoteStatusWithPr, aheadCount: 2 },
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
      beforeRemoteStatus: Deferred.succeed(remoteStarted, undefined).pipe(
        Effect.andThen(Deferred.await(releaseRemote)),
      ),
      fileSystem: FileSystem.makeNoop({ realPath: (cwd) => Effect.succeed(cwd) }),
    };
    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      const refresh = yield* broadcaster.refreshStatus("/refreshing-repo").pipe(Effect.forkScoped);
      yield* Deferred.await(remoteStarted);
      state.beforeRemoteStatus = Effect.void;
      for (let index = 0; index < 256; index += 1) {
        yield* broadcaster.refreshLocalStatus(`/other-repo-${index}`);
      }
      yield* Deferred.succeed(releaseRemote, undefined);
      const { refsDigest: _refsDigest, ...result } = yield* Fiber.join(refresh);
      assert.deepStrictEqual(result, { ...baseLocalStatus, ...state.currentRemoteStatus });
    }).pipe(Effect.provide(layerTestFor(state)), Effect.scoped);
  });

  it.effect("refreshes queued behind a running one share the next git status read", () => {
    const state: Parameters<typeof layerTestFor>[0] = {
      currentLocalStatus: baseLocalStatus,
      currentRemoteStatus: baseRemoteStatus,
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
      fileSystem: FileSystem.makeNoop({ realPath: (cwd) => Effect.succeed(cwd) }),
    };

    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      state.beforeLocalStatus = Deferred.succeed(started, undefined).pipe(
        Effect.andThen(Deferred.await(release)),
      );
      const running = yield* broadcaster
        .refreshLocalStatus("/repo")
        .pipe(Effect.forkScoped({ startImmediately: true }));
      yield* Deferred.await(started);
      // Requested while the first read runs, so that read may predate their change.
      state.currentLocalStatus = { ...baseLocalStatus, hasWorkingTreeChanges: true };
      const queued = yield* Effect.all(
        [broadcaster.refreshLocalStatus("/repo"), broadcaster.refreshLocalStatus("/repo")],
        { concurrency: "unbounded" },
      ).pipe(Effect.forkScoped({ startImmediately: true }));
      yield* Deferred.succeed(release, undefined);

      assert.isFalse((yield* Fiber.join(running)).hasWorkingTreeChanges);
      const [second, third] = yield* Fiber.join(queued);
      assert.isTrue(second.hasWorkingTreeChanges);
      assert.isTrue(third.hasWorkingTreeChanges);
      assert.strictEqual(state.localStatusCalls, 2);

      yield* broadcaster.refreshLocalStatus("/repo");
      assert.strictEqual(state.localStatusCalls, 3);
    }).pipe(Effect.provide(layerTestFor(state)));
  });

  it.effect("publishes branch switches on streamBranchChanges and clears stale remote", () => {
    const state: Parameters<typeof layerTestFor>[0] = {
      currentLocalStatus: baseLocalStatus,
      currentRemoteStatus: remoteStatusWithPr,
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
      fileSystem: FileSystem.makeNoop({ realPath: (cwd) => Effect.succeed(cwd) }),
    };

    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      yield* broadcaster.refreshStatus("/repo");
      const branchEvents = yield* broadcaster.streamBranchChanges.pipe(
        Stream.take(2),
        Stream.runCollect,
        Effect.forkScoped({ startImmediately: true }),
      );

      state.currentLocalStatus = { ...baseLocalStatus, refName: "main" };
      state.currentRemoteStatus = baseRemoteStatus;
      const refreshed = yield* broadcaster.refreshStatus("/repo", { localOnly: true });
      assert.equal(refreshed.refName, "main");
      assert.isNull(refreshed.pr);
      assert.equal(state.remoteStatusCalls, 1);

      state.currentLocalStatus = { ...state.currentLocalStatus, hasWorkingTreeChanges: true };
      yield* broadcaster.refreshLocalStatus("/repo");
      state.currentLocalStatus = { ...baseLocalStatus, refName: "union" };
      yield* broadcaster.refreshLocalStatus("/repo");

      assert.deepStrictEqual(yield* Fiber.join(branchEvents), [
        { cwd: "/repo", refName: "main" },
        { cwd: "/repo", refName: "union" },
      ]);
    }).pipe(Effect.provide(layerTestFor(state)));
  });

  it.effect(
    "preserves cached remote status when a local-only refresh stays on the same branch",
    () => {
      const state = {
        currentLocalStatus: baseLocalStatus,
        currentRemoteStatus: { ...remoteStatusWithPr, aheadCount: 2, behindCount: 3 },
        localStatusCalls: 0,
        remoteStatusCalls: 0,
        localInvalidationCalls: 0,
        remoteInvalidationCalls: 0,
      };

      return Effect.gen(function* () {
        const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
        const { refsDigest: _initialDigest, ...initial } =
          yield* broadcaster.refreshStatus("/repo");
        const { refsDigest, ...refreshed } = yield* broadcaster.refreshStatus("/repo", {
          localOnly: true,
        });
        assert.isString(refsDigest);
        assert.deepStrictEqual(refreshed, initial);
        assert.equal(state.remoteStatusCalls, 1);
      }).pipe(Effect.provide(layerTestFor(state)));
    },
  );

  it.effect(
    "a local-only refresh before any remote read leaves the PR refresh able to read",
    () => {
      const state: Parameters<typeof layerTestFor>[0] = {
        currentLocalStatus: baseLocalStatus,
        currentRemoteStatus: remoteStatusWithPr,
        localStatusCalls: 0,
        remoteStatusCalls: 0,
        localInvalidationCalls: 0,
        remoteInvalidationCalls: 0,
      };

      return Effect.gen(function* () {
        const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
        yield* broadcaster.refreshStatus("/repo", { localOnly: true });

        const remote = yield* broadcaster.refreshPullRequestStatus("/repo");
        assert.deepStrictEqual(remote?.pr, remoteStatusWithPr.pr);
        assert.equal(state.remoteStatusCalls, 1);
      }).pipe(Effect.provide(layerTestFor(state)));
    },
  );

  it.effect("the turn-end PR lookup reuses the upstream read it follows, once", () => {
    const state: Parameters<typeof layerTestFor>[0] = {
      currentLocalStatus: baseLocalStatus,
      currentRemoteStatus: remoteStatusWithPr,
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
      remoteStatusReusedDetails: [],
    };

    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      yield* broadcaster.refreshStatus("/repo");
      yield* broadcaster.refreshLocalStatus("/repo");
      yield* broadcaster.refreshPullRequestStatus("/repo");
      yield* broadcaster.refreshPullRequestStatus("/repo");
      assert.deepStrictEqual(state.remoteStatusReusedDetails, [false, true, false]);
    }).pipe(Effect.provide(layerTestFor(state)));
  });

  it.effect("the turn-end PR lookup targets a branch checked out after the upstream read", () => {
    const state: Parameters<typeof layerTestFor>[0] = {
      currentLocalStatus: baseLocalStatus,
      currentRemoteStatus: remoteStatusWithPr,
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
      remoteStatusReusedDetails: [],
      lookedUpBranches: [],
    };

    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      yield* broadcaster.refreshStatus("/repo");
      yield* broadcaster.refreshLocalStatus("/repo");
      state.currentLocalStatus = { ...baseLocalStatus, refName: "feature/next" };
      yield* broadcaster.refreshPullRequestStatus("/repo");
      assert.deepStrictEqual(state.lookedUpBranches, [baseLocalStatus.refName, "feature/next"]);
      assert.deepStrictEqual(state.remoteStatusReusedDetails, [false, false]);
    }).pipe(Effect.provide(layerTestFor(state)));
  });

  it.effect.each([0, 2])(
    "refreshes merge divergence while a lookup ends with %s commits behind",
    (behindAfterLookup) => {
      const state: Parameters<typeof layerTestFor>[0] = {
        currentLocalStatus: baseLocalStatus,
        currentRemoteStatus: { ...baseRemoteStatus, aheadCount: 2, behindCount: 3 },
        localStatusCalls: 0,
        remoteStatusCalls: 0,
        localInvalidationCalls: 0,
        remoteInvalidationCalls: 0,
      };
      return Effect.gen(function* () {
        const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
        yield* broadcaster.refreshStatus("/repo");
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        state.beforeRemoteStatus = Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
        );
        const lookup = yield* broadcaster.refreshPullRequestStatus("/repo").pipe(Effect.forkScoped);
        yield* Deferred.await(started);
        state.currentRemoteStatus = { ...baseRemoteStatus, aheadCount: 4, behindCount: 0 };
        yield* broadcaster.refreshLocalStatus("/repo");
        const status = yield* broadcaster.refreshStatus("/repo", { localOnly: true });
        assert.equal(status.aheadCount, 4);
        assert.equal(status.behindCount, 0);
        assert.equal(state.remoteStatusCalls, 1);
        state.currentDivergence = { aheadCount: 4, behindCount: behindAfterLookup };
        state.currentRemoteStatus =
          behindAfterLookup > 0
            ? { ...baseRemoteStatus, ...state.currentDivergence }
            : { ...baseRemoteStatus, aheadCount: 2, behindCount: 3 };
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(lookup);
        const afterLookup = yield* broadcaster.refreshStatus("/repo", { localOnly: true });
        assert.equal(afterLookup.aheadCount, 4);
        assert.equal(afterLookup.behindCount, behindAfterLookup);
      }).pipe(Effect.provide(layerTestFor(state)));
    },
  );

  it.effect("a local-only refresh after a branch switch leaves the PR refresh able to read", () => {
    const state: Parameters<typeof layerTestFor>[0] = {
      currentLocalStatus: baseLocalStatus,
      currentRemoteStatus: remoteStatusWithPr,
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
    };

    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      yield* broadcaster.refreshStatus("/repo");

      state.currentLocalStatus = { ...baseLocalStatus, refName: "feature/next" };
      const nextBranchRemote: VcsStatusRemoteResult = {
        ...baseRemoteStatus,
        pr: { ...remoteStatusWithPr.pr!, number: 3001, headRef: "feature/next" },
      };
      state.currentRemoteStatus = nextBranchRemote;
      yield* broadcaster.refreshStatus("/repo", { localOnly: true });

      const remote = yield* broadcaster.refreshPullRequestStatus("/repo");
      assert.deepStrictEqual(remote?.pr, nextBranchRemote.pr);
      assert.equal(state.remoteStatusCalls, 2);
    }).pipe(Effect.provide(layerTestFor(state)));
  });

  it.effect("clears the previous branch's remote status after an in-flight PR refresh", () => {
    const remoteReadStarted = Deferred.makeUnsafe<void>();
    const releaseRemoteRead = Deferred.makeUnsafe<void>();
    const state = {
      currentLocalStatus: baseLocalStatus,
      currentRemoteStatus: remoteStatusWithPr,
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
      beforeRemoteStatus: Effect.void,
    };

    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      yield* broadcaster.refreshStatus("/repo");
      state.beforeRemoteStatus = Deferred.succeed(remoteReadStarted, undefined).pipe(
        Effect.andThen(Deferred.await(releaseRemoteRead)),
      );
      const remoteRefresh = yield* broadcaster
        .refreshPullRequestStatus("/repo")
        .pipe(Effect.forkScoped);
      yield* Deferred.await(remoteReadStarted);
      state.currentLocalStatus = { ...baseLocalStatus, refName: "main" };
      const localRefresh = yield* broadcaster
        .refreshStatus("/repo", { localOnly: true })
        .pipe(Effect.forkScoped);
      yield* Deferred.succeed(releaseRemoteRead, undefined);
      yield* Fiber.join(remoteRefresh);
      yield* Fiber.join(localRefresh);
      state.currentRemoteStatus = baseRemoteStatus;

      const status = yield* broadcaster.refreshStatus("/repo", { localOnly: true });
      assert.equal(status.refName, "main");
      assert.isNull(status.pr);
      assert.equal(status.aheadCount, 0);
      assert.equal(status.behindCount, 0);
      assert.equal(state.remoteStatusCalls, 2);
    }).pipe(Effect.provide(layerTestFor(state)));
  });

  it.effect("refreshes a loaded cwd without reusing a previous branch's PR", () => {
    const state: Parameters<typeof layerTestFor>[0] = {
      currentLocalStatus: baseLocalStatus,
      currentRemoteStatus: { ...baseRemoteStatus, aheadCount: 3, behindCount: 5 },
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
      remoteStatusRefreshUpstreamValues: [],
    };

    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;

      assert.isNull(yield* broadcaster.refreshPullRequestStatus("/repo"));
      assert.equal(state.remoteStatusCalls, 0);

      yield* broadcaster.refreshStatus("/repo");
      assert.equal(state.remoteStatusCalls, 1);

      state.currentRemoteStatus = { ...remoteStatusWithPr, aheadCount: 7 };
      const refreshed = yield* broadcaster.refreshPullRequestStatus("/repo");
      assert.deepStrictEqual(refreshed, state.currentRemoteStatus);
      const merged = yield* broadcaster.refreshStatus("/repo", { localOnly: true });
      assert.equal(merged.aheadCount, 7);
      assert.equal(merged.behindCount, 0);
      assert.equal(state.remoteStatusRefreshUpstreamValues?.at(-1), false);
      assert.equal(state.remoteStatusCalls, 2);

      state.currentLocalStatus = { ...baseLocalStatus, refName: "feature/next" };
      state.currentRemoteStatus = baseRemoteStatus;
      yield* broadcaster.refreshLocalStatus("/repo");
      const refreshedBranch = yield* broadcaster.refreshPullRequestStatus("/repo");
      assert.deepStrictEqual(refreshedBranch, baseRemoteStatus);
      assert.equal(state.remoteStatusCalls, 3);
      const refreshedStatus = yield* broadcaster.refreshStatus("/repo", { localOnly: true });
      assert.equal(refreshedStatus.refName, "feature/next");
      assert.isNull(refreshedStatus.pr);
      assert.equal(state.remoteStatusCalls, 3);
    }).pipe(Effect.provide(layerTestFor(state)));
  });

  it.effect("a refresh that started before the turn-end refresh cannot overwrite its PR", () => {
    const releaseFirstRefresh = Deferred.makeUnsafe<void>();
    const firstRefreshStarted = Deferred.makeUnsafe<void>();
    let remoteReads = 0;
    const layer = VcsStatusBroadcaster.layer.pipe(
      Layer.provideMerge(NodeServices.layer),
      Layer.provide(
        mockGit({
          localStatus: () => Effect.succeed(baseLocalStatus),
          currentBranch: () => Effect.succeed(baseLocalStatus.refName),
          readStatusRefreshRefs: () => Effect.succeed("refs"),
          readRefSnapshot: () => Effect.succeed("refs"),
          remoteStatus: () =>
            Effect.gen(function* () {
              remoteReads += 1;
              if (remoteReads === 2) {
                yield* Deferred.succeed(firstRefreshStarted, undefined);
                yield* Deferred.await(releaseFirstRefresh);
                return baseRemoteStatus;
              }
              return remoteReads === 1 ? baseRemoteStatus : remoteStatusWithPr;
            }),
          invalidateLocalStatus: () => Effect.void,
          invalidateRemoteStatus: () => Effect.void,
          invalidateStatus: () => Effect.void,
        }),
      ),
    );

    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      yield* broadcaster.refreshStatus("/repo");

      const first = yield* broadcaster.refreshStatus("/repo").pipe(Effect.forkScoped);
      yield* Deferred.await(firstRefreshStarted);
      const turnEnd = yield* broadcaster.refreshPullRequestStatus("/repo").pipe(Effect.forkScoped);
      yield* Deferred.succeed(releaseFirstRefresh, undefined);
      yield* Fiber.join(first);
      const refreshed = yield* Fiber.join(turnEnd);

      assert.deepStrictEqual(refreshed, remoteStatusWithPr);
      const final = yield* broadcaster.refreshStatus("/repo", { localOnly: true });
      assert.deepStrictEqual(final.pr, remoteStatusWithPr.pr);
    }).pipe(Effect.provide(layer));
  });

  it.effect("keeps the local snapshot when a refresh remote read fails", () => {
    const state: Parameters<typeof layerTestFor>[0] = {
      currentLocalStatus: baseLocalStatus,
      currentRemoteStatus: baseRemoteStatus,
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
    };

    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      yield* broadcaster.refreshStatus("/repo");

      state.currentLocalStatus = {
        ...baseLocalStatus,
        refName: "feature/partial-refresh",
      };
      state.remoteStatusError = new GitManagerError({
        operation: "VcsStatusBroadcaster.test",
        cwd: "/repo",
        detail: "remote status failed",
      });

      const refreshExit = yield* broadcaster.refreshStatus("/repo").pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(refreshExit));

      const afterFailure = yield* broadcaster.refreshStatus("/repo", { localOnly: true });
      assert.equal(afterFailure.refName, "feature/partial-refresh");
      assert.isNull(afterFailure.pr);
    }).pipe(Effect.provide(layerTestFor(state)));
  });

  it.effect.skipIf(!symlinksSupported)(
    "normalizes symlinked CWDs before cache lookup and workflow calls",
    () => {
      const seenCwds: string[] = [];
      const layerTest = VcsStatusBroadcaster.layer.pipe(
        Layer.provideMerge(NodeServices.layer),
        Layer.provide(
          mockGit({
            localStatus: (input) =>
              Effect.sync(() => {
                seenCwds.push(input.cwd);
                return baseLocalStatus;
              }),
            currentBranch: () => Effect.succeed(baseLocalStatus.refName),
            readStatusRefreshRefs: () => Effect.succeed("refs"),
            readRefSnapshot: () => Effect.succeed("refs"),
            remoteStatus: (input) =>
              Effect.sync(() => {
                seenCwds.push(input.cwd);
                return remoteStatusWithPr;
              }),
            invalidateLocalStatus: () => Effect.void,
            invalidateRemoteStatus: () => Effect.void,
            invalidateStatus: () => Effect.void,
          } satisfies Partial<MockedGit>),
        ),
      );

      return Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const realDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-vcs-status-real-",
        });
        const linkParent = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-vcs-status-link-",
        });
        const linkDir = path.join(linkParent, "repo-link");
        yield* fileSystem.symlink(realDir, linkDir);
        const realPath = yield* fileSystem.realPath(realDir);

        const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
        yield* broadcaster.refreshStatus(linkDir);
        const cached = yield* broadcaster.refreshStatus(realDir, { localOnly: true });

        assert.deepStrictEqual(cached.pr, remoteStatusWithPr.pr);
        assert.deepStrictEqual(seenCwds, [realPath, realPath, realPath]);
      }).pipe(Effect.provide(layerTest));
    },
  );

  it.effect("reads Changes totals only for full refreshes, not turn-end local refreshes", () => {
    const branchChanges = { baseRef: "origin/main", insertions: 3, deletions: 1 };
    const state: Parameters<typeof layerTestFor>[0] = {
      currentLocalStatus: { ...baseLocalStatus, branchChanges },
      currentRemoteStatus: baseRemoteStatus,
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
      localStatusBranchChanges: [],
    };

    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      const localOnly = yield* broadcaster.refreshLocalStatus("/repo");
      assert.isUndefined(localOnly.branchChanges);

      const full = yield* broadcaster.refreshStatus("/repo");
      assert.deepStrictEqual(full.branchChanges, branchChanges);

      const afterFull = yield* broadcaster.refreshLocalStatus("/repo");
      assert.isUndefined(afterFull.branchChanges);
      assert.deepStrictEqual(state.localStatusBranchChanges, [false, true, false]);
    }).pipe(Effect.provide(layerTestFor(state)));
  });

  it.effect("an explicit refresh reads local totals after the fetch", () => {
    return Effect.gen(function* () {
      const fetchStarted = yield* Deferred.make<void>();
      const finishFetch = yield* Deferred.make<void>();
      let local: VcsStatusLocalResult = {
        ...baseLocalStatus,
        branchChanges: { baseRef: "origin/main", insertions: 745, deletions: 24 },
      };
      let cachedLocal: VcsStatusLocalResult | undefined;
      let refSnapshot = "before";
      const readLocalStatus = () => Effect.sync(() => (cachedLocal ??= local));
      const layerTest = VcsStatusBroadcaster.layer.pipe(
        Layer.provideMerge(NodeServices.layer),
        Layer.provide(
          mockGit({
            localStatus: readLocalStatus,
            invalidateStatus: () =>
              Effect.sync(() => {
                cachedLocal = undefined;
              }),
            invalidateLocalStatus: () =>
              Effect.sync(() => {
                cachedLocal = undefined;
              }),
            currentBranch: () => Effect.succeed(baseLocalStatus.refName),
            invalidateRemoteStatus: () => Effect.void,
            readStatusRefreshRefs: () => Effect.sync(() => refSnapshot),
            readRefSnapshot: () => Effect.sync(() => refSnapshot),
            remoteStatus: () =>
              Deferred.succeed(fetchStarted, undefined).pipe(
                Effect.andThen(Deferred.await(finishFetch)),
                Effect.as(baseRemoteStatus),
              ),
          }),
        ),
      );
      yield* Effect.gen(function* () {
        const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
        const refresh = yield* broadcaster.refreshStatus("/repo").pipe(Effect.forkScoped);
        yield* Deferred.await(fetchStarted);
        // Another reader can refill the local cache while fetch is still running.
        yield* readLocalStatus();
        local = {
          ...baseLocalStatus,
          branchChanges: { baseRef: "origin/main", insertions: 0, deletions: 0 },
        };
        refSnapshot = "after";
        yield* Deferred.succeed(finishFetch, undefined);
        const status = yield* Fiber.join(refresh);
        assert.deepStrictEqual(status.branchChanges, local.branchChanges);
      }).pipe(Effect.provide(layerTest));
    });
  });

  it.effect("an explicit refresh re-reads local totals only after refs moved", () => {
    const totals = (insertions: number): VcsStatusLocalResult => ({
      ...baseLocalStatus,
      branchChanges: { baseRef: "origin/main", insertions, deletions: 0 },
    });
    const state: Parameters<typeof layerTestFor>[0] = {
      currentLocalStatus: totals(745),
      currentRemoteStatus: remoteStatusWithPr,
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
      digestReads: [],
    };
    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;

      const unmoved = yield* broadcaster.refreshStatus("/repo");
      assert.equal(state.localStatusCalls, 1);
      assert.isString(unmoved.refsDigest);

      state.localStatusCalls = 0;
      state.beforeRemoteStatus = Effect.sync(() => {
        state.worktreeStamp = "feature in /linked";
      });
      const worktreeChanged = yield* broadcaster.refreshStatus("/repo");
      assert.equal(state.localStatusCalls, 1);
      assert.isString(worktreeChanged.refsDigest);
      assert.notEqual(worktreeChanged.refsDigest, unmoved.refsDigest);

      state.localStatusCalls = 0;
      state.beforeRemoteStatus = Effect.sync(() => {
        state.worktreeStamp = null;
      });
      const worktreesUnreadable = yield* broadcaster.refreshStatus("/repo");
      assert.equal(state.localStatusCalls, 1);
      assert.isUndefined(worktreesUnreadable.refsDigest);
      state.worktreeStamp = "feature in /linked";

      state.localStatusCalls = 0;
      state.currentRemoteStatus = baseRemoteStatus;
      state.beforeRemoteStatus = Effect.sync(() => {
        state.currentLocalStatus = totals(0);
        state.refSnapshot = "moved";
      });
      const moved = yield* broadcaster.refreshStatus("/repo");
      assert.equal(state.localStatusCalls, 2);
      assert.deepStrictEqual(moved.branchChanges, totals(0).branchChanges);
      assert.isString(moved.refsDigest);
      assert.notEqual(moved.refsDigest, unmoved.refsDigest);

      state.localStatusCalls = 0;
      state.refSnapshot = null;
      delete state.beforeRemoteStatus;
      const unreadable = yield* broadcaster.refreshStatus("/repo");
      assert.equal(state.localStatusCalls, 2);
      assert.isUndefined(unreadable.refsDigest);
      assert.deepStrictEqual(state.digestReads, ["refs", "refs", "refs", "moved"]);
    }).pipe(Effect.provide(layerTestFor(state)), Effect.scoped);
  });

  it.effect(
    "refreshStatus keeps response parts consistent when local state changes after remote write",
    () => {
      const state: Parameters<typeof layerTestFor>[0] = {
        currentLocalStatus: baseLocalStatus,
        currentRemoteStatus: { ...remoteStatusWithPr, aheadCount: 3, behindCount: 5 },
        localStatusCalls: 0,
        remoteStatusCalls: 0,
        localInvalidationCalls: 0,
        remoteInvalidationCalls: 0,
        fileSystem: FileSystem.makeNoop({ realPath: (cwd) => Effect.succeed(cwd) }),
      };
      return Effect.gen(function* () {
        const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
        let switched = false;
        let remoteWritten = false;
        const writeCompleted = yield* Deferred.make<void>();
        const localRefresh = yield* Effect.gen(function* () {
          yield* Deferred.await(writeCompleted);
          state.currentLocalStatus = { ...baseLocalStatus, refName: "feature/next-status" };
          yield* broadcaster.refreshLocalStatus("/repo");
          switched = true;
        }).pipe(Effect.forkScoped);
        const scheduler = new Scheduler.MixedScheduler();
        const shouldYield = scheduler.shouldYield.bind(scheduler);
        scheduler.shouldYield = (fiber) => (remoteWritten && !switched) || shouldYield(fiber);
        const tracer = Tracer.make({
          span: (options) => {
            const span = new Tracer.NativeSpan(options);
            const end = span.end.bind(span);
            span.end = (time, exit) => {
              end(time, exit);
              if (
                options.name !== "VcsStatusBroadcaster.updateCachedRemoteStatus" ||
                remoteWritten
              ) {
                return;
              }
              // Yield this reader after its write until the local refresh finishes.
              remoteWritten = true;
              Deferred.doneUnsafe(writeCompleted, Effect.void);
            };
            return span;
          },
        });
        const status = yield* broadcaster
          .refreshStatus("/repo")
          .pipe(Effect.withTracer(tracer), Effect.provideService(Scheduler.Scheduler, scheduler));
        yield* Fiber.join(localRefresh);
        assert.isTrue(switched);
        assert.equal(status.refName, "feature/next-status");
        assert.isNull(status.pr);
        assert.equal(status.aheadCount, 0);
        assert.equal(status.behindCount, 0);
      }).pipe(Effect.provide(layerTestFor(state)));
    },
  );

  it.effect("recovers a discarded branch lookup on the next turn-end refresh", () => {
    const state: Parameters<typeof layerTestFor>[0] = {
      currentLocalStatus: baseLocalStatus,
      currentRemoteStatus: { ...remoteStatusWithPr, aheadCount: 3, behindCount: 5 },
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
    };

    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      state.beforeRemoteStatus = Deferred.succeed(started, undefined).pipe(
        Effect.andThen(Deferred.await(release)),
      );
      const lookup = yield* broadcaster.refreshStatus("/repo").pipe(Effect.forkScoped);
      yield* Deferred.await(started);
      state.currentLocalStatus = { ...baseLocalStatus, refName: "feature/next-status" };
      yield* Deferred.succeed(release, undefined);
      const discarded = yield* Fiber.join(lookup);
      assert.equal(discarded.refName, state.currentLocalStatus.refName);
      assert.isNull(discarded.pr);
      assert.equal(discarded.aheadCount, 0);
      assert.equal(discarded.behindCount, 0);

      state.beforeRemoteStatus = Effect.void;
      state.currentRemoteStatus = {
        ...baseRemoteStatus,
        aheadCount: 2,
        pr: { ...remoteStatusWithPr.pr!, number: 2979, headRef: "feature/next-status" },
      };
      const recovered = yield* broadcaster.refreshPullRequestStatus("/repo");
      assert.deepStrictEqual(recovered, state.currentRemoteStatus);
      const cached = yield* broadcaster.refreshStatus("/repo", { localOnly: true });
      assert.equal(cached.refName, state.currentLocalStatus.refName);
      assert.deepStrictEqual(cached.pr, state.currentRemoteStatus.pr);
      assert.equal(cached.aheadCount, 2);
      assert.equal(state.remoteStatusCalls, 2);
    }).pipe(Effect.provide(layerTestFor(state)));
  });

  it.effect("refreshes requested during a refresh share one follow-up refresh", () => {
    const state: Parameters<typeof layerTestFor>[0] = {
      currentLocalStatus: baseLocalStatus,
      currentRemoteStatus: baseRemoteStatus,
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
    };

    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      const fetchStarted = yield* Deferred.make<void>();
      const finishFetch = yield* Deferred.make<void>();
      state.beforeRemoteStatus = Deferred.succeed(fetchStarted, undefined).pipe(
        Effect.andThen(Deferred.await(finishFetch)),
      );
      const first = yield* broadcaster.refreshStatus("/repo").pipe(Effect.forkScoped);
      yield* Deferred.await(fetchStarted);
      // Every read after the first sees a PR, so a caller that reused the
      // first refresh would get a status from before its own request.
      state.beforeRemoteStatus = Effect.sync(() => {
        state.currentRemoteStatus = remoteStatusWithPr;
      });
      const later = yield* Effect.all(
        [broadcaster.refreshStatus("/repo"), broadcaster.refreshStatus("/repo")],
        { concurrency: "unbounded" },
      ).pipe(Effect.forkScoped({ startImmediately: true }));
      yield* Deferred.succeed(finishFetch, undefined);

      assert.isNull((yield* Fiber.join(first)).pr);
      const [second, third] = yield* Fiber.join(later);
      assert.deepStrictEqual(second.pr, remoteStatusWithPr.pr);
      assert.deepStrictEqual(third.pr, remoteStatusWithPr.pr);
      assert.equal(state.remoteStatusCalls, 2);

      yield* broadcaster.refreshStatus("/repo");
      assert.equal(state.remoteStatusCalls, 3);
    }).pipe(Effect.provide(layerTestFor(state)));
  });

  it.effect("a failed refresh releases interrupted waiters and runs the shared follow-up", () => {
    const state: Parameters<typeof layerTestFor>[0] = {
      currentLocalStatus: baseLocalStatus,
      currentRemoteStatus: remoteStatusWithPr,
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
    };

    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      state.beforeRemoteStatus = Deferred.succeed(started, undefined).pipe(
        Effect.andThen(Deferred.await(release)),
        Effect.andThen(
          Effect.fail(
            new GitManagerError({
              operation: "VcsStatusBroadcaster.test",
              cwd: "/repo",
              detail: "remote status failed",
            }),
          ),
        ),
      );
      const first = yield* broadcaster.refreshStatus("/repo").pipe(Effect.exit, Effect.forkScoped);
      yield* Deferred.await(started);
      const interrupted = yield* broadcaster
        .refreshStatus("/repo")
        .pipe(Effect.forkScoped({ startImmediately: true }));
      const remaining = yield* broadcaster
        .refreshStatus("/repo")
        .pipe(Effect.forkScoped({ startImmediately: true }));
      yield* Fiber.interrupt(interrupted);
      state.beforeRemoteStatus = Effect.void;
      yield* Deferred.succeed(release, undefined);
      assert.isTrue(Exit.isFailure(yield* Fiber.join(first)));
      assert.deepStrictEqual((yield* Fiber.join(remaining)).pr, remoteStatusWithPr.pr);
      assert.equal(state.remoteStatusCalls, 1);
      yield* broadcaster.refreshStatus("/repo");
      assert.equal(state.remoteStatusCalls, 2);
    }).pipe(Effect.provide(layerTestFor(state)));
  });

  it.effect("evicts the oldest branch entries once capacity is exceeded", () => {
    const state: Parameters<typeof layerTestFor>[0] = {
      fileSystem: FileSystem.makeNoop({ realPath: (cwd) => Effect.succeed(cwd) }),
      currentLocalStatus: baseLocalStatus,
      currentRemoteStatus: null,
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
    };

    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      for (let index = 0; index < 300; index += 1) {
        yield* broadcaster.refreshLocalStatus(`/visited-${index}`);
      }
      const published: Array<string> = [];
      const done = yield* Deferred.make<void>();
      yield* Stream.runForEach(broadcaster.streamBranchChanges, ({ cwd }) =>
        Effect.suspend(() => {
          published.push(cwd);
          return cwd === "/end" ? Deferred.succeed(done, undefined) : Effect.void;
        }),
      ).pipe(Effect.forkScoped({ startImmediately: true }));

      // A branch still held is unchanged, so only a forgotten one is published again.
      for (const cwd of ["/visited-299", "/visited-0", "/end"]) {
        yield* broadcaster.refreshLocalStatus(cwd);
      }
      yield* Deferred.await(done);
      assert.deepStrictEqual(published, ["/visited-0", "/end"]);
    }).pipe(Effect.provide(layerTestFor(state)));
  });
});
