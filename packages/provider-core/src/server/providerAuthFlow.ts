import {
  ProviderAuthMethod,
  ProviderSetupError,
  type ProviderAuthInteraction,
  type ProviderAuthResponse,
  type ProviderAuthState,
  type ProviderInstanceId,
} from "@hobotnica/contracts";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Scope from "effect/Scope";
import * as PubSub from "effect/PubSub";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import type * as ProviderAuth from "./auth.ts";

type BrowserCallback =
  | ((callbackUrl: string) => Effect.Effect<void, ProviderSetupError>)
  | {
      /** Validate under the flow lock and return the delivery to run outside it. */
      readonly prepare: (
        callbackUrl: string,
      ) => Effect.Effect<Effect.Effect<void, ProviderSetupError>, ProviderSetupError>;
      readonly verifyingMessage?: string;
    };

export interface ProviderAuthFlowContext {
  readonly flowId: string;
  readonly expiresAt: number;
  readonly returnUrl?: string;
  readonly callbackMode?: "server" | "client";
  readonly setInteraction: (
    interaction: ProviderAuthInteraction,
    respond?: (response: ProviderAuthResponse) => Effect.Effect<void, ProviderSetupError>,
    complete?: BrowserCallback,
    display?: { readonly authorizationUrl?: string; readonly message?: string },
  ) => Effect.Effect<void>;
  readonly verifying: (message?: string) => Effect.Effect<void>;
  readonly setStartingMessage: (message: string) => Effect.Effect<void>;
  readonly setTimeoutMessage: (message: string) => Effect.Effect<void>;
}

const isSetupError = Schema.is(ProviderSetupError);
const methodsEqual = Schema.toEquivalence(Schema.optional(Schema.Array(ProviderAuthMethod)));

const failureMessage = (cause: Cause.Cause<ProviderSetupError>) => {
  const error = Cause.findErrorOption(cause);
  return Option.isSome(error) && isSetupError(error.value)
    ? error.value.detail
    : "Sign-in failed. Start again.";
};

/** Hides another client's in-flight sign-in details from a viewer that does not own the flow. */
function providerAuthStateForViewer(
  state: ProviderAuthState,
  owner: string | null,
  viewer: string,
  busy: boolean,
): ProviderAuthState {
  if (owner === null || owner === viewer) return state;
  return {
    ...state,
    flowId: null,
    authorizationUrl: null,
    interaction: null,
    expiresAt: null,
    ...(busy ? { message: "Sign-in is in progress in another client." } : {}),
  };
}

interface Flow {
  readonly id: string;
  readonly owner: string;
  readonly expiresAt: number;
  readonly selectedMethodId: string | undefined;
  readonly callbackFailure: Deferred.Deferred<never, ProviderSetupError>;
  timeoutMessage: string;
  complete?: BrowserCallback | undefined;
  fiber?: Fiber.Fiber<void>;
  callbackFiber?: Fiber.Fiber<void, ProviderSetupError>;
  responseFiber?: Fiber.Fiber<void, ProviderSetupError>;
  respond:
    | ((response: ProviderAuthResponse) => Effect.Effect<void, ProviderSetupError>)
    | undefined;
}

