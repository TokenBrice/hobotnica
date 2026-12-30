import { assert, describe, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  type OrchestrationV2Run,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
  RunId,
  ThreadId,
} from "@hobotnica/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as EventSink from "../EventSink.ts";
import {
  makeThread,
  modelSelection,
  providerInstanceId,
  threadCreatedEvent,
} from "../FoundationPersistence.testkit.ts";
import * as Orchestrator from "../Orchestrator.ts";
import { OrchestratorProjectionError } from "../orchestrator/errors.ts";
import { emptyProjection } from "../ProjectionStore.ts";
import { events, runFixture } from "./OrchestrationBuilders.ts";
import {
  type OrchestratorV2ScenarioStep,
  runOrchestratorV2Scenario,
} from "./OrchestratorScenario.ts";
import { waitForIdle } from "./ProviderSwitch.integration.testkit.ts";
import { threadShellFromProjection } from "./threadShellOracle.ts";

const threadId = ThreadId.make("thread:orchestrator-scenario");
const now = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
const created = threadCreatedEvent({
  id: "event:orchestrator-scenario:thread",
  thread: makeThread(threadId, now),
  now,
});
if (created.type !== "thread.created") throw new Error("Expected a thread.created event");
const threadProjection = emptyProjection(created);

const runWith = (status: OrchestrationV2Run["status"]) =>
  runFixture({
    id: RunId.make("run:orchestrator-scenario"),
    threadId,
    modelSelection,
    userMessageId: MessageId.make("message:orchestrator-scenario"),
    status,
    requestedAt: now,
  });
const projectionWith = (status: OrchestrationV2Run["status"]): OrchestrationV2ThreadProjection => ({
  ...threadProjection,
  runs: [runWith(status)],
});
const runUpdated = (
  sequence: number,
  status: OrchestrationV2Run["status"],
): OrchestrationV2StoredEvent => ({
  sequence,
  commandId: null,
  event: events.runUpdated({
    id: EventId.make(`event:orchestrator-scenario:${sequence}`),
    providerInstanceId,
    occurredAt: now,
    payload: runWith(status),
  }),
});

/** An orchestrator that serves one thread from fixed reads and a scripted event stream. */
const layerOrchestrator = (
  service: Pick<Orchestrator.OrchestratorV2["Service"], "streamStoredEvents"> &
    Partial<Orchestrator.OrchestratorV2["Service"]>,
) =>
  Layer.mock(Orchestrator.OrchestratorV2)({
    getThreadProjection: () => Effect.succeed(projectionWith("completed")),
    getThreadEventSequence: () => Effect.succeed(0),
    getShellSnapshot: () =>
      Effect.succeed({ schemaVersion: 1, snapshotSequence: 0, threads: [], archivedThreads: [] }),
    ...service,
  });

const runSteps = (...steps: ReadonlyArray<OrchestratorV2ScenarioStep>) =>
  runOrchestratorV2Scenario({
    name: "scripted",
    commands: [],
    steps,
    projectionThreadIds: [threadId],
  });

