import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CheckpointScopeId,
  NodeId,
  ProjectId,
  RunId,
  ThreadId,
  type OrchestrationV2CheckpointScope,
  type OrchestrationV2ThreadShell,
  type Project,
  type RepositoryIdentity,
  VcsCheckpointStorageError,
  type TurnCheckpointSummary,
} from "@hobotnica/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as IdAllocator from "@hobotnica/provider-core/server/IdAllocator";
import * as TestClock from "effect/testing/TestClock";

import * as ProcessRunner from "../processRunner.ts";
import * as ProjectEnrichment from "../project/ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "../project/ProjectFaviconResolver.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as VcsStatusBroadcaster from "../vcs/VcsStatusBroadcaster.ts";
import * as WorkspaceEntries from "../workspace/WorkspaceEntries.ts";
import * as TurnCheckpoint from "./TurnCheckpointService.ts";
import * as EventSink from "./EventSink.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as VcsDriver from "../vcs/VcsDriver.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as RunFinalization from "./RunFinalizationService.ts";

// Without a project the observer never touches enrichment, so its methods stay unimplemented.
const layerNoProject = Layer.mergeAll(
  Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
  Layer.mock(ProjectEnrichment.ProjectEnrichmentService)({}),
);

const finalizationLayer = (
  threadId: ThreadId,
  scopeId: CheckpointScopeId,
  runId: RunId,
  refresh: (typeof RunFinalization.RunFinalizationObserver)["Service"]["refresh"],
  workspaceAccess?: "read_only",
) => {
  const rootScope: OrchestrationV2CheckpointScope = {
    id: scopeId,
    threadId,
    runId,
    nodeId: NodeId.make(`node:${scopeId}`),
    parentScopeId: null,
    providerThreadId: null,
    kind: "root_run",
    ordinalWithinParent: 0,
    advancesAppRunCount: true,
    cwd: "/repo",
    createdAt: DateTime.makeUnsafe("2026-01-01T00:00:00.000Z"),
  };
  return RunFinalization.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getThreadRecords: () =>
            Effect.succeed({
              checkpointScopes: [rootScope],
              runs: [{ id: runId, ...(workspaceAccess === undefined ? {} : { workspaceAccess }) }],
            } as never),
        }),
        Layer.succeed(RunFinalization.RunFinalizationObserver, {
          refresh,
          refreshAfterTurn: () => Effect.void,
        }),
      ),
    ),
  );
};

it.effect("completes finalization when the post-run workspace refresh fails", () => {
  const threadId = ThreadId.make("thread_refresh_failure");
  const runId = RunId.make("run_refresh_failure");
  const scopeId = CheckpointScopeId.make("scope_refresh_failure");
  const captured: string[] = [];
  const layer = finalizationLayer(threadId, scopeId, runId, () =>
    Effect.gen(function* () {
      captured.push("refresh");
      return yield* new RunFinalization.RunFinalizationRefreshError({
        cwd: "/repo",
        cause: new Error("Git command timed out"),
      });
    }),
  );
  return Effect.gen(function* () {
    const service = yield* RunFinalization.RunFinalizationService;
    yield* service.finalize({ threadId, runId, scopeId });
    assert.deepEqual(captured, ["refresh"]);
  }).pipe(Effect.provide(layer));
});

it.effect("completes finalization without waiting for the display refresh", () => {
  const threadId = ThreadId.make("thread_slow_refresh");
  const runId = RunId.make("run_slow_refresh");
  const scopeId = CheckpointScopeId.make("scope_slow_refresh");
  const release = Deferred.makeUnsafe<void>();
  const refreshed = Deferred.makeUnsafe<void>();
  const layer = finalizationLayer(threadId, scopeId, runId, () =>
    Deferred.await(release).pipe(Effect.andThen(Deferred.succeed(refreshed, undefined))),
  );
  return Effect.gen(function* () {
    const service = yield* RunFinalization.RunFinalizationService;
    const finalize = yield* service
      .finalize({ threadId, runId, scopeId })
      .pipe(Effect.timeoutOption("1 minute"), Effect.forkChild({ startImmediately: true }));
    yield* TestClock.adjust("1 minute");
    assert.isTrue(
      Option.isSome(yield* Fiber.join(finalize)),
      "finalization waited on the display refresh, blocking the thread's next turn",
    );
    yield* Deferred.succeed(release, undefined);
    yield* Deferred.await(refreshed);
  }).pipe(Effect.provide(layer));
});

