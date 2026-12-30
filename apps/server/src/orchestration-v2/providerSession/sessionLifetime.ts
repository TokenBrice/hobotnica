import type {
  OrchestrationV2ProviderThread,
  ProviderSessionId,
  ThreadId,
  ProviderThreadId,
} from "@hobotnica/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import { providerSessionsTotal, withMetrics } from "../../observability/Metrics.ts";
import type * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import type * as ProjectionStore from "../ProjectionStore.ts";
import { runContinuationParentId } from "../CommandPolicy.ts";
import { resolveOwningDelegatedTask } from "../orchestrator/helpers.ts";
import {
  isLoadKeyFor,
  sessionKey,
  threadAttachmentKey,
  ProviderSessionActivityError,
  ProviderSessionReleaseError,
  type IdleThreadUnload,
  type LiveSessionEntry,
  type ProviderSessionManagerV2LayerOptions,
  type ProviderSessionReleaseReason,
  type ProviderSessionManagerV2Shape,
} from "./sessionTypes.ts";
import type { makeMcpCredentials } from "./mcpCredentials.ts";
import type { makeSubscribers } from "./subscribers.ts";
import type { makeReleaseRecords } from "./releaseRecords.ts";
import type * as KeyedLock from "../../lib/KeyedLock.ts";

const DEFAULT_IDLE_TIMEOUT_MS = 2 * 60 * 1000;
// Without native resume, a released session comes back as a summary of the thread, so it stays longer.
const NO_NATIVE_RESUME_IDLE_TIMEOUT_MS = 30 * 60 * 1000;
const DEFAULT_MAX_IDLE_PIN_MS = 4 * 60 * 60 * 1000;
const RELEASE_SCOPE_CLOSE_TIMEOUT_MS = 30 * 1000;
const OUTPUT_FLUSH_TIMEOUT_MS = 2 * 1000;

const busyTurnPrefix = (providerThreadId: ProviderThreadId) => `${providerThreadId}#`;
export const busyTurnKey = (providerThreadId: ProviderThreadId, runOrdinal: number) =>
  `${busyTurnPrefix(providerThreadId)}${runOrdinal}`;
interface OwnBusyTurns {
  readonly providerThreadIds: ReadonlyArray<ProviderThreadId>;
  readonly throughRunOrdinal: number;
}
const isOwnBusyTurn = (turnKey: string, own: OwnBusyTurns) =>
  own.providerThreadIds.some((id) => {
    const prefix = busyTurnPrefix(id);
    return (
      turnKey.startsWith(prefix) && Number(turnKey.slice(prefix.length)) <= own.throughRunOrdinal
    );
  });
export const UNLOAD_THREAD_TIMEOUT_MS = 10 * 1000;

export const cancelIdleFiber = (fiber: Fiber.Fiber<void, never> | null) =>
  fiber === null ? Effect.void : Fiber.interrupt(fiber).pipe(Effect.ignore);

export const logReleaseFailure =
  (providerSessionId: ProviderSessionId) =>
  <E, R>(release: Effect.Effect<void, E, R>) =>
    release.pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("orchestration-v2.provider-session-release-failed", {
          providerSessionId,
          cause,
        }),
      ),
    );

export const withActivityError = <A, E, R>(
  providerSessionId: ProviderSessionId,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, ProviderSessionActivityError, R> =>
  effect.pipe(
    Effect.catchCause((cause) =>
      Effect.fail(
        new ProviderSessionActivityError({
          providerSessionId,
          cause,
        }),
      ),
    ),
  );

export const observeActivity = (
  providerSessionId: ProviderSessionId,
  activity: Effect.Effect<void, ProviderSessionActivityError>,
) =>
  activity.pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("orchestration-v2.driver-session.activity-failed", {
        providerSessionId,
        cause,
      }),
    ),
  );

