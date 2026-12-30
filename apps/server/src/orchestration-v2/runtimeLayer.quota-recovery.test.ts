import { limitRecoveryCommand } from "./UsageLimitRecoveryWorker.ts";
import { effectiveQuotaPolicy } from "./QuotaRoutingService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { createOrchestrationV2TurnItemVisibility } from "@hobotnica/shared/orchestrationV2Timeline";
import * as McpProviderSessions from "@hobotnica/provider-core/server/McpProviderSessions";
import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  RuntimeRequestId,
  TurnItemId,
  type ModelSelection,
  type OrchestrationV2Run,
  type ServerProvider,
  type WorktreeCleanupState,
  ProjectId,
  ProviderTurnId,
  ThreadId,
} from "@hobotnica/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqliteTestkit from "../persistence/Sqlite.testkit.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as McpSessionRegistryTestkit from "../mcp/McpSessionRegistry.testkit.ts";
import type { ProviderInstance } from "@hobotnica/provider-core/server/driver";
import * as Orchestrator from "./Orchestrator.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as ProviderRuntimeRecoveryService from "./ProviderRuntimeRecoveryService.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as RuntimeLayer from "./runtimeLayer.ts";
import * as RuntimeLayerTestkit from "./runtimeLayer.testkit.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/codexIdentity.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import type * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import {
  commands,
  events as testEvents,
  turnItemFixture,
} from "./testkit/OrchestrationBuilders.ts";

import {
  layerPlatformTest,
  layerServerConfig,
  modelSelection,
  alternateInstanceId,
  layerGitTest,
  layerProjectServiceTest,
  driver,
  orchestrationAdapter,
  shadowInstanceId,
  shadowProviderInstance,
  claudeInstanceId,
  claudeDriver,
  testProviderInstances,
  makeTestProviderInstanceRegistry,
  layerTestProviderInstanceRegistry,
  seedProject,
  makeLayerTest,
  layerTest,
} from "./runtimeLayer.testHelpers.testkit.ts";

const quotaHandoffTarget = { ...modelSelection, instanceId: alternateInstanceId };
const quotaNativeTarget = { ...modelSelection, instanceId: shadowInstanceId };
const claudeQuotaSource = { instanceId: claudeInstanceId, model: "claude-quota-test" };
const quotaSettings = ServerSettings.layerTest({
  quotaFailoverMode: "cross-provider",
  providerInstances: {
    [alternateInstanceId]: { driver },
    [shadowInstanceId]: { driver },
    [claudeInstanceId]: { driver: claudeDriver },
  },
  quotaFailoverChain: [quotaHandoffTarget, quotaNativeTarget, modelSelection],
});
const quotaProviderSnapshots = [
  modelSelection,
  quotaHandoffTarget,
  quotaNativeTarget,
  claudeQuotaSource,
].map((selection, index): ServerProvider => ({
  instanceId: selection.instanceId,
  driver: selection === claudeQuotaSource ? claudeDriver : driver,
  status: "ready",
  enabled: true,
  installed: true,
  version: null,
  auth: { status: "authenticated" },
  checkedAt: "2026-08-01T00:00:00.000Z",
  models: [{ slug: selection.model, name: selection.model, isCustom: false, capabilities: null }],
  slashCommands: [],
  skills: [],
  supportedRuntimeModes: ["full-access", "approval-required"],
  ...(index === 2
    ? {}
    : {
        usageLimits: {
          checkedAt: "2026-08-01T00:00:00.000Z",
          windows: [
            {
              id: "session",
              kind: "session",
              label: "Session",
              usedPercent: index === 1 ? 0 : 100,
            },
          ],
        },
      }),
}));
const QuotaProviderAccepts = Context.Reference<
  (input: ProviderAdapter.ProviderAdapterV2TurnInput) => Effect.Effect<void>
>("test/QuotaProviderAccepts", {
  defaultValue: () => () => Effect.die("Unexpected provider start"),
});

const quotaAdapters = [...testProviderInstances, shadowProviderInstance].map(
  (instance): ProviderInstance => {
    const instanceId = instance.instanceId;
    if (instanceId !== alternateInstanceId && instanceId !== shadowInstanceId) return instance;
    return {
      ...instance,
      orchestrationAdapter: {
        ...orchestrationAdapter,
        instanceId,
        openSession: (input) =>
          Effect.gen(function* () {
            const now = yield* DateTime.now;
            const accept = yield* QuotaProviderAccepts;
            return {
              instanceId,
              driver,
              providerSessionId: input.providerSessionId,
              providerSession: {
                id: input.providerSessionId,
                driver,
                providerInstanceId: instanceId,
                status: "ready",
                cwd: input.runtimePolicy.cwd ?? process.cwd(),
                model: modelSelection.model,
                capabilities: CodexProviderCapabilitiesV2,
                createdAt: now,
                updatedAt: now,
                lastError: null,
              },
              events: Stream.never,
              ensureThread: ({ existingProviderThread }) =>
                Effect.succeed({
                  ...existingProviderThread!,
                  nativeThreadRef: existingProviderThread?.nativeThreadRef ?? {
                    driver,
                    nativeId: "created-quota-thread",
                    strength: "strong",
                  },
                  status: "idle",
                  updatedAt: now,
                }),
              resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
              startTurn: accept,
              steerTurn: () => Effect.void,
              interruptTurn: () => Effect.void,
              respondToRuntimeRequest: () => Effect.void,
              forkThread: () => Effect.die("unused"),
            };
          }),
      },
    };
  },
);

const makeLayerQuotaTest = (
  sqliteLayer: typeof SqliteTestkit.layerMemory = SqliteTestkit.layerMemory,
) =>
  makeLayerTest(quotaSettings, makeTestProviderInstanceRegistry(quotaAdapters), sqliteLayer).pipe(
    Layer.provide(
      Layer.mock(ProviderRegistry.ProviderRegistry)({
        getProviders: Effect.succeed(quotaProviderSnapshots),
        runtimeModeLimits: () => Effect.succeed([]),
      }),
    ),
  );

const layerQuotaTest = makeLayerQuotaTest();
const layerQuotaRecoveryTest = makeLayerQuotaTest(SqliteTestkit.layerMemoryFreshMigrations);

