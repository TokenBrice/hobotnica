import {
  isOrchestrationV2WorkActive,
  type ThreadId,
  type OrchestrationV2TurnItem,
  type ProviderThreadId,
  type ProviderTurnId,
} from "@hobotnica/contracts";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import type * as CommandOutputHub from "../CommandOutputHub.ts";
import type * as ProviderEventIngestor from "../ProviderEventIngestor.ts";
import type * as SubagentActivityHub from "../SubagentActivityHub.ts";
import * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import { makeProviderFailure } from "@hobotnica/provider-core/server/failure";
import type * as ProjectionStore from "../ProjectionStore.ts";
import { sessionKey, type LiveSessionEntry } from "./sessionTypes.ts";
import { logReleaseFailure, observeActivity, type makeSessionLifetime } from "./sessionLifetime.ts";
import type { makeSubscribers } from "./subscribers.ts";
import type { makeReleaseRecords } from "./releaseRecords.ts";

// Providers can announce a retry and never resume. Longer than any adapter's own stall handling.
const PROVIDER_RETRY_STALL_TIMEOUT = Duration.minutes(15);
type ProviderErrorItem = Extract<OrchestrationV2TurnItem, { readonly type: "error" }>;
type ProviderRetryItem = ProviderErrorItem & {
  readonly providerTurnId: ProviderTurnId;
  readonly providerThreadId: ProviderThreadId;
  readonly retry: NonNullable<ProviderErrorItem["retry"]>;
};
function sessionScopedArtifactThreadId(
  event: ProviderAdapter.ProviderAdapterV2Event,
): ThreadId | undefined {
  switch (event.type) {
    case "provider_thread.updated":
      return event.sessionScoped === true
        ? (event.providerThread.appThreadId ?? undefined)
        : undefined;
    case "runtime_request.updated":
      return event.runtimeRequest.providerTurnId === null ? event.threadId : undefined;
    case "node.updated":
      return event.node.runId === null && event.node.runtimeRequestId !== null
        ? event.node.threadId
        : undefined;
    case "turn_item.updated":
      if (event.turnItem.type === "command_execution")
        return event.sessionScoped === true ? event.turnItem.threadId : undefined;
      return event.turnItem.runId === null &&
        (event.turnItem.type === "approval_request" || event.turnItem.type === "user_input_request")
        ? event.turnItem.threadId
        : undefined;
    default:
      return undefined;
  }
}

