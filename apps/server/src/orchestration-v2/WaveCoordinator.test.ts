import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  EnvironmentId,
  type OrchestrationV2Run,
  type ServerProvider,
  TeamRoster,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  RuntimeRequestId,
  OrchestratorMcpDelegateWaveInput,
  ThreadId,
  type OrchestrationV2Subagent,
} from "@hobotnica/contracts";
import * as IdAllocator from "@hobotnica/provider-core/server/IdAllocator";
import type * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import type { McpInvocationScope } from "../mcp/McpInvocationContext.ts";
import * as OrchestratorMcpService from "../mcp/OrchestratorMcpService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as ThreadLaunchService from "./ThreadLaunchService.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionMaintenance from "./ProjectionMaintenance.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderRuntimeRecoveryService from "./ProviderRuntimeRecoveryService.ts";
import { matchedRosterContext } from "./MatchedRosterContext.ts";
import { userFacingDispatchErrorMessage } from "./UserFacingErrors.ts";
import * as SubagentActivityHub from "./SubagentActivityHub.ts";
import * as WaveCoordinator from "./WaveCoordinator.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";

const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.4" };
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("Wave tests settle recorded runs without provider processes"),
} as ProviderAdapter.ProviderAdapterV2["Service"];

const database = SqlitePersistence.layerMemory;
const settingsLayer = ServerSettings.layerTest({ continueThreadsAfterServerUpdate: false });
const harness = ProviderReplayHarness.layerWithRegistry(
  { name: "durable-wave" },
  ProviderAdapterRegistry.layerFromAdapters([adapter]),
  { databaseLayer: database, runEffectWorker: false, serverSettingsLayer: settingsLayer },
);
const storage = Layer.mergeAll(
  SubagentActivityHub.layer.pipe(Layer.provideMerge(harness)),
  Layer.merge(ProjectionMaintenance.layer, ProjectionStore.layer).pipe(Layer.provide(database)),
  database,
);
const layerTest = ProviderRuntimeRecoveryService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(storage, settingsLayer, IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layer))),
  ),
  Layer.provideMerge(Layer.merge(storage, settingsLayer)),
);

const seed = Effect.fn("WaveTest.seed")(function* (name: string) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const threadId = ThreadId.make(`thread:${name}`);
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make(`command:${name}:create`),
    threadId,
    projectId: ProjectId.make("project:durable-wave"),
    createdBy: "user",
    creationSource: "web",
    title: "Wave parent",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
  });
  yield* orchestrator.dispatch({
    type: "message.dispatch",
    commandId: CommandId.make(`command:${name}:message`),
    messageId: MessageId.make(`message:${name}:prompt`),
    threadId,
    createdBy: "user",
    creationSource: "web",
    text: "Start a wave",
    attachments: [],
    dispatchMode: { type: "start_immediately" },
  });
  const projection = yield* orchestrator.getThreadProjection(threadId);
  const run = projection.runs[0]!;
  assert.isNotNull(run.rootNodeId);
  return { threadId, runId: run.id, rootNodeId: run.rootNodeId! };
});

const request = (
  parent: Effect.Success<ReturnType<typeof seed>>,
  key: string,
  wakePolicy: "all_settled" | "first_failure_or_all" | "each",
  count: number,
  maxParallel = count,
) => ({
  type: "wave.request" as const,
  commandId: CommandId.make(`command:${parent.threadId}:${key}`),
  parentThreadId: parent.threadId,
  clientRequestId: key,
  fingerprint: key,
  manifest: {
    parentRunId: parent.runId,
    parentNodeId: parent.rootNodeId,
    rosterName: "Review Council",
    wakePolicy,
    maxParallel,
    seats: Array.from({ length: count }, (_, index) => ({
      label: `Reviewer ${index + 1}`,
      brief: `Seat ${index + 1} brief`,
      modelSelection,
      runtimeMode: "full-access" as const,
      interactionMode: "default" as const,
    })),
  },
});

