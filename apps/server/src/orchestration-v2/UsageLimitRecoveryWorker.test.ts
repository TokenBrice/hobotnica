import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ServerCommand,
  type ServerProvider,
} from "@hobotnica/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import * as UsageLimitRecoveryWorker from "./UsageLimitRecoveryWorker.ts";
import { limitRecoveryCommand } from "./UsageLimitRecoveryWorker.ts";

it.effect("idle sweeps skip SQL until the next wake time or a relevant event", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-07-01T09:00:00.000Z"));
    const startMs = Date.parse("2026-07-01T09:00:00.000Z");
    const queries = yield* Queue.unbounded<number>();
    const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
    const layer = UsageLimitRecoveryWorker.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getLimitRecoveryCandidates: () =>
              Clock.currentTimeMillis.pipe(
                Effect.flatMap((nowMs) => Queue.offer(queries, nowMs - startMs)),
                Effect.as([]),
              ),
            // One armed thread resets at 60s.
            getLimitRecoveryWakeAt: (now) =>
              Effect.succeed(
                DateTime.toEpochMillis(now) < startMs + 60_000 ? startMs + 60_000 : null,
              ),
          }),
          Layer.mock(ThreadManagement.ThreadManagementService)({}),
          Layer.mock(Orchestrator.OrchestratorV2)({
            streamReactorEvents: () => Stream.fromQueue(events),
          }),
          Layer.mock(ServerSettings.ServerSettingsService)({
            getSettings: Effect.succeed({
              ...DEFAULT_SERVER_SETTINGS,
              autoResumeLimitedThreads: true,
            }),
            streamChanges: Stream.never,
          }),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      assert.equal(yield* Queue.take(queries), 0);
      // Eleven idle ticks before the recorded wake time, then the wake tick itself.
      yield* TestClock.adjust("60 seconds");
      assert.equal(yield* Queue.take(queries), 60_000);
      yield* Queue.offer(events, {
        type: "turn-item.updated",
        payload: { type: "assistant_message" },
      } as never);
      yield* TestClock.adjust("30 seconds");
      yield* Queue.offer(events, { type: "run.updated", payload: { status: "failed" } } as never);
      yield* TestClock.adjust("5 seconds");
      // A streaming item at 90s does not wake it; the failed run does on the 95s tick.
      assert.equal(yield* Queue.take(queries), 95_000);
    }).pipe(Effect.provide(layer));
  }),
);

const HOUR_MS = 60 * 60 * 1000;
const nowMs = Date.parse("2026-10-19T12:00:00.000Z");

const failedThread = (failedAgoMs: number, resetAgoMs: number) => {
  const failedAt = DateTime.makeUnsafe(nowMs - failedAgoMs);
  const candidate: ProjectionStore.ProjectionLimitRecoveryCandidate = {
    id: ThreadId.make("thread:limited"),
    status: "failed",
    lastErrorClass: "usage_limit",
    usageLimitResetAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs - resetAgoMs)),
    latestRunId: RunId.make("run:limited"),
    latestRunCompletedAt: failedAt,
    updatedAt: failedAt,
    archivedAt: null,
    settledOverride: null,
    pendingRuntimeRequest: null,
    limitRecovery: null,
  };
  return candidate;
};

