import type {
  OrchestrationV2Command,
  OrchestrationV2DomainEvent,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2Run,
  OrchestrationV2ThreadShellSnapshot,
  OrchestrationV2StoredEvent,
  OrchestrationV2ThreadProjection,
  OrchestrationV2TurnItem,
  ProviderApprovalDecision,
  ProviderUserInputAnswers,
  CommandId,
  ThreadId,
  TurnItemId,
} from "@hobotnica/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";

import * as Orchestrator from "../Orchestrator.ts";
import type { RecordedCommandOutput } from "./CommandOutputRecorder.ts";
import type { ProviderReplayGate } from "@hobotnica/provider-testing/replayGate";

export type OrchestratorV2ScenarioStep =
  | {
      readonly type: "dispatch";
      readonly command: OrchestrationV2Command;
      readonly await?: boolean;
      readonly key?: string;
    }
  | {
      readonly type: "advance_clock";
      readonly duration: Duration.Input;
      /** Wait until the jump idle-releases this thread's provider session. */
      readonly awaitProviderSessionRelease?: ThreadId;
    }
  | {
      readonly type: "await";
      readonly key: string;
    }
  | {
      readonly type: "await_all";
    }
  | {
      readonly type: "await_thread_idle";
      readonly threadId: ThreadId;
    }
  | {
      readonly type: "await_no_background_work";
      readonly threadId: ThreadId;
    }
  | {
      readonly type: "await_run_steerable";
      readonly threadId: ThreadId;
      readonly runId: OrchestrationV2Run["id"];
    }
  | {
      readonly type: "await_run_status";
      readonly threadId: ThreadId;
      readonly runId: OrchestrationV2Run["id"];
      readonly status: OrchestrationV2Run["status"];
    }
  | {
      readonly type: "finish_held_run";
      readonly threadId: ThreadId;
      readonly runId: OrchestrationV2Run["id"];
      readonly status: OrchestrationV2Run["status"];
    }
  | {
      readonly type: "await_run_turn_item";
      readonly threadId: ThreadId;
      readonly runId: OrchestrationV2Run["id"];
      readonly itemType: OrchestrationV2TurnItem["type"];
      /** Wait until the item also has this status. */
      readonly itemStatus?: OrchestrationV2TurnItem["status"];
      /** Look in the threads of the run's provider subagents instead of the run itself. */
      readonly inSubagentThreads?: boolean;
      /** Also require the matching item's text to contain this substring. */
      readonly textIncludes?: string;
    }
  | {
      readonly type: "release_replay_gate_after_waiting";
      readonly label: string;
      readonly threadId: ThreadId;
      readonly runId: OrchestrationV2Run["id"];
    }
  | {
      readonly type: "release_replay_gate";
      readonly label: string;
    }
  | {
      readonly type: "capture_shell_snapshot";
      readonly key: string;
    }
  | {
      readonly type: "respond_to_next_runtime_request";
      readonly threadId: ThreadId;
      readonly commandId: CommandId;
      readonly decision?: ProviderApprovalDecision;
      readonly answers?: ProviderUserInputAnswers;
      readonly shellSnapshotKeyWhilePending?: string;
    };

export interface OrchestratorV2Scenario {
  readonly name: string;
  readonly commands: ReadonlyArray<OrchestrationV2Command>;
  readonly steps?: ReadonlyArray<OrchestratorV2ScenarioStep>;
  readonly projectionThreadIds?: ReadonlyArray<ThreadId>;
}

export interface OrchestratorV2ScenarioResult {
  readonly storedEvents: ReadonlyArray<OrchestrationV2StoredEvent>;
  readonly domainEvents: ReadonlyArray<OrchestrationV2DomainEvent>;
  readonly projections: ReadonlyMap<ThreadId, OrchestrationV2ThreadProjection>;
  readonly shellSnapshot: OrchestrationV2ThreadShellSnapshot;
  readonly capturedShellSnapshots: ReadonlyMap<string, OrchestrationV2ThreadShellSnapshot>;
  /** Live output each command streamed (never persisted). Provider replays fill it in. */
  readonly commandOutput?: ReadonlyMap<TurnItemId, RecordedCommandOutput>;
}