export const makeSessionLifetime = ({
  options,
  projectionStore,
  sessions,
  layerScope,
  threadAttachment,
  credentials,
  subscribers,
  records,
}: {
  readonly options: ProviderSessionManagerV2LayerOptions;
  readonly projectionStore: ProjectionStore.ProjectionStoreV2["Service"];
  readonly sessions: Ref.Ref<Map<string, LiveSessionEntry>>;
  readonly layerScope: Scope.Scope;
  readonly threadAttachment: KeyedLock.KeyedLock<string>;
  readonly credentials: Pick<
    Effect.Success<ReturnType<typeof makeMcpCredentials>>,
    "isMcpCredentialReserved" | "clearMcpSession"
  >;
  readonly subscribers: Pick<
    Effect.Success<typeof makeSubscribers>,
    "failSubscribers" | "interruptSubscribers" | "endSubscribers"
  >;
  readonly records: Pick<
    ReturnType<typeof makeReleaseRecords>,
    | "readReleasedProviderThreads"
    | "writeReleasedToolCallEvents"
    | "writeReleasedSubagentEvents"
    | "writeReleaseRecords"
    | "retryReleaseRecords"
  >;
}) => {
  const { isMcpCredentialReserved, clearMcpSession } = credentials;
  const { failSubscribers, interruptSubscribers, endSubscribers } = subscribers;
  const {
    readReleasedProviderThreads,
    writeReleasedToolCallEvents,
    writeReleasedSubagentEvents,
    writeReleaseRecords,
    retryReleaseRecords,
  } = records;

  const idleTimeoutFor = (runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime) =>
    Math.max(
      1,
      options.idleTimeoutMs ??
        (runtime.providerSession.capabilities.turns.supportsNativeResume === true
          ? DEFAULT_IDLE_TIMEOUT_MS
          : NO_NATIVE_RESUME_IDLE_TIMEOUT_MS),
    );
  const attaching = new WeakMap<LiveSessionEntry["runtime"], number>();
  const maxIdlePinMs = Math.max(0, options.maxIdlePinMs ?? DEFAULT_MAX_IDLE_PIN_MS);

  // A request the event pump is persisting for this runtime lands before
  // the cutoff, and once the entry is gone the pump persists no more for
  // it.
  const removeLiveEntry = Effect.fn("ProviderSessionManager.removeLiveEntry")(function* (input: {
    readonly providerSessionId: ProviderSessionId;
    readonly onlyIfIdleGeneration?: number;
    readonly keepIfBusyOtherThan?: OwnBusyTurns;
    readonly keepIf?: Effect.Effect<boolean>;
  }): Effect.fn.Return<readonly [Option.Option<LiveSessionEntry>, DateTime.Utc]> {
    const key = sessionKey(input.providerSessionId);
    const candidate = (yield* Ref.get(sessions)).get(key);
    if (candidate === undefined) {
      return [Option.none<LiveSessionEntry>(), yield* DateTime.now] as const;
    }
    const remove = (keepRequested: boolean) =>
      Effect.uninterruptible(
        Effect.zip(
          Ref.modify(sessions, (current) => {
            const existing = current.get(key);
            if (existing !== candidate) {
              return [existing === undefined ? "gone" : "changed", current] as const;
            }
            if (
              input.onlyIfIdleGeneration !== undefined &&
              (existing.busyTurns.size > 0 ||
                attaching.has(existing.runtime) ||
                existing.idleGeneration !== input.onlyIfIdleGeneration)
            ) {
              return ["kept", current] as const;
            }
            const own = input.keepIfBusyOtherThan;
            if (
              keepRequested ||
              (own !== undefined &&
                [...existing.busyTurns].some((turnKey) => !isOwnBusyTurn(turnKey, own)))
            ) {
              if (own === undefined) return ["kept", current] as const;
              // The caller settled its own turns; one whose end never arrives must not keep
              // the session from going idle once the turn it was kept for ends.
              const kept = new Map(current);
              kept.set(key, {
                ...existing,
                busyTurns: new Set(
                  [...existing.busyTurns].filter((turnKey) => !isOwnBusyTurn(turnKey, own)),
                ),
              });
              return ["kept", kept] as const;
            }
            const updated = new Map(current);
            updated.delete(key);
            return ["removed", updated] as const;
          }),
          DateTime.now,
        ),
      );
    const [outcome, releasedAt] = yield* (input.keepIf ?? Effect.succeed(false)).pipe(
      Effect.flatMap(remove),
      candidate.requestEventPermit.withPermits(1),
    );
    if (outcome === "changed") return yield* removeLiveEntry(input);
    return [
      outcome === "removed" ? Option.some(candidate) : Option.none<LiveSessionEntry>(),
      releasedAt,
    ] as const;
  });

  // Scope close can wedge on a misbehaving adapter finalizer (e.g. a
  // provider process that never yields its message stream).
  const closeScopeWithin = Effect.fn("ProviderSessionManager.closeScopeWithin")(function* (
    scope: Scope.Closeable,
    annotations: { readonly providerSessionId?: ProviderSessionId; readonly reason: string },
  ) {
    const closeFiber = yield* Scope.close(scope, Exit.void).pipe(
      Effect.exit,
      Effect.forkDetach({ startImmediately: true }),
    );
    const closeExit = yield* Fiber.join(closeFiber).pipe(
      Effect.timeoutOption(RELEASE_SCOPE_CLOSE_TIMEOUT_MS),
    );
    if (Option.isNone(closeExit)) {
      yield* Effect.logWarning("orchestration-v2.provider-session-scope-close-timeout", {
        ...annotations,
        timeoutMs: RELEASE_SCOPE_CLOSE_TIMEOUT_MS,
      });
      yield* Fiber.join(closeFiber).pipe(
        Effect.flatMap((exit) =>
          Exit.isFailure(exit)
            ? Effect.logWarning("orchestration-v2.provider-session-scope-close-failed", {
                ...annotations,
                cause: exit.cause,
              })
            : Effect.logInfo(
                "orchestration-v2.provider-session-scope-close-completed-late",
                annotations,
              ),
        ),
        Effect.forkDetach,
      );
    }
    return closeExit;
  });

  // Runs before stored rows are settled and subscribers removed. A stuck adapter or consumer only
  // costs the time bound.
  const flushEntryOutput = Effect.fn("ProviderSessionManager.flushEntryOutput")(function* (
    entry: LiveSessionEntry,
  ) {
    const { flushOutput, driver, providerSessionId } = entry.runtime;
    if (flushOutput === undefined || (yield* Ref.get(entry.eventSubscribers)).size === 0) return;
    const stored = yield* Deferred.make<void>();
    const flushing = yield* flushOutput({
      type: "output.flushed",
      driver,
      acknowledge: Effect.asVoid(Deferred.succeed(stored, undefined)),
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("orchestration-v2.provider-output-flush-failed", {
          providerSessionId,
          cause,
        }).pipe(Effect.andThen(Deferred.succeed(stored, undefined))),
      ),
      Effect.forkDetach({ startImmediately: true }),
    );
    const outcome = yield* Deferred.await(stored).pipe(
      Effect.timeoutOption(OUTPUT_FLUSH_TIMEOUT_MS),
    );
    if (Option.isSome(outcome)) return;
    yield* Effect.logWarning("orchestration-v2.provider-output-flush-timeout", {
      providerSessionId,
      timeoutMs: OUTPUT_FLUSH_TIMEOUT_MS,
    });
    yield* Fiber.interrupt(flushing).pipe(Effect.forkDetach);
  });

  const flushOutput: ProviderSessionManagerV2Shape["flushOutput"] = Effect.fn(
    "ProviderSessionManager.flushOutput",
  )(function* (providerSessionId) {
    const entry = (yield* Ref.get(sessions)).get(sessionKey(providerSessionId));
    if (entry !== undefined) yield* flushEntryOutput(entry);
  });

  const revokeMcpCredentials = (entry: LiveSessionEntry) =>
    // Revoke recorded credentials after process death, except those held by live replacements.
    Ref.get(sessions).pipe(
      Effect.flatMap((current) =>
        Effect.forEach(
          entry.mcpCredentialIdByThread,
          ([threadId, mcpCredentialId]) => {
            // Only holders of this credential may prevent its revocation; stale credentials must not leak it.
            const heldElsewhere =
              isMcpCredentialReserved(threadId, mcpCredentialId) ||
              Array.from(current.values()).some(
                (other) =>
                  other !== entry &&
                  (other.attachedThreadIds.has(threadId) ||
                    other.mcpCredentialIdByThread.get(threadId) === mcpCredentialId),
              );
            return heldElsewhere ? Effect.void : clearMcpSession(threadId, mcpCredentialId);
          },
          { discard: true },
        ),
      ),
    );

  const releaseEntry = (input: {
    readonly providerSessionId: ProviderSessionId;
    readonly reason: ProviderSessionReleaseReason;
    readonly detail?: string;
    readonly detachedThreadId?: ThreadId;
    readonly cancelIdleFiber?: boolean;
    readonly onlyIfIdleGeneration?: number;
    readonly keepIfBusyOtherThan?: OwnBusyTurns;
    readonly keepIf?: Effect.Effect<boolean>;
    readonly gracefulSubscribers?: boolean;
    readonly eventStreamCause?: Cause.Cause<ProviderAdapter.ProviderAdapterV2Error>;
  }) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const callerFiber = yield* Effect.fiber;
        const [entryOption, releasedAt] = yield* restore(removeLiveEntry(input));
        if (Option.isNone(entryOption)) return;
        const entry = entryOption.value;
        // Once removed from `sessions`, teardown must finish even if the caller is interrupted so
        // the runtime scope, idle unload timers, subscribers, and release records cannot leak.
        let callerWaiting = true;
        const teardownFiber = yield* Effect.interruptible(
          Effect.gen(function* () {
            const detachedThread =
              input.detachedThreadId === undefined
                ? {}
                : { detachedThreadId: input.detachedThreadId };
            if (input.cancelIdleFiber !== false) {
              yield* cancelIdleFiber(entry.idleFiber);
            }
            yield* Effect.forEach(
              entry.idleThreadUnloads?.values() ?? [],
              (pending) =>
                pending.fiber === null || pending.fiber === callerFiber
                  ? Effect.void
                  : cancelIdleFiber(pending.fiber),
              { discard: true },
            );
            const readExit = yield* Effect.exit(
              readReleasedProviderThreads({
                entry,
                reason: input.reason,
                ...detachedThread,
              }),
            );
            const releasedProviderThreads = Exit.isSuccess(readExit) ? readExit.value : [];
            // Without a live pump the marker never arrives. After `keepIfBusyOtherThan` settled
            // its own turns, flushed rows would reopen them, so that caller flushes first.
            if (
              input.reason !== "server_shutdown" &&
              input.gracefulSubscribers !== true &&
              input.eventStreamCause === undefined &&
              input.keepIfBusyOtherThan === undefined
            ) {
              yield* flushEntryOutput(entry);
            }
            // Queued events can persist tool calls after the release-time scan.
            const afterDrain = Effect.forEach(
              releasedProviderThreads,
              (thread) =>
                writeReleasedToolCallEvents(thread, releasedAt).pipe(
                  Effect.andThen(writeReleasedSubagentEvents(thread, releasedAt)),
                ),
              { discard: true },
            ).pipe(logReleaseFailure(input.providerSessionId));
            if (input.gracefulSubscribers === true) {
              yield* endSubscribers(entry, afterDrain);
            } else if (input.reason === "server_shutdown") {
              yield* interruptSubscribers(entry);
            } else {
              yield* failSubscribers(
                entry,
                input.detail ?? `Provider session released: ${input.reason}.`,
                afterDrain,
                input.eventStreamCause,
                input.detachedThreadId,
              );
            }
            const closeExit = yield* closeScopeWithin(entry.scope, {
              providerSessionId: input.providerSessionId,
              reason: input.reason,
            });
            const records = {
              entry,
              reason: input.reason,
              ...(input.detail === undefined ? {} : { detail: input.detail }),
              releasedProviderThreads,
              releasedAt,
              ...detachedThread,
            };
            const recorded = yield* Effect.exit(writeReleaseRecords(records));
            if (Exit.isFailure(recorded)) {
              yield* retryReleaseRecords(records);
              return yield* recorded;
            }
            if (Exit.isFailure(readExit)) {
              return yield* Effect.failCause(readExit.cause);
            }
            if (Option.isSome(closeExit) && Exit.isFailure(closeExit.value)) {
              return yield* Effect.failCause(closeExit.value.cause);
            }
          }).pipe(
            withMetrics({
              counter: providerSessionsTotal,
              attributes: {
                provider: entry.runtime.driver,
                operation: "release",
                reason: input.reason,
              },
            }),
            Effect.ensuring(revokeMcpCredentials(entry)),
            Effect.exit,
            Effect.tap((exit) =>
              !callerWaiting && Exit.isFailure(exit)
                ? Effect.logWarning("orchestration-v2.provider-session-release-failed", {
                    providerSessionId: input.providerSessionId,
                    cause: exit.cause,
                  })
                : Effect.void,
            ),
          ),
        ).pipe(Effect.forkDetach({ startImmediately: true }));
        const teardownExit = yield* restore(Fiber.join(teardownFiber)).pipe(
          Effect.onInterrupt(() =>
            Effect.sync(() => {
              callerWaiting = false;
            }),
          ),
        );
        if (Exit.isFailure(teardownExit)) {
          return yield* Effect.failCause(teardownExit.cause);
        }
      }),
    ).pipe(
      Effect.catchCause((cause) =>
        Effect.fail(
          new ProviderSessionReleaseError({
            providerSessionId: input.providerSessionId,
            reason: input.reason,
            cause,
          }),
        ),
      ),
    );

  const releaseIfStillIdle = Effect.fn("ProviderSessionManager.releaseIfStillIdle")(
    function* (input: {
      readonly providerSessionId: ProviderSessionId;
      readonly generation: number;
    }): Effect.fn.Return<void> {
      const current = yield* Ref.get(sessions);
      const key = sessionKey(input.providerSessionId);
      const entry = current.get(key);
      if (
        entry === undefined ||
        entry.busyTurns.size > 0 ||
        entry.idleGeneration !== input.generation
      ) {
        return;
      }
      // Capture runtime identity before yielding; replacements can reuse the session id.
      const probedRuntime = entry.runtime;
      const hasPendingRuntimeWork =
        probedRuntime.hasPendingBackgroundWork === undefined
          ? false
          : yield* probedRuntime.hasPendingBackgroundWork.pipe(
              Effect.catchCause(() => Effect.succeed(false)),
            );
      const hasPendingWork =
        hasPendingRuntimeWork ||
        // Closing now would skip the archive of a child whose parent has not taken its result.
        Option.isSome(
          yield* Effect.findFirst(entry.idleThreadUnloads.values(), ({ threadId }) =>
            delegatedChildArchive(threadId).pipe(
              Effect.map((child) => child === "awaiting_delivery"),
            ),
          ),
        );
      if (hasPendingWork) {
        const now = yield* Clock.currentTimeMillis;
        const pinnedSinceMs = entry.pinnedSinceMs ?? now;
        // Closing the process would kill work that ends with it, so only cap pins it would survive.
        const processBound =
          hasPendingRuntimeWork && probedRuntime.backgroundTasksEndWithProcess === true;
        if (processBound || now - pinnedSinceMs < maxIdlePinMs) {
          const shouldContinuePin = yield* Ref.modify(sessions, (latest) => {
            const latestEntry = latest.get(key);
            if (
              latestEntry === undefined ||
              latestEntry.busyTurns.size > 0 ||
              latestEntry.idleGeneration !== input.generation ||
              latestEntry.runtime !== probedRuntime
            ) {
              return [false, latest] as const;
            }
            const updated = new Map(latest);
            updated.set(key, { ...latestEntry, pinnedSinceMs });
            return [true, updated] as const;
          });
          if (!shouldContinuePin) {
            return;
          }
          yield* Effect.logInfo("orchestration-v2.driver-session.idle-release-deferred", {
            providerSessionId: input.providerSessionId,
            pinnedForMs: now - pinnedSinceMs,
          });
          // Recheck on this fiber; scheduleIdleReleaseInternal would interrupt it and self-deadlock.
          yield* Effect.sleep(Duration.millis(idleTimeoutFor(probedRuntime)));
          return yield* releaseIfStillIdle(input);
        }
        yield* Effect.logWarning("orchestration-v2.driver-session.idle-release-pin-expired", {
          providerSessionId: input.providerSessionId,
          pinnedForMs: now - pinnedSinceMs,
        });
      }
      // Closing skips the threads' own idle unloads, so archive delivered children first.
      yield* Effect.forEach(
        entry.idleThreadUnloads,
        ([providerThreadId, pending]) =>
          unloadIdleThread({
            providerSessionId: input.providerSessionId,
            threadId: pending.threadId,
            providerThreadId,
            generation: pending.generation,
            runtime: probedRuntime,
            archiveOnly: true,
          }),
        { discard: true },
      );
      // Adapter probes yield; guard busyTurns and idleGeneration atomically when removing the entry.
      yield* releaseEntry({
        providerSessionId: input.providerSessionId,
        reason: "idle_timeout",
        cancelIdleFiber: false,
        onlyIfIdleGeneration: input.generation,
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("orchestration-v2.driver-session.idle-release-failed", {
            providerSessionId: input.providerSessionId,
            cause,
          }),
        ),
      );
    },
  );

  // Provider activity restarts the pin budget, so background work that keeps
  // reporting progress is never cut off; only work that outlives the process
  // and went silent for maxIdlePinMs is released. Progress events can be
  // frequent, so keep this untraced.
  const scheduleIdleReleaseInternal = Effect.fnUntraced(function* (
    providerSessionId: ProviderSessionId,
    options?: {
      readonly providerActivity?: boolean;
      readonly runtime?: LiveSessionEntry["runtime"];
    },
  ) {
    const key = sessionKey(providerSessionId);
    const current = yield* Ref.get(sessions);
    const entry = current.get(key);
    if (
      entry === undefined ||
      entry.busyTurns.size > 0 ||
      attaching.has(entry.runtime) ||
      (options?.runtime !== undefined && options.runtime !== entry.runtime)
    ) {
      return;
    }

    yield* cancelIdleFiber(entry.idleFiber);
    const generation = entry.idleGeneration + 1;
    const idleFiber = yield* Effect.sleep(Duration.millis(idleTimeoutFor(entry.runtime))).pipe(
      Effect.andThen(releaseIfStillIdle({ providerSessionId, generation })),
      Effect.forkIn(layerScope),
    );
    const registered = yield* Ref.modify(sessions, (latest) => {
      const latestEntry = latest.get(key);
      if (
        latestEntry?.runtime !== entry.runtime ||
        latestEntry.idleGeneration !== entry.idleGeneration ||
        latestEntry.busyTurns.size > 0 ||
        attaching.has(entry.runtime)
      ) {
        return [false, latest] as const;
      }
      const updated = new Map(latest);
      updated.set(key, {
        ...latestEntry,
        idleGeneration: generation,
        idleFiber,
        ...(options?.providerActivity === true ? { pinnedSinceMs: null } : {}),
      });
      return [true, updated] as const;
    });
    if (!registered) yield* cancelIdleFiber(idleFiber);
  });

  // Sibling activity can restart the timer while an attachment is still being persisted.
  // The last attachment to finish (or roll back) restores idle release for this runtime only.
  const holdForAttachment = (runtime: LiveSessionEntry["runtime"]) => {
    attaching.set(runtime, (attaching.get(runtime) ?? 0) + 1);
    return Effect.suspend(() => {
      const remaining = (attaching.get(runtime) ?? 1) - 1;
      if (remaining > 0) {
        attaching.set(runtime, remaining);
        return Effect.void;
      }
      attaching.delete(runtime);
      return scheduleIdleReleaseInternal(runtime.providerSessionId, { runtime });
    });
  };

  const scheduleIdleRelease = (providerSessionId: ProviderSessionId) =>
    withActivityError(providerSessionId, scheduleIdleReleaseInternal(providerSessionId));

  const touchActivity = (
    providerSessionId: ProviderSessionId,
    options?: { readonly providerActivity?: boolean },
  ) =>
    withActivityError(providerSessionId, scheduleIdleReleaseInternal(providerSessionId, options));

  // Marks only the entry this runtime belongs to: a released or replaced session must not
  // gain a busy turn that never ends. Succeeds with whether the turn was marked.
  const markBusy = (
    providerSessionId: ProviderSessionId,
    turnKey: string,
    runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime,
  ) =>
    withActivityError(
      providerSessionId,
      Effect.gen(function* () {
        const key = sessionKey(providerSessionId);
        const marked = yield* Ref.modify(sessions, (current) => {
          const entry = current.get(key);
          if (entry === undefined || entry.runtime !== runtime) {
            return [undefined, current] as const;
          }
          const updated = new Map(current);
          updated.set(key, {
            ...entry,
            busyTurns: new Set(entry.busyTurns).add(turnKey),
            idleFiber: null,
            pinnedSinceMs: null,
          });
          return [{ idleFiber: entry.idleFiber }, updated] as const;
        });
        if (marked === undefined) return false;
        yield* cancelIdleFiber(marked.idleFiber);
        return true;
      }),
    );

  const markIdle = (
    providerSessionId: ProviderSessionId,
    providerThreadId: ProviderThreadId,
    runOrdinal: number,
    runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime,
  ) =>
    withActivityError(
      providerSessionId,
      Effect.gen(function* () {
        const key = sessionKey(providerSessionId);
        const matched = yield* Ref.modify(sessions, (current) => {
          const entry = current.get(key);
          if (entry?.runtime !== runtime) {
            return [false, current] as const;
          }
          const busyTurns = new Set(entry.busyTurns);
          busyTurns.delete(busyTurnKey(providerThreadId, runOrdinal));
          const updated = new Map(current);
          updated.set(key, {
            ...entry,
            busyTurns,
          });
          return [true, updated] as const;
        });
        if (!matched) return;
        yield* scheduleIdleReleaseInternal(providerSessionId, { runtime });
        yield* scheduleThreadUnload(providerSessionId, providerThreadId, runtime);
      }),
    );

  const hasBusyTurn = (entry: LiveSessionEntry, providerThreadId: ProviderThreadId) => {
    const prefix = busyTurnPrefix(providerThreadId);
    for (const turnKey of entry.busyTurns) {
      if (turnKey.startsWith(prefix)) return true;
    }
    return false;
  };

  const updateIdleThreadUnload = (
    providerSessionId: ProviderSessionId,
    providerThreadId: ProviderThreadId,
    update: (current: IdleThreadUnload | undefined) => IdleThreadUnload | undefined,
    expectedRuntime?: LiveSessionEntry["runtime"],
  ) =>
    Ref.modify(sessions, (current) => {
      const key = sessionKey(providerSessionId);
      const entry = current.get(key);
      if (
        entry === undefined ||
        (expectedRuntime !== undefined && entry.runtime !== expectedRuntime)
      ) {
        return [undefined, current] as const;
      }
      const previous = entry.idleThreadUnloads.get(providerThreadId);
      const next = update(previous);
      const idleThreadUnloads = new Map(entry.idleThreadUnloads);
      if (next === undefined) idleThreadUnloads.delete(providerThreadId);
      else idleThreadUnloads.set(providerThreadId, next);
      const updated = new Map(current);
      updated.set(key, { ...entry, idleThreadUnloads });
      return [previous, updated] as const;
    });

  /**
   * Called before the thread is resumed or given a turn, so an unload
   * cannot land between a resume that found the thread loaded and the turn
   * that relies on it.
   */
  const holdThreadLoaded = Effect.fn("ProviderSessionManager.holdThreadLoaded")(function* (input: {
    readonly providerSessionId: ProviderSessionId;
    readonly threadId: ThreadId;
    readonly providerThread: OrchestrationV2ProviderThread;
  }) {
    const entry = (yield* Ref.get(sessions)).get(sessionKey(input.providerSessionId));
    if (
      entry === undefined ||
      !entry.supportsMultipleProviderThreads ||
      entry.exposedRuntime.unloadThread === undefined ||
      input.providerThread.nativeThreadRef === null
    ) {
      return;
    }
    const previous = yield* updateIdleThreadUnload(
      input.providerSessionId,
      input.providerThread.id,
      (current) => ({
        threadId: input.threadId,
        providerThread: input.providerThread,
        generation: (current?.generation ?? 0) + 1,
        fiber: null,
      }),
    );
    yield* cancelIdleFiber(previous?.fiber ?? null);
  });

  const scheduleThreadUnload = Effect.fn("ProviderSessionManager.scheduleThreadUnload")(function* (
    providerSessionId: ProviderSessionId,
    providerThreadId: ProviderThreadId,
    runtime: LiveSessionEntry["runtime"],
  ) {
    const entry = (yield* Ref.get(sessions)).get(sessionKey(providerSessionId));
    if (entry?.runtime !== runtime || hasBusyTurn(entry, providerThreadId)) return;
    const pending = entry.idleThreadUnloads.get(providerThreadId);
    if (pending === undefined) return;
    const generation = pending.generation + 1;
    const fiber = yield* Effect.sleep(Duration.millis(idleTimeoutFor(entry.runtime))).pipe(
      Effect.andThen(
        unloadIdleThread({
          providerSessionId,
          threadId: pending.threadId,
          providerThreadId,
          generation,
          runtime,
        }),
      ),
      Effect.forkIn(layerScope),
    );
    const previous = yield* updateIdleThreadUnload(
      providerSessionId,
      providerThreadId,
      (current) =>
        current?.generation === pending.generation ? { ...current, generation, fiber } : current,
      runtime,
    );
    yield* cancelIdleFiber(previous?.generation === pending.generation ? previous.fiber : fiber);
  });

  // Provider clients list a delegated child as an ordinary conversation, so a
  // finished one is archived once its parent has the result.
  const delegatedChildArchive = Effect.fn("ProviderSessionManager.delegatedChildArchive")(
    function* (threadId: ThreadId) {
      const { thread, runs } = yield* projectionStore.getThreadRecords(threadId, ["runs"], {
        runStatuses: [],
        includeLatestRun: true,
      });
      const latest = runs.at(-1);
      const allRuns =
        latest !== undefined &&
        latest.delegatedTaskId === undefined &&
        runContinuationParentId(latest) !== undefined
          ? (yield* projectionStore.getThreadRecords(threadId, ["runs"])).runs
          : runs;
      const taskId = resolveOwningDelegatedTask(latest, { thread, runs: allRuns });
      const parentThreadId = thread.lineage.parentThreadId;
      if (parentThreadId === null || taskId === undefined) return undefined;
      const task = (yield* projectionStore.getThreadRecords(parentThreadId, ["subagents"], {
        subagentIds: [taskId],
      })).subagents[0];
      if (
        task?.origin !== "app_owned" ||
        task.childThreadId !== threadId ||
        task.status !== "completed"
      ) {
        return undefined;
      }
      const delivery = task.completionDelivery?.state;
      if (delivery === "pending" || delivery === "claimed") return "awaiting_delivery";
      return delivery === "delivered" || delivery === "acknowledged" ? "ready" : undefined;
    },
    (effect) => effect.pipe(Effect.orElseSucceed(() => undefined)),
  );

  const unloadIdleThread = Effect.fn("ProviderSessionManager.unloadIdleThread")(function* (input: {
    readonly providerSessionId: ProviderSessionId;
    readonly threadId: ThreadId;
    readonly providerThreadId: ProviderThreadId;
    readonly generation: number;
    readonly runtime: LiveSessionEntry["runtime"];
    /** Session release unloads only the threads it would archive, and never waits. */
    readonly archiveOnly?: boolean;
  }): Effect.fn.Return<void> {
    const outcome = yield* threadAttachment.withLock(
      threadAttachmentKey(input),
      Effect.gen(function* () {
        const key = sessionKey(input.providerSessionId);
        const entry = (yield* Ref.get(sessions)).get(key);
        const pending = entry?.idleThreadUnloads.get(input.providerThreadId);
        const unloadThread = entry?.exposedRuntime.unloadThread;
        if (
          entry === undefined ||
          entry.runtime !== input.runtime ||
          pending === undefined ||
          pending.generation !== input.generation ||
          unloadThread === undefined ||
          !entry.attachedThreadIds.has(input.threadId) ||
          hasBusyTurn(entry, pending.providerThread.id)
        ) {
          return "skipped" as const;
        }
        // Unloading kills background terminals; keep threads with pending work loaded.
        const hasPendingWork =
          entry.runtime.hasPendingBackgroundWorkForThread === undefined
            ? false
            : yield* entry.runtime
                .hasPendingBackgroundWorkForThread(pending.providerThread)
                .pipe(Effect.catchCause(() => Effect.succeed(false)));
        if (hasPendingWork) return { retryAfterMs: idleTimeoutFor(entry.runtime) };
        const child = yield* delegatedChildArchive(input.threadId);
        // Unloading now would miss the archive once the parent takes the result.
        if (child === "awaiting_delivery") {
          return { retryAfterMs: idleTimeoutFor(entry.runtime) };
        }
        const archive = child === "ready";
        if (input.archiveOnly === true && !archive) return "skipped" as const;
        // null when skipped, otherwise whether this native thread is the app thread's loaded one.
        const unloadsLoadedThread = yield* Ref.modify(
          sessions,
          (current): readonly [boolean | null, Map<string, LiveSessionEntry>] => {
            const latest = current.get(key);
            if (
              latest?.runtime !== entry.runtime ||
              latest.idleThreadUnloads.get(input.providerThreadId)?.generation !== input.generation
            ) {
              return [null, current];
            }
            const idleThreadUnloads = new Map(latest.idleThreadUnloads);
            idleThreadUnloads.delete(input.providerThreadId);
            // A native thread a fresh session replaced is not what the app thread has loaded.
            const isCurrent = isLoadKeyFor(
              latest.loadedProviderThreadKeyByThread.get(input.threadId),
              pending.providerThread,
            );
            const loadedProviderThreadKeyByThread = new Map(latest.loadedProviderThreadKeyByThread);
            if (isCurrent) loadedProviderThreadKeyByThread.delete(input.threadId);
            const updated = new Map(current);
            updated.set(key, {
              ...latest,
              loadedProviderThreadKeyByThread,
              idleThreadUnloads,
            });
            return [isCurrent, updated];
          },
        );
        if (unloadsLoadedThread === null) return "skipped" as const;
        const unload = (archiveThread: boolean) =>
          unloadThread({
            providerThread: pending.providerThread,
            archive: archiveThread,
          }).pipe(Effect.timeout(UNLOAD_THREAD_TIMEOUT_MS));
        yield* unload(archive).pipe(
          // A failed or timed-out archive may have left the thread loaded.
          Effect.catch((cause) =>
            archive
              ? Effect.logWarning("orchestration-v2.driver-session.idle-archive-failed", {
                  providerSessionId: input.providerSessionId,
                  threadId: input.threadId,
                  providerThreadId: pending.providerThread.id,
                  cause,
                }).pipe(Effect.andThen(unload(false)))
              : Effect.fail(cause),
          ),
          Effect.catchCause((cause) =>
            Effect.logWarning("orchestration-v2.driver-session.idle-unload-failed", {
              providerSessionId: input.providerSessionId,
              threadId: input.threadId,
              providerThreadId: pending.providerThread.id,
              cause,
            }),
          ),
        );
        return "unloaded" as const;
      }),
    );
    // Wait outside the lock so the next attach is not blocked.
    if (typeof outcome === "object" && input.archiveOnly !== true) {
      yield* Effect.sleep(Duration.millis(outcome.retryAfterMs));
      return yield* unloadIdleThread(input);
    }
  });

  const releaseUnlessBusy: ProviderSessionManagerV2Shape["releaseUnlessBusy"] = Effect.fn(
    "ProviderSessionManager.releaseUnlessBusy",
  )(function* (input) {
    const key = sessionKey(input.providerSessionId);
    const before = (yield* Ref.get(sessions)).get(key);
    yield* releaseEntry({
      providerSessionId: input.providerSessionId,
      reason: input.reason,
      ...(input.detail === undefined ? {} : { detail: input.detail }),
      keepIfBusyOtherThan: {
        providerThreadIds: input.ownProviderThreadIds,
        throughRunOrdinal: input.throughRunOrdinal,
      },
      ...(input.keepIf === undefined ? {} : { keepIf: input.keepIf }),
    });
    // Scope, not presence: open can install a replacement under the same id meanwhile, and
    // a kept entry is rewritten with the same scope.
    const released =
      before !== undefined && (yield* Ref.get(sessions)).get(key)?.scope !== before.scope;
    // The stopped turn's markBusy cancelled the idle timer and its markIdle may never come.
    if (!released) yield* scheduleIdleReleaseInternal(input.providerSessionId);
    return released;
  });

  return {
    closeScopeWithin,
    flushOutput,
    releaseUnlessBusy,
    releaseEntry,
    scheduleIdleRelease,
    touchActivity,
    markBusy,
    markIdle,
    holdForAttachment,
    holdThreadLoaded,
  };
};