const launch = Effect.fn("WaveTest.launch")(function* (
  parentThreadId: ThreadId,
  waveId: string,
  seatIndex: number,
  finalAttempt = true,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  return yield* orchestrator.dispatch({
    type: "wave.member.launch",
    commandId: WaveCoordinator.waveSeatCommandId(waveId, seatIndex),
    parentThreadId,
    waveId,
    seatIndex,
    finalAttempt,
  });
});

const finish = Effect.fn("WaveTest.finish")(function* (
  threadId: ThreadId,
  status: "completed" | "interrupted" | "failed" = "completed",
  recorded?: Deferred.Deferred<void>,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const sink = yield* EventSink.EventSinkV2;
  const { runs } = yield* orchestrator.getThreadRecords(threadId, ["runs"]);
  const run = runs.at(-1)!;
  const now = yield* DateTime.now;
  yield* sink.write({
    events: [
      {
        id: EventId.make(`event:${run.id}:${status}`),
        type: "run.updated",
        threadId,
        runId: run.id,
        occurredAt: now,
        payload: { ...run, status, completedAt: now },
      },
    ],
  });
  if (recorded !== undefined) yield* Deferred.succeed(recorded, undefined);
  yield* orchestrator.recoverDelegatedTask(threadId, { completedRunId: run.id });
});

const childId = (result: Orchestrator.OrchestratorV2DispatchResult) => {
  const event = result.storedEvents.find(
    ({ event }) => event.type === "wave.member.launched",
  )?.event;
  assert.equal(event?.type, "wave.member.launched");
  if (event?.type !== "wave.member.launched") throw new Error("Missing wave launch");
  return event.payload.childThreadId;
};

const deliver = Effect.fn("WaveTest.deliver")(function* (run: OrchestrationV2Run, accept = true) {
  const { generation, messageId, taskIds } = run.delegatedCompletion!.delivery!;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  yield* orchestrator.dispatch({
    type: "message.dispatch",
    commandId: CommandId.make(`command:wake:${messageId}`),
    threadId: run.threadId,
    messageId,
    text: "Completion notification",
    attachments: [],
    dispatchMode: { type: "queue_after_active" },
    createdBy: "agent",
    creationSource: "server",
    delegatedCompletion: { parentRunId: run.id, generation, taskIds },
  });
  if (accept) {
    yield* orchestrator.dispatch({
      type: "notification.delivery.accept",
      commandId: CommandId.make(`command:accept:${messageId}`),
      threadId: run.threadId,
      messageId,
    });
  }
  return messageId;
});

