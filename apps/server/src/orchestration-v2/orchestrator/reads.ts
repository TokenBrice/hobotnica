import {
  type MessageId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2TurnItem,
  type TurnItemId,
  ThreadId,
  type OrchestrationV2SearchThreadResult,
  type OrchestrationV2ThreadHistoryPage,
  type ProjectId,
  type OrchestrationV2ConversationMessage,
  type RuntimeRequestId,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2ThreadShellSnapshot,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2ThreadProjection,
} from "@hobotnica/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import type { EventSinkV2, ReactorEventStream } from "../EventSink.ts";
import type {
  ProjectionStoreV2,
  ProjectionRecordField,
  ProjectionTimelinePage,
  ProjectionTimelinePageOptions,
  ProjectionRecordFilter,
  ProjectionRuntimeResponseContext,
  ProjectionUsageLimitObservation,
  ProjectionRecords,
  ProjectionCheckpointContext,
  OlderSettledThreadsListing,
  ActiveShellIndexEntry,
  ActiveThreadListEntry,
  OlderSettledThreadsQuery,
  ShellSnapshotOptions,
} from "../ProjectionStore.ts";
import type { ThreadFindInput, ThreadFindResult } from "../ThreadFind.ts";
import * as WaveCoordinator from "../WaveCoordinator.ts";
import type { OrchestratorServices } from "./context.ts";
import {
  OrchestratorProjectionError,
  OrchestratorDomainEventStreamError,
  type OrchestratorV2Error,
} from "./errors.ts";

const shellProjectionError = (cause: unknown) =>
  new OrchestratorProjectionError({ threadId: ThreadId.make("thread:shell"), cause });

type WaveCoordinatorService = Effect.Success<typeof WaveCoordinator.make>;
type WaveLookup = {
  readonly wave: NonNullable<Effect.Success<ReturnType<WaveCoordinatorService["find"]>>>;
  readonly members: Effect.Success<ReturnType<WaveCoordinatorService["members"]>>;
};

