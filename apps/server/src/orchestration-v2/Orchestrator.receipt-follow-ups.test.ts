import { afterAll, assert, it } from "@effect/vitest";
import { CommandId } from "@hobotnica/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as Orchestrator from "./Orchestrator.ts";
import {
  capRun,
  database,
  delegatedChild,
  layerOver,
  lifecycleOracle,
  makeReadFault,
  pauseNotices,
  runsOf,
  seed,
  taskOfChild,
} from "./WaveCoordinator.testkit.ts";

afterAll(lifecycleOracle.assertLegal);

it.effect("a replayed receipt cancels the stale task wake its first dispatch left behind", () => {
  const fault = makeReadFault();
  return Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const parent = yield* seed("replayed-follow-up");
    const child = yield* delegatedChild(parent, "replayed", 0, "always");
    const source = yield* capRun(child, "Partial result");
    const task = yield* taskOfChild(parent.threadId, child);
    const [notice] = yield* pauseNotices(parent.threadId, task.id);
    const wakeStatus = Effect.map(
      runsOf(parent.threadId),
      (runs) => runs.find((run) => run.userMessageId === notice!.id)?.status,
    );
    assert.equal(yield* wakeStatus, "queued");

    const observe = {
      type: "delegated_task.wake-policy" as const,
      commandId: CommandId.make("command:replayed-follow-up:observe"),
      parentThreadId: parent.threadId,
      taskId: task.id,
      completionWake: "always" as const,
      observedPauseRunId: source.id,
    };
    // The first read after the commit lists the parent's runs to offer their deliveries.
    fault.arm(
      ([threadId, fields, filter]) =>
        threadId === parent.threadId &&
        fields.length === 1 &&
        fields[0] === "runs" &&
        filter === undefined,
    );
    yield* orchestrator.dispatch(observe).pipe(Effect.flip);
    assert.equal(fault.fired, 1);
    assert.equal(
      (yield* taskOfChild(parent.threadId, child)).observedPauseRunId,
      source.id,
      "the command itself committed",
    );
    assert.equal(yield* wakeStatus, "queued");

    assert.isTrue((yield* orchestrator.dispatch(observe)).replayed);
    assert.equal(yield* wakeStatus, "cancelled");

    const settled = yield* runsOf(parent.threadId);
    assert.isTrue((yield* orchestrator.dispatch(observe)).replayed);
    assert.deepEqual(yield* runsOf(parent.threadId), settled);
    assert.lengthOf(yield* pauseNotices(parent.threadId, task.id), 1);
  }).pipe(
    Effect.provide(
      layerOver(fault.runtime("replayed-follow-up")).pipe(Layer.provideMerge(database)),
    ),
  );
});
