import * as KeyedLock from "../../lib/KeyedLock.ts";
import {
  CommandId,
  isOrchestrationV2WorkActive,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2RestartCancelledBackgroundWork as Work,
  type OrchestrationV2Run,
  type OrchestrationV2RuntimeRequest,
  type ProviderSessionId,
  type RunId,
  type ThreadId,
  type OrchestrationV2TurnItem,
} from "@hobotnica/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FiberSet from "effect/FiberSet";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import type * as EffectOutbox from "../EffectOutbox.ts";
import type * as EventSink from "../EventSink.ts";
import {
  awaitingProviderThreadId,
  cancelledRosterTaskWork,
  cancelledTurnItemWork,
  latestStartedRun,
  mergeRestartCancelledBackgroundWork,
} from "../RestartBackgroundNote.ts";
import type * as IdAllocator from "@hobotnica/provider-core/server/IdAllocator";
import type * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import {
  endOrphanedNativeSubagent,
  endRunlessRootTurns,
} from "@hobotnica/provider-core/server/subagentProjection";
import type * as ProjectionStore from "../ProjectionStore.ts";
import {
  sessionKey,
  type LiveSessionEntry,
  type ProviderSessionReleaseReason,
} from "./sessionTypes.ts";

// Tool calls that only a live provider process can end.
const releasedToolCallTypes: ReadonlyArray<OrchestrationV2TurnItem["type"]> = [
  "command_execution",
  "dynamic_tool",
];
const lostWorkItemTypes: ReadonlyArray<OrchestrationV2TurnItem["type"]> = [
  ...releasedToolCallTypes,
  "subagent",
];
const lostTurnItemStatuses: ReadonlyArray<OrchestrationV2TurnItem["status"]> = [
  "interrupted",
  "failed",
  "cancelled",
];
const activeTurnItemStatuses: ReadonlyArray<OrchestrationV2TurnItem["status"]> = [
  "pending",
  "running",
  "waiting",
];

function releaseStatusFor(
  reason: ProviderSessionReleaseReason,
): OrchestrationV2ProviderSession["status"] {
  return reason === "runtime_error" ? "error" : "stopped";
}

function releasedRuntimeRequestStatusFor(
  reason: ProviderSessionReleaseReason,
): OrchestrationV2RuntimeRequest["status"] {
  return reason === "manual_shutdown" || reason === "server_shutdown" ? "cancelled" : "expired";
}

