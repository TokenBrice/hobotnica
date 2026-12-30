import type { WireWsStreamRpcMap, WireWsStreamRpcTag } from "@hobotnica/contracts/cockpitWireTypes";

import {
  CockpitRpcError,
  computeReconnectDelayMs,
  type CockpitRpcClient,
  type RpcStreamHandlers,
  type RpcSubscriptionHandle,
} from "../wire/rpcClient.ts";

export class ManagedRpcStream<Tag extends WireWsStreamRpcTag> {
  private handle: RpcSubscriptionHandle | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private retryAttempt = 0;
  // Served frames reset retryAttempt, so a frame that keeps throwing needs its own backoff.
  private handlerFailures = 0;
  private generation = 0;

  private readonly tag: Tag;

  constructor(tag: Tag) {
    this.tag = tag;
  }

  get active(): boolean {
    return this.handle !== null;
  }

  start(
    client: CockpitRpcClient,
    payload: WireWsStreamRpcMap[Tag]["payload"],
    handlers: RpcStreamHandlers<WireWsStreamRpcMap[Tag]["response"]> & {
      readonly isTerminal?: (error: CockpitRpcError) => boolean;
    },
    retry: () => void,
  ): void {
    this.cancel();
    const generation = this.generation;
    let ended = false;
    const isCurrent = () => generation === this.generation;
    const finish = (error?: CockpitRpcError) => {
      if (!isCurrent() || ended) return;
      ended = true;
      this.handle = null;
      if (error?.kind === "handler") {
        this.handlerFailures += 1;
        this.retryAttempt = Math.max(this.retryAttempt, this.handlerFailures - 1);
      }
      try {
        if (error === undefined) handlers.onEnd?.();
        else handlers.onError?.(error);
      } finally {
        const terminal =
          error !== undefined &&
          (error.kind === "protocol" ||
            error.tag === "EnvironmentAuthorizationError" ||
            handlers.isTerminal?.(error) === true);
        if (!terminal && isCurrent() && client.connectionState === "connected") {
          this.retryAfterBackoff(client, retry);
        }
      }
    };

    try {
      const onChunkBatch = handlers.onChunkBatch;
      const handle = client.subscribe(this.tag, payload, {
        onValue: (value) => {
          if (!isCurrent() || ended) return;
          this.retryAttempt = 0;
          return handlers.onValue(value);
        },
        ...(onChunkBatch === undefined
          ? {}
          : {
              onChunkBatch: (values) => {
                if (!isCurrent() || ended) return;
                this.retryAttempt = 0;
                return onChunkBatch(values);
              },
            }),
        onEnd: () => finish(),
        onError: finish,
      });
      if (!isCurrent()) handle.unsubscribe();
      else if (!ended) this.handle = handle;
    } catch (error) {
      if (!(error instanceof CockpitRpcError)) throw error;
      finish(error);
    }
  }

  retryAfterBackoff(client: CockpitRpcClient, retry: () => void): void {
    const generation = this.generation;
    const delay = computeReconnectDelayMs(++this.retryAttempt, {
      initialDelayMs: 500,
      maxDelayMs: 5_000,
      jitterRatio: 0,
    });
    this.retryTimer = setTimeout(() => {
      if (generation !== this.generation) return;
      this.retryTimer = null;
      if (client.connectionState === "connected") retry();
    }, delay);
  }

  dispose(): void {
    this.cancel();
    this.retryAttempt = 0;
    this.handlerFailures = 0;
  }

  private cancel(): void {
    this.generation += 1;
    if (this.retryTimer !== null) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.handle?.unsubscribe();
    this.handle = null;
  }
}