export class OrchestratorV2ScenarioStepError extends Schema.TaggedError<OrchestratorV2ScenarioStepError>()(
  "OrchestratorV2ScenarioStepError",
  {
    scenario: Schema.String,
    step: Schema.String,
  },
) {
  override get message(): string {
    return `Invalid orchestrator scenario step ${this.step} in ${this.scenario}.`;
  }
}

function commandThreadIds(command: OrchestrationV2Command): ReadonlyArray<ThreadId> {
  switch (command.type) {
    case "thread.create":
    case "thread.stop":
    case "thread.delete":
    case "thread.settle":
    case "thread.auto-settle":
    case "thread.unsettle":
    case "thread.auto-settle.set":
    case "thread.active.reorder":
    case "thread.visit":
    case "thread.mark-unread":
    case "thread.worktree-cleanup.record":
    case "thread.metadata.update":
    case "thread.pull-request.link":
    case "thread.pull-request.unlink":
    case "thread.pull-request-link.sync":
    case "thread.issue.link":
    case "thread.issue.unlink":
    case "thread.pull-request.watch":
    case "thread.pull-request.sync":
    case "thread.title.regeneration.complete":
    case "thread.runtime-mode.set":
    case "thread.interaction-mode.set":
    case "thread.model-selection.set":
    case "provider-session.detach":
    case "message.dispatch":
    case "notification.delivery.accept":
    case "prepared-run.release":
    case "prepared-run.progress":
    case "prepared-run.fail":
    case "prepared-run.retry":
    case "subagent.stop":
    case "wave.stop":
    case "run.interrupt":
    case "queued-message.promote-to-steer":
    case "queued-run.start":
    case "queue.resume":
    case "queued-run.reorder":
    case "queued-run.cancel":
    case "queued-run.edit":
    case "runtime-request.respond":
    case "thread.user-input.dismiss":
    case "provider.switch":
    case "thread.delegatedTask.resume":
      return [command.threadId];
    case "delegated_task.request":
    case "delegated_task.wake-policy":
    case "delegated_task.completion-delivery.acknowledge":
    case "delegated_task.completion-delivery.dispose":
      return [command.parentThreadId];
    case "thread.fork":
      return [command.sourceThreadId, command.targetThreadId];
  }
}

function scenarioSteps(
  scenario: OrchestratorV2Scenario,
): ReadonlyArray<OrchestratorV2ScenarioStep> {
  return (
    scenario.steps ??
    scenario.commands.map((command) => ({
      type: "dispatch" as const,
      command,
      await: true,
    }))
  );
}

function scenarioCommands(scenario: OrchestratorV2Scenario): ReadonlyArray<OrchestrationV2Command> {
  return scenarioSteps(scenario).flatMap((step) =>
    step.type === "dispatch" ? [step.command] : [],
  );
}

// Adapters commit a question's request before its turn item, and an answer needs both.
const findPendingRuntimeRequest = (projection: OrchestrationV2ThreadProjection) =>
  projection.runtimeRequests.find(
    (request) =>
      request.status === "pending" &&
      (request.kind !== "user_input" ||
        projection.turnItems.some(
          (item) => item.type === "user_input_request" && item.requestId === request.id,
        )),
  );

const hasActiveRun = (projection: OrchestrationV2ThreadProjection) =>
  projection.runs.some((run) =>
    ["preparing", "queued", "starting", "running", "waiting"].includes(run.status),
  );

// A hung replay fails with the last observed state instead of the opaque project timeout.
const SCENARIO_WAIT_DEADLINE = Duration.seconds(60);

