import { assert, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  TurnItemId,
  type OrchestrationV2Run,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ScheduledTaskId,
  ThreadId,
} from "@hobotnica/contracts";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";
import * as ServerSettings from "../serverSettings.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as ProviderRuntimeRecoveryService from "./ProviderRuntimeRecoveryService.ts";
import * as ProjectionReplay from "./testkit/ProjectionReplay.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/codexIdentity.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import {
  commands,
  events as testEvents,
  subagentFixture,
  turnItemFixture,
} from "./testkit/OrchestrationBuilders.ts";

import {
  modelSelection,
  alternateInstanceId,
  driver,
  claudeInstanceId,
  antigravityInstanceId,
  seedProject,
  layerTest,
  makeLayerTest,
  makeTestProviderInstanceRegistry,
  testProviderInstances,
} from "./runtimeLayer.testHelpers.testkit.ts";

it.layer(layerTest)("OrchestrationV2LayerLive queue and settlement", (it) => {
  it.effect("persists rejected command receipts across retries", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const command = {
        type: "thread.delete" as const,
        commandId: CommandId.make("runtime-layer-rejected-command"),
        threadId: ThreadId.make("runtime-layer-missing-thread"),
      };

      const first = yield* orchestrator.dispatch(command).pipe(Effect.flip);
      const retry = yield* orchestrator.dispatch(command).pipe(Effect.flip);

      assert.equal(first._tag, "OrchestratorProjectionError");
      assert.equal(retry._tag, "OrchestratorCommandPreviouslyRejectedError");
    }),
  );

  it.effect(
    "admits restart continuations once and rejects a stale continuation behind newer work",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const threadId = ThreadId.make("runtime-layer-restart-continuation");
        yield* orchestrator.dispatch(
          commands.threadCreate({
            commandId: CommandId.make("restart-create"),
            threadId,
            projectId: ProjectId.make("restart-project"),
            title: "Restart",
            modelSelection,
            worktreePath: "/tmp/runtime-layer-restart",
          }),
        );
        yield* orchestrator.dispatch(
          commands.messageDispatch({
            commandId: CommandId.make("restart-user-message"),
            threadId,
            messageId: MessageId.make("restart-user-message"),
            text: "Original work",
            modelSelection,
          }),
        );
        const original = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
        const now = yield* DateTime.now;
        yield* eventSink.commitCommand({
          commandId: CommandId.make("restart-cancel"),
          threadId,
          commandType: "provider-runtime.reconcile",
          acceptedAt: now,
          events: [
            testEvents.runUpdated({
              id: "restart-cancel-event",
              threadId,
              runId: original.id,
              occurredAt: now,
              payload: { ...original, status: "cancelled", completedAt: now },
            }),
            testEvents.runCreated({
              id: "restart-cut-wake-event",
              threadId,
              runId: RunId.make("restart-cut-wake"),
              occurredAt: now,
              payload: {
                ...original,
                id: RunId.make("restart-cut-wake"),
                ordinal: 2,
                status: "cancelled",
                startedAt: null,
                completedAt: now,
              },
            }),
          ],
          effects: [],
        });
        const command = commands.messageDispatch({
          createdBy: "agent" as const,
          creationSource: "server" as const,
          commandId: CommandId.make("restart-automatic-message"),
          threadId,
          messageId: MessageId.make("restart-automatic-message"),
          text: "Continue where you left off.",
          notification: {
            source: { kind: "system" as const },
            outcome: "updated" as const,
            summary: "T3 Code restarted and resumed this turn",
            detail: "Continue where you left off.",
          },
          modelSelection,
          dispatchMode: { type: "start_immediately" as const },
          restartContinuationOfRunId: original.id,
        });
        yield* orchestrator.dispatch(command);
        yield* orchestrator.dispatch(command);
        const admitted = yield* orchestrator.getThreadProjection(threadId);
        assert.lengthOf(admitted.runs, 3);
        assert.equal(admitted.runs[2]?.restartContinuationOfRunId, original.id);
        const continuationItems = admitted.turnItems.filter(
          (item) => item.runId === admitted.runs[2]?.id,
        );
        assert.isFalse(continuationItems.some((item) => item.type === "user_message"));
        assert.deepInclude(
          continuationItems.flatMap((item) =>
            item.type === "notification" ? [[item.summary, item.detail]] : [],
          ),
          ["T3 Code restarted and resumed this turn", "Continue where you left off."],
        );
        yield* orchestrator.dispatch({
          ...command,
          commandId: CommandId.make("restart-stale-race"),
          messageId: MessageId.make("restart-stale-race"),
        });
        const raced = yield* orchestrator.getThreadProjection(threadId);
        assert.lengthOf(raced.runs, 3);
        assert.isFalse(raced.messages.some((message) => message.id === "restart-stale-race"));
      }),
  );

  it.effect.each([
    ["failed", "shell", false],
    ["completed", "shell", false],
    ["waiting", "shell", false],
    ["cancelled", "shell", false],
    ["completed", "watchdog-monitor", false],
    ["failed", "awaited-monitor", false],
    ["completed", "awaited-monitor", true],
    ["waiting", "awaited-monitor", true],
    ["cancelled", "awaited-monitor", true],
  ] as const)(
    "admits a restart continuation of a %s run that lost a %s: %s",
    ([status, kind, admitted]) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const threadId = ThreadId.make(`runtime-layer-restart-${status}-${kind}-source`);
        yield* orchestrator.dispatch(
          commands.threadCreate({
            commandId: CommandId.make(`restart-${status}-${kind}-create`),
            threadId,
            projectId: ProjectId.make("restart-project"),
            title: "Restart",
            modelSelection,
            worktreePath: "/tmp/runtime-layer-restart-failed",
          }),
        );
        yield* orchestrator.dispatch(
          commands.messageDispatch({
            commandId: CommandId.make(`restart-${status}-${kind}-user-message`),
            threadId,
            messageId: MessageId.make(`restart-${status}-${kind}-user-message`),
            text: "Original work",
            modelSelection,
          }),
        );
        const original = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
        const now = yield* DateTime.now;
        yield* eventSink.commitCommand({
          commandId: CommandId.make(`restart-${status}-${kind}-reconcile`),
          threadId,
          commandType: "provider-runtime.reconcile",
          acceptedAt: now,
          events: [
            testEvents.runUpdated({
              id: `restart-${status}-${kind}-run`,
              threadId,
              runId: original.id,
              occurredAt: now,
              payload: { ...original, status, completedAt: now },
            }),
            {
              id: EventId.make(`restart-${status}-${kind}-work`),
              type: "run.background-work-cancelled",
              threadId,
              runId: original.id,
              occurredAt: now,
              payload: {
                runId: original.id,
                restartCancelledBackgroundWork: [
                  kind === "shell"
                    ? { kind, label: "sleep 25" }
                    : {
                        kind: "monitor",
                        label: "sleep 25",
                        ...(kind === "awaited-monitor" ? { awaited: true as const } : {}),
                      },
                ],
              },
            },
          ],
          effects: [],
        });
        yield* orchestrator.dispatch(
          commands.messageDispatch({
            createdBy: "agent",
            creationSource: "server",
            commandId: CommandId.make(`restart-${status}-${kind}-continuation`),
            threadId,
            messageId: MessageId.make(`restart-${status}-${kind}-continuation`),
            text: "Note: the T3 server restarted.",
            modelSelection,
            restartContinuationOfRunId: original.id,
          }),
        );
        const projection = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(projection.runs[0]?.status, status);
        assert.deepEqual(
          projection.runs.slice(1).map((run) => run.restartContinuationOfRunId),
          admitted ? [original.id] : [],
        );
      }),
  );

  it.effect("rejects settling a thread while a run is active", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make("runtime-layer-active-settle-thread");

      yield* orchestrator.dispatch(
        commands.threadCreate({
          commandId: CommandId.make("runtime-layer-active-settle-create"),
          threadId,
          projectId: ProjectId.make("runtime-layer-active-settle-project"),
          title: "Active settle",
          modelSelection,
          worktreePath: "/tmp/runtime-layer-active-settle",
        }),
      );
      yield* orchestrator.dispatch({
        type: "thread.settle",
        commandId: CommandId.make("runtime-layer-active-settle-initial"),
        threadId,
      });
      yield* orchestrator.dispatch(
        commands.messageDispatch({
          commandId: CommandId.make("runtime-layer-active-settle-message"),
          threadId,
          messageId: MessageId.make("runtime-layer-active-settle-message"),
          text: "Keep this run active.",
          modelSelection,
        }),
      );

      const nonEmptyClaim = yield* orchestrator
        .dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make("runtime-layer-active-settle-empty-claim"),
          threadId,
          worktreePath: "/tmp/reassigned-after-message",
          expectedEmpty: true,
        })
        .pipe(Effect.flip);
      assert.instanceOf(nonEmptyClaim, Orchestrator.OrchestratorDispatchError);

      const error = yield* orchestrator
        .dispatch({
          type: "thread.settle",
          commandId: CommandId.make("runtime-layer-active-settle"),
          threadId,
        })
        .pipe(Effect.flip);

      assert.equal(error._tag, "OrchestratorDispatchError");
      assert.equal(error.cause, `Thread ${threadId} is still running. Stop it before settling.`);
      const projection = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(projection.runs[0]?.status, "starting");
      assert.isNull(projection.thread.settledOverride);
      assert.isNull(projection.thread.settledAt);
      assert.isNotNull(projection.thread.unsettledAt);
    }),
  );

  it.effect("keeps a linked environment's sender on started and queued messages", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make("runtime-layer-linked-sender-thread");
      const linkedSender = {
        environmentId: EnvironmentId.make("environment-linked"),
        threadId: ThreadId.make("linked-sending-agent"),
        title: "Linked sending agent",
      };
      yield* orchestrator.dispatch(
        commands.threadCreate({
          commandId: CommandId.make("runtime-layer-linked-sender-create"),
          threadId,
          projectId: ProjectId.make("runtime-layer-linked-sender-project"),
          title: "Linked sender",
          modelSelection,
          worktreePath: "/tmp/runtime-layer-linked-sender",
        }),
      );
      for (const [suffix, type] of [
        ["started", "start_immediately"],
        ["queued", "queue_after_active"],
      ] as const) {
        yield* orchestrator.dispatch(
          commands.messageDispatch({
            createdBy: "agent",
            creationSource: "mcp",
            linkedSender,
            commandId: CommandId.make(`runtime-layer-linked-sender-${suffix}`),
            threadId,
            messageId: MessageId.make(`runtime-layer-linked-sender-${suffix}`),
            text: `Linked ${suffix} message`,
            modelSelection,
            dispatchMode: { type },
          }),
        );
      }

      const projection = yield* orchestrator.getThreadProjection(threadId);
      for (const suffix of ["started", "queued"]) {
        const message = projection.messages.find(
          (candidate) => candidate.id === `runtime-layer-linked-sender-${suffix}`,
        );
        assert.deepStrictEqual(message?.linkedSender, linkedSender);
        assert.isUndefined(message?.senderThreadId);
      }
      const startedItem = projection.turnItems.find(
        (item) =>
          item.type === "user_message" && item.messageId === "runtime-layer-linked-sender-started",
      );
      assert.deepStrictEqual(
        startedItem?.type === "user_message" ? startedItem.linkedSender : undefined,
        linkedSender,
      );
    }),
  );

  it.effect("settles a thread its own agent settled once the turn completes", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const threadManagement = yield* ThreadManagementService.ThreadManagementService;
      const projectId = ProjectId.make("runtime-layer-settle-after-run-project");
      const threadId = ThreadId.make("runtime-layer-settle-after-run-thread");

      yield* orchestrator.dispatch(
        commands.threadCreate({
          commandId: CommandId.make("runtime-layer-settle-after-run-create"),
          threadId,
          projectId,
          title: "Settle after run",
          modelSelection,
          worktreePath: "/tmp/runtime-layer-settle-after-run",
        }),
      );
      yield* orchestrator.dispatch(
        commands.messageDispatch({
          commandId: CommandId.make("runtime-layer-settle-after-run-message"),
          threadId,
          messageId: MessageId.make("runtime-layer-settle-after-run-message"),
          text: "Fix it and then settle this thread.",
          modelSelection,
        }),
      );
      const run = (yield* orchestrator.getThreadProjection(threadId)).runs[0];
      if (run === undefined) return yield* Effect.die(new Error("Run missing."));

      const settled = yield* orchestrator
        .streamStoredEventsFrom({ threadId, afterSequence: 0, eventType: "thread.settled" })
        .pipe(Stream.runHead, Effect.forkChild);
      const result = yield* threadManagement.settleThread({
        threadId,
        commandId: CommandId.make("runtime-layer-settle-after-run-settle"),
        byOwnAgent: true,
      });
      assert.deepEqual(result, { settlesWhenTurnEnds: true });
      assert.isNull((yield* orchestrator.getThreadProjection(threadId)).thread.settledOverride);
      const now = yield* DateTime.now;
      yield* eventSink.write({
        commandId: CommandId.make("runtime-layer-settle-after-run-completed"),
        events: [
          testEvents.runUpdated({
            id: "runtime-layer-settle-after-run-completed",
            threadId,
            runId: run.id,
            occurredAt: now,
            payload: { ...run, status: "completed", startedAt: now, completedAt: now },
          }),
        ],
      });
      yield* Fiber.join(settled);

      const projection = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(projection.thread.settledOverride, "settled");
    }),
  );

  it.effect("keeps a pull request watch its agent started after asking to settle", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const threadManagement = yield* ThreadManagementService.ThreadManagementService;
      const projectId = ProjectId.make("runtime-layer-settle-then-watch-project");
      const threadId = ThreadId.make("runtime-layer-settle-then-watch-thread");

      yield* orchestrator.dispatch(
        commands.threadCreate({
          commandId: CommandId.make("runtime-layer-settle-then-watch-create"),
          threadId,
          projectId,
          title: "Settle then watch",
          modelSelection,
          worktreePath: "/tmp/runtime-layer-settle-then-watch",
        }),
      );
      yield* orchestrator.dispatch(
        commands.messageDispatch({
          commandId: CommandId.make("runtime-layer-settle-then-watch-message"),
          threadId,
          messageId: MessageId.make("runtime-layer-settle-then-watch-message"),
          text: "Settle this thread, then watch the pull request.",
          modelSelection,
        }),
      );
      const run = (yield* orchestrator.getThreadProjection(threadId)).runs[0];
      if (run === undefined) return yield* Effect.die(new Error("Run missing."));

      // The deferred settle `settleThread` forks for its own agent's active run.
      const settleRequest = yield* threadManagement
        .settleAfterRun({ projectId, threadId, runId: run.id })
        .pipe(Effect.forkChild);
      yield* orchestrator.dispatch({
        type: "thread.pull-request.watch",
        commandId: CommandId.make("runtime-layer-settle-then-watch-watch"),
        threadId,
        host: "github.com",
        repository: "pingdotgg/t3code",
        number: 7,
        watching: true,
        link: { url: "https://github.com/pingdotgg/t3code/pull/7", source: "agent" },
      });
      assert.isDefined((yield* orchestrator.getThreadShell(threadId))?.pullRequests?.[0]?.watch);

      const now = yield* DateTime.now;
      yield* eventSink.write({
        commandId: CommandId.make("runtime-layer-settle-then-watch-completed"),
        events: [
          testEvents.runUpdated({
            id: "runtime-layer-settle-then-watch-completed",
            threadId,
            runId: run.id,
            occurredAt: now,
            payload: { ...run, status: "completed", startedAt: now, completedAt: now },
          }),
        ],
      });
      yield* Fiber.join(settleRequest);

      const shell = yield* orchestrator.getThreadShell(threadId);
      assert.isDefined(shell?.pullRequests?.[0]?.watch);
      assert.isNull(shell?.settledOverride ?? null);
    }),
  );

  // Settling detaches the provider session, which ends work running inside it.
  it.effect.each([
    { name: "a native subagent", work: "subagent" as const, settles: false },
    {
      name: "a background command marked awaited",
      work: "awaited-command" as const,
      settles: false,
    },
    { name: "an unmarked background command", work: "command" as const, settles: true },
    { name: "a task delegated to another thread", work: "delegated" as const, settles: true },
  ])("settling a completed turn that left $name running settles: $settles", ({ work, settles }) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const threadId = ThreadId.make(`runtime-layer-settle-background-${work}`);

      yield* orchestrator.dispatch(
        commands.threadCreate({
          commandId: CommandId.make(`${threadId}:create`),
          threadId,
          projectId: ProjectId.make(`${threadId}:project`),
          title: "Settle with background work",
          modelSelection,
          worktreePath: `/tmp/${threadId}`,
        }),
      );
      yield* orchestrator.dispatch(
        commands.messageDispatch({
          commandId: CommandId.make(`${threadId}:message`),
          threadId,
          messageId: MessageId.make(`${threadId}:message`),
          text: "Start the work in the background.",
          modelSelection,
        }),
      );
      const before = yield* orchestrator.getThreadProjection(threadId);
      const run = before.runs[0];
      const providerThread = before.providerThreads[0];
      if (run === undefined || providerThread === undefined) {
        return yield* Effect.die(new Error("Run or provider thread missing."));
      }
      const now = yield* DateTime.now;
      const subagentItem = (origin: "provider_native" | "app_owned") => ({
        id: EventId.make(`${threadId}:subagent`),
        type: "turn-item.updated" as const,
        threadId,
        runId: run.id,
        ...(run.rootNodeId === null ? {} : { nodeId: run.rootNodeId }),
        providerInstanceId: run.providerInstanceId,
        occurredAt: now,
        payload: {
          id: TurnItemId.make(`${threadId}:subagent`),
          type: "subagent" as const,
          threadId,
          runId: run.id,
          nodeId: run.rootNodeId,
          providerThreadId: providerThread.id,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 2,
          status: "running" as const,
          title: "Review",
          startedAt: now,
          completedAt: null,
          updatedAt: now,
          subagentId: NodeId.make(`${threadId}:subagent`),
          origin,
          driver: providerThread.driver,
          providerInstanceId: providerThread.providerInstanceId,
          childThreadId: origin === "app_owned" ? ThreadId.make(`${threadId}:child`) : null,
          prompt: "Review the change",
          result: null,
        },
      });
      const roster = (awaited: boolean) => ({
        id: EventId.make(`${threadId}:roster`),
        type: "provider-thread.updated" as const,
        threadId,
        occurredAt: now,
        payload: {
          ...providerThread,
          updatedAt: now,
          pendingBackgroundTasks: [
            {
              taskId: "background-command",
              kind: "command" as const,
              ...(awaited ? { awaited: true as const } : {}),
            },
          ],
        },
      });
      yield* eventSink.write({
        events: [
          work === "subagent"
            ? subagentItem("provider_native")
            : work === "delegated"
              ? subagentItem("app_owned")
              : roster(work === "awaited-command"),
          testEvents.runUpdated({
            id: `${threadId}:completed`,
            threadId,
            runId: run.id,
            occurredAt: now,
            payload: { ...run, status: "completed", startedAt: now, completedAt: now },
          }),
        ],
      });

      const settle = orchestrator.dispatch({
        type: "thread.settle",
        commandId: CommandId.make(`${threadId}:settle`),
        threadId,
      });
      if (settles) {
        yield* settle;
        const projection = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(projection.thread.settledOverride, "settled");
        return;
      }
      const error = yield* settle.pipe(Effect.flip);
      assert.equal(error._tag, "OrchestratorDispatchError");
      assert.equal(
        error.cause,
        `Thread ${threadId} is still running background agents or commands, and settling would end them. Wait for them to finish, or press Stop, then settle.`,
      );
      const projection = yield* orchestrator.getThreadProjection(threadId);
      assert.isNull(projection.thread.settledOverride);
    }),
  );

  it.effect("settles past held automatic messages but preserves a held user queue", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const threadId = ThreadId.make("runtime-layer-settle-automatic-queued");

      yield* orchestrator.dispatch(
        commands.threadCreate({
          commandId: CommandId.make("settle-automatic-create"),
          threadId,
          projectId: ProjectId.make("settle-automatic-project"),
          title: "Settle automatic queued",
          modelSelection,
          worktreePath: "/tmp/runtime-layer-settle-automatic",
        }),
      );
      yield* orchestrator.dispatch(
        commands.messageDispatch({
          commandId: CommandId.make("settle-automatic-active"),
          threadId,
          messageId: MessageId.make("settle-automatic-active"),
          text: "Active",
          modelSelection,
        }),
      );
      const queueMessage = (id: string, sender: "notification" | "agent" | "scheduled" | "user") =>
        orchestrator.dispatch({
          type: "message.dispatch",
          ...(
            {
              notification: {
                createdBy: "agent",
                creationSource: "provider",
                notification: {
                  source: { kind: "background_task" },
                  outcome: "updated",
                  summary: "Background activity updated",
                },
              },
              agent: {
                createdBy: "agent",
                creationSource: "mcp",
                senderThreadId: ThreadId.make("settle-automatic-sender"),
              },
              scheduled: {
                createdBy: "user",
                creationSource: "web",
                scheduledTaskId: ScheduledTaskId.make("settle-automatic-schedule"),
              },
              user: { createdBy: "user", creationSource: "web" },
            } as const
          )[sender],
          commandId: CommandId.make(id),
          threadId,
          messageId: MessageId.make(id),
          text: id,
          attachments: [],
          modelSelection,
          dispatchMode: { type: "queue_after_active" },
        });
      yield* queueMessage("settle-automatic-notification", "notification");
      yield* queueMessage("settle-automatic-agent", "agent");
      yield* queueMessage("settle-automatic-scheduled", "scheduled");

      const holdQueueAfterRestart = (commandId: string) =>
        Effect.gen(function* () {
          const projection = yield* orchestrator.getThreadProjection(threadId);
          const now = yield* DateTime.now;
          yield* eventSink.commitCommand({
            commandId: CommandId.make(commandId),
            threadId,
            commandType: "provider-runtime.reconcile",
            acceptedAt: now,
            events: projection.runs
              .filter((run) => run.status === "starting" || run.status === "queued")
              .map((run) =>
                testEvents.runUpdated({
                  id: `${commandId}:${run.id}`,
                  threadId,
                  runId: run.id,
                  occurredAt: now,
                  payload:
                    run.status === "queued"
                      ? { ...run, queueHeld: true }
                      : { ...run, status: "cancelled" as const, completedAt: now },
                }),
              ),
            effects: [],
          });
        });
      yield* holdQueueAfterRestart("settle-automatic-restart");
      const beforeSettle = yield* orchestrator.getThreadProjection(threadId);
      const oldestRun = beforeSettle.runs.reduce((oldest, run) =>
        run.ordinal < oldest.ordinal ? run : oldest,
      );
      const latestRun = beforeSettle.runs.reduce((latest, run) =>
        run.ordinal > latest.ordinal ? run : latest,
      );
      const staleSettle = yield* orchestrator
        .dispatch({
          type: "thread.settle",
          commandId: CommandId.make("settle-automatic-stale"),
          threadId,
          expectedLatestRunId: oldestRun.id,
        })
        .pipe(Effect.flip);
      assert.equal(staleSettle._tag, "OrchestratorDispatchError");
      assert.isNull((yield* orchestrator.getThreadProjection(threadId)).thread.settledAt);

      yield* orchestrator.dispatch({
        type: "thread.settle",
        commandId: CommandId.make("settle-automatic-settle"),
        threadId,
        expectedLatestRunId: latestRun.id,
      });
      const settled = yield* orchestrator.getThreadProjection(threadId);
      assert.isNotNull(settled.thread.settledAt);
      assert.isTrue(settled.runs.every((run) => run.status === "cancelled"));

      yield* orchestrator.dispatch({
        type: "thread.unsettle",
        commandId: CommandId.make("settle-automatic-unsettle"),
        threadId,
        reason: "user",
      });
      yield* orchestrator.dispatch(
        commands.messageDispatch({
          commandId: CommandId.make("settle-automatic-active-2"),
          threadId,
          messageId: MessageId.make("settle-automatic-active-2"),
          text: "Active again",
          modelSelection,
        }),
      );
      yield* queueMessage("settle-automatic-user-queued", "user");
      yield* queueMessage("settle-automatic-agent-queued-2", "agent");
      yield* holdQueueAfterRestart("settle-automatic-restart-2");
      const error = yield* orchestrator
        .dispatch({
          type: "thread.settle",
          commandId: CommandId.make("settle-automatic-settle-2"),
          threadId,
        })
        .pipe(Effect.flip);
      assert.equal(error._tag, "OrchestratorDispatchError");
      assert.equal(
        error.cause,
        `Thread ${threadId} has a queued message. Send it or remove it from the queue before settling.`,
      );
      const blocked = yield* orchestrator.getThreadProjection(threadId);
      assert.isNull(blocked.thread.settledAt);
      assert.deepEqual(
        blocked.runs.filter((run) => run.status === "queued").map((run) => run.userMessageId),
        ["settle-automatic-user-queued", "settle-automatic-agent-queued-2"],
      );
    }),
  );

  it.effect.each([false, true])(
    "promotes only one queued run after each terminal run (notification: %s)",
    (automatic) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const threadId = ThreadId.make(`runtime-layer-serialized-queue-thread-${automatic}`);

        yield* orchestrator.dispatch(
          commands.threadCreate({
            commandId: CommandId.make(`runtime-layer-serialized-queue-create-${automatic}`),
            threadId,
            projectId: ProjectId.make(`runtime-layer-serialized-queue-project-${automatic}`),
            title: "Serialized queue",
            modelSelection,
            worktreePath: process.cwd(),
          }),
        );
        yield* orchestrator.dispatch(
          commands.messageDispatch({
            commandId: CommandId.make(`runtime-layer-serialized-queue-active-${automatic}`),
            threadId,
            messageId: MessageId.make(`runtime-layer-serialized-queue-active-${automatic}`),
            text: "Active",
            modelSelection,
          }),
        );
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: automatic ? "agent" : "user",
          creationSource: automatic ? "provider" : "web",
          ...(automatic
            ? {
                notification: {
                  source: { kind: "monitor" as const },
                  outcome: "updated" as const,
                  summary: "Monitor updated",
                  detail: "Build is green",
                },
              }
            : {}),
          commandId: CommandId.make(`runtime-layer-serialized-queue-first-${automatic}`),
          threadId,
          messageId: MessageId.make(`runtime-layer-serialized-queue-first-${automatic}`),
          text: "First queued",
          attachments: [],
          modelSelection,
          dispatchMode: { type: "queue_after_active" },
        });
        yield* orchestrator.dispatch(
          commands.messageDispatch({
            commandId: CommandId.make(`runtime-layer-serialized-queue-second-${automatic}`),
            threadId,
            messageId: MessageId.make(`runtime-layer-serialized-queue-second-${automatic}`),
            text: "Second queued",
            modelSelection,
            dispatchMode: { type: "queue_after_active" },
          }),
        );

        const before = yield* orchestrator.getThreadProjection(threadId);
        const activeRun = before.runs.find((run) => run.status === "starting");
        const queuedRuns = before.runs
          .filter((run) => run.status === "queued")
          .toSorted((left, right) => left.ordinal - right.ordinal);
        const firstQueuedRun = queuedRuns[0];
        const secondQueuedRun = queuedRuns[1];
        assert.isDefined(activeRun);
        assert.isDefined(firstQueuedRun);
        assert.isDefined(secondQueuedRun);
        assert.isFalse(
          before.turnItems.some(
            (item) =>
              item.type === "user_message" &&
              (item.messageId === firstQueuedRun.userMessageId ||
                item.messageId === secondQueuedRun.userMessageId),
          ),
          "queued messages must not exist as turn items before dispatch",
        );

        const promotedRunIds = yield* Queue.unbounded<RunId>();
        const afterSequence = yield* orchestrator.getThreadEventSequence(threadId);
        yield* eventSink.stream({ threadId, afterSequence }).pipe(
          Stream.runForEach((stored) =>
            stored.event.type === "run.updated" && stored.event.payload.status === "starting"
              ? Queue.offer(promotedRunIds, stored.event.payload.id)
              : Effect.void,
          ),
          Effect.forkScoped,
        );
        yield* Effect.yieldNow;

        const activeCompletedAt = yield* DateTime.now;
        yield* eventSink.write({
          events: [
            {
              id: EventId.make(`runtime-layer-serialized-queue-active-completed-${automatic}`),
              type: "run.updated",
              threadId,
              runId: activeRun.id,
              ...(activeRun.rootNodeId === null ? {} : { nodeId: activeRun.rootNodeId }),
              providerInstanceId: activeRun.providerInstanceId,
              occurredAt: activeCompletedAt,
              payload: {
                ...activeRun,
                status: "completed",
                completedAt: activeCompletedAt,
              },
            },
          ],
        });

        assert.equal(yield* Queue.take(promotedRunIds), firstQueuedRun.id);
        const afterFirstPromotion = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(
          afterFirstPromotion.runs.find((run) => run.id === firstQueuedRun.id)?.status,
          "starting",
        );
        assert.equal(
          afterFirstPromotion.runs.find((run) => run.id === secondQueuedRun.id)?.status,
          "queued",
        );
        const promotedMessageItem = afterFirstPromotion.turnItems.find(
          (item) =>
            item.runId === firstQueuedRun.id &&
            (item.type === "user_message" || item.type === "notification"),
        );
        assert.isDefined(promotedMessageItem);
        if (automatic) {
          assert.equal(promotedMessageItem.type, "notification");
          assert.equal(
            afterFirstPromotion.messages.find(
              (message) => message.id === firstQueuedRun.userMessageId,
            )?.text,
            "First queued",
          );
          assert.equal(
            afterFirstPromotion.messages.find(
              (message) => message.id === firstQueuedRun.userMessageId,
            )?.notification?.summary,
            "Monitor updated",
          );
          assert.isFalse(
            afterFirstPromotion.turnItems.some(
              (item) =>
                item.type === "user_message" && item.messageId === firstQueuedRun.userMessageId,
            ),
          );
        } else {
          assert.equal(promotedMessageItem.type, "user_message");
        }
        assert.isTrue(
          promotedMessageItem.startedAt !== null &&
            DateTime.toEpochMillis(promotedMessageItem.startedAt) >=
              DateTime.toEpochMillis(activeCompletedAt),
        );

        const promotedFirst = afterFirstPromotion.runs.find((run) => run.id === firstQueuedRun.id);
        assert.isDefined(promotedFirst);
        const firstCompletedAt = yield* DateTime.now;
        yield* eventSink.write({
          events: [
            {
              id: EventId.make(`runtime-layer-serialized-queue-first-completed-${automatic}`),
              type: "run.updated",
              threadId,
              runId: promotedFirst.id,
              ...(promotedFirst.rootNodeId === null ? {} : { nodeId: promotedFirst.rootNodeId }),
              providerInstanceId: promotedFirst.providerInstanceId,
              occurredAt: firstCompletedAt,
              payload: {
                ...promotedFirst,
                status: "completed",
                completedAt: firstCompletedAt,
              },
            },
          ],
        });

        assert.equal(yield* Queue.take(promotedRunIds), secondQueuedRun.id);
        const afterSecondPromotion = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(
          afterSecondPromotion.runs.find((run) => run.id === firstQueuedRun.id)?.status,
          "completed",
        );
        assert.equal(
          afterSecondPromotion.runs.find((run) => run.id === secondQueuedRun.id)?.status,
          "starting",
        );
      }),
  );

  it.effect("starts a wake's work clock from the run that ran before it", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const threadId = ThreadId.make("runtime-layer-wake-work-start-thread");
      const messageId = (key: string) => MessageId.make(`runtime-layer-wake-work-start-${key}`);

      yield* orchestrator.dispatch(
        commands.threadCreate({
          commandId: CommandId.make("runtime-layer-wake-work-start-create"),
          threadId,
          projectId: ProjectId.make("runtime-layer-wake-work-start-project"),
          title: "Wake work start",
          modelSelection,
          worktreePath: process.cwd(),
        }),
      );
      const dispatch = (key: string, wake: boolean) =>
        orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: wake ? "agent" : "user",
          creationSource: wake ? "provider" : "web",
          ...(wake
            ? {
                notification: {
                  source: { kind: "background_task" as const },
                  outcome: "updated" as const,
                  summary: "Background activity updated",
                },
              }
            : {}),
          commandId: CommandId.make(`runtime-layer-wake-work-start-${key}`),
          threadId,
          messageId: messageId(key),
          text: key,
          attachments: [],
          modelSelection,
          dispatchMode:
            key === "prompt" ? { type: "start_immediately" } : { type: "queue_after_active" },
        });
      const runFor = (key: string) =>
        Effect.map(orchestrator.getThreadProjection(threadId), ({ runs }) => {
          const run = runs.find((candidate) => candidate.userMessageId === messageId(key));
          assert.isDefined(run);
          return run;
        });
      yield* dispatch("prompt", false);
      yield* dispatch("queued", false);
      yield* dispatch("early-wake", true);
      yield* orchestrator.dispatch({
        type: "queued-run.reorder",
        commandId: CommandId.make("runtime-layer-wake-work-start-reorder"),
        threadId,
        runId: (yield* runFor("queued")).id,
        beforeRunId: null,
      });
      yield* dispatch("late-wake", true);
      assert.isUndefined((yield* runFor("early-wake")).workStartedAt);

      const startedRunIds = yield* Queue.unbounded<RunId>();
      const afterSequence = yield* orchestrator.getThreadEventSequence(threadId);
      yield* eventSink.stream({ threadId, afterSequence }).pipe(
        Stream.runForEach((stored) =>
          stored.event.type === "run.updated" && stored.event.payload.status === "starting"
            ? Queue.offer(startedRunIds, stored.event.payload.id)
            : Effect.void,
        ),
        Effect.forkScoped,
      );
      yield* Effect.yieldNow;

      const now = yield* DateTime.now;
      const settle = (key: string, startedAt: DateTime.Utc) =>
        Effect.gen(function* () {
          const run = yield* runFor(key);
          yield* eventSink.write({
            events: [
              {
                id: EventId.make(`runtime-layer-wake-work-start-${key}-completed`),
                type: "run.updated",
                threadId,
                runId: run.id,
                ...(run.rootNodeId === null ? {} : { nodeId: run.rootNodeId }),
                providerInstanceId: run.providerInstanceId,
                occurredAt: startedAt,
                payload: { ...run, status: "completed", startedAt, completedAt: startedAt },
              },
            ],
          });
        });
      const millis = (value: DateTime.Utc | undefined) =>
        value === undefined ? undefined : DateTime.toEpochMillis(value);

      yield* settle("prompt", now);
      assert.equal(yield* Queue.take(startedRunIds), (yield* runFor("early-wake")).id);
      assert.equal(millis((yield* runFor("early-wake")).workStartedAt), millis(now));

      yield* settle("early-wake", DateTime.add(now, { seconds: 1 }));
      assert.equal(yield* Queue.take(startedRunIds), (yield* runFor("queued")).id);
      assert.isUndefined((yield* runFor("queued")).workStartedAt);

      const queuedStartedAt = DateTime.add(now, { minutes: 10 });
      yield* settle("queued", queuedStartedAt);
      assert.equal(yield* Queue.take(startedRunIds), (yield* runFor("late-wake")).id);
      assert.equal(millis((yield* runFor("late-wake")).workStartedAt), millis(queuedStartedAt));

      const ordinals = yield* Effect.forEach(
        ["prompt", "early-wake", "queued", "late-wake"],
        (key) => Effect.map(runFor(key), (run) => run.ordinal),
      );
      assert.deepEqual(
        ordinals,
        ordinals.toSorted((left, right) => left - right),
      );
    }),
  );

  it.effect.each([
    { origin: "agent" as const, delivery: "queued" as const },
    { origin: "agent" as const, delivery: "after-completion" as const },
    { origin: "agent" as const, delivery: "held-resume" as const },
    { origin: "agent" as const, delivery: "resume-before-stop-ends" as const },
    { origin: "child" as const, delivery: "after-completion" as const },
    { origin: "user" as const, delivery: "queued" as const },
  ])(
    "preserves queued agent and child updates but resets fresh requests (%j)",
    ({ origin, delivery }) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const threadId = ThreadId.make(`work-clock-${origin}-${delivery}`);
        const originalMessageId = MessageId.make(`${threadId}-original`);
        const followUpMessageId = MessageId.make(`${threadId}-follow-up`);
        yield* orchestrator.dispatch(
          commands.threadCreate({
            commandId: CommandId.make(`${threadId}-create`),
            threadId,
            projectId: ProjectId.make(`${threadId}-project`),
            title: "Agent message work clock",
            modelSelection,
            worktreePath: process.cwd(),
          }),
        );
        yield* orchestrator.dispatch(
          commands.messageDispatch({
            commandId: CommandId.make(`${threadId}-original`),
            threadId,
            messageId: originalMessageId,
            text: "Original user work",
            modelSelection,
          }),
        );
        const dispatchFollowUp = orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: origin === "user" ? "user" : "agent",
          creationSource: origin === "user" ? "web" : "mcp",
          ...(origin === "user" ? {} : { senderThreadId: ThreadId.make("sending-agent") }),
          commandId: CommandId.make(`${threadId}-follow-up`),
          threadId,
          messageId: followUpMessageId,
          text: "Follow-up work",
          attachments: [],
          modelSelection,
          dispatchMode: {
            type: delivery === "after-completion" ? "start_immediately" : "queue_after_active",
          },
        });
        const held = delivery === "held-resume" || delivery === "resume-before-stop-ends";
        const drainsOnEnd = delivery === "queued" || delivery === "resume-before-stop-ends";
        if (delivery === "queued" || held) yield* dispatchFollowUp;
        const startedRunIds = yield* Queue.unbounded<RunId>();
        const afterSequence = yield* orchestrator.getThreadEventSequence(threadId);
        yield* eventSink.stream({ threadId, afterSequence }).pipe(
          Stream.runForEach((stored) =>
            stored.event.type === "run.updated" && stored.event.payload.status === "starting"
              ? Queue.offer(startedRunIds, stored.event.payload.id)
              : Effect.void,
          ),
          Effect.forkScoped,
        );
        yield* Effect.yieldNow;
        const original = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
          (run) => run.userMessageId === originalMessageId,
        );
        assert.isDefined(original);
        if (origin === "child") {
          assert.isNotNull(original.rootNodeId);
          yield* eventSink.write({
            events: [
              testEvents.subagentUpdated({
                id: `${threadId}-child`,
                runId: original.id,
                occurredAt: original.requestedAt,
                payload: subagentFixture({
                  id: NodeId.make(`${threadId}-child`),
                  threadId,
                  runId: original.id,
                  parentNodeId: original.rootNodeId,
                  origin: "app_owned",
                  createdBy: "agent",
                  driver,
                  providerInstanceId: original.providerInstanceId,
                  childThreadId: ThreadId.make("sending-agent"),
                  prompt: "Delegated work",
                  status: "completed",
                  result: "Done",
                  startedAt: original.requestedAt,
                  completedAt: original.requestedAt,
                  updatedAt: original.requestedAt,
                }),
              }),
            ],
          });
        }
        if (held) {
          const queued = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
            (run) => run.userMessageId === followUpMessageId,
          );
          assert.isDefined(queued);
          yield* eventSink.write({
            events: [
              testEvents.runUpdated({
                id: `${threadId}-hold`,
                threadId,
                occurredAt: original.requestedAt,
                payload: { ...queued, queueHeld: true },
              }),
              testEvents.turnItemUpdated({
                id: `${threadId}-interrupt-request`,
                runId: original.id,
                occurredAt: original.requestedAt,
                payload: turnItemFixture({
                  id: TurnItemId.make(`${threadId}-interrupt-request`),
                  type: "run_interrupt_request",
                  threadId,
                  runId: original.id,
                  nodeId: original.rootNodeId,
                  ordinal: 90,
                  status: "completed",
                  title: "Interrupt requested",
                  startedAt: original.requestedAt,
                  completedAt: original.requestedAt,
                  updatedAt: original.requestedAt,
                  message: "Stopped by user",
                }),
              }),
            ],
          });
        }
        if (delivery === "resume-before-stop-ends") {
          yield* orchestrator.dispatch({
            type: "queue.resume",
            commandId: CommandId.make(`${threadId}-resume`),
            threadId,
          });
        }
        const originalStart = DateTime.makeUnsafe("2026-10-21T14:20:17.457Z");
        const completedAt = DateTime.makeUnsafe("2026-10-21T14:23:53.509Z");
        yield* eventSink.write({
          events: [
            {
              id: EventId.make(`${threadId}-completed`),
              type: "run.updated",
              threadId,
              runId: original.id,
              ...(original.rootNodeId === null ? {} : { nodeId: original.rootNodeId }),
              providerInstanceId: original.providerInstanceId,
              occurredAt: completedAt,
              payload: {
                ...original,
                status: held ? "interrupted" : "completed",
                startedAt: originalStart,
                completedAt,
              },
            },
          ],
        });
        if (delivery === "held-resume") {
          yield* TestClock.adjust("3 hours");
          const queued = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
            (run) => run.userMessageId === followUpMessageId,
          );
          assert.isDefined(queued);
          assert.equal(queued.status, "queued");
          yield* orchestrator.dispatch({
            type: "queue.resume",
            commandId: CommandId.make(`${threadId}-resume`),
            threadId,
          });
        } else if (delivery === "after-completion") yield* dispatchFollowUp;
        const startedRunId = drainsOnEnd ? yield* Queue.take(startedRunIds) : null;
        const followUp = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
          (run) => run.userMessageId === followUpMessageId,
        );
        assert.isDefined(followUp);
        if (drainsOnEnd) assert.equal(startedRunId, followUp.id);
        assert.equal(followUp.status, "starting");
        if (origin === "child" || (origin === "agent" && delivery === "queued")) {
          assert.isDefined(followUp.workStartedAt);
          assert.equal(
            DateTime.toEpochMillis(followUp.workStartedAt),
            DateTime.toEpochMillis(originalStart),
          );
        } else {
          assert.isUndefined(followUp.workStartedAt);
        }
      }),
  );

  it.effect.each(["usage_limit", "provider_error"] as const)(
    "handles a queued message after a %s failure",
    (failureClass) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const threadId = ThreadId.make(`runtime-layer-failed-queue-${failureClass}`);

        yield* orchestrator.dispatch(
          commands.threadCreate({
            commandId: CommandId.make(`${threadId}:create`),
            threadId,
            projectId: ProjectId.make(`${threadId}:project`),
            title: "Failed queue",
            modelSelection,
            worktreePath: process.cwd(),
          }),
        );
        for (const index of [0, 1]) {
          yield* orchestrator.dispatch(
            commands.messageDispatch({
              commandId: CommandId.make(`${threadId}:message:${index}`),
              threadId,
              messageId: MessageId.make(`${threadId}:message:${index}`),
              text: index === 0 ? "Active" : "Queued",
              modelSelection,
              dispatchMode: { type: index === 0 ? "start_immediately" : "queue_after_active" },
            }),
          );
        }

        const before = yield* orchestrator.getThreadProjection(threadId);
        const activeRun = before.runs.find((run) => run.status === "starting");
        const queuedRun = before.runs.find((run) => run.status === "queued");
        assert.isDefined(activeRun);
        assert.isDefined(queuedRun);
        assert.isNotNull(activeRun.rootNodeId);

        const promotedRunIds = yield* Queue.unbounded<RunId>();
        const heldRunIds = yield* Queue.unbounded<RunId>();
        const afterSequence = yield* orchestrator.getThreadEventSequence(threadId);
        yield* eventSink.stream({ threadId, afterSequence }).pipe(
          Stream.runForEach((stored) =>
            stored.event.type !== "run.updated"
              ? Effect.void
              : stored.event.payload.status === "starting"
                ? Queue.offer(promotedRunIds, stored.event.payload.id)
                : stored.event.payload.queueHeld === true
                  ? Queue.offer(heldRunIds, stored.event.payload.id)
                  : Effect.void,
          ),
          Effect.forkScoped,
        );
        yield* Effect.yieldNow;

        const now = yield* DateTime.now;
        yield* eventSink.write({
          events: [
            testEvents.turnItemUpdated({
              id: `${threadId}:error`,
              runId: activeRun.id,
              nodeId: activeRun.rootNodeId,
              providerInstanceId: activeRun.providerInstanceId,
              occurredAt: now,
              payload: turnItemFixture({
                id: TurnItemId.make(`${threadId}:error`),
                type: "error",
                threadId,
                runId: activeRun.id,
                nodeId: activeRun.rootNodeId,
                providerThreadId: activeRun.providerThreadId,
                ordinal: 2,
                status: "failed",
                title: "Provider failure",
                startedAt: now,
                completedAt: now,
                updatedAt: now,
                failure: {
                  class: failureClass,
                  message: "Provider failed.",
                  code: "provider_failed",
                  retryable: null,
                  ...(failureClass === "usage_limit"
                    ? { resetAt: DateTime.formatIso(DateTime.add(now, { hours: 1 })) }
                    : {}),
                },
              }),
            }),
            testEvents.runUpdated({
              id: `${threadId}:failed`,
              threadId,
              runId: activeRun.id,
              nodeId: activeRun.rootNodeId,
              providerInstanceId: activeRun.providerInstanceId,
              occurredAt: now,
              payload: { ...activeRun, status: "failed", completedAt: now },
            }),
          ],
        });

        if (failureClass === "provider_error") {
          assert.equal(yield* Queue.take(heldRunIds), queuedRun.id);
          const held = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(held.runs.find((run) => run.id === queuedRun.id)?.status, "queued");
          yield* orchestrator.dispatch({
            type: "queue.resume",
            commandId: CommandId.make(`${threadId}:resume`),
            threadId,
          });
          assert.equal(yield* Queue.take(promotedRunIds), queuedRun.id);
          return;
        }
        yield* orchestrator.resumeQueuedRuns;
        const after = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(after.runs.find((run) => run.id === queuedRun.id)?.status, "queued");
        assert.isFalse(after.turnItems.some((item) => item.runId === queuedRun.id));
        const shell = (yield* orchestrator.getShellSnapshot()).threads.find(
          (thread) => thread.id === threadId,
        );
        assert.equal(shell?.latestRunId, activeRun.id);
        assert.equal(shell?.status, "failed");
        assert.equal(shell?.lastErrorClass, "usage_limit");
      }),
  );

  // A thread fed by agent messages, with helpers to end its runs as a provider would.
  /** The commands that enqueued a provider start for the run. */
  const providerStartsFor = (threadId: ThreadId, runId: RunId) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const rows = yield* sql<{ commandId: string }>`
        SELECT command_id AS "commandId" FROM orchestration_v2_effect_outbox
        WHERE thread_id = ${threadId}
          AND effect_type = 'provider-turn.start'
          AND json_extract(payload_json, '$.runId') = ${runId}
        ORDER BY created_at, effect_id
      `;
      return rows.map((row) => row.commandId);
    });

  const queueTestThread = (threadId: ThreadId) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      yield* orchestrator.dispatch(
        commands.threadCreate({
          commandId: CommandId.make(`${threadId}:create`),
          threadId,
          projectId: ProjectId.make(`${threadId}:project`),
          title: "Dispatcher",
          modelSelection,
          worktreePath: process.cwd(),
        }),
      );
      const send = (key: string, createdBy: "user" | "agent", start: boolean) =>
        orchestrator.dispatch(
          commands.messageDispatch({
            createdBy,
            creationSource: createdBy === "user" ? "web" : "server",
            commandId: CommandId.make(`${threadId}:message:${key}`),
            threadId,
            messageId: MessageId.make(`${threadId}:message:${key}`),
            text: key,
            modelSelection,
            dispatchMode: { type: start ? "start_immediately" : "queue_after_active" },
          }),
        );
      const runFor = (key: string) =>
        Effect.map(orchestrator.getThreadProjection(threadId), ({ runs }) => {
          const run = runs.find(
            (candidate) => candidate.userMessageId === MessageId.make(`${threadId}:message:${key}`),
          );
          assert.isDefined(run);
          return run;
        });
      const startedRunIds = yield* Queue.unbounded<RunId>();
      // Run updates in commit order; the run-update listener handles them in this order too.
      const runUpdates: Array<OrchestrationV2Run> = [];
      yield* eventSink
        .stream({ threadId, afterSequence: yield* orchestrator.getThreadEventSequence(threadId) })
        .pipe(
          Stream.runForEach((stored) => {
            if (stored.event.type !== "run.updated") return Effect.void;
            runUpdates.push(stored.event.payload);
            return stored.event.payload.status === "starting"
              ? Queue.offer(startedRunIds, stored.event.payload.id)
              : Effect.void;
          }),
          Effect.forkScoped,
        );
      yield* Effect.yieldNow;
      const releasedAfter = (key: string, completedKey: string) =>
        Effect.gen(function* () {
          const [run, completed] = [yield* runFor(key), yield* runFor(completedKey)];
          const released = runUpdates.findIndex(
            (update) => update.id === run.id && update.queueHeld === false,
          );
          const completion = runUpdates.findIndex(
            (update) => update.id === completed.id && update.status === "completed",
          );
          assert.isAbove(released, completion, `${key} was released before ${completedKey} ended`);
        });
      const end = (
        key: string,
        status: "completed" | "failed",
        revision = "",
        patch: Partial<OrchestrationV2Run> = {},
      ) =>
        Effect.gen(function* () {
          const run = yield* runFor(key);
          assert.isNotNull(run.rootNodeId);
          const now = yield* DateTime.now;
          yield* eventSink.write({
            events: [
              ...(status === "failed"
                ? [
                    {
                      id: EventId.make(`${threadId}:${key}:error`),
                      type: "turn-item.updated" as const,
                      threadId,
                      runId: run.id,
                      nodeId: run.rootNodeId,
                      providerInstanceId: run.providerInstanceId,
                      occurredAt: now,
                      payload: {
                        id: TurnItemId.make(`${threadId}:${key}:error`),
                        type: "error" as const,
                        threadId,
                        runId: run.id,
                        nodeId: run.rootNodeId,
                        providerThreadId: run.providerThreadId,
                        providerTurnId: null,
                        nativeItemRef: null,
                        parentItemId: null,
                        ordinal: 2,
                        status: "failed" as const,
                        title: "Provider failure",
                        startedAt: now,
                        completedAt: now,
                        updatedAt: now,
                        failure: {
                          class: "provider_error" as const,
                          message: "Provider failed.",
                          code: "provider_failed",
                          retryable: null,
                        },
                      },
                    },
                  ]
                : []),
              testEvents.runUpdated({
                id: `${threadId}:${key}:${status}${revision}`,
                threadId,
                runId: run.id,
                nodeId: run.rootNodeId,
                providerInstanceId: run.providerInstanceId,
                occurredAt: now,
                payload: { ...run, status, startedAt: now, completedAt: now, ...patch },
              }),
            ],
          });
        });

      // The run-update listener places failure holds after the terminal event commits.
      const awaitHeld = (key: string) =>
        Effect.gen(function* () {
          const run = yield* runFor(key);
          yield* eventSink.stream({ threadId, afterSequence: 0, eventType: "run.updated" }).pipe(
            Stream.filter(
              (stored) =>
                stored.event.type === "run.updated" &&
                stored.event.payload.id === run.id &&
                stored.event.payload.queueHeld === true,
            ),
            Stream.runHead,
          );
        });
      return { send, runFor, end, startedRunIds, releasedAfter, awaitHeld };
    });

  it.effect("releases held agent messages once a later run completes, not the user's", () =>
    Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const threadId = ThreadId.make("runtime-layer-failed-queue-agent-messages");
      const { send, runFor, end, startedRunIds, releasedAfter, awaitHeld } =
        yield* queueTestThread(threadId);
      yield* send("earlier", "agent", true);
      yield* end("earlier", "completed");
      yield* send("active", "agent", true);
      yield* send("issue", "agent", false);
      yield* send("user", "user", false);
      yield* end("active", "failed");
      yield* awaitHeld("issue");
      assert.isTrue((yield* runFor("issue")).queueHeld);
      // Delivery bookkeeping rewrites an older completed run; the thread has not moved on.
      yield* end("earlier", "completed", ":bookkeeping");
      // A scheduled tick finds the thread idle and starts past the held queue.
      yield* send("tick", "agent", true);
      assert.equal((yield* runFor("tick")).status, "starting");
      yield* end("tick", "completed");
      assert.equal(yield* Queue.take(startedRunIds), (yield* runFor("issue")).id);
      yield* releasedAfter("issue", "tick");
      const user = yield* runFor("user");
      assert.equal(user.status, "queued");
      assert.isTrue(user.queueHeld);

      // A run that finishes despite a stop request does not release what the stop held.
      yield* send("after-stop", "agent", false);
      assert.isTrue((yield* runFor("after-stop")).queueHeld);
      const issue = yield* runFor("issue");
      assert.isNotNull(issue.rootNodeId);
      const now = yield* DateTime.now;
      yield* eventSink.write({
        events: [
          testEvents.turnItemUpdated({
            id: `${threadId}:issue:interrupt-request`,
            runId: issue.id,
            nodeId: issue.rootNodeId,
            providerInstanceId: issue.providerInstanceId,
            occurredAt: now,
            payload: turnItemFixture({
              id: TurnItemId.make(`${threadId}:issue:interrupt-request`),
              type: "run_interrupt_request",
              threadId,
              runId: issue.id,
              nodeId: issue.rootNodeId,
              providerThreadId: issue.providerThreadId,
              ordinal: 2,
              status: "completed",
              title: "Interrupt requested",
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              message: "Stopped by user",
            }),
          }),
        ],
      });
      yield* end("issue", "completed");
      // The next completed run releases it, which also shows the listener handled the stopped one.
      yield* send("probe", "agent", true);
      assert.equal((yield* runFor("probe")).status, "starting");
      yield* end("probe", "completed");
      assert.equal(yield* Queue.take(startedRunIds), (yield* runFor("after-stop")).id);
      yield* releasedAfter("after-stop", "probe");
    }),
  );

  it.effect("keeps held agent messages while the thread's worktree setup is unresolved", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const dispatcherId = ThreadId.make("runtime-layer-held-queue-worktree");
      const dispatcher = yield* queueTestThread(dispatcherId);
      const witness = yield* queueTestThread(ThreadId.make("runtime-layer-held-queue-witness"));
      yield* dispatcher.send("setup", "agent", true);
      yield* dispatcher.send("issue", "agent", false);
      yield* dispatcher.end("setup", "failed", "", {
        workspacePreparation: { type: "worktree", baseRef: "main" },
        startedAt: null,
      });
      yield* dispatcher.awaitHeld("issue");
      assert.isTrue((yield* dispatcher.runFor("issue")).queueHeld);
      yield* dispatcher.send("tick", "agent", true);
      assert.equal((yield* dispatcher.runFor("tick")).status, "starting");
      yield* witness.send("active", "agent", true);
      yield* witness.send("queued", "agent", false);
      // The failed setup never produced the thread's worktree.
      const { thread } = yield* orchestrator.getThreadProjection(dispatcherId);
      yield* eventSink.write({
        events: [
          {
            id: EventId.make(`${dispatcherId}:worktree-missing`),
            type: "thread.metadata-updated",
            threadId: dispatcherId,
            occurredAt: yield* DateTime.now,
            payload: { ...thread, worktreePath: null },
          },
        ],
      });
      yield* dispatcher.end("tick", "completed");
      // One listener handles every thread's completions in order, so the witness starting
      // means the tick's completion was handled too.
      yield* witness.end("active", "completed");
      assert.equal(yield* Queue.take(witness.startedRunIds), (yield* witness.runFor("queued")).id);
      assert.isTrue((yield* dispatcher.runFor("issue")).queueHeld);
      const resume = yield* orchestrator
        .dispatch({
          type: "queue.resume",
          commandId: CommandId.make(`${dispatcherId}:resume`),
          threadId: dispatcherId,
        })
        .pipe(Effect.flip);
      assert.include(String(resume.cause), "Retry worktree setup");
      assert.isTrue((yield* dispatcher.runFor("issue")).queueHeld);
    }),
  );

  it.effect.each(["a new message", "the held queue"] as const)(
    "starts %s in the project checkout after a failed turn whose worktree was set up",
    (next) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const threadId = ThreadId.make(`runtime-layer-worktree-left-for-checkout:${next}`);
        const checkoutRoot = `${process.cwd()}/src`;
        yield* seedProject({
          projectId: ProjectId.make(`${threadId}:project`),
          title: "Checkout",
          workspaceRoot: checkoutRoot,
          defaultModelSelection: null,
          createdAt: "2026-01-01T00:00:00.000Z",
        });
        const { send, runFor, end, awaitHeld } = yield* queueTestThread(threadId);
        yield* orchestrator.dispatch(
          commands.messageDispatch({
            commandId: CommandId.make(`${threadId}:message:first`),
            threadId,
            messageId: MessageId.make(`${threadId}:message:first`),
            text: "first",
            modelSelection,
            dispatchMode: {
              type: "defer_start",
              workspaceStrategy: { type: "worktree", baseRef: "main" },
            },
          }),
        );
        const first = yield* runFor("first");
        yield* orchestrator.dispatch({
          type: "prepared-run.release",
          commandId: CommandId.make(`${threadId}:release`),
          threadId,
          runId: first.id,
        });
        yield* send("queued", "user", false);
        yield* end("first", "failed");
        yield* awaitHeld("queued");
        // The user switches the thread to the project checkout.
        yield* orchestrator.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make(`${threadId}:checkout`),
          threadId,
          worktreePath: null,
        });
        if (next === "a new message") {
          yield* send("second", "user", true);
          assert.equal((yield* runFor("second")).status, "starting");
          return;
        }
        yield* orchestrator.dispatch({
          type: "queue.resume",
          commandId: CommandId.make(`${threadId}:resume`),
          threadId,
        });
        const queued = yield* runFor("queued");
        assert.equal(queued.status, "starting");
        const projection = yield* orchestrator.getThreadProjection(threadId);
        const rootNode = projection.nodes.find((node) => node.id === queued.rootNodeId);
        assert.equal(
          projection.checkpointScopes.find((scope) => scope.id === rootNode?.checkpointScopeId)
            ?.cwd,
          checkoutRoot,
        );
      }),
  );

  it.effect("keeps queued user selections and pauses only the limited provider", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const threadId = ThreadId.make("runtime-layer-queue-provider-limit");
      const queuedSelection = {
        instanceId: alternateInstanceId,
        model: "gpt-5.5",
        options: [{ id: "reasoningEffort", value: "high" }],
      };
      yield* orchestrator.dispatch(
        commands.threadCreate({
          commandId: CommandId.make(`${threadId}:create`),
          threadId,
          projectId: ProjectId.make(`${threadId}:project`),
          title: "Limited queue",
          modelSelection,
          worktreePath: process.cwd(),
        }),
      );
      const selections = [modelSelection, modelSelection, queuedSelection];
      for (const [index, selection] of selections.entries()) {
        yield* orchestrator.dispatch(
          commands.messageDispatch({
            commandId: CommandId.make(`${threadId}:${index}`),
            threadId,
            messageId: MessageId.make(`${threadId}:${index}`),
            text: `Prompt ${index}`,
            modelSelection: selection,
            dispatchMode: { type: index === 0 ? "start_immediately" : "queue_after_active" },
          }),
        );
      }
      const [active, limited, available] = (yield* orchestrator.getThreadProjection(threadId)).runs;
      assert.isDefined(active);
      assert.isDefined(limited);
      assert.isDefined(available);
      const now = yield* DateTime.now;
      yield* eventSink.write({
        events: [
          testEvents.turnItemUpdated({
            id: `${threadId}:error`,
            runId: active.id,
            nodeId: active.rootNodeId!,
            providerInstanceId: active.providerInstanceId,
            occurredAt: now,
            payload: turnItemFixture({
              id: TurnItemId.make(`${threadId}:error`),
              type: "error",
              threadId,
              runId: active.id,
              nodeId: active.rootNodeId!,
              providerThreadId: active.providerThreadId,
              ordinal: 2,
              status: "failed",
              title: "Usage limit",
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              failure: {
                class: "usage_limit",
                message: "Usage limit reached",
                code: "usage_limit",
                retryable: null,
              },
            }),
          }),
          testEvents.runUpdated({
            id: `${threadId}:failed`,
            threadId,
            runId: active.id,
            providerInstanceId: active.providerInstanceId,
            occurredAt: now,
            payload: { ...active, status: "failed", completedAt: now },
          }),
          {
            id: EventId.make(`${threadId}:other-session`),
            type: "provider-session.attached",
            threadId,
            providerInstanceId: alternateInstanceId,
            occurredAt: now,
            payload: {
              id: ProviderSessionId.make(`${threadId}:other-session`),
              driver,
              providerInstanceId: alternateInstanceId,
              status: "error",
              cwd: process.cwd(),
              model: queuedSelection.model,
              capabilities: CodexProviderCapabilitiesV2,
              createdAt: now,
              updatedAt: now,
              lastError: "Unrelated session error on the other provider",
            },
          },
        ],
      });
      yield* orchestrator.dispatch({
        type: "thread.model-selection.set",
        commandId: CommandId.make(`${threadId}:select-other`),
        threadId,
        modelSelection: queuedSelection,
      });
      yield* orchestrator.resumeQueuedRuns;
      const held = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(held.runs.find((run) => run.id === limited.id)?.status, "queued");
      const blocked = yield* orchestrator
        .dispatch({
          type: "queue.resume",
          commandId: CommandId.make(`${threadId}:blocked`),
          threadId,
        })
        .pipe(Effect.flip);
      assert.equal(blocked._tag, "OrchestratorDispatchError");

      yield* orchestrator.dispatch({
        type: "thread.model-selection.set",
        commandId: CommandId.make(`${threadId}:select-original`),
        threadId,
        modelSelection,
      });
      yield* orchestrator.dispatch({
        type: "queued-run.cancel",
        commandId: CommandId.make(`${threadId}:cancel-limited`),
        threadId,
        runId: limited.id,
      });
      yield* eventSink.write({
        events: [
          testEvents.runUpdated({
            id: `${threadId}:hold-available`,
            threadId,
            runId: available.id,
            occurredAt: now,
            payload: { ...available, queueHeld: true },
          }),
        ],
      });
      yield* orchestrator.dispatch({
        type: "queue.resume",
        commandId: CommandId.make(`${threadId}:resume-available`),
        threadId,
      });
      yield* orchestrator.resumeQueuedRuns;
      const after = yield* orchestrator.getThreadProjection(threadId);
      const started = after.runs.find((run) => run.id === available.id);
      assert.equal(started?.status, "starting");
      assert.deepEqual(started?.modelSelection, queuedSelection);
      assert.deepEqual(after.thread.modelSelection, queuedSelection);
    }),
  );

  it.effect.each([
    ["the reset passes", "known"],
    ["the user resumes", "known"],
    ["an unknown reset lifts the hold", "unknown"],
  ] as const)(
    "holds a limited provider's queue through another provider's turn until %s",
    ([release, knownReset]) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const threadId = ThreadId.make(`runtime-layer-queue-limit-switch-${release}`);
        const switchedSelection = { instanceId: alternateInstanceId, model: "gpt-5.5" };
        yield* orchestrator.dispatch(
          commands.threadCreate({
            commandId: CommandId.make(`${threadId}:create`),
            threadId,
            projectId: ProjectId.make(`${threadId}:project`),
            title: "Limit switch",
            modelSelection,
            worktreePath: process.cwd(),
          }),
        );
        const send = (
          name: string,
          selection: typeof modelSelection | typeof switchedSelection,
          type: "start_immediately" | "queue_after_active",
        ) =>
          orchestrator.dispatch(
            commands.messageDispatch({
              commandId: CommandId.make(`${threadId}:${name}`),
              threadId,
              messageId: MessageId.make(`${threadId}:${name}`),
              text: name,
              modelSelection: selection,
              dispatchMode: { type },
            }),
          );
        yield* send("limited", modelSelection, "start_immediately");
        yield* send("queued", modelSelection, "queue_after_active");
        const [limited, queued] = (yield* orchestrator.getThreadProjection(threadId)).runs;
        assert.isDefined(limited);
        assert.isDefined(queued);
        const now = yield* DateTime.now;
        yield* eventSink.write({
          events: [
            testEvents.turnItemUpdated({
              id: `${threadId}:error`,
              runId: limited.id,
              nodeId: limited.rootNodeId!,
              providerInstanceId: limited.providerInstanceId,
              occurredAt: now,
              payload: turnItemFixture({
                id: TurnItemId.make(`${threadId}:error`),
                type: "error",
                threadId,
                runId: limited.id,
                nodeId: limited.rootNodeId!,
                providerThreadId: limited.providerThreadId,
                ordinal: 2,
                status: "failed",
                title: "Usage limit",
                startedAt: now,
                completedAt: now,
                updatedAt: now,
                failure: {
                  class: "usage_limit",
                  message: "Usage limit reached",
                  code: "usage_limit",
                  retryable: null,
                  // A GLM failure recorded before its zoneless reset was read carries no time.
                  ...(knownReset === "known"
                    ? { resetAt: DateTime.formatIso(DateTime.add(now, { hours: 1 })) }
                    : {}),
                },
              }),
            }),
            testEvents.runUpdated({
              id: `${threadId}:failed`,
              threadId,
              runId: limited.id,
              providerInstanceId: limited.providerInstanceId,
              occurredAt: now,
              payload: { ...limited, status: "failed", completedAt: now },
            }),
          ],
        });

        // A message on another provider starts ahead of the held queue and
        // completes there.
        yield* send("switch", switchedSelection, "start_immediately");
        const switched = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
          (run) => run.userMessageId === MessageId.make(`${threadId}:switch`),
        );
        assert.equal(switched?.status, "starting");
        yield* eventSink.write({
          events: [
            testEvents.runUpdated({
              id: `${threadId}:switch:completed`,
              threadId,
              runId: switched!.id,
              providerInstanceId: switched!.providerInstanceId,
              occurredAt: now,
              payload: { ...switched!, status: "completed", completedAt: now },
            }),
          ],
        });

        yield* orchestrator.resumeQueuedRuns;
        const held = yield* orchestrator.getThreadProjection(threadId);
        const heldStatus = held.runs.find((run) => run.id === queued.id)?.status;
        if (knownReset === "unknown") {
          // Nothing is ahead to wait for, so the automatic start goes out without moving the clock.
          assert.equal(heldStatus, "starting");
          return;
        }
        assert.equal(heldStatus, "queued");

        if (release === "the reset passes") {
          yield* TestClock.adjust("61 minutes");
          yield* orchestrator.resumeQueuedRuns;
        } else {
          yield* orchestrator.dispatch({
            type: "queue.resume",
            commandId: CommandId.make(`${threadId}:resume`),
            threadId,
          });
        }
        const reset = yield* orchestrator.getThreadProjection(threadId);
        const resumed = reset.runs.find((run) => run.id === queued.id);
        assert.equal(resumed?.status, "starting");
        assert.deepEqual(resumed?.modelSelection, modelSelection);
      }),
  );

  it.effect.each([
    ["server", modelSelection],
    ["provider", modelSelection],
  ] as const)(
    "delivers a queued monitor update from %s after conversation selection %j",
    ([creationSource, currentSelection]) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const threadId = ThreadId.make(
          `runtime-layer-queue-current-conversation-${creationSource}-${currentSelection.instanceId}`,
        );
        yield* orchestrator.dispatch(
          commands.threadCreate({
            commandId: CommandId.make(`${threadId}:create`),
            threadId,
            projectId: ProjectId.make(`${threadId}:project`),
            title: "Current conversation",
            modelSelection,
            worktreePath: process.cwd(),
          }),
        );
        for (const type of ["start_immediately", "queue_after_active"] as const) {
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`${threadId}:${type}`),
            messageId: MessageId.make(`${threadId}:${type}`),
            threadId,
            text: type,
            attachments: [],
            createdBy: "agent",
            creationSource,
            dispatchMode: { type },
            ...(type === "queue_after_active"
              ? {
                  notification: {
                    source: { kind: "monitor" as const },
                    outcome: "updated" as const,
                    summary: "PR update",
                  },
                }
              : {}),
          });
        }
        const before = yield* orchestrator.getThreadProjection(threadId);
        const [active, queued] = before.runs;
        assert.isDefined(active);
        assert.isDefined(queued);
        const now = yield* DateTime.now;
        const current = {
          ...before.providerThreads[0]!,
          id: ProviderThreadId.make(`${threadId}:current`),
          updatedAt: now,
        };
        yield* orchestrator.dispatch({
          type: "thread.model-selection.set",
          commandId: CommandId.make(`${threadId}:select-current`),
          threadId,
          modelSelection: currentSelection,
        });
        yield* eventSink.write({
          events: [
            testEvents.runUpdated({
              id: `${threadId}:completed`,
              threadId,
              runId: active.id,
              occurredAt: now,
              payload: { ...active, status: "completed", completedAt: now },
            }),
            testEvents.providerThreadUpdated({
              id: `${threadId}:conversation`,
              threadId,
              occurredAt: now,
              payload: current,
            }),
          ],
        });
        const expectedThreadId =
          creationSource === "provider" ? queued.providerThreadId : current.id;
        yield* orchestrator.resumeQueuedRuns;
        const after = yield* orchestrator.getThreadProjection(threadId);
        const delivered = after.runs.find((run) => run.id === queued.id)!;
        assert.equal(delivered.status, "starting");
        assert.deepEqual(delivered.modelSelection, modelSelection);
        assert.equal(delivered.providerInstanceId, modelSelection.instanceId);
        assert.equal(
          after.attempts.find((attempt) => attempt.id === delivered.activeAttemptId)
            ?.providerInstanceId,
          modelSelection.instanceId,
        );
        assert.equal(delivered.providerThreadId, expectedThreadId);
        assert.equal(after.thread.activeProviderThreadId, expectedThreadId);
        assert.equal(
          after.attempts.find((attempt) => attempt.id === delivered.activeAttemptId)
            ?.providerThreadId,
          expectedThreadId,
        );
        const root = after.nodes.find((node) => node.id === delivered.rootNodeId)!;
        assert.equal(root.providerThreadId, expectedThreadId);
        assert.equal(
          after.checkpointScopes.find((scope) => scope.id === root.checkpointScopeId)
            ?.providerThreadId,
          expectedThreadId,
        );
      }),
  );

  it.effect.each([
    { ...modelSelection, model: "gpt-5.5", options: [{ id: "reasoningEffort", value: "high" }] },
  ])(
    "starts a queued delegated completion on a selection set while it waited: %j",
    (newerSelection) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const threadId = ThreadId.make(
          `runtime-layer-queued-delegated-completion-selection-${newerSelection.instanceId}`,
        );
        const taskId = NodeId.make(`${threadId}:task`);
        const completionMessageId = MessageId.make(`${threadId}:completion`);
        yield* orchestrator.dispatch(
          commands.threadCreate({
            commandId: CommandId.make(`${threadId}:create`),
            threadId,
            projectId: ProjectId.make(`${threadId}:project`),
            title: "Delegated completion selection",
            modelSelection,
            worktreePath: process.cwd(),
          }),
        );
        yield* orchestrator.dispatch(
          commands.messageDispatch({
            commandId: CommandId.make(`${threadId}:active`),
            threadId,
            messageId: MessageId.make(`${threadId}:active`),
            text: "Delegate a task",
            modelSelection,
          }),
        );
        const active = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
        const now = yield* DateTime.now;
        yield* eventSink.write({
          events: [
            testEvents.runUpdated({
              id: `${threadId}:cohort`,
              threadId,
              runId: active.id,
              occurredAt: now,
              payload: {
                ...active,
                delegatedCompletion: {
                  disposition: "open",
                  nextGeneration: 2,
                  delivery: { messageId: completionMessageId, generation: 1, taskIds: [taskId] },
                },
              },
            }),
          ],
        });
        yield* orchestrator.dispatch(
          commands.messageDispatch({
            commandId: CommandId.make(`${threadId}:completion`),
            threadId,
            messageId: completionMessageId,
            text: "Delegated task finished",
            dispatchMode: { type: "queue_after_active" },
            createdBy: "agent",
            creationSource: "server",
            delegatedCompletion: { parentRunId: active.id, generation: 1, taskIds: [taskId] },
          }),
        );
        yield* orchestrator.dispatch({
          type: "thread.model-selection.set",
          commandId: CommandId.make(`${threadId}:select-newer`),
          threadId,
          modelSelection: newerSelection,
        });
        const waiting = yield* orchestrator.getThreadProjection(threadId);
        yield* eventSink.write({
          events: [
            testEvents.runUpdated({
              id: `${threadId}:completed`,
              threadId,
              runId: active.id,
              occurredAt: now,
              payload: {
                ...waiting.runs.find((run) => run.id === active.id)!,
                status: "completed",
                completedAt: now,
              },
            }),
          ],
        });
        yield* orchestrator.resumeQueuedRuns;
        const after = yield* orchestrator.getThreadProjection(threadId);
        const delivered = after.runs.find((run) => run.userMessageId === completionMessageId)!;
        assert.equal(delivered.status, "starting");
        assert.deepEqual(delivered.modelSelection, newerSelection);
        assert.equal(
          after.attempts.find((attempt) => attempt.id === delivered.activeAttemptId)
            ?.providerInstanceId,
          newerSelection.instanceId,
        );
        assert.deepEqual(after.thread.modelSelection, newerSelection);
      }),
  );

  it.effect("keeps a model picked ahead of a queued agent message that names none", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const threadId = ThreadId.make("runtime-layer-queued-agent-message-model-pick");
      const pickedSelection = { ...modelSelection, model: "gpt-5.5" };
      yield* orchestrator.dispatch(
        commands.threadCreate({
          commandId: CommandId.make(`${threadId}:create`),
          threadId,
          projectId: ProjectId.make(`${threadId}:project`),
          title: "Queued model pick",
          modelSelection,
          worktreePath: process.cwd(),
        }),
      );
      for (const [key, selection] of [
        ["active", modelSelection],
        ["picked", pickedSelection],
      ] as const) {
        yield* orchestrator.dispatch(
          commands.messageDispatch({
            commandId: CommandId.make(`${threadId}:${key}`),
            threadId,
            messageId: MessageId.make(`${threadId}:${key}`),
            text: key,
            modelSelection: selection,
            dispatchMode: { type: key === "active" ? "start_immediately" : "queue_after_active" },
          }),
        );
      }
      // What t3_thread_send dispatches: no model of its own.
      yield* orchestrator.dispatch(
        commands.messageDispatch({
          commandId: CommandId.make(`${threadId}:agent`),
          threadId,
          messageId: MessageId.make(`${threadId}:agent`),
          text: "Message from another thread",
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "mcp",
        }),
      );
      const [active, picked, agent] = (yield* orchestrator.getThreadProjection(threadId)).runs;
      assert.isDefined(active);
      assert.isDefined(picked);
      assert.isDefined(agent);
      const now = yield* DateTime.now;
      for (const runId of [active.id, picked.id]) {
        const current = yield* orchestrator.getThreadProjection(threadId);
        yield* eventSink.write({
          events: [
            testEvents.runUpdated({
              id: `${runId}:completed`,
              threadId,
              runId,
              occurredAt: now,
              payload: {
                ...current.runs.find((run) => run.id === runId)!,
                status: "completed",
                completedAt: now,
              },
            }),
          ],
        });
        yield* orchestrator.resumeQueuedRuns;
      }
      const after = yield* orchestrator.getThreadProjection(threadId);
      const delivered = after.runs.find((run) => run.id === agent.id)!;
      assert.equal(delivered.status, "starting");
      assert.deepEqual(delivered.modelSelection, pickedSelection);
      assert.deepEqual(after.thread.modelSelection, pickedSelection);
    }),
  );

  it.effect(
    "starts a queued agent message that names no model on a pick made while it waited",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const threadId = ThreadId.make("runtime-layer-queued-agent-message-later-pick");
        const pickedSelection = { ...modelSelection, model: "gpt-5.5" };
        yield* orchestrator.dispatch(
          commands.threadCreate({
            commandId: CommandId.make(`${threadId}:create`),
            threadId,
            projectId: ProjectId.make(`${threadId}:project`),
            title: "Pick while an agent message waits",
            modelSelection,
            worktreePath: process.cwd(),
          }),
        );
        yield* orchestrator.dispatch(
          commands.messageDispatch({
            commandId: CommandId.make(`${threadId}:active`),
            threadId,
            messageId: MessageId.make(`${threadId}:active`),
            text: "active",
            modelSelection,
          }),
        );
        yield* orchestrator.dispatch(
          commands.messageDispatch({
            commandId: CommandId.make(`${threadId}:agent`),
            threadId,
            messageId: MessageId.make(`${threadId}:agent`),
            text: "Message from another thread",
            dispatchMode: { type: "queue_after_active" },
            createdBy: "agent",
            creationSource: "mcp",
          }),
        );
        yield* orchestrator.dispatch({
          type: "thread.model-selection.set",
          commandId: CommandId.make(`${threadId}:pick`),
          threadId,
          modelSelection: pickedSelection,
        });
        const [active, agent] = (yield* orchestrator.getThreadProjection(threadId)).runs;
        assert.isDefined(active);
        assert.isDefined(agent);
        const now = yield* DateTime.now;
        const current = yield* orchestrator.getThreadProjection(threadId);
        yield* eventSink.write({
          events: [
            testEvents.runUpdated({
              id: `${active.id}:completed`,
              threadId,
              runId: active.id,
              occurredAt: now,
              payload: {
                ...current.runs.find((run) => run.id === active.id)!,
                status: "completed",
                completedAt: now,
              },
            }),
          ],
        });
        yield* orchestrator.resumeQueuedRuns;
        const after = yield* orchestrator.getThreadProjection(threadId);
        const delivered = after.runs.find((run) => run.id === agent.id)!;
        assert.equal(delivered.status, "starting");
        assert.deepEqual(after.thread.modelSelection, pickedSelection);
        assert.deepEqual(delivered.modelSelection, pickedSelection);
      }),
  );

  it.effect("keeps a buffered provider wake on its own provider behind a queued pick", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make("runtime-layer-buffered-wake-behind-queued-pick");
      yield* orchestrator.dispatch(
        commands.threadCreate({
          commandId: CommandId.make(`${threadId}:create`),
          threadId,
          projectId: ProjectId.make(`${threadId}:project`),
          title: "Buffered wake behind a pick",
          modelSelection,
          worktreePath: process.cwd(),
        }),
      );
      for (const [key, selection] of [
        ["active", modelSelection],
        ["picked", { ...modelSelection, instanceId: alternateInstanceId }],
      ] as const) {
        yield* orchestrator.dispatch(
          commands.messageDispatch({
            commandId: CommandId.make(`${threadId}:${key}`),
            threadId,
            messageId: MessageId.make(`${threadId}:${key}`),
            text: key,
            modelSelection: selection,
            dispatchMode: { type: key === "active" ? "start_immediately" : "queue_after_active" },
          }),
        );
      }
      yield* orchestrator.dispatch(
        commands.messageDispatch({
          commandId: CommandId.make(`${threadId}:wake`),
          threadId,
          messageId: MessageId.make(`${threadId}:wake`),
          text: "Background activity updated",
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "provider",
          notification: {
            source: { kind: "background_task" },
            outcome: "updated",
            summary: "Background activity updated",
          },
        }),
      );
      const projection = yield* orchestrator.getThreadProjection(threadId);
      const active = projection.runs.find(
        (run) => run.userMessageId === MessageId.make(`${threadId}:active`),
      );
      const wake = projection.runs.find(
        (run) => run.userMessageId === MessageId.make(`${threadId}:wake`),
      );
      assert.deepEqual(wake?.modelSelection, modelSelection);
      assert.equal(wake?.providerThreadId, active?.providerThreadId);
    }),
  );

  it.effect.each(["", "pause", "resume", "clear", "edit"])(
    "refuses unsupported Antigravity goal controls: %s",
    (control) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const threadId = ThreadId.make(`antigravity-goal-control-${control}`);
        yield* orchestrator.dispatch(
          commands.threadCreate({
            commandId: CommandId.make(`${threadId}:create`),
            threadId,
            projectId: ProjectId.make(`${threadId}:project`),
            title: "Native goal",
            modelSelection: { ...modelSelection, instanceId: antigravityInstanceId },
            worktreePath: process.cwd(),
          }),
        );
        const sequence = yield* orchestrator.getThreadEventSequence(threadId);
        const refused = yield* Effect.flip(
          orchestrator.dispatch(
            commands.messageDispatch({
              commandId: CommandId.make(`${threadId}:goal`),
              threadId,
              messageId: MessageId.make(`${threadId}:goal`),
              text: `/goal ${control}`,
            }),
          ),
        );
        assert.instanceOf(refused, Orchestrator.OrchestratorDispatchError);
        assert.equal(
          refused.cause,
          "Antigravity accepts /goal followed by an objective. Interrupt the running turn, then ask Antigravity to stop the current goal.",
        );
        assert.equal(yield* orchestrator.getThreadEventSequence(threadId), sequence);
      }),
  );

  it.effect("checks a queued goal pause against the model picked ahead of it", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make("runtime-layer-goal-pause-behind-queued-pick");
      const claudeSelection = { ...modelSelection, instanceId: claudeInstanceId };
      yield* orchestrator.dispatch(
        commands.threadCreate({
          commandId: CommandId.make(`${threadId}:create`),
          threadId,
          projectId: ProjectId.make(`${threadId}:project`),
          title: "Goal pause behind a pick",
          modelSelection: claudeSelection,
          worktreePath: process.cwd(),
        }),
      );
      for (const [key, selection] of [
        ["active", claudeSelection],
        ["picked", modelSelection],
      ] as const) {
        yield* orchestrator.dispatch(
          commands.messageDispatch({
            commandId: CommandId.make(`${threadId}:${key}`),
            threadId,
            messageId: MessageId.make(`${threadId}:${key}`),
            text: key,
            modelSelection: selection,
            dispatchMode: { type: key === "active" ? "start_immediately" : "queue_after_active" },
          }),
        );
      }
      const sendGoal = (key: string, text: string, deliveryIntent?: "auto") =>
        orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`${threadId}:${key}`),
          threadId,
          messageId: MessageId.make(`${threadId}:${key}`),
          text,
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          ...(deliveryIntent === undefined ? {} : { deliveryIntent }),
          createdBy: "agent",
          creationSource: "mcp",
        });
      // It runs after the pick, on a provider that can pause goals.
      yield* sendGoal("pause", "/goal pause");
      // A resume stops the active run and starts before the pick, so the thread's
      // Claude instance still refuses it.
      const sequence = yield* orchestrator.getThreadEventSequence(threadId);
      const refused = yield* Effect.flip(sendGoal("resume", "/goal resume", "auto"));
      assert.instanceOf(refused, Orchestrator.OrchestratorDispatchError);
      assert.equal(
        refused.cause,
        "Claude goals cannot be paused or resumed. Send /goal clear to remove the goal.",
      );
      assert.equal(yield* orchestrator.getThreadEventSequence(threadId), sequence);

      const pause = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
        (run) => run.userMessageId === MessageId.make(`${threadId}:pause`),
      );
      assert.deepEqual(pause?.modelSelection, modelSelection);
    }),
  );

  it.effect.each([
    { ...modelSelection, model: "gpt-5.5", options: [{ id: "reasoningEffort", value: "high" }] },
    { instanceId: alternateInstanceId, model: "gpt-5.5" },
  ])(
    "starts a queued scheduled delivery on a selection set while it waited: %j",
    (newerSelection) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const threadId = ThreadId.make(
          `runtime-layer-queued-scheduled-selection-${newerSelection.instanceId}-${"options" in newerSelection}`,
        );
        const scheduledMessageId = MessageId.make(`${threadId}:scheduled`);
        yield* orchestrator.dispatch(
          commands.threadCreate({
            commandId: CommandId.make(`${threadId}:create`),
            threadId,
            projectId: ProjectId.make(`${threadId}:project`),
            title: "Scheduled delivery selection",
            modelSelection,
            worktreePath: process.cwd(),
          }),
        );
        yield* orchestrator.dispatch(
          commands.messageDispatch({
            commandId: CommandId.make(`${threadId}:active`),
            threadId,
            messageId: MessageId.make(`${threadId}:active`),
            text: "Busy",
            modelSelection,
          }),
        );
        const active = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
        // Bound scheduled tasks send like ScheduledTaskService: no model of their own.
        yield* orchestrator.dispatch(
          commands.messageDispatch({
            commandId: CommandId.make(`${threadId}:scheduled`),
            threadId,
            messageId: scheduledMessageId,
            scheduledTaskId: ScheduledTaskId.make(`${threadId}:task`),
            text: "Scheduled prompt",
            dispatchMode: { type: "queue_after_active" },
          }),
        );
        const queued = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
          (run) => run.userMessageId === scheduledMessageId,
        )!;
        assert.equal(queued.status, "queued");
        assert.deepEqual(queued.modelSelection, modelSelection);
        // Stop holds the queue; a thread changes instance only while no run is active.
        yield* orchestrator.dispatch({
          type: "run.interrupt",
          commandId: CommandId.make(`${threadId}:stop`),
          threadId,
          runId: active.id,
          holdQueue: true,
        });
        yield* orchestrator.dispatch({
          type: "thread.model-selection.set",
          commandId: CommandId.make(`${threadId}:select-newer`),
          threadId,
          modelSelection: newerSelection,
        });
        yield* orchestrator.dispatch({
          type: "queue.resume",
          commandId: CommandId.make(`${threadId}:resume`),
          threadId,
        });
        yield* orchestrator.resumeQueuedRuns;
        const after = yield* orchestrator.getThreadProjection(threadId);
        const delivered = after.runs.find((run) => run.userMessageId === scheduledMessageId)!;
        assert.equal(delivered.status, "starting");
        assert.deepEqual(delivered.modelSelection, newerSelection);
        assert.equal(
          after.attempts.find((attempt) => attempt.id === delivered.activeAttemptId)
            ?.providerInstanceId,
          newerSelection.instanceId,
        );
        assert.deepEqual(after.thread.modelSelection, newerSelection);
        assert.equal(after.thread.providerInstanceId, newerSelection.instanceId);
      }),
  );

  it.effect(
    "starts a queued scheduled delivery that pinned a model on its pin after the thread moved",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const threadId = ThreadId.make("runtime-layer-queued-scheduled-pinned-selection");
        const scheduledMessageId = MessageId.make(`${threadId}:scheduled`);
        const pinnedSelection = { instanceId: modelSelection.instanceId, model: "gpt-5.5" };
        yield* orchestrator.dispatch(
          commands.threadCreate({
            commandId: CommandId.make(`${threadId}:create`),
            threadId,
            projectId: ProjectId.make(`${threadId}:project`),
            title: "Pinned scheduled selection",
            modelSelection,
            worktreePath: process.cwd(),
          }),
        );
        yield* orchestrator.dispatch(
          commands.messageDispatch({
            commandId: CommandId.make(`${threadId}:active`),
            threadId,
            messageId: MessageId.make(`${threadId}:active`),
            text: "Busy",
            modelSelection,
          }),
        );
        const active = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
        // A task that pins a model names it on the delivery, as a fresh-thread launch seeds it.
        yield* orchestrator.dispatch(
          commands.messageDispatch({
            commandId: CommandId.make(`${threadId}:scheduled`),
            threadId,
            messageId: scheduledMessageId,
            scheduledTaskId: ScheduledTaskId.make(`${threadId}:task`),
            modelSelection: pinnedSelection,
            text: "Pinned scheduled prompt",
            dispatchMode: { type: "queue_after_active" },
          }),
        );
        const queued = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
          (run) => run.userMessageId === scheduledMessageId,
        )!;
        assert.equal(queued.status, "queued");
        assert.deepEqual(queued.modelSelection, pinnedSelection);
        // Stop holds the queue; a thread changes instance only while no run is active.
        yield* orchestrator.dispatch({
          type: "run.interrupt",
          commandId: CommandId.make(`${threadId}:stop`),
          threadId,
          runId: active.id,
          holdQueue: true,
        });
        // The user moves the thread off the pinned model while the delivery is held.
        const movedSelection = { instanceId: alternateInstanceId, model: "gpt-5.5" };
        yield* orchestrator.dispatch({
          type: "thread.model-selection.set",
          commandId: CommandId.make(`${threadId}:select-moved`),
          threadId,
          modelSelection: movedSelection,
        });
        yield* orchestrator.dispatch({
          type: "queue.resume",
          commandId: CommandId.make(`${threadId}:resume`),
          threadId,
        });
        yield* orchestrator.resumeQueuedRuns;
        const after = yield* orchestrator.getThreadProjection(threadId);
        const delivered = after.runs.find((run) => run.userMessageId === scheduledMessageId)!;
        assert.equal(delivered.status, "starting");
        // The pin wins: the run starts on the selection the delivery named, not the thread's later pick.
        assert.deepEqual(delivered.modelSelection, pinnedSelection);
        assert.equal(
          after.attempts.find((attempt) => attempt.id === delivered.activeAttemptId)
            ?.providerInstanceId,
          pinnedSelection.instanceId,
        );
        // Pinned tasks keep today's behaviour: the thread follows the run's selection back.
        assert.deepEqual(after.thread.modelSelection, pinnedSelection);
      }),
  );

  it.effect(
    "starts a fresh scheduled delivery on a new provider thread after a provider switch",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const threadId = ThreadId.make("runtime-layer-fresh-scheduled-provider-thread");
        const switchedSelection = { instanceId: alternateInstanceId, model: "gpt-5.5" };
        const scheduledMessageId = MessageId.make(`${threadId}:scheduled`);
        yield* orchestrator.dispatch(
          commands.threadCreate({
            commandId: CommandId.make(`${threadId}:create`),
            threadId,
            projectId: ProjectId.make(`${threadId}:project`),
            title: "Fresh scheduled provider thread",
            modelSelection,
            worktreePath: process.cwd(),
          }),
        );
        yield* orchestrator.dispatch(
          commands.messageDispatch({
            commandId: CommandId.make(`${threadId}:active`),
            threadId,
            messageId: MessageId.make(`${threadId}:active`),
            text: "Busy",
            modelSelection,
          }),
        );
        const active = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
        yield* orchestrator.dispatch(
          commands.messageDispatch({
            commandId: CommandId.make(`${threadId}:scheduled`),
            threadId,
            messageId: scheduledMessageId,
            scheduledTaskId: ScheduledTaskId.make(`${threadId}:task`),
            text: "Scheduled prompt",
            freshContext: true,
            dispatchMode: { type: "queue_after_active" },
          }),
        );
        const queuedProjection = yield* orchestrator.getThreadProjection(threadId);
        const queued = queuedProjection.runs.find(
          (run) => run.userMessageId === scheduledMessageId,
        )!;
        // The queue reserved an unused provider thread on the original instance.
        const reserved = queuedProjection.providerThreads.find(
          (providerThread) => providerThread.id === queued.providerThreadId,
        )!;
        assert.equal(reserved.providerInstanceId, modelSelection.instanceId);
        assert.isNull(reserved.firstRunOrdinal);
        assert.isNull(reserved.nativeThreadRef);
        // Stop holds the queue; a thread changes instance only while no run is active.
        yield* orchestrator.dispatch({
          type: "run.interrupt",
          commandId: CommandId.make(`${threadId}:stop`),
          threadId,
          runId: active.id,
          holdQueue: true,
        });
        yield* orchestrator.dispatch({
          type: "thread.model-selection.set",
          commandId: CommandId.make(`${threadId}:select-switched`),
          threadId,
          modelSelection: switchedSelection,
        });
        yield* orchestrator.dispatch({
          type: "queue.resume",
          commandId: CommandId.make(`${threadId}:resume`),
          threadId,
        });
        yield* orchestrator.resumeQueuedRuns;

        const after = yield* orchestrator.getThreadProjection(threadId);
        const delivered = after.runs.find((run) => run.userMessageId === scheduledMessageId)!;
        assert.equal(delivered.status, "starting");
        assert.isTrue(delivered.freshContext === true);
        assert.notEqual(delivered.providerThreadId, reserved.id);
        assert.equal(
          after.providerThreads.find(
            (providerThread) => providerThread.id === delivered.providerThreadId,
          )?.providerInstanceId,
          switchedSelection.instanceId,
        );
        assert.equal(
          after.providerThreads.find((providerThread) => providerThread.id === reserved.id)
            ?.providerInstanceId,
          modelSelection.instanceId,
        );
      }),
  );

  it.effect("defers a provider-switch handoff start with its workspace and selection", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make("runtime-layer-deferred-provider-switch");
      const switchedSelection = { instanceId: alternateInstanceId, model: "gpt-5.5" };
      const deferredMessageId = MessageId.make(`${threadId}:deferred`);
      const workspaceStrategy = { type: "worktree" as const, baseRef: "main" };
      yield* orchestrator.dispatch(
        commands.threadCreate({
          commandId: CommandId.make(`${threadId}:create`),
          threadId,
          projectId: ProjectId.make(`${threadId}:project`),
          title: "Deferred provider switch",
          modelSelection,
          worktreePath: process.cwd(),
        }),
      );
      yield* orchestrator.dispatch(
        commands.messageDispatch({
          commandId: CommandId.make(`${threadId}:first`),
          threadId,
          messageId: MessageId.make(`${threadId}:first`),
          text: "First",
          modelSelection,
        }),
      );
      const first = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
      yield* orchestrator.dispatch({
        type: "run.interrupt",
        commandId: CommandId.make(`${threadId}:stop`),
        threadId,
        runId: first.id,
      });
      yield* orchestrator.dispatch({
        type: "thread.model-selection.set",
        commandId: CommandId.make(`${threadId}:select-switched`),
        threadId,
        modelSelection: switchedSelection,
      });
      // The thread's provider thread belongs to the old instance, so this start takes the
      // provider-switch handoff path rather than the direct start path.
      yield* orchestrator.dispatch(
        commands.messageDispatch({
          commandId: CommandId.make(`${threadId}:deferred`),
          threadId,
          messageId: deferredMessageId,
          scheduledTaskId: ScheduledTaskId.make(`${threadId}:task`),
          text: "Deferred prompt",
          dispatchMode: { type: "defer_start", workspaceStrategy },
        }),
      );

      const projection = yield* orchestrator.getThreadProjection(threadId);
      const deferred = projection.runs.find((run) => run.userMessageId === deferredMessageId)!;
      assert.equal(deferred.providerInstanceId, switchedSelection.instanceId);
      assert.equal(deferred.status, "preparing");
      assert.deepStrictEqual(deferred.workspacePreparation, workspaceStrategy);
      assert.isTrue(
        projection.messages.find((message) => message.id === deferredMessageId)
          ?.followsThreadSelection,
      );
      // `prepared-run.release` creates the checkpoint scope once the workspace is ready.
      assert.isNull(
        projection.nodes.find((node) => node.id === deferred.rootNodeId)?.checkpointScopeId,
      );
      assert.isTrue(
        projection.turnItems.some(
          (item) =>
            item.runId === deferred.id &&
            item.type === "command_execution" &&
            item.input === "Preparing workspace",
        ),
      );
      assert.deepEqual(yield* providerStartsFor(threadId, deferred.id), []);

      yield* orchestrator.dispatch({
        type: "prepared-run.release",
        commandId: CommandId.make(`${threadId}:release`),
        threadId,
        runId: deferred.id,
      });
      const released = yield* orchestrator.getThreadProjection(threadId);
      const started = released.runs.find((run) => run.id === deferred.id)!;
      assert.equal(started.status, "starting");
      assert.equal(started.providerInstanceId, switchedSelection.instanceId);
      assert.equal(
        released.providerThreads.find((thread) => thread.id === started.providerThreadId)
          ?.providerInstanceId,
        switchedSelection.instanceId,
      );
      const scopeId = released.nodes.find(
        (node) => node.id === started.rootNodeId,
      )?.checkpointScopeId;
      assert.equal(
        released.checkpointScopes.find((scope) => scope.id === scopeId)?.cwd,
        released.thread.worktreePath,
      );
      assert.deepEqual(yield* providerStartsFor(threadId, deferred.id), [`${threadId}:release`]);
    }),
  );

  it.effect(
    "prepares a queued deferred run's workspace on release before its provider starts",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const threadId = ThreadId.make("runtime-layer-queued-deferred-workspace");
        const workspaceStrategy = { type: "worktree" as const, baseRef: "main" };
        const { send, end } = yield* queueTestThread(threadId);
        yield* send("active", "user", true);
        const deferredMessageId = MessageId.make(`${threadId}:deferred`);
        yield* orchestrator.dispatch(
          commands.messageDispatch({
            commandId: CommandId.make(`${threadId}:deferred`),
            threadId,
            messageId: deferredMessageId,
            text: "Deferred prompt",
            modelSelection,
            dispatchMode: { type: "defer_start", workspaceStrategy },
          }),
        );
        const deferredRun = Effect.map(orchestrator.getThreadProjection(threadId), ({ runs }) =>
          runs.find((run) => run.userMessageId === deferredMessageId)!,
        );
        const queued = yield* deferredRun;
        assert.equal(queued.status, "queued");
        assert.deepStrictEqual(queued.workspacePreparation, workspaceStrategy);

        yield* end("active", "completed");
        yield* eventSink.stream({ threadId, afterSequence: 0, eventType: "run.updated" }).pipe(
          Stream.filter(
            (stored) =>
              stored.event.type === "run.updated" &&
              stored.event.payload.id === queued.id &&
              stored.event.payload.status === "preparing",
          ),
          Stream.runHead,
        );
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        assert.deepEqual(
          (yield* outbox.listByCommandId(
            CommandId.make(`command:queued-workspace-preparation:${queued.id}`),
          )).map((effect) => effect.request),
          [{ type: "run.workspace.prepare", runId: queued.id }],
        );
        assert.deepEqual(yield* providerStartsFor(threadId, queued.id), []);

        yield* orchestrator.dispatch({
          type: "prepared-run.release",
          commandId: CommandId.make(`${threadId}:release`),
          threadId,
          runId: queued.id,
        });
        assert.equal((yield* deferredRun).status, "starting");
        assert.deepEqual(yield* providerStartsFor(threadId, queued.id), [`${threadId}:release`]);

        const sql = yield* SqlClient.SqlClient;
        yield* sql`
          UPDATE orchestration_v2_effect_outbox SET status = 'succeeded', attempt_count = 1
          WHERE thread_id = ${threadId} AND effect_type = 'run.workspace.prepare'
        `;
        yield* (yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService).reconcile(
          "startup",
        );
        assert.deepInclude(yield* deferredRun, { status: "queued", queueHeld: true });
        yield* orchestrator.dispatch({
          type: "queue.resume",
          commandId: CommandId.make(`${threadId}:resume`),
          threadId,
        });
        assert.equal((yield* deferredRun).status, "starting");
        const starts = yield* outbox.listByCommandId(
          CommandId.make(`command:system:start-queued:${queued.id}`),
        );
        assert.deepEqual(
          starts.filter((effect) => effect.status === "pending").map((effect) => effect.request),
          [{ type: "provider-turn.start", runId: queued.id }],
        );
      }),
  );

  it.effect("keeps the queue after a user interrupts the active run", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make("runtime-layer-interrupted-queue");
      yield* orchestrator.dispatch(
        commands.threadCreate({
          commandId: CommandId.make(`${threadId}:create`),
          threadId,
          projectId: ProjectId.make(`${threadId}:project`),
          title: "Interrupted queue",
          modelSelection,
          worktreePath: process.cwd(),
        }),
      );
      for (const [index, text] of ["Active", "Queued"].entries()) {
        yield* orchestrator.dispatch(
          commands.messageDispatch({
            commandId: CommandId.make(`${threadId}:message:${index}`),
            threadId,
            messageId: MessageId.make(`${threadId}:message:${index}`),
            text,
            modelSelection,
            dispatchMode: { type: index === 0 ? "start_immediately" : "queue_after_active" },
          }),
        );
      }
      const before = yield* orchestrator.getThreadProjection(threadId);
      const activeRun = before.runs[0]!;
      const queuedRun = before.runs[1]!;
      yield* orchestrator.dispatch({
        type: "run.interrupt",
        commandId: CommandId.make(`${threadId}:interrupt`),
        threadId,
        runId: activeRun.id,
        holdQueue: true,
      });

      yield* orchestrator.resumeQueuedRuns;
      const after = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(after.runs.find((run) => run.id === activeRun.id)?.status, "interrupted");
      assert.equal(after.runs.find((run) => run.id === queuedRun.id)?.status, "queued");
      assert.isTrue(after.runs.find((run) => run.id === queuedRun.id)?.queueHeld);
      assert.isFalse(after.turnItems.some((item) => item.runId === queuedRun.id));
    }),
  );

  it.effect("places held queued messages after a continuation that started first", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const threadId = ThreadId.make("runtime-layer-continuation-before-queue");
      const messageId = (key: string) => MessageId.make(`${threadId}:${key}`);
      yield* orchestrator.dispatch(
        commands.threadCreate({
          commandId: CommandId.make(`${threadId}:create`),
          threadId,
          projectId: ProjectId.make(`${threadId}:project`),
          title: "Continuation before queue",
          modelSelection,
          worktreePath: process.cwd(),
        }),
      );
      const dispatch = (key: string, start: boolean) =>
        orchestrator.dispatch(
          commands.messageDispatch({
            commandId: CommandId.make(`${threadId}:message:${key}`),
            threadId,
            messageId: messageId(key),
            text: key,
            modelSelection,
            dispatchMode: { type: start ? "start_immediately" : "queue_after_active" },
          }),
        );
      const runFor = (key: string) =>
        Effect.map(orchestrator.getThreadProjection(threadId), ({ runs }) => {
          const run = runs.find((candidate) => candidate.userMessageId === messageId(key));
          assert.isDefined(run);
          return run;
        });
      yield* dispatch("active", true);
      yield* dispatch("first-queued", false);
      yield* dispatch("second-queued", false);
      yield* orchestrator.dispatch({
        type: "run.interrupt",
        commandId: CommandId.make(`${threadId}:interrupt`),
        threadId,
        runId: (yield* runFor("active")).id,
        holdQueue: true,
      });
      yield* dispatch("continue", true);
      yield* orchestrator.dispatch({
        type: "queue.resume",
        commandId: CommandId.make(`${threadId}:resume`),
        threadId,
      });

      const startedRunIds = yield* Queue.unbounded<RunId>();
      const afterSequence = yield* orchestrator.getThreadEventSequence(threadId);
      yield* eventSink.stream({ threadId, afterSequence }).pipe(
        Stream.runForEach((stored) =>
          stored.event.type === "run.updated" && stored.event.payload.status === "starting"
            ? Queue.offer(startedRunIds, stored.event.payload.id)
            : Effect.void,
        ),
        Effect.forkScoped,
      );
      yield* Effect.yieldNow;
      const complete = (key: string) =>
        Effect.gen(function* () {
          const run = yield* runFor(key);
          const now = yield* DateTime.now;
          yield* eventSink.write({
            events: [
              {
                id: EventId.make(`${threadId}:${key}:completed`),
                type: "run.updated",
                threadId,
                runId: run.id,
                ...(run.rootNodeId === null ? {} : { nodeId: run.rootNodeId }),
                providerInstanceId: run.providerInstanceId,
                occurredAt: now,
                payload: { ...run, status: "completed", startedAt: now, completedAt: now },
              },
            ],
          });
        });

      yield* complete("continue");
      assert.equal(yield* Queue.take(startedRunIds), (yield* runFor("first-queued")).id);
      yield* complete("first-queued");
      assert.equal(yield* Queue.take(startedRunIds), (yield* runFor("second-queued")).id);

      const keys = ["active", "continue", "first-queued", "second-queued"];
      const runs = yield* Effect.forEach(keys, runFor);
      const ordinals = runs.map((run) => run.ordinal);
      assert.deepEqual(
        ordinals,
        ordinals.toSorted((left, right) => left - right),
      );
      const { turnItems } = yield* orchestrator.getThreadProjection(threadId);
      const userItems = turnItems.filter((item) => item.type === "user_message");
      assert.deepEqual(
        userItems.map((item) => item.messageId),
        keys.map(messageId),
      );
    }),
  );

  it.effect.each([false, true])(
    "starts the queue before a send that arrives as the active run ends (worktree failed: %s)",
    (worktreeFailed) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
        const threadId = ThreadId.make(`runtime-layer-send-after-run-end-${worktreeFailed}`);
        const messageId = (key: string) => MessageId.make(`${threadId}:${key}`);
        yield* orchestrator.dispatch(
          commands.threadCreate({
            commandId: CommandId.make(`${threadId}:create`),
            threadId,
            projectId: ProjectId.make(`${threadId}:project`),
            title: "Send after run end",
            modelSelection,
            worktreePath: process.cwd(),
          }),
        );
        const dispatch = (key: string, start: boolean) =>
          orchestrator.dispatch(
            commands.messageDispatch({
              createdBy: "agent",
              creationSource: "server",
              commandId: CommandId.make(`${threadId}:message:${key}`),
              threadId,
              messageId: messageId(key),
              text: key,
              modelSelection,
              dispatchMode: { type: start ? "start_immediately" : "queue_after_active" },
            }),
          );
        const runFor = (key: string) =>
          Effect.map(orchestrator.getThreadProjection(threadId), ({ runs }) => {
            const run = runs.find((candidate) => candidate.userMessageId === messageId(key));
            assert.isDefined(run);
            return run;
          });
        yield* dispatch("active", true);
        yield* dispatch("queued", false);
        const active = yield* runFor("active");
        assert.equal((yield* runFor("queued")).status, "queued");

        // Hold the run-end handler before it takes the thread lock, as a busy handler stream
        // does, then let it run once and signal when its queue release has finished.
        const handlerHeld = yield* Deferred.make<void>();
        const releaseHandler = yield* Deferred.make<void>();
        const releaseAttempted = yield* Deferred.make<void>();
        let lockCalls = 0;
        let armed = false;
        const withLock = executor.withLock;
        const observeLock: ThreadCommandExecutor.ThreadCommandExecutor["Service"]["withLock"] = (
          key,
          effect,
        ) => {
          if (key !== threadId || !armed) return withLock(key, effect);
          lockCalls += 1;
          if (lockCalls === 1) {
            return Deferred.succeed(handlerHeld, undefined).pipe(
              Effect.andThen(Deferred.await(releaseHandler)),
              Effect.andThen(withLock(key, effect)),
            );
          }
          if (lockCalls === 3) {
            return withLock(key, effect).pipe(
              Effect.ensuring(Deferred.succeed(releaseAttempted, undefined)),
            );
          }
          return withLock(key, effect);
        };
        const lockSpy = vi.spyOn(executor, "withLock").mockImplementation(observeLock);
        yield* Effect.gen(function* () {
          armed = true;
          const now = yield* DateTime.now;
          const { thread } = yield* orchestrator.getThreadProjection(threadId);
          yield* eventSink.write({
            events: [
              // A failed worktree setup leaves the thread without its worktree.
              ...(worktreeFailed
                ? [
                    {
                      id: EventId.make(`${threadId}:worktree-missing`),
                      type: "thread.metadata-updated" as const,
                      threadId,
                      occurredAt: now,
                      payload: { ...thread, worktreePath: null },
                    },
                  ]
                : []),
              {
                id: EventId.make(`${threadId}:active:completed`),
                type: "run.updated",
                threadId,
                runId: active.id,
                ...(active.rootNodeId === null ? {} : { nodeId: active.rootNodeId }),
                providerInstanceId: active.providerInstanceId,
                occurredAt: now,
                payload: worktreeFailed
                  ? {
                      ...active,
                      status: "failed",
                      workspacePreparation: { type: "worktree", baseRef: "main" },
                      startedAt: null,
                      completedAt: now,
                    }
                  : { ...active, status: "completed", startedAt: now, completedAt: now },
              },
            ],
          });
          yield* Deferred.await(handlerHeld);
          yield* dispatch("newer", !worktreeFailed);
          // The thread is idle but has a queue, so the newer send waits behind it.
          assert.equal((yield* runFor("newer")).status, "queued");

          yield* Deferred.succeed(releaseHandler, undefined);
          yield* Deferred.await(releaseAttempted);
          const queued = yield* runFor("queued");
          if (worktreeFailed) {
            // Without a worktree the queue stays held instead of running in the project checkout.
            assert.equal(queued.status, "queued");
            assert.isTrue(queued.queueHeld);
          } else {
            assert.notEqual(queued.status, "queued");
          }
        }).pipe(Effect.ensuring(Effect.sync(() => lockSpy.mockRestore())));
      }),
  );

  it.effect.each([false, true])(
    "restarts a continuation that failed before its prompt, unless stopped (%s)",
    (stopped) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = ThreadId.make(`runtime-layer-continuation-start-retry-${stopped}`);
        const messageId = (key: string) => MessageId.make(`${threadId}:${key}`);
        yield* orchestrator.dispatch(
          commands.threadCreate({
            commandId: CommandId.make(`${threadId}:create`),
            threadId,
            projectId: ProjectId.make(`${threadId}:project`),
            title: "Continuation start retry",
            modelSelection,
            worktreePath: process.cwd(),
          }),
        );
        const runFor = (key: string) =>
          Effect.map(orchestrator.getThreadProjection(threadId), ({ runs }) =>
            runs.find((candidate) => candidate.userMessageId === messageId(key)),
          );
        const write = (
          key: string,
          payload: OrchestrationV2Run,
          extra: Parameters<typeof eventSink.write>[0]["events"] = [],
        ) =>
          Effect.gen(function* () {
            const now = yield* DateTime.now;
            yield* eventSink.write({
              events: [
                ...extra,
                testEvents.runUpdated({
                  id: `${threadId}:${key}`,
                  threadId,
                  runId: payload.id,
                  providerInstanceId: payload.providerInstanceId,
                  occurredAt: now,
                  payload: { ...payload, startedAt: now, completedAt: now },
                }),
              ],
            });
          });
        yield* orchestrator.dispatch(
          commands.messageDispatch({
            commandId: CommandId.make(`${threadId}:message:cut`),
            threadId,
            messageId: messageId("cut"),
            text: "Work that the restart cut",
            modelSelection,
          }),
        );
        const cut = (yield* runFor("cut"))!;
        yield* write("cut:cancelled", { ...cut, status: "cancelled" });
        yield* eventSink.writeWithEffects({
          events: [],
          effects: [
            {
              id: `effect:restart-continuation:${cut.id}`,
              commandId: CommandId.make(`${threadId}:crash-recovery`),
              threadId,
              request: {
                type: "provider-runtime.continue",
                sourceRunId: cut.id,
                processLossCount: 2,
              },
            },
          ],
        });
        yield* orchestrator.dispatch(
          commands.messageDispatch({
            createdBy: "agent",
            creationSource: "server",
            commandId: CommandId.make(`${threadId}:message:continuation`),
            threadId,
            messageId: messageId("continuation"),
            text: "Continue where you left off.",
            modelSelection,
            restartContinuationOfRunId: cut.id,
          }),
        );
        yield* orchestrator.dispatch(
          commands.messageDispatch({
            commandId: CommandId.make(`${threadId}:message:queued`),
            threadId,
            messageId: messageId("queued"),
            text: "Queued behind the continuation",
            modelSelection,
            dispatchMode: { type: "queue_after_active" },
          }),
        );
        const continuation = (yield* runFor("continuation"))!;
        assert.isNotNull(continuation.rootNodeId);
        const queued = (yield* runFor("queued"))!;
        // The failure holds the queue after the reactor scheduled any retry.
        const held = yield* eventSink
          .stream({ threadId, afterSequence: yield* orchestrator.getThreadEventSequence(threadId) })
          .pipe(
            Stream.filter(
              (stored) =>
                stored.event.type === "run.updated" &&
                stored.event.payload.id === queued.id &&
                stored.event.payload.queueHeld === true,
            ),
            Stream.runHead,
            Effect.forkScoped,
          );
        yield* Effect.yieldNow;
        const now = yield* DateTime.now;
        yield* write("continuation:failed", { ...continuation, status: "failed" }, [
          testEvents.turnItemUpdated({
            id: `${threadId}:continuation:error`,
            runId: continuation.id,
            nodeId: continuation.rootNodeId,
            providerInstanceId: continuation.providerInstanceId,
            occurredAt: now,
            payload: turnItemFixture({
              id: TurnItemId.make(`${threadId}:continuation:error`),
              type: "error",
              threadId,
              runId: continuation.id,
              nodeId: continuation.rootNodeId,
              providerThreadId: continuation.providerThreadId,
              ordinal: 2,
              status: "failed",
              title: "Provider failure",
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              failure: {
                class: "provider_error",
                message: "Claude timed out while registering its MCP tools.",
                code: null,
                retryable: null,
              },
            }),
          }),
        ]);
        yield* Fiber.join(held);
        const retriesOf = Effect.map(orchestrator.getThreadProjection(threadId), ({ runs }) =>
          runs.filter((run) => run.restartContinuationOfRunId === continuation.id),
        );
        yield* worker.drain();
        assert.deepEqual(yield* retriesOf, [], "the retry waits out its backoff");
        const retryIntent = yield* (yield* EffectOutbox.EffectOutboxV2).get(
          `effect:restart-continuation:${continuation.id}`,
        );
        assert.deepEqual(Option.getOrUndefined(retryIntent)?.request, {
          type: "provider-runtime.continue",
          sourceRunId: continuation.id,
          processLossCount: 2,
        });
        if (stopped) {
          yield* orchestrator.dispatch({
            type: "thread.stop",
            commandId: CommandId.make(`${threadId}:stop`),
            threadId,
          });
        }
        yield* TestClock.adjust("61 seconds");
        yield* worker.drain();
        assert.lengthOf(yield* retriesOf, stopped ? 0 : 1);
      }),
  );

  it.effect.each([
    { trigger: "startup", started: true },
    { trigger: "shutdown", started: true },
    { trigger: "startup", started: false },
    { trigger: "shutdown", started: false },
  ] as const)(
    "preserves and holds queued messages across $trigger with started=$started until explicitly resumed",
    ({ trigger, started }) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
        const threadId = ThreadId.make(`queue-hold-${trigger}-${started}`);
        yield* orchestrator.dispatch(
          commands.threadCreate({
            commandId: CommandId.make(`${threadId}:create`),
            threadId,
            projectId: ProjectId.make(`${threadId}:project`),
            title: "Recover queue",
            modelSelection,
            worktreePath: process.cwd(),
          }),
        );
        for (const [index, text] of ["Active", "First queued", "Second queued"].entries()) {
          yield* orchestrator.dispatch(
            commands.messageDispatch({
              commandId: CommandId.make(`${threadId}:message:${index}`),
              threadId,
              messageId: MessageId.make(`${threadId}:message:${index}`),
              text,
              modelSelection,
              dispatchMode: { type: index === 0 ? "start_immediately" : "queue_after_active" },
            }),
          );
        }
        const before = yield* orchestrator.getThreadProjection(threadId);
        const source = before.runs[0]!;
        if (started) {
          yield* (yield* EventSink.EventSinkV2).write({
            events: [
              testEvents.runUpdated({
                id: `${threadId}:started`,
                threadId,
                occurredAt: yield* DateTime.now,
                payload: { ...source, status: "running", startedAt: yield* DateTime.now },
              }),
              testEvents.providerTurnUpdated({
                id: `${threadId}:accepted`,
                threadId,
                runId: source.id,
                occurredAt: yield* DateTime.now,
                payload: {
                  id: ProviderTurnId.make(`${threadId}:turn`),
                  providerThreadId: source.providerThreadId!,
                  nodeId: source.rootNodeId!,
                  runAttemptId: source.activeAttemptId,
                  nativeTurnRef: null,
                  ordinal: 1,
                  status: "running",
                  startedAt: yield* DateTime.now,
                  completedAt: null,
                },
              }),
            ],
          });
        }
        const queued = before.runs.filter((run) => run.status === "queued");
        assert.equal(queued.length, 2);
        yield* recovery.reconcile(trigger);
        yield* recovery.reconcile("startup");
        const maintenance = yield* ProjectionReplay.ProjectionReplay;
        assert.isTrue((yield* maintenance.rebuild).valid);
        assert.equal(yield* orchestrator.resumeQueuedRuns, 0);
        const held = yield* orchestrator.getThreadProjection(threadId);
        assert.deepEqual(
          held.runs.map((run) => run.status),
          [started ? "cancelled" : "queued", "queued", "queued"],
        );
        if (!started) {
          assert.deepInclude(
            held.runs.find((run) => run.id === source.id),
            {
              status: "queued",
              queueHeld: true,
              queuePosition: 1,
            },
          );
        }
        if (!started) {
          const prompt = held.turnItems.find(
            (item) => item.type === "user_message" && item.messageId === source.userMessageId,
          );
          assert.deepInclude(prompt, {
            inputIntent: "queued_turn",
            status: "pending",
            startedAt: null,
            completedAt: null,
          });
        }
        for (const [index, run] of queued.entries()) {
          assert.deepEqual(
            held.runs.find((row) => row.id === run.id),
            { ...run, queueHeld: true, ...(started ? {} : { queuePosition: index + 2 }) },
          );
          assert.deepEqual(
            held.messages.find((row) => row.id === run.userMessageId),
            before.messages.find((row) => row.id === run.userMessageId),
          );
          assert.equal(
            held.attempts.find((row) => row.id === run.activeAttemptId)?.status,
            "pending",
          );
          assert.equal(held.nodes.find((row) => row.id === run.rootNodeId)?.status, "pending");
        }
        const first = queued[0]!;
        const second = started ? queued[1]! : source;
        if (started) {
          yield* orchestrator.dispatch({
            type: "queued-run.edit",
            commandId: CommandId.make(`${threadId}:edit`),
            threadId,
            runId: second.id,
            text: "Edited second message",
          });
          yield* orchestrator.dispatch({
            type: "queued-run.reorder",
            commandId: CommandId.make(`${threadId}:reorder`),
            threadId,
            runId: second.id,
            beforeRunId: first.id,
          });
        }
        assert.equal(yield* orchestrator.resumeQueuedRuns, 0);
        const resume = {
          type: "queue.resume" as const,
          commandId: CommandId.make(`${threadId}:resume`),
          threadId,
        };
        yield* orchestrator.dispatch(resume);
        yield* orchestrator.dispatch(resume);
        const resumed = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(resumed.runs.find((run) => run.id === second.id)?.status, "starting");
        assert.equal(resumed.runs.find((run) => run.id === first.id)?.status, "queued");
        assert.isFalse(resumed.runs.some((run) => run.status === "queued" && run.queueHeld));
        assert.equal(
          resumed.messages.find((row) => row.id === second.userMessageId)?.text,
          started ? "Edited second message" : "Active",
        );
        if (!started) {
          assert.equal(
            resumed.attempts.find((row) => row.id === source.activeAttemptId)?.status,
            "pending",
          );
          assert.equal(
            resumed.nodes.find((row) => row.id === source.rootNodeId)?.status,
            "pending",
          );
          // Recovery command identities include the restart timestamp.
          yield* TestClock.adjust("1 millis");
          yield* recovery.reconcile("startup");
          yield* orchestrator.dispatch({
            ...resume,
            commandId: CommandId.make(`${threadId}:resume-again`),
          });
          const starts = yield* (yield* EffectOutbox.EffectOutboxV2).listByCommandId(
            CommandId.make(`command:system:start-queued:${source.id}`),
          );
          const pendingStarts = starts.filter((effect) => effect.status === "pending");
          assert.lengthOf(pendingStarts, 1);
          assert.deepEqual(pendingStarts[0]?.request, {
            type: "provider-turn.start",
            runId: source.id,
          });
        }
        const afterRetries = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(
          afterRetries.runs.length,
          3,
          "resume retries must not duplicate messages or runs",
        );
        assert.lengthOf(afterRetries.messages, before.messages.length);
      }),
  );

  it.effect.each(["startup", "shutdown"] as const)(
    "sends a delegated task's prompt again after a %s cut it before the provider accepted it",
    (trigger) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const sql = yield* SqlClient.SqlClient;
        const sink = yield* EventSink.EventSinkV2;
        const parentThreadId = ThreadId.make(`delegate-resend-${trigger}`);
        yield* orchestrator.dispatch(
          commands.threadCreate({
            commandId: CommandId.make(`${parentThreadId}:create`),
            threadId: parentThreadId,
            projectId: ProjectId.make(`${parentThreadId}:project`),
            title: "Delegating parent",
            modelSelection,
            worktreePath: process.cwd(),
          }),
        );
        yield* orchestrator.dispatch(
          commands.messageDispatch({
            commandId: CommandId.make(`${parentThreadId}:message`),
            threadId: parentThreadId,
            messageId: MessageId.make(`${parentThreadId}:message`),
            text: "Delegate a review",
            modelSelection,
          }),
        );
        const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]!;
        yield* orchestrator.dispatch({
          type: "delegated_task.request",
          commandId: CommandId.make(`${parentThreadId}:delegate`),
          parentThreadId,
          parentRunId: parentRun.id,
          parentNodeId: parentRun.rootNodeId!,
          task: "Review the diff",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          completionWake: "always",
          createdBy: "agent",
          creationSource: "mcp",
        });
        const threadId = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]!
          .childThreadId!;
        const before = yield* orchestrator.getThreadProjection(threadId);
        const run = before.runs[0]!;
        const attempt = before.attempts.find((row) => row.id === run.activeAttemptId)!;
        const rootNode = before.nodes.find((row) => row.id === run.rootNodeId)!;
        // What a provider turn start commits before the provider accepts the prompt.
        const startedAt = yield* DateTime.now;
        yield* sink.write({
          events: [
            testEvents.runUpdated({
              id: `${threadId}:running:run`,
              threadId,
              runId: run.id,
              occurredAt: startedAt,
              payload: { ...run, status: "running", startedAt },
            }),
            {
              id: EventId.make(`${threadId}:running:attempt`),
              type: "run-attempt.updated",
              threadId,
              runId: run.id,
              nodeId: rootNode.id,
              occurredAt: startedAt,
              payload: { ...attempt, status: "running", startedAt },
            },
            testEvents.nodeUpdated({
              id: `${threadId}:running:node`,
              threadId,
              runId: run.id,
              nodeId: rootNode.id,
              occurredAt: startedAt,
              payload: { ...rootNode, status: "running", startedAt },
            }),
          ],
        });
        const ledger = sql`SELECT * FROM orchestration_v2_run_ledger WHERE run_id = ${run.id}`;
        const [staleLedger] = yield* ledger;
        assert.isDefined(staleLedger);
        const expectResent = Effect.gen(function* () {
          assert.lengthOf(yield* ledger, 0);
          const child = yield* orchestrator.getThreadProjection(threadId);
          assert.deepEqual(
            child.runs.map((row) => [row.id, row.status, row.startedAt]),
            [[run.id, "starting", null]],
          );
          assert.deepEqual(child.messages, before.messages);
          const starts = yield* outbox.listByCommandId(
            CommandId.make(`command:restart-resend:${run.id}`),
          );
          assert.deepEqual(
            starts.filter((effect) => effect.status === "pending").map((effect) => effect.request),
            [{ type: "provider-turn.start", runId: run.id }],
          );
        });
        yield* recovery.reconcile(trigger);
        yield* expectResent;
        // Model an older release that rewound the run without clearing its ledger entry.
        yield* sql`INSERT INTO orchestration_v2_run_ledger ${sql.insert(staleLedger!)}`;
        // The server stops again before the worker sent the prompt.
        yield* TestClock.adjust("1 second");
        yield* recovery.reconcile("startup");
        yield* orchestrator.recoverDelegatedTasks;
        yield* expectResent;
        const acceptedAt = yield* DateTime.now;
        yield* sink.write({
          events: [
            testEvents.runUpdated({
              id: `${threadId}:resend:running`,
              threadId,
              runId: run.id,
              occurredAt: acceptedAt,
              payload: { ...run, status: "running", startedAt: acceptedAt },
            }),
            testEvents.providerTurnUpdated({
              id: `${threadId}:resend:accepted`,
              threadId,
              runId: run.id,
              occurredAt: acceptedAt,
              payload: {
                id: ProviderTurnId.make(`${threadId}:resend:turn`),
                providerThreadId: run.providerThreadId!,
                nodeId: rootNode.id,
                runAttemptId: attempt.id,
                nativeTurnRef: null,
                ordinal: 1,
                status: "running",
                startedAt: acceptedAt,
                completedAt: null,
              },
            }),
          ],
        });
        assert.lengthOf(yield* ledger, 1);
        assert.deepInclude((yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0], {
          status: "running",
          result: null,
        });
      }),
  );

  it.effect("starts a provider wake queued beside a held queue", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
      const events = yield* EventSink.EventSinkV2;
      const threadId = ThreadId.make("queue-hold-provider-wake");
      yield* orchestrator.dispatch(
        commands.threadCreate({
          commandId: CommandId.make(`${threadId}:create`),
          threadId,
          projectId: ProjectId.make(`${threadId}:project`),
          title: "Wake beside a held queue",
          modelSelection,
          worktreePath: process.cwd(),
        }),
      );
      const send = (index: number, text: string, source: "web" | "provider" | "server" = "web") =>
        orchestrator.dispatch(
          commands.messageDispatch({
            createdBy: source === "web" ? "user" : "agent",
            creationSource: source,
            commandId: CommandId.make(`${threadId}:message:${index}`),
            threadId,
            messageId: MessageId.make(`${threadId}:message:${index}`),
            text,
            modelSelection,
            dispatchMode: { type: index === 0 ? "start_immediately" : "queue_after_active" },
          }),
        );
      yield* send(0, "Active");
      yield* send(1, "Queued before the restart");
      yield* recovery.reconcile("startup");
      yield* send(2, "First background task completed.", "provider");
      yield* send(3, "Background task completed.", "provider");
      yield* send(4, "Continue after the command completed.", "server");
      const queued = yield* orchestrator.getThreadProjection(threadId);
      const [held, active, wake] = [queued.runs[1]!, queued.runs[2]!, queued.runs[3]!];
      assert.equal(active.status, "starting");
      assert.isTrue(held.queueHeld);
      assert.equal(wake.status, "queued");
      assert.notEqual(wake.queueHeld, true);
      const textContinuation = queued.runs[4]!;
      assert.isTrue(textContinuation.queueHeld);
      const now = yield* DateTime.now;
      yield* events.write({
        events: [
          testEvents.runUpdated({
            id: `${threadId}:active-done`,
            threadId,
            runId: active.id,
            occurredAt: now,
            payload: { ...active, status: "completed", completedAt: now },
          }),
        ],
      });
      yield* orchestrator.resumeQueuedRuns;
      const after = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(after.runs.find((run) => run.id === wake.id)?.status, "starting");
      assert.deepEqual(
        after.runs.find((run) => run.id === held.id),
        held,
      );
      // Nobody will resume a server message, so the completed run released it behind the wake.
      assert.deepEqual(
        after.runs.find((run) => run.id === textContinuation.id),
        { ...textContinuation, queueHeld: false },
      );
    }),
  );

  it.effect("starts a provider wake queued behind a run that fails, holding the rest", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const threadId = ThreadId.make("queue-hold-provider-wake-after-failure");
      const messageId = (key: string) => MessageId.make(`${threadId}:${key}`);
      yield* orchestrator.dispatch(
        commands.threadCreate({
          commandId: CommandId.make(`${threadId}:create`),
          threadId,
          projectId: ProjectId.make(`${threadId}:project`),
          title: "Wake behind a failed run",
          modelSelection,
          worktreePath: process.cwd(),
        }),
      );
      yield* orchestrator.dispatch(
        commands.messageDispatch({
          commandId: CommandId.make(`${threadId}:message:active`),
          threadId,
          messageId: messageId("active"),
          text: "Active",
          modelSelection,
        }),
      );
      yield* orchestrator.dispatch(
        commands.messageDispatch({
          commandId: CommandId.make(`${threadId}:message:queued`),
          threadId,
          messageId: messageId("queued"),
          text: "Queued by the user",
          modelSelection,
          dispatchMode: { type: "queue_after_active" },
        }),
      );
      // The CLI started this execution itself as the active turn ended.
      yield* orchestrator.dispatch(
        commands.messageDispatch({
          createdBy: "agent",
          creationSource: "provider",
          commandId: CommandId.make(`${threadId}:message:wake`),
          threadId,
          messageId: messageId("wake"),
          text: "Background task completed.",
          notification: {
            source: { kind: "background_task" },
            outcome: "updated",
            summary: "Background activity updated",
          },
          modelSelection,
          dispatchMode: { type: "queue_after_active" },
        }),
      );
      const { runs } = yield* orchestrator.getThreadProjection(threadId);
      const runFor = (key: string) => runs.find((run) => run.userMessageId === messageId(key))!;
      const [active, wake, queued] = [runFor("active"), runFor("wake"), runFor("queued")];
      assert.equal(wake.status, "queued");
      assert.notEqual(wake.queueHeld, true);
      const afterSequence = yield* orchestrator.getThreadEventSequence(threadId);
      const firstUpdateOf = (runId: RunId) =>
        eventSink.stream({ threadId, afterSequence }).pipe(
          Stream.filter(
            (stored) => stored.event.type === "run.updated" && stored.event.payload.id === runId,
          ),
          Stream.runHead,
          Effect.forkScoped,
        );
      const wakeUpdate = yield* firstUpdateOf(wake.id);
      const queuedUpdate = yield* firstUpdateOf(queued.id);
      const now = yield* DateTime.now;
      yield* eventSink.write({
        events: [
          testEvents.turnItemUpdated({
            id: `${threadId}:active:error`,
            runId: active.id,
            nodeId: active.rootNodeId!,
            providerInstanceId: active.providerInstanceId,
            occurredAt: now,
            payload: turnItemFixture({
              id: TurnItemId.make(`${threadId}:active:error`),
              type: "error",
              threadId,
              runId: active.id,
              nodeId: active.rootNodeId,
              providerThreadId: active.providerThreadId,
              ordinal: 2,
              status: "failed",
              title: "Provider failure",
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              failure: {
                class: "provider_error",
                message: "Provider request failed with HTTP 502",
                code: null,
                retryable: null,
              },
            }),
          }),
          testEvents.runUpdated({
            id: `${threadId}:active:failed`,
            threadId,
            runId: active.id,
            providerInstanceId: active.providerInstanceId,
            occurredAt: now,
            payload: { ...active, status: "failed", startedAt: now, completedAt: now },
          }),
        ],
      });
      const queuedEvent = Option.getOrUndefined(yield* Fiber.join(queuedUpdate))?.event;
      assert.deepInclude(
        queuedEvent?.type === "run.updated" ? queuedEvent.payload : undefined,
        { status: "queued", queueHeld: true },
        "the user's queued message waits after the provider failure",
      );
      const wakeEvent = Option.getOrUndefined(yield* Fiber.join(wakeUpdate))?.event;
      const wakeRun = wakeEvent?.type === "run.updated" ? wakeEvent.payload : undefined;
      assert.notEqual(
        wakeRun?.queueHeld,
        true,
        "the provider wake replays output the CLI already produced, so the failure must not hold it",
      );
      assert.equal(wakeRun?.status, "starting");
    }),
  );

  it.effect("starts an edited queued run on the provider and model it was edited to", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const threadId = ThreadId.make("queued-edit-model");
      const claudeSelection = { instanceId: claudeInstanceId, model: "claude-test" };
      yield* orchestrator.dispatch(
        commands.threadCreate({
          commandId: CommandId.make(`${threadId}:create`),
          threadId,
          projectId: ProjectId.make(`${threadId}:project`),
          title: "Queued model",
          modelSelection: claudeSelection,
          worktreePath: process.cwd(),
        }),
      );
      // Both queued runs reserve rows on codex, which has no conversation on this thread yet.
      for (const [name, type, selection] of [
        ["active", "start_immediately", claudeSelection],
        ["edited", "queue_after_active", modelSelection],
        ["next", "queue_after_active", modelSelection],
      ] as const) {
        yield* orchestrator.dispatch(
          commands.messageDispatch({
            commandId: CommandId.make(`${threadId}:${name}`),
            threadId,
            messageId: MessageId.make(`${threadId}:${name}`),
            text: name,
            modelSelection: selection,
            dispatchMode: { type },
          }),
        );
      }
      const before = yield* orchestrator.getThreadProjection(threadId);
      const [active, queued, next] = before.runs;
      const selection = {
        instanceId: alternateInstanceId,
        model: "changed-model",
        options: [
          { id: "reasoningEffort", value: "medium" },
          { id: "fastMode", value: true },
        ],
      };
      yield* orchestrator.dispatch({
        type: "queued-run.edit",
        commandId: CommandId.make(`${threadId}:edit`),
        threadId,
        runId: queued!.id,
        text: "Edited",
        modelSelection: selection,
      });
      const now = yield* DateTime.now;
      yield* sink.write({
        events: [
          testEvents.runUpdated({
            id: `${threadId}:completed`,
            threadId,
            runId: active!.id,
            occurredAt: now,
            payload: { ...active!, status: "completed", completedAt: now },
          }),
        ],
      });
      yield* orchestrator.resumeQueuedRuns;
      const after = yield* orchestrator.getThreadProjection(threadId);
      const started = after.runs.find((run) => run.id === queued!.id)!;
      const instanceOf = (providerThreadId: string | null | undefined) =>
        after.providerThreads.find((row) => row.id === providerThreadId)?.providerInstanceId;
      assert.equal(started.status, "starting");
      assert.deepEqual(started.modelSelection, selection);
      assert.equal(started.providerInstanceId, alternateInstanceId);
      assert.equal(instanceOf(started.providerThreadId), alternateInstanceId);
      assert.equal(
        after.attempts.find((row) => row.id === started.activeAttemptId)?.providerInstanceId,
        alternateInstanceId,
      );
      assert.equal(
        instanceOf(after.runs.find((run) => run.id === next!.id)?.providerThreadId),
        modelSelection.instanceId,
      );
    }),
  );

  it.effect("edits and removes queued runs", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const threadId = ThreadId.make("runtime-layer-queued-edit-thread");
      const attachment = (name: string) =>
        ({
          type: "image",
          id: `runtime-layer-queued-edit-${name}`,
          name: `${name}.png`,
          mimeType: "image/png",
          sizeBytes: 128,
        }) as const;
      const kept = attachment("kept");
      const shared = attachment("shared");
      const dropped = attachment("dropped");
      const effectRequests = (commandId: string) =>
        Effect.map(outbox.listByCommandId(CommandId.make(commandId)), (effects) =>
          effects.map((effect) => effect.request),
        );

      yield* orchestrator.dispatch(
        commands.threadCreate({
          commandId: CommandId.make("runtime-layer-queued-edit-create"),
          threadId,
          projectId: ProjectId.make("runtime-layer-queued-edit-project"),
          title: "Edit queued work",
          modelSelection,
          worktreePath: "/tmp/runtime-layer-queued-edit",
        }),
      );
      yield* orchestrator.dispatch(
        commands.messageDispatch({
          commandId: CommandId.make("runtime-layer-queued-edit-active-message"),
          threadId,
          messageId: MessageId.make("runtime-layer-queued-edit-active-message"),
          text: "Keep the provider occupied.",
          attachments: [shared],
          modelSelection,
        }),
      );
      yield* orchestrator.dispatch(
        commands.messageDispatch({
          commandId: CommandId.make("runtime-layer-queued-edit-queued-message"),
          threadId,
          messageId: MessageId.make("runtime-layer-queued-edit-queued-message"),
          text: "Original queued text.",
          modelSelection,
          dispatchMode: { type: "queue_after_active" },
        }),
      );

      const before = yield* orchestrator.getThreadProjection(threadId);
      const queuedRun = before.runs.find((run) => run.status === "queued");
      assert.isDefined(queuedRun);

      const editedSelection = {
        ...modelSelection,
        model: "gpt-5.5",
        options: [
          { id: "reasoningEffort", value: "medium" },
          { id: "serviceTier", value: "priority" },
        ],
      };
      yield* orchestrator.dispatch({
        type: "queued-run.edit",
        commandId: CommandId.make("runtime-layer-queued-edit-edit"),
        threadId,
        runId: queuedRun.id,
        text: "Updated queued text.",
        modelSelection: editedSelection,
      });

      const afterEdit = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(
        afterEdit.messages.find((message) => message.id === queuedRun.userMessageId)?.text,
        "Updated queued text.",
      );
      assert.deepEqual(
        afterEdit.runs.find((run) => run.id === queuedRun.id)?.modelSelection,
        editedSelection,
      );
      assert.deepEqual(afterEdit.thread.modelSelection, before.thread.modelSelection);
      const editedItem = afterEdit.turnItems.find(
        (item) => item.type === "user_message" && item.messageId === queuedRun.userMessageId,
      );
      assert.isUndefined(editedItem, "editing queue state must not create a timeline turn item");

      yield* orchestrator.dispatch({
        type: "queued-run.edit",
        commandId: CommandId.make("runtime-layer-queued-edit-attachments"),
        threadId,
        runId: queuedRun.id,
        text: "Updated queued text with an attachment.",
        attachments: [kept, shared, dropped],
      });
      yield* orchestrator.dispatch({
        type: "queued-run.edit",
        commandId: CommandId.make("runtime-layer-queued-edit-drop-attachments"),
        threadId,
        runId: queuedRun.id,
        text: "Updated queued text with an attachment.",
        attachments: [kept],
      });
      const afterAttachmentEdit = yield* orchestrator.getThreadProjection(threadId);
      assert.deepEqual(
        afterAttachmentEdit.messages
          .find((message) => message.id === queuedRun.userMessageId)
          ?.attachments.map((attachment) => attachment.id),
        [kept.id],
      );
      assert.deepEqual(
        yield* effectRequests("runtime-layer-queued-edit-drop-attachments"),
        [
          {
            type: "attachment.cleanup",
            attachmentIds: [shared.id, dropped.id],
            skipReferenced: true,
          },
        ],
        "dropped files are queued for a cleanup that skips files the thread still references",
      );

      yield* orchestrator.dispatch({
        type: "queued-run.edit",
        commandId: CommandId.make("runtime-layer-queued-edit-text-only"),
        threadId,
        runId: queuedRun.id,
        text: "Text-only edit keeps attachments.",
      });
      const afterTextOnlyEdit = yield* orchestrator.getThreadProjection(threadId);
      assert.deepEqual(
        afterTextOnlyEdit.messages
          .find((message) => message.id === queuedRun.userMessageId)
          ?.attachments.map((attachment) => attachment.id),
        [kept.id],
        "an edit without attachments must leave the stored attachments untouched",
      );
      assert.deepEqual(yield* effectRequests("runtime-layer-queued-edit-text-only"), []);
      assert.deepEqual(
        afterTextOnlyEdit.runs.find((run) => run.id === queuedRun.id)?.modelSelection,
        editedSelection,
      );

      const emptyEditError = yield* orchestrator
        .dispatch({
          type: "queued-run.edit",
          commandId: CommandId.make("runtime-layer-queued-edit-empty"),
          threadId,
          runId: queuedRun.id,
          text: "   ",
        })
        .pipe(Effect.flip);
      assert.equal(emptyEditError._tag, "OrchestratorCommandRejectedError");

      yield* orchestrator.dispatch({
        type: "queued-run.cancel",
        commandId: CommandId.make("runtime-layer-queued-edit-cancel"),
        threadId,
        runId: queuedRun.id,
      });

      const afterCancel = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(afterCancel.runs.find((run) => run.id === queuedRun.id)?.status, "cancelled");
      assert.equal(
        afterCancel.attempts.find((attempt) => attempt.runId === queuedRun.id)?.status,
        "cancelled",
      );
      assert.equal(
        afterCancel.nodes.find((node) => node.runId === queuedRun.id)?.status,
        "cancelled",
      );
      assert.isFalse(
        afterCancel.visibleTurnItems.some(
          (row) => row.item.type === "user_message" && row.item.runId === queuedRun.id,
        ),
        "removed queued message must not surface as a transcript row",
      );
      assert.equal(yield* orchestrator.resumeQueuedRuns, 0);

      const cancelAgainError = yield* orchestrator
        .dispatch({
          type: "queued-run.cancel",
          commandId: CommandId.make("runtime-layer-queued-edit-cancel-again"),
          threadId,
          runId: queuedRun.id,
        })
        .pipe(Effect.flip);
      assert.equal(cancelAgainError._tag, "OrchestratorDispatchError");
    }),
  );
});

