import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { afterAll, assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  RuntimeRequestId,
  TurnItemId,
  type OrchestrationV2Subagent,
} from "@hobotnica/contracts";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { McpInvocationContext } from "../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import * as OrchestratorMcpService from "../mcp/OrchestratorMcpService.ts";
import * as ThreadMcpHandlers from "../mcp/toolkits/thread/handlers.ts";
import { ThreadToolkit } from "../mcp/toolkits/thread/tools.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ThreadManagementServiceTestkit from "./ThreadManagementService.testkit.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionMaintenance from "./ProjectionMaintenance.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderRuntimeRecoveryService from "./ProviderRuntimeRecoveryService.ts";
import { userFacingDispatchErrorMessage } from "./UserFacingErrors.ts";
import * as SubagentActivityHub from "./SubagentActivityHub.ts";
import * as WaveCoordinator from "./WaveCoordinator.ts";
import {
  commands,
  events,
  messageFixture,
  turnItemFixture,
} from "./testkit/OrchestrationBuilders.ts";

import {
  lifecycleOracle,
  instanceId,
  modelSelection,
  layerTest,
  seed,
  request,
  launch,
  finish,
  statusReader,
  capRun,
  childId,
  deliver,
  mcpScope,
  makeMcpLayer,
} from "./WaveCoordinator.testkit.ts";

afterAll(lifecycleOracle.assertLegal);