it.layer(layerTest)("durable wave coordinator", (it) => {
  it.effect(
    "expands local roster briefs and names an unavailable seat before admitting anything",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const parent = yield* seed("roster-admission");
        const scope = {
          environmentId: EnvironmentId.make("environment:wave"),
          requestNamespace: "provider-session:wave",
          thread: {
            threadId: parent.threadId,
            providerSessionId: "session:wave",
            providerInstanceId: instanceId,
          },
          client: undefined,
          capabilities: new Set(["orchestration"] as const),
          issuedAt: 1,
        } satisfies McpInvocationScope;
        const provider: ServerProvider = {
          instanceId,
          driver: adapter.driver,
          enabled: true,
          installed: true,
          version: "test",
          status: "ready",
          auth: { status: "authenticated" },
          checkedAt: "2026-01-01T00:00:00.000Z",
          models: [
            {
              slug: modelSelection.model,
              name: modelSelection.model,
              isCustom: false,
              capabilities: null,
            },
          ],
          slashCommands: [],
          skills: [],
        };
        const providers = Effect.succeed([provider]);
        const now = yield* DateTime.now;
        const admittedCommit = "a".repeat(40);
        let head = admittedCommit;
        const { thread: parentThread } = yield* orchestrator.getThreadRecords(parent.threadId, []);
        yield* sink.write({
          events: [
            {
              id: EventId.make("event:wave-roster:branch"),
              type: "thread.metadata-updated",
              threadId: parent.threadId,
              occurredAt: yield* DateTime.now,
              payload: { ...parentThread, branch: "main" },
            },
          ],
        });
        const rosters = [
          {
            id: "review",
            name: "Review Council",
            keywords: ["review"],
            seats: [
              {
                id: "seat",
                label: "Reviewer",
                count: 2,
                briefTemplate: "{{seatLabel}}: {{brief}}",
              },
            ],
          },
        ];
        const live = OrchestratorMcpService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              NodeCrypto.layer,
              Layer.mock(ThreadManagementService.ThreadManagementService)({
                getThreadRecords: orchestrator.getThreadRecords,
                dispatch: orchestrator.dispatch,
                assertProviderInstanceEnabled: () => Effect.void,
              }),
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: providers,
                refreshInstance: () => providers,
                refreshWorkspaceSnapshot: () => providers,
              }),
              ProviderAdapterRegistry.layerFromAdapters([adapter]),
              Layer.mock(ProjectService.ProjectService)({
                workspaceScanDirectory: (cwd) => Effect.succeed(cwd),
                getById: () =>
                  Effect.succeedSome({
                    id: parentThread.projectId,
                    title: "Wave repository",
                    workspaceRoot: "/wave-repository",
                    defaultModelSelection: null,
                    scripts: [],
                    createdAt: DateTime.formatIso(now),
                    updatedAt: DateTime.formatIso(now),
                    deletedAt: null,
                  }),
              }),
              Layer.mock(ThreadLaunchService.ThreadLaunchService)({
                isNonGitProject: () => Effect.succeed(false),
              }),
              Layer.mock(GitVcsDriver.GitVcsDriver)({
                resolveCommit: () => Effect.sync(() => ({ commitSha: head })),
              }),
              Layer.mock(SecretRequests.SecretRequests)({}),
              ServerSettings.layerTest({ teamRosters: rosters }),
            ),
          ),
        );
        yield* Effect.gen(function* () {
          const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
          const wrongLength = yield* mcp
            .delegateWave(scope, {
              clientRequestId: "wrong-length",
              roster: "review",
              seatBriefs: ["one"],
            })
            .pipe(Effect.flip);
          assert.include(wrongLength.message, "requires 2 seatBriefs");
          const unavailable = yield* mcp
            .delegateWave(scope, {
              clientRequestId: "unavailable",
              tasks: [
                { task: "Review" },
                { task: "Review", title: "Unavailable", target: { model: "absent-model" } },
              ],
            })
            .pipe(Effect.flip);
          assert.equal(unavailable.code, "model_unavailable");
          assert.include(unavailable.message, "Seat 2 (Unavailable)");
          assert.isUndefined(
            yield* sink.waves!.find(parent.threadId, { clientRequestId: "unavailable" }),
          );

          const shared = yield* mcp.delegateWave(scope, {
            clientRequestId: "shared",
            roster: "review",
            brief: "read the diff",
          });
          const individual = yield* mcp.delegateWave(scope, {
            clientRequestId: "individual",
            roster: "review",
            seatBriefs: ["read A", "read B"],
          });
          assert.deepEqual(
            (yield* sink.waves!.members(shared.waveId)).map((row) => row.resolved_brief),
            ["Reviewer: read the diff", "Reviewer: read the diff"],
          );
          assert.deepEqual(
            (yield* sink.waves!.members(individual.waveId)).map((row) => row.resolved_brief),
            ["Reviewer: read A", "Reviewer: read B"],
          );
          const pinned = yield* mcp.delegateWave(scope, {
            clientRequestId: "pinned-worktree",
            maxParallel: 1,
            tasks: [
              { task: "Review A", isolation: "worktree" },
              { task: "Review B", isolation: "worktree" },
            ],
          });
          const first = childId(yield* launch(parent.threadId, pinned.waveId, 0));
          head = "b".repeat(40);
          yield* finish(first);
          const second = childId(yield* launch(parent.threadId, pinned.waveId, 1));
          const secondRun = (yield* orchestrator.getThreadRecords(second, ["runs"])).runs[0];
          assert.deepEqual(secondRun?.workspacePreparation, {
            type: "worktree",
            baseRef: "main",
            baseCommitSha: admittedCommit,
            startFromOrigin: false,
          });
          const capabilities = yield* mcp.capabilities(scope);
          assert.deepEqual(
            capabilities.rosters?.map(({ id, seatCount }) => [id, seatCount]),
            [["review", 2]],
          );
          yield* finish(parent.threadId);
          assert.deepEqual(
            yield* mcp.delegateWave(scope, {
              clientRequestId: "shared",
              roster: "review",
              brief: "read the diff",
            }),
            shared,
          );
        }).pipe(Effect.provide(live));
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
          (yield* sink.waves!.members(waveId)).map((member) => member.status),
          Array.from({ length: 6 }, () => "completed"),
        );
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
      const [member] = yield* sink.waves!.members(wave!.waveId);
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
        (yield* sink.waves!.members(wave!.waveId)).map((seat) => seat.status),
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
      const { wave: outer } = yield* orchestrator.dispatch(
        request(parent, "outer", "all_settled", 2, 1),
      );
      const child = childId(yield* launch(parent.threadId, outer!.waveId, 0));
      const { runs } = yield* orchestrator.getThreadRecords(child, ["runs"]);
      const { id: runId, rootNodeId } = runs[0]!;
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
        (yield* sink.waves!.members(outer!.waveId)).map((member) => member.status),
        ["running", "queued"],
      );
      const grandchild = childId(yield* launch(child, inner!.waveId, 0));
      yield* finish(grandchild);
      yield* orchestrator.recoverDelegatedTask(child, { completedRunId: runId });
      assert.isTrue(yield* orchestrator.delegatedTaskResultPending(child));
      assert.deepEqual(
        (yield* sink.waves!.members(outer!.waveId)).map((member) => member.status),
        ["running", "queued"],
      );
      const source = yield* orchestrator.getThreadRecords(child, ["runs"]);
      yield* deliver(source.runs[0]!, false);
      const afterDelivery = yield* orchestrator.getThreadRecords(child, ["runs"]);
      assert.lengthOf(afterDelivery.runs, 2);
      const wake = afterDelivery.runs.at(-1)!;
      assert.isTrue(yield* orchestrator.delegatedTaskResultPending(child));
      yield* sink.write({
        events: [
          {
            id: EventId.make("event:inner-wave-report-start"),
            type: "run.updated",
            threadId: child,
            runId: wake.id,
            occurredAt: yield* DateTime.now,
            payload: { ...wake, status: "running", startedAt: yield* DateTime.now },
          },
          {
            id: EventId.make("event:inner-wave-report-response"),
            type: "message.updated",
            threadId: child,
            runId: wake.id,
            occurredAt: yield* DateTime.now,
            payload: {
              id: MessageId.make("message:inner-wave-report-response"),
              threadId: child,
              runId: wake.id,
              nodeId: wake.rootNodeId,
              role: "assistant",
              createdBy: "agent",
              creationSource: "provider",
              text: "The inner wave found two issues.",
              attachments: [],
              streaming: false,
              createdAt: yield* DateTime.now,
              updatedAt: yield* DateTime.now,
            },
          },
        ],
      });
      yield* finish(child);
      assert.isFalse(yield* orchestrator.delegatedTaskResultPending(child));
      assert.deepEqual(
        (yield* sink.waves!.members(outer!.waveId)).map((member) => member.status),
        ["completed", "scheduled"],
      );
      const { subagents } = yield* orchestrator.getThreadRecords(parent.threadId, ["subagents"]);
      assert.equal(subagents[0]?.result, "The inner wave found two issues.");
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

  it.effect("surfaces a live wave question for the operator while the member is unfinished", () =>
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
        [[id, "operator"]],
      );
      assert.equal(
        (yield* sink.waves!.find(parent.threadId, { waveId: wave!.waveId }))?.settled_members,
        0,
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
          (yield* sink.waves!.members(waveId)).map(({ status, thread_id }) => [status, thread_id]),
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
        assert.include(run?.delegatedCompletion?.delivery?.waveNotice?.text, "Reviewer 2: failed");
      }),
  );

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
        (yield* sink.waves!.members(waveId)).map(({ status }) => status),
        ["failed", "scheduled"],
      );
      yield* finish(childId(yield* launch(parent.threadId, waveId, 1)));
      const { runs } = yield* orchestrator.getThreadRecords(parent.threadId, ["runs"]);
      assert.include(
        runs[0]?.delegatedCompletion?.delivery?.waveNotice?.text,
        "Reviewer 1: failed",
      );
      assert.equal((yield* sink.waves!.find(parent.threadId, { waveId }))?.settled_members, 2);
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
          type: "wave.member.prepare",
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
        (yield* sink.waves!.members(waveId)).map((member) => member.status),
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
      const [first, second] = yield* sink.waves!.members(waveId);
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
      assert.isEmpty(yield* sink.waves!.members(waveId));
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