/** Bounds a wait on the live clock: the scenario's own clock only moves through `advance_clock`. */
const withinScenarioDeadline = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.raceFirst(
    Effect.asSome(effect),
    Effect.sleep(SCENARIO_WAIT_DEADLINE).pipe(TestClock.withLive, Effect.as(Option.none<A>())),
  );

function collectProjectionThreadIds(scenario: OrchestratorV2Scenario): ReadonlyArray<ThreadId> {
  if (scenario.projectionThreadIds) {
    return scenario.projectionThreadIds;
  }

  const ids = new Set<ThreadId>();
  for (const command of scenarioCommands(scenario)) {
    for (const threadId of commandThreadIds(command)) {
      ids.add(threadId);
    }
  }
  return Array.from(ids);
}

export function runOrchestratorV2Scenario(
  scenario: OrchestratorV2Scenario,
  options: {
    readonly replayGate?: ProviderReplayGate;
    /** Settles once the replay cannot emit another frame by itself. */
    readonly awaitInboundDrained?: () => Promise<void>;
  } = {},
): Effect.Effect<
  OrchestratorV2ScenarioResult,
  Orchestrator.OrchestratorV2Error | OrchestratorV2ScenarioStepError,
  Orchestrator.OrchestratorV2
> {
  return Effect.scoped(
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      // Owned by the collector, in commit order: the stream replays the log, then follows it live.
      const observedStoredEvents: Array<OrchestrationV2StoredEvent> = [];
      // Waiters only need to know that something committed, so a burst wakes them once.
      const commits = yield* PubSub.sliding<void>(1);
      const collector = yield* orchestrator.streamStoredEvents.pipe(
        Stream.runForEach((stored) =>
          Effect.suspend(() => {
            observedStoredEvents.push(stored);
            return PubSub.publish(commits, undefined);
          }),
        ),
        Effect.andThen(
          new OrchestratorV2ScenarioStepError({
            scenario: scenario.name,
            step: "stored_event_stream_ended",
          }),
        ),
        Effect.forkScoped,
      );
      const replayGate = options.replayGate;
      // No scenario arms this many finishes, so the wait settles only when the replay fails.
      const replayFailed =
        replayGate === undefined
          ? Effect.never
          : Effect.promise(() => replayGate.waitForFinishArmed(Number.POSITIVE_INFINITY)).pipe(
              Effect.andThen(Effect.never),
            );
      /** Fails a wait as soon as the event stream or the replay can no longer satisfy it. */
      const orScenarioFailure = <A, E>(wait: Effect.Effect<A, E>) =>
        Effect.raceAllFirst([wait, Fiber.join(collector), replayFailed]);
      const backgroundDispatches = new Map<
        string,
        Fiber.Fiber<void, Orchestrator.OrchestratorV2Error>
      >();
      const capturedShellSnapshots = new Map<string, OrchestrationV2ThreadShellSnapshot>();
      let anonymousBackgroundDispatchIndex = 0;

      const awaitDispatch = Effect.fn("awaitDispatch")(function* (key: string) {
        const fiber = backgroundDispatches.get(key);
        if (!fiber) {
          return yield* new OrchestratorV2ScenarioStepError({
            scenario: scenario.name,
            step: `await:${key}`,
          });
        }
        yield* Fiber.join(fiber);
        backgroundDispatches.delete(key);
      });

      /** Reads once, then again after each commit the collector observes, until `match` accepts. */
      const waitForCondition = <Value, Matched>(
        read: Effect.Effect<Value, Orchestrator.OrchestratorV2Error, never>,
        match: (value: Value) => Matched | undefined,
        step: (value: Value) => string,
      ): Effect.Effect<
        Matched,
        Orchestrator.OrchestratorV2Error | OrchestratorV2ScenarioStepError,
        never
      > =>
        Effect.gen(function* () {
          let last: Option.Option<Value> = Option.none();
          // Subscribed before the first read, so a commit during that read still wakes the wait.
          const wakeups = yield* PubSub.subscribe(commits);
          const matched = yield* Stream.concat(
            Stream.succeed(undefined),
            Stream.fromSubscription(wakeups),
          ).pipe(
            Stream.mapEffect(() => read),
            Stream.map((value) => {
              last = Option.some(value);
              return match(value);
            }),
            Stream.filter((candidate) => candidate !== undefined),
            Stream.runHead,
            withinScenarioDeadline,
            orScenarioFailure,
            Effect.map(Option.flatten),
          );
          if (Option.isSome(matched)) return matched.value;
          return yield* new OrchestratorV2ScenarioStepError({
            scenario: scenario.name,
            step: Option.match(last, { onNone: () => "first_read_pending", onSome: step }),
          });
        }).pipe(Effect.scoped);

      /** Waits until the collector has observed every event committed to `threadIds`. */
      const syncObservedEvents = Effect.fn("scenario.syncObservedEvents")(function* (
        threadIds: Iterable<ThreadId>,
      ) {
        const sequences = yield* Effect.forEach(threadIds, orchestrator.getThreadEventSequence);
        const committed = Math.max(0, ...sequences);
        yield* waitForCondition(
          Effect.sync(() => observedStoredEvents.at(-1)?.sequence ?? 0),
          (observed) => (observed >= committed ? true : undefined),
          (observed) => `sync_stored_events:committed=${committed}:observed=${observed}`,
        );
      });

      const waitForPendingRuntimeRequest = (
        threadId: ThreadId,
      ): Effect.Effect<
        OrchestrationV2RuntimeRequest,
        Orchestrator.OrchestratorV2Error | OrchestratorV2ScenarioStepError,
        never
      > =>
        waitForCondition(
          orchestrator.getThreadProjection(threadId).pipe(
            Effect.map((projection) => ({
              projection,
              request: findPendingRuntimeRequest(projection),
            })),
          ),
          ({ request }) => request,
          ({ projection }) => {
            const runState = projection.runs.map((run) => `${run.id}:${run.status}`).join(",");
            return `respond_to_next_runtime_request:${threadId}:runs=${runState}:providerTurns=${projection.providerTurns.length}`;
          },
        );

      const waitForThreadIdle = (threadId: ThreadId) =>
        waitForCondition(
          orchestrator.getThreadProjection(threadId),
          (projection) => (hasActiveRun(projection) ? undefined : true),
          (projection) => {
            const activeRuns = projection.runs
              .filter((run) =>
                ["preparing", "queued", "starting", "running", "waiting"].includes(run.status),
              )
              .map((run) => `${run.id}:${run.status}`)
              .join(",");
            const pendingRequests = projection.runtimeRequests
              .filter((request) => request.status === "pending")
              .map((request) => `${request.id}:${request.kind}`)
              .join(",");
            return `await_thread_idle:${threadId}:runs=${activeRuns}:requests=${pendingRequests}`;
          },
        );

      const waitForNoBackgroundWork = (threadId: ThreadId) =>
        waitForCondition(
          orchestrator.getThreadShell(threadId),
          // A thread that has no shell yet has not shown that its work settled.
          (shell) =>
            shell !== null && (shell.pendingBackgroundTasks ?? []).length === 0 ? true : undefined,
          (shell) =>
            `await_no_background_work:${threadId}:${shell === null ? "missing_thread_shell" : `pending=${(shell.pendingBackgroundTasks ?? []).map((task) => task.taskId).join(",")}`}`,
        );

      const waitForRunSteerable = (threadId: ThreadId, runId: OrchestrationV2Run["id"]) =>
        waitForCondition(
          orchestrator.getThreadProjection(threadId),
          (projection) => {
            const run = projection.runs.find((candidate) => candidate.id === runId);
            const providerTurn = projection.providerTurns.find(
              (candidate) =>
                run?.activeAttemptId !== null &&
                candidate.runAttemptId === run?.activeAttemptId &&
                candidate.status === "running",
            );
            return run?.status === "running" && providerTurn !== undefined ? true : undefined;
          },
          () => `await_run_steerable:${runId}`,
        );

      const waitForRunStatus = (
        threadId: ThreadId,
        runId: OrchestrationV2Run["id"],
        status: OrchestrationV2Run["status"],
      ) =>
        waitForCondition(
          orchestrator.getThreadProjection(threadId),
          (projection) =>
            projection.runs.find((candidate) => candidate.id === runId)?.status === status
              ? true
              : undefined,
          (projection) => {
            const run = projection.runs.find((candidate) => candidate.id === runId);
            return `await_run_status:${runId}:${status}:actual=${run?.status ?? "missing"}`;
          },
        );

      const waitForRunTurnItem = (
        threadId: ThreadId,
        runId: OrchestrationV2Run["id"],
        itemType: OrchestrationV2TurnItem["type"],
        itemStatus: OrchestrationV2TurnItem["status"] | undefined,
        inSubagentThreads: boolean,
        textIncludes?: string,
      ) =>
        waitForCondition(
          Effect.gen(function* () {
            const projection = yield* orchestrator.getThreadProjection(threadId);
            const matches = (item: OrchestrationV2TurnItem) =>
              item.type === itemType &&
              (itemStatus === undefined || item.status === itemStatus) &&
              (textIncludes === undefined ||
                ("text" in item &&
                  typeof item.text === "string" &&
                  item.text.includes(textIncludes)));
            if (!inSubagentThreads) {
              return projection.turnItems.some((item) => item.runId === runId && matches(item));
            }
            for (const subagent of projection.subagents) {
              if (subagent.runId !== runId || subagent.childThreadId === null) continue;
              const child = yield* orchestrator.getThreadProjection(subagent.childThreadId);
              if (child.turnItems.some(matches)) return true;
            }
            return false;
          }),
          (found) => (found ? true : undefined),
          () =>
            `await_run_turn_item:${runId}:${itemType}${itemStatus === undefined ? "" : `:${itemStatus}`}`,
        );

      const waitForProviderBackgroundTasksCleared = (
        threadId: ThreadId,
        providerThreadId: NonNullable<OrchestrationV2Run["providerThreadId"]>,
      ) =>
        waitForCondition(
          orchestrator.getThreadProjection(threadId),
          (projection) => {
            const providerThread = projection.providerThreads.find(
              (candidate) => candidate.id === providerThreadId,
            );
            const hasPendingTasks = (providerThread?.pendingBackgroundTasks?.length ?? 0) > 0;
            return !hasPendingTasks && providerThread?.status === "idle" ? true : undefined;
          },
          (projection) => {
            const providerState = projection.providerThreads
              .map(
                (candidate) =>
                  `${candidate.id}:${candidate.status}:pending=${candidate.pendingBackgroundTasks?.length ?? 0}`,
              )
              .join(",");
            return `await_provider_background_tasks_cleared:${threadId}:target=${providerThreadId}:providers=${providerState}`;
          },
        );

      const awaitReplayGate = Effect.fn("scenario.awaitReplayGate")(function* (
        step: string,
        label: string,
      ) {
        if (replayGate === undefined) {
          return yield* new OrchestratorV2ScenarioStepError({
            scenario: scenario.name,
            step: `${step}:${label}:not_configured`,
          });
        }
        const reached = yield* Effect.promise(() => replayGate.waitForReached(label)).pipe(
          withinScenarioDeadline,
          orScenarioFailure,
        );
        if (Option.isNone(reached)) {
          return yield* new OrchestratorV2ScenarioStepError({
            scenario: scenario.name,
            step: `${step}:${label}:reached=false`,
          });
        }
        return replayGate;
      });

      const releaseReplayGateAfterWaiting = Effect.fn("scenario.releaseReplayGateAfterWaiting")(
        function* (label: string, threadId: ThreadId, runId: OrchestrationV2Run["id"]) {
          const gate = yield* awaitReplayGate("release_replay_gate_after_waiting", label);
          const providerThreadId = yield* waitForCondition(
            orchestrator.getThreadProjection(threadId).pipe(
              Effect.map((projection) => {
                const run = projection.runs.find((candidate) => candidate.id === runId);
                const providerThread = projection.providerThreads.find(
                  (candidate) => candidate.id === run?.providerThreadId,
                );
                return {
                  run,
                  providerThread,
                  pendingTaskCount: providerThread?.pendingBackgroundTasks?.length ?? 0,
                };
              }),
            ),
            (snapshot) =>
              snapshot.run?.status === "completed" && snapshot.pendingTaskCount > 0
                ? snapshot.providerThread?.id
                : undefined,
            (snapshot) =>
              `release_replay_gate_after_waiting:${label}:reached=true:run=${snapshot.run?.status ?? "missing"}:providerThread=${snapshot.run?.providerThreadId ?? "missing"}:pending=${snapshot.pendingTaskCount}`,
          );
          gate.release(label);
          yield* waitForProviderBackgroundTasksCleared(threadId, providerThreadId);
        },
      );

      let consumedFinishReceipts = 0;
      const finishHeldRun = Effect.fn("scenario.finishHeldRun")(function* (
        step: Extract<OrchestratorV2ScenarioStep, { readonly type: "finish_held_run" }>,
      ) {
        if (replayGate === undefined) {
          return yield* new OrchestratorV2ScenarioStepError({
            scenario: scenario.name,
            step: `finish_held_run:${step.runId}:no_replay_gate`,
          });
        }
        while (true) {
          // Only the latest debounce receipt settles the run; late frames rearm it.
          const armed = yield* Effect.promise(() =>
            replayGate.waitForFinishArmed(consumedFinishReceipts),
          ).pipe(withinScenarioDeadline, orScenarioFailure);
          if (Option.isNone(armed)) {
            const projection = yield* orchestrator.getThreadProjection(step.threadId);
            const run = projection.runs.find((candidate) => candidate.id === step.runId);
            return yield* new OrchestratorV2ScenarioStepError({
              scenario: scenario.name,
              step: `finish_held_run:${step.runId}:${step.status}:actual=${run?.status ?? "missing"}:no_finish_armed`,
            });
          }
          consumedFinishReceipts = replayGate.finishArmedCount();
          yield* TestClock.adjust(armed.value);
          const settled = yield* Effect.raceFirst(
            waitForRunStatus(step.threadId, step.runId, step.status).pipe(Effect.as(true)),
            Effect.promise(() => replayGate.waitForFinishArmed(consumedFinishReceipts)).pipe(
              Effect.as(false),
            ),
          );
          if (settled) {
            consumedFinishReceipts = replayGate.finishArmedCount();
            return;
          }
        }
      });

      for (const step of scenarioSteps(scenario)) {
        switch (step.type) {
          case "dispatch": {
            if (step.await ?? true) {
              yield* orchestrator.dispatch(step.command);
              break;
            }

            anonymousBackgroundDispatchIndex += 1;
            const key = step.key ?? `dispatch:${anonymousBackgroundDispatchIndex}`;
            backgroundDispatches.set(
              key,
              yield* orchestrator.dispatch(step.command).pipe(Effect.asVoid, Effect.forkScoped),
            );
            break;
          }
          case "advance_clock": {
            if (step.awaitProviderSessionRelease === undefined) {
              yield* TestClock.adjust(step.duration);
              break;
            }
            // The release runs on a woken fiber; a dispatch before it commits cancels it.
            const threadId = step.awaitProviderSessionRelease;
            yield* syncObservedEvents([threadId]);
            const beforeAdvance = observedStoredEvents.length;
            yield* TestClock.adjust(step.duration);
            yield* waitForCondition(
              Effect.sync(() => observedStoredEvents.slice(beforeAdvance)),
              (observed) =>
                observed.some(
                  ({ event }) =>
                    event.type === "provider-session.updated" &&
                    event.threadId === threadId &&
                    event.payload.status === "stopped",
                )
                  ? true
                  : undefined,
              () => `advance_clock:${threadId}:no_provider_session_release`,
            );
            break;
          }
          case "await":
            yield* awaitDispatch(step.key);
            break;
          case "await_all":
            for (const key of Array.from(backgroundDispatches.keys())) {
              yield* awaitDispatch(key);
            }
            break;
          case "await_thread_idle":
            yield* waitForThreadIdle(step.threadId);
            break;
          case "await_no_background_work":
            yield* waitForNoBackgroundWork(step.threadId);
            break;
          case "await_run_steerable":
            yield* waitForRunSteerable(step.threadId, step.runId);
            break;
          case "await_run_status":
            yield* waitForRunStatus(step.threadId, step.runId, step.status);
            break;
          case "finish_held_run":
            yield* finishHeldRun(step);
            break;
          case "await_run_turn_item":
            yield* waitForRunTurnItem(
              step.threadId,
              step.runId,
              step.itemType,
              step.itemStatus,
              step.inSubagentThreads === true,
              step.textIncludes,
            );
            break;
          case "release_replay_gate_after_waiting":
            yield* releaseReplayGateAfterWaiting(step.label, step.threadId, step.runId);
            break;
          case "release_replay_gate":
            (yield* awaitReplayGate("release_replay_gate", step.label)).release(step.label);
            break;
          case "capture_shell_snapshot":
            capturedShellSnapshots.set(step.key, yield* orchestrator.getShellSnapshot());
            break;
          case "respond_to_next_runtime_request": {
            const request = yield* waitForPendingRuntimeRequest(step.threadId);
            if (step.shellSnapshotKeyWhilePending !== undefined) {
              capturedShellSnapshots.set(
                step.shellSnapshotKeyWhilePending,
                yield* orchestrator.getShellSnapshot(),
              );
            }
            yield* orchestrator.dispatch({
              type: "runtime-request.respond",
              commandId: step.commandId,
              threadId: step.threadId,
              requestId: request.id,
              ...(step.decision === undefined ? {} : { decision: step.decision }),
              ...(step.answers === undefined ? {} : { answers: step.answers }),
            });
            break;
          }
        }
      }

      for (const key of Array.from(backgroundDispatches.keys())) {
        yield* awaitDispatch(key);
      }
      if (options.awaitInboundDrained !== undefined) {
        const drained = yield* Effect.promise(options.awaitInboundDrained).pipe(
          withinScenarioDeadline,
          orScenarioFailure,
        );
        if (Option.isNone(drained)) {
          return yield* new OrchestratorV2ScenarioStepError({
            scenario: scenario.name,
            step: "await_replay_inbound_drained",
          });
        }
      }

      const shellSnapshot = yield* orchestrator.getShellSnapshot();
      const projectionThreadIds = new Set(collectProjectionThreadIds(scenario));
      for (const thread of shellSnapshot.threads) {
        projectionThreadIds.add(thread.id);
      }
      const projections = new Map<ThreadId, OrchestrationV2ThreadProjection>();
      for (const threadId of projectionThreadIds) {
        projections.set(threadId, yield* orchestrator.getThreadProjection(threadId));
      }

      yield* syncObservedEvents(projectionThreadIds);
      const storedEvents = [...observedStoredEvents];
      return {
        storedEvents,
        domainEvents: storedEvents.map((stored) => stored.event),
        projections,
        shellSnapshot,
        capturedShellSnapshots,
      };
    }),
  ).pipe(
    // Release held provider frames before shutdown so teardown cannot block on gates.
    Effect.ensuring(Effect.sync(() => options.replayGate?.releaseAll())),
  );
}