/** Projection reads and event streams that need no command lock. */
export interface OrchestratorReads {
  readonly latestThreadEventSequence: Effect.Effect<number, OrchestratorV2Error>;
  readonly getUsageLimitObservations: (
    now: DateTime.Utc,
  ) => Effect.Effect<ReadonlyArray<ProjectionUsageLimitObservation>, OrchestratorV2Error>;
  readonly searchThreadStream: (
    input: ThreadFindInput,
  ) => Stream.Stream<OrchestrationV2SearchThreadResult, OrchestratorV2Error>;
  readonly searchThread: (
    input: ThreadFindInput,
  ) => Effect.Effect<ThreadFindResult, OrchestratorV2Error>;
  readonly getThreadHistoryPage: (
    threadId: ThreadId,
    cursor: string,
    throughEntryId?: string,
    conversationOnly?: boolean,
    workMode?: "deferred" | "work",
  ) => Effect.Effect<OrchestrationV2ThreadHistoryPage, OrchestratorV2Error>;
  readonly getTimelinePage: (
    threadId: ThreadId,
    options: ProjectionTimelinePageOptions,
  ) => Effect.Effect<ProjectionTimelinePage, OrchestratorProjectionError>;
  readonly getMessageCount: (threadId: ThreadId) => Effect.Effect<number, OrchestratorV2Error>;
  readonly getRunCount: (threadId: ThreadId) => Effect.Effect<number, OrchestratorV2Error>;
  readonly getMessagesById: (
    threadId: ThreadId,
    messageIds: ReadonlyArray<MessageId>,
  ) => Effect.Effect<
    ReadonlyMap<MessageId, OrchestrationV2ConversationMessage>,
    OrchestratorV2Error
  >;
  readonly getAssistantMessageItem: (
    threadId: ThreadId,
    messageId: MessageId,
  ) => Effect.Effect<
    (OrchestrationV2TurnItem & { readonly delegatedHistory?: true }) | null,
    OrchestratorV2Error
  >;
  readonly getTurnItem: (input: {
    readonly threadId: ThreadId;
    readonly itemId: TurnItemId;
  }) => Effect.Effect<OrchestrationV2TurnItem | null, OrchestratorV2Error>;
  readonly getThreadRecords: <K extends ProjectionRecordField>(
    threadId: ThreadId,
    fields: ReadonlyArray<K>,
    filter?: ProjectionRecordFilter,
  ) => Effect.Effect<ProjectionRecords<K>, OrchestratorV2Error>;
  readonly getWave: (
    threadId: ThreadId,
    key: string | { readonly clientRequestId: string },
  ) => Effect.Effect<WaveLookup | undefined, OrchestratorProjectionError>;
  readonly listAppOwnedChildThreadIds: (
    threadId: ThreadId,
  ) => Effect.Effect<ReadonlyArray<ThreadId>, OrchestratorV2Error>;
  readonly getThreadProjection: (
    threadId: ThreadId,
  ) => Effect.Effect<OrchestrationV2ThreadProjection, OrchestratorV2Error>;
  readonly getRuntimeResponseContext: (
    threadId: ThreadId,
    requestId: RuntimeRequestId,
  ) => Effect.Effect<ProjectionRuntimeResponseContext, OrchestratorProjectionError>;
  readonly getCheckpointContext: (
    threadId: ThreadId,
  ) => Effect.Effect<ProjectionCheckpointContext, OrchestratorV2Error>;
  readonly getThreadSnapshot: (threadId: ThreadId) => Effect.Effect<
    {
      readonly schemaVersion: number;
      readonly snapshotSequence: number;
      readonly projection: OrchestrationV2ThreadProjection;
    },
    OrchestratorV2Error
  >;
  readonly getThreadSnapshotWindow: (
    threadId: ThreadId,
    options: Parameters<ProjectionStoreV2["Service"]["getThreadSnapshotWindow"]>[1],
  ) => Effect.Effect<
    {
      readonly schemaVersion: number;
      readonly snapshotSequence: number;
      readonly projection: OrchestrationV2ThreadProjection;
    },
    OrchestratorV2Error
  >;
  readonly getPullRequestSnapshot: (
    options: Parameters<ProjectionStoreV2["Service"]["getPullRequestSnapshot"]>[0],
  ) => Effect.Effect<
    Effect.Success<ReturnType<ProjectionStoreV2["Service"]["getPullRequestSnapshot"]>>,
    OrchestratorV2Error
  >;
  readonly getShellSnapshot: (
    options?: ShellSnapshotOptions,
  ) => Effect.Effect<OrchestrationV2ThreadShellSnapshot, OrchestratorV2Error>;
  readonly getInactiveThreadStatuses: (
    threadIds: ReadonlyArray<ThreadId>,
  ) => Effect.Effect<
    ReadonlyMap<ThreadId, import("@hobotnica/contracts").OrchestrationV2ShellThreadStatus>,
    OrchestratorV2Error
  >;
  readonly listActiveSubagentThreadIds: () => Effect.Effect<
    ReadonlyArray<ThreadId>,
    OrchestratorV2Error
  >;
  readonly listActiveShellIndex: () => Effect.Effect<
    ReadonlyArray<ActiveShellIndexEntry>,
    OrchestratorV2Error
  >;
  readonly listActiveThreads: (
    projectId?: ProjectId,
  ) => Effect.Effect<ReadonlyArray<ActiveThreadListEntry>, OrchestratorV2Error>;
  readonly listOlderSettledThreads: (
    query: OlderSettledThreadsQuery,
  ) => Effect.Effect<OlderSettledThreadsListing, OrchestratorV2Error>;
  readonly readShellSnapshot: (
    options?: ShellSnapshotOptions,
  ) => Effect.Effect<
    Effect.Effect<OrchestrationV2ThreadShellSnapshot, OrchestratorV2Error>,
    OrchestratorV2Error
  >;
  readonly getThreadShell: (
    threadId: ThreadId,
  ) => Effect.Effect<OrchestrationV2ThreadShell | null, OrchestratorV2Error>;
  readonly getThreadEventSequence: (
    threadId: ThreadId,
  ) => Effect.Effect<number, OrchestratorV2Error>;
  readonly streamStoredEvents: Stream.Stream<OrchestrationV2StoredEvent, OrchestratorV2Error>;
  /** Events arrive projected for the wire and shared by every subscriber; never mutate them. */
  readonly streamRunLedgerChanges: EventSinkV2["Service"]["streamRunLedgerChanges"];
  readonly streamStoredEventsFrom: (input?: {
    readonly threadId?: ThreadId;
    readonly afterSequence?: number;
    readonly eventType?: OrchestrationV2DomainEvent["type"];
  }) => Stream.Stream<OrchestrationV2StoredEvent, OrchestratorV2Error>;
  readonly streamDomainEvents: Stream.Stream<OrchestrationV2DomainEvent, OrchestratorV2Error>;
  /** `streamDomainEvents` for background reactors, without the streaming progress they skip. */
  readonly streamReactorEvents: (
    reactor: ReactorEventStream,
  ) => Stream.Stream<OrchestrationV2DomainEvent, OrchestratorV2Error>;
}