it.effect.each(
  (
    [
      {
        label: "discovers a new PR for the completed run's branch",
        branch: "feature",
        checkedOut: "feature",
        activeRun: null,
        expected: ["/repo"],
      },
      {
        label: "leaves the default branch's PR cache alone",
        branch: "main",
        checkedOut: "main",
        activeRun: null,
        expected: [],
      },
      {
        label: "does not refresh another thread's checkout",
        branch: "feature",
        checkedOut: "other",
        activeRun: null,
        expected: [],
      },
      {
        label: "does not refresh during a newer active run",
        branch: "feature",
        checkedOut: "feature",
        activeRun: "newer-run",
        expected: [],
      },
    ] as const
  ).map((scenario) => [scenario.label, scenario] as const),
)("%s", ([, scenario]) => {
  const refreshed: string[] = [];
  const lookedUp = Deferred.makeUnsafe<void>();
  const threadId = ThreadId.make("thread-pr-refresh");
  const runId = RunId.make("completed-run");
  const layer = RunFinalization.layerObserver.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerNoProject,
        Layer.mock(WorkspaceEntries.WorkspaceEntries)({ refresh: () => Effect.void }),
        Layer.mock(PullRequestService.PullRequestService)({
          refreshAfterTurn: () => Effect.void,
        }),
        Layer.mock(VcsStatusBroadcaster.VcsStatusBroadcaster)({
          refreshLocalStatus: () =>
            Effect.succeed({
              isRepo: true,
              hasPrimaryRemote: true,
              isDefaultRef: scenario.checkedOut === "main",
              refName: scenario.checkedOut,
              hasWorkingTreeChanges: false,
              workingTree: { files: [], insertions: 0, deletions: 0 },
            }),
          refreshStatus: () =>
            Effect.die("turn completion must preserve known PRs and lookup backoff"),
          // Requested synchronously by refresh; the lookup itself runs in the background.
          refreshPullRequestStatus: (cwd) => {
            refreshed.push(cwd);
            return Deferred.succeed(lookedUp, undefined).pipe(Effect.as(null));
          },
        }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getThreadShell: () =>
            Effect.succeed({
              id: threadId,
              branch: scenario.branch,
              activeRunId: scenario.activeRun === null ? null : RunId.make(scenario.activeRun),
            } as OrchestrationV2ThreadShell),
        }),
      ),
    ),
  );
  return Effect.gen(function* () {
    const observer = yield* RunFinalization.RunFinalizationObserver;
    yield* observer.refresh({ cwd: "/repo", threadId, runId });
    if (scenario.expected.length > 0) yield* Deferred.await(lookedUp);
    assert.deepEqual(refreshed, [...scenario.expected]);
  }).pipe(Effect.provide(layer));
});