export const make = Effect.fn("ProviderAuthFlow.make")(function* (options: {
  readonly instanceId: ProviderInstanceId;
  readonly credentialBinding?: ProviderAuth.ProviderAuthController["credentialBinding"];
  readonly methods: Effect.Effect<
    ReadonlyArray<ProviderAuthMethod> | undefined,
    ProviderSetupError
  >;
  readonly defaultMethodId?: string;
  /** Resolve configured methods independently of the options shown to clients. */
  readonly resolveMethod?: (
    selectedMethodId: string | undefined,
  ) => Effect.Effect<string, ProviderSetupError>;
  readonly startingMessage?: (methodId: string | undefined) => string;
  readonly refreshMethodsAfterAuth?: boolean;
  readonly refreshMethodsOnSubscribe?: boolean;
  /** Fail with ProviderSetupError containing safe text for the user, never native token data. */
  readonly authenticate: (
    methodId: string,
    context: ProviderAuthFlowContext,
  ) => Effect.Effect<void | string, ProviderSetupError, Scope.Scope>;
  readonly logout: Effect.Effect<void | string, ProviderSetupError>;
  readonly logoutInInstanceScope?: boolean;
  readonly logoutTimeout?: { readonly duration: Duration.Input; readonly detail: string };
  readonly stopSessionsOnClose?: boolean;
  readonly removeMethod?: (methodId: string) => Effect.Effect<void, ProviderSetupError>;
  readonly timeoutMs?: number;
}) {
  const scope = yield* Scope.Scope;
  const random = yield* SecureRandom.SecureRandom;
  const lock = yield* Semaphore.make(1);
  const closed = yield* Deferred.make<void>();
  const timeoutMs = options.timeoutMs ?? 300_000;
  const empty: ProviderAuthState = {
    instanceId: options.instanceId,
    phase: "idle",
    flowId: null,
    authorizationUrl: null,
    expiresAt: null,
    message: null,
    interaction: null,
    credentialOwner: options.credentialBinding?.owner === "t3" ? "hobotnica" : "provider",
  };
  const snapshot = yield* SubscriptionRef.make({ owner: null as string | null, state: empty });
  // Discovery and the initial subscription replay do not change credentials. A failed
  // or cancelled login can still have written credentials before it stopped.
  const credentialChanges = yield* Effect.acquireRelease(PubSub.sliding<void>(1), PubSub.shutdown);
  const notifyCredentialChange = PubSub.publish(credentialChanges, undefined);
  let active: Flow | undefined;
  let operation: "idle" | "auth" | "stopping" | "closed" = "idle";
  const sessions = new Map<Scope.Closeable, Effect.Effect<void>>();
  const stopOwnedSessions = Effect.suspend(() =>
    Effect.forEach(Array.from(sessions.values()), (stop) => stop, {
      discard: true,
      concurrency: "unbounded",
    }),
  );
  const publish = (flow: Flow, patch: Partial<ProviderAuthState>) =>
    SubscriptionRef.updateSome(snapshot, (current) =>
      active === flow
        ? Option.some({
            owner: flow.owner,
            state: { ...current.state, ...patch },
          })
        : Option.none(),
    );

  const setupError = (operation: string, detail: string) =>
    new ProviderSetupError({ instanceId: options.instanceId, operation, detail });
  const requireFlow = Effect.fnUntraced(function* (
    owner: string,
    id: string,
    operationName: string,
  ) {
    if (
      operation !== "auth" ||
      !active ||
      active.owner !== owner ||
      active.id !== id ||
      (yield* Clock.currentTimeMillis) >= active.expiresAt
    ) {
      return yield* setupError(operationName, "This sign-in is no longer active in this client.");
    }
    return active;
  });

  const refreshMethods = options.methods.pipe(
    Effect.flatMap((methods) =>
      SubscriptionRef.updateSome(snapshot, (current) =>
        methods === undefined || methodsEqual(current.state.methods, methods)
          ? Option.none()
          : Option.some({ ...current, state: { ...current.state, methods } }),
      ),
    ),
    Effect.catch((error) =>
      SubscriptionRef.update(snapshot, (current) => ({
        ...current,
        state: { ...current.state, methods: current.state.methods ?? [], message: error.detail },
      })),
    ),
  );
  if (!options.refreshMethodsOnSubscribe) yield* refreshMethods.pipe(Effect.forkIn(scope));

  const interruptFlow = Effect.fnUntraced(function* (flow: Flow | undefined) {
    if (flow?.callbackFiber) yield* Fiber.interrupt(flow.callbackFiber);
    if (flow?.responseFiber) yield* Fiber.interrupt(flow.responseFiber);
    if (flow?.fiber) yield* Fiber.interrupt(flow.fiber);
  });
  const reopen = Effect.sync(() => {
    if (operation === "stopping") operation = "idle";
  });
  const clearStaleFailure = SubscriptionRef.updateSome(snapshot, (current) =>
    operation === "idle" &&
    (current.state.phase === "failed" || current.state.phase === "cancelled")
      ? Option.some({
          owner: null,
          state: {
            ...empty,
            ...(current.state.methods === undefined ? {} : { methods: current.state.methods }),
          },
        })
      : Option.none(),
  );

  const withAccess = <A, E, R>(task: Effect.Effect<A, E, R>, stop?: Effect.Effect<void>) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const parent = yield* Scope.Scope;
        const { child, fiber } = yield* lock.withPermit(
          Effect.gen(function* () {
            if (operation !== "idle")
              return yield* setupError(
                "session",
                "Provider sign-in is changing. Try again after it finishes.",
              );
            const child = yield* Scope.make();
            const close = Scope.close(child, Exit.void);
            sessions.set(child, stop ? close.pipe(Effect.ensuring(stop)) : close);
            yield* Scope.addFinalizer(
              child,
              Effect.sync(() => {
                sessions.delete(child);
              }),
            );
            yield* Scope.addFinalizer(parent, close);
            const fiber = yield* restore(task).pipe(
              Effect.provideService(Scope.Scope, child),
              Effect.forkIn(child),
            );
            return { child, fiber };
          }),
        );
        return yield* restore(Fiber.await(fiber)).pipe(
          Effect.flatten,
          Effect.onError(() => Scope.close(child, Exit.void)),
        );
      }),
    );

  const controller: ProviderAuth.ProviderAuthController &
    Required<Pick<ProviderAuth.ProviderAuthController, "refreshMethods" | "respond">> = {
    ...(options.credentialBinding ? { credentialBinding: options.credentialBinding } : {}),
    refreshMethods,
    ...(options.removeMethod
      ? {
          removeMethod: Effect.fn("providerAuthFlow.removeMethod")(function* (methodId: string) {
            return yield* lock.withPermit(
              Effect.gen(function* () {
                if (operation !== "idle")
                  return yield* new ProviderSetupError({
                    instanceId: options.instanceId,
                    operation: "removeMethod",
                    detail: "Finish or cancel the existing sign-in first.",
                  });
                yield* options.removeMethod!(methodId);
                const methods = yield* options.methods;
                const state = { ...empty, ...(methods === undefined ? {} : { methods }) };
                yield* SubscriptionRef.set(snapshot, { owner: null, state });
                return state;
              }),
            );
          }, Effect.uninterruptible),
        }
      : {}),
    invalidate: lock.withPermit(
      Effect.gen(function* () {
        if (operation !== "idle") return;
        yield* stopOwnedSessions;
        yield* SubscriptionRef.set(snapshot, {
          owner: null,
          state: {
            ...empty,
            methods: snapshot.value.state.methods ?? [],
            message: "This provider's shared sign-in changed.",
          },
        });
        yield* notifyCredentialChange;
      }),
    ),
    isChangingCredentials: Effect.sync(() => operation !== "idle"),
    withAccess,
    start: (owner, stopSessions = Effect.void, selectedMethodId, returnUrl, callbackMode) =>
      lock.withPermit(
        Effect.gen(function* () {
          const resolvedMethod = options.resolveMethod
            ? yield* options.resolveMethod(selectedMethodId)
            : undefined;
          if (
            operation === "auth" &&
            active?.owner === owner &&
            active.selectedMethodId === resolvedMethod
          )
            return snapshot.value.state;
          if (operation !== "idle")
            return yield* new ProviderSetupError({
              instanceId: options.instanceId,
              operation: "start",
              detail: "Provider setup is already in progress.",
            });
          const id = yield* random.uuidV4().pipe(
            Effect.mapError(
              () =>
                new ProviderSetupError({
                  instanceId: options.instanceId,
                  operation: "start",
                  detail: "Could not start sign-in. Try again.",
                }),
            ),
          );
          const flow: Flow = {
            id,
            owner,
            expiresAt: (yield* Clock.currentTimeMillis) + timeoutMs,
            selectedMethodId: resolvedMethod,
            callbackFailure: yield* Deferred.make<never, ProviderSetupError>(),
            timeoutMessage: "Sign-in expired. Start again.",
            respond: undefined,
          };
          active = flow;
          operation = "auth";
          const state: ProviderAuthState = {
            ...empty,
            ...(snapshot.value.state.methods === undefined
              ? {}
              : { methods: snapshot.value.state.methods }),
            phase: "starting",
            flowId: id,
            expiresAt: DateTime.formatIso(DateTime.makeUnsafe(flow.expiresAt)),
            message: options.startingMessage?.(resolvedMethod) ?? "Starting sign-in.",
          };
          yield* SubscriptionRef.set(snapshot, { owner, state });
          flow.fiber = yield* Effect.gen(function* () {
            const methods = yield* options.methods;
            if (methods !== undefined) yield* publish(flow, { methods });
            const methodId =
              resolvedMethod ?? selectedMethodId ?? options.defaultMethodId ?? methods?.[0]?.id;
            if (
              !methodId ||
              (!resolvedMethod && !methods?.some((method) => method.id === methodId))
            )
              return yield* setupError(
                "start",
                "The provider did not advertise this sign-in method.",
              );
            yield* stopSessions.pipe(Effect.ensuring(stopOwnedSessions));
            const message = yield* options.authenticate(methodId, {
              flowId: id,
              expiresAt: flow.expiresAt,
              ...(returnUrl ? { returnUrl } : {}),
              ...(callbackMode ? { callbackMode } : {}),
              // Terminal sign-in updates this for every output chunk within the auth operation.
              setInteraction: Effect.fnUntraced(
                function* (interaction, respond, complete, display) {
                  if (active !== flow || operation !== "auth") return;
                  flow.respond = respond;
                  flow.complete = complete;
                  yield* publish(flow, {
                    phase: "waiting",
                    interaction,
                    authorizationUrl:
                      display?.authorizationUrl ??
                      (interaction.type === "browser" || interaction.type === "deviceCode"
                        ? interaction.url
                        : null),
                    message: display?.message ?? "Complete sign-in to continue.",
                  });
                },
              ),
              verifying: Effect.fnUntraced(function* (message) {
                flow.respond = undefined;
                flow.complete = undefined;
                yield* publish(flow, {
                  phase: "verifying",
                  interaction: null,
                  authorizationUrl: null,
                  message: message ?? "Checking provider sign-in.",
                });
              }),
              setStartingMessage: (message) =>
                SubscriptionRef.updateSome(snapshot, (current) =>
                  active === flow && current.state.phase === "starting"
                    ? Option.some({ ...current, state: { ...current.state, message } })
                    : Option.none(),
                ),
              setTimeoutMessage: (message) =>
                Effect.sync(() => {
                  flow.timeoutMessage = message;
                }),
            });
            if (flow.callbackFiber) yield* Fiber.join(flow.callbackFiber);
            return message;
          }).pipe(
            Effect.scoped,
            Effect.raceFirst(Deferred.await(flow.callbackFailure)),
            Effect.timeoutOrElse({
              duration: timeoutMs,
              orElse: () => Effect.fail(setupError("start", flow.timeoutMessage)),
            }),
            Effect.exit,
            Effect.flatMap((result) =>
              Effect.gen(function* () {
                const finishing = yield* lock.withPermit(
                  Effect.sync(() => {
                    if (active !== flow) return false;
                    operation = "stopping";
                    return true;
                  }),
                );
                if (!finishing) return;
                if (flow.responseFiber) yield* Fiber.interrupt(flow.responseFiber);
                if (flow.callbackFiber && !(yield* Deferred.isDone(flow.callbackFailure)))
                  yield* Fiber.interrupt(flow.callbackFiber);
                yield* lock.withPermit(
                  Effect.gen(function* () {
                    if (active !== flow) return;
                    if (options.refreshMethodsAfterAuth) yield* refreshMethods;
                    yield* publish(flow, {
                      phase: Exit.isSuccess(result) ? "succeeded" : "failed",
                      interaction: null,
                      authorizationUrl: null,
                      expiresAt: null,
                      message: Exit.isSuccess(result)
                        ? (result.value ?? "Sign-in complete.")
                        : failureMessage(result.cause),
                    });
                    active = undefined;
                    operation = "idle";
                    yield* notifyCredentialChange;
                  }),
                );
              }),
            ),
            Effect.interruptible,
            Effect.forkIn(scope),
          );
          return state;
        }).pipe(Effect.uninterruptible),
      ),
    respond: (owner, input) =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const { flow, fiber, ready, state } = yield* lock.withPermit(
            Effect.gen(function* () {
              const flow = yield* requireFlow(owner, input.flowId, "respond");
              const interaction = snapshot.value.state.interaction;
              if (
                !interaction ||
                interaction.id !== input.interactionId ||
                interaction.type !== input.response.type ||
                !flow.respond
              )
                return yield* new ProviderSetupError({
                  instanceId: options.instanceId,
                  operation: "respond",
                  detail: "This sign-in interaction is no longer available.",
                });
              if (flow.responseFiber)
                return yield* new ProviderSetupError({
                  instanceId: options.instanceId,
                  operation: "respond",
                  detail: "A sign-in response is already in progress.",
                });
              const ready = yield* Deferred.make<void>();
              const callback = flow.respond;
              const fiber = yield* Deferred.await(ready).pipe(
                Effect.andThen(Effect.suspend(() => callback(input.response))),
                Effect.interruptible,
                Effect.forkIn(scope),
              );
              flow.responseFiber = fiber;
              return { flow, fiber, ready, state: snapshot.value.state };
            }),
          );
          yield* Deferred.succeed(ready, undefined);
          yield* restore(Fiber.join(fiber)).pipe(
            Effect.onInterrupt(() => Fiber.interrupt(fiber).pipe(Effect.asVoid)),
            Effect.ensuring(
              lock.withPermit(
                Effect.sync(() => {
                  if (flow.responseFiber === fiber) delete flow.responseFiber;
                }),
              ),
            ),
          );
          return snapshot.value.state.flowId === flow.id ? snapshot.value.state : state;
        }),
      ),
    complete: (owner, input) =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const claimed = yield* lock.withPermit(
            Effect.gen(function* () {
              const flow = yield* requireFlow(owner, input.flowId, "complete");
              const { phase, interaction } = snapshot.value.state;
              const complete = flow.complete;
              if (
                phase !== "waiting" ||
                interaction?.type !== "browser" ||
                !interaction.acceptsCallback ||
                !complete
              )
                return yield* setupError(
                  "complete",
                  "This sign-in does not accept a redirect URL.",
                );
              if (typeof complete === "function") {
                yield* restore(complete(input.callbackUrl));
                return { state: snapshot.value.state };
              }

              const delivery = yield* complete.prepare(input.callbackUrl);
              if (flow.complete !== complete || snapshot.value.state.phase !== "waiting")
                return yield* setupError(
                  "complete",
                  "This sign-in no longer accepts a redirect URL.",
                );
              flow.complete = undefined;
              flow.respond = undefined;
              const ready = yield* Deferred.make<void>();
              const fiber = yield* Deferred.await(ready).pipe(
                Effect.andThen(delivery),
                Effect.catchDefect(() =>
                  Effect.fail(
                    setupError("complete", "The sign-in response could not be delivered."),
                  ),
                ),
                Effect.tapError((error) => Deferred.fail(flow.callbackFailure, error)),
                Effect.interruptible,
                Effect.forkIn(scope),
              );
              flow.callbackFiber = fiber;
              yield* publish(flow, {
                phase: "verifying",
                authorizationUrl: null,
                interaction: null,
                message: complete.verifyingMessage ?? "Checking provider sign-in.",
              });
              return { state: snapshot.value.state, ready, fiber };
            }),
          );
          if (claimed.fiber) {
            yield* Deferred.succeed(claimed.ready, undefined);
            const result = yield* restore(Fiber.await(claimed.fiber));
            if (Exit.isFailure(result)) {
              const failure = Cause.findErrorOption(result.cause);
              return yield* Option.isSome(failure)
                ? failure.value
                : setupError("complete", "The sign-in response could not be delivered.");
            }
          }
          return claimed.state;
        }),
      ),
    cancel: Effect.fn("providerAuthFlow.cancel")(function* (owner, id) {
      const { flow, state } = yield* lock.withPermit(
        Effect.gen(function* () {
          const flow = yield* requireFlow(owner, id, "cancel");
          yield* publish(flow, {
            phase: "cancelled",
            interaction: null,
            authorizationUrl: null,
            expiresAt: null,
            message: "Sign-in cancelled.",
          });
          active = undefined;
          operation = "stopping";
          return { flow, state: snapshot.value.state };
        }),
      );
      yield* interruptFlow(flow);
      yield* reopen;
      yield* notifyCredentialChange;
      return state;
    }, Effect.uninterruptible),
    logout: Effect.fn("providerAuthFlow.logout")(function* (stopSessions) {
      const flow = yield* lock.withPermit(
        Effect.gen(function* () {
          if (operation !== "idle" && operation !== "auth")
            return yield* new ProviderSetupError({
              instanceId: options.instanceId,
              operation: "logout",
              detail: "Provider setup is already stopping.",
            });
          const flow = active;
          if (flow) {
            yield* publish(flow, {
              phase: "cancelled",
              interaction: null,
              authorizationUrl: null,
              expiresAt: null,
              message: "Sign-in cancelled by sign-out.",
            });
          }
          operation = "stopping";
          active = undefined;
          return flow;
        }),
      );
      const stopRemaining = interruptFlow(flow).pipe(Effect.andThen(stopOwnedSessions));
      const signOut = stopSessions.pipe(
        Effect.ensuring(stopRemaining),
        Effect.andThen(options.logout),
      );
      const boundedSignOut =
        options.logoutTimeout === undefined
          ? signOut
          : signOut.pipe(
              Effect.timeoutOrElse({
                duration: options.logoutTimeout.duration,
                orElse: () => Effect.fail(setupError("logout", options.logoutTimeout!.detail)),
              }),
            );
      const result = yield* (
        options.logoutInInstanceScope || options.logoutTimeout !== undefined
          ? Effect.interruptible(boundedSignOut)
          : boundedSignOut
      ).pipe(Effect.exit);
      if (options.refreshMethodsAfterAuth) yield* refreshMethods;
      const state: ProviderAuthState = {
        ...empty,
        ...(snapshot.value.state.methods === undefined
          ? {}
          : { methods: snapshot.value.state.methods }),
        phase: Exit.isSuccess(result) ? "idle" : "failed",
        message: Exit.isSuccess(result)
          ? (result.value ?? "Signed out.")
          : "Could not sign out. Try again.",
      };
      yield* lock.withPermit(
        Effect.gen(function* () {
          yield* SubscriptionRef.set(snapshot, { owner: null, state });
          yield* reopen;
          yield* notifyCredentialChange;
        }),
      );
      if (Exit.isFailure(result)) return yield* Effect.failCause(result.cause);
      return state;
    }, Effect.uninterruptible),
    subscribe: (owner) => {
      const changes = SubscriptionRef.changes(snapshot).pipe(
        Stream.map((current) =>
          providerAuthStateForViewer(current.state, current.owner, owner, active !== undefined),
        ),
      );
      return (
        options.refreshMethodsOnSubscribe
          ? Stream.unwrap(Effect.as(refreshMethods, changes))
          : changes
      ).pipe(Stream.interruptWhen(Deferred.await(closed)));
    },
  };
  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      const flow = yield* lock.withPermit(
        Effect.sync(() => {
          operation = "closed";
          const flow = active;
          active = undefined;
          return flow;
        }),
      );
      yield* interruptFlow(flow);
      // Settings rebuild instances; admitted sessions sharing this binding retain their own scopes.
      if (options.stopSessionsOnClose) yield* stopOwnedSessions;
      yield* Deferred.succeed(closed, undefined);
    }),
  );
  return {
    ...controller,
    credentialChanges: Stream.fromPubSub(credentialChanges),
    withAccess,
    clearStaleFailure,
    logout: options.logoutInInstanceScope
      ? (stopSessions: Parameters<typeof controller.logout>[0]) =>
          controller.logout(stopSessions).pipe(Effect.forkIn(scope), Effect.flatMap(Fiber.join))
      : controller.logout,
  };
});
