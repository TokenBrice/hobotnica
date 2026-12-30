import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { CockpitRpcClient, CockpitRpcError } from "../wire/rpcClient.ts";
import { ManagedRpcStream } from "./managedRpcStream.ts";

function setup() {
  const client = new CockpitRpcClient();
  const connectionState = vi.spyOn(client, "connectionState", "get").mockReturnValue("connected");
  const unsubscribe = vi.fn();
  const subscribe = vi.spyOn(client, "subscribe").mockReturnValue({ requestId: "1", unsubscribe });
  const stream = new ManagedRpcStream("orchestration.subscribeShell");
  const onValue = vi.fn();
  const onError = vi.fn();
  const start = () => stream.start(client, {}, { onValue, onError }, start);
  const latest = () => subscribe.mock.calls.at(-1)![2];
  start();
  return { connectionState, latest, onError, onValue, start, stream, subscribe, unsubscribe };
}

describe("ManagedRpcStream", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("backs off after consecutive ends and resets the delay after data", () => {
    const { latest, onValue, stream, subscribe } = setup();
    latest().onError?.(new CockpitRpcError({ kind: "fail", message: "Retry", retryable: false }));
    vi.advanceTimersByTime(500);
    expect(subscribe).toHaveBeenCalledTimes(2);
    latest().onEnd?.();
    vi.advanceTimersByTime(999);
    expect(subscribe).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(1);
    expect(subscribe).toHaveBeenCalledTimes(3);

    latest().onValue({ kind: "synchronized" });
    expect(onValue).toHaveBeenCalledExactlyOnceWith({ kind: "synchronized" });
    latest().onEnd?.();
    vi.advanceTimersByTime(500);
    expect(subscribe).toHaveBeenCalledTimes(4);
    stream.dispose();
  });

  it.each([
    new CockpitRpcError({
      kind: "fail",
      tag: "EnvironmentAuthorizationError",
      message: "Forbidden",
    }),
    new CockpitRpcError({ kind: "protocol", message: "Malformed exit" }),
  ])("terminates on $message and permits a new start", (error) => {
    const { connectionState, latest, onError, start, stream, subscribe } = setup();
    latest().onError?.(error);
    expect(onError).toHaveBeenCalledExactlyOnceWith(error);
    expect(stream.active).toBe(false);
    vi.advanceTimersByTime(5_000);
    expect(subscribe).toHaveBeenCalledTimes(1);

    start();
    latest().onEnd?.();
    connectionState.mockReturnValue("unauthenticated");
    vi.advanceTimersByTime(500);
    expect(subscribe).toHaveBeenCalledTimes(2);
    connectionState.mockReturnValue("connected");
    start();
    expect(stream.active).toBe(true);
    stream.dispose();
  });

  it("drops callbacks from replaced streams and cancels a pending retry on disposal", () => {
    const { latest, onValue, start, stream, subscribe, unsubscribe } = setup();
    const stale = latest();
    start();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    stale.onValue({ kind: "synchronized" });
    stale.onEnd?.();
    expect(onValue).not.toHaveBeenCalled();

    latest().onEnd?.();
    stream.dispose();
    vi.advanceTimersByTime(5_000);
    expect(subscribe).toHaveBeenCalledTimes(2);
  });

  it("retries a stream whose frame handler throws, backing off while it keeps failing", () => {
    const { latest, stream, subscribe } = setup();
    const failure = new CockpitRpcError({ kind: "handler", message: "bad fold" });
    for (const [delay, calls] of [
      [500, 2],
      [1_000, 3],
      [2_000, 4],
    ] as const) {
      // Each attempt serves a good frame first, which resets the ordinary backoff.
      latest().onValue({ kind: "synchronized" });
      latest().onError?.(failure);
      vi.advanceTimersByTime(delay - 1);
      expect(subscribe).toHaveBeenCalledTimes(calls - 1);
      vi.advanceTimersByTime(1);
      expect(subscribe).toHaveBeenCalledTimes(calls);
    }
    stream.dispose();
  });

  it("still retries when the error callback throws", () => {
    const { latest, onError, stream, subscribe } = setup();
    onError.mockImplementationOnce(() => {
      throw new Error("callback");
    });
    expect(() =>
      latest().onError?.(new CockpitRpcError({ kind: "fail", message: "Retry" })),
    ).toThrow("callback");
    vi.advanceTimersByTime(500);
    expect(subscribe).toHaveBeenCalledTimes(2);
    stream.dispose();
  });
});
