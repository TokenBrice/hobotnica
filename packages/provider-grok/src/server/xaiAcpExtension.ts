import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpSchema from "effect-acp/compat";

import type * as AcpSessionRuntime from "@hobotnica/provider-acp/server/AcpSessionRuntime";
import {
  XAiPromptCompleteNotification,
  XAiSessionUpdateNotification,
  promptIdFromResponse,
  promptResponseFromXAi,
  xAiPromptCompleteFromSessionUpdate,
  xAiPromptFailure,
  xAiSessionNotificationMethods,
} from "./xaiPromptOutcome.ts";

export * from "./xaiBackgroundTasks.ts";
export * from "./xaiInteractiveRequests.ts";
export {
  grokPromptFailure,
  grokSteering,
  isXAiTaskCompletedWakeNotification,
} from "./xaiPromptOutcome.ts";
export { xAiPromptCompleteFromSessionUpdate };

const completedXAiPromptIdLimit = 128;

const decodeXAiSessionUpdateNotification = Schema.decodeUnknownEffect(XAiSessionUpdateNotification);

interface PendingXAiPromptCompletion {
  readonly sessionId: string;
  readonly promptId: string;
  readonly deferred: Deferred.Deferred<
    EffectAcpSchema.PromptResponse,
    EffectAcpErrors.AcpRequestError
  >;
}

const registerXAiPromptCompletionFallback = (
  pendingRef: Ref.Ref<ReadonlyArray<PendingXAiPromptCompletion>>,
  sessionId: string,
  promptId: string,
) =>
  Deferred.make<EffectAcpSchema.PromptResponse, EffectAcpErrors.AcpRequestError>().pipe(
    Effect.tap((deferred) =>
      Ref.update(pendingRef, (pending) => [...pending, { sessionId, promptId, deferred }]),
    ),
    Effect.map((deferred) => ({ deferred, promptId })),
  );

const unregisterXAiPromptCompletionFallback = (
  pendingRef: Ref.Ref<ReadonlyArray<PendingXAiPromptCompletion>>,
  deferred: Deferred.Deferred<EffectAcpSchema.PromptResponse, EffectAcpErrors.AcpRequestError>,
) => Ref.update(pendingRef, (pending) => pending.filter((entry) => entry.deferred !== deferred));

const abortPendingPromptCompletions = (
  pendingRef: Ref.Ref<ReadonlyArray<PendingXAiPromptCompletion>>,
  sessionId?: string,
) =>
  Ref.modify(pendingRef, (pending) => {
    const [toAbort, remaining] = pending.reduce<
      [ReadonlyArray<PendingXAiPromptCompletion>, ReadonlyArray<PendingXAiPromptCompletion>]
    >(
      ([aborting, kept], entry) =>
        sessionId === undefined || entry.sessionId === sessionId
          ? [[...aborting, entry], kept]
          : [aborting, [...kept, entry]],
      [[], []],
    );
    if (toAbort.length === 0) {
      return [Effect.void, pending] as const;
    }
    return [
      Effect.forEach(
        toAbort,
        (entry) =>
          Deferred.succeed(
            entry.deferred,
            promptResponseFromXAi({
              sessionId: entry.sessionId,
              promptId: entry.promptId,
              stopReason: "cancelled",
              agentResult: null,
            }),
          ),
        { concurrency: "unbounded" },
      ).pipe(Effect.asVoid),
      remaining,
    ] as const;
  }).pipe(Effect.flatten);

