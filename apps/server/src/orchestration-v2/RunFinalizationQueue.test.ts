import { assert, it } from "@effect/vitest";
import {
  CheckpointScopeId,
  CommandId,
  GitCommandError,
  NodeId,
  RunId,
  ThreadId,
  type OrchestrationV2CheckpointScope,
} from "@hobotnica/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectEnrichment from "../project/ProjectEnrichmentService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as VcsStatusBroadcaster from "../vcs/VcsStatusBroadcaster.ts";
import * as WorkspaceEntries from "../workspace/WorkspaceEntries.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as ProjectionMaintenance from "./ProjectionMaintenance.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderSessions from "./ProviderSessionManager.ts";
import * as ProviderTurnControl from "./ProviderTurnControlService.ts";
import * as ProviderTurnStart from "./ProviderTurnStartService.ts";
import * as TurnCheckpoint from "./TurnCheckpointService.ts";
import * as RunFinalization from "./RunFinalizationService.ts";
import * as RuntimeRequests from "./RuntimeRequestService.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import * as ThreadTitles from "./ThreadTitleRegenerationService.ts";

const threadId = ThreadId.make("thread:finalization-queue");
const runId = RunId.make("run:finalization-queue");
const scopeId = CheckpointScopeId.make("scope:finalization-queue");
const rootScope: OrchestrationV2CheckpointScope = {
  id: scopeId,
  threadId,
  runId,
  nodeId: NodeId.make("node:finalization-queue"),
  parentScopeId: null,
  providerThreadId: null,
  kind: "root_run",
  ordinalWithinParent: 0,
  advancesAppRunCount: true,
  cwd: "/repo",
  createdAt: DateTime.makeUnsafe("2026-01-01T00:00:00.000Z"),
};
const finalizeEffect = {
  id: "effect:finalization-queue:finalize",
  commandId: CommandId.make("command:finalization-queue:finalize"),
  threadId,
  request: { type: "run.finalize" as const, runId, scopeId },
};
const startEffect = {
  id: "effect:finalization-queue:start",
  commandId: CommandId.make("command:finalization-queue:start"),
  threadId,
  request: { type: "provider-turn.start" as const, runId: RunId.make("run:next") },
};

