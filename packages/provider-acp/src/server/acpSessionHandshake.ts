import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import type * as Scope from "effect/Scope";
import type * as Semaphore from "effect/Semaphore";
import * as SubscriptionRef from "effect/SubscriptionRef";
import type * as EffectAcpClient from "effect-acp/client";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as EffectAcpErrors from "effect-acp/errors";
import type {
  AcpMcpTransport,
  AcpSessionActivationOptions,
  AcpSessionMcpTransport,
  AcpSessionRequestLogEvent,
  AcpSessionRuntimeEvent,
  AcpSessionRuntimeMakeOptions,
  AcpSessionRuntimeStartResult,
} from "./acpRuntimeTypes.ts";
import {
  extractModelConfigId,
  parseSessionModeState,
  waitForSessionLoadReplayIdle,
  type AcpSessionModeState,
  type SessionLoadGate,
} from "./runtimeModel.ts";

const defaultSessionLoadTimeout = Duration.seconds(90);
const defaultSessionLoadReplayIdleGap = Duration.seconds(2);

/** One run of the handshake or session setup, shared by every caller that asks while it runs. */
export interface AcpSharedAttempt<A> {
  readonly settled: Deferred.Deferred<A, EffectAcpErrors.AcpError>;
  fiber: Fiber.Fiber<unknown, unknown> | undefined;
  waiters: number;
  /** The last waiter was interrupted, so the state no longer belongs to this attempt. */
  abandoned: boolean;
}

export type AcpAttemptState<A> =
  | { readonly _tag: "NotStarted" }
  | { readonly _tag: "Starting"; readonly attempt: AcpSharedAttempt<A> }
  | { readonly _tag: "Started"; readonly result: A };

export interface AcpLateSessionLoad {
  readonly payload: EffectAcpSchema.LoadSessionRequest;
  readonly provisional: EffectAcpSchema.LoadSessionResponse;
  readonly response: Fiber.Fiber<
    Option.Option<EffectAcpSchema.LoadSessionResponse>,
    EffectAcpErrors.AcpError
  >;
}

export function isAcpAuthenticationRequired(error: EffectAcpErrors.AcpError): boolean {
  return error._tag === "AcpRequestError" && error.code === -32000;
}

export function buildInitializePayload(
  options: AcpSessionRuntimeMakeOptions,
): EffectAcpSchema.InitializeRequest {
  const initializeClientCapabilities = {
    fs: {
      readTextFile: false,
      writeTextFile: false,
      ...options.clientCapabilities?.fs,
    },
    terminal: options.clientCapabilities?.terminal ?? false,
    // ACP v1 agents send session notices and compaction updates only to clients that advertise
    // them; v2 needs no capability.
    session: { ...options.clientCapabilities?.session, notices: {}, compaction: {} },
    ...(options.clientCapabilities?.auth ? { auth: options.clientCapabilities.auth } : {}),
    ...(options.clientCapabilities?.elicitation
      ? { elicitation: options.clientCapabilities.elicitation }
      : {}),
    ...(options.clientCapabilities?._meta ? { _meta: options.clientCapabilities._meta } : {}),
  } satisfies NonNullable<EffectAcpSchema.InitializeRequest["clientCapabilities"]>;
  return {
    protocolVersion: 2,
    clientCapabilities: initializeClientCapabilities,
    clientInfo: options.clientInfo,
    ...(options.initializeMeta === undefined ? {} : { _meta: options.initializeMeta }),
  } satisfies EffectAcpSchema.InitializeRequest;
}

