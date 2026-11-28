import { THREAD_ID_ENV } from "@hobotnica/shared/mcpIdentity";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";

export const AGENT_THREAD_ENV = THREAD_ID_ENV;

export interface AgentCommandStopWatcher {
  readonly variable: string;
  readonly onStop: (command: string) => Effect.Effect<void>;
  readonly onStopAbandoned: (command: string) => Effect.Effect<void>;
}

export class PortDiscovery extends Context.Service<
  PortDiscovery,
  {
    readonly trackAgent: () => () => void;
    readonly watchAgentCommandStops: (
      watcher: AgentCommandStopWatcher,
    ) => Effect.Effect<void, never, Scope.Scope>;
  }
>()("hobotnica/preview/PortScanner/PortDiscovery") {}

const noopPortDiscovery = PortDiscovery.of({
  trackAgent: () => () => undefined,
  watchAgentCommandStops: Effect.fnUntraced(function* () {}),
});

export const layer = Layer.succeed(PortDiscovery, noopPortDiscovery);

export const layerTest = layer;