describe("limitRecoveryCommand arming", () => {
  it("does not freshly arm a failure whose reset passed days ago", () => {
    const thread = failedThread(5 * 24 * HOUR_MS, 4 * 24 * HOUR_MS);
    assert.isNull(limitRecoveryCommand(thread, true, nowMs));
  });

  it("still arms a failure whose reset only just passed", () => {
    const thread = failedThread(6 * HOUR_MS, HOUR_MS);
    const arm = limitRecoveryCommand(thread, true, nowMs);
    assert.equal(arm?.type, "thread.metadata.update");
  });

  it("arms a reset that is exactly 24 hours overdue", () => {
    const thread = failedThread(30 * HOUR_MS, 24 * HOUR_MS);
    const arm = limitRecoveryCommand(thread, true, nowMs);
    assert.equal(arm?.type, "thread.metadata.update");
  });

  it("does not arm a reset that is 24 hours and 1ms overdue", () => {
    const thread = failedThread(30 * HOUR_MS, 24 * HOUR_MS + 1);
    assert.isNull(limitRecoveryCommand(thread, true, nowMs));
  });

  describe("with a GLM zoneless reset read as UTC+8", () => {
    // 2026-12-07 03:01:03 at UTC+8 is the stored reset of a run that failed at 16:40 UTC.
    const resetAt = "2026-12-06T19:01:03.000Z";
    const limited = (completedAt: string) => ({
      ...failedThread(0, 0),
      id: ThreadId.make("thread:glm-limited"),
      latestRunId: RunId.make("run:glm-limited"),
      usageLimitResetAt: resetAt,
      latestRunCompletedAt: DateTime.makeUnsafe(completedAt),
      updatedAt: DateTime.makeUnsafe(completedAt),
    });

    it("arms and resumes a GLM zoneless reset read as UTC+8", () => {
      const candidate = limited("2026-12-06T16:40:00.000Z");
      const failedAtMs = Date.parse("2026-12-06T16:40:05.000Z");
      const arm = limitRecoveryCommand(candidate, true, failedAtMs);
      assert.equal(arm?.type, "thread.metadata.update");
      assert.deepEqual(arm?.type === "thread.metadata.update" ? arm.limitRecovery : null, {
        runId: candidate.latestRunId,
        resetAt,
        autoResume: true,
      });
      assert.isNull(limitRecoveryCommand(candidate, false, failedAtMs));
      const armed = {
        ...candidate,
        limitRecovery: {
          runId: candidate.latestRunId!,
          resetAt,
          autoResume: true,
          requestId: CommandId.make("arm:glm-zoneless"),
        },
      };
      assert.isNull(limitRecoveryCommand(armed, true, Date.parse("2026-12-06T19:01:02.999Z")));
      const resume = limitRecoveryCommand(armed, true, Date.parse(resetAt));
      assert.equal(resume?.type, "message.dispatch");
      assert.equal(
        resume?.type === "message.dispatch" ? resume.text : null,
        "Continue where you left off.",
      );
    });

    it("does not re-arm a continuation that fails again before an inferred reset", () => {
      // The continuation ran at the reset and failed with the same recorded reset, 7s after it.
      const again = limited("2026-12-06T19:01:10.000Z");
      assert.isNull(limitRecoveryCommand(again, true, Date.parse("2026-12-06T19:01:15.000Z")));
    });
  });

  it("resumes an armed thread that still carries a snooze from before snoozing was removed", () => {
    const source = failedThread(6 * HOUR_MS, HOUR_MS);
    const legacy = {
      ...source,
      limitRecovery: {
        runId: source.latestRunId!,
        resetAt: source.usageLimitResetAt!,
        autoResume: true,
        requestId: CommandId.make("arm:legacy-snooze"),
      },
      snoozedUntil: DateTime.makeUnsafe(nowMs + 24 * HOUR_MS),
      snoozedAt: DateTime.makeUnsafe(nowMs - 6 * HOUR_MS),
    };
    const resume = limitRecoveryCommand(legacy, true, nowMs);
    assert.equal(resume?.type, "message.dispatch");
  });
});