export const makeSessionEventPump = ({
  commandOutput,
  subagentActivityHub,
  providerEventIngestor,
  projectionStore,
  layerScope,
  sessions,
  shutdownSignal,
  subscribers,
  records,
  lifetime,
}: {
  readonly commandOutput: CommandOutputHub.CommandOutputHub["Service"];
  readonly subagentActivityHub?: SubagentActivityHub.SubagentActivityHub["Service"] | undefined;
  readonly providerEventIngestor: ProviderEventIngestor.ProviderEventIngestorV2["Service"];
  readonly projectionStore: ProjectionStore.ProjectionStoreV2["Service"];
  readonly layerScope: Scope.Scope;
  readonly sessions: Ref.Ref<Map<string, LiveSessionEntry>>;
  readonly shutdownSignal: { readonly received: boolean };
  readonly subscribers: Pick<
    Effect.Success<typeof makeSubscribers>,
    "publishToSubscribers" | "publishFlushMarker"
  >;
  readonly records: Pick<
    ReturnType<typeof makeReleaseRecords>,
    "writeProviderSessionEvents" | "writeReleasedWorkNote"
  >;
  readonly lifetime: Pick<
    ReturnType<typeof makeSessionLifetime>,
    "releaseEntry" | "touchActivity" | "markIdle"
  >;
}) => {
  const { publishToSubscribers, publishFlushMarker } = subscribers;
  const { writeProviderSessionEvents, writeReleasedWorkNote } = records;
  const { releaseEntry, touchActivity, markIdle } = lifetime;

  const persistProviderSessionUpdate = Effect.fn(
    "ProviderSessionManager.persistProviderSessionUpdate",
  )(
    function* (
      entry: LiveSessionEntry,
      event: Extract<
        ProviderAdapter.ProviderAdapterV2Event,
        { readonly type: "provider_session.updated" }
      >,
    ) {
      const current = (yield* Ref.get(sessions)).get(sessionKey(entry.runtime.providerSessionId));
      if (current?.runtime !== entry.runtime) {
        return;
      }
      yield* writeProviderSessionEvents({
        runtime: entry.runtime,
        threadIds: current.attachedThreadIds,
        type: "provider-session.updated",
        payload: event.providerSession,
      });
    },
    (effect, entry, _event) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("orchestration-v2.driver-session.status-persist-failed", {
            providerSessionId: entry.runtime.providerSessionId,
            cause,
          }),
        ),
      ),
  );

  const makeRetryStallWatch = (entry: LiveSessionEntry) => {
    const stalledSession = Deferred.makeUnsafe<
      never,
      ProviderAdapter.ProviderAdapterEventStreamError
    >();
    const runningRetries = new Map<ProviderTurnId, ProviderRetryItem>();
    const stalledRetries = new Map<ProviderTurnId, ProviderRetryItem>();
    const stallTimers = new Map<ProviderTurnId, Fiber.Fiber<unknown, unknown>>();
    // Claude and Pi keep the retry row running while a recovered reply streams, so any
    // event on the retry's thread counts as the provider being alive.
    const activeSinceCheck = new Set<ProviderTurnId>();
    const noteThreadActivity = (event: ProviderAdapter.ProviderAdapterV2Event) => {
      if (runningRetries.size === 0) return;
      const threadId =
        event.type === "turn_item.updated"
          ? event.turnItem.threadId
          : event.type === "command_output.delta"
            ? event.threadId
            : event.type === "message.updated"
              ? event.message.threadId
              : event.type === "node.updated"
                ? event.node.threadId
                : event.type === "plan.updated"
                  ? event.plan.threadId
                  : undefined;
      if (threadId === undefined) return;
      for (const item of runningRetries.values()) {
        if (item.threadId === threadId) activeSinceCheck.add(item.providerTurnId);
      }
    };
    // Stops the stalled turn; its interrupted terminal is then reported as the retry's failure.
    const stopStalledRetry = Effect.fn("ProviderSessionManager.stopStalledRetry")(
      function* (item: ProviderRetryItem) {
        if (runningRetries.get(item.providerTurnId) !== item) return "obsolete" as const;
        // The terminal this stop causes must not interrupt the stop itself.
        stallTimers.delete(item.providerTurnId);
        const current = (yield* Ref.get(sessions)).get(sessionKey(entry.runtime.providerSessionId));
        if (current?.runtime !== entry.runtime) return "obsolete" as const;
        const { providerThread } = yield* projectionStore
          .getProviderControlContext(item.threadId, {
            providerThreadId: item.providerThreadId,
            providerTurnId: item.providerTurnId,
          })
          .pipe(Effect.timeout("15 seconds"));
        if (
          runningRetries.get(item.providerTurnId) !== item ||
          (yield* Ref.get(sessions)).get(sessionKey(entry.runtime.providerSessionId))?.runtime !==
            entry.runtime
        )
          return "obsolete" as const;
        if (providerThread === undefined) return "attempted" as const;
        stalledRetries.set(item.providerTurnId, item);
        yield* entry.exposedRuntime.interruptTurn({
          providerThread,
          providerTurnId: item.providerTurnId,
        });
        return "attempted" as const;
      },
      (effect, item) =>
        effect.pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.interrupt
              : Effect.logWarning("orchestration-v2.provider-retry-stall-stop-failed", {
                  providerSessionId: entry.runtime.providerSessionId,
                  providerTurnId: item.providerTurnId,
                  cause,
                }).pipe(Effect.as("attempted" as const)),
          ),
        ),
    );
    const stopStallTimer = (providerTurnId: ProviderTurnId) => {
      const fiber = stallTimers.get(providerTurnId);
      stallTimers.delete(providerTurnId);
      activeSinceCheck.delete(providerTurnId);
      return fiber === undefined ? Effect.void : Fiber.interrupt(fiber);
    };
    const trackProviderRetry = (
      event: ProviderAdapter.ProviderAdapterV2Event,
    ): {
      readonly event: ProviderAdapter.ProviderAdapterV2Event;
      readonly armed?: ProviderRetryItem;
      readonly settled?: ProviderTurnId;
    } => {
      noteThreadActivity(event);
      if (event.type === "turn_item.updated") {
        const item = event.turnItem;
        if (
          item.type !== "error" ||
          item.retry === undefined ||
          item.providerTurnId === null ||
          item.providerThreadId === null
        )
          return { event };
        const retryItem = {
          ...item,
          providerTurnId: item.providerTurnId,
          providerThreadId: item.providerThreadId,
          retry: item.retry,
        };
        if (item.status === "running") {
          stalledRetries.delete(retryItem.providerTurnId);
          runningRetries.set(retryItem.providerTurnId, retryItem);
          return { event, armed: retryItem };
        }
        // A stall marker is set only once the stop is sent, so only the terminal clears it.
        runningRetries.delete(retryItem.providerTurnId);
        return { event, settled: retryItem.providerTurnId };
      }
      if (event.type === "provider_turn.updated") {
        if (event.providerTurn.status === "running") return { event };
        runningRetries.delete(event.providerTurn.id);
        const settled = event.providerTurn.id;
        return stalledRetries.has(settled) &&
          (event.providerTurn.status === "interrupted" || event.providerTurn.status === "cancelled")
          ? {
              event: { ...event, providerTurn: { ...event.providerTurn, status: "failed" } },
              settled,
            }
          : { event, settled };
      }
      if (event.type !== "turn.terminal") return { event };
      runningRetries.delete(event.providerTurnId);
      const stalled = stalledRetries.get(event.providerTurnId);
      stalledRetries.delete(event.providerTurnId);
      const settled = event.providerTurnId;
      if (stalled === undefined || (event.status !== "interrupted" && event.status !== "cancelled"))
        return { event, settled };
      return {
        settled,
        event: {
          type: "turn.terminal",
          driver: event.driver,
          providerThreadId: event.providerThreadId,
          providerTurnId: event.providerTurnId,
          runOrdinal: event.runOrdinal,
          failureItemOrdinal: stalled.ordinal,
          failureItemId: stalled.id,
          status: "failed",
          failure: { ...stalled.failure, retryable: false },
          retry: stalled.retry,
          ...(stalled.startedAt === null ? {} : { retryStartedAt: stalled.startedAt }),
          threadDisposition: event.threadDisposition,
          ...(event.retainedRuntimeRequestIds === undefined
            ? {}
            : { retainedRuntimeRequestIds: event.retainedRuntimeRequestIds }),
        },
      };
    };
    return {
      failure: Deferred.await(stalledSession),
      noteActivity: noteThreadActivity,
      track: trackProviderRetry,
      // Runs for every provider event; spans would be per-event noise. Timers are children
      // of the pump fiber, so a released session takes them down.
      update: Effect.fnUntraced(function* (tracked: ReturnType<typeof trackProviderRetry>) {
        const item = tracked.armed;
        if (item === undefined) {
          if (tracked.settled !== undefined) yield* stopStallTimer(tracked.settled);
          return;
        }
        yield* stopStallTimer(item.providerTurnId);
        const window = Duration.sum(
          PROVIDER_RETRY_STALL_TIMEOUT,
          Duration.millis(item.retry.retryDelayMs ?? 0),
        );
        yield* Effect.gen(function* () {
          let attempts = 0;
          const self = yield* Effect.fiber;
          while (runningRetries.get(item.providerTurnId) === item) {
            stallTimers.set(item.providerTurnId, self);
            activeSinceCheck.delete(item.providerTurnId);
            // Allow late terminals from an unconfirmed Stop before retrying.
            yield* Effect.sleep(attempts === 0 ? window : Duration.minutes(1));
            if (runningRetries.get(item.providerTurnId) !== item) return;
            if (activeSinceCheck.has(item.providerTurnId)) {
              stalledRetries.delete(item.providerTurnId);
              attempts = 0;
              continue;
            }
            if (attempts >= 3) break;
            if ((yield* stopStalledRetry(item)) === "obsolete") return;
            attempts++;
          }
          if (
            runningRetries.get(item.providerTurnId) !== item ||
            (yield* Ref.get(sessions)).get(sessionKey(entry.runtime.providerSessionId))?.runtime !==
              entry.runtime
          ) {
            return;
          }
          yield* Deferred.fail(
            stalledSession,
            new ProviderAdapter.ProviderAdapterEventStreamError({
              driver: entry.runtime.driver,
              providerSessionId: entry.runtime.providerSessionId,
              raisedByT3: true,
              cause: "The provider did not respond to repeated attempts to stop a stalled retry.",
            }),
          );
        }).pipe(Effect.forkChild({ startImmediately: true }));
      }),
    };
  };

  const startEventPump = Effect.fn("ProviderSessionManager.startEventPump")((
    entry: LiveSessionEntry,
    sessionClosed: Deferred.Deferred<void>,
  ) => {
    let stoppedByProvider = false;
    let lastSessionStatus = entry.runtime.providerSession.status;
    const retryStalls = makeRetryStallWatch(entry);
    const apply = Effect.fn("ProviderSessionManager.applyEvent")((
      nativeEvent: ProviderAdapter.ProviderAdapterV2Event,
    ) => {
      if (shutdownSignal.received) return Effect.void;
      // Live output bypasses persistence and subscribers so floods cannot delay domain events,
      // while still tapping the throttled activity hub so streaming commands never read as silent.
      if (nativeEvent.type === "command_output.delta") {
        retryStalls.noteActivity(nativeEvent);
        return commandOutput.append(nativeEvent).pipe(
          Effect.andThen(
            subagentActivityHub === undefined
              ? Effect.void
              : subagentActivityHub
                  .ingestProviderEvent({
                    providerSessionId: entry.runtime.providerSessionId,
                    providerInstanceId: entry.runtime.providerSession.providerInstanceId,
                    threadId: nativeEvent.threadId,
                    event: nativeEvent,
                  })
                  .pipe(Effect.ignoreCause),
          ),
        );
      }
      if (nativeEvent.type === "output.flushed") {
        return publishFlushMarker(entry.eventSubscribers, nativeEvent);
      }
      // A query process can exit under a live session, after the run's last event.
      if (nativeEvent.type === "background_work.lost") {
        return writeReleasedWorkNote({
          threadId: nativeEvent.threadId,
          providerSessionId: entry.runtime.providerSessionId,
          providerThreadId: nativeEvent.providerThreadId,
          lostTasks: nativeEvent.tasks,
          lostItems: [],
        }).pipe(
          Effect.mapError(
            (cause) =>
              new ProviderAdapter.ProviderAdapterEventStreamError({
                driver: entry.runtime.driver,
                providerSessionId: entry.runtime.providerSessionId,
                raisedByT3: true,
                cause,
              }),
          ),
        );
      }
      const tracked = retryStalls.track(nativeEvent);
      const event = tracked.event;
      const armRetryStall = retryStalls.update(tracked);
      const releaseLiveOutput =
        event.type === "turn_item.updated" &&
        event.turnItem.type === "command_execution" &&
        !isOrchestrationV2WorkActive(event.turnItem.status)
          ? commandOutput.finish({
              threadId: event.turnItem.threadId,
              itemId: event.turnItem.id,
            })
          : Effect.void;
      // Metadata can change while idle without extending the runtime's lifetime.
      const metadataOnly =
        event.type === "provider_session.updated" &&
        event.providerSession.status === lastSessionStatus;
      if (event.type === "provider_session.updated") {
        lastSessionStatus = event.providerSession.status;
        if (lastSessionStatus === "stopped") stoppedByProvider = true;
      }
      return observeActivity(
        entry.runtime.providerSessionId,
        event.type === "turn.terminal"
          ? markIdle(
              entry.runtime.providerSessionId,
              event.providerThreadId,
              event.runOrdinal,
              entry.runtime,
            )
          : metadataOnly
            ? Effect.void
            : touchActivity(entry.runtime.providerSessionId, { providerActivity: true }),
      ).pipe(
        Effect.andThen(armRetryStall),
        Effect.andThen(
          event.type === "provider_session.updated"
            ? persistProviderSessionUpdate(entry, event)
            : Effect.void,
        ),
        Effect.andThen(
          Effect.gen(function* () {
            if (
              event.type === "provider_thread.updated" &&
              event.providerThread.status === "error"
            ) {
              const threadId = event.providerThread.appThreadId;
              yield* Ref.update(sessions, (sessions) => {
                const key = sessionKey(entry.runtime.providerSessionId);
                const latest = sessions.get(key);
                if (latest?.runtime !== entry.runtime || threadId === null) return sessions;
                const loadedProviderThreadKeyByThread = new Map(
                  latest.loadedProviderThreadKeyByThread,
                );
                loadedProviderThreadKeyByThread.delete(threadId);
                return new Map(sessions).set(key, {
                  ...latest,
                  loadedProviderThreadKeyByThread,
                });
              });
            }
            // Requests and recovered background commands can arrive before a run subscribes.
            const threadId = sessionScopedArtifactThreadId(event);
            if (threadId !== undefined) {
              yield* Effect.gen(function* () {
                const current = (yield* Ref.get(sessions)).get(
                  sessionKey(entry.runtime.providerSessionId),
                );
                if (
                  current?.runtime !== entry.runtime ||
                  ((event.type === "provider_thread.updated" ||
                    (event.type === "turn_item.updated" &&
                      event.turnItem.type === "command_execution")) &&
                    !current.attachedThreadIds.has(threadId))
                )
                  return;
                yield* providerEventIngestor
                  .ingestNormalized({
                    providerSessionId: entry.runtime.providerSessionId,
                    providerInstanceId: entry.runtime.instanceId,
                    threadId,
                    event,
                  })
                  .pipe(
                    Effect.mapError(
                      (cause) =>
                        new ProviderAdapter.ProviderAdapterEventStreamError({
                          driver: entry.runtime.driver,
                          providerSessionId: entry.runtime.providerSessionId,
                          raisedByT3: true,
                          cause,
                        }),
                    ),
                  );
              }).pipe(entry.requestEventPermit.withPermits(1));
              yield* releaseLiveOutput;
              return;
            }
            yield* publishToSubscribers(entry.eventSubscribers, { type: "event", event });
            yield* releaseLiveOutput;
          }),
        ),
      );
    });
    // Single interruptWhen: nested Channel.merge(..., haltStrategy: "either") in Effect 4 can drop/stall events on close.
    const run = entry.runtime.events.pipe(
      Stream.interruptWhen(Effect.raceFirst(Deferred.await(sessionClosed), retryStalls.failure)),
      Stream.runForEach(apply),
    );
    return run.pipe(
      Effect.exit,
      Effect.flatMap((exit) =>
        Effect.gen(function* () {
          if (shutdownSignal.received) return;
          const current = (yield* Ref.get(sessions)).get(
            sessionKey(entry.runtime.providerSessionId),
          );
          if (current?.runtime !== entry.runtime) {
            return;
          }
          if (Exit.isSuccess(exit) && stoppedByProvider) {
            yield* releaseEntry({
              providerSessionId: entry.runtime.providerSessionId,
              reason: "manual_shutdown",
              gracefulSubscribers: true,
            }).pipe(logReleaseFailure(entry.runtime.providerSessionId));
            return;
          }
          // Subscribers read an interrupt as server shutdown, so keep it for that.
          const cause =
            Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause)
              ? exit.cause
              : Cause.fail(
                  new ProviderAdapter.ProviderAdapterEventStreamError({
                    driver: entry.runtime.driver,
                    providerSessionId: entry.runtime.providerSessionId,
                    raisedByT3: true,
                    cause: "Provider event stream ended unexpectedly.",
                  }),
                );
          // lastError is the thread banner, so it gets the same bounded
          // message as a failed turn; the raw cause survives only in the log.
          yield* Effect.logWarning("orchestration-v2.provider-session-runtime-failed", {
            providerSessionId: entry.runtime.providerSessionId,
            cause,
          });
          yield* releaseEntry({
            providerSessionId: entry.runtime.providerSessionId,
            reason: "runtime_error",
            detail: makeProviderFailure({ cause }).message,
            eventStreamCause: cause,
          }).pipe(logReleaseFailure(entry.runtime.providerSessionId));
        }),
      ),
      Effect.forkIn(layerScope),
    );
  });

  return { startEventPump };
};
