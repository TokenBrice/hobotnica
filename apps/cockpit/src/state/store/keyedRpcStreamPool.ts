import type { WireWsStreamRpcMap, WireWsStreamRpcTag } from "@hobotnica/contracts/cockpitWireTypes";

import {
  CockpitRpcError,
  type CockpitRpcClient,
  type RpcStreamHandlers,
  type RpcSubscriptionHandle,
} from "../../wire/rpcClient.ts";
import { isReportableStreamError } from "./storeHelpers.ts";

interface KeyedStreamHandlers<Tag extends WireWsStreamRpcTag> {
  readonly onValue: (value: WireWsStreamRpcMap[Tag]["response"]) => void;
  readonly onEnd?: () => void;
  /** A reportable failure ended this handle; disconnects stay silent and reattach instead. */
  readonly onError?: (error: CockpitRpcError) => void;
}

interface KeyedRpcStreamPoolOptions<Tag extends WireWsStreamRpcTag, Desired> {
  readonly tag: Tag;
  readonly getClient: () => CockpitRpcClient | null;
  readonly payload: (key: string, desired: Desired) => WireWsStreamRpcMap[Tag]["payload"];
  readonly handlers: (key: string, desired: Desired) => KeyedStreamHandlers<Tag>;
  readonly onReportableError: (error: CockpitRpcError) => void;
  /** Resubscribe a key that already has a live handle (fresh cursor) instead of keeping it. */
  readonly replaceLive: boolean;
  /** Ref-counted pools keep the desired count after a stream failure; one-shot pools drop it. */
  readonly keepDesiredOnError: boolean;
  /** One-shot pools forget the desired key once its stream ends. */
  readonly dropDesiredOnEnd: boolean;
}

/**
 * Per-key WS stream subscriptions with the desired set kept apart from the live handles,
 * so a reconnect reattaches every desired key and a disconnect only forgets handles.
 */
export class KeyedRpcStreamPool<Tag extends WireWsStreamRpcTag, Desired> {
  readonly desired = new Map<string, Desired>();
  private readonly handles = new Map<string, RpcSubscriptionHandle>();
  private readonly options: KeyedRpcStreamPoolOptions<Tag, Desired>;

  constructor(options: KeyedRpcStreamPoolOptions<Tag, Desired>) {
    this.options = options;
  }

  want(key: string, desired: Desired): void {
    this.desired.set(key, desired);
    this.attach(key);
  }

  attach(key: string): void {
    const { options } = this;
    const client = options.getClient();
    const desired = this.desired.get(key);
    if (client === null || client.connectionState !== "connected" || desired === undefined) return;
    const live = this.handles.get(key);
    if (live !== undefined) {
      if (!options.replaceLive) return;
      this.handles.delete(key);
      live.unsubscribe();
    }
    const handlers = options.handlers(key, desired);
    const handle = this.subscribe(client, key, desired, {
      onValue: handlers.onValue,
      onEnd: () => {
        if (this.handles.get(key) !== handle) return;
        this.handles.delete(key);
        if (options.dropDesiredOnEnd) this.desired.delete(key);
        handlers.onEnd?.();
      },
      onError: (error) => {
        if (this.handles.get(key) !== handle) return;
        this.handles.delete(key);
        if (!isReportableStreamError(error, options.getClient())) return;
        if (!options.keepDesiredOnError) this.desired.delete(key);
        handlers.onError?.(error);
        options.onReportableError(error);
      },
    });
    if (handle !== null) this.handles.set(key, handle);
  }

  /** Null while the socket is closing: the key stays desired and reattaches on reconnect. */
  private subscribe(
    client: CockpitRpcClient,
    key: string,
    desired: Desired,
    handlers: RpcStreamHandlers<WireWsStreamRpcMap[Tag]["response"]>,
  ): RpcSubscriptionHandle | null {
    const { tag, payload } = this.options;
    try {
      return client.subscribe(tag, payload(key, desired), handlers);
    } catch (error) {
      if (error instanceof CockpitRpcError && error.kind === "disconnected") return null;
      throw error;
    }
  }

  /** Stops wanting `key` and closes its stream. */
  drop(key: string): void {
    this.desired.delete(key);
    this.handles.get(key)?.unsubscribe();
    this.handles.delete(key);
  }

  reattachAll(): void {
    for (const key of this.desired.keys()) this.attach(key);
  }

  /** The socket is gone: its handles are dead, but the desired keys reattach on reconnect. */
  forgetHandles(): void {
    this.handles.clear();
  }

  clear(clearDesired: boolean): void {
    for (const handle of this.handles.values()) handle.unsubscribe();
    this.handles.clear();
    if (clearDesired) this.desired.clear();
  }

  retain(this: KeyedRpcStreamPool<Tag, number>, key: string): void {
    this.want(key, (this.desired.get(key) ?? 0) + 1);
  }

  release(this: KeyedRpcStreamPool<Tag, number>, key: string): void {
    const count = this.desired.get(key) ?? 0;
    if (count <= 1) this.drop(key);
    else this.desired.set(key, count - 1);
  }
}