it.effect(
  "attempts reset-less switches on the five-second sweep and wakes after a quota update",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(nowMs);
      const snapshots = yield* Queue.unbounded<readonly ServerProvider[]>();
      const attempts = yield* Queue.unbounded<number>();
      const instanceId = ProviderInstanceId.make("codex");
      const target = { instanceId: ProviderInstanceId.make("backup"), model: "model" };
      const thread = {
        ...failedThread(1_000, -60_000),
        modelSelection: { instanceId, model: "model" },
        usageLimitResetAt: null,
        nextEligibleSwitchAt: nowMs + 30_000,
      };
      const layer = UsageLimitRecoveryWorker.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getLimitRecoveryCandidates: ({ autoSwitch }) => {
                assert.isTrue(autoSwitch);
                return Effect.succeed([thread]);
              },
              getLimitRecoveryWakeAt: (now) =>
                Effect.succeed(
                  DateTime.toEpochMillis(now) < thread.nextEligibleSwitchAt
                    ? thread.nextEligibleSwitchAt
                    : null,
                ),
            }),
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              streamChanges: Stream.fromQueue(snapshots),
            }),
            Layer.mock(Orchestrator.OrchestratorV2)({
              streamReactorEvents: () => Stream.never,
              autoSwitchLimitRecovery: (candidate) =>
                Clock.currentTimeMillis.pipe(
                  Effect.tap(() => Effect.sync(() => assert.isNull(candidate.usageLimitResetAt))),
                  Effect.flatMap((time) => Queue.offer(attempts, time - nowMs)),
                  Effect.as(false),
                ),
            }),
            Layer.mock(ThreadManagement.ThreadManagementService)({}),
            Layer.mock(ServerSettings.ServerSettingsService)({
              getSettings: Effect.succeed({
                ...DEFAULT_SERVER_SETTINGS,
                quotaFailoverMode: "same-driver",
                quotaFailoverChain: [target],
              }),
              streamChanges: Stream.never,
            }),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        yield* TestClock.adjust("25 seconds");
        assert.equal(yield* Queue.size(attempts), 0);
        yield* TestClock.adjust("5 seconds");
        assert.equal(yield* Queue.take(attempts), 30_000);
        yield* TestClock.adjust("5 seconds");
        assert.equal(yield* Queue.size(attempts), 0);
        yield* Queue.offer(snapshots, [
          {
            instanceId: target.instanceId,
            usageLimits: { checkedAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs)), windows: [] },
            auth: { status: "authenticated" },
            driver: ProviderDriverKind.make("codex"),
            status: "ready",
            enabled: true,
            installed: true,
            checkedAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs)),
            version: null,
            models: [],
            skills: [],
            slashCommands: [],
          },
        ]);
        yield* TestClock.adjust("5 seconds");
        assert.equal(yield* Queue.take(attempts), 40_000);
      }).pipe(Effect.provide(layer));
    }),
);

it.effect("delivers a due timer continuation during the switch cooldown", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(nowMs);
    const dispatches = yield* Queue.unbounded<OrchestrationV2ServerCommand>();
    const source = failedThread(60_000, -10_000);
    const resetAt = source.usageLimitResetAt!;
    const armed = {
      ...source,
      nextEligibleSwitchAt: nowMs + 30_000,
      limitRecovery: {
        runId: source.latestRunId!,
        resetAt,
        autoResume: true,
        requestId: CommandId.make("arm:spent"),
      },
    };
    let continued = false;
    const layer = UsageLimitRecoveryWorker.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getLimitRecoveryCandidates: () => Effect.sync(() => (continued ? [] : [armed])),
            getLimitRecoveryWakeAt: (now) =>
              Effect.succeed(
                DateTime.toEpochMillis(now) < Date.parse(resetAt)
                  ? Date.parse(resetAt)
                  : armed.nextEligibleSwitchAt,
              ),
          }),
          Layer.mock(Orchestrator.OrchestratorV2)({
            streamReactorEvents: () => Stream.never,
            autoSwitchLimitRecovery: () => Effect.die("Switch cooldown is still active"),
          }),
          Layer.mock(ThreadManagement.ThreadManagementService)({
            dispatch: (command) =>
              Effect.sync(() => {
                continued = true;
              }).pipe(
                Effect.andThen(Queue.offer(dispatches, command)),
                Effect.as({ sequence: 1, storedEvents: [] }),
              ),
          }),
          Layer.mock(ServerSettings.ServerSettingsService)({
            getSettings: Effect.succeed({
              ...DEFAULT_SERVER_SETTINGS,
              autoResumeLimitedThreads: true,
              quotaFailoverMode: "same-driver",
              quotaFailoverChain: [
                { instanceId: ProviderInstanceId.make("backup"), model: "model" },
              ],
            }),
            streamChanges: Stream.never,
          }),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      yield* TestClock.adjust("5 seconds");
      assert.equal(yield* Queue.size(dispatches), 0);
      yield* TestClock.adjust("5 seconds");
      const command = Option.getOrThrow(yield* Queue.poll(dispatches));
      assert.equal(yield* Clock.currentTimeMillis, nowMs + 10_000);
      assert(command.type === "message.dispatch");
      assert.equal(command.usageLimitContinuationOfRunId, armed.latestRunId);
      yield* TestClock.adjust("15 seconds");
      assert.equal(yield* Queue.size(dispatches), 0);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect(
  "backs off persistently refused auto-resumes, gives up visibly after 5 attempts, and lets due idle",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(nowMs);
      const source = failedThread(60_000, 10_000);
      const resetAt = source.usageLimitResetAt!;
      let limitRecovery: ProjectionStore.ProjectionLimitRecoveryCandidate["limitRecovery"] = {
        runId: source.latestRunId!,
        resetAt,
        autoResume: true,
        requestId: CommandId.make("arm:refused"),
      };
      const attemptTimes: Array<number> = [];
      const giveUps: Array<OrchestrationV2ServerCommand> = [];
      let candidateQueries = 0;
      const layer = UsageLimitRecoveryWorker.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getLimitRecoveryCandidates: () =>
                Effect.sync(() => {
                  candidateQueries += 1;
                  return [{ ...source, limitRecovery }];
                }),
              getLimitRecoveryWakeAt: () => Effect.succeed(null),
            }),
            Layer.mock(Orchestrator.OrchestratorV2)({
              streamReactorEvents: () => Stream.never,
            }),
            Layer.mock(ThreadManagement.ThreadManagementService)({
              dispatch: (command) =>
                Clock.currentTimeMillis.pipe(
                  Effect.flatMap((time) => {
                    if (command.type === "thread.metadata.update") {
                      giveUps.push(command);
                      limitRecovery = {
                        runId: command.limitRecovery!.runId,
                        resetAt: command.limitRecovery!.resetAt,
                        autoResume: command.limitRecovery!.autoResume,
                        requestId: command.commandId,
                      };
                      return Effect.succeed({ sequence: 1, storedEvents: [] });
                    }
                    attemptTimes.push(time - nowMs);
                    return Effect.fail("worktree cleanup pending" as never);
                  }),
                ),
            }),
            Layer.mock(ServerSettings.ServerSettingsService)({
              getSettings: Effect.succeed({
                ...DEFAULT_SERVER_SETTINGS,
                autoResumeLimitedThreads: true,
              }),
              streamChanges: Stream.never,
            }),
          ),
        ),
      );

      yield* Effect.gen(function* () {
        yield* TestClock.adjust("10 minutes");
        assert.deepEqual(attemptTimes, [0, 10_000, 30_000, 70_000, 150_000]);
        assert.equal(attemptTimes.length, UsageLimitRecoveryWorker.MAX_RECOVERY_ATTEMPTS);
        assert.equal(giveUps.length, 1);
        const giveUp = giveUps[0]!;
        assert.equal(giveUp.type, "thread.metadata.update");
        assert.deepEqual(giveUp.type === "thread.metadata.update" ? giveUp.limitRecovery : null, {
          runId: source.latestRunId,
          resetAt,
          autoResume: false,
        });
        // No polling after exhaustion: only the 5 attempt sweeps ran over 10 virtual minutes.
        assert.equal(candidateQueries, 5);
      }).pipe(Effect.provide(layer));
    }),
);