it.layer(layerTest)("durable wave coordinator: settlement and recovery", (it) => {
  it.effect.each(["waiting", "waiting-each", "scheduled", "stopped"] as const)(
    "settles a legacy synthesis seat %s before the upgrade without launching it",
    (phase) =>
      Effect.gen(function* () {
        const wakePolicy = phase === "waiting-each" ? "each" : "all_settled";
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const parent = yield* seed(`legacy-synthesis-${phase}`);
        const waveId = `wave:legacy-synthesis-${phase}`;
        const now = yield* DateTime.now;
        const scope = { threadId: parent.threadId, runId: parent.runId, occurredAt: now };
        const seat = request(parent, "legacy", "all_settled", 1).manifest.seats[0]!;
        yield* sink.write({
          events: [
            {
              ...scope,
              id: EventId.make(`event:${waveId}:created`),
              type: "wave.created",
              payload: {
                waveId,
                clientRequestId: `legacy-synthesis-${phase}`,
                fingerprint: `legacy-synthesis-${phase}`,
                maxParallel: 1,
                wakePolicy,
                parentNodeId: parent.rootNodeId,
                synthesisStartPolicy: "all_settled",
                members: [
                  { ...seat, seatId: `${waveId}:0` },
                  { ...seat, label: "Combine", brief: "Synthesize", seatId: `${waveId}:1` },
                ],
              },
            },
          ],
        });
        const statuses = () =>
          Effect.map(sink.waves!.members(waveId), (rows) => rows.map(({ status }) => status));
        assert.deepEqual(yield* statuses(), ["scheduled", "waiting"]);
        if (phase === "scheduled") {
          // The primary settled and the synthesis launch was queued before the upgrade.
          yield* sink.write({
            events: [
              {
                ...scope,
                id: EventId.make(`event:${waveId}:primary`),
                type: "wave.member.settled",
                payload: { waveId, seatIndex: 0, status: "completed" },
              },
              {
                ...scope,
                id: EventId.make(`event:${waveId}:synthesis`),
                type: "wave.synthesis.updated",
                payload: { waveId, seatIndex: 1, status: "scheduled" },
              },
            ],
          });
          assert.deepEqual(yield* statuses(), ["completed", "scheduled"]);
          yield* launch(parent.threadId, waveId, 1);
        } else {
          const primary = childId(yield* launch(parent.threadId, waveId, 0));
          if (phase === "stopped") {
            yield* orchestrator.dispatch({
              type: "wave.stop",
              commandId: CommandId.make(`command:${waveId}:stop`),
              threadId: parent.threadId,
              waveId,
            });
            assert.deepEqual(yield* statuses(), ["running", "cancelled"]);
          }
          yield* finish(primary, phase === "stopped" ? "cancelled" : "completed");
        }
        assert.deepEqual(yield* statuses(), [
          phase === "stopped" ? "cancelled" : "completed",
          "cancelled",
        ]);
        const rows = yield* sink.waves!.memberDetails(waveId);
        assert.isNull(rows[1]!.task_id);
        assert.deepInclude(yield* sink.waves!.find(parent.threadId, { waveId }), {
          status: "settled",
          settled_members: 2,
        });
        const { runs, subagents } = yield* orchestrator.getThreadRecords(parent.threadId, [
          "runs",
          "subagents",
        ]);
        assert.isFalse(subagents.some((task) => task.title === "Combine"));
        const cohort = runs.find(({ id }) => id === parent.runId)?.delegatedCompletion;
        const notices = [cohort?.delivery?.waveNotice, ...(cohort?.pendingWaveNotices ?? [])];
        assert.deepEqual(
          notices.flatMap((notice) => (notice === undefined ? [] : [notice.id])),
          phase === "stopped"
            ? []
            : wakePolicy === "each"
              ? [`${waveId}:0`, `${waveId}:1`]
              : [`${waveId}:final`],
        );
      }),
  );

  it.effect("holds the wave across task_resume until the resumed seat settles", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const parent = yield* seed("wave-pause");
      const { wave } = yield* orchestrator.dispatch(request(parent, "pause", "all_settled", 2, 1));
      const waveId = wave!.waveId;
      const child = childId(yield* launch(parent.threadId, waveId, 0));
      const source = yield* capRun(child, "Partial primary result");
      const getTask = orchestrator
        .getThreadRecords(parent.threadId, ["subagents"])
        .pipe(Effect.map(({ subagents }) => subagents[0]!));
      const paused = yield* getTask;
      assert.equal(paused.workState, "paused");
      assert.equal((yield* sink.waves!.memberDetails(waveId))[1]?.status, "queued");
      yield* OrchestratorMcpService.OrchestratorMcpService.use((mcp) =>
        mcp.resumeTask(mcpScope(parent.threadId), {
          taskId: paused.id,
          expectedSourceRunId: source.id,
          clientRequestId: "resume",
        }),
      ).pipe(Effect.provide(makeMcpLayer(orchestrator)));
      assert.equal((yield* getTask).status, "running");
      assert.equal((yield* sink.waves!.memberDetails(waveId))[1]?.status, "queued");
      yield* finish(child);
      assert.equal((yield* sink.waves!.memberDetails(waveId))[1]?.status, "scheduled");
    }),
  );

  it.effect("settles a paused primary when rollback removes its resumable run", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const parent = yield* seed("wave-rollback-pause");
      const { wave } = yield* orchestrator.dispatch(
        request(parent, "rollback-pause", "all_settled", 2, 1),
      );
      const waveId = wave!.waveId;
      const child = childId(yield* launch(parent.threadId, waveId, 0));
      yield* capRun(child, "Partial primary result");
      assert.equal((yield* sink.waves!.memberDetails(waveId))[1]?.status, "queued");
      yield* finish(child, "rolled_back");
      assert.deepEqual(
        (yield* sink.waves!.memberDetails(waveId)).map(({ status }) => status),
        ["interrupted", "scheduled"],
      );
    }),
  );

  it.effect("requeues a lost delayed-seat lease and settles a rolled-back seat once", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
      const sql = yield* SqlClient.SqlClient;
      const parent = yield* seed("wave-replay");
      const { wave } = yield* orchestrator.dispatch(request(parent, "replay", "all_settled", 2, 1));
      const waveId = wave!.waveId;
      yield* finish(parent.threadId);
      yield* finish(childId(yield* launch(parent.threadId, waveId, 0)));
      const effectId = `effect:${waveId}:seat:1`;
      yield* sql`UPDATE orchestration_v2_effect_outbox SET status = 'running', lease_owner = 'lost-worker' WHERE effect_id = ${effectId}`;
      yield* recovery.recover;
      assert.equal(Option.getOrThrow(yield* outbox.get(effectId)).status, "pending");
      const child = childId(yield* launch(parent.threadId, waveId, 1));
      assert.isTrue((yield* launch(parent.threadId, waveId, 1)).replayed);
      yield* finish(child, "rolled_back");
      yield* orchestrator.recoverDelegatedTask(child);
      assert.deepInclude(yield* sink.waves!.find(parent.threadId, { waveId }), {
        status: "settled",
        settled_members: 2,
        failed_members: 1,
      });
      assert.equal((yield* sink.waves!.memberDetails(waveId))[1]?.status, "interrupted");
    }),
  );

  it.effect(
    "admits six members once and only reserves a consolidated wake after the last one settles",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const parent = yield* seed("all-settled");
        const command = request(parent, "six", "all_settled", 6);
        const { wave } = yield* orchestrator.dispatch(command);
        assert.isDefined(wave);
        const waveId = wave!.waveId;
        assert.deepEqual((yield* orchestrator.dispatch(command)).wave, wave);
        const conflict = yield* orchestrator
          .dispatch({ ...command, fingerprint: "different" })
          .pipe(Effect.flip);
        assert.include(userFacingDispatchErrorMessage(conflict), "different input");
        const children = yield* Effect.forEach(command.manifest.seats, (_, index) =>
          launch(parent.threadId, waveId, index).pipe(Effect.map(childId)),
        );
        yield* TestClock.adjust("1 second");
        for (const child of children.slice(0, 5)) yield* finish(child);
        const getParentRun = orchestrator
          .getThreadRecords(parent.threadId, ["runs"])
          .pipe(Effect.map(({ runs }) => runs.find((run) => run.id === parent.runId)!));
        assert.isUndefined((yield* getParentRun).delegatedCompletion);
        yield* finish(children[5]!);
        const cohort = (yield* getParentRun).delegatedCompletion;
        assert.equal(cohort?.nextGeneration, 2);
        assert.equal(cohort?.delivery?.waveNotice?.id, `${waveId}:final`);
        assert.include(cohort?.delivery?.waveNotice?.text, "settled (6 members)");
        for (const child of children) assert.include(cohort?.delivery?.waveNotice?.text, child);
        yield* orchestrator.recoverDelegatedTask(children[5]!);
        assert.deepEqual((yield* getParentRun).delegatedCompletion, cohort);
        yield* deliver(yield* getParentRun);
        const { messages } = yield* orchestrator.getThreadRecords(parent.threadId, ["messages"]);
        const wakes = messages.filter(
          (message) => message.delegatedCompletion?.waveNoticeId !== undefined,
        );
        assert.lengthOf(wakes, 1);
        assert.equal(wakes[0]?.text, cohort?.delivery?.waveNotice?.text);
        assert.deepEqual(
          (yield* sink.waves!.memberDetails(waveId)).map((member) => member.status),
          Array.from({ length: 6 }, () => "completed"),
        );
      }),
  );

  it.effect("rejects checkout overrides on shared tasks and wave seats", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const parent = yield* seed("checkout-overrides");
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
        Effect.provide(makeMcpLayer(orchestrator)),
      );
      const scope = mcpScope(parent.threadId);
      for (const override of [
        { branch: "feature" },
        { baseRef: "main", isolation: "shared" as const },
      ]) {
        const task = { task: "Check the branch", ...override };
        for (const error of [
          yield* mcp.delegateTask(scope, task).pipe(Effect.flip),
          yield* mcp.delegateWave(scope, { tasks: [task] }).pipe(Effect.flip),
        ]) {
          assert.equal(error.code, "invalid_request");
          assert.include(error.message, 'isolation: "worktree"');
        }
      }
      assert.isEmpty(
        (yield* orchestrator.getThreadRecords(parent.threadId, ["subagents"])).subagents,
      );
    }),
  );

  it.effect("cancelling a settled task leaves the follow-up and its descendants alone", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const parent = yield* seed("cancel-old");
      const { wave } = yield* orchestrator.dispatch(request(parent, "old", "all_settled", 1));
      const child = childId(yield* launch(parent.threadId, wave!.waveId, 0));
      yield* finish(child);
      const taskId = (yield* orchestrator.getWave(parent.threadId, wave!.waveId))!.members[0]!
        .task_id!;
      yield* orchestrator.dispatch(
        commands.messageDispatch({
          createdBy: "agent",
          creationSource: "mcp",
          senderThreadId: parent.threadId,
          threadId: child,
          commandId: CommandId.make("command:cancel-old:follow-up"),
          messageId: MessageId.make("message:cancel-old:follow-up"),
          text: "Check again",
        }),
      );
      const before = yield* orchestrator.getThreadRecords(child, ["runs", "turnItems"]);
      assert.isDefined(before.runs.at(-1)?.delegatedTaskId);
      assert.notEqual(before.runs.at(-1)?.delegatedTaskId, taskId);
      yield* orchestrator.cancelDelegatedTask({
        parentThreadId: parent.threadId,
        taskId,
        command: {
          type: "thread.stop",
          threadId: child,
          commandId: CommandId.make("command:cancel-old"),
        },
        stopDescendants: () => Effect.die("stopped the follow-up's children"),
      });
      assert.deepEqual(yield* orchestrator.getThreadRecords(child, ["runs", "turnItems"]), before);
    }),
  );

  it.effect.each([true, false])(
    "refreshes wave counts and statuses after recovering a lost completion (single seat %s)",
    (single) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const parent = yield* seed(`repair-wave-${single}`);
        const { wave } = yield* orchestrator.dispatch(request(parent, "repair", "all_settled", 1));
        const waveId = wave!.waveId;
        const child = childId(yield* launch(parent.threadId, waveId, 0));
        const run = (yield* orchestrator.getThreadRecords(child, ["runs"])).runs[0]!;
        const now = yield* DateTime.now;
        yield* sink.write({
          commandId: CommandId.make(`command:runtime-reconcile:repair-wave-${single}`),
          events: [
            events.runUpdated({
              id: `event:repair-wave-${single}`,
              threadId: child,
              runId: run.id,
              occurredAt: now,
              payload: { ...run, status: "completed", completedAt: now },
            }),
          ],
        });
        assert.equal(
          (yield* orchestrator.getWave(parent.threadId, waveId))!.wave.settled_members,
          0,
        );
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(makeMcpLayer(orchestrator)),
        );
        const page = yield* mcp.taskStatus(mcpScope(parent.threadId), {
          waveId,
          ...(single ? { seatIndex: 0 } : {}),
        });
        if (!("members" in page)) throw new Error("Expected a wave page");
        assert.equal(page.status, "settled");
        assert.equal(page.counts?.pending, 0);
        assert.equal(page.counts?.completed, 1);
        assert.equal(page.members[0]?.status, "completed");
        assert.equal(page.members[0]?.task?.status, "completed");
      }),
  );

  it.effect("only reserves the final notice when the last seat is the first failure", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const parent = yield* seed("final-failure");
      const { wave } = yield* orchestrator.dispatch(
        request(parent, "two", "first_failure_or_all", 2),
      );
      const waveId = wave!.waveId;
      yield* finish(childId(yield* launch(parent.threadId, waveId, 0)));
      yield* finish(childId(yield* launch(parent.threadId, waveId, 1)), "failed");
      const { runs } = yield* orchestrator.getThreadRecords(parent.threadId, ["runs"]);
      const cohort = runs.find((run) => run.id === parent.runId)?.delegatedCompletion;
      assert.equal(cohort?.delivery?.waveNotice?.id, `${waveId}:final`);
      assert.isEmpty(cohort?.pendingWaveNotices ?? []);
    }),
  );

  it.effect(
    "reserves one early failure and queues one final notice across competing completion reactions",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const parent = yield* seed("early-failure");
        const { wave } = yield* orchestrator.dispatch(
          request(parent, "two", "first_failure_or_all", 2),
        );
        const waveId = wave!.waveId;
        const first = childId(yield* launch(parent.threadId, waveId, 0));
        const second = childId(yield* launch(parent.threadId, waveId, 1));
        yield* finish(first, "interrupted");
        yield* Effect.all([orchestrator.recoverDelegatedTask(first), finish(second, "failed")], {
          concurrency: "unbounded",
        });
        const { runs } = yield* orchestrator.getThreadRecords(parent.threadId, ["runs"]);
        const cohort = runs.find((run) => run.id === parent.runId)?.delegatedCompletion;
        assert.equal(cohort?.delivery?.waveNotice?.id, `${waveId}:0`);
        assert.include(cohort?.delivery?.waveNotice?.text, "interrupted");
        assert.deepEqual(
          cohort?.pendingWaveNotices?.map(({ id }) => id),
          [`${waveId}:final`],
        );
        yield* deliver(runs.find((run) => run.id === parent.runId)!);
        const updated = yield* orchestrator.getThreadRecords(parent.threadId, ["runs"]);
        yield* deliver(updated.runs.find((run) => run.id === parent.runId)!);
        const { messages } = yield* orchestrator.getThreadRecords(parent.threadId, ["messages"]);
        assert.deepEqual(
          messages
            .toSorted(
              (left, right) =>
                (left.delegatedCompletion?.generation ?? 0) -
                (right.delegatedCompletion?.generation ?? 0),
            )
            .flatMap((message) => message.delegatedCompletion?.waveNoticeId ?? []),
          [`${waveId}:0`, `${waveId}:final`],
        );
      }),
  );

  it.effect("counts an interruption once when cancellation races provider completion", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const parent = yield* seed("cancel-race");
      const { wave } = yield* orchestrator.dispatch(request(parent, "cancel", "all_settled", 1));
      const child = childId(yield* launch(parent.threadId, wave!.waveId, 0));
      const [member] = yield* sink.waves!.memberDetails(wave!.waveId);
      const locked = yield* Deferred.make<void>();
      const completeRecorded = yield* Deferred.make<void>();
      const cancelling = yield* Effect.forkScoped(
        orchestrator.cancelDelegatedTask({
          parentThreadId: parent.threadId,
          taskId: member!.task_id!,
          command: {
            type: "thread.stop",
            commandId: CommandId.make("command:cancel-race:stop"),
            threadId: child,
          },
          stopDescendants: () =>
            Deferred.succeed(locked, undefined).pipe(
              Effect.andThen(Deferred.await(completeRecorded)),
            ),
        }),
      );
      yield* Deferred.await(locked);
      const completing = yield* Effect.forkScoped(finish(child, "completed", completeRecorded));
      yield* Fiber.join(cancelling);
      yield* Fiber.join(completing);
      const persisted = yield* sink.waves!.find(parent.threadId, { waveId: wave!.waveId });
      assert.equal(persisted?.settled_members, 1);
      assert.deepEqual(
        (yield* sink.waves!.memberDetails(wave!.waveId)).map((seat) => seat.status),
        ["interrupted"],
      );
      const { runs } = yield* orchestrator.getThreadRecords(parent.threadId, ["runs"]);
      assert.equal(runs[0]?.delegatedCompletion?.nextGeneration, 2);
    }),
  );

  it.effect("holds a seat while its child has a committed nested wave", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const parent = yield* seed("descendants");
      const outerRequest = request(parent, "outer", "all_settled", 2, 1);
      const outputSchema = { type: ["object", "null"] };
      const { wave: outer } = yield* orchestrator.dispatch({
        ...outerRequest,
        manifest: {
          ...outerRequest.manifest,
          seats: outerRequest.manifest.seats.map((seat) => ({ ...seat, outputSchema })),
        },
      });
      const child = childId(yield* launch(parent.threadId, outer!.waveId, 0));
      const { runs } = yield* orchestrator.getThreadRecords(child, ["runs"]);
      const { id: runId, rootNodeId, delegatedTaskId } = runs[0]!;
      assert.isDefined(delegatedTaskId);
      assert.deepEqual(runs[0]?.outputSchema, outputSchema);
      yield* orchestrator.dispatch({
        type: "run.output.submit",
        commandId: CommandId.make("command:outer:initial-output"),
        threadId: child,
        runId,
        value: null,
      });
      const { wave: inner } = yield* orchestrator.dispatch(
        request(
          {
            threadId: child,
            runId,
            rootNodeId: rootNodeId!,
          },
          "inner",
          "all_settled",
          1,
        ),
      );
      yield* finish(child);
      assert.isTrue(yield* orchestrator.delegatedTaskResultPending(child));
      assert.deepEqual(
        (yield* sink.waves!.memberDetails(outer!.waveId)).map((member) => member.status),
        ["running", "queued"],
      );
      const grandchild = childId(yield* launch(child, inner!.waveId, 0));
      yield* finish(grandchild);
      yield* orchestrator.recoverDelegatedTask(child, { completedRunId: runId });
      assert.isTrue(yield* orchestrator.delegatedTaskResultPending(child));
      assert.deepEqual(
        (yield* sink.waves!.memberDetails(outer!.waveId)).map((member) => member.status),
        ["running", "queued"],
      );
      const source = yield* orchestrator.getThreadRecords(child, ["runs"]);
      yield* deliver(source.runs[0]!, false);
      const afterDelivery = yield* orchestrator.getThreadRecords(child, ["runs"]);
      assert.lengthOf(afterDelivery.runs, 2);
      const wake = afterDelivery.runs.at(-1)!;
      assert.equal(wake.delegatedTaskId, delegatedTaskId);
      assert.deepEqual(wake.outputSchema, outputSchema);
      assert.isTrue(yield* orchestrator.delegatedTaskResultPending(child));
      yield* sink.write({
        events: [
          events.runUpdated({
            id: "event:inner-wave-report-start",
            threadId: child,
            runId: wake.id,
            occurredAt: yield* DateTime.now,
            payload: { ...wake, status: "running", startedAt: yield* DateTime.now },
          }),
          events.messageUpdated({
            id: "event:inner-wave-report-response",
            runId: wake.id,
            occurredAt: yield* DateTime.now,
            payload: messageFixture({
              id: MessageId.make("message:inner-wave-report-response"),
              threadId: child,
              runId: wake.id,
              nodeId: wake.rootNodeId,
              role: "assistant",
              createdBy: "agent",
              creationSource: "provider",
              text: "The inner wave found two issues.",
              createdAt: yield* DateTime.now,
            }),
          }),
        ],
      });
      const verdict = { verdict: "approve", summary: "Two minor issues", minorsCount: 2 } as const;
      yield* orchestrator.dispatch({
        type: "run.output.submit",
        commandId: CommandId.make("command:outer:wake-output"),
        threadId: child,
        runId: wake.id,
        value: verdict,
      });
      yield* finish(child);
      assert.isFalse(yield* orchestrator.delegatedTaskResultPending(child));
      assert.deepEqual(
        (yield* sink.waves!.memberDetails(outer!.waveId)).map((member) => member.status),
        ["completed", "scheduled"],
      );
      const before = yield* orchestrator.getThreadRecords(parent.threadId, [
        "subagents",
        "turnItems",
      ]);
      const accepted = { status: "accepted", sourceRunId: wake.id, value: verdict } as const;
      assert.equal(before.subagents[0]?.result, "The inner wave found two issues.");
      assert.deepEqual(before.subagents[0]?.structuredResult, accepted);
      const item = before.turnItems.find((item) => item.type === "subagent");
      assert.deepEqual(item?.structuredVerdict, verdict);
      const secondChild = childId(yield* launch(parent.threadId, outer!.waveId, 1));
      yield* finish(secondChild);
      const after = yield* orchestrator.getThreadRecords(parent.threadId, ["runs", "subagents"]);
      assert.deepEqual(after.subagents[1]?.structuredResult, {
        status: "missing",
        sourceRunId: null,
      });
      const wakeText = after.runs[0]?.delegatedCompletion?.delivery?.waveNotice?.text ?? "";
      assert.include(wakeText, JSON.stringify(accepted));
      assert.include(wakeText, '"structuredResult":{"status":"missing","sourceRunId":null}');
    }),
  );

  it.effect("replays a queued seat after process loss and launches it after its parent ended", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const recoveryService = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
      const sql = yield* SqlClient.SqlClient;
      const parent = yield* seed("restart");
      const { wave } = yield* orchestrator.dispatch(request(parent, "serial", "all_settled", 2, 1));
      const waveId = wave!.waveId;
      const first = childId(yield* launch(parent.threadId, waveId, 0));
      yield* finish(parent.threadId);
      yield* finish(first);
      yield* sql`
        UPDATE orchestration_v2_effect_outbox SET status = 'running', lease_owner = 'lost-worker'
        WHERE effect_id = ${`effect:${waveId}:seat:1`}
      `;
      const recovery = yield* recoveryService.recover;
      assert.equal(recovery.requeuedEffects, 1);
      const second = childId(yield* launch(parent.threadId, waveId, 1));
      yield* finish(second);
      const projection = yield* orchestrator.getThreadProjection(parent.threadId);
      assert.deepEqual(
        projection.subagents.map((task) => task.completionWake),
        ["wave_barrier", "wave_barrier"],
      );
      assert.include(
        projection.runs[0]?.delegatedCompletion?.delivery?.waveNotice?.text,
        "settled (2 members)",
      );
      yield* deliver(projection.runs[0]!);
      const { turnItems } = yield* orchestrator.getThreadRecords(parent.threadId, ["turnItems"]);
      const notifications = turnItems.filter((item) => item.type === "notification");
      assert.lengthOf(notifications, 1);
      assert.equal(notifications[0]?.outcome, "completed");
      assert.equal(notifications[0]?.summary, "2 delegated tasks finished: Reviewer 1, Reviewer 2");
    }),
  );

  it.effect(
    "names the batch cleanup call in the final wave notice when a seat holds a worktree",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const parent = yield* seed("cleanup-hint");
        const { wave } = yield* orchestrator.dispatch(request(parent, "hint", "all_settled", 1));
        const waveId = wave!.waveId;
        const child = childId(yield* launch(parent.threadId, waveId, 0));
        yield* finish(parent.threadId);
        const { runs } = yield* orchestrator.getThreadRecords(child, ["runs"]);
        const run = runs.at(-1)!;
        const now = yield* DateTime.now;
        yield* sink.write({
          events: [
            {
              type: "run.workspace-artifact.updated",
              id: EventId.make("event:cleanup-hint-workspace"),
              threadId: child,
              runId: run.id,
              occurredAt: now,
              payload: {
                runId: run.id,
                workspace: {
                  status: "ready",
                  branch: "hbt/child/hint",
                  worktreePath: "/worktrees/hint",
                  baseCommitSha: "a".repeat(40),
                  headCommitSha: "b".repeat(40),
                  commitCount: 1,
                  dirtyFileCount: 0,
                  diffStat: "0 files",
                },
              },
            },
          ],
        });
        yield* finish(child);
        const projection = yield* orchestrator.getThreadProjection(parent.threadId);
        const notice = projection.runs[0]?.delegatedCompletion?.delivery?.waveNotice?.text ?? "";
        assert.include(notice, "1 settled seat still holds worktrees.");
        assert.include(notice, waveId);
      }),
  );

  it.effect(
    "resends an unaccepted wave wake with its original message after runtime recovery",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
        const parent = yield* seed("wake-recovery");
        const { wave } = yield* orchestrator.dispatch(request(parent, "notice", "all_settled", 1));
        const child = childId(yield* launch(parent.threadId, wave!.waveId, 0));
        yield* finish(parent.threadId);
        yield* finish(child);
        const { runs } = yield* orchestrator.getThreadRecords(parent.threadId, ["runs"]);
        const messageId = yield* deliver(
          runs.find((run) => run.id === parent.runId)!,
          false,
        );
        const wake = (yield* orchestrator.getThreadRecords(parent.threadId, ["runs"])).runs.find(
          (run) => run.userMessageId === messageId,
        )!;
        assert.equal(wake.status, "starting");
        yield* recovery.recover;
        yield* orchestrator.recoverDelegatedTasks;
        const projection = yield* orchestrator.getThreadProjection(parent.threadId);
        assert.equal(projection.runs.find((run) => run.id === wake.id)?.status, "starting");
        assert.lengthOf(
          projection.messages.filter(
            (message) => message.delegatedCompletion?.waveNoticeId !== undefined,
          ),
          1,
        );
        const effects = yield* outbox.listByCommandId(
          CommandId.make(`command:restart-resend:${wake.id}`),
        );
        assert.deepEqual(
          effects.map((effect) => [effect.status, effect.request.type]),
          [["pending", "provider-turn.start"]],
        );
      }),
  );

  it.effect("cancels scheduled and unlaunched seats once when the parent stops", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const parent = yield* seed("stop-seats");
      const { wave } = yield* orchestrator.dispatch(request(parent, "stop", "each", 3, 1));
      yield* orchestrator.dispatch({
        type: "thread.stop",
        commandId: CommandId.make("command:stop-seats:stop"),
        threadId: parent.threadId,
      });
      yield* launch(parent.threadId, wave!.waveId, 0);
      const durable = yield* sink.waves!.find(parent.threadId, { waveId: wave!.waveId });
      assert.equal(durable?.settled_members, 3);
      assert.equal(durable?.status, "settled");
    }),
  );

  it.effect("surfaces a live wave question for the parent while the member is unfinished", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const hub = yield* SubagentActivityHub.SubagentActivityHub;
      const sink = yield* EventSink.EventSinkV2;
      const parent = yield* seed("question");
      const { wave } = yield* orchestrator.dispatch(request(parent, "ask", "all_settled", 1));
      const launched = yield* launch(parent.threadId, wave!.waveId, 0);
      const child = childId(launched);
      for (const { event } of launched.storedEvents) yield* hub.ingestDomainEvent(event);
      const run = (yield* orchestrator.getThreadRecords(child, ["runs"])).runs[0]!;
      const now = yield* DateTime.now;
      const id = RuntimeRequestId.make("request:wave-question");
      yield* hub.ingestDomainEvent({
        id: EventId.make("event:wave-question"),
        type: "runtime-request.updated",
        threadId: child,
        runId: run.id,
        occurredAt: now,
        payload: {
          id,
          nodeId: run.rootNodeId!,
          providerTurnId: null,
          nativeRequestRef: null,
          kind: "user_input",
          status: "pending",
          responseCapability: {
            type: "live",
            providerSessionId: ProviderSessionId.make("session:wave-question"),
          },
          createdAt: now,
          resolvedAt: null,
        },
      });
      const [entry] = yield* hub.getSnapshot({ parentThreadId: parent.threadId });
      assert.deepEqual(
        entry?.pendingActions.map((action) => [action.requestId, action.audience]),
        [[id, "parent"]],
      );
      assert.equal(
        (yield* sink.waves!.find(parent.threadId, { waveId: wave!.waveId }))?.settled_members,
        0,
      );
    }),
  );

  it.effect.each(["open", "settled"] as const)(
    "answers a message-based question when the delegated task is %s",
    (taskState) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const parent = yield* seed(`answer-${taskState}`);
        const waveRequest = request(parent, "ask", "all_settled", 1);
        const outputSchema = { type: "string", enum: ["blue"] };
        const { wave } = yield* orchestrator.dispatch({
          ...waveRequest,
          manifest: {
            ...waveRequest.manifest,
            seats: waveRequest.manifest.seats.map((seat) => ({ ...seat, outputSchema })),
          },
        });
        const child = childId(yield* launch(parent.threadId, wave!.waveId, 0));
        const records = orchestrator.getThreadRecords(child, ["runs"]);
        const source = (yield* records).runs[0]!;
        assert.isDefined(source.delegatedTaskId);
        if (taskState === "settled") yield* finish(child);
        const now = yield* DateTime.now;
        const nodeId = NodeId.make(`node:question-${taskState}`);
        const id = RuntimeRequestId.make(`request:answer-${taskState}`);
        const scope = { threadId: child, runId: source.id, nodeId, occurredAt: now };
        yield* sink.write({
          events: [
            {
              ...scope,
              id: EventId.make(`event:${id}:request`),
              type: "runtime-request.updated",
              payload: {
                id,
                nodeId,
                providerTurnId: null,
                nativeRequestRef: null,
                kind: "user_input",
                status: "pending",
                responseCapability: { type: "message" },
                createdAt: now,
                resolvedAt: null,
              },
            },
            {
              ...scope,
              id: EventId.make(`event:${id}:item`),
              type: "turn-item.updated",
              payload: turnItemFixture({
                id: TurnItemId.make(`item:${id}`),
                type: "user_input_request",
                threadId: child,
                runId: source.id,
                nodeId,
                ordinal: 0,
                status: "waiting",
                startedAt: now,
                completedAt: null,
                updatedAt: now,
                requestId: id,
                questions: [
                  { id: "color", header: "Color", question: "Which color?", options: [] },
                ],
              }),
            },
          ],
        });
        yield* orchestrator.dispatch({
          type: "runtime-request.respond",
          commandId: CommandId.make(`command:${id}:answer`),
          threadId: child,
          requestId: id,
          answers: { color: "blue" },
        });
        const answer = (yield* records).runs.find(
          (run) => run.userMessageId === MessageId.make(`async-answer:${id}`),
        )!;
        if (taskState === "settled") {
          assert.isDefined(answer.delegatedTaskId);
          assert.notEqual(answer.delegatedTaskId, source.delegatedTaskId);
          assert.isUndefined(answer.outputSchema);
          return;
        }
        assert.equal(answer.status, "queued");
        assert.equal(answer.delegatedTaskId, source.delegatedTaskId);
        assert.deepEqual(answer.outputSchema, outputSchema);
        yield* sink.write({
          events: [
            {
              ...scope,
              id: EventId.make(`event:${id}:source-completed`),
              type: "run.updated",
              payload: { ...source, status: "completed", completedAt: now },
            },
          ],
        });
        yield* orchestrator.recoverDelegatedTask(child, { completedRunId: source.id });
        assert.equal((yield* orchestrator.getThreadShell(child))?.activeRunId, answer.id);

        yield* Effect.gen(function* () {
          const toolkit = yield* ThreadToolkit;
          const result = yield* toolkit.handle("hobotnica_submit_output", { json: '"blue"' });
          yield* Stream.runDrain(result);
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              McpToolAccess.HandlersLayer.layer(ThreadMcpHandlers.layer),
              ThreadManagementServiceTestkit.layer.pipe(Layer.provide(CommandReceiptStore.layer)),
              NodeCrypto.layer,
            ),
          ),
          Effect.provideService(McpInvocationContext, mcpScope(child)),
        );
        assert.equal(
          (yield* records).runs.find((run) => run.id === answer.id)?.output?.value,
          "blue",
        );
      }),
  );

  it.effect.each(["runtime", "interaction", "provider"] as const)(
    "settles a queued seat refused by the parent's current %s settings",
    (kind) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const settings = yield* ServerSettings.ServerSettingsService;
        const parent = yield* seed(`changed-${kind}`);
        const { wave } = yield* orchestrator.dispatch(
          request(parent, "queued", "all_settled", 2, 1),
        );
        const waveId = wave!.waveId;
        const first = childId(yield* launch(parent.threadId, waveId, 0));
        const { thread } = yield* orchestrator.getThreadRecords(parent.threadId, []);
        if (kind === "provider") {
          yield* settings.updateSettings({
            projectSettingsOverrides: {
              [thread.projectId]: { providerInstances: { [instanceId]: { enabled: false } } },
            },
          });
        } else {
          const command =
            kind === "runtime"
              ? ({ type: "thread.runtime-mode.set", runtimeMode: "approval-required" } as const)
              : ({ type: "thread.interaction-mode.set", interactionMode: "plan" } as const);
          yield* orchestrator.dispatch({
            ...command,
            commandId: CommandId.make(`command:changed-${kind}:mode`),
            threadId: parent.threadId,
          });
        }
        yield* finish(first);
        yield* launch(parent.threadId, waveId, 1, false);
        if (kind === "provider") {
          yield* settings.updateSettings({
            projectSettingsOverrides: {
              [thread.projectId]: { providerInstances: { [instanceId]: { enabled: true } } },
            },
          });
        }
        assert.deepEqual(
          (yield* sink.waves!.memberDetails(waveId)).map(({ status, thread_id }) => [
            status,
            thread_id,
          ]),
          [
            ["completed", first],
            ["failed", null],
          ],
        );
        assert.equal((yield* sink.waves!.find(parent.threadId, { waveId }))?.status, "settled");
        const run = yield* (yield* ProjectionStore.ProjectionStoreV2).getRun(
          parent.threadId,
          parent.runId,
        );
        assert.include(
          run?.delegatedCompletion?.delivery?.waveNotice?.text,
          '"label":"Reviewer 2","status":"failed"',
        );
        const reason =
          kind === "provider"
            ? "The provider for this project is disabled."
            : "A wave seat exceeds the parent thread's current mode.";
        assert.include(run?.delegatedCompletion?.delivery?.waveNotice?.text, reason);
        const page = yield* (yield* statusReader(orchestrator, parent.threadId))({ waveId });
        if (!("members" in page)) throw new Error("Expected a wave page");
        assert.deepEqual(page.members[1], {
          seatIndex: 1,
          label: "Reviewer 2",
          status: "failed",
          launchFailureReason: reason,
          task: null,
        });
      }),
  );

  it.effect.each(["unavailable provider", "infrastructure failure", "no recorded reason"] as const)(
    "wakes on the first failure with why its seat did not launch (%s)",
    (scenario) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const sql = yield* SqlClient.SqlClient;
        const parent = yield* seed(`launch-reason-${scenario.replaceAll(" ", "-")}`);
        const command = request(parent, "reasons", "first_failure_or_all", 2);
        const missing = ProviderInstanceId.make("codex_missing");
        // Enabled in settings, but no adapter is registered for it.
        yield* (yield* ServerSettings.ServerSettingsService).updateSettings({
          providerInstances: {
            [missing]: { driver: ProviderDriverKind.make("codex"), enabled: true },
          },
        });
        const { wave } = yield* orchestrator.dispatch({
          ...command,
          manifest: {
            ...command.manifest,
            seats: command.manifest.seats.map((seat, index) =>
              scenario === "unavailable provider" && index === 0
                ? { ...seat, modelSelection: { ...seat.modelSelection, instanceId: missing } }
                : seat,
            ),
          },
        });
        const waveId = wave!.waveId;
        let summary = "Seat did not launch.";
        if (scenario === "no recorded reason") {
          // A seat settled before reasons were recorded.
          yield* sink.write({
            events: [
              {
                id: EventId.make("event:launch-reason:old"),
                type: "wave.member.settled",
                threadId: parent.threadId,
                runId: parent.runId,
                occurredAt: yield* DateTime.now,
                payload: { waveId, seatIndex: 0, status: "failed" },
              },
            ],
          });
        } else {
          if (scenario === "infrastructure failure") {
            yield* sql`
              CREATE TRIGGER fail_seat_launch BEFORE UPDATE ON orchestration_v2_projection_wave_members
              WHEN NEW.status = 'running' BEGIN SELECT RAISE(ABORT, 'secret /path'); END
            `;
            assert.isTrue(Exit.isFailure(yield* Effect.exit(launch(parent.threadId, waveId, 0))));
            yield* sql`DROP TRIGGER fail_seat_launch`;
            yield* orchestrator.dispatch({
              type: "wave.member.launch",
              commandId: CommandId.make(`${WaveCoordinator.waveSeatCommandId(waveId, 0)}:failed`),
              parentThreadId: parent.threadId,
              waveId,
              seatIndex: 0,
              launchFailed: true,
            });
            summary = "Every launch attempt failed. The server log has the cause.";
          } else {
            yield* launch(parent.threadId, waveId, 0);
            summary = "Provider codex_missing is unavailable.";
          }
          const { runs } = yield* orchestrator.getThreadRecords(parent.threadId, ["runs"]);
          const notice = runs[0]?.delegatedCompletion?.delivery?.waveNotice?.text ?? "";
          assert.include(notice, "reported its first failure");
          assert.equal(JSON.parse(notice.split("\n")[1]!).summary, summary);
        }
        yield* finish(childId(yield* launch(parent.threadId, waveId, 1)));
        const { runs } = yield* orchestrator.getThreadRecords(parent.threadId, ["runs"]);
        const cohort = runs[0]?.delegatedCompletion;
        const final = [cohort?.delivery?.waveNotice, ...(cohort?.pendingWaveNotices ?? [])].find(
          (notice) => notice?.id === `${waveId}:final`,
        );
        const [seat] = final!.text
          .split("\n")
          .slice(1)
          .map((line) => JSON.parse(line));
        assert.deepInclude(seat, { label: "Reviewer 1", status: "failed", summary });
      }).pipe(Effect.provide(Layer.fresh(layerTest))),
  );

  it("bounds a launch failure reason to one line", () => {
    const reason = WaveCoordinator.boundLaunchFailureReason(
      `first\n\tsecond\u0000\u202e ${"é".repeat(300)}`,
    );
    assert.isTrue(reason?.startsWith("first second é"));
    assert.isAtMost(Buffer.byteLength(reason ?? "", "utf8"), 240);
    assert.isNull(WaveCoordinator.boundLaunchFailureReason(" \n\u0000\u200b"));
  });

  it.effect("settles a rejected final launch attempt before retiring its outbox effect", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const sql = yield* SqlClient.SqlClient;
      const parent = yield* seed("exhausted-launch");
      const { wave } = yield* orchestrator.dispatch(
        request(parent, "rejected", "all_settled", 2, 1),
      );
      const waveId = wave!.waveId;
      const launchId = `effect:${waveId}:seat:0`;
      yield* sql`
        UPDATE orchestration_v2_effect_outbox
        SET status = 'succeeded'
        WHERE thread_id = ${parent.threadId} AND effect_id != ${launchId}
      `;
      yield* sql`
        UPDATE orchestration_v2_effect_outbox SET attempt_count = 4 WHERE effect_id = ${launchId}
      `;
      yield* sink.commitRejectedCommand({
        commandId: WaveCoordinator.waveSeatCommandId(waveId, 0),
        threadId: parent.threadId,
        commandType: "wave.member.launch",
        rejectedAt: yield* DateTime.now,
        error: "Simulated final launch rejection",
      });
      assert.isTrue(yield* worker.runOnce());
      assert.equal(Option.getOrThrow(yield* outbox.get(launchId)).status, "failed");
      assert.deepEqual(
        (yield* sink.waves!.memberDetails(waveId)).map(({ status }) => status),
        ["failed", "scheduled"],
      );
      yield* finish(childId(yield* launch(parent.threadId, waveId, 1)));
      const { runs } = yield* orchestrator.getThreadRecords(parent.threadId, ["runs"]);
      const notice = runs[0]?.delegatedCompletion?.delivery?.waveNotice?.text ?? "";
      assert.include(notice, '"label":"Reviewer 1","status":"failed"');
      const [rejectedSeat] = notice
        .split("\n")
        .slice(1)
        .map((line) => JSON.parse(line));
      assert.deepEqual(
        {
          seatIndex: rejectedSeat.seatIndex,
          taskId: rejectedSeat.taskId,
          status: rejectedSeat.status,
          summary: rejectedSeat.summary,
        },
        {
          seatIndex: 0,
          taskId: null,
          status: "failed",
          summary: "Simulated final launch rejection",
        },
      );
      assert.equal((yield* sink.waves!.find(parent.threadId, { waveId }))?.settled_members, 2);
    }).pipe(Effect.provide(Layer.fresh(layerTest))),
  );

  it.effect("leaves the label key out of the final notice of a wave whose seats have none", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const parent = yield* seed("unlabelled-wave");
      const command = request(parent, "unlabelled", "all_settled", 2);
      const { wave } = yield* orchestrator.dispatch({
        ...command,
        manifest: {
          ...command.manifest,
          seats: command.manifest.seats.map(
            ({ brief, modelSelection, runtimeMode, interactionMode }) => ({
              brief,
              modelSelection,
              runtimeMode,
              interactionMode,
            }),
          ),
        },
      });
      const waveId = wave!.waveId;
      for (const seatIndex of [0, 1]) {
        yield* finish(childId(yield* launch(parent.threadId, waveId, seatIndex)));
      }
      const { runs } = yield* orchestrator.getThreadRecords(parent.threadId, ["runs"]);
      const notice = runs[0]?.delegatedCompletion?.delivery?.waveNotice?.text ?? "";
      const rows = notice
        .split("\n")
        .slice(1)
        .map((line) => JSON.parse(line));
      assert.deepEqual(
        rows.map(({ seatIndex, status }) => [seatIndex, status]),
        [
          [0, "completed"],
          [1, "completed"],
        ],
      );
      for (const row of rows) {
        assert.isString(row.taskId);
        assert.notProperty(row, "label");
      }
    }).pipe(Effect.provide(Layer.fresh(layerTest))),
  );

  it.effect.each(["pending", "running"] as const)(
    "retains a preparing seat across restart with its prepare effect %s",
    (beforeRestart) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
        const sql = yield* SqlClient.SqlClient;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const parent = yield* seed(`preparation-${beforeRestart}`);
        const command = request(parent, "worktree", "all_settled", 1);
        const { wave } = yield* orchestrator.dispatch({
          ...command,
          manifest: {
            ...command.manifest,
            seats: [
              {
                ...command.manifest.seats[0]!,
                workspaceStrategy: { type: "worktree", baseRef: "main" },
              },
            ],
          },
        });
        const child = childId(yield* launch(parent.threadId, wave!.waveId, 0));
        const effectId = `effect:${WaveCoordinator.waveSeatCommandId(wave!.waveId, 0)}:prepare`;
        const before = yield* orchestrator.getThreadRecords(child, ["runs"]);
        assert.equal(before.runs[0]?.status, "preparing");
        if (beforeRestart === "running") {
          yield* sql`
          UPDATE orchestration_v2_effect_outbox SET status = 'running', lease_owner = 'lost-worker'
          WHERE effect_id = ${effectId}
        `;
          yield* orchestrator.dispatch({
            type: "prepared-run.progress",
            commandId: CommandId.make("preparation-was-forked"),
            threadId: child,
            runId: before.runs[0]!.id,
            phase: "worktree",
          });
        }
        yield* recovery.recover;
        const recorded = Option.getOrThrow(yield* outbox.get(effectId));
        assert.equal(recorded.status, "pending");
        assert.deepEqual(recorded.request, {
          type: "run.workspace.prepare",
          runId: before.runs[0]!.id,
        });
        const after = yield* orchestrator.getThreadRecords(child, ["runs"]);
        assert.equal(after.runs[0]?.status, "preparing");
        yield* orchestrator.dispatch({
          type: "prepared-run.release",
          commandId: CommandId.make(`release-${beforeRestart}`),
          threadId: child,
          runId: after.runs[0]!.id,
        });
        yield* finish(child);
        const sink = yield* EventSink.EventSinkV2;
        assert.equal(
          (yield* sink.waves!.find(parent.threadId, { waveId: wave!.waveId }))?.status,
          "settled",
        );
      }),
  );

  it.effect("counts a worktree preparation failure once and admits the next scheduled seat", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const parent = yield* seed("failed-launch");
      const command = request(parent, "prepare", "all_settled", 2, 1);
      const [first, second] = command.manifest.seats;
      const { wave } = yield* orchestrator.dispatch({
        ...command,
        manifest: {
          ...command.manifest,
          seats: [{ ...first!, workspaceStrategy: { type: "worktree", baseRef: "HEAD" } }, second!],
        },
      });
      const waveId = wave!.waveId;
      const child = childId(yield* launch(parent.threadId, waveId, 0));
      const { runs } = yield* orchestrator.getThreadRecords(child, ["runs"]);
      const runId = runs[0]!.id;
      const failPreparation = {
        type: "prepared-run.fail" as const,
        commandId: CommandId.make("command:failed-launch:prepare-fail"),
        threadId: child,
        runId,
        failure: {
          class: "unknown" as const,
          message: "Worktree unavailable",
          code: null,
          retryable: false,
        },
      };
      yield* orchestrator.dispatch(failPreparation);
      yield* orchestrator.dispatch(failPreparation);
      yield* orchestrator.recoverDelegatedTask(child, { completedRunId: runId });
      assert.deepEqual(
        (yield* sink.waves!.memberDetails(waveId)).map((member) => member.status),
        ["failed", "scheduled"],
      );
      yield* finish(childId(yield* launch(parent.threadId, waveId, 1)));
      assert.equal((yield* sink.waves!.find(parent.threadId, { waveId }))?.settled_members, 2);
    }),
  );

  it.effect("purges the child brief and removes the wave manifest when the parent is deleted", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const sink = yield* EventSink.EventSinkV2;
      const parent = yield* seed("wave-purge");
      const { wave } = yield* orchestrator.dispatch(request(parent, "purge", "all_settled", 2, 1));
      const waveId = wave!.waveId;
      const child = childId(yield* launch(parent.threadId, waveId, 0));
      yield* finish(child);
      yield* orchestrator.dispatch({
        type: "thread.delete",
        commandId: CommandId.make("command:wave-purge:delete-child"),
        threadId: child,
      });
      yield* maintenance.purgeDeletedThread(child);
      const [first, second] = yield* sink.waves!.memberDetails(waveId);
      assert.isNull(first?.resolved_brief);
      assert.isNull(first?.thread_id);
      assert.isString(second?.resolved_brief);
      yield* orchestrator.dispatch({
        type: "thread.delete",
        commandId: CommandId.make("command:wave-purge:delete-parent"),
        threadId: parent.threadId,
      });
      yield* maintenance.purgeDeletedThread(parent.threadId);
      assert.isUndefined(yield* sink.waves!.find(parent.threadId, { waveId }));
      assert.isEmpty(yield* sink.waves!.memberDetails(waveId));
    }),
  );

  it.effect(
    "keeps two explicit waves and an ordinary sibling distinct on both telemetry paths",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const hub = yield* SubagentActivityHub.SubagentActivityHub;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const parent = yield* seed("fleet-parity");
        const one = yield* orchestrator.dispatch(request(parent, "one", "each", 1));
        const two = yield* orchestrator.dispatch(request(parent, "two", "each", 1));
        const first = yield* launch(parent.threadId, one.wave!.waveId, 0);
        const second = yield* launch(parent.threadId, two.wave!.waveId, 0);
        const sibling = yield* orchestrator.dispatch({
          type: "delegated_task.request",
          commandId: CommandId.make("command:fleet-parity:sibling"),
          createdBy: "agent",
          creationSource: "mcp",
          parentThreadId: parent.threadId,
          parentRunId: parent.runId,
          parentNodeId: parent.rootNodeId,
          modelSelection,
          task: "An ordinary sibling",
          runtimeMode: "full-access",
          interactionMode: "default",
        });
        for (const { event } of [
          ...first.storedEvents,
          ...second.storedEvents,
          ...sibling.storedEvents,
        ]) {
          yield* hub.ingestDomainEvent(event);
        }
        const live = yield* hub.getSnapshot({ parentThreadId: parent.threadId });
        const reconnect = yield* projections.listThreadSubagentsPage({
          threadId: parent.threadId,
          limit: 10,
        });
        const membership = (
          entries: ReadonlyArray<
            Pick<OrchestrationV2Subagent, "rosterName" | "seatIndex"> & { waveId: string | null }
          >,
        ) =>
          entries
            .map(({ waveId, rosterName, seatIndex }) => [waveId, rosterName, seatIndex])
            .sort();
        assert.deepEqual(membership(live), membership(reconnect.subagents));
        assert.lengthOf(new Set(live.map((entry) => entry.waveId)), 3);
      }),
  );
});