it.effect("returns from the post-turn refresh without waiting for the PR lookup", () => {
  const threadId = ThreadId.make("thread-slow-forge");
  const runId = RunId.make("completed-run");
  const layer = RunFinalization.layerObserver.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerNoProject,
        Layer.mock(WorkspaceEntries.WorkspaceEntries)({ refresh: () => Effect.void }),
        Layer.mock(PullRequestService.PullRequestService)({
          refreshAfterTurn: () => Effect.void,
        }),
        Layer.mock(VcsStatusBroadcaster.VcsStatusBroadcaster)({
          refreshLocalStatus: () =>
            Effect.succeed({
              isRepo: true,
              hasPrimaryRemote: true,
              isDefaultRef: false,
              refName: "feature",
              hasWorkingTreeChanges: false,
              workingTree: { files: [], insertions: 0, deletions: 0 },
            }),
          refreshPullRequestStatus: () => Effect.never,
        }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getThreadShell: () =>
            Effect.succeed({
              id: threadId,
              branch: "feature",
              activeRunId: null,
            } as OrchestrationV2ThreadShell),
        }),
      ),
    ),
  );
  return Effect.gen(function* () {
    const observer = yield* RunFinalization.RunFinalizationObserver;
    const refresh = yield* observer
      .refresh({ cwd: "/repo", threadId, runId })
      .pipe(Effect.timeoutOption("1 minute"), Effect.forkChild({ startImmediately: true }));
    yield* TestClock.adjust("1 minute");
    const result = yield* Fiber.join(refresh);
    assert.isTrue(
      Option.isSome(result),
      "turn finalization waited on the forge PR lookup, blocking the thread's next turn",
    );
  }).pipe(Effect.provide(layer));
});

it.effect("replaces a still-running PR lookup when a newer turn finishes", () => {
  const threadId = ThreadId.make("thread-back-to-back");
  const runId = RunId.make("completed-run");
  const firstInterrupted = Deferred.makeUnsafe<void>();
  const secondLookedUp = Deferred.makeUnsafe<void>();
  let lookups = 0;
  const layer = RunFinalization.layerObserver.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerNoProject,
        Layer.mock(WorkspaceEntries.WorkspaceEntries)({ refresh: () => Effect.void }),
        Layer.mock(PullRequestService.PullRequestService)({
          refreshAfterTurn: () => Effect.void,
        }),
        Layer.mock(VcsStatusBroadcaster.VcsStatusBroadcaster)({
          refreshLocalStatus: () =>
            Effect.succeed({
              isRepo: true,
              hasPrimaryRemote: true,
              isDefaultRef: false,
              refName: "feature",
              hasWorkingTreeChanges: false,
              workingTree: { files: [], insertions: 0, deletions: 0 },
            }),
          refreshPullRequestStatus: () =>
            ++lookups === 1
              ? Effect.never.pipe(
                  Effect.onInterrupt(() => Deferred.succeed(firstInterrupted, undefined)),
                )
              : Deferred.succeed(secondLookedUp, undefined).pipe(Effect.as(null)),
        }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getThreadShell: () =>
            Effect.succeed({
              id: threadId,
              branch: "feature",
              activeRunId: null,
            } as OrchestrationV2ThreadShell),
        }),
      ),
    ),
  );
  return Effect.gen(function* () {
    const observer = yield* RunFinalization.RunFinalizationObserver;
    yield* observer.refresh({ cwd: "/repo", threadId, runId });
    yield* observer.refresh({ cwd: "/repo", threadId, runId });
    yield* Deferred.await(firstInterrupted);
    yield* Deferred.await(secondLookedUp);
    assert.strictEqual(lookups, 2);
  }).pipe(Effect.provide(layer));
});

const identityProjectId = ProjectId.make("project-identity-refresh");
const identityThreadId = ThreadId.make("thread-identity-refresh");
const identityRunId = RunId.make("completed-run");