export const makeReleaseRecords = ({
  eventSink,
  idAllocator,
  projectionStore,
  sessions,
  sessionOpen,
  releaseRecordRetries,
}: {
  readonly eventSink: EventSink.EventSinkV2["Service"];
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly projectionStore: ProjectionStore.ProjectionStoreV2["Service"];
  readonly sessions: Ref.Ref<Map<string, LiveSessionEntry>>;
  readonly sessionOpen: KeyedLock.KeyedLock<ProviderSessionId>;
  readonly releaseRecordRetries: FiberSet.FiberSet<unknown, unknown>;
}) => {
  // Opening can itself release a runtime. Serialize its initial attachment with
  // release writes on an independent lock, never re-entering sessionOpen.
  let statusLock: KeyedLock.KeyedLock<ProviderSessionId> | undefined;
  const withStatusLock = Effect.fnUntraced(function* <A, E>(
    id: ProviderSessionId,
    write: Effect.Effect<A, E>,
  ) {
    if (!statusLock) {
      const lock = yield* KeyedLock.make<ProviderSessionId>();
      statusLock ??= lock;
    }
    return yield* statusLock.withLock(id, write);
  });
  const writeThreadEvents = Effect.fn("ProviderSessionManager.writeProviderSessionEvents")(
    function* (input: {
      readonly runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime;
      readonly threadIds: Iterable<ThreadId>;
      readonly type: "provider-session.attached" | "provider-session.updated";
      readonly payload: OrchestrationV2ProviderSession;
    }) {
      const now = yield* DateTime.now;
      const events = yield* Effect.forEach(input.threadIds, (threadId) =>
        Effect.gen(function* () {
          return {
            id: yield* idAllocator.allocate.event({
              threadId,
              providerSessionId: input.runtime.providerSessionId,
            }),
            type: input.type,
            threadId,
            driver: input.runtime.driver,
            providerInstanceId: input.runtime.instanceId,
            occurredAt: now,
            payload: input.payload,
          } satisfies OrchestrationV2DomainEvent;
        }),
      );
      if (events.length > 0) {
        yield* eventSink.write({ events });
      }
    },
  );

  const writeProviderSessionEvents = (input: Parameters<typeof writeThreadEvents>[0]) =>
    withStatusLock(
      input.runtime.providerSessionId,
      Effect.gen(function* () {
        const current = (yield* Ref.get(sessions)).get(sessionKey(input.runtime.providerSessionId));
        if (current?.runtime === input.runtime) yield* writeThreadEvents(input);
      }),
    );

  const writeReleasedSessionEvents = Effect.fn("ProviderSessionManager.writeReleasedSessionEvents")(
    function* (input: {
      readonly entry: LiveSessionEntry;
      readonly reason: ProviderSessionReleaseReason;
      readonly detail?: string;
      readonly detachedThreadId?: ThreadId;
    }) {
      const now = yield* DateTime.now;
      const replacement = (yield* Ref.get(sessions)).get(
        sessionKey(input.entry.runtime.providerSessionId),
      );
      const threadIds = releasedThreadIds(input);
      if (replacement !== undefined) {
        for (const threadId of replacement.attachedThreadIds) threadIds.delete(threadId);
      }
      if (threadIds.size === 0) return;
      const payload: OrchestrationV2ProviderSession = {
        ...input.entry.runtime.providerSession,
        status: releaseStatusFor(input.reason),
        ...(input.entry.runtime.providerSession.extensionStatuses === undefined
          ? {}
          : { extensionStatuses: [] }),
        updatedAt: now,
        lastError:
          input.reason === "runtime_error" ? (input.detail ?? "Provider runtime failed.") : null,
      };
      yield* writeThreadEvents({
        runtime: input.entry.runtime,
        threadIds,
        type: "provider-session.updated",
        payload,
      });
    },
  );

  // A detach removes its thread before releasing, but that thread's records still need releasing.
  const releasedThreadIds = (input: {
    readonly entry: LiveSessionEntry;
    readonly detachedThreadId?: ThreadId;
  }) => {
    const threadIds = new Set(input.entry.attachedThreadIds);
    if (input.detachedThreadId !== undefined) threadIds.add(input.detachedThreadId);
    return threadIds;
  };

  const writeReleasedRuntimeRequestEvents = Effect.fn(
    "ProviderSessionManager.writeReleasedRuntimeRequestEvents",
  )(function* (input: {
    readonly entry: LiveSessionEntry;
    readonly reason: ProviderSessionReleaseReason;
    readonly releasedAt: DateTime.Utc;
    readonly detachedThreadId?: ThreadId;
  }) {
    const providerSessionId = input.entry.runtime.providerSessionId;
    const now = yield* DateTime.now;
    const status = releasedRuntimeRequestStatusFor(input.reason);
    const reason =
      input.reason === "runtime_error"
        ? "Provider session failed before this runtime request was resolved."
        : "Provider session was closed before this runtime request was resolved.";

    const events: Array<OrchestrationV2DomainEvent> = [];
    for (const threadId of releasedThreadIds(input)) {
      const projection = yield* projectionStore.getThreadRecords(threadId, ["runtimeRequests"], {
        runtimeRequestStatuses: ["pending"],
      });
      const releasedRequests = projection.runtimeRequests.filter(
        (request) =>
          request.status === "pending" &&
          request.responseCapability.type === "live" &&
          request.responseCapability.providerSessionId === providerSessionId &&
          DateTime.isLessThanOrEqualTo(request.createdAt, input.releasedAt) &&
          // Shutdown reconciliation decides which questions can survive the lost callback.
          !(input.reason === "server_shutdown" && request.kind === "user_input"),
      );

      if (releasedRequests.length === 0) continue;
      const records = yield* projectionStore.getThreadRecords(threadId, ["nodes", "turnItems"], {
        nodeIds: releasedRequests.map((request) => request.nodeId),
        turnItemRequestIds: releasedRequests.map((request) => request.id),
        turnItemTypes: ["approval_request", "user_input_request"],
      });
      for (const request of releasedRequests) {
        events.push({
          id: yield* idAllocator.allocate.event({
            threadId,
            providerSessionId,
          }),
          type: "runtime-request.updated",
          threadId,
          nodeId: request.nodeId,
          driver: input.entry.runtime.driver,
          occurredAt: now,
          payload: {
            ...request,
            status,
            responseCapability: {
              type: "not_resumable",
              reason,
            },
            resolvedAt: now,
          },
        });

        const requestNode = records.nodes.find((node) => node.id === request.nodeId);
        if (requestNode !== undefined) {
          events.push({
            id: yield* idAllocator.allocate.event({
              threadId,
              providerSessionId,
            }),
            type: "node.updated",
            threadId,
            ...(requestNode.runId === null ? {} : { runId: requestNode.runId }),
            nodeId: requestNode.id,
            driver: input.entry.runtime.driver,
            occurredAt: now,
            payload: {
              ...requestNode,
              status: input.reason === "runtime_error" ? "failed" : "cancelled",
              completedAt: now,
            },
          });
        }

        const turnItem = records.turnItems.find(
          (item) =>
            (item.type === "approval_request" || item.type === "user_input_request") &&
            item.requestId === request.id,
        );
        if (turnItem !== undefined) {
          events.push({
            id: yield* idAllocator.allocate.event({
              threadId,
              providerSessionId,
            }),
            type: "turn-item.updated",
            threadId,
            ...(turnItem.runId === null ? {} : { runId: turnItem.runId }),
            ...(turnItem.nodeId === null ? {} : { nodeId: turnItem.nodeId }),
            driver: input.entry.runtime.driver,
            occurredAt: now,
            payload: {
              ...turnItem,
              status: input.reason === "runtime_error" ? "failed" : "cancelled",
              completedAt: now,
              updatedAt: now,
            },
          });
        }
      }
    }

    if (events.length > 0) {
      yield* eventSink.write({ events });
    }
  });

  // Read the session's provider threads as soon as it leaves the live map, before a
  // replacement reports its own tasks. Keep OpenCode's background work: its background
  // subagents share a server and can outlive the session.
  const readReleasedProviderThreads = Effect.fn(
    "ProviderSessionManager.readReleasedProviderThreads",
  )(
    function* (input: {
      readonly entry: LiveSessionEntry;
      readonly reason: ProviderSessionReleaseReason;
      readonly detachedThreadId?: ThreadId;
    }) {
      if (
        input.reason === "server_shutdown" ||
        input.entry.runtime.backgroundTasksEndWithProcess !== true
      ) {
        return [];
      }
      const providerSessionId = input.entry.runtime.providerSessionId;
      const released = [];
      for (const threadId of releasedThreadIds(input)) {
        const projection = yield* projectionStore.getThreadRecords(threadId, ["providerThreads"]);
        const sessionThreads = projection.providerThreads.filter(
          (providerThread) => providerThread.providerSessionId === providerSessionId,
        );
        // Read before subscribers fail: a run's consumer may end this work first.
        const openItems =
          input.reason === "runtime_error" && sessionThreads.length > 0
            ? (yield* projectionStore.getThreadRecords(threadId, ["turnItems"], {
                turnItemTypes: lostWorkItemTypes,
                turnItemStatuses: activeTurnItemStatuses,
              })).turnItems
            : [];
        for (const providerThread of sessionThreads) {
          const noteLostWork =
            input.reason === "runtime_error" && providerThread.ownerNodeId === null;
          released.push({
            threadId,
            providerSessionId,
            providerThreadId: providerThread.id,
            driver: providerThread.driver,
            taskIds: new Set(
              (providerThread.pendingBackgroundTasks ?? []).map((task) => task.taskId),
            ),
            lostTasks: noteLostWork ? (providerThread.pendingBackgroundTasks ?? []) : [],
            lostItems: noteLostWork
              ? openItems.filter(
                  (item) =>
                    item.providerThreadId === providerThread.id &&
                    (item.type !== "subagent" || item.origin === "provider_native"),
                )
              : [],
          });
        }
      }
      return released;
    },
    (effect, input) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("orchestration-v2.provider-session-release-roster-read-failed", {
            providerSessionId: input.entry.runtime.providerSessionId,
            cause,
          }).pipe(Effect.as([])),
        ),
      ),
  );
  type ReleasedProviderThread = Effect.Success<
    ReturnType<typeof readReleasedProviderThreads>
  >[number];

  // Dead processes cannot report task endings; stale rosters keep threads Waiting.
  const writeReleasedRosterEvents = Effect.fn("ProviderSessionManager.writeReleasedRosterEvents")(
    function* ({ threadId, providerSessionId, providerThreadId, taskIds }: ReleasedProviderThread) {
      if (taskIds.size === 0) return;
      for (let attempt = 0; attempt < 3; attempt++) {
        const projection = yield* projectionStore.getThreadRecords(threadId, ["providerThreads"]);
        const providerThread = projection.providerThreads.find(
          (candidate) => candidate.id === providerThreadId,
        );
        const tasks = providerThread?.pendingBackgroundTasks ?? [];
        const remaining = tasks.filter((task) => !taskIds.has(task.taskId));
        if (providerThread === undefined || remaining.length === tasks.length) return;
        const now = yield* DateTime.now;
        const { committed } = yield* eventSink.writeIfProviderThreadUnchanged({
          expected: providerThread,
          events: [
            {
              id: yield* idAllocator.allocate.event({ threadId, providerSessionId }),
              type: "provider-thread.updated",
              threadId,
              driver: providerThread.driver,
              providerInstanceId: providerThread.providerInstanceId,
              occurredAt: now,
              payload: {
                ...providerThread,
                pendingBackgroundTasks: remaining,
                updatedAt: now,
              },
            },
          ],
        });
        if (committed) return;
      }
      yield* Effect.logWarning("orchestration-v2.provider-session-release-roster-conflict", {
        providerSessionId,
        providerThreadId,
      });
    },
  );

  // Tool calls the dead process started never report an end either, and run finalization
  // keeps them open for a late result. Items started after the release belong to a
  // replacement session.
  const writeReleasedToolCallEvents = Effect.fn(
    "ProviderSessionManager.writeReleasedToolCallEvents",
  )(function* (released: ReleasedProviderThread, releasedAt: DateTime.Utc) {
    const { threadId, providerSessionId, providerThreadId, driver } = released;
    const readCutOff = projectionStore
      .getThreadRecords(threadId, ["turnItems"], {
        turnItemTypes: releasedToolCallTypes,
        turnItemStatuses: activeTurnItemStatuses,
      })
      .pipe(
        Effect.map((projection) =>
          projection.turnItems.filter(
            (item) =>
              item.providerThreadId === providerThreadId &&
              DateTime.isLessThanOrEqualTo(item.startedAt ?? item.updatedAt, releasedAt),
          ),
        ),
      );
    // One write per item: a late completion from the dead session's queued events rejects
    // only the interrupt of its own item, and that item then is no longer open. Read again
    // after each pass: queued events can also store more cut-off items.
    let pending = yield* readCutOff;
    for (let pass = 0; pass < 3 && pending.length > 0; pass++) {
      const { nodes } = yield* projectionStore.getThreadRecords(threadId, ["nodes"], {
        nodeIds: pending.flatMap((item) => (item.nodeId === null ? [] : [item.nodeId])),
      });
      for (const item of pending) {
        const now = yield* DateTime.now;
        const node = nodes.find((candidate) => candidate.id === item.nodeId);
        const events: Array<OrchestrationV2DomainEvent> = [];
        if (node !== undefined && isOrchestrationV2WorkActive(node.status)) {
          events.push({
            id: yield* idAllocator.allocate.event({ threadId, providerSessionId }),
            type: "node.updated",
            threadId,
            ...(node.runId === null ? {} : { runId: node.runId }),
            nodeId: node.id,
            driver,
            occurredAt: now,
            payload: { ...node, status: "interrupted", completedAt: now },
          });
        }
        events.push({
          id: yield* idAllocator.allocate.event({ threadId, providerSessionId }),
          type: "turn-item.updated",
          threadId,
          ...(item.runId === null ? {} : { runId: item.runId }),
          ...(item.nodeId === null ? {} : { nodeId: item.nodeId }),
          driver,
          occurredAt: now,
          payload: { ...item, status: "interrupted", completedAt: now, updatedAt: now },
        });
        yield* eventSink.writeIfTurnItemUnchanged({ expected: item, events });
      }
      pending = yield* readCutOff;
    }
    if (pending.length === 0) return;
    yield* Effect.logWarning("orchestration-v2.provider-session-release-tool-call-conflict", {
      providerSessionId,
      providerThreadId,
      openToolCalls: pending.length,
    });
  });

  // Background native subagents die with the process too, often after their run completed,
  // so run finalization does not end them. One started or resumed after the release belongs
  // to a replacement session.
  const writeReleasedSubagentEvents = Effect.fn(
    "ProviderSessionManager.writeReleasedSubagentEvents",
  )(function* (released: ReleasedProviderThread, releasedAt: DateTime.Utc) {
    const { threadId, providerSessionId, providerThreadId, driver } = released;
    const readCutOff = Effect.gen(function* () {
      const { subagents, turnItems } = yield* projectionStore.getThreadRecords(
        threadId,
        ["subagents", "turnItems"],
        {
          omitSettledSubagents: true,
          turnItemTypes: ["subagent"],
          turnItemStatuses: activeTurnItemStatuses,
        },
      );
      const cutOff = subagents.filter((subagent) => {
        if (
          subagent.origin !== "provider_native" ||
          subagent.driver !== driver ||
          !isOrchestrationV2WorkActive(subagent.status) ||
          DateTime.isGreaterThan(subagent.startedAt ?? subagent.updatedAt, releasedAt)
        ) {
          return false;
        }
        // Record and item are written together; a record without a live item lost its end.
        const item = turnItems.find(
          (candidate) => candidate.type === "subagent" && candidate.subagentId === subagent.id,
        );
        return item === undefined || item.providerThreadId === providerThreadId;
      });
      return { subagents: cutOff, turnItems };
    });
    let pending = yield* readCutOff;
    for (let pass = 0; pass < 3 && pending.subagents.length > 0; pass++) {
      const { nodes } = yield* projectionStore.getThreadRecords(threadId, ["nodes"], {
        nodeIds: pending.subagents.map((subagent) => subagent.id),
      });
      const projection = { ...pending, nodes };
      for (const subagent of pending.subagents) {
        const now = yield* DateTime.now;
        const allocateEventId = () => idAllocator.allocate.event({ threadId, providerSessionId });
        const events = yield* endOrphanedNativeSubagent({
          projection,
          subagentId: subagent.id,
          status: "interrupted",
          now,
          emitted: [],
          allocateEventId,
        });
        if (subagent.childThreadId !== null) {
          const child = yield* projectionStore
            .getThreadRecords(subagent.childThreadId, ["nodes", "providerTurns", "turnItems"], {
              turnItemRunIds: [null],
              turnItemStatuses: activeTurnItemStatuses,
            })
            .pipe(
              Effect.catchTags({
                ProjectionStoreThreadNotFoundError: () => Effect.succeed(null),
              }),
            );
          if (child !== null) {
            events.push(
              ...(yield* endRunlessRootTurns({
                threadId: subagent.childThreadId,
                providerInstanceId: subagent.providerInstanceId,
                projection: child,
                status: "interrupted",
                now,
                emitted: events,
                allocateEventId,
              })),
            );
          }
        }
        // A late update from the dead session's queued events or a resume rejects only this write.
        yield* eventSink.writeIfSubagentUnchanged({ expected: subagent, events });
      }
      pending = yield* readCutOff;
    }
    if (pending.subagents.length === 0) return;
    yield* Effect.logWarning("orchestration-v2.provider-session-release-subagent-conflict", {
      providerSessionId,
      providerThreadId,
      openSubagents: pending.subagents.length,
    });
  });

  // Like restart recovery: an unexpected exit records the work it cancelled on the run that
  // started it and wakes that run, so the agent restarts awaited work instead of waiting on it.
  const writeReleasedWorkNote = Effect.fn("ProviderSessionManager.writeReleasedWorkNote")(
    function* (
      released: Pick<
        ReleasedProviderThread,
        "threadId" | "providerSessionId" | "providerThreadId" | "lostTasks" | "lostItems"
      >,
    ) {
      const { threadId, providerSessionId, lostTasks, lostItems } = released;
      if (lostTasks.length === 0 && lostItems.length === 0) return;
      const { runs, turnItems } = yield* projectionStore.getThreadRecords(
        threadId,
        ["runs", "turnItems"],
        { turnItemTypes: lostWorkItemTypes, turnItemStatuses: lostTurnItemStatuses },
      );
      // Either this release or the run's consumer ended it; a late completion means it finished.
      const lostItemIds = new Set(lostItems.map((item) => item.id));
      const lost = [
        ...lostTasks.map((task) => ({
          providerThreadId: released.providerThreadId,
          work: cancelledRosterTaskWork(task),
        })),
        ...turnItems.flatMap((item) => {
          const work = lostItemIds.has(item.id) ? cancelledTurnItemWork(item) : undefined;
          const providerThreadId = awaitingProviderThreadId(item, runs);
          return work === undefined || providerThreadId == null ? [] : [{ providerThreadId, work }];
        }),
      ];
      const workByRun = new Map<RunId, { run: OrchestrationV2Run; work: Array<Work> }>();
      for (const { providerThreadId, work } of lost) {
        const run = latestStartedRun(runs, providerThreadId);
        if (run === undefined) continue;
        const entry = workByRun.get(run.id) ?? { run, work: [] };
        entry.work.push(work);
        workByRun.set(run.id, entry);
      }
      if (workByRun.size === 0) return;
      const now = yield* DateTime.now;
      const events: Array<OrchestrationV2DomainEvent> = [];
      const effects: Array<EffectOutbox.PendingOrchestrationEffectV2> = [];
      for (const { run, work } of workByRun.values()) {
        events.push({
          id: yield* idAllocator.allocate.event({ threadId, providerSessionId }),
          type: "run.background-work-cancelled",
          threadId,
          runId: run.id,
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: {
            runId: run.id,
            restartCancelledBackgroundWork: mergeRestartCancelledBackgroundWork(
              run.restartCancelledBackgroundWork ?? [],
              work,
            ),
          },
        });
        effects.push({
          id: `effect:restart-continuation:${run.id}`,
          commandId: CommandId.make(`command:provider-exit-continuation:${run.id}`),
          threadId,
          request: {
            type: "provider-runtime.continue",
            sourceRunId: run.id,
            cause: "provider_exit",
          },
        });
      }
      yield* eventSink.writeWithEffects({ events, effects });
    },
  );

  const writeReleasedBackgroundWorkEvents = (
    released: ReadonlyArray<ReleasedProviderThread>,
    releasedAt: DateTime.Utc,
  ) =>
    Effect.forEach(
      released,
      (providerThread) =>
        writeReleasedRosterEvents(providerThread).pipe(
          Effect.andThen(writeReleasedToolCallEvents(providerThread, releasedAt)),
          Effect.andThen(writeReleasedSubagentEvents(providerThread, releasedAt)),
          Effect.andThen(writeReleasedWorkNote(providerThread)),
        ),
      { discard: true },
    );

  const writeReleaseRecords = (input: {
    readonly entry: LiveSessionEntry;
    readonly reason: ProviderSessionReleaseReason;
    readonly detail?: string;
    readonly releasedProviderThreads: ReadonlyArray<ReleasedProviderThread>;
    readonly releasedAt: DateTime.Utc;
    readonly detachedThreadId?: ThreadId;
  }) =>
    Effect.all(
      [
        Effect.exit(
          withStatusLock(input.entry.runtime.providerSessionId, writeReleasedSessionEvents(input)),
        ),
        Effect.exit(
          writeReleasedRuntimeRequestEvents(input).pipe(
            input.entry.requestEventPermit.withPermits(1),
          ),
        ),
        Effect.exit(
          writeReleasedBackgroundWorkEvents(input.releasedProviderThreads, input.releasedAt),
        ),
      ],
      { concurrency: 1 },
    ).pipe(Effect.flatMap(Exit.asVoidAll));

  // Retry after removal from the live map; later releases cannot clear stale ready sessions and approvals.
  const retryReleaseRecords = (input: Parameters<typeof writeReleaseRecords>[0]) => {
    const providerSessionId = input.entry.runtime.providerSessionId;
    const attempt = Effect.gen(function* () {
      const exit = yield* Effect.exit(
        sessionOpen.withLock(providerSessionId, writeReleaseRecords(input)),
      );
      if (Exit.isSuccess(exit) || Cause.hasInterruptsOnly(exit.cause)) return yield* exit;
      yield* Effect.logWarning("orchestration-v2.provider-session-release-records-failed", {
        providerSessionId,
        cause: exit.cause,
      });
      // SQL commit failures are defects; retry every cause except interruption.
      return yield* Effect.fail(exit.cause);
    });
    return attempt.pipe(
      Effect.retry({
        schedule: Schedule.exponential("1 second").pipe(
          Schedule.modifyDelay(({ duration }) =>
            Effect.succeed(Duration.min(duration, Duration.seconds(30))),
          ),
        ),
      }),
      Effect.delay("1 second"),
      FiberSet.run(releaseRecordRetries),
    );
  };

  return {
    writeProviderSessionEvents,
    writeThreadEvents,
    readReleasedProviderThreads,
    writeReleasedToolCallEvents,
    writeReleasedSubagentEvents,
    writeReleasedWorkNote,
    writeReleaseRecords,
    retryReleaseRecords,
  };
};
