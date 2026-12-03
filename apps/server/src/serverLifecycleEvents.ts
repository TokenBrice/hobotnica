import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

export class ServerLifecycleEvents extends Context.Service<
  ServerLifecycleEvents,
  {
    readonly awaitReady: Effect.Effect<void>;
    readonly markReady: Effect.Effect<void>;
  }
>()("hobotnica/serverLifecycleEvents") {}

export const layer = Layer.effect(
  ServerLifecycleEvents,
  Effect.gen(function* () {
    const ready = yield* Deferred.make<void>();
    return {
      awaitReady: Deferred.await(ready),
      markReady: Deferred.succeed(ready, undefined).pipe(Effect.asVoid),
    };
  }),
);