describe("mid-thread quota switch", () => {
  const setupLimitedThread = Effect.fnUntraced(function* (
    key: string,
    reset: boolean,
    queue = true,
    selection = modelSelection,
  ) {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = ThreadId.make(`quota-failover:${key}`);
    const projectId = ProjectId.make(`${threadId}:project`);
    const now = yield* DateTime.now;
    const cwd = process.cwd();
    const resetAt = reset ? DateTime.formatIso(DateTime.add(now, { seconds: 5 })) : undefined;
    const outputSchema = { type: "object", properties: { answer: { type: "string" } } };
    yield* seedProject({
      projectId,
      workspaceRoot: cwd,
      title: "Quota failover",
      defaultModelSelection: selection,
      createdAt: DateTime.formatIso(now),
    });
    yield* orchestrator.dispatch(
      commands.threadCreate({
        commandId: CommandId.make(`${threadId}:create`),
        threadId,
        projectId,
        title: "Quota failover",
        modelSelection: selection,
        worktreePath: cwd,
      }),
    );
    const send = (key: string, queue: boolean) =>
      orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`${threadId}:${key}`),
        threadId,
        messageId: MessageId.make(`${threadId}:${key}`),
        text: key,
        attachments: [],
        ...(queue ? { modelSelection: quotaHandoffTarget } : { outputSchema }),
        dispatchMode: { type: queue ? "queue_after_active" : "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
    yield* send("initial request", false);
    if (queue) yield* send("queued request", true);
    const { runs, attempts, providerThreads } = yield* orchestrator.getThreadProjection(threadId);
    const source = runs[0]!;
    const providerThread = providerThreads.find(({ id }) => id === source.providerThreadId)!;
    const attempt = attempts.find(({ id }) => id === source.activeAttemptId)!;
    const initialEffect = Option.getOrThrow(yield* outbox.claimNext({ workerId: threadId }));
    assert.deepEqual(initialEffect.request, { type: "provider-turn.start", runId: source.id });
    yield* outbox.succeed({ effectId: initialEffect.id, workerId: threadId });
    const fail = (run: OrchestrationV2Run, resetAt?: string) =>
      Effect.gen(function* () {
        const at = yield* DateTime.now;
        yield* eventSink.write({
          events: [
            testEvents.turnItemUpdated({
              id: `${run.id}:quota-error`,
              occurredAt: at,
              payload: turnItemFixture({
                id: TurnItemId.make(`${run.id}:quota-error`),
                threadId,
                runId: run.id,
                nodeId: run.rootNodeId,
                providerThreadId: run.providerThreadId,
                ordinal: 0,
                status: "failed",
                title: "Usage limit",
                startedAt: at,
                completedAt: at,
                updatedAt: at,
                type: "error",
                failure: {
                  class: "usage_limit",
                  code: "usage_limit",
                  message: "Plan limit reached.",
                  retryable: null,
                  ...(resetAt === undefined ? {} : { resetAt }),
                },
              }),
            }),
            testEvents.runUpdated({
              id: `${run.id}:quota-failed`,
              threadId,
              occurredAt: at,
              payload: {
                ...run,
                status: "failed",
                startedAt: run.startedAt ?? at,
                completedAt: at,
              },
            }),
          ],
        });
      });
    yield* eventSink.write({
      events: [
        testEvents.providerThreadUpdated({
          id: `${threadId}:native`,
          threadId,
          occurredAt: now,
          payload: {
            ...providerThread,
            nativeThreadRef: {
              driver: providerThread.driver,
              nativeId: `${threadId}:native`,
              strength: "strong",
            },
            status: queue ? "active" : "idle",
          },
        }),
        {
          id: EventId.make(`${threadId}:attempt`),
          type: "run-attempt.updated",
          threadId,
          occurredAt: now,
          payload: {
            ...attempt,
            status: "failed",
            startedAt: now,
            completedAt: now,
            ...(key === "unknown policy"
              ? {}
              : {
                  quotaPolicyAtStart: effectiveQuotaPolicy({
                    cwd,
                    runtimeMode: "full-access",
                    interactionMode: "default",
                  })!,
                }),
          },
        },
      ],
    });
    yield* fail(source, resetAt);
    const candidate = () =>
      Effect.gen(function* () {
        const rows = yield* projections.getLimitRecoveryCandidates({
          now: yield* DateTime.now,
          autoSwitch: true,
          autoResume: true,
        });
        return rows.find(({ id }) => id === threadId)!;
      });
    return {
      orchestrator,
      outbox,
      eventSink,
      projections,
      threadId,
      now,
      resetAt,
      source,
      providerThread,
      candidate,
      fail,
      outputSchema,
    };
  });

  it.effect("requires Claude's confirmation instead of trusting the requested quota policy", () =>
    Effect.gen(function* () {
      const { orchestrator, eventSink, threadId, now, source, candidate } =
        yield* setupLimitedThread("claude policy", false, false, claudeQuotaSource);
      const observed = yield* candidate();
      assert.isNotNull(yield* orchestrator.getQuotaSwitchOffer(threadId));
      assert.isFalse(yield* orchestrator.autoSwitchLimitRecovery(observed));
      yield* eventSink.write({
        events: [
          testEvents.providerTurnUpdated({
            id: `${threadId}:confirmed`,
            threadId,
            runId: source.id,
            occurredAt: now,
            payload: {
              id: ProviderTurnId.make(`${threadId}:turn`),
              providerThreadId: source.providerThreadId!,
              nodeId: source.rootNodeId!,
              runAttemptId: source.activeAttemptId,
              nativeTurnRef: null,
              ordinal: 1,
              status: "failed",
              startedAt: now,
              completedAt: now,
              quotaPolicyConfirmed: true,
            },
          }),
        ],
      });
      assert.isTrue(yield* orchestrator.autoSwitchLimitRecovery(observed));
    }).pipe(Effect.provide(layerQuotaTest)),
  );

  it.effect.each(["with queued work", "without queued work", "after Stop"] as const)(
    "reconciles a quota continuation before its first claim %s",
    (kind) =>
      Effect.gen(function* () {
        const { orchestrator, outbox, threadId, source } = yield* setupLimitedThread(
          kind,
          false,
          kind === "with queued work",
        );
        const commandId = CommandId.make(`${threadId}:switch`);
        const result = yield* orchestrator.switchQuotaAndContinue({
          commandId,
          threadId,
          expectedRunId: source.id,
          target: quotaHandoffTarget,
        });
        assert.equal(result.status, "accepted");
        const { runs } = yield* orchestrator.getThreadProjection(threadId);
        const continuation = runs.at(-1)!;
        const [start] = yield* outbox.listByCommandId(commandId);
        assert.equal(start?.request.type, "provider-turn.start");
        assert.equal(start?.attemptCount, 0);
        if (kind === "after Stop") {
          yield* orchestrator.dispatch({
            type: "thread.stop",
            commandId: CommandId.make(`${threadId}:stop`),
            threadId,
          });
        }
        const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
        yield* recovery.reconcile("startup");
        assert.equal(
          Option.getOrThrow(yield* outbox.get(start!.id)).status,
          kind === "after Stop" ? "cancelled" : "pending",
        );
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        if (kind === "after Stop") {
          assert.isFalse(yield* worker.runOnce());
          return;
        }
        const accepted = yield* Deferred.make<ProviderAdapter.ProviderAdapterV2TurnInput>();
        const calls = yield* Ref.make(0);
        const delivering = yield* Effect.forkChild(
          worker
            .runOnce()
            .pipe(
              Effect.provideService(QuotaProviderAccepts, (input) =>
                Ref.update(calls, (count) => count + 1).pipe(
                  Effect.andThen(Deferred.succeed(accepted, input)),
                  Effect.andThen(Effect.never),
                ),
              ),
            ),
        );
        const turn = yield* Effect.raceFirst(
          Deferred.await(accepted),
          Fiber.join(delivering).pipe(
            Effect.andThen(Effect.die("Quota continuation was not delivered")),
          ),
        );
        assert.equal(turn.runId, continuation.id);
        assert.isFalse(yield* worker.runOnce());
        assert.equal(yield* Ref.get(calls), 1);
        yield* Fiber.interrupt(delivering);
      }).pipe(Effect.provide(layerQuotaRecoveryTest)),
  );

  it.effect.each(["handoff", "native"] as const)(
    "commits one %s, then reconciles a claimed provider start",
    (kind) =>
      Effect.gen(function* () {
        const { orchestrator, outbox, threadId, now, source, candidate, outputSchema } =
          yield* setupLimitedThread(kind, false);
        const target = kind === "native" ? quotaNativeTarget : quotaHandoffTarget;
        const observed = yield* candidate();
        assert.isNull(observed.usageLimitResetAt);
        const offer = yield* orchestrator.getQuotaSwitchOffer(threadId);
        assert.deepEqual(
          offer?.targets.map(({ quota, selection }) => [quota, selection]),
          [
            ["confirmed", quotaHandoffTarget],
            ["unknown", quotaNativeTarget],
          ],
        );
        const input = {
          commandId: CommandId.make(`${threadId}:switch`),
          threadId,
          expectedRunId: source.id,
          target,
        };
        const result =
          kind === "native"
            ? yield* orchestrator.switchQuotaAndContinue(input)
            : {
                status: (yield* orchestrator.autoSwitchLimitRecovery(observed))
                  ? "accepted"
                  : "stale-offer",
              };
        assert.equal(result.status, "accepted");
        if (kind === "native") {
          assert.deepEqual(yield* orchestrator.switchQuotaAndContinue(input), result);
        }
        const after = yield* orchestrator.getThreadProjection(threadId);
        const run = after.runs.at(-1)!;
        assert.equal(run.status, "starting");
        assert.deepEqual(run.outputSchema, outputSchema);
        assert.equal(run.usageLimitContinuationOfRunId, source.id);
        assert.deepEqual(run.quotaRecovery?.visitedSelections, [source.modelSelection, target]);
        assert.equal(run.quotaRecovery?.originalFailedRunId, source.id);
        assert.equal(run.quotaRecovery?.nextEligibleSwitchAt, DateTime.toEpochMillis(now) + 30_000);
        assert.isNull(after.thread.limitRecovery);
        assert.equal(after.runs[1]?.status, "queued");
        assert.equal(after.turnItems.filter((item) => item.title === "Quota failover").length, 1);
        assert.equal(run.providerThreadId === source.providerThreadId, kind === "native");
        assert.equal(run.contextHandoffId === null, kind === "native");
        const providerAccepted = yield* Deferred.make<ProviderAdapter.ProviderAdapterV2TurnInput>();
        const calls = yield* Ref.make(0);
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const providerCall = yield* Effect.forkChild(
          worker
            .runOnce()
            .pipe(
              Effect.provideService(QuotaProviderAccepts, (turn) =>
                Ref.update(calls, (count) => count + 1).pipe(
                  Effect.andThen(Deferred.succeed(providerAccepted, turn)),
                  Effect.andThen(Effect.never),
                ),
              ),
            ),
        );
        const delivered = yield* Effect.raceFirst(
          Deferred.await(providerAccepted),
          Fiber.join(providerCall).pipe(
            Effect.andThen(Effect.die("Start worker exited before provider acceptance")),
          ),
        );
        assert.equal(delivered.runId, run.id);
        assert.include(delivered.message.text, "Continue where you left off.");
        assert.equal(
          delivered.providerThread.nativeThreadRef?.nativeId,
          kind === "native" ? `${threadId}:native` : "created-quota-thread",
        );
        const effectId = `effect:${kind === "native" ? input.commandId : `limit-switch:${source.id}:${JSON.stringify([target.instanceId, target.model, []])}`}:provider-turn.start:${run.id}`;
        assert.equal(Option.getOrThrow(yield* outbox.get(effectId)).status, "running");
        const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
        yield* recovery.reconcile("startup");
        const effect = Option.getOrThrow(yield* outbox.get(effectId));
        assert.equal(effect.status, "cancelled");
        const recovered = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(recovered.runs.at(-1)?.status, "interrupted");
        assert.isTrue(Option.isNone(yield* outbox.claimNext({ workerId: threadId })));
        assert.equal(recovered.runs.length, after.runs.length);
        assert.isFalse(yield* worker.runOnce());
        assert.equal(yield* Ref.get(calls), 1);
        yield* Fiber.interrupt(providerCall);
      }).pipe(Effect.provide(layerQuotaRecoveryTest)),
  );

  it.effect("wakes at the persisted cooldown and skips a previously blocked account", () =>
    Effect.gen(function* () {
      const { orchestrator, outbox, threadId, now, source, projections, candidate, fail } =
        yield* setupLimitedThread("cooldown", false);
      assert.isTrue(yield* orchestrator.autoSwitchLimitRecovery(yield* candidate()));
      const continuation = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
      const claim = Option.getOrThrow(yield* outbox.claimNext({ workerId: threadId }));
      yield* outbox.succeed({ effectId: claim.id, workerId: threadId });
      const resetAt = DateTime.formatIso(DateTime.add(now, { minutes: 1 }));
      yield* fail(continuation, resetAt);
      assert.equal(
        yield* projections.getLimitRecoveryWakeAt(now),
        DateTime.toEpochMillis(now) + 30_000,
      );
      assert.isFalse(yield* orchestrator.autoSwitchLimitRecovery(yield* candidate()));
      yield* TestClock.adjust("30 seconds");
      // The blocked original account stays out of the offer; only the unprobed shadow remains.
      const offer = yield* orchestrator.getQuotaSwitchOffer(threadId);
      assert.deepEqual(
        offer?.targets.map(({ selection }) => selection.instanceId),
        [shadowInstanceId],
      );
      const arm = limitRecoveryCommand(
        yield* candidate(),
        true,
        DateTime.toEpochMillis(yield* DateTime.now),
      );
      assert(arm?.type === "thread.metadata.update" && arm.limitRecovery != null);
      yield* orchestrator.autoArmLimitRecovery({
        commandId: arm.commandId,
        threadId,
        limitRecovery: arm.limitRecovery,
      });
      yield* TestClock.adjust("30 seconds");
      const timer = limitRecoveryCommand(
        yield* candidate(),
        true,
        DateTime.toEpochMillis(yield* DateTime.now),
      );
      assert(timer?.type === "message.dispatch");
      yield* orchestrator.dispatch(timer);
      yield* orchestrator.dispatch(timer);
      const resumed = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
      assert.deepEqual(resumed.quotaRecovery, continuation.quotaRecovery);
      assert.equal(resumed.quotaRecovery?.originalFailedRunId, source.id);
      assert.equal(resumed.usageLimitContinuationOfRunId, continuation.id);
    }).pipe(Effect.provide(layerQuotaTest)),
  );

  it.effect("serializes the owner's click, a due timer and the automatic worker", () =>
    Effect.gen(function* () {
      const { orchestrator, threadId, source, now, candidate } = yield* setupLimitedThread(
        "race",
        true,
      );
      const initial = yield* candidate();
      const arm = limitRecoveryCommand(initial, true, DateTime.toEpochMillis(now));
      assert(arm?.type === "thread.metadata.update" && arm.limitRecovery != null);
      yield* orchestrator.autoArmLimitRecovery({
        commandId: arm.commandId,
        threadId,
        limitRecovery: arm.limitRecovery,
      });
      yield* TestClock.adjust("5 seconds");
      const armed = yield* candidate();
      const timer = limitRecoveryCommand(armed, true, DateTime.toEpochMillis(yield* DateTime.now));
      assert(timer?.type === "message.dispatch");
      const manual = {
        commandId: CommandId.make(`${threadId}:manual`),
        threadId,
        expectedRunId: source.id,
        target: quotaHandoffTarget,
      };
      const outcomes = yield* Effect.all(
        [
          orchestrator.switchQuotaAndContinue(manual),
          orchestrator.autoSwitchLimitRecovery(armed),
          orchestrator.dispatch(timer),
        ],
        { concurrency: "unbounded" },
      );
      assert.isFalse(outcomes[0].status === "accepted" && outcomes[1]);
      const after = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(
        after.runs.filter((run) => run.usageLimitContinuationOfRunId === source.id).length,
        1,
      );
      assert.equal(after.runs[1]?.status, "queued");
      assert.equal(
        after.turnItems.filter((item) => item.title === "Quota failover").length,
        after.runs.at(-1)?.quotaSwitch === true ? 1 : 0,
      );
    }).pipe(Effect.provide(layerQuotaTest)),
  );

  it.effect(
    "keeps a drain-held quota timer as the only continuation when the drain is cancelled",
    () =>
      Effect.gen(function* () {
        const { orchestrator, threadId, source, now, candidate } = yield* setupLimitedThread(
          "drain",
          true,
        );
        const arm = limitRecoveryCommand(yield* candidate(), true, DateTime.toEpochMillis(now));
        assert(arm?.type === "thread.metadata.update" && arm.limitRecovery != null);
        yield* orchestrator.autoArmLimitRecovery({
          commandId: arm.commandId,
          threadId,
          limitRecovery: arm.limitRecovery,
        });
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE server_drain_state SET draining = 1 WHERE id = 1`;
        yield* TestClock.adjust("5 seconds");
        const timer = limitRecoveryCommand(
          yield* candidate(),
          true,
          DateTime.toEpochMillis(yield* DateTime.now),
        );
        assert(timer?.type === "message.dispatch");
        yield* orchestrator.dispatch(timer);
        const held = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1);
        assert.include(held, {
          status: "queued",
          drainHeld: true,
          usageLimitContinuationOfRunId: source.id,
        });
        yield* sql`UPDATE server_drain_state SET draining = 0 WHERE id = 1`;
        const result = yield* orchestrator.switchQuotaAndContinue({
          commandId: CommandId.make(`${threadId}:manual`),
          threadId,
          expectedRunId: source.id,
          target: quotaHandoffTarget,
        });
        assert.equal(result.status, "stale-offer");
        yield* orchestrator.dispatch({
          ...timer,
          commandId: CommandId.make(`${timer.commandId}:duplicate`),
          messageId: MessageId.make(`${timer.messageId}:duplicate`),
        });
        assert.deepEqual(
          (yield* orchestrator.getThreadProjection(threadId)).runs.filter(
            ({ usageLimitContinuationOfRunId }) => usageLimitContinuationOfRunId === source.id,
          ),
          [held],
        );
      }).pipe(Effect.provide(layerQuotaTest)),
  );

  it.effect.each([
    "stop",
    "delete",
    "selection",
    "approval",
    "background",
    "unknown policy",
    "policy changed",
  ] as const)("refuses a stale or unsafe automatic switch after %s", (reason) =>
    Effect.gen(function* () {
      const { orchestrator, threadId, source, now, eventSink, providerThread, candidate } =
        yield* setupLimitedThread(reason, false);
      const observed = yield* candidate();
      const commandId = CommandId.make(`${threadId}:mutation`);
      if (reason === "stop") {
        yield* orchestrator.dispatch({ type: "thread.stop", commandId, threadId });
      } else if (reason === "delete") {
        yield* orchestrator.dispatch({ type: "thread.delete", commandId, threadId });
      } else if (reason === "selection") {
        yield* orchestrator.dispatch({
          type: "thread.model-selection.set",
          commandId,
          threadId,
          modelSelection: quotaNativeTarget,
        });
      } else if (reason === "policy changed") {
        yield* orchestrator.dispatch({
          type: "thread.runtime-mode.set",
          commandId,
          threadId,
          runtimeMode: "approval-required",
        });
      } else if (reason === "approval") {
        yield* eventSink.write({
          events: [
            testEvents.runtimeRequestUpdated({
              id: `${threadId}:approval`,
              threadId,
              occurredAt: now,
              payload: {
                id: RuntimeRequestId.make(`${threadId}:approval`),
                nodeId: source.rootNodeId!,
                providerTurnId: null,
                nativeRequestRef: null,
                kind: "command",
                status: "pending",
                createdAt: now,
                resolvedAt: null,
                responseCapability: {
                  type: "live",
                  providerSessionId: providerThread.providerSessionId!,
                },
              },
            }),
          ],
        });
      } else if (reason === "background") {
        yield* eventSink.write({
          events: [
            testEvents.providerThreadUpdated({
              id: `${threadId}:background`,
              threadId,
              occurredAt: now,
              payload: {
                ...providerThread,
                pendingBackgroundTasks: [{ taskId: "background", kind: "command" }],
              },
            }),
          ],
        });
      }
      assert.isFalse(yield* orchestrator.autoSwitchLimitRecovery(observed));
      const manual = yield* orchestrator.getQuotaSwitchOffer(threadId);
      const result = yield* orchestrator.switchQuotaAndContinue({
        commandId: CommandId.make(`${threadId}:manual`),
        threadId,
        expectedRunId: source.id,
        target: quotaHandoffTarget,
      });
      if (reason === "unknown policy" || reason === "policy changed") {
        assert.isNotNull(manual);
        assert.equal(result.status, "accepted");
      } else {
        assert.isNull(manual);
        assert.equal(result.status, "stale-offer");
      }
    }).pipe(Effect.provide(layerQuotaTest)),
  );
});

it.layer(layerTest)("usage-limit recovery", (it) => {
  it.effect.each(["interrupted", "usage_limit"] as const)(
    "manually resumes an %s run ahead of its queued message only once",
    (reason) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const events = yield* EventSink.EventSinkV2;
        const threadId = ThreadId.make(`manual-resume:${reason}`);
        const projectId = ProjectId.make(`manual-resume:project:${reason}`);
        const now = yield* DateTime.now;
        const createdAt = DateTime.formatIso(now);
        yield* seedProject({
          projectId,
          title: "Resume project",
          workspaceRoot: process.cwd(),
          defaultModelSelection: modelSelection,
          createdAt,
        });
        yield* orchestrator.dispatch(
          commands.threadCreate({
            commandId: CommandId.make(`manual-resume:create:${reason}`),
            threadId,
            projectId,
            title: "Interrupted thread",
            modelSelection,
          }),
        );
        yield* orchestrator.dispatch(
          commands.messageDispatch({
            commandId: CommandId.make(`manual-resume:start:${reason}`),
            threadId,
            messageId: MessageId.make(`manual-resume:start:${reason}`),
            text: "Start work.",
            dispatchMode: { type: "defer_start" },
          }),
        );
        yield* orchestrator.dispatch(
          commands.messageDispatch({
            commandId: CommandId.make(`manual-resume:queue:${reason}`),
            threadId,
            messageId: MessageId.make(`manual-resume:queue:${reason}`),
            text: "Follow up.",
            dispatchMode: { type: "queue_after_active" },
          }),
        );
        const [source, queued] = (yield* orchestrator.getThreadProjection(threadId)).runs as [
          OrchestrationV2Run,
          OrchestrationV2Run,
        ];
        // Hold the queue like user Stop so the terminal worker cannot start it before explicit resume.
        yield* events.write({
          events: [
            testEvents.runUpdated({
              id: `manual-resume:hold:${reason}`,
              threadId,
              occurredAt: now,
              payload: { ...queued, queueHeld: true },
            }),
            testEvents.runUpdated({
              id: `manual-resume:stop:${reason}`,
              threadId,
              occurredAt: now,
              payload: {
                ...source,
                status: reason === "interrupted" ? "interrupted" : "failed",
                completedAt: now,
              },
            }),
          ],
        });
        let scheduledResume: ReturnType<typeof limitRecoveryCommand> = null;
        if (reason === "usage_limit") {
          const resetAt = DateTime.formatIso(DateTime.add(now, { minutes: 1 }));
          yield* events.write({
            events: [
              testEvents.turnItemUpdated({
                id: `manual-resume:error:${reason}`,
                occurredAt: now,
                payload: turnItemFixture({
                  id: TurnItemId.make(`manual-resume:error:${reason}`),
                  type: "error",
                  threadId,
                  runId: source.id,
                  nodeId: source.rootNodeId,
                  ordinal: 2,
                  status: "failed",
                  title: "Usage limit reached",
                  startedAt: now,
                  completedAt: now,
                  updatedAt: now,
                  failure: {
                    class: "usage_limit",
                    message: "Plan limit reached.",
                    code: "usageLimitExceeded",
                    retryable: null,
                    resetAt,
                  },
                }),
              }),
            ],
          });
          const shell = (yield* orchestrator.getShellSnapshot()).threads.find(
            (thread) => thread.id === threadId,
          )!;
          yield* orchestrator.dispatch(
            limitRecoveryCommand(shell, true, DateTime.toEpochMillis(now))!,
          );
          const armed = (yield* orchestrator.getShellSnapshot()).threads.find(
            (thread) => thread.id === threadId,
          )!;
          scheduledResume = limitRecoveryCommand(armed, true, Date.parse(resetAt));
          assert.isNotNull(scheduledResume);
        }
        const resume = (suffix: string) =>
          commands.messageDispatch({
            commandId: CommandId.make(`manual-resume:${suffix}:${reason}`),
            threadId,
            messageId: MessageId.make(`manual-resume:${suffix}:${reason}`),
            manualContinuationOfRunId: source.id,
            text: "Continue where you left off.",
            dispatchMode: { type: "start_immediately" as const },
            createdBy: "user" as const,
            creationSource: "web" as const,
          });
        yield* orchestrator.dispatch(resume("first"));
        const after = yield* orchestrator.getThreadProjection(threadId);
        assert.lengthOf(after.runs, 3);
        assert.equal(after.runs[1]?.status, "queued");
        assert.equal(after.runs[2]?.status, "starting");
        assert.equal(after.runs[2]?.manualContinuationOfRunId, source.id);
        const resumeMessage = after.messages.find(
          (message) => message.id === resume("first").messageId,
        );
        assert.equal(resumeMessage?.text, "");
        assert.equal(resumeMessage?.notification?.summary, "Resumed thread");
        assert.isFalse(
          after.turnItems.some(
            (item) => item.runId === after.runs[2]?.id && item.type === "user_message",
          ),
        );
        assert.equal(
          (yield* orchestrator.dispatch(resume("second")).pipe(Effect.exit))._tag,
          "Failure",
        );
        if (scheduledResume !== null) {
          yield* TestClock.adjust("1 minute");
          yield* orchestrator.dispatch(scheduledResume);
        }
        assert.lengthOf((yield* orchestrator.getThreadProjection(threadId)).runs, 3);
      }),
  );

  it.effect.each([
    "resume",
    "resume-started",
    "resume-untagged",
    "queued-resume",
    "rearm",
    "delete",
    "replacement",
    "settled",
    "independent-patches",
    "stop",
    "stop-before-arm",
    "stop-before-arm-mismatched-recovery",
  ] as const)("guards a scheduled usage-limit continuation against %s", (scenario) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const events = yield* EventSink.EventSinkV2;
      const threadId = ThreadId.make(`recovery:${scenario}`);
      const projectId = ProjectId.make(`recovery:project:${scenario}`);
      yield* seedProject({
        projectId,
        title: "Recovery project",
        workspaceRoot: process.cwd(),
        defaultModelSelection: modelSelection,
        createdAt: DateTime.formatIso(yield* DateTime.now),
      });
      yield* orchestrator.dispatch(
        commands.threadCreate({
          commandId: CommandId.make(`recovery:create:${scenario}`),
          threadId,
          projectId,
          title: "Limited thread",
          modelSelection,
        }),
      );
      yield* orchestrator.dispatch(
        commands.messageDispatch({
          commandId: CommandId.make(`recovery:message:${scenario}`),
          threadId,
          messageId: MessageId.make(`recovery:message:${scenario}`),
          text: "Work on this.",
          dispatchMode: { type: "defer_start" },
        }),
      );
      if (scenario === "queued-resume") {
        yield* orchestrator.dispatch(
          commands.messageDispatch({
            commandId: CommandId.make(`recovery:queued:${scenario}`),
            threadId,
            messageId: MessageId.make(`recovery:queued:${scenario}`),
            text: "Run after recovery.",
            dispatchMode: { type: "queue_after_active" },
          }),
        );
      }
      const projection = yield* orchestrator.getThreadProjection(threadId);
      const run = projection.runs[0]!;
      const now = yield* DateTime.now;
      const resetAt = DateTime.formatIso(DateTime.add(now, { minutes: 1 })).replace(
        "Z",
        scenario === "independent-patches" ? "+00:00" : "Z",
      );
      yield* events.write({
        commandId: CommandId.make(`recovery:failure:${scenario}`),
        events: [
          testEvents.runUpdated({
            id: `recovery:run:${scenario}`,
            threadId,
            occurredAt: now,
            payload: { ...run, status: "failed", completedAt: now },
          }),
          testEvents.turnItemUpdated({
            id: `recovery:error:${scenario}`,
            occurredAt: now,
            payload: turnItemFixture({
              id: TurnItemId.make(`recovery:error:${scenario}`),
              type: "error",
              threadId,
              runId: run.id,
              nodeId: run.rootNodeId,
              ordinal: 2,
              status: "failed",
              title: "Usage limit reached",
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              failure: {
                class: "usage_limit",
                message: "Plan limit reached.",
                code: "usageLimitExceeded",
                retryable: null,
                resetAt,
              },
            }),
          }),
        ],
      });
      if (scenario === "queued-resume") {
        const queuedRun = projection.runs[1]!;
        yield* events.write({
          events: [
            testEvents.runUpdated({
              id: "recovery:held:queued-resume",
              threadId,
              runId: queuedRun.id,
              occurredAt: now,
              payload: { ...queuedRun, queueHeld: true },
            }),
          ],
        });
        const resumeHeldQueue = yield* orchestrator
          .dispatch({
            type: "queue.resume",
            commandId: CommandId.make("recovery:resume-held:queued-resume"),
            threadId,
          })
          .pipe(Effect.exit);
        assert.equal(resumeHeldQueue._tag, "Failure");
        assert.isTrue((yield* orchestrator.getThreadProjection(threadId)).runs[1]?.queueHeld);
      }
      const shell = (yield* orchestrator.getShellSnapshot()).threads.find(
        (thread) => thread.id === threadId,
      )!;
      assert.isNull(limitRecoveryCommand(shell, false, DateTime.toEpochMillis(now)));
      if (scenario === "settled") {
        yield* orchestrator.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make("recovery:arm-before-settle:settled"),
          threadId,
          limitRecovery: { runId: run.id, resetAt, autoResume: true },
        });
        yield* orchestrator.dispatch({
          type: "thread.settle",
          commandId: CommandId.make("recovery:settle:settled"),
          threadId,
        });
        const error = yield* orchestrator
          .dispatch({
            type: "thread.metadata.update",
            commandId: CommandId.make("recovery:arm:settled"),
            threadId,
            limitRecovery: { runId: run.id, resetAt, autoResume: true },
          })
          .pipe(Effect.flip);
        assert(error._tag === "OrchestratorDispatchError");
        assert.equal(error.cause, "The thread is settled. Un-settle it to resume at the reset.");
        assert.deepInclude(
          (yield* orchestrator.getThreadProjection(threadId)).thread.limitRecovery,
          {
            runId: run.id,
            autoResume: false,
          },
        );
        return;
      }
      const arm = limitRecoveryCommand(shell, true, DateTime.toEpochMillis(now));
      assert(arm?.type === "thread.metadata.update" && arm.limitRecovery != null);
      const automaticArm = {
        commandId: arm.commandId,
        threadId,
        limitRecovery: arm.limitRecovery,
      };
      const stopBeforeArm =
        scenario === "stop-before-arm" || scenario === "stop-before-arm-mismatched-recovery";
      if (stopBeforeArm) {
        if (scenario === "stop-before-arm-mismatched-recovery") {
          const current = yield* orchestrator.getThreadProjection(threadId);
          yield* events.write({
            events: [
              {
                id: EventId.make(`recovery:older-window:${scenario}`),
                type: "thread.metadata-updated",
                threadId,
                occurredAt: now,
                payload: {
                  ...current.thread,
                  limitRecovery: {
                    runId: run.id,
                    resetAt: DateTime.formatIso(DateTime.add(now, { minutes: 2 })),
                    autoResume: true,
                  },
                },
              },
            ],
          });
        }
        yield* orchestrator.dispatch({
          type: "thread.stop",
          commandId: CommandId.make(`recovery:stop:${scenario}`),
          threadId,
        });
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        assert.isUndefined(
          (yield* projections.getLimitRecoveryCandidates({
            now,
            autoResume: true,
          })).find((row) => row.id === threadId),
        );
        const stoppedShell = (yield* orchestrator.getShellSnapshot()).threads.find(
          (thread) => thread.id === threadId,
        )!;
        assert.isNull(limitRecoveryCommand(stoppedShell, true, DateTime.toEpochMillis(now)));
        yield* orchestrator.autoArmLimitRecovery(automaticArm);
        assert.deepEqual((yield* orchestrator.getThreadProjection(threadId)).thread.limitRecovery, {
          runId: run.id,
          resetAt,
          autoResume: false,
          requestId: CommandId.make(`recovery:stop:${scenario}`),
        });
      }
      const armCommand = stopBeforeArm
        ? { ...arm, commandId: CommandId.make(`recovery:explicit-rearm:${scenario}`) }
        : arm;
      if (stopBeforeArm) yield* orchestrator.dispatch(armCommand);
      else yield* orchestrator.autoArmLimitRecovery(automaticArm);
      let armedShell = (yield* orchestrator.getShellSnapshot()).threads.find(
        (thread) => thread.id === threadId,
      )!;
      assert.deepEqual(armedShell.limitRecovery, {
        runId: run.id,
        resetAt,
        autoResume: true,
        requestId: armCommand.commandId,
      });
      if (scenario === "independent-patches") {
        yield* TestClock.adjust("10 seconds");
        yield* orchestrator.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make("recovery:patch-cancel-resume"),
          threadId,
          limitRecovery: { runId: run.id, resetAt, autoResume: false },
        });
        const current = yield* orchestrator.getThreadProjection(threadId);
        assert.isFalse(current.thread.limitRecovery!.autoResume);
        yield* orchestrator.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make("recovery:patch-resume"),
          threadId,
          limitRecovery: { runId: run.id, resetAt, autoResume: true },
        });
        armedShell = (yield* orchestrator.getShellSnapshot()).threads.find(
          (thread) => thread.id === threadId,
        )!;
        assert.isTrue(armedShell.limitRecovery!.autoResume);
      }
      assert.isNull(limitRecoveryCommand(armedShell, true, DateTime.toEpochMillis(now)));
      yield* orchestrator.dispatch(
        commands.messageDispatch({
          commandId: CommandId.make(`recovery:early:${scenario}`),
          messageId: MessageId.make(`recovery:early:${scenario}`),
          threadId,
          usageLimitContinuationOfRunId: run.id,
          text: "Continue where you left off.",
          creationSource: "server",
        }),
      );
      assert.lengthOf(
        (yield* orchestrator.getThreadProjection(threadId)).runs,
        scenario === "queued-resume" ? 2 : 1,
      );
      yield* TestClock.adjust("1 minute");
      const resume = limitRecoveryCommand(
        armedShell,
        true,
        DateTime.toEpochMillis(yield* DateTime.now),
      );
      assert.isNotNull(resume);

      if (scenario === "rearm")
        yield* orchestrator.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make(`recovery:cancel:${scenario}`),
          threadId,
          limitRecovery: { runId: run.id, resetAt, autoResume: false },
        });
      if (scenario === "delete")
        yield* orchestrator.dispatch({
          type: "thread.delete",
          commandId: CommandId.make(`recovery:delete:${scenario}`),
          threadId,
        });
      if (scenario === "stop") {
        yield* orchestrator.dispatch({
          type: "thread.stop",
          commandId: CommandId.make(`recovery:stop:${scenario}`),
          threadId,
        });
        const stoppedShell = (yield* orchestrator.getShellSnapshot()).threads.find(
          (thread) => thread.id === threadId,
        )!;
        assert.deepInclude(stoppedShell.limitRecovery, { runId: run.id, autoResume: false });
      }
      if (scenario === "replacement") {
        const current = yield* orchestrator.getThreadProjection(threadId);
        const error = current.turnItems.find((item) => item.type === "error")!;
        if (error.type !== "error") throw new Error("Expected provider error");
        yield* events.write({
          commandId: CommandId.make(`recovery:replacement:${scenario}`),
          events: [
            testEvents.turnItemUpdated({
              id: `recovery:replacement:${scenario}`,
              threadId,
              occurredAt: yield* DateTime.now,
              payload: {
                ...error,
                failure: {
                  ...error.failure,
                  class: "provider_error",
                  message: "A replacement failure.",
                },
              },
            }),
          ],
        });
      }
      if (scenario === "rearm") {
        yield* orchestrator.dispatch(resume!);
        yield* orchestrator.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make(`recovery:rearm:${scenario}`),
          threadId,
          limitRecovery: { runId: run.id, resetAt, autoResume: true },
        });
        yield* orchestrator.dispatch(resume!);
        assert.lengthOf((yield* orchestrator.getThreadProjection(threadId)).runs, 1);
        const rearmedShell = (yield* orchestrator.getShellSnapshot()).threads.find(
          (thread) => thread.id === threadId,
        )!;
        const freshResume = limitRecoveryCommand(
          rearmedShell,
          true,
          DateTime.toEpochMillis(yield* DateTime.now),
        );
        assert.isNotNull(freshResume);
        assert.notEqual(freshResume!.commandId, resume!.commandId);
        yield* orchestrator.dispatch(freshResume!);
        yield* orchestrator.dispatch(freshResume!);
        assert.lengthOf((yield* orchestrator.getThreadProjection(threadId)).runs, 2);
      }
      const before = yield* orchestrator.getThreadProjection(threadId);
      if (resume !== null) {
        yield* orchestrator.dispatch(resume);
        yield* orchestrator.dispatch(resume);
      }
      const after = yield* orchestrator.getThreadProjection(threadId);
      if (
        scenario === "resume" ||
        scenario === "resume-started" ||
        scenario === "resume-untagged"
      ) {
        assert.deepInclude(after.messages.at(-1), {
          text: "Continue where you left off.",
          createdBy: "agent",
          creationSource: "server",
        });
        const continuation = after.runs.at(-1)!;
        assert.equal(continuation.status, "starting");
        if (scenario === "resume-started") {
          const startedAt = yield* DateTime.now;
          yield* events.write({
            events: [
              testEvents.runUpdated({
                id: "recovery:continuation-started:resume-started",
                threadId,
                runId: continuation.id,
                occurredAt: startedAt,
                payload: { ...continuation, status: "running", startedAt },
              }),
              testEvents.providerTurnUpdated({
                id: "recovery:continuation-accepted:resume-started",
                threadId,
                runId: continuation.id,
                occurredAt: startedAt,
                payload: {
                  id: ProviderTurnId.make("recovery:continuation-turn:resume-started"),
                  providerThreadId: continuation.providerThreadId!,
                  nodeId: continuation.rootNodeId!,
                  runAttemptId: continuation.activeAttemptId,
                  nativeTurnRef: null,
                  ordinal: 1,
                  status: "running",
                  startedAt,
                  completedAt: null,
                },
              }),
            ],
          });
        }
        if (scenario === "resume-untagged") {
          // A server older than the run tag stored the resume run without it.
          const { usageLimitContinuationOfRunId: _, ...untagged } = continuation;
          yield* events.write({
            events: [
              testEvents.runUpdated({
                id: "recovery:continuation-untagged",
                threadId,
                runId: continuation.id,
                occurredAt: yield* DateTime.now,
                payload: untagged,
              }),
            ],
          });
        }
        yield* (yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService).reconcile(
          "startup",
        );
        const restartedShell = (yield* orchestrator.getShellSnapshot()).threads.find(
          (thread) => thread.id === threadId,
        )!;
        const retry = limitRecoveryCommand(
          restartedShell,
          true,
          DateTime.toEpochMillis(yield* DateTime.now),
        );
        if (scenario === "resume-untagged") assert(retry?.type === "message.dispatch");
        else assert.isNull(retry);
        assert.equal(
          restartedShell.limitRecovery?.requestId,
          after.thread.limitRecovery?.requestId,
        );
        if (retry !== null) {
          yield* orchestrator.dispatch(retry);
          yield* orchestrator.dispatch(retry);
        }
        const resumed = yield* orchestrator.getThreadProjection(threadId);
        const visible = createOrchestrationV2TurnItemVisibility({
          runs: resumed.runs,
          attempts: resumed.attempts,
          items: resumed.turnItems,
        });
        assert.deepEqual(
          resumed.turnItems.flatMap((item) =>
            item.type === "user_message" && visible(item) ? [item.runId] : [],
          ),
          [run.id, resumed.runs.at(-1)!.id],
        );
        assert.deepEqual(
          resumed.turnItems.flatMap((item) =>
            item.type === "system_notice" && item.title === "Server restarted" ? [item.runId] : [],
          ),
          scenario === "resume" ? [] : [continuation.id],
        );
        assert.deepEqual(
          resumed.runs.map((row) => row.status),
          [
            "failed",
            scenario === "resume"
              ? "starting"
              : scenario === "resume-started"
                ? "interrupted"
                : "cancelled",
          ],
        );
      }
      assert.lengthOf(
        after.runs,
        before.runs.length +
          (scenario === "resume" ||
          scenario === "resume-started" ||
          scenario === "resume-untagged" ||
          stopBeforeArm ||
          scenario === "queued-resume" ||
          scenario === "independent-patches"
            ? 1
            : 0),
      );
      assert.lengthOf(
        after.messages,
        before.messages.length +
          (scenario === "resume" ||
          scenario === "resume-started" ||
          scenario === "resume-untagged" ||
          stopBeforeArm ||
          scenario === "queued-resume" ||
          scenario === "independent-patches"
            ? 1
            : 0),
      );
      if (scenario === "stop") {
        assert.deepInclude(after.thread.limitRecovery, { runId: run.id, autoResume: false });
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const sweep = { now: yield* DateTime.now, autoResume: true };
        assert.isUndefined(
          (yield* projections.getLimitRecoveryCandidates(sweep)).find((row) => row.id === threadId),
        );
        yield* orchestrator.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make("recovery:rearm-after-stop"),
          threadId,
          limitRecovery: { runId: run.id, resetAt, autoResume: true },
        });
        const rearmed = (yield* projections.getLimitRecoveryCandidates(sweep)).find(
          (row) => row.id === threadId,
        )!;
        assert.isDefined(rearmed);
        const freshResume = limitRecoveryCommand(rearmed, true, DateTime.toEpochMillis(sweep.now));
        assert.isNotNull(freshResume);
        yield* orchestrator.dispatch(freshResume!);
        assert.lengthOf((yield* orchestrator.getThreadProjection(threadId)).runs, 2);
      }
      if (scenario === "queued-resume") {
        const held = after.runs[1]!;
        assert.equal(held.status, "queued");
        assert.isTrue(held.queueHeld);
        const continuation = after.runs[2]!;
        const completedAt = yield* DateTime.now;
        yield* events.write({
          events: [
            testEvents.runUpdated({
              id: "recovery:continuation-completed:queued-resume",
              threadId,
              runId: continuation.id,
              occurredAt: completedAt,
              payload: { ...continuation, status: "completed", completedAt },
            }),
          ],
        });
        yield* orchestrator.dispatch({
          type: "queue.resume",
          commandId: CommandId.make("recovery:resume-held-after-limit:queued-resume"),
          threadId,
        });
        const resumed = yield* orchestrator.getThreadProjection(threadId);
        assert.deepEqual(
          resumed.runs.map((run) => run.id),
          [run.id, continuation.id, held.id],
        );
        assert.equal(resumed.runs[2]?.status, "starting");
        assert.isFalse(resumed.runs[2]?.queueHeld);
      }
    }),
  );

  it.effect.each(["pending", "completed"] as const)(
    "excludes %s worktree-fenced threads from limit recovery candidates and wake times",
    (fenceStatus) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const events = yield* EventSink.EventSinkV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const threadId = ThreadId.make(`recovery:fenced:${fenceStatus}`);
        const projectId = ProjectId.make(`recovery:project:fenced:${fenceStatus}`);
        const now = yield* DateTime.now;
        yield* seedProject({
          projectId,
          title: "Fenced recovery project",
          workspaceRoot: process.cwd(),
          defaultModelSelection: modelSelection,
          createdAt: DateTime.formatIso(now),
        });
        yield* orchestrator.dispatch(
          commands.threadCreate({
            commandId: CommandId.make(`${threadId}:create`),
            threadId,
            projectId,
            title: "Fenced limited thread",
            modelSelection,
          }),
        );
        yield* orchestrator.dispatch(
          commands.messageDispatch({
            commandId: CommandId.make(`${threadId}:message`),
            threadId,
            messageId: MessageId.make(`${threadId}:message`),
            text: "Work on this.",
            dispatchMode: { type: "defer_start" },
          }),
        );
        const run = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
        const resetAt = DateTime.formatIso(DateTime.add(now, { minutes: 1 }));
        yield* events.write({
          commandId: CommandId.make(`${threadId}:failure`),
          events: [
            testEvents.runUpdated({
              id: `${threadId}:run-failed`,
              threadId,
              occurredAt: now,
              payload: { ...run, status: "failed", completedAt: now },
            }),
            testEvents.turnItemUpdated({
              id: `${threadId}:error`,
              occurredAt: now,
              payload: turnItemFixture({
                id: TurnItemId.make(`${threadId}:error`),
                type: "error",
                threadId,
                runId: run.id,
                nodeId: run.rootNodeId,
                ordinal: 2,
                status: "failed",
                title: "Usage limit reached",
                startedAt: now,
                completedAt: now,
                updatedAt: now,
                failure: {
                  class: "usage_limit",
                  message: "Plan limit reached.",
                  code: "usageLimitExceeded",
                  retryable: null,
                  resetAt,
                },
              }),
            }),
          ],
        });
        const initialShell = (yield* orchestrator.getShellSnapshot()).threads.find(
          (thread) => thread.id === threadId,
        )!;
        const arm = limitRecoveryCommand(initialShell, true, DateTime.toEpochMillis(now));
        assert(arm?.type === "thread.metadata.update" && arm.limitRecovery != null);
        yield* orchestrator.autoArmLimitRecovery({
          commandId: arm.commandId,
          threadId,
          limitRecovery: arm.limitRecovery,
        });

        const afterReset = DateTime.add(now, { minutes: 2 });
        assert.isDefined(
          (yield* projections.getLimitRecoveryCandidates({
            now: afterReset,
            autoSwitch: false,
            autoResume: true,
          })).find((candidate) => candidate.id === threadId),
        );
        assert.isDefined(
          (yield* projections.getLimitRecoveryCandidates({
            now,
            autoSwitch: true,
            autoResume: false,
          })).find((candidate) => candidate.id === threadId),
        );
        assert.equal(yield* projections.getLimitRecoveryWakeAt(now), Date.parse(resetAt));

        const worktreeCleanupState: WorktreeCleanupState =
          fenceStatus === "pending"
            ? {
                status: "pending",
                root: "/managed/fenced",
                deleteBranch: false,
                checkouts: [],
                branches: [],
              }
            : {
                status: "completed",
                root: "/managed/fenced",
                deleteBranch: false,
                checkouts: [],
                branches: [],
                reconciled: true,
              };
        yield* events.write({
          events: [
            {
              id: EventId.make(`${threadId}:fence:${fenceStatus}`),
              type: "thread.worktree-cleanup.updated",
              threadId,
              occurredAt: now,
              payload: { worktreeCleanupState },
            },
          ],
        });

        assert.isUndefined(
          (yield* projections.getLimitRecoveryCandidates({
            now: afterReset,
            autoSwitch: false,
            autoResume: true,
          })).find((candidate) => candidate.id === threadId),
        );
        assert.isUndefined(
          (yield* projections.getLimitRecoveryCandidates({
            now,
            autoSwitch: true,
            autoResume: false,
          })).find((candidate) => candidate.id === threadId),
        );
        assert.isNull(yield* projections.getLimitRecoveryWakeAt(now));
      }).pipe(Effect.provide(makeLayerTest())),
  );

  it.effect(
    "keeps a transiently refused usage-limit continuation retryable with the same command ID and deduplicates replays",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const events = yield* EventSink.EventSinkV2;
        const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
        const sql = yield* SqlClient.SqlClient;
        const threadId = ThreadId.make("recovery:transient-refusal");
        const projectId = ProjectId.make("recovery:project:transient-refusal");
        const now = yield* DateTime.now;
        yield* seedProject({
          projectId,
          title: "Transient refusal project",
          workspaceRoot: process.cwd(),
          defaultModelSelection: modelSelection,
          createdAt: DateTime.formatIso(now),
        });
        yield* orchestrator.dispatch(
          commands.threadCreate({
            commandId: CommandId.make(`${threadId}:create`),
            threadId,
            projectId,
            title: "Transient refusal thread",
            modelSelection,
          }),
        );
        yield* orchestrator.dispatch(
          commands.messageDispatch({
            commandId: CommandId.make(`${threadId}:message`),
            threadId,
            messageId: MessageId.make(`${threadId}:message`),
            text: "Work on this.",
            dispatchMode: { type: "defer_start" },
          }),
        );
        const run = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
        const resetAt = DateTime.formatIso(DateTime.add(now, { minutes: 1 }));
        yield* events.write({
          commandId: CommandId.make(`${threadId}:failure`),
          events: [
            testEvents.runUpdated({
              id: `${threadId}:run-failed`,
              threadId,
              occurredAt: now,
              payload: { ...run, status: "failed", completedAt: now },
            }),
            testEvents.turnItemUpdated({
              id: `${threadId}:error`,
              occurredAt: now,
              payload: turnItemFixture({
                id: TurnItemId.make(`${threadId}:error`),
                type: "error",
                threadId,
                runId: run.id,
                nodeId: run.rootNodeId,
                ordinal: 2,
                status: "failed",
                title: "Usage limit reached",
                startedAt: now,
                completedAt: now,
                updatedAt: now,
                failure: {
                  class: "usage_limit",
                  message: "Plan limit reached.",
                  code: "usageLimitExceeded",
                  retryable: null,
                  resetAt,
                },
              }),
            }),
          ],
        });
        const initialShell = (yield* orchestrator.getShellSnapshot()).threads.find(
          (thread) => thread.id === threadId,
        )!;
        const arm = limitRecoveryCommand(initialShell, true, DateTime.toEpochMillis(now));
        assert(arm?.type === "thread.metadata.update" && arm.limitRecovery != null);
        yield* orchestrator.autoArmLimitRecovery({
          commandId: arm.commandId,
          threadId,
          limitRecovery: arm.limitRecovery,
        });
        const armedShell = (yield* orchestrator.getShellSnapshot()).threads.find(
          (thread) => thread.id === threadId,
        )!;
        yield* TestClock.adjust("1 minute");
        const resume = limitRecoveryCommand(
          armedShell,
          true,
          DateTime.toEpochMillis(yield* DateTime.now),
        );
        assert(resume?.type === "message.dispatch" && resume.commandId.startsWith("limit-resume:"));

        // Fence the thread so the real orchestrator refuses the first resume attempt as busy.
        yield* events.write({
          events: [
            {
              id: EventId.make(`${threadId}:fence`),
              type: "thread.worktree-cleanup.updated",
              threadId,
              occurredAt: yield* DateTime.now,
              payload: {
                worktreeCleanupState: {
                  status: "pending",
                  root: "/managed/transient",
                  deleteBranch: false,
                  checkouts: [],
                  branches: [],
                },
              },
            },
          ],
        });

        const refusal = yield* orchestrator.dispatch(resume).pipe(Effect.flip);
        assert.equal(refusal._tag, "OrchestratorDispatchError");
        if (refusal._tag === "OrchestratorDispatchError") {
          assert.equal(refusal.reason, "busy");
        }
        assert.isTrue(Option.isNone(yield* receipts.getByCommandId(resume.commandId)));
        assert.lengthOf((yield* orchestrator.getThreadProjection(threadId)).runs, 1);

        // Clear the transient fence and retry the exact same limit-resume command ID.
        yield* sql`
          UPDATE orchestration_v2_projection_threads
          SET payload_json = json_remove(payload_json, '$.worktreeCleanupState')
          WHERE thread_id = ${threadId}
        `;
        const firstAccepted = yield* orchestrator.dispatch(resume);
        assert.isUndefined(firstAccepted.replayed);
        const storedReceipt = Option.getOrThrow(yield* receipts.getByCommandId(resume.commandId));
        assert.equal(storedReceipt.status, "accepted");

        const afterRetry = yield* orchestrator.getThreadProjection(threadId);
        assert.lengthOf(afterRetry.runs, 2);
        assert.equal(afterRetry.runs[1]?.usageLimitContinuationOfRunId, run.id);

        // Replaying the exact same command ID deduplicates against the accepted receipt.
        const replay = yield* orchestrator.dispatch(resume);
        assert.isTrue(replay.replayed);
        assert.lengthOf((yield* orchestrator.getThreadProjection(threadId)).runs, 2);
      }).pipe(Effect.provide(makeLayerTest())),
  );
});

const queueResumeDisabledInstanceProjectId = ProjectId.make(
  "project:queue-resume-disabled-instance",
);

const layerQueueResumeDisabledInstanceTest = Layer.mergeAll(
  RuntimeLayerTestkit.layer,
  RuntimeLayer.layerEventSink,
  ProjectStore.layer,
  ProjectionStore.layer,
  EffectOutbox.layer,
  ThreadCommandExecutor.layer,
).pipe(
  Layer.provide(McpSessionRegistryTestkit.layer),
  Layer.provide(McpProviderSessions.layer),
  Layer.provide(SqliteTestkit.layerMemory),
  Layer.provide(layerServerConfig),
  Layer.provide(
    ServerSettings.layerTest({
      providerInstances: {
        [alternateInstanceId]: { driver: "codex", enabled: true },
      },
      projectSettingsOverrides: {
        [queueResumeDisabledInstanceProjectId]: {
          providerInstances: { [alternateInstanceId]: { enabled: false } },
        },
      },
    }),
  ),
  Layer.provide(layerTestProviderInstanceRegistry),
  Layer.provide(layerGitTest),
  Layer.provide(layerProjectServiceTest),
  Layer.provide(layerPlatformTest),
);

it.layer(layerQueueResumeDisabledInstanceTest)(
  "queue.resume on a project-disabled instance",
  (it) => {
    it.effect(
      "holds a queued run instead of starting it on an instance the project turned off",
      () =>
        Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const events = yield* EventSink.EventSinkV2;
          const threadId = ThreadId.make("queue-resume-disabled-instance-thread");
          const queuedModelSelection = {
            instanceId: alternateInstanceId,
            model: "gpt-5.5",
          } satisfies ModelSelection;

          yield* orchestrator.dispatch(
            commands.threadCreate({
              commandId: CommandId.make(`${threadId}:create`),
              threadId,
              projectId: queueResumeDisabledInstanceProjectId,
              title: "Queue resume disabled instance",
              modelSelection,
            }),
          );
          yield* orchestrator.dispatch(
            commands.messageDispatch({
              commandId: CommandId.make(`${threadId}:message:active`),
              threadId,
              messageId: MessageId.make(`${threadId}:message:active`),
              text: "Active",
              dispatchMode: { type: "defer_start" },
            }),
          );
          yield* orchestrator.dispatch(
            commands.messageDispatch({
              commandId: CommandId.make(`${threadId}:message:queued`),
              threadId,
              messageId: MessageId.make(`${threadId}:message:queued`),
              text: "Queued",
              modelSelection: queuedModelSelection,
              dispatchMode: { type: "queue_after_active" },
            }),
          );

          const before = yield* orchestrator.getThreadProjection(threadId);
          const activeRun = before.runs.find((run) => run.status !== "queued")!;
          const queuedRun = before.runs.find((run) => run.status === "queued")!;
          const now = yield* DateTime.now;
          yield* events.write({
            events: [
              testEvents.runUpdated({
                id: `${threadId}:active-completed`,
                threadId,
                runId: activeRun.id,
                occurredAt: now,
                payload: { ...activeRun, status: "completed", completedAt: now },
              }),
            ],
          });

          yield* orchestrator.dispatch({
            type: "queue.resume",
            commandId: CommandId.make(`${threadId}:resume`),
            threadId,
          });

          const resumed = yield* orchestrator.getThreadProjection(threadId);
          const resumedQueuedRun = resumed.runs.find((run) => run.id === queuedRun.id);
          assert.equal(
            resumedQueuedRun?.status,
            "queued",
            "a disabled instance must not start the queued run",
          );
          assert.isTrue(
            resumedQueuedRun?.queueHeld,
            "a refused resume re-holds the queue instead of leaving it looking resumable",
          );
        }),
    );

    it.effect(
      "holds an unprepared worktree queued run on a project-disabled instance without scheduling workspace preparation",
      () =>
        Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const events = yield* EventSink.EventSinkV2;
          const outbox = yield* EffectOutbox.EffectOutboxV2;
          const threadId = ThreadId.make("queue-resume-disabled-unprepared-worktree-thread");
          const queuedModelSelection = {
            instanceId: alternateInstanceId,
            model: "gpt-5.5",
          } satisfies ModelSelection;

          yield* orchestrator.dispatch(
            commands.threadCreate({
              commandId: CommandId.make(`${threadId}:create`),
              threadId,
              projectId: queueResumeDisabledInstanceProjectId,
              title: "Queue resume disabled unprepared worktree",
              modelSelection,
            }),
          );
          yield* orchestrator.dispatch(
            commands.messageDispatch({
              commandId: CommandId.make(`${threadId}:message:active`),
              threadId,
              messageId: MessageId.make(`${threadId}:message:active`),
              text: "Active",
              dispatchMode: { type: "defer_start" },
            }),
          );
          yield* orchestrator.dispatch(
            commands.messageDispatch({
              commandId: CommandId.make(`${threadId}:message:queued`),
              threadId,
              messageId: MessageId.make(`${threadId}:message:queued`),
              text: "Queued",
              modelSelection: queuedModelSelection,
              dispatchMode: { type: "queue_after_active" },
            }),
          );

          const before = yield* orchestrator.getThreadProjection(threadId);
          const activeRun = before.runs.find((run) => run.status !== "queued")!;
          const queuedRun = before.runs.find((run) => run.status === "queued")!;
          const queuedRootNode = before.nodes.find((node) => node.id === queuedRun.rootNodeId)!;
          const now = yield* DateTime.now;
          yield* events.write({
            events: [
              testEvents.runUpdated({
                id: `${threadId}:active-completed`,
                threadId,
                runId: activeRun.id,
                occurredAt: now,
                payload: { ...activeRun, status: "completed", completedAt: now },
              }),
              testEvents.runUpdated({
                id: `${threadId}:queued-needs-workspace`,
                threadId,
                runId: queuedRun.id,
                occurredAt: now,
                payload: {
                  ...queuedRun,
                  workspacePreparation: { type: "worktree", baseRef: "main" },
                },
              }),
              testEvents.nodeUpdated({
                id: `${threadId}:queued-root-no-scope`,
                threadId,
                runId: queuedRun.id,
                nodeId: queuedRootNode.id,
                occurredAt: now,
                payload: { ...queuedRootNode, checkpointScopeId: null },
              }),
            ],
          });

          yield* orchestrator.dispatch({
            type: "queue.resume",
            commandId: CommandId.make(`${threadId}:resume`),
            threadId,
          });

          const resumed = yield* orchestrator.getThreadProjection(threadId);
          const resumedQueuedRun = resumed.runs.find((run) => run.id === queuedRun.id);
          assert.equal(resumedQueuedRun?.status, "queued");
          assert.isTrue(resumedQueuedRun?.queueHeld);
          const prepareEffect = yield* outbox.get(
            `effect:command:queued-workspace-preparation:${queuedRun.id}`,
          );
          assert.isTrue(
            Option.isNone(prepareEffect),
            "must not enqueue workspace preparation for a disabled provider instance",
          );
        }),
    );
  },
);