const resolveXAiPromptCompletionFallback = ({
  pendingRef,
  completedPromptIdsRef,
  sessionsRequiringPromptId,
  notification,
}: {
  readonly pendingRef: Ref.Ref<ReadonlyArray<PendingXAiPromptCompletion>>;
  readonly completedPromptIdsRef: Ref.Ref<ReadonlyArray<string>>;
  readonly sessionsRequiringPromptId: ReadonlySet<string>;
  readonly notification: XAiPromptCompleteNotification;
}) =>
  Ref.get(completedPromptIdsRef).pipe(
    Effect.flatMap((completedPromptIds) => {
      if (
        notification.promptId !== undefined &&
        completedPromptIds.includes(notification.promptId)
      ) {
        return Effect.void;
      }
      return Ref.modify(pendingRef, (pending) => {
        if (
          notification.promptId === undefined &&
          sessionsRequiringPromptId.has(notification.sessionId)
        ) {
          return [Effect.void, pending] as const;
        }
        const index =
          notification.promptId !== undefined
            ? pending.findIndex(
                (entry) =>
                  entry.sessionId === notification.sessionId &&
                  entry.promptId === notification.promptId,
              )
            : (() => {
                const sessionPendingIndexes = pending.flatMap((entry, entryIndex) =>
                  entry.sessionId === notification.sessionId ? [entryIndex] : [],
                );
                if (sessionPendingIndexes.length !== 1) {
                  return -1;
                }
                return sessionPendingIndexes[0] ?? -1;
              })();
        if (index < 0) {
          return [Effect.void, pending] as const;
        }
        const entry = pending[index];
        if (!entry) {
          return [Effect.void, pending] as const;
        }
        const failure = xAiPromptFailure(notification);
        const settle =
          failure !== null
            ? Deferred.fail(entry.deferred, failure).pipe(Effect.asVoid)
            : Deferred.succeed(entry.deferred, promptResponseFromXAi(notification)).pipe(
                Effect.asVoid,
              );
        return [settle, [...pending.slice(0, index), ...pending.slice(index + 1)]] as const;
      }).pipe(Effect.flatten);
    }),
  );

const rememberCompletedXAiPromptId = (
  completedPromptIdsRef: Ref.Ref<ReadonlyArray<string>>,
  response: EffectAcpSchema.PromptResponse,
  fallbackPromptId: string,
) => {
  const promptId = promptIdFromResponse(response) ?? fallbackPromptId;
  if (promptId.length === 0) {
    return Effect.void;
  }
  return Ref.update(completedPromptIdsRef, (completedPromptIds) => {
    if (completedPromptIds.includes(promptId)) {
      return completedPromptIds;
    }
    return [...completedPromptIds, promptId].slice(-completedXAiPromptIdLimit);
  });
};

