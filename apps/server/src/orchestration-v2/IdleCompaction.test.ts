import { describe, expect, it } from "@effect/vitest";
import {
  CommandId,
  DEFAULT_SERVER_SETTINGS,
  EventId,
  MessageId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ThreadProjection,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@hobotnica/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Fiber from "effect/Fiber";

import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import * as TestClock from "effect/testing/TestClock";

import type * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import { ClaudeProviderCapabilitiesV2 } from "./Adapters/ClaudeAdapterV2.ts";
import * as EventSink from "./EventSink.ts";
import * as IdleCompactionService from "./IdleCompactionService.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";

import { idleCompactionWindow, type IdleCompactionRecords } from "./IdleCompaction.ts";

const attemptId = RunAttemptId.make("idle-attempt-1");
const NOW_MS = Date.parse("2026-10-19T12:00:00.000Z");
const MINUTE_MS = 60_000;
const at = (offset = 0) => DateTime.makeUnsafe(NOW_MS + offset);
const threadId = ThreadId.make("idle-thread");
const runId = RunId.make("run-1");
const instanceId = ProviderInstanceId.make("claudeAgent");
const providerThreadId = ProviderThreadId.make("provider-thread");
const providerSessionId = ProviderSessionId.make("idle-claude-session");
const modelSelection = { instanceId, model: "claude-opus-5-5" };

function records(
  usage: { readonly usedTokens?: number; readonly cacheExpiresInMs?: number } = {},
): { -readonly [Key in keyof IdleCompactionRecords]: IdleCompactionRecords[Key] } {
  const messageId = MessageId.make("message-1");
  const nodeId = NodeId.make("root-node");
  return {
    thread: {
      id: threadId,
      projectId: ProjectId.make("project"),
      title: "Idle thread",
      createdBy: "user",
      creationSource: "web",
      providerInstanceId: instanceId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: providerThreadId,
      lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
      forkedFrom: null,
      createdAt: at(-MINUTE_MS),
      updatedAt: at(),
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: at(),
      deletedAt: null,
    },
    runs: [
      {
        id: runId,
        threadId,
        ordinal: 1,
        providerInstanceId: instanceId,
        modelSelection,
        providerThreadId,
        userMessageId: messageId,
        rootNodeId: nodeId,
        activeAttemptId: attemptId,
        status: "completed",
        requestedAt: at(-MINUTE_MS),
        startedAt: at(-MINUTE_MS),
        completedAt: at(),
        contextHandoffId: null,
      },
    ],
    messages: [
      {
        id: messageId,
        threadId,
        runId,
        nodeId,
        role: "user",
        text: "Explain this code",
        attachments: [],
        streaming: false,
        createdBy: "user",
        creationSource: "web",
        createdAt: at(-MINUTE_MS),
        updatedAt: at(-MINUTE_MS),
      },
    ],
    providerThreads: [
      {
        id: providerThreadId,
        driver: ProviderDriverKind.make("claudeAgent"),
        providerInstanceId: instanceId,
        providerSessionId,
        appThreadId: threadId,
        ownerNodeId: nodeId,
        nativeThreadRef: {
          driver: ProviderDriverKind.make("claudeAgent"),
          nativeId: "native-claude-1",
          strength: "strong",
        },
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        handoffIds: [],
        forkedFrom: null,
        pendingBackgroundTasks: [],
        createdAt: at(-MINUTE_MS),
        updatedAt: at(),
      },
    ],
    providerTurns: [
      {
        id: ProviderTurnId.make("provider-turn-1"),
        providerThreadId,
        nodeId,
        runAttemptId: attemptId,
        nativeTurnRef: null,
        ordinal: 1,
        status: "completed",
        startedAt: at(-MINUTE_MS),
        completedAt: at(),
        tokenUsage: {
          usedTokens: usage.usedTokens ?? 250_000,
          providerSessionId,
          ...(usage.cacheExpiresInMs === undefined
            ? {}
            : { promptCacheExpiresAt: DateTime.formatIso(at(usage.cacheExpiresInMs)) }),
          updatedAt: DateTime.formatIso(at()),
        },
      },
    ],
    runtimeRequests: [],
    turnItems: [],
  };
}

describe("idleCompactionWindow", () => {
  it("skips small contexts, unknown expiry, other providers, switched threads, compactions, and side chats", () => {
    const cache = { cacheExpiresInMs: 60 * MINUTE_MS };
    expect(idleCompactionWindow(records({ ...cache, usedTokens: 199_999 }), NOW_MS)).toBeNull();
    expect(idleCompactionWindow(records(), NOW_MS)).toBeNull();
    const codex = records(cache);
    codex.providerThreads = [
      { ...codex.providerThreads[0]!, driver: ProviderDriverKind.make("codex") },
    ];
    expect(idleCompactionWindow(codex, NOW_MS)).toBeNull();
    const switched = records(cache);
    switched.thread = { ...switched.thread, providerInstanceId: ProviderInstanceId.make("codex") };
    expect(idleCompactionWindow(switched, NOW_MS)).toBeNull();
    const compacted = records(cache);
    compacted.messages = [{ ...compacted.messages[0]!, text: "/compact" }];
    expect(idleCompactionWindow(compacted, NOW_MS)).toBeNull();
    const steered = records(cache);
    steered.runs = [
      ...steered.runs,
      {
        ...steered.runs[0]!,
        id: RunId.make("run-2"),
        ordinal: 2,
        userMessageId: MessageId.make("message-2"),
        status: "cancelled",
        startedAt: null,
      },
    ];
    expect(idleCompactionWindow(steered, NOW_MS)?.runId).toBe(runId);
    // A turn Claude itself reported as cancelled did run, so it stays the latest.
    steered.runs = steered.runs.map((run) => ({ ...run, startedAt: at(-MINUTE_MS) }));
    expect(idleCompactionWindow(steered, NOW_MS)).toBeNull();
    const archived = records(cache);
    archived.thread = { ...archived.thread, archivedAt: at() };
    expect(idleCompactionWindow(archived, NOW_MS)).toBeNull();
    const noNativeSession = records(cache);
    noNativeSession.providerThreads = [
      { ...noNativeSession.providerThreads[0]!, nativeThreadRef: null },
    ];
    expect(idleCompactionWindow(noNativeSession, NOW_MS)).toBeNull();
    const sideChat = records(cache);
    expect(idleCompactionWindow(sideChat, NOW_MS)).not.toBeNull();
    sideChat.thread = {
      ...sideChat.thread,
      lineage: { ...sideChat.thread.lineage, relationshipToParent: "fork", sideChat: true },
    };
    expect(idleCompactionWindow(sideChat, NOW_MS)).toBeNull();
  });

  it("still compacts while a delegated child thread runs on its own", () => {
    const delegating = records({ cacheExpiresInMs: 60 * MINUTE_MS });
    delegating.turnItems = [
      {
        id: TurnItemId.make("delegate-item"),
        threadId,
        runId,
        nodeId: NodeId.make("delegate-node"),
        providerThreadId,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "running",
        title: "Implement the feature",
        startedAt: at(-MINUTE_MS),
        completedAt: null,
        updatedAt: at(-MINUTE_MS),
        type: "subagent",
        subagentId: NodeId.make("delegate-node"),
        origin: "app_owned",
        driver: ProviderDriverKind.make("codex"),
        providerInstanceId: ProviderInstanceId.make("codex"),
        childThreadId: ThreadId.make("delegate-child"),
        prompt: "Implement the feature",
        result: null,
      },
    ];
    expect(idleCompactionWindow(delegating, NOW_MS)?.runId).toBe(runId);
  });
});

it("skips cache samples that predate session attribution", () => {
  const data = records({ cacheExpiresInMs: 5 * MINUTE_MS });
  const turn = data.providerTurns[0]!;
  const { providerSessionId: _, ...legacyUsage } = turn.tokenUsage!;
  data.providerTurns = [{ ...turn, tokenUsage: legacyUsage }];
  expect(idleCompactionWindow(data, NOW_MS)).toBeNull();
});

describe("IdleCompactionService", () => {
  it.effect.each([
    { mode: "onReturn", reads: 0 },
    { mode: "off", reads: 0 },
    { mode: "beforeCacheExpires", reads: 1 },
    { mode: "beforeCacheExpires", override: "off", reads: 0 },
    { mode: "onReturn", override: "beforeCacheExpires", reads: 1 },
    { mode: "beforeCacheExpires", projectDisabled: true, reads: 0 },
    { mode: "beforeCacheExpires", enabled: false, reads: 0 },
    { mode: "beforeCacheExpires", driver: "codex", instance: "codex", reads: 0 },
    { mode: "beforeCacheExpires", driver: "codex", instance: "custom-codex", reads: 0 },
    { mode: "beforeCacheExpires", driver: "claudeAgent", instance: "custom-claude", reads: 1 },
    { mode: "beforeCacheExpires", unconfigured: true, reads: 1 },
  ] as const)(
    "loads history only for eligible idle compaction: $mode/$override/$enabled/$projectDisabled/$instance/$unconfigured",
    (scenario) => {
      const test = {
        override: "default",
        enabled: true,
        projectDisabled: false,
        ...scenario,
      } as const;
      return Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const selectedInstance = ProviderInstanceId.make(
          "instance" in test ? test.instance : "claudeAgent",
        );
        const driver = ProviderDriverKind.make("driver" in test ? test.driver : "claudeAgent");
        const base = records({ cacheExpiresInMs: 2 * MINUTE_MS });
        const data: OrchestrationV2ThreadProjection = {
          ...base,
          thread: {
            ...base.thread,
            providerInstanceId: selectedInstance,
            modelSelection: { ...base.thread.modelSelection, instanceId: selectedInstance },
          },
          runs: base.runs.map((run) => ({
            ...run,
            providerInstanceId: selectedInstance,
            modelSelection: { ...run.modelSelection, instanceId: selectedInstance },
          })),
          providerThreads: base.providerThreads.map((thread) => ({
            ...thread,
            driver,
            providerInstanceId: selectedInstance,
          })),
          attempts: [],
          nodes: [],
          subagents: [],
          providerSessions: [],
          plans: [],
          checkpointScopes: [],
          contextHandoffs: [],
          contextTransfers: [],
          visibleTurnItems: [],
          updatedAt: at(),
        };
        let historyReads = 0;
        let dispatches = 0;
        const done = yield* Deferred.make<void>();
        const tracer = Tracer.make({
          span(options) {
            const span = new Tracer.NativeSpan(options);
            const end = span.end.bind(span);
            span.end = (...args) => {
              end(...args);
              if (span.name === "IdleCompactionService.compactWhenDue")
                Deferred.doneUnsafe(done, Effect.void);
            };
            return span;
          },
        });
        const dependencies = Layer.mergeAll(
          Layer.mock(Orchestrator.OrchestratorV2)({
            streamDomainEvents: Stream.make({
              id: EventId.make("idle-completed"),
              type: "run.updated",
              threadId,
              runId,
              occurredAt: at(),
              payload: data.runs[0]!,
            }),
            hasOutstandingDelegationBarrier: () => Effect.succeed(false),
            dispatch: () =>
              Effect.sync(() => {
                dispatches++;
                return { sequence: 1, storedEvents: [] };
              }),
          }),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getThread: () => Effect.succeed(data.thread),
            getThreadRecords: () =>
              Effect.sync(() => {
                historyReads++;
                return data;
              }),
          }),
          Layer.mock(ServerSettings.ServerSettingsService)({
            getSettings: Effect.succeed({
              ...DEFAULT_SERVER_SETTINGS,
              idleCompaction: test.mode,
              providerInstances:
                "unconfigured" in test
                  ? {}
                  : {
                      [selectedInstance]: {
                        driver,
                        enabled: test.enabled,
                        config: { idleCompaction: test.override },
                      },
                    },
              projectSettingsOverrides: test.projectDisabled
                ? {
                    [data.thread.projectId]: {
                      providerInstances: { [selectedInstance]: { enabled: false } },
                    },
                  }
                : {},
            }),
          }),
        );
        yield* Effect.gen(function* () {
          const service = yield* IdleCompactionService.make;
          yield* service.start();
          yield* Deferred.await(done);
        }).pipe(Effect.provide(dependencies), Effect.withTracer(tracer));
        expect(historyReads).toBe(test.reads);
        expect(dispatches).toBe(test.reads);
      });
    },
  );

  it.effect("keeps the latest run's compaction when an earlier run reports completed again", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const base = records({ cacheExpiresInMs: 60 * MINUTE_MS });
      const laterRunId = RunId.make("run-2");
      const laterMessageId = MessageId.make("message-2");
      const earlierRun = base.runs[0]!;
      const laterRun = {
        ...earlierRun,
        id: laterRunId,
        ordinal: 2,
        activeAttemptId: RunAttemptId.make("idle-attempt-2"),
        userMessageId: laterMessageId,
      };
      const cancelledRun = {
        ...earlierRun,
        id: RunId.make("run-3"),
        ordinal: 3,
        userMessageId: MessageId.make("message-3"),
        status: "cancelled" as const,
        startedAt: null,
      };
      const data: OrchestrationV2ThreadProjection = {
        ...base,
        runs: [earlierRun, laterRun, cancelledRun],
        messages: [
          ...base.messages,
          { ...base.messages[0]!, id: laterMessageId, runId: laterRunId, text: "Keep going" },
        ],
        providerThreads: [{ ...base.providerThreads[0]!, lastRunOrdinal: 2 }],
        providerTurns: [
          ...base.providerTurns,
          {
            ...base.providerTurns[0]!,
            id: ProviderTurnId.make("provider-turn-2"),
            ordinal: 2,
            runAttemptId: laterRun.activeAttemptId,
          },
        ],
        attempts: [],
        nodes: [],
        subagents: [],
        providerSessions: [],
        plans: [],
        checkpointScopes: [],
        contextHandoffs: [],
        contextTransfers: [],
        visibleTurnItems: [],
        updatedAt: at(),
      };
      const completed = (run: typeof earlierRun) => ({
        id: EventId.make(`completed-${run.id}`),
        type: "run.updated" as const,
        threadId,
        runId: run.id,
        occurredAt: at(),
        payload: run,
      });
      const dispatched: Array<string> = [];
      const streamDone = yield* Deferred.make<void>();
      const dependencies = Layer.mergeAll(
        Layer.mock(Orchestrator.OrchestratorV2)({
          // A delegated completion on the earlier run lands after the later run completed.
          streamDomainEvents: Stream.make(completed(laterRun), completed(earlierRun)).pipe(
            Stream.ensuring(Deferred.succeed(streamDone, undefined)),
          ),
          hasOutstandingDelegationBarrier: () => Effect.succeed(false),
          dispatch: (command) =>
            Effect.sync(() => {
              dispatched.push(command.commandId);
              return { sequence: 1, storedEvents: [] };
            }),
        }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getThread: () => Effect.succeed(data.thread),
          getThreadRecords: (_threadId, _keys, options) =>
            Effect.succeed({
              ...data,
              messages: data.messages.filter(
                (message) =>
                  options?.messageRunIds === undefined ||
                  (message.runId !== null && options.messageRunIds.includes(message.runId)),
              ),
            }),
        }),
        Layer.mock(ServerSettings.ServerSettingsService)({
          getSettings: Effect.succeed({
            ...DEFAULT_SERVER_SETTINGS,
            idleCompaction: "beforeCacheExpires",
          }),
        }),
      );
      yield* Effect.gen(function* () {
        const service = yield* IdleCompactionService.make;
        yield* service.start();
        yield* Deferred.await(streamDone);
        yield* TestClock.adjust(58 * MINUTE_MS - 1);
        expect(dispatched).toEqual([]);
        yield* TestClock.adjust(1);
      }).pipe(Effect.provide(dependencies));
      expect(dispatched).toEqual(["server:idle-compact:idle-thread:run-2"]);
    }),
  );
});