const layerIdentityRefresh = <R>(
  workspaceRoot: string,
  resolver: Layer.Layer<RepositoryIdentityResolver.RepositoryIdentityResolver, never, R>,
) =>
  RunFinalization.layerObserver.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        Layer.effect(ProjectEnrichment.ProjectEnrichmentService, ProjectEnrichment.make()).pipe(
          Layer.provide(
            Layer.mergeAll(
              resolver,
              NodeServices.layer,
              Layer.succeed(ProjectFaviconResolver.ProjectFaviconResolver, {
                invalidate: () => Effect.void,
                resolvePath: () => Effect.succeed(null),
              }),
            ),
          ),
        ),
        Layer.mock(WorkspaceEntries.WorkspaceEntries)({ refresh: () => Effect.void }),
        Layer.mock(PullRequestService.PullRequestService)({ refreshAfterTurn: () => Effect.void }),
        Layer.mock(VcsStatusBroadcaster.VcsStatusBroadcaster)({
          refreshLocalStatus: () =>
            Effect.succeed({
              isRepo: true,
              hasPrimaryRemote: true,
              isDefaultRef: true,
              refName: "main",
              hasWorkingTreeChanges: false,
              workingTree: { files: [], insertions: 0, deletions: 0 },
            }),
        }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getThreadShell: () =>
            Effect.succeed({
              id: identityThreadId,
              projectId: identityProjectId,
              branch: "main",
              activeRunId: null,
            } as OrchestrationV2ThreadShell),
        }),
        Layer.mock(ProjectService.ProjectService)({
          getById: () => Effect.succeedSome({ id: identityProjectId, workspaceRoot } as Project),
        }),
      ),
    ),
  );

it.effect("resolves the identity of a project whose remote was added during the turn", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const processRunner = yield* ProcessRunner.ProcessRunner;
    const workspaceRoot = yield* fileSystem.makeTempDirectoryScoped({
      prefix: "t3-run-finalization-identity-test-",
    });
    const git = (args: ReadonlyArray<string>) =>
      processRunner.run({ command: "git", args: ["-C", workspaceRoot, ...args] });
    yield* git(["init"]);

    yield* Effect.gen(function* () {
      const enrichment = yield* ProjectEnrichment.ProjectEnrichmentService;
      // A shell read before the turn caches the folder as having no repository.
      assert.isNull(yield* enrichment.readRepositoryIdentity(workspaceRoot));

      yield* git(["remote", "add", "origin", "https://github.com/t3-triage/example-29929.git"]);
      const changes = yield* enrichment.subscribeChanges;
      const observer = yield* RunFinalization.RunFinalizationObserver;
      yield* observer.refresh({
        cwd: workspaceRoot,
        threadId: identityThreadId,
        runId: identityRunId,
      });

      const change = yield* PubSub.take(changes);
      assert.strictEqual(
        change.enrichment.repositoryIdentity?.locator.remoteUrl,
        "https://github.com/t3-triage/example-29929.git",
        "the project's repository identity is still null after the turn added a remote",
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(layerIdentityRefresh(workspaceRoot, RepositoryIdentityResolver.layer)),
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(ProcessRunner.layer.pipe(Layer.provideMerge(NodeServices.layer))),
  ),
);

it.effect("returns from the post-turn refresh while the identity resolver is still running", () => {
  const workspaceRoot = "/repo-stubbed-identity";
  const identity: RepositoryIdentity = {
    canonicalKey: "example.test/stubbed-identity",
    locator: {
      source: "git-remote",
      remoteName: "origin",
      remoteUrl: "https://example.test/stubbed-identity.git",
    },
  };
  const releaseResolver = Deferred.makeUnsafe<void>();
  let remoteAdded = false;
  const resolver = Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
    resolve: (_cwd, options) =>
      options?.refresh
        ? Deferred.await(releaseResolver).pipe(
            Effect.map(() => {
              remoteAdded = true;
              return identity;
            }),
          )
        : Effect.sync(() => (remoteAdded ? identity : null)),
  });
  return Effect.gen(function* () {
    const enrichment = yield* ProjectEnrichment.ProjectEnrichmentService;
    assert.isNull(yield* enrichment.readRepositoryIdentity(workspaceRoot));
    const changes = yield* enrichment.subscribeChanges;
    const observer = yield* RunFinalization.RunFinalizationObserver;
    const refresh = yield* observer
      .refresh({ cwd: workspaceRoot, threadId: identityThreadId, runId: identityRunId })
      .pipe(Effect.timeoutOption("1 minute"), Effect.forkChild({ startImmediately: true }));
    yield* TestClock.adjust("1 minute");
    assert.isTrue(
      Option.isSome(yield* Fiber.join(refresh)),
      "turn finalization waited on the identity resolver, blocking the thread's next turn",
    );

    yield* Deferred.succeed(releaseResolver, undefined);
    const change = yield* PubSub.take(changes);
    assert.strictEqual(change.enrichment.repositoryIdentity?.canonicalKey, identity.canonicalKey);
  }).pipe(Effect.scoped, Effect.provide(layerIdentityRefresh(workspaceRoot, resolver)));
});

