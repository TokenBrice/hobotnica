import type { ProviderInstanceId, ProviderSessionId, ThreadId } from "@hobotnica/contracts";
import type * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import { normalizeModelMetricLabel } from "../../observability/Attributes.ts";
import {
  providerTurnDuration,
  providerTurnsTotal,
  withMetrics,
} from "../../observability/Metrics.ts";
import * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import {
  sessionKey,
  threadAttachmentKey,
  providerThreadLoadKey,
  type LiveSessionEntry,
  type ProviderSessionEventSignal,
} from "./sessionTypes.ts";
import {
  busyTurnKey,
  cancelIdleFiber,
  observeActivity,
  withActivityError,
  type makeSessionLifetime,
} from "./sessionLifetime.ts";
import type { makeMcpCredentials, PreparedMcpCredential } from "./mcpCredentials.ts";
import type { makeSubscribers } from "./subscribers.ts";
import type { makeReleaseRecords } from "./releaseRecords.ts";
import type * as KeyedLock from "../../lib/KeyedLock.ts";

/** Past adapters' own 10 s stop fallbacks, so they settle first when the provider answers at all. */
export const PROVIDER_INTERRUPT_TIMEOUT_MS = 15 * 1000;

export const makeSessionRuntime = ({
  sessions,
  threadAttachment,
  credentials,
  subscribers,
  records,
  lifetime,
}: {
  readonly sessions: Ref.Ref<Map<string, LiveSessionEntry>>;
  readonly threadAttachment: KeyedLock.KeyedLock<string>;
  readonly credentials: Pick<
    Effect.Success<ReturnType<typeof makeMcpCredentials>>,
    | "prepareMcpSession"
    | "dropMcpCredentialReservation"
    | "isMcpCredentialReserved"
    | "clearMcpSession"
  >;
  readonly subscribers: Pick<Effect.Success<typeof makeSubscribers>, "makeEventSubscription">;
  readonly records: Pick<ReturnType<typeof makeReleaseRecords>, "writeThreadEvents">;
  readonly lifetime: Pick<
    ReturnType<typeof makeSessionLifetime>,
    "touchActivity" | "markBusy" | "markIdle" | "holdThreadLoaded" | "holdForAttachment"
  >;
}) => {
  const {
    prepareMcpSession,
    dropMcpCredentialReservation,
    isMcpCredentialReserved,
    clearMcpSession,
  } = credentials;
  const { makeEventSubscription } = subscribers;
  const { writeThreadEvents } = records;
  const { touchActivity, markBusy, markIdle, holdThreadLoaded } = lifetime;

  const attachThread = (input: {
    readonly providerSessionId: ProviderSessionId;
    readonly threadId: ThreadId;
  }) =>
    withActivityError(
      input.providerSessionId,
      Ref.modify(sessions, (current) => {
        const entry = current.get(sessionKey(input.providerSessionId));
        if (entry === undefined || entry.attachedThreadIds.has(input.threadId)) {
          return [undefined, current] as const;
        }
        const updated = new Map(current);
        updated.set(sessionKey(input.providerSessionId), {
          ...entry,
          attachedThreadIds: new Set([...entry.attachedThreadIds, input.threadId]),
          // Invalidate the timer atomically, even if its idle probe is already underway.
          idleGeneration: entry.idleGeneration + 1,
          idleFiber: null,
        });
        return [entry, updated] as const;
      }),
    );

  const removeThreadAttachment = (input: {
    readonly providerSessionId: ProviderSessionId;
    readonly threadId: ThreadId;
    readonly runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime;
  }) =>
    Ref.update(sessions, (current) => {
      const key = sessionKey(input.providerSessionId);
      const entry = current.get(key);
      if (
        entry === undefined ||
        entry.runtime !== input.runtime ||
        !entry.attachedThreadIds.has(input.threadId)
      ) {
        return current;
      }
      const attachedThreadIds = new Set(entry.attachedThreadIds);
      attachedThreadIds.delete(input.threadId);
      const loadedProviderThreadKeyByThread = new Map(entry.loadedProviderThreadKeyByThread);
      loadedProviderThreadKeyByThread.delete(input.threadId);
      const updated = new Map(current);
      updated.set(key, { ...entry, attachedThreadIds, loadedProviderThreadKeyByThread });
      return updated;
    });

  const isProviderThreadLoaded = (input: {
    readonly providerSessionId: ProviderSessionId;
    readonly threadId: ThreadId;
    readonly providerThreadKey: string;
  }) =>
    Ref.get(sessions).pipe(
      Effect.map(
        (current) =>
          current
            .get(sessionKey(input.providerSessionId))
            ?.loadedProviderThreadKeyByThread.get(input.threadId) === input.providerThreadKey,
      ),
    );

  const forgetProviderThreadLoaded = (input: {
    readonly providerSessionId: ProviderSessionId;
    readonly threadId: ThreadId;
    readonly runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime;
  }) =>
    Ref.update(sessions, (current) => {
      const key = sessionKey(input.providerSessionId);
      const entry = current.get(key);
      if (
        entry?.runtime !== input.runtime ||
        !entry.loadedProviderThreadKeyByThread.has(input.threadId)
      ) {
        return current;
      }
      const loadedProviderThreadKeyByThread = new Map(entry.loadedProviderThreadKeyByThread);
      loadedProviderThreadKeyByThread.delete(input.threadId);
      return new Map(current).set(key, { ...entry, loadedProviderThreadKeyByThread });
    });

  const markProviderThreadLoaded = (input: {
    readonly runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime;
    readonly providerSessionId: ProviderSessionId;
    readonly threadId: ThreadId;
    readonly providerThreadKey: string;
  }) =>
    Ref.update(sessions, (current) => {
      const key = sessionKey(input.providerSessionId);
      const entry = current.get(key);
      if (entry?.runtime !== input.runtime || !entry.attachedThreadIds.has(input.threadId)) {
        return current;
      }
      const loadedProviderThreadKeyByThread = new Map(entry.loadedProviderThreadKeyByThread);
      loadedProviderThreadKeyByThread.set(input.threadId, input.providerThreadKey);
      const updated = new Map(current);
      updated.set(key, { ...entry, loadedProviderThreadKeyByThread });
      return updated;
    });

  const ensureThreadAttached = (input: {
    readonly providerSessionId: ProviderSessionId;
    readonly threadId: ThreadId;
    readonly providerInstanceId: ProviderInstanceId;
  }) =>
    Effect.suspend(() => {
      let attachedTo: ProviderAdapter.ProviderAdapterV2SessionRuntime | undefined;
      let releaseHold: Effect.Effect<void> = Effect.void;
      let preparedForCleanup: PreparedMcpCredential | undefined;
      let reservationDropped = false;
      const dropReservation = () => {
        if (!reservationDropped && preparedForCleanup?.mcpCredentialId !== undefined) {
          reservationDropped = true;
          dropMcpCredentialReservation(input.threadId, preparedForCleanup.mcpCredentialId);
        }
      };
      // Lock attach through rollback so concurrent attaches cannot observe an attachment about to be undone.
      const attach = Effect.gen(function* () {
        const attached = yield* attachThread(input).pipe(
          // Record without interruption so cleanup undoes only this call's attachment.
          Effect.tap((entry) =>
            Effect.sync(() => {
              if (entry === undefined) return;
              attachedTo = entry.runtime;
              releaseHold = lifetime.holdForAttachment(entry.runtime);
            }),
          ),
          Effect.uninterruptible,
        );
        if (attached !== undefined) {
          yield* cancelIdleFiber(attached.idleFiber);
          const prepared = yield* prepareMcpSession(
            input.threadId,
            input.providerInstanceId,
            attached.openedWorkspaceAccess,
          );
          preparedForCleanup = prepared;
          if (prepared.mcpCredentialId !== undefined) {
            const mcpCredentialId = prepared.mcpCredentialId;
            yield* Ref.update(sessions, (current) => {
              const key = sessionKey(input.providerSessionId);
              const entry = current.get(key);
              if (entry?.runtime !== attached.runtime) return current;
              const mcpCredentialIdByThread = new Map(entry.mcpCredentialIdByThread);
              mcpCredentialIdByThread.set(input.threadId, mcpCredentialId);
              const updated = new Map(current);
              updated.set(key, { ...entry, mcpCredentialIdByThread });
              return updated;
            });
          }
          const entry = (yield* Ref.get(sessions)).get(sessionKey(input.providerSessionId));
          if (entry?.runtime === attached.runtime) {
            yield* withActivityError(
              input.providerSessionId,
              writeThreadEvents({
                runtime: entry.runtime,
                threadIds: [input.threadId],
                type: "provider-session.attached",
                payload: entry.runtime.providerSession,
              }),
            );
          }
        }
      }).pipe(
        Effect.onError(() =>
          attachedTo === undefined
            ? Effect.void
            : removeThreadAttachment({ ...input, runtime: attachedTo }).pipe(
                Effect.andThen(
                  Effect.suspend(() => {
                    dropReservation();
                    // Other live processes hold reused MCP credentials; revocation would break their clients.
                    if (preparedForCleanup?.issued !== true) return Effect.void;
                    const mcpCredentialId = preparedForCleanup.mcpCredentialId;
                    const attachedRuntime = attachedTo;
                    return Ref.get(sessions).pipe(
                      Effect.flatMap((current) =>
                        (mcpCredentialId !== undefined &&
                          isMcpCredentialReserved(input.threadId, mcpCredentialId)) ||
                        Array.from(current.values()).some(
                          (other) =>
                            other.runtime !== attachedRuntime &&
                            (other.attachedThreadIds.has(input.threadId) ||
                              (mcpCredentialId !== undefined &&
                                other.mcpCredentialIdByThread.get(input.threadId) ===
                                  mcpCredentialId)),
                        )
                          ? Effect.void
                          : clearMcpSession(input.threadId, mcpCredentialId),
                      ),
                    );
                  }),
                ),
              ),
        ),
        Effect.ensuring(Effect.suspend(() => releaseHold)),
      );
      return threadAttachment
        .withLock(threadAttachmentKey(input), attach)
        .pipe(Effect.ensuring(Effect.sync(dropReservation)));
    });

  const decorateRuntime = (
    runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime,
    eventSubscribers: Ref.Ref<
      ReadonlyMap<number, Queue.Queue<ProviderSessionEventSignal, Cause.Done>>
    >,
  ): ProviderAdapter.ProviderAdapterV2SessionRuntime => {
    const providerSessionId = runtime.providerSessionId;
    const subscribeEvents = makeEventSubscription(eventSubscribers);
    const turnMetrics = (operation: string, model?: string) =>
      withMetrics({
        counter: providerTurnsTotal,
        ...(operation === "send" ? { timer: providerTurnDuration } : {}),
        attributes: {
          provider: runtime.driver,
          operation,
          modelFamily: normalizeModelMetricLabel(model),
        },
      });
    // A start, continuation or compaction keeps the session busy until its turn.terminal.
    const busyTurn = <E>(
      input: Pick<
        ProviderAdapter.ProviderAdapterV2TurnInput,
        "threadId" | "providerThread" | "runOrdinal" | "runId"
      >,
      run: () => Effect.Effect<void, E>,
    ) =>
      observeActivity(
        providerSessionId,
        ensureThreadAttached({
          providerSessionId,
          threadId: input.threadId,
          providerInstanceId: runtime.instanceId,
        }),
      ).pipe(
        // Failed or stopped starts may omit turn.terminal; clear their turns so sessions can idle.
        Effect.andThen(
          holdThreadLoaded({
            providerSessionId,
            threadId: input.threadId,
            providerThread: input.providerThread,
          }),
        ),
        Effect.andThen(
          Effect.acquireUseRelease(
            markBusy(
              providerSessionId,
              busyTurnKey(input.providerThread.id, input.runOrdinal),
              runtime,
            ).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("orchestration-v2.driver-session.activity-failed", {
                  providerSessionId,
                  cause,
                }).pipe(Effect.as(true)),
              ),
              // A release between attach and markBusy leaves nothing to mark: fail the
              // start instead of running it on a runtime being torn down.
              Effect.flatMap((marked) =>
                marked
                  ? Effect.void
                  : Effect.fail(
                      new ProviderAdapter.ProviderAdapterTurnStartError({
                        driver: runtime.driver,
                        threadId: input.threadId,
                        providerThreadId: input.providerThread.id,
                        runId: input.runId,
                        cause: "The provider session was released while the turn started.",
                      }),
                    ),
              ),
            ),
            run,
            (_, exit) =>
              Exit.isFailure(exit)
                ? observeActivity(
                    providerSessionId,
                    markIdle(providerSessionId, input.providerThread.id, input.runOrdinal, runtime),
                  ).pipe(
                    // A failed start can leave its native thread gone (Claude rejecting a
                    // resume), so the next start must ask the adapter to resume it again.
                    Effect.andThen(
                      forgetProviderThreadLoaded({
                        providerSessionId,
                        threadId: input.threadId,
                        runtime,
                      }),
                    ),
                  )
                : Effect.void,
          ),
        ),
      );
    return {
      ...runtime,
      // Pi replaces its session snapshot as metadata changes.
      get providerSession() {
        return runtime.providerSession;
      },
      subscribeEvents,
      events: Stream.unwrap(
        subscribeEvents.pipe(Effect.map((subscription) => subscription.events)),
      ),
      ensureThread: (input) =>
        observeActivity(
          providerSessionId,
          ensureThreadAttached({
            providerSessionId,
            threadId: input.threadId,
            providerInstanceId: runtime.instanceId,
          }),
        ).pipe(
          Effect.andThen(runtime.ensureThread(input)),
          Effect.tap((providerThread) =>
            markProviderThreadLoaded({
              runtime,
              providerSessionId,
              threadId: input.threadId,
              providerThreadKey: providerThreadLoadKey({
                runtime,
                providerThread,
                modelSelection: input.modelSelection,
                runtimePolicy: input.runtimePolicy,
              }),
            }),
          ),
        ),
      resumeThread: (input) => {
        const threadId = input.threadId ?? input.providerThread.appThreadId;
        if (threadId === null || threadId === undefined) {
          return runtime.resumeThread(input);
        }
        const providerThreadKey = providerThreadLoadKey({
          runtime,
          providerThread: input.providerThread,
          ...(input.modelSelection === undefined ? {} : { modelSelection: input.modelSelection }),
          ...(input.runtimePolicy === undefined ? {} : { runtimePolicy: input.runtimePolicy }),
        });
        return observeActivity(
          providerSessionId,
          ensureThreadAttached({
            providerSessionId,
            threadId,
            providerInstanceId: runtime.instanceId,
          }),
        ).pipe(
          Effect.andThen(
            holdThreadLoaded({
              providerSessionId,
              threadId,
              providerThread: input.providerThread,
            }),
          ),
          Effect.andThen(
            isProviderThreadLoaded({ providerSessionId, threadId, providerThreadKey }),
          ),
          Effect.flatMap((loaded) =>
            loaded ? Effect.succeed(input.providerThread) : runtime.resumeThread(input),
          ),
          Effect.tap((providerThread) =>
            markProviderThreadLoaded({
              runtime,
              providerSessionId,
              threadId,
              providerThreadKey: providerThreadLoadKey({
                runtime,
                providerThread,
                ...(input.modelSelection === undefined
                  ? {}
                  : { modelSelection: input.modelSelection }),
                ...(input.runtimePolicy === undefined
                  ? {}
                  : { runtimePolicy: input.runtimePolicy }),
              }),
            }),
          ),
        );
      },
      forkThread: (input) =>
        observeActivity(
          providerSessionId,
          ensureThreadAttached({
            providerSessionId,
            threadId: input.targetThreadId,
            providerInstanceId: runtime.instanceId,
          }),
        ).pipe(
          Effect.andThen(runtime.forkThread(input)),
          Effect.tap((providerThread) =>
            markProviderThreadLoaded({
              runtime,
              providerSessionId,
              threadId: input.targetThreadId,
              providerThreadKey: providerThreadLoadKey({
                runtime,
                providerThread,
                ...(input.modelSelection === undefined
                  ? {}
                  : { modelSelection: input.modelSelection }),
                ...(input.runtimePolicy === undefined
                  ? {}
                  : { runtimePolicy: input.runtimePolicy }),
              }),
            }),
          ),
        ),
      startTurn: (input) =>
        busyTurn(input, () =>
          runtime.startTurn(input).pipe(turnMetrics("send", input.modelSelection.model)),
        ),
      ...(runtime.resumeTurn === undefined
        ? {}
        : {
            resumeTurn: (input: ProviderAdapter.ProviderAdapterV2ResumeTurnInput) =>
              busyTurn(input, () =>
                runtime.resumeTurn!(input).pipe(turnMetrics("resume", input.modelSelection.model)),
              ),
          }),
      ...(runtime.compactThread === undefined
        ? {}
        : {
            compactThread: (input: ProviderAdapter.ProviderAdapterV2TurnInput) =>
              busyTurn(input, () =>
                runtime.compactThread!(input).pipe(
                  turnMetrics("compact", input.modelSelection.model),
                ),
              ),
          }),
      steerTurn: (input) =>
        observeActivity(providerSessionId, touchActivity(providerSessionId)).pipe(
          Effect.andThen(runtime.steerTurn(input).pipe(turnMetrics("steer"))),
        ),
      // A provider starved of memory can stop answering, so no caller may wait on it unbounded.
      interruptTurn: (input) =>
        observeActivity(providerSessionId, touchActivity(providerSessionId)).pipe(
          Effect.andThen(
            runtime.interruptTurn(input).pipe(
              Effect.timeoutOrElse({
                duration: PROVIDER_INTERRUPT_TIMEOUT_MS,
                orElse: () =>
                  Effect.fail(
                    new ProviderAdapter.ProviderAdapterInterruptTimeoutError({
                      driver: runtime.driver,
                      providerThreadId: input.providerThread.id,
                      providerTurnId: input.providerTurnId,
                      timeoutMs: PROVIDER_INTERRUPT_TIMEOUT_MS,
                    }),
                  ),
              }),
              turnMetrics("interrupt"),
            ),
          ),
        ),
      respondToRuntimeRequest: (input) =>
        observeActivity(providerSessionId, touchActivity(providerSessionId)).pipe(
          Effect.andThen(
            runtime.respondToRuntimeRequest(input).pipe(turnMetrics("runtime-request-response")),
          ),
        ),
    };
  };

  return { ensureThreadAttached, decorateRuntime };
};