export function selectSessionMcpServers(
  options: AcpSessionRuntimeMakeOptions,
  isPooled: boolean,
  initializeResult: EffectAcpSchema.InitializeResponse,
  activationOptions?: AcpSessionActivationOptions,
): {
  readonly transport: AcpSessionMcpTransport;
  readonly servers: ReadonlyArray<EffectAcpSchema.McpServer>;
} {
  const attached = (
    transport: AcpMcpTransport,
    servers: ReadonlyArray<EffectAcpSchema.McpServer>,
  ) => ({ transport: servers.length > 0 ? transport : ("none" as const), servers });
  if (isPooled)
    return attached("http", activationOptions?.httpMcpServers ?? options.httpMcpServers ?? []);
  const mcpCapabilities = initializeResult.agentCapabilities?.mcpCapabilities;
  const acpServers = activationOptions?.acpMcpServers ?? options.acpMcpServers ?? [];
  const httpServers = activationOptions?.httpMcpServers ?? options.httpMcpServers ?? [];
  const transport: AcpMcpTransport =
    mcpCapabilities?.acp === true && acpServers.length > 0
      ? "acp"
      : mcpCapabilities?.http === true && httpServers.length > 0
        ? "http"
        : "stdio";
  if (transport === "acp") return attached("acp", acpServers);
  return attached(
    transport,
    transport === "http"
      ? httpServers
      : (activationOptions?.mcpServers ?? options.mcpServers ?? []),
  );
}

export function buildSessionSetupFields(
  options: AcpSessionRuntimeMakeOptions,
  initializeResult: EffectAcpSchema.InitializeResponse,
) {
  const meta = options.sessionMeta?.(initializeResult);
  const additionalDirectories = [
    ...(options.additionalDirectories ?? []),
    ...(initializeResult.agentCapabilities?.sessionCapabilities?.additionalDirectories == null
      ? []
      : (options.extraRoots ?? [])),
  ];
  return {
    ...(additionalDirectories.length > 0 ? { additionalDirectories } : {}),
    ...(meta == null ? {} : { _meta: meta }),
  };
}

/**
 * Runs `work` once for every concurrent caller. The claim, the fork and the settlement cannot be
 * interrupted apart, so no attempt is left that nothing settles. A caller's interruption ends
 * only its own wait; the last one's also ends the work, and the next caller starts over.
 */
export function makeShareAttempt(context: {
  readonly ensureConnected: Effect.Effect<void, EffectAcpErrors.AcpError>;
  readonly terminationErrorRef: Ref.Ref<Option.Option<EffectAcpErrors.AcpError>>;
  readonly runtimeClosedError: () => EffectAcpErrors.AcpTransportError;
  readonly runtimeScope: Scope.Closeable;
}) {
  return <A>(
    stateRef: Ref.Ref<AcpAttemptState<A>>,
    work: (
      commit: (result: A) => Effect.Effect<void>,
    ) => Effect.Effect<A, EffectAcpErrors.AcpError>,
    onReset: () => void = () => {},
  ): Effect.Effect<A, EffectAcpErrors.AcpError> => {
    const run = (attempt: AcpSharedAttempt<A>) =>
      work((result) =>
        Ref.modify(stateRef, (state) =>
          state._tag === "Starting" && state.attempt === attempt
            ? ([Effect.void, { _tag: "Started", result }] as const)
            : ([Effect.interrupt, state] as const),
        ).pipe(Effect.flatten),
      ).pipe(
        Effect.interruptible,
        Effect.matchCauseEffect({
          onSuccess: (result) => Deferred.succeed(attempt.settled, result),
          onFailure: (cause) =>
            Ref.update(stateRef, (state) => {
              if (attempt.abandoned) return state;
              onReset();
              return { _tag: "NotStarted" as const };
            }).pipe(
              Effect.andThen(Ref.get(context.terminationErrorRef)),
              Effect.flatMap((terminated) =>
                // Closing the runtime interrupts the work, never the callers waiting for it.
                Cause.hasInterruptsOnly(cause)
                  ? Deferred.fail(
                      attempt.settled,
                      Option.getOrElse(terminated, () => context.runtimeClosedError()),
                    )
                  : Deferred.failCause(attempt.settled, cause),
              ),
            ),
        }),
      );
    const leave = (attempt: AcpSharedAttempt<A>) =>
      Ref.modify(stateRef, (state) => {
        attempt.waiters -= 1;
        if (attempt.waiters > 0 || state._tag !== "Starting" || state.attempt !== attempt) {
          return [Effect.void, state] as const;
        }
        attempt.abandoned = true;
        onReset();
        const { fiber } = attempt;
        return [
          fiber === undefined ? Effect.void : Fiber.interrupt(fiber).pipe(Effect.asVoid),
          { _tag: "NotStarted" as const },
        ] as const;
      }).pipe(Effect.flatten);
    return Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        yield* context.ensureConnected;
        const claim = yield* Ref.modify(
          stateRef,
          (
            state,
          ): readonly [
            (
              | { readonly result: A }
              | { readonly attempt: AcpSharedAttempt<A>; readonly owner: boolean }
            ),
            AcpAttemptState<A>,
          ] => {
            switch (state._tag) {
              case "Started":
                return [{ result: state.result }, state];
              case "Starting":
                state.attempt.waiters += 1;
                return [{ attempt: state.attempt, owner: false }, state];
              case "NotStarted": {
                const attempt: AcpSharedAttempt<A> = {
                  settled: Deferred.makeUnsafe(),
                  fiber: undefined,
                  waiters: 1,
                  abandoned: false,
                };
                return [
                  { attempt, owner: true },
                  { _tag: "Starting", attempt },
                ];
              }
            }
          },
        );
        if ("result" in claim) return claim.result;
        const { attempt } = claim;
        if (claim.owner) {
          // A closed scope interrupts the fork before it runs; uninterruptible, it still settles.
          attempt.fiber = yield* run(attempt).pipe(
            Effect.forkIn(context.runtimeScope, { uninterruptible: true }),
          );
        }
        return yield* restore(Deferred.await(attempt.settled)).pipe(
          Effect.onInterrupt(() => leave(attempt)),
        );
      }),
    );
  };
}