const checkpointThreadId = ThreadId.make("thread:checkpoint-finalization");
const checkpointRunId = RunId.make("run:checkpoint-finalization");
const checkpointScopeId = CheckpointScopeId.make("scope:checkpoint-finalization");
const checkpointInput = {
  threadId: checkpointThreadId,
  runId: checkpointRunId,
  scopeId: checkpointScopeId,
  cwd: "/repo",
  projectId: ProjectId.make("checkpoint-project"),
};

const checkpointFixture = (
  capture: VcsDriver.VcsTurnCheckpointOps["capture"],
  summaries: TurnCheckpointSummary[],
  removed: string[] = [],
  submodules: VcsDriver.VcsTurnCheckpointOps["submodules"] = () => Effect.succeed([]),
) => {
  const git = Layer.mock(VcsDriver.VcsDriver)({
    checkpoints: {} as VcsDriver.VcsCheckpointOps,
    turnCheckpoints: {
      repository: (cwd) => Effect.succeed({ cwd, gitDir: cwd + "/.git", commonDir: cwd + "/.git" }),
      submodules,
      capture,
      pinSnapshot: () => Effect.die("pinSnapshot unused"),
      removePin: () => Effect.void,
      restore: () => Effect.die("restore unused"),
      forkWorktree: () => Effect.die("forkWorktree unused"),
      removeForkWorktree: () => Effect.die("removeForkWorktree unused"),
      removeUnsealed: (_repository, ref) =>
        Effect.sync(() => {
          removed.push(ref);
        }),
      files: () => Effect.succeed({ files: ["file", ":(glob)literal"], truncated: false }),
      patch: ({ filePath }) => Effect.succeed({ patch: `+${filePath}`, truncated: false }),
    },
  });
  return TurnCheckpoint.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        git,
        Path.layer,
        IdAllocator.layer,
        Layer.mock(TaskFolderStore.TaskFolderStore)({ findContaining: () => Effect.succeed(null) }),
        Layer.mock(ProjectStore.ProjectStoreV2)({ get: () => Effect.succeedNone }),
        Layer.mock(EventSink.EventSinkV2)({
          withProviderBatch: (effect) => effect,
          withDelegatedHistoryFence: (effect) => effect,
          writeWithEffects: ({ events }) =>
            Effect.sync(() => {
              for (const event of events) {
                if (event.type === "run.checkpoint.updated")
                  summaries.push(event.payload.checkpoint);
              }
              return [];
            }),
        }),
      ),
    ),
    Layer.provideMerge(SqlitePersistence.layerMemory),
    Layer.provide(NodeCrypto.layer),
  );
};

const snapshot = (digit: string) => ({
  indexTreeOid: digit.repeat(40),
  worktreeTreeOid: digit.repeat(40),
  headOid: null,
  headRef: "refs/heads/main",
});

