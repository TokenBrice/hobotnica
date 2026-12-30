import {
  type ApplicationProjectEvent,
  type ApplicationStoredEvent,
  CommandId,
  OrchestrationV2DomainEvent,
  OrchestrationV2StoredEvent,
  ThreadId,
} from "@hobotnica/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";

export class EventStoreAppendEventsError extends Schema.TaggedError<EventStoreAppendEventsError>()(
  "EventStoreAppendEventsError",
  {
    eventCount: Schema.Number,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to append ${this.eventCount} agent orchestration event(s).`;
  }
}

export class EventStoreReadEventsError extends Schema.TaggedError<EventStoreReadEventsError>()(
  "EventStoreReadEventsError",
  {
    afterSequence: Schema.optional(Schema.Number),
    threadId: Schema.optional(ThreadId),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.threadId === undefined
      ? "Failed to read agent orchestration events."
      : `Failed to read agent orchestration events for thread ${this.threadId}.`;
  }
}

/** Catch-up from this cursor would skip events that retention pruned; resync from a snapshot. */
export class PrunedBoundaryCrossed extends Schema.TaggedError<PrunedBoundaryCrossed>()(
  "PrunedBoundaryCrossed",
  {
    afterSequence: Schema.Number,
    prunedThroughSequence: Schema.Number,
  },
) {
  override get message(): string {
    return `Events after ${this.afterSequence} were pruned through ${this.prunedThroughSequence}.`;
  }
}

export const EventStoreV2Error = Schema.Union([
  EventStoreAppendEventsError,
  EventStoreReadEventsError,
]);
export type EventStoreV2Error = typeof EventStoreV2Error.Type;

export interface EventStoreV2Shape {
  readonly append: (input: {
    readonly commandId?: CommandId;
    readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
  }) => Effect.Effect<ReadonlyArray<OrchestrationV2StoredEvent>, EventStoreV2Error>;
  readonly appendProjectEvent: (
    event: OrchestrationEventStore.UnsequencedProjectEvent,
  ) => Effect.Effect<ApplicationProjectEvent, EventStoreV2Error>;
  readonly read: (input?: {
    readonly afterSequence?: number;
    readonly throughSequence?: number;
    readonly threadId?: ThreadId;
    readonly eventType?: OrchestrationV2DomainEvent["type"];
    readonly limit?: number;
  }) => Stream.Stream<OrchestrationV2StoredEvent, EventStoreV2Error>;
  readonly readByCommandId: (input: {
    readonly commandId: CommandId;
  }) => Stream.Stream<OrchestrationV2StoredEvent, EventStoreV2Error>;
  readonly latestSequence: (input?: {
    readonly threadId?: ThreadId;
  }) => Effect.Effect<number, EventStoreV2Error>;
  readonly latestApplicationSequence: Effect.Effect<number, EventStoreV2Error>;
  readonly prunedThroughSequence: Effect.Effect<number, EventStoreV2Error>;
  readonly publishCommitted: (events: ReadonlyArray<ApplicationStoredEvent>) => Effect.Effect<void>;
}

export class EventStoreV2 extends Context.Service<EventStoreV2, EventStoreV2Shape>()(
  "hobotnica/orchestration-v2/EventStore/EventStoreV2",
) {}

/**
 * Set for a stream whose reader can resync from a snapshot: its catch-up then fails with
 * `PrunedBoundaryCrossed` instead of skipping pruned events. Other readers keep the partial replay.
 */
export const FailOnPrunedCatchUp = Context.Reference<boolean>(
  "hobotnica/orchestration-v2/EventStore/FailOnPrunedCatchUp",
  { defaultValue: () => false },
);

/**
 * Reads one catch-up page, failing when its range may have lost events to retention. Pruning
 * publishes its boundary before it deletes, so reading the boundary after the page cannot miss a
 * deletion the page observed. Call it only for a cursor below the stream's head: a cursor at the
 * head missed nothing, even below the boundary.
 */
export const readUnprunedPage = <A, E, R, E2, R2>(input: {
  readonly afterSequence: number;
  readonly page: Effect.Effect<A, E, R>;
  readonly prunedThroughSequence: Effect.Effect<number, E2, R2>;
}): Effect.Effect<A, E | E2 | PrunedBoundaryCrossed, R | R2> =>
  Effect.tap(input.page, () =>
    Effect.flatMap(input.prunedThroughSequence, (prunedThroughSequence) =>
      input.afterSequence < prunedThroughSequence
        ? Effect.fail(
            new PrunedBoundaryCrossed({
              afterSequence: input.afterSequence,
              prunedThroughSequence,
            }),
          )
        : Effect.void,
    ),
  );

const layerBase: Layer.Layer<EventStoreV2, never, OrchestrationEventStore.OrchestrationEventStore> =
  Layer.effect(
    EventStoreV2,
    Effect.gen(function* () {
      const applicationEvents = yield* OrchestrationEventStore.OrchestrationEventStore;

      const read: EventStoreV2Shape["read"] = (input) =>
        applicationEvents
          .readAgentEvents({
            ...(input?.afterSequence === undefined ? {} : { afterSequence: input.afterSequence }),
            ...(input?.throughSequence === undefined
              ? {}
              : { throughSequence: input.throughSequence }),
            ...(input?.threadId === undefined ? {} : { threadId: input.threadId }),
            ...(input?.eventType === undefined ? {} : { eventType: input.eventType }),
            ...(input?.limit === undefined ? {} : { limit: input.limit }),
          })
          .pipe(
            Stream.mapError(
              (cause) =>
                new EventStoreReadEventsError({
                  ...(input?.afterSequence === undefined
                    ? {}
                    : { afterSequence: input.afterSequence }),
                  ...(input?.threadId === undefined ? {} : { threadId: input.threadId }),
                  cause,
                }),
            ),
          );

      return EventStoreV2.of({
        append: Effect.fn("EventStoreV2.append")(function (input) {
          return applicationEvents.appendAgentEvents(input).pipe(
            Effect.mapError(
              (cause) =>
                new EventStoreAppendEventsError({
                  eventCount: input.events.length,
                  cause,
                }),
            ),
          );
        }),
        appendProjectEvent: Effect.fn("EventStoreV2.appendProjectEvent")(function (event) {
          return applicationEvents
            .appendProjectEvent(event)
            .pipe(
              Effect.mapError((cause) => new EventStoreAppendEventsError({ eventCount: 1, cause })),
            );
        }),
        read,
        readByCommandId: ({ commandId }) =>
          applicationEvents
            .readAgentEvents({ commandId })
            .pipe(Stream.mapError((cause) => new EventStoreReadEventsError({ cause }))),
        latestSequence: Effect.fn("EventStoreV2.latestSequence")(function (input) {
          return applicationEvents.latestAgentSequence(input?.threadId).pipe(
            Effect.mapError(
              (cause) =>
                new EventStoreReadEventsError({
                  ...(input?.threadId === undefined ? {} : { threadId: input.threadId }),
                  cause,
                }),
            ),
          );
        }),
        latestApplicationSequence: applicationEvents.latestApplicationSequence.pipe(
          Effect.mapError((cause) => new EventStoreReadEventsError({ cause })),
        ),
        prunedThroughSequence: applicationEvents.prunedThroughSequence.pipe(
          Effect.mapError((cause) => new EventStoreReadEventsError({ cause })),
        ),
        publishCommitted: applicationEvents.publishCommitted,
      });
    }),
  );

export const layerFromOrchestrationEventStore = layerBase;