describe("runOrchestratorV2Scenario", () => {
  it.effect("reads the projection at most once per committed event while it waits", () => {
    const eventCount = 50;
    let status: OrchestrationV2Run["status"] = "running";
    let reads = 0;
    return Effect.gen(function* () {
      const result = yield* runSteps({ type: "await_thread_idle", threadId });
      assert.lengthOf(result.storedEvents, eventCount);
      // One read before the first commit and one for the result.
      assert.isAtMost(reads, eventCount + 2);
    }).pipe(
      Effect.provide(
        layerOrchestrator({
          getThreadProjection: () =>
            Effect.sync(() => {
              reads += 1;
              return projectionWith(status);
            }),
          getThreadEventSequence: () => Effect.succeed(eventCount),
          streamStoredEvents: Stream.range(1, eventCount).pipe(
            Stream.mapEffect((sequence) =>
              Effect.yieldNow.pipe(
                Effect.map(() => {
                  if (sequence === eventCount) status = "completed";
                  return runUpdated(sequence, status);
                }),
              ),
            ),
            Stream.concat(Stream.never),
          ),
        }),
      ),
    );
  });

  it.effect("waits for committed events the stream has not delivered yet", () =>
    Effect.gen(function* () {
      const committedRead = yield* Deferred.make<void>();
      const deliverLast = yield* Deferred.make<void>();
      const scenario = yield* runSteps().pipe(
        Effect.provide(
          layerOrchestrator({
            getThreadEventSequence: () =>
              Deferred.succeed(committedRead, undefined).pipe(Effect.as(2)),
            streamStoredEvents: Stream.concat(
              Stream.succeed(runUpdated(1, "running")),
              Stream.fromEffect(
                Deferred.await(deliverLast).pipe(Effect.as(runUpdated(2, "completed"))),
              ),
            ).pipe(Stream.concat(Stream.never)),
          }),
        ),
        Effect.forkScoped,
      );
      yield* Deferred.await(committedRead);
      yield* Effect.yieldNow;
      assert.isUndefined(scenario.pollUnsafe());
      yield* Deferred.succeed(deliverLast, undefined);
      const result = yield* Fiber.join(scenario);
      assert.deepEqual(
        result.storedEvents.map(({ sequence }) => sequence),
        [1, 2],
      );
    }),
  );

  it.effect("surfaces an event stream failure instead of returning the events before it", () => {
    const lost = new OrchestratorProjectionError({ threadId, cause: "stream lost" });
    return Effect.gen(function* () {
      assert.strictEqual(yield* Effect.flip(runSteps()), lost);
    }).pipe(
      Effect.provide(
        layerOrchestrator({
          getThreadEventSequence: () => Effect.succeed(2),
          streamStoredEvents: Stream.concat(
            Stream.succeed(runUpdated(1, "running")),
            Stream.fail(lost),
          ),
        }),
      ),
    );
  });

  it.effect("does not take a missing thread for one without background work", () => {
    let shell: OrchestrationV2ThreadShell | null = null;
    let reads = 0;
    return Effect.gen(function* () {
      yield* runSteps({ type: "await_no_background_work", threadId });
      assert.isAbove(reads, 1);
      assert.isNotNull(shell);
    }).pipe(
      Effect.provide(
        layerOrchestrator({
          getThreadShell: () =>
            Effect.sync(() => {
              reads += 1;
              return shell;
            }),
          streamStoredEvents: Stream.fromEffect(
            // Hold the commit until the wait has read the missing shell.
            Effect.yieldNow.pipe(
              Effect.repeat({ until: () => reads > 0 }),
              Effect.map(() => {
                shell = threadShellFromProjection(projectionWith("completed"));
                return runUpdated(1, "completed");
              }),
            ),
          ).pipe(Stream.concat(Stream.never)),
        }),
      ),
    );
  });

  it.effect("fails the background work wait when the thread never appears", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(runSteps({ type: "await_no_background_work", threadId }));
      assert.include(error.message, "stored_event_stream_ended");
    }).pipe(
      Effect.provide(
        layerOrchestrator({
          getThreadShell: () => Effect.succeed(null),
          streamStoredEvents: Stream.succeed(runUpdated(1, "completed")),
        }),
      ),
    ),
  );
});

describe("waitForIdle", () => {
  it.effect("waits for a run that is still preparing", () => {
    let status: OrchestrationV2Run["status"] = "preparing";
    const observed: Array<OrchestrationV2Run["status"]> = [];
    return Effect.gen(function* () {
      const idle = yield* waitForIdle(threadId);
      assert.deepEqual(
        idle.runs.map((run) => run.status),
        ["completed"],
      );
      assert.deepEqual(observed, ["preparing", "running", "completed"]);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.mock(Orchestrator.OrchestratorV2)({
            getThreadProjection: () =>
              Effect.sync(() => {
                observed.push(status);
                return projectionWith(status);
              }),
          }),
          Layer.mock(EventSink.EventSinkV2)({
            latestSequence: () => Effect.succeed(0),
            stream: () =>
              Stream.make("running" as const, "completed" as const).pipe(
                Stream.rechunk(1),
                Stream.mapEffect((next, index) =>
                  Effect.sync(() => {
                    status = next;
                    return runUpdated(index + 1, next);
                  }),
                ),
              ),
          }),
        ),
      ),
    );
  });
});