it.effect("bounds checkpoint capture before releasing the finalizer and display refresh", () =>
  Effect.gen(function* () {
    const capturing = yield* Deferred.make<void>();
    const summaries: TurnCheckpointSummary[] = [];
    const refreshed = yield* Deferred.make<void>();
    const calls: string[] = [];
    const layer = finalizationLayer(checkpointThreadId, checkpointScopeId, checkpointRunId, () =>
      Effect.gen(function* () {
        calls.push("refresh");
        yield* Deferred.succeed(refreshed, undefined);
      }),
    ).pipe(
      Layer.provideMerge(
        checkpointFixture(
          ({ ref }) =>
            ref?.endsWith("/before")
              ? Effect.succeed(snapshot("a"))
              : Deferred.succeed(capturing, undefined).pipe(Effect.andThen(Effect.never)),
          summaries,
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const checkpoint = yield* TurnCheckpoint.TurnCheckpointService;
      const finalizer = yield* RunFinalization.RunFinalizationService;
      yield* checkpoint.before(checkpointInput);
      yield* checkpoint.providerRequested(checkpointInput);
      assert.equal((yield* checkpoint.pending(checkpointInput))?.state, "pending");
      const first = yield* finalizer
        .finalize(checkpointInput)
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(capturing);
      const duplicate = yield* checkpoint
        .after(checkpointInput)
        .pipe(Effect.forkChild({ startImmediately: true }));
      assert.deepEqual(summaries, []);
      assert.deepEqual(calls, []);
      yield* TestClock.adjust("5 seconds");
      yield* Fiber.join(first);
      yield* Fiber.join(duplicate);
      yield* Deferred.await(refreshed);
      assert.deepEqual(summaries, [
        {
          state: "unavailable",
          repositoryCount: 1,
          changedRepositoryCount: 0,
          reasonCode: "deadline",
        },
      ]);
      assert.deepEqual(calls, ["refresh"]);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("cleans only unsealed after slots when repairing a crashed finalizer", () => {
  const summaries: TurnCheckpointSummary[] = [];
  const removed: string[] = [];
  return Effect.gen(function* () {
    const checkpoint = yield* TurnCheckpoint.TurnCheckpointService;
    const sql = yield* SqlClient.SqlClient;
    yield* checkpoint.before(checkpointInput);
    yield* checkpoint.providerRequested(checkpointInput);
    yield* sql`UPDATE orchestration_v2_turn_checkpoints SET state = 'after_capturing', capture_session = 'previous-server'`;
    yield* sql`
      INSERT INTO orchestration_v2_projection_runs
        (run_id, thread_id, ordinal, provider, provider_instance_id, status, requested_at, payload_json)
      VALUES (${checkpointRunId}, ${checkpointThreadId}, 1, 'codex', 'codex', 'completed', '2026-01-01',
        '{"checkpoint":{"state":"pending"}}')
    `;
    assert.deepEqual(yield* checkpoint.repair, [
      { threadId: checkpointThreadId, runId: checkpointRunId },
    ]);
    assert.lengthOf(removed, 1);
    assert.match(removed[0]!, /^refs\/hobotnica\/checkpoints\/.*\/after$/);
    assert.deepEqual(summaries, [
      {
        state: "unavailable",
        repositoryCount: 1,
        changedRepositoryCount: 0,
        postRestart: true,
        reasonCode: "finalization_failed",
      },
    ]);
  }).pipe(
    Effect.provide(checkpointFixture(() => Effect.succeed(snapshot("a")), summaries, removed)),
  );
});

it.effect("lists recorded repositories and accepts only literal recorded file selections", () => {
  const summaries: TurnCheckpointSummary[] = [];
  return Effect.gen(function* () {
    const checkpoint = yield* TurnCheckpoint.TurnCheckpointService;
    yield* checkpoint.before(checkpointInput);
    yield* checkpoint.providerRequested(checkpointInput);
    yield* checkpoint.after(checkpointInput);
    const key = { threadId: checkpointThreadId, runId: checkpointRunId };
    const diff = yield* checkpoint.diff(key);
    assert.deepEqual(diff.repositories, [{ id: "repository-1", name: "repo", state: "changed" }]);
    assert.lengthOf(diff.files, 0);
    const repositoryId = "repository-1";
    assert.equal(
      (yield* checkpoint.diff({ ...key, repositoryId, filePath: "*" }).pipe(Effect.flip)).code,
      "invalid_selection",
    );
    assert.equal(
      (yield* checkpoint.diff({ ...key, repositoryId, filePath: ":(glob)literal" })).patch,
      "+:(glob)literal",
    );
  }).pipe(
    Effect.provide(
      checkpointFixture(
        ({ ref }) => Effect.succeed(snapshot(ref?.endsWith("/before") ? "a" : "b")),
        summaries,
      ),
    ),
  );
});

it.effect(
  "preserves partial repository diffs and records shared checkout overlap after restart",
  () => {
    const summaries: TurnCheckpointSummary[] = [];
    return Effect.gen(function* () {
      const checkpoints = yield* TurnCheckpoint.TurnCheckpointService;
      const sql = yield* SqlClient.SqlClient;
      const peer = {
        ...checkpointInput,
        threadId: ThreadId.make("peer"),
        runId: RunId.make("peer-run"),
      };
      for (const input of [checkpointInput, peer]) {
        yield* sql`
        INSERT INTO orchestration_v2_projection_runs
          (run_id, thread_id, ordinal, provider, provider_instance_id, status, requested_at, payload_json)
        VALUES (${input.runId}, ${input.threadId}, 1, 'codex', 'codex', 'running', '2026-01-01', '{}')
      `;
        yield* checkpoints.before(input);
        yield* checkpoints.providerRequested(input);
      }
      assert.isTrue((yield* checkpoints.pending(checkpointInput))?.sharedCheckoutOverlap);
      assert.isTrue((yield* checkpoints.pending(peer))?.sharedCheckoutOverlap);
      yield* sql`UPDATE orchestration_v2_turn_checkpoints SET capture_session = 'previous-server'
      WHERE run_id = ${checkpointRunId}`;
      yield* checkpoints.after(checkpointInput);
      assert.deepEqual(summaries, [
        {
          state: "partial",
          repositoryCount: 2,
          changedRepositoryCount: 1,
          sharedCheckoutOverlap: true,
          postRestart: true,
          reasonCode: "capture_failed",
        },
      ]);
      const { repositories } = yield* checkpoints.diff(checkpointInput);
      assert.deepEqual(
        repositories.map((repo) => repo.state),
        ["changed", "unavailable"],
      );
    }).pipe(
      Effect.provide(
        checkpointFixture(
          ({ repository, ref }) =>
            repository.cwd.endsWith("/child")
              ? Effect.fail(
                  new VcsCheckpointStorageError({
                    operation: "capture",
                    cwd: repository.cwd,
                    stage: "isolate",
                    cause: "unreadable",
                  }),
                )
              : Effect.succeed(snapshot(ref?.endsWith("/before") ? "a" : "b")),
          summaries,
          [],
          (cwd) => Effect.succeed(cwd === "/repo" ? ["/repo/child"] : []),
        ),
      ),
    );
  },
);

it.effect(
  "cleans the baseline without publishing a turn diff when the provider never received a request",
  () => {
    const summaries: TurnCheckpointSummary[] = [];
    const removed: string[] = [];
    return Effect.gen(function* () {
      const checkpoints = yield* TurnCheckpoint.TurnCheckpointService;
      yield* checkpoints.before(checkpointInput);
      assert.isUndefined(yield* checkpoints.pending(checkpointInput));
      yield* checkpoints.after(checkpointInput);
      assert.deepEqual(summaries, []);
      assert.lengthOf(removed, 1);
      assert.match(removed[0]!, /\/before$/);
    }).pipe(
      Effect.provide(checkpointFixture(() => Effect.succeed(snapshot("a")), summaries, removed)),
    );
  },
);

it.effect("coalesces refreshes per folder and skips read-only seats", () => {
  const threadId = ThreadId.make("thread_coalesced_refresh");
  const scopeId = CheckpointScopeId.make("scope_coalesced_refresh");
  const release = Deferred.makeUnsafe<void>();
  const started = Deferred.makeUnsafe<void>();
  const refreshed: Array<RunId> = [];
  const settled = Deferred.makeUnsafe<void>();
  const refresh: (typeof RunFinalization.RunFinalizationObserver)["Service"]["refresh"] = ({
    runId,
  }) =>
    Effect.gen(function* () {
      refreshed.push(runId);
      if (refreshed.length > 1) return yield* Deferred.succeed(settled, undefined);
      yield* Deferred.succeed(started, undefined);
      yield* Deferred.await(release);
    });
  const run = (index: number) => RunId.make(`run_coalesced_${index}`);
  return Effect.gen(function* () {
    const service = yield* RunFinalization.RunFinalizationService;
    // Fifty seats finish in one folder while the first refresh is still running.
    yield* service.finalize({ threadId, runId: run(0), scopeId });
    yield* Deferred.await(started);
    for (let index = 1; index < 50; index++) {
      yield* service.finalize({ threadId, runId: run(index), scopeId });
    }
    assert.deepEqual(refreshed, [run(0)]);
    yield* Deferred.succeed(release, undefined);
    yield* Deferred.await(settled);
    assert.deepEqual(refreshed, [run(0), run(49)]);
  }).pipe(Effect.provide(finalizationLayer(threadId, scopeId, run(0), refresh)));
});

it.effect("never refreshes the workspace after a read-only run", () => {
  const threadId = ThreadId.make("thread_read_only_refresh");
  const runId = RunId.make("run_read_only_refresh");
  const scopeId = CheckpointScopeId.make("scope_read_only_refresh");
  const captured: Array<string> = [];
  const layer = finalizationLayer(
    threadId,
    scopeId,
    runId,
    () => Effect.sync(() => captured.push("refresh")),
    "read_only",
  );
  return Effect.gen(function* () {
    const service = yield* RunFinalization.RunFinalizationService;
    yield* service.finalize({ threadId, runId, scopeId });
    assert.deepEqual(captured, []);
  }).pipe(Effect.provide(layer));
});

it.effect("skips a read-only run's checkpoint without hiding overlap between its writers", () => {
  const summaries: TurnCheckpointSummary[] = [];
  const captured: string[] = [];
  return Effect.gen(function* () {
    const checkpoints = yield* TurnCheckpoint.TurnCheckpointService;
    const sql = yield* SqlClient.SqlClient;
    const reader = {
      ...checkpointInput,
      threadId: ThreadId.make("reader"),
      runId: RunId.make("reader-run"),
      workspaceAccess: "read_only" as const,
    };
    const writer = {
      ...checkpointInput,
      threadId: ThreadId.make("writer"),
      runId: RunId.make("writer-run"),
    };
    const insertRun = (input: { readonly threadId: ThreadId; readonly runId: RunId }) => sql`
      INSERT INTO orchestration_v2_projection_runs
        (run_id, thread_id, ordinal, provider, provider_instance_id, status, requested_at, payload_json)
      VALUES (${input.runId}, ${input.threadId}, 1, 'codex', 'codex', 'running', '2026-01-01', '{}')
    `;
    yield* insertRun(checkpointInput);
    yield* checkpoints.before(checkpointInput);
    yield* checkpoints.providerRequested(checkpointInput);
    yield* insertRun(reader);
    yield* checkpoints.before(reader);
    yield* checkpoints.providerRequested(reader);
    assert.deepEqual(captured, ["/repo"]);
    assert.isUndefined((yield* checkpoints.pending(checkpointInput))?.sharedCheckoutOverlap);
    assert.deepEqual(yield* checkpoints.pending(reader), {
      state: "pending",
      repositoryCount: 0,
      changedRepositoryCount: 0,
    });

    // A second writer in the same checkout is still reported against the first.
    yield* insertRun(writer);
    yield* checkpoints.before(writer);
    assert.isTrue((yield* checkpoints.pending(checkpointInput))?.sharedCheckoutOverlap);

    yield* checkpoints.after(reader);
    assert.deepEqual(summaries, [
      {
        state: "unavailable",
        repositoryCount: 0,
        changedRepositoryCount: 0,
        reasonCode: "skipped_read_only",
      },
    ]);
    assert.deepEqual(captured, ["/repo", "/repo"]);
  }).pipe(
    Effect.provide(
      checkpointFixture(({ repository }) => {
        captured.push(repository.cwd);
        return Effect.succeed(snapshot("a"));
      }, summaries),
    ),
  );
});