it.effect.each([
  { target: "removed", unprepared: true },
  { target: "removed", unprepared: false },
  { target: "disabled", unprepared: true },
  { target: "disabled", unprepared: false },
] as const)(
  "a queued run fails when its custom provider was removed and waits while disabled ($target, unprepared worktree: $unprepared)",
  ({ target, unprepared }) => {
    const instanceId = alternateInstanceId;
    const projectId = ProjectId.make("project:queued-custom-provider");
    const registered = [...testProviderInstances];
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const events = yield* EventSink.EventSinkV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const threadId = ThreadId.make("thread:queued-custom-provider");
      yield* orchestrator.dispatch(
        commands.threadCreate({
          commandId: CommandId.make("queued-custom-provider:create"),
          threadId,
          projectId,
          title: "Queued custom provider",
          modelSelection,
        }),
      );
      yield* orchestrator.dispatch(
        commands.messageDispatch({
          commandId: CommandId.make("queued-custom-provider:active"),
          threadId,
          messageId: MessageId.make("queued-custom-provider:active"),
          text: "Active",
          dispatchMode: { type: "defer_start" },
        }),
      );
      yield* orchestrator.dispatch(
        commands.messageDispatch({
          commandId: CommandId.make("queued-custom-provider:queued"),
          threadId,
          messageId: MessageId.make("queued-custom-provider:queued"),
          text: "Queued",
          modelSelection: { instanceId, model: "gpt-5.5" },
          dispatchMode: { type: "queue_after_active" },
        }),
      );
      if (target === "removed") {
        registered.splice(
          registered.findIndex((instance) => instance.instanceId === instanceId),
          1,
        );
      }

      const before = yield* orchestrator.getThreadProjection(threadId);
      const active = before.runs.find((run) => run.status !== "queued")!;
      const queued = before.runs.find((run) => run.status === "queued")!;
      const rootNode = before.nodes.find((node) => node.id === queued.rootNodeId)!;
      const now = yield* DateTime.now;
      if (unprepared) {
        yield* events.write({
          events: [
            testEvents.runUpdated({
              id: "queued-custom-provider:needs-workspace",
              threadId,
              runId: queued.id,
              occurredAt: now,
              payload: {
                ...queued,
                workspacePreparation: { type: "worktree", baseRef: "main" },
              },
            }),
            testEvents.nodeUpdated({
              id: "queued-custom-provider:no-scope",
              threadId,
              runId: queued.id,
              nodeId: rootNode.id,
              occurredAt: now,
              payload: { ...rootNode, checkpointScopeId: null },
            }),
          ],
        });
      }
      // Ending the active run promotes the queue on its own; await what that decided.
      yield* events.write({
        events: [
          testEvents.runUpdated({
            id: "queued-custom-provider:active-completed",
            threadId,
            runId: active.id,
            occurredAt: now,
            payload: { ...active, status: "completed", completedAt: now },
          }),
        ],
      });
      yield* orchestrator.streamStoredEvents.pipe(
        Stream.filter(
          ({ event }) =>
            event.type === "run.updated" &&
            event.payload.id === queued.id &&
            (event.payload.status !== "queued" || event.payload.queueHeld === true),
        ),
        Stream.runHead,
      );

      const after = yield* orchestrator.getThreadProjection(threadId);
      const run = after.runs.find((candidate) => candidate.id === queued.id)!;
      const failures = after.turnItems.flatMap((item) =>
        item.type === "error" && item.runId === queued.id
          ? [[item.failure.code, item.failure.message]]
          : [],
      );
      if (target === "removed") {
        assert.equal(run.status, "failed");
        assert.deepEqual(failures, [
          [
            "provider_instance_removed",
            `Provider instance "${instanceId}" was removed. Choose another model and send this message again${unprepared ? " in a new thread" : ""}.`,
          ],
        ]);
      } else {
        assert.equal(run.status, "queued");
        assert.isTrue(run.queueHeld);
        assert.deepEqual(failures, []);
      }
      const preparation = yield* outbox.get(
        `effect:command:queued-workspace-preparation:${queued.id}`,
      );
      assert.isTrue(Option.isNone(preparation));
    }).pipe(
      Effect.provide(
        makeLayerTest(
          ServerSettings.layerTest({
            providerInstances:
              target === "disabled" ? { [instanceId]: { driver, enabled: false } } : {},
            // A project's override can outlive the instance it named; removal still wins.
            ...(target === "removed" && !unprepared
              ? {
                  projectSettingsOverrides: {
                    [projectId]: { providerInstances: { [instanceId]: { enabled: false } } },
                  },
                }
              : {}),
          }),
          makeTestProviderInstanceRegistry(registered),
        ),
      ),
    );
  },
);