type OrchestratorReadsDeps = Pick<OrchestratorServices, "eventSink" | "projectionStore">;

export const makeOrchestratorReads = (ctx: OrchestratorReadsDeps): OrchestratorReads => {
  const { eventSink, projectionStore } = ctx;

  // Start at the latest sequence; awareness and reactors need no historical replay.
  const domainEventsFromLatest = (reactor?: ReactorEventStream) =>
    Stream.unwrap(
      eventSink
        .latestSequence()
        .pipe(
          Effect.map((afterSequence) =>
            eventSink.stream(
              reactor === undefined ? { afterSequence } : { afterSequence, reactor },
            ),
          ),
        ),
    ).pipe(
      Stream.map((stored) => stored.event),
      Stream.mapError((cause) => new OrchestratorDomainEventStreamError({ cause })),
    );

  return {
    latestThreadEventSequence: eventSink
      .latestSequence()
      .pipe(Effect.mapError(shellProjectionError)),
    getUsageLimitObservations: Effect.fn("OrchestratorV2.getUsageLimitObservations")(
      function* (now) {
        return yield* projectionStore
          .getUsageLimitObservations(now)
          .pipe(Effect.mapError(shellProjectionError));
      },
    ),
    searchThreadStream: (input) =>
      projectionStore
        .searchThreadStream(input)
        .pipe(
          Stream.mapError(
            (cause) => new OrchestratorProjectionError({ threadId: input.threadId, cause }),
          ),
        ),
    searchThread: Effect.fn("OrchestratorV2.searchThread")(function (input) {
      return projectionStore
        .searchThread(input)
        .pipe(
          Effect.mapError(
            (cause) => new OrchestratorProjectionError({ threadId: input.threadId, cause }),
          ),
        );
    }),
    getThreadHistoryPage: Effect.fn("OrchestratorV2.getThreadHistoryPage")(
      function (threadId, cursor, throughEntryId, conversationOnly, workMode) {
        return projectionStore
          .getThreadHistoryPage(threadId, cursor, throughEntryId, conversationOnly, workMode)
          .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
      },
    ),
    getTimelinePage: Effect.fn("OrchestratorV2.getTimelinePage")(function (threadId, options) {
      return projectionStore
        .getTimelinePage(threadId, options)
        .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
    }),
    getMessageCount: Effect.fn("OrchestratorV2.getMessageCount")(function (threadId) {
      return projectionStore
        .getMessageCount(threadId)
        .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
    }),
    getRunCount: Effect.fn("OrchestratorV2.getRunCount")(function (threadId) {
      return projectionStore
        .getRunCount(threadId)
        .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
    }),
    getRuntimeResponseContext: Effect.fn("OrchestratorV2.getRuntimeResponseContext")(
      function (threadId, requestId) {
        return projectionStore
          .getRuntimeResponseContext(threadId, requestId)
          .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
      },
    ),
    getMessagesById: Effect.fn("OrchestratorV2.getMessagesById")(function (threadId, messageIds) {
      return projectionStore
        .getMessagesById(threadId, messageIds)
        .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
    }),
    getAssistantMessageItem: Effect.fn("OrchestratorV2.getAssistantMessageItem")(
      (threadId, messageId) =>
        projectionStore
          .getAssistantMessageItem(threadId, messageId)
          .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause }))),
    ),
    getTurnItem: Effect.fn("OrchestratorV2.getTurnItem")(function (input) {
      return projectionStore
        .getTurnItem(input)
        .pipe(
          Effect.mapError(
            (cause) => new OrchestratorProjectionError({ threadId: input.threadId, cause }),
          ),
        );
    }),
    getThreadRecords: Effect.fn("OrchestratorV2.getThreadRecords")(
      function (threadId, fields, filter) {
        return projectionStore
          .getThreadRecords(threadId, fields, filter)
          .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
      },
    ),
    getWave: Effect.fn("OrchestratorV2.getWave")(function* (threadId, key) {
      const coordinator = eventSink.waves;
      if (coordinator === undefined) return undefined;
      return yield* Effect.gen(function* () {
        const wave = yield* coordinator.find(
          threadId,
          typeof key === "string" ? { waveId: key } : key,
        );
        if (wave === undefined) return undefined;
        return { wave, members: yield* coordinator.members(wave.wave_id) };
      }).pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
    }),
    listAppOwnedChildThreadIds: Effect.fn("OrchestratorV2.listAppOwnedChildThreadIds")(
      function (threadId) {
        return projectionStore
          .listAppOwnedChildThreadIds(threadId)
          .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
      },
    ),
    getThreadProjection: Effect.fn("OrchestratorV2.getThreadProjection")(function (threadId) {
      return projectionStore
        .getThreadProjection(threadId)
        .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
    }),
    getCheckpointContext: Effect.fn("OrchestratorV2.getCheckpointContext")(function (threadId) {
      return projectionStore
        .getCheckpointContext(threadId)
        .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
    }),
    getThreadSnapshot: Effect.fn("OrchestratorV2.getThreadSnapshot")(function (threadId) {
      return projectionStore
        .getThreadSnapshot(threadId)
        .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
    }),
    getThreadSnapshotWindow: Effect.fn("OrchestratorV2.getThreadSnapshotWindow")(
      function (threadId, options) {
        return projectionStore
          .getThreadSnapshotWindow(threadId, options)
          .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
      },
    ),
    getPullRequestSnapshot: Effect.fn("OrchestratorV2.getPullRequestSnapshot")(function (options) {
      return projectionStore
        .getPullRequestSnapshot(options)
        .pipe(Effect.mapError(shellProjectionError));
    }),
    getShellSnapshot: Effect.fn("OrchestratorV2.getShellSnapshot")(function (options) {
      return projectionStore.getShellSnapshot(options).pipe(Effect.mapError(shellProjectionError));
    }),
    getInactiveThreadStatuses: Effect.fn("OrchestratorV2.getInactiveThreadStatuses")(
      function (threadIds) {
        return projectionStore
          .getInactiveThreadStatuses(threadIds)
          .pipe(Effect.mapError(shellProjectionError));
      },
    ),
    listActiveSubagentThreadIds: Effect.fn("OrchestratorV2.listActiveSubagentThreadIds")(
      function () {
        return projectionStore
          .listActiveSubagentThreadIds()
          .pipe(Effect.mapError(shellProjectionError));
      },
    ),
    listActiveShellIndex: Effect.fn("OrchestratorV2.listActiveShellIndex")(function () {
      return projectionStore.listActiveShellIndex().pipe(Effect.mapError(shellProjectionError));
    }),
    listActiveThreads: Effect.fn("OrchestratorV2.listActiveThreads")(function (projectId) {
      return projectionStore
        .listActiveThreads(projectId)
        .pipe(Effect.mapError(shellProjectionError));
    }),
    listOlderSettledThreads: Effect.fn("OrchestratorV2.listOlderSettledThreads")(function (query) {
      return projectionStore
        .listOlderSettledThreads(query)
        .pipe(Effect.mapError(shellProjectionError));
    }),
    readShellSnapshot: Effect.fn("OrchestratorV2.readShellSnapshot")(function (options) {
      return projectionStore
        .readShellSnapshot(options)
        .pipe(
          Effect.mapError(shellProjectionError),
          Effect.map(Effect.mapError(shellProjectionError)),
        );
    }),
    getThreadShell: Effect.fn("OrchestratorV2.getThreadShell")(function (threadId) {
      return projectionStore
        .getThreadShell(threadId)
        .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
    }),
    getThreadEventSequence: Effect.fn("OrchestratorV2.getThreadEventSequence")(function (threadId) {
      return eventSink
        .latestSequence({ threadId })
        .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
    }),
    streamStoredEvents: eventSink.stream().pipe(
      Stream.mapError(
        (cause) =>
          new OrchestratorDomainEventStreamError({
            cause,
          }),
      ),
    ),
    streamRunLedgerChanges: eventSink.streamRunLedgerChanges,
    streamStoredEventsFrom: (input) =>
      eventSink.stream({ ...input, bounded: true }).pipe(
        Stream.mapError(
          (cause) =>
            new OrchestratorDomainEventStreamError({
              cause,
            }),
        ),
      ),
    streamDomainEvents: domainEventsFromLatest(),
    streamReactorEvents: domainEventsFromLatest,
  };
};