export function makeSessionLoadHelpers(context: {
  readonly options: AcpSessionRuntimeMakeOptions;
  readonly acp: {
    readonly agent: Pick<EffectAcpClient.AcpClient["Service"]["agent"], "loadSession">;
  };
  readonly runtimeScope: Scope.Closeable;
  readonly eventQueue: Queue.Queue<AcpSessionRuntimeEvent>;
  readonly modeStateRef: Ref.Ref<AcpSessionModeState | undefined>;
  readonly configOptionsRef: SubscriptionRef.SubscriptionRef<
    ReadonlyArray<EffectAcpSchema.SessionConfigOption>
  >;
  readonly startStateRef: Ref.Ref<AcpAttemptState<AcpSessionRuntimeStartResult>>;
  readonly stoppingRef: Ref.Ref<boolean>;
  readonly notificationSemaphore: Semaphore.Semaphore;
  readonly sessionLoadSemaphore: Semaphore.Semaphore;
  readonly sessionLoadGateRef: Ref.Ref<Option.Option<SessionLoadGate>>;
  readonly lateSessionLoadRef: Ref.Ref<Option.Option<AcpLateSessionLoad>>;
  readonly sessionChangeCountRef: Ref.Ref<number>;
  readonly logRequest: (
    event: AcpSessionRequestLogEvent,
  ) => Effect.Effect<void, EffectAcpErrors.AcpError>;
  readonly processSessionUpdate: (
    notification: EffectAcpSchema.SessionNotification,
  ) => Effect.Effect<void>;
}) {
  const cancelLateSessionLoad = Ref.getAndSet(context.lateSessionLoadRef, Option.none()).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.void,
        onSome: (late) => Fiber.interrupt(late.response),
      }),
    ),
    Effect.asVoid,
  );

  // Adopts the agent's real session/load response after a replay-idle start.
  // Anything that changed the session or its configuration in between is newer
  // than this response, so the response is dropped instead of applied.
  const followLateSessionLoad = Effect.fn("AcpSessionRuntime.followLateSessionLoad")(function* (
    started: AcpSessionRuntimeStartResult,
    // Notifications counted after this baseline are newer than the response.
    provisionalChangeCount?: number,
  ) {
    const late = yield* Ref.get(context.lateSessionLoadRef);
    if (Option.isNone(late) || late.value.provisional !== started.sessionSetupResult) {
      return;
    }
    const { payload, response: lateFiber } = late.value;
    const provisionalConfigOptions = yield* SubscriptionRef.get(context.configOptionsRef);
    const provisionalModeState = yield* Ref.get(context.modeStateRef);
    const baselineChangeCount =
      provisionalChangeCount ?? (yield* Ref.get(context.sessionChangeCountRef));
    const adoptLateResponse = Effect.fn("AcpSessionRuntime.adoptLateSessionLoad")(function* (
      response: EffectAcpSchema.LoadSessionResponse,
    ) {
      const current = yield* Ref.get(context.lateSessionLoadRef);
      const startState = yield* Ref.get(context.startStateRef);
      if (
        Option.isNone(current) ||
        current.value.response !== lateFiber ||
        startState._tag !== "Started" ||
        startState.result !== started ||
        (yield* Ref.get(context.stoppingRef)) ||
        (yield* SubscriptionRef.get(context.configOptionsRef)) !== provisionalConfigOptions ||
        (yield* Ref.get(context.modeStateRef)) !== provisionalModeState ||
        (yield* Ref.get(context.sessionChangeCountRef)) !== baselineChangeCount
      ) {
        return;
      }
      yield* Ref.set(context.lateSessionLoadRef, Option.none());
      const result = {
        ...started,
        sessionSetupResult: response,
        modelConfigId: extractModelConfigId(response) ?? started.modelConfigId,
      };
      yield* Ref.set(context.startStateRef, { _tag: "Started", result });
      const modeState = parseSessionModeState(response);
      if (modeState !== undefined) {
        yield* Ref.set(context.modeStateRef, modeState);
      }
      if (response.configOptions != null) {
        yield* context.processSessionUpdate({
          sessionId: started.sessionId,
          update: { sessionUpdate: "config_option_update", configOptions: response.configOptions },
        });
      } else if (modeState !== undefined) {
        yield* context.processSessionUpdate({
          sessionId: started.sessionId,
          update: { sessionUpdate: "current_mode_update", currentModeId: modeState.currentModeId },
        });
      }
      yield* Queue.offer(context.eventQueue, { _tag: "SessionSetupAdopted", result });
    });
    yield* Fiber.join(lateFiber).pipe(
      Effect.flatMap(
        Option.match({
          onNone: () =>
            Effect.fail(
              new EffectAcpErrors.AcpTransportError({
                operation: "call-rpc",
                method: "session/load",
                detail: "session/load timed out after replay idle",
                cause: undefined,
              }),
            ),
          onSome: (response) =>
            context.notificationSemaphore.withPermit(adoptLateResponse(response)).pipe(
              Effect.andThen(
                context.logRequest({
                  method: "session/load",
                  payload,
                  status: "succeeded",
                  result: response,
                }),
              ),
            ),
        }),
      ),
      // Supersession and shutdown interrupt the request; only a real failure
      // or timeout is worth a failed log.
      Effect.onError((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.void
          : context
              .logRequest({ method: "session/load", payload, status: "failed", cause })
              .pipe(Effect.ignore),
      ),
      Effect.ignore,
      Effect.forkIn(context.runtimeScope),
    );
  });

  const runLoadSessionWithReplayIdle = (
    loadPayload: EffectAcpSchema.LoadSessionRequest,
    initializeResult: EffectAcpSchema.InitializeResponse,
  ): Effect.Effect<EffectAcpSchema.LoadSessionResponse, EffectAcpErrors.AcpError> =>
    context.sessionLoadSemaphore.withPermits(1)(
      Effect.gen(function* () {
        const sessionLoadTimeout = Duration.fromInputUnsafe(
          context.options.sessionLoadTimeout ?? defaultSessionLoadTimeout,
        );
        const sessionLoadReplayIdleGap = Duration.fromInputUnsafe(
          context.options.sessionLoadReplayIdleGap ?? defaultSessionLoadReplayIdleGap,
        );

        yield* Ref.set(
          context.sessionLoadGateRef,
          Option.some({
            active: true,
            sessionId: loadPayload.sessionId,
            lastActivityAtMillis: undefined,
            lastUpdateAtNanos: yield* Clock.monotonicTimeNanos,
            idleGap: sessionLoadReplayIdleGap,
            initializeResult,
          }),
        );

        yield* cancelLateSessionLoad;
        return yield* Effect.gen(function* () {
          yield* context.logRequest({
            method: "session/load",
            payload: loadPayload,
            status: "started",
          });

          // A long history can replay for longer than the timeout, so it counts from the loading
          // session's last update, not from the request. A cleared gate stops extending it.
          const replayWentQuiet = Effect.gen(function* () {
            let lastUpdateAtNanos = yield* Clock.monotonicTimeNanos;
            while (true) {
              const gate = yield* Ref.get(context.sessionLoadGateRef);
              if (Option.isSome(gate) && gate.value.sessionId === loadPayload.sessionId) {
                lastUpdateAtNanos = gate.value.lastUpdateAtNanos;
              }
              const quietNanos = (yield* Clock.monotonicTimeNanos) - lastUpdateAtNanos;
              const remainingNanos = Duration.toNanosUnsafe(sessionLoadTimeout) - quietNanos;
              if (remainingNanos <= 0n) return Option.none<EffectAcpSchema.LoadSessionResponse>();
              yield* Effect.sleep(Duration.nanos(remainingNanos));
            }
          });
          // Forked so a replay-idle win leaves the request running; the timeout
          // still bounds it and the runtime scope cancels it on shutdown.
          const responseFiber = yield* Effect.raceFirst(
            context.acp.agent.loadSession(loadPayload).pipe(Effect.asSome),
            replayWentQuiet,
          ).pipe(Effect.forkIn(context.runtimeScope));
          const awaitResponse = Fiber.join(responseFiber).pipe(
            Effect.map(Option.map((response) => ({ response, provisional: false }))),
          );
          const loadOrReplayIdle =
            context.options.sessionLoadReplayIdleReadiness === true
              ? Effect.gen(function* () {
                  const idleFiber = yield* waitForSessionLoadReplayIdle({
                    gateRef: context.sessionLoadGateRef,
                  }).pipe(Effect.forkIn(context.runtimeScope));
                  return yield* Effect.raceFirst(
                    awaitResponse,
                    Fiber.join(idleFiber).pipe(
                      Effect.map((response) => Option.some({ response, provisional: true })),
                    ),
                  ).pipe(Effect.ensuring(Fiber.interrupt(idleFiber).pipe(Effect.ignore)));
                })
              : awaitResponse;
          const loaded = yield* loadOrReplayIdle.pipe(
            Effect.flatMap((result) =>
              Effect.fromOption(
                result,
                () =>
                  new EffectAcpErrors.AcpTransportError({
                    operation: "call-rpc",
                    method: "session/load",
                    detail: "session/load timed out waiting for RPC response or replay idle gap",
                    cause: undefined,
                  }),
              ),
            ),
            Effect.onExit((exit) =>
              Exit.isSuccess(exit) && exit.value.provisional
                ? Effect.void
                : Fiber.interrupt(responseFiber).pipe(Effect.ignore),
            ),
            Effect.tap(({ response }) =>
              context.logRequest({
                method: "session/load",
                payload: loadPayload,
                status: "succeeded",
                result: response,
              }),
            ),
            Effect.onError((cause) =>
              context
                .logRequest({
                  method: "session/load",
                  payload: loadPayload,
                  status: "failed",
                  cause,
                })
                .pipe(Effect.ignore),
            ),
          );

          const gate = yield* Ref.get(context.sessionLoadGateRef);
          const candidateConfigOptions = Option.isSome(gate)
            ? gate.value.candidateConfigOptions
            : undefined;
          const response =
            loaded.response.configOptions == null && candidateConfigOptions !== undefined
              ? { ...loaded.response, configOptions: candidateConfigOptions }
              : loaded.response;
          if (loaded.provisional) {
            yield* Ref.set(
              context.lateSessionLoadRef,
              Option.some({ payload: loadPayload, provisional: response, response: responseFiber }),
            );
          }
          return response;
        }).pipe(Effect.ensuring(Ref.set(context.sessionLoadGateRef, Option.none())));
      }),
    );

  return {
    cancelLateSessionLoad,
    followLateSessionLoad,
    runLoadSessionWithReplayIdle,
  };
}