const database = SqlitePersistence.layerMemory;
const idleSettings = ServerSettings.layerTest({ idleCompaction: "beforeCacheExpires" });
const claude = {
  instanceId,
  driver: ProviderDriverKind.make("claudeAgent"),
  getCapabilities: () => Effect.succeed(ClaudeProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("Dispatch tests do not execute the provider"),
} as ProviderAdapter.ProviderAdapterV2["Service"];
const dispatchLayer = Layer.mergeAll(
  database,
  idleSettings,
  ProviderReplayHarness.layerWithRegistry(
    { name: "idle-compaction-dispatch" },
    ProviderAdapterRegistry.layerFromAdapters([claude]),
    { databaseLayer: database, runEffectWorker: false, serverSettingsLayer: idleSettings },
  ),
);
const eventFor = <Type extends OrchestrationV2DomainEvent["type"]>(
  type: Type,
  id: string,
  payload: (OrchestrationV2DomainEvent & { type: NoInfer<Type> })["payload"],
) =>
  ({
    id: EventId.make(id),
    type,
    threadId,
    runId,
    occurredAt: at(),
    payload,
  }) as OrchestrationV2DomainEvent & { type: Type };

const seedIdleThread = Effect.fn("IdleCompactionTest.seedIdleThread")(function* () {
  yield* TestClock.setTime(NOW_MS);
  const data = records({ cacheExpiresInMs: 5 * MINUTE_MS });
  const sink = yield* EventSink.EventSinkV2;
  yield* sink.write({
    events: [
      eventFor("thread.created", "idle-created", data.thread),
      eventFor("provider-thread.updated", "idle-provider-thread", data.providerThreads[0]!),
      eventFor("provider-turn.updated", "idle-provider-turn", data.providerTurns[0]!),
      eventFor("message.updated", "idle-message", data.messages[0]!),
      eventFor("run.updated", "idle-run", data.runs[0]!),
    ],
  });
  return { data, sink, completedRun: data.runs[0]! };
});

const compact = (window: NonNullable<ReturnType<typeof idleCompactionWindow>>) =>
  ({
    type: "message.dispatch",
    commandId: CommandId.make(`server:idle-compact:${threadId}:${window.runId}`),
    messageId: MessageId.make(`idle-compact:${threadId}:${window.runId}`),
    threadId,
    text: "/compact",
    attachments: [],
    createdBy: "agent",
    creationSource: "server",
    idleCompaction: "beforeCacheExpires",
    idleCompactionSource: window,
    dispatchMode: { type: "start_immediately" },
  }) as const;

it.effect.each([
  { barrier: "wave", owed: false },
  { barrier: "wave", owed: true },
  { barrier: "wakeGroup", owed: false },
  { barrier: "wakeGroup", owed: true },
] as const)(
  "dispatches exactly once after a non-waking $barrier stop (notice owed: $owed)",
  ({ barrier, owed }) =>
    Effect.gen(function* () {
      const { data, sink, completedRun } = yield* seedIdleThread();
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sql = yield* SqlClient.SqlClient;
      const parentRunId = RunId.make("barrier-parent");
      const parentNodeId = NodeId.make("barrier-parent-node");
      const parentRun = {
        ...completedRun,
        id: parentRunId,
        ordinal: 1,
        rootNodeId: parentNodeId,
        status: "interrupted" as const,
      };
      const waveId = "idle-wave";
      const wakeGroup = "idle-group";
      const forParent: typeof eventFor = (type, id, payload) => ({
        ...eventFor(type, id, payload),
        runId: parentRunId,
      });
      yield* sink.write({
        events: [
          eventFor("run.updated", "idle-latest", { ...completedRun, ordinal: 2 }),
          forParent("run.updated", "barrier-parent", parentRun),
          ...(barrier === "wave"
            ? [
                forParent("wave.created", "idle-wave-create", {
                  waveId,
                  clientRequestId: waveId,
                  fingerprint: waveId,
                  maxParallel: 1,
                  wakePolicy: "all_settled",
                  parentNodeId,
                  members: [
                    {
                      seatId: "seat-1",
                      brief: "Work",
                      modelSelection,
                      runtimeMode: "full-access",
                      interactionMode: "default",
                    },
                  ],
                }),
                ...(owed
                  ? [
                      forParent("run.updated", "idle-wave-owed", {
                        ...parentRun,
                        delegatedCompletion: {
                          disposition: "open",
                          nextGeneration: 1,
                          delivery: null,
                          pendingWaveNotices: [{ id: `${waveId}:final`, text: "Wave settled" }],
                        },
                      }),
                      forParent("wave.settled", "idle-wave-settled", { waveId }),
                    ]
                  : []),
              ]
            : [
                forParent("subagent.updated", "idle-group-member", {
                  id: NodeId.make("idle-group-task"),
                  runId: parentRunId,
                  threadId,
                  parentNodeId,
                  origin: "app_owned",
                  createdBy: "agent",
                  driver: claude.driver,
                  providerInstanceId: instanceId,
                  providerThreadId,
                  childThreadId: null,
                  nativeTaskRef: null,
                  prompt: "Work",
                  title: null,
                  model: null,
                  wakeGroup,
                  completionWake: "group_barrier",
                  status: owed ? "completed" : "running",
                  result: null,
                  startedAt: at(),
                  completedAt: owed ? at() : null,
                  updatedAt: at(),
                }),
                ...(owed
                  ? [
                      forParent("wake-group.updated", "idle-group-owed", {
                        parentRunId,
                        wakeGroup,
                        state: "settled_notice_owed",
                        settledNoticeId: "idle-group-notice",
                      }),
                    ]
                  : []),
              ]),
        ],
      });

      const service = yield* IdleCompactionService.make;
      yield* service.start();
      yield* TestClock.adjust(3 * MINUTE_MS);
      const command = compact(idleCompactionWindow(data, NOW_MS)!);
      const receipt = sql`SELECT status FROM orchestration_command_receipts WHERE command_id = ${command.commandId}`;
      expect(yield* orchestrator.hasOutstandingDelegationBarrier(threadId)).toBe(true);
      expect((yield* orchestrator.dispatch(command)).storedEvents).toHaveLength(0);
      expect(yield* receipt).toEqual([]);

      const afterSequence = yield* sink.latestSequence();
      const accepted = yield* sink
        .stream({ afterSequence, threadId, eventType: "run.created" })
        .pipe(Stream.runHead, Effect.forkChild);
      const stopped = yield* orchestrator.dispatch({
        ...(barrier === "wave" ? { type: "wave.stop", waveId } : { type: "thread.stop" }),
        commandId: CommandId.make("stop-barrier"),
        threadId,
      });
      const events = stopped.storedEvents.map(({ event }) => event);
      expect(
        events.some(
          (event) => event.type === "run.updated" && event.payload.status === "completed",
        ),
      ).toBe(false);
      expect(events).toContainEqual(
        barrier === "wave"
          ? owed
            ? expect.objectContaining({
                type: "run.updated",
                runId: parentRunId,
                payload: expect.objectContaining({
                  delegatedCompletion: expect.objectContaining({ pendingWaveNotices: [] }),
                }),
              })
            : expect.objectContaining({ type: "wave.settled", payload: { waveId } })
          : expect.objectContaining({
              type: "wake-group.updated",
              payload: { parentRunId, wakeGroup, state: "disposed" },
            }),
      );
      expect(yield* Fiber.join(accepted)).toMatchObject({
        _tag: "Some",
        value: {
          event: {
            payload: {
              status: "starting",
              maintenanceExpiresAt: command.idleCompactionSource.promptCacheExpiresAt,
              requiredNativeSessionId: command.idleCompactionSource.nativeSessionId,
            },
          },
        },
      });
      expect(yield* receipt).toEqual([{ status: "accepted" }]);
      expect(yield* orchestrator.hasOutstandingDelegationBarrier(threadId)).toBe(false);
      expect((yield* orchestrator.dispatch(command)).replayed).toBe(true);
      expect(
        (yield* orchestrator.getThreadProjection(threadId)).messages.map(({ text }) => text),
      ).toEqual(["/compact", "Explain this code"]);
    }).pipe(Effect.provide(dispatchLayer)),
);

it.effect("leaves the maintenance receipt unclaimed after a failed locked barrier read", () =>
  Effect.gen(function* () {
    const { data } = yield* seedIdleThread();
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const sql = yield* SqlClient.SqlClient;
    const command = compact(idleCompactionWindow(data, NOW_MS)!);
    yield* TestClock.adjust(3 * MINUTE_MS);
    yield* sql`ALTER TABLE orchestration_v2_projection_waves RENAME TO unavailable_waves`;
    const error = yield* Effect.flip(orchestrator.dispatch(command)).pipe(
      Effect.ensuring(
        sql`ALTER TABLE unavailable_waves RENAME TO orchestration_v2_projection_waves`.pipe(
          Effect.orDie,
        ),
      ),
    );
    expect(error._tag).toBe("OrchestratorProjectionError");
    expect(
      yield* sql`SELECT status FROM orchestration_command_receipts WHERE command_id = ${command.commandId}`,
    ).toEqual([]);
    expect((yield* orchestrator.dispatch(command)).storedEvents).toContainEqual(
      expect.objectContaining({ event: expect.objectContaining({ type: "run.created" }) }),
    );
    expect((yield* orchestrator.dispatch(command)).replayed).toBe(true);
  }).pipe(Effect.provide(dispatchLayer)),
);

it.effect("a sleeping timer retains the session that produced the usage sample", () =>
  Effect.gen(function* () {
    const { data, sink, completedRun } = yield* seedIdleThread();
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const started = yield* Deferred.make<void>();
    const finished = yield* Deferred.make<void>();
    const tracer = Tracer.make({
      span(options) {
        const span = new Tracer.NativeSpan(options);
        if (span.name === "IdleCompactionService.compactWhenDue") {
          Deferred.doneUnsafe(started, Effect.void);
          const end = span.end.bind(span);
          span.end = (...args) => {
            end(...args);
            Deferred.doneUnsafe(finished, Effect.void);
          };
        }
        return span;
      },
    });
    const service = yield* IdleCompactionService.make;
    yield* service.start().pipe(Effect.withTracer(tracer));
    yield* TestClock.adjust(0);
    yield* sink.write({ events: [eventFor("run.updated", "idle-completion", completedRun)] });
    yield* Deferred.await(started);
    yield* TestClock.adjust(3 * MINUTE_MS - 1);
    expect(yield* Deferred.isDone(finished)).toBe(false);
    yield* sink.write({
      events: [
        eventFor("provider-thread.updated", "new-provider-session", {
          ...data.providerThreads[0]!,
          providerSessionId: ProviderSessionId.make("session-b"),
        }),
      ],
    });
    yield* TestClock.adjust(1);
    yield* Deferred.await(finished);
    expect(
      (yield* orchestrator.getThreadProjection(threadId)).messages.map(({ text }) => text),
    ).toEqual(["Explain this code"]);
  }).pipe(Effect.provide(dispatchLayer)),
);

it.effect.each([
  "expiry",
  "past expiry",
  "completed run",
  "provider switch",
  "provider session",
  "detached provider session",
  "native session",
  "usage",
] as const)("revalidates the cache source under the dispatch lock after $0", (change) =>
  Effect.gen(function* () {
    const { data, sink, completedRun } = yield* seedIdleThread();
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const sql = yield* SqlClient.SqlClient;
    const command = compact(idleCompactionWindow(data, NOW_MS)!);
    switch (change) {
      case "expiry":
      case "past expiry":
        yield* TestClock.adjust(5 * MINUTE_MS + (change === "past expiry" ? 1 : 0));
        break;
      case "completed run":
        yield* sink.write({
          events: [
            eventFor("run.updated", "superseding-run", {
              ...completedRun,
              id: RunId.make("run-2"),
              ordinal: 2,
              activeAttemptId: RunAttemptId.make("idle-attempt-2"),
            }),
          ],
        });
        break;
      case "provider switch":
        yield* sink.write({
          events: [
            eventFor("thread.model-selection-updated", "switched-provider", {
              ...data.thread,
              providerInstanceId: ProviderInstanceId.make("codex"),
              modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
            }),
          ],
        });
        break;
      case "provider session":
      case "detached provider session":
        yield* sink.write({
          events: [
            eventFor("provider-thread.updated", "switched-session", {
              ...data.providerThreads[0]!,
              providerSessionId:
                change === "provider session" ? ProviderSessionId.make("other-session") : null,
            }),
          ],
        });
        break;
      case "native session":
        yield* sink.write({
          events: [
            eventFor("provider-thread.updated", "switched-native-session", {
              ...data.providerThreads[0]!,
              nativeThreadRef: {
                driver: ProviderDriverKind.make("claudeAgent"),
                nativeId: "native-claude-2",
                strength: "strong",
              },
            }),
          ],
        });
        break;
      case "usage": {
        const turn = data.providerTurns[0]!;
        yield* sink.write({
          events: [
            eventFor("provider-turn.updated", "new-usage", {
              ...turn,
              tokenUsage: { ...turn.tokenUsage!, updatedAt: DateTime.formatIso(at(1)) },
            }),
          ],
        });
        break;
      }
    }
    if (change !== "expiry" && change !== "past expiry") yield* TestClock.adjust(3 * MINUTE_MS);
    expect((yield* orchestrator.dispatch(command)).storedEvents).toHaveLength(0);
    expect(
      yield* sql`SELECT status FROM orchestration_command_receipts WHERE command_id = ${command.commandId}`,
    ).toEqual([]);
  }).pipe(Effect.provide(dispatchLayer)),
);
