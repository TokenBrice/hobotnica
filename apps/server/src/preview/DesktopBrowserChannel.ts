import type { PreviewAutomationLoadError } from "@hobotnica/contracts";
import * as Context from "effect/Context";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

export interface DesktopTabKey {
  readonly threadId: string;
  readonly tabId: string;
}

export class DesktopBrowserChannel extends Context.Service<
  DesktopBrowserChannel,
  {
    readonly available: boolean;
    readonly awaitAttached: (key: DesktopTabKey, timeout: Duration.Input) => Effect.Effect<boolean>;
    readonly detached: Stream.Stream<DesktopTabKey>;
    readonly attached: Stream.Stream<DesktopTabKey>;
    readonly isAttached: (key: DesktopTabKey) => Effect.Effect<boolean>;
    readonly isShown: (key: DesktopTabKey) => boolean;
    readonly awaitShown: (key: DesktopTabKey, timeout: Duration.Input) => Effect.Effect<boolean>;
    readonly loadFailure: (key: DesktopTabKey) => PreviewAutomationLoadError | undefined;
    readonly endpoint: (key: DesktopTabKey) => Effect.Effect<string, never, Scope.Scope>;
    readonly pointer: (
      key: DesktopTabKey,
      pointer: { readonly phase: "move" | "click"; readonly x: number; readonly y: number },
    ) => Effect.Effect<void>;
    readonly turn: (threadId: string, active: boolean) => Effect.Effect<void>;
  }
>()("hobotnica/preview/DesktopBrowserChannel") {}

export const layer = Layer.succeed(
  DesktopBrowserChannel,
  DesktopBrowserChannel.of({
    available: false,
    awaitAttached: Effect.fn("DesktopBrowserChannel.awaitAttached")(function () {
      return Effect.succeed(false);
    }),
    detached: Stream.empty,
    attached: Stream.empty,
    isAttached: Effect.fn("DesktopBrowserChannel.isAttached")(function () {
      return Effect.succeed(false);
    }),
    endpoint: Effect.fn("DesktopBrowserChannel.endpoint")(function () {
      return Effect.die("No desktop app is attached to this server.");
    }),
    turn: Effect.fn("DesktopBrowserChannel.turn")(function () {
      return Effect.void;
    }),
    pointer: Effect.fn("DesktopBrowserChannel.pointer")(function () {
      return Effect.void;
    }),
    isShown: () => false,
    awaitShown: Effect.fn("DesktopBrowserChannel.awaitShown")(function () {
      return Effect.succeed(false);
    }),
    loadFailure: () => undefined,
  }),
);