export const makeXAiPromptCompletionRuntime = Effect.fn("makeXAiPromptCompletionRuntime")(
  function* (runtime: AcpSessionRuntime.AcpSessionRuntime["Service"]) {
    // Grok multiplexes session updates on extension methods that permit only one handler.
    const sessionNotificationHandlers = new Map<
      string,
      (params: unknown) => Effect.Effect<void, EffectAcpErrors.AcpError>
    >();
    let nextPromptFallbackId = 0;
    const allocatePromptFallbackId = Effect.sync(() => {
      nextPromptFallbackId += 1;
      return `hobotnica-xai-prompt-${nextPromptFallbackId}`;
    });
    const pendingXAiPromptCompletionsRef = yield* Ref.make<
      ReadonlyArray<PendingXAiPromptCompletion>
    >([]);
    const completedXAiPromptIdsRef = yield* Ref.make<ReadonlyArray<string>>([]);
    const sessionsRequiringPromptId = new Set<string>();

    const settleFromPromptComplete = (notification: XAiPromptCompleteNotification) =>
      resolveXAiPromptCompletionFallback({
        pendingRef: pendingXAiPromptCompletionsRef,
        completedPromptIdsRef: completedXAiPromptIdsRef,
        sessionsRequiringPromptId,
        notification,
      }).pipe(Effect.ignore);

    yield* Effect.forEach(
      ["x.ai/session/prompt_complete", "_x.ai/session/prompt_complete"] as const,
      (method) =>
        runtime.handleExtNotification(
          method,
          XAiPromptCompleteNotification,
          settleFromPromptComplete,
        ),
      { discard: true },
    );

    yield* Effect.forEach(
      xAiSessionNotificationMethods,
      (method) =>
        runtime.handleExtNotification(method, Schema.Unknown, (params) =>
          decodeXAiSessionUpdateNotification(params).pipe(
            Effect.flatMap((notification) => {
              const complete = xAiPromptCompleteFromSessionUpdate(notification);
              return complete === null ? Effect.void : settleFromPromptComplete(complete);
            }),
            Effect.ignore,
            Effect.andThen(
              Effect.suspend(
                () => sessionNotificationHandlers.get(method)?.(params) ?? Effect.void,
              ),
            ),
          ),
        ),
      { discard: true },
    );

    return {
      ...runtime,
      handleExtNotification: (method, payload, handler) =>
        xAiSessionNotificationMethods.some((owned) => owned === method)
          ? Effect.sync(() => {
              sessionNotificationHandlers.set(method, (params) =>
                Schema.decodeUnknownEffect(payload)(params).pipe(
                  Effect.mapError((error) =>
                    EffectAcpErrors.AcpProtocolParseError.fromSchemaError(
                      "decode-notification-payload",
                      method,
                      error,
                    ),
                  ),
                  Effect.flatMap(handler),
                ),
              );
            })
          : runtime.handleExtNotification(method, payload, handler),
      prompt: Effect.fn("xaiAcpExtension.prompt")(function* (payload, promptOptions?) {
        const started = yield* runtime.start();
        const promptId = yield* allocatePromptFallbackId;
        const fallback = yield* registerXAiPromptCompletionFallback(
          pendingXAiPromptCompletionsRef,
          started.sessionId,
          promptId,
        );
        const cancelledResponse = promptResponseFromXAi({
          sessionId: started.sessionId,
          promptId: fallback.promptId,
          stopReason: "cancelled",
          agentResult: null,
        });
        const promptRpcFiber = yield* runtime
          .prompt(
            {
              ...payload,
              _meta: {
                ...payload._meta,
                promptId: fallback.promptId,
                requestId: fallback.promptId,
              },
            },
            promptOptions,
          )
          .pipe(
            Effect.onExit((exit) =>
              Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)
                ? Effect.void
                : Ref.update(pendingXAiPromptCompletionsRef, (pending) => {
                    const remaining = pending.filter(
                      (entry) => entry.deferred !== fallback.deferred,
                    );
                    // A late ID-less completion can no longer be attributed to a single prompt.
                    if (remaining.length !== pending.length) {
                      sessionsRequiringPromptId.add(started.sessionId);
                    }
                    return remaining;
                  }),
            ),
            Effect.forkChild,
          );
        return yield* Effect.raceFirst(
          Fiber.join(promptRpcFiber).pipe(
            Effect.catchCauseIf(
              (cause) => Cause.hasInterruptsOnly(cause),
              (_cause) => Effect.succeed(cancelledResponse),
            ),
          ),
          Deferred.await(fallback.deferred),
        ).pipe(
          Effect.tap((response) =>
            rememberCompletedXAiPromptId(completedXAiPromptIdsRef, response, fallback.promptId),
          ),
          Effect.ensuring(
            Effect.gen(function* () {
              // Once a session has finished any prompt, a late ID-less completion cannot be attributed safely.
              sessionsRequiringPromptId.add(started.sessionId);
              yield* Fiber.interrupt(promptRpcFiber).pipe(Effect.ignore);
              yield* unregisterXAiPromptCompletionFallback(
                pendingXAiPromptCompletionsRef,
                fallback.deferred,
              );
            }),
          ),
        );
      }),
      cancel: Effect.gen(function* () {
        // Cancellation must bypass start so it can reach a stalled runtime.
        yield* Ref.get(pendingXAiPromptCompletionsRef).pipe(
          Effect.tap((pending) =>
            Effect.sync(() => {
              for (const entry of pending) {
                sessionsRequiringPromptId.add(entry.sessionId);
              }
            }),
          ),
        );
        yield* abortPendingPromptCompletions(pendingXAiPromptCompletionsRef);
        yield* runtime.cancel;
      }),
    } satisfies AcpSessionRuntime.AcpSessionRuntime["Service"];
  },
);