it("keeps roster hints out of suppressed prompts and respects local replacements", () => {
  const local = {
    id: "review",
    name: "Local",
    keywords: ["council"],
    seats: [{ id: "seat", label: "Review" }],
  };
  const repo = { ...local, name: "Repo", keywords: ["audit"] };
  assert.equal(matchedRosterContext({ text: "audit" }, [local], [repo]), "");
  assert.equal(
    matchedRosterContext({ text: "council", suppressedRosterIds: ["review"] }, [local], [repo]),
    "",
  );
  assert.include(
    matchedRosterContext({ text: "council" }, [local], [repo]),
    "<hobotnica_matched_rosters>",
  );
});

it("bounds the serialized roster hint and rejects invalid roster contracts", () => {
  const decode = Schema.decodeUnknownSync(TeamRoster);
  const roster = {
    id: "review",
    name: "Review",
    keywords: ["review"],
    seats: [{ id: "seat", label: "Reviewer" }],
  };
  const repo = Array.from({ length: 12 }, (_, index) =>
    decode({ ...roster, id: `review-${index}-`.padEnd(64, "a"), keywords: [`review${index}`] }),
  );
  const hint = matchedRosterContext(
    { text: repo.map(({ keywords }) => keywords[0]).join(" ") },
    [],
    repo,
  );
  assert.include(hint, repo[0]!.id);
  assert.notInclude(hint, repo.at(-1)!.id);
  assert.isAtMost(new TextEncoder().encode(hint).length, 600);
  assert.isTrue(hint.endsWith("</hobotnica_matched_rosters>"));
  for (const id of ["", "a".repeat(65), "</hobotnica_matched_rosters>"]) {
    assert.throws(() => decode({ ...roster, id }));
  }
  assert.throws(() => decode({ ...roster, name: "a".repeat(101) }));
  assert.throws(() =>
    decode({ ...roster, seats: [{ ...roster.seats[0], count: 20 }, roster.seats[0]] }),
  );
  assert.doesNotThrow(() => decode({ ...roster, seats: [{ ...roster.seats[0], count: 20 }] }));
});

it("validates the mutually exclusive wave inputs at the MCP schema boundary", () => {
  const decode = Schema.decodeUnknownSync(OrchestratorMcpDelegateWaveInput);
  const key = { clientRequestId: "request" };
  assert.doesNotThrow(() => decode({ ...key, tasks: [{ task: "Review" }] }));
  assert.doesNotThrow(() => decode({ ...key, roster: "review", brief: "Review" }));
  assert.doesNotThrow(() => decode({ ...key, roster: "review", seatBriefs: ["Review"] }));
  assert.throws(() =>
    decode({ ...key, roster: "review", brief: "Review", tasks: [{ task: "Review" }] }),
  );
  assert.throws(() => decode({ ...key, roster: "review", seatBriefs: [] }));
  assert.throws(() => decode({ ...key, roster: "review", brief: "Review", maxParallel: 0 }));
});