it.effect("recovers a transiently refused auto-resume once the cause clears", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(nowMs);
    const source = failedThread(60_000, 10_000);
    const resetAt = source.usageLimitResetAt!;
    const armed = {
      ...source,
      limitRecovery: {
        runId: source.latestRunId!,
        resetAt,
        autoResume: true,
        requestId: CommandId.make("arm:transient"),
      },
    };
    const attemptTimes: Array<number> = [];
    let resumed = false;
    const layer = UsageLimitRecoveryWorker.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getLimitRecoveryCandidates: () => Effect.sync(() => (resumed ? [] : [armed])),
            getLimitRecoveryWakeAt: () => Effect.succeed(null),
          }),
          Layer.mock(Orchestrator.OrchestratorV2)({
            streamReactorEvents: () => Stream.never,
          }),
          Layer.mock(ThreadManagement.ThreadManagementService)({
            dispatch: () =>
              Clock.currentTimeMillis.pipe(
                Effect.flatMap((time) => {
                  attemptTimes.push(time - nowMs);
                  if (attemptTimes.length < 3) {
                    return Effect.fail("temporarily busy" as never);
                  }
                  resumed = true;
                  return Effect.succeed({ sequence: 1, storedEvents: [] });
                }),
              ),
          }),
          Layer.mock(ServerSettings.ServerSettingsService)({
            getSettings: Effect.succeed({
              ...DEFAULT_SERVER_SETTINGS,
              autoResumeLimitedThreads: true,
            }),
            streamChanges: Stream.never,
          }),
        ),
      ),
    );

    yield* Effect.gen(function* () {
      yield* TestClock.adjust("5 minutes");
      assert.isTrue(resumed);
      assert.deepEqual(attemptTimes, [0, 10_000, 30_000]);
    }).pipe(Effect.provide(layer));
  }),
);