const makeWorker = (
  calls: string[],
  loadScopes: Effect.Effect<void, ProjectionStore.ProjectionStoreV2Error>,
  exhaust = false,
) => {
  const projections = Layer.mock(ProjectionStore.ProjectionStoreV2)({
    getThreadRecords: () =>
      Effect.sync(() => calls.push("finalize")).pipe(
        Effect.andThen(loadScopes),
        Effect.as({ checkpointScopes: [rootScope], runs: [] } as never),
      ),
    getThreadShell: () => Effect.succeed(null),
  });
  const observer = RunFinalization.layerObserver.pipe(
    Layer.provide(
      Layer.mergeAll(
        projections,
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(ProjectEnrichment.ProjectEnrichmentService)({}),
        Layer.mock(WorkspaceEntries.WorkspaceEntries)({ refresh: () => Effect.void }),
        Layer.mock(PullRequestService.PullRequestService)({ refreshAfterTurn: () => Effect.void }),
        Layer.mock(VcsStatusBroadcaster.VcsStatusBroadcaster)({
          refreshLocalStatus: () =>
            Effect.gen(function* () {
              calls.push("refresh");
              return yield* new GitCommandError({
                operation: "statusDetailsLocal",
                command: "git",
                cwd: "/repo",
                detail: "VCS process timed out after 30000ms",
              });
            }),
        }),
      ),
    ),
  );
  const finalization = RunFinalization.layer.pipe(
    Layer.provide(Layer.mergeAll(projections, observer)),
  );
  const executor = EffectWorker.layerExecutor.pipe(
    Layer.provide(
      Layer.mergeAll(
        finalization,
        Layer.mock(ProviderSessions.ProviderSessionManagerV2)({}),
        Layer.mock(ProviderTurnControl.ProviderTurnControlServiceV2)({}),
        Layer.mock(RuntimeRequests.RuntimeRequestServiceV2)({}),
        Layer.mock(ThreadTitles.ThreadTitleRegenerationService)({}),
        Layer.mock(ThreadManagement.ThreadManagementService)({
          recoverDelegatedTask: () =>
            exhaust
              ? Effect.sync(() => {
                  calls.push("offer");
                })
              : Effect.void,
        }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({}),
        Layer.mock(ProjectionMaintenance.ProjectionMaintenanceV2)({}),
        ServerSettings.layerTest(),
        Layer.mock(ProviderTurnStart.ProviderTurnStartServiceV2)({
          start: () => Effect.sync(() => calls.push("start")).pipe(Effect.asVoid),
        }),
      ),
    ),
  );
  const executorLayer = exhaust
    ? executor.pipe(
        Layer.provide(
          Layer.mock(TurnCheckpoint.TurnCheckpointService)({
            after: () => Effect.void,
            giveUp: () =>
              Effect.sync(() => {
                calls.push("unavailable");
              }),
          }),
        ),
      )
    : executor;
  const outbox = EffectOutbox.layer.pipe(Layer.provide(SqlitePersistence.layerMemory));
  return Layer.fresh(
    EffectWorker.layerWithOptions(exhaust ? { maxAttempts: 1 } : {}).pipe(
      Layer.provideMerge(Layer.merge(executorLayer, outbox)),
    ),
  );
};

it.effect.each([
  ["starts the next turn after a post-finalization Git status failure", false],
  ["keeps the next turn queued when run finalization fails", true],
] as const)("%s", ([, finalizeFails]) => {
  const calls: string[] = [];
  const storageFailure = Effect.fail(
    new ProjectionStore.ProjectionStoreReadError({
      threadId,
      cause: "projection storage unavailable",
    }),
  );
  return Effect.gen(function* () {
    const queue = yield* EffectOutbox.EffectOutboxV2;
    const effectWorker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    yield* queue.enqueue([finalizeEffect, startEffect]);

    assert.equal(yield* effectWorker.drain(3), finalizeFails ? 1 : 3);
    const finalized = Option.getOrThrow(yield* queue.get("effect:finalization-queue:finalize"));
    const started = Option.getOrThrow(yield* queue.get("effect:finalization-queue:start"));
    assert.equal(finalized.status, finalizeFails ? "pending" : "succeeded");
    assert.equal(finalized.attemptCount, 1);
    assert.equal(started.status, finalizeFails ? "pending" : "succeeded");
    assert.equal(started.attemptCount, finalizeFails ? 0 : 1);
    assert.deepEqual(calls, finalizeFails ? ["finalize"] : ["finalize", "refresh", "start"]);
    if (finalizeFails) assert.include(finalized.lastError ?? "", "projection storage unavailable");
    else assert.equal(finalized.lastError, null);
  }).pipe(Effect.provide(makeWorker(calls, finalizeFails ? storageFailure : Effect.void)));
});

// A run completes before its finalization effect drains, so the next turn's start is enqueued while finalize runs.
it.effect("keeps a next turn started during finalization behind that finalization", () => {
  const calls: string[] = [];
  return Effect.gen(function* () {
    const finalizeStarted = yield* Deferred.make<void>();
    const releaseFinalize = yield* Deferred.make<void>();
    const loadScopes = Deferred.succeed(finalizeStarted, undefined).pipe(
      Effect.andThen(Deferred.await(releaseFinalize)),
    );
    return yield* Effect.gen(function* () {
      const queue = yield* EffectOutbox.EffectOutboxV2;
      const effectWorker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      yield* queue.enqueue([finalizeEffect]);
      const draining = yield* Effect.forkChild(effectWorker.drain(3));
      yield* Deferred.await(finalizeStarted);

      yield* queue.enqueue([startEffect]);
      assert.isTrue(Option.isNone(yield* queue.claimNext({ workerId: "second-slot" })));
      assert.deepEqual(calls, ["finalize"]);

      yield* Deferred.succeed(releaseFinalize, undefined);
      assert.equal(yield* Fiber.join(draining), 3);
      assert.deepEqual(calls, ["finalize", "refresh", "start"]);
    }).pipe(Effect.provide(makeWorker(calls, loadScopes)));
  });
});

it.effect(
  "marks the checkpoint unavailable and re-offers work on finalizer retry exhaustion",
  () => {
    const calls: string[] = [];
    const failure = Effect.fail(
      new ProjectionStore.ProjectionStoreReadError({
        threadId,
        cause: "projection storage unavailable",
      }),
    );
    return Effect.gen(function* () {
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      yield* outbox.enqueue([finalizeEffect, startEffect]);
      assert.equal(yield* worker.drain(3), 3);
      assert.deepEqual(calls, ["finalize", "unavailable", "offer", "start"]);
      assert.equal(Option.getOrThrow(yield* outbox.get(finalizeEffect.id)).status, "failed");
    }).pipe(Effect.provide(makeWorker(calls, failure, true)));
  },
);
