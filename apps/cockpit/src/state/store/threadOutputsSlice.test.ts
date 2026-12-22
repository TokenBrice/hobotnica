import { describe, expect, it, vi } from "vite-plus/test";
import { createStore } from "zustand/vanilla";

import { CockpitRpcClient, CockpitRpcError } from "../../wire/rpcClient.ts";
import { commandOutputKey } from "./commandOutput.ts";
import type { StoreContext } from "./context.ts";
import { createThreadOutputsSlice } from "./threadOutputsSlice.ts";
import type { CockpitStoreState } from "./types.ts";

const KEY = commandOutputKey("thread-a", "item-1");

function setup() {
  const client = new CockpitRpcClient();
  const connectionState = vi.spyOn(client, "connectionState", "get").mockReturnValue("connected");
  const unsubscribe = vi.fn();
  const subscribe = vi
    .spyOn(client, "subscribe")
    .mockImplementation(() => ({ requestId: String(subscribe.mock.calls.length), unsubscribe }));
  const store = createStore<CockpitStoreState>(
    () =>
      ({
        commandOutputsByItemId: {},
        worktreeSetupByThreadId: {},
        lastError: null,
      }) as unknown as CockpitStoreState,
  );
  const ctx = {
    set: store.setState,
    get: store.getState,
    runtime: { epoch: 0, rpcClient: client },
    reportError: (lastError: string) => store.setState({ lastError }),
  } as unknown as StoreContext;
  const outputs = createThreadOutputsSlice(ctx);
  const handlers = (index = -1) => subscribe.mock.calls.at(index)![2];
  const tail = () => store.getState().commandOutputsByItemId[KEY];
  const frame = (text: string, running: boolean) =>
    ({ kind: "append", text, running, truncated: false }) as const;
  return { connectionState, frame, handlers, outputs, store, subscribe, tail, unsubscribe };
}

describe("command output streams", () => {
  it("stops a referenced tail from running after a reportable stream error", () => {
    const { frame, handlers, outputs, store, subscribe, tail } = setup();
    outputs.actions.subscribeCommandOutput("thread-a", "item-1");
    handlers().onValue(frame("building", true));
    expect(tail()?.running).toBe(true);

    handlers().onError?.(new CockpitRpcError({ kind: "fail", message: "Output gone" }));
    expect(tail()).toMatchObject({ text: "building", running: false });
    expect(store.getState().lastError).toBe("Output gone");

    // Another surface reuses the settled tail; the final release drops it.
    outputs.actions.subscribeCommandOutput("thread-a", "item-1");
    expect(subscribe).toHaveBeenCalledTimes(1);
    outputs.actions.unsubscribeCommandOutput("thread-a", "item-1");
    expect(tail()?.running).toBe(false);
    outputs.actions.unsubscribeCommandOutput("thread-a", "item-1");
    expect(tail()).toBeUndefined();

    outputs.actions.subscribeCommandOutput("thread-a", "item-1");
    expect(subscribe).toHaveBeenCalledTimes(2);
  });

  it.each(["ends", "fails"] as const)(
    "publishes an empty finished tail when a stream %s before its first frame",
    (how) => {
      const { handlers, outputs, subscribe, tail } = setup();
      outputs.actions.subscribeCommandOutput("thread-a", "item-1");
      const first = handlers();
      if (how === "ends") first.onEnd?.();
      else first.onError?.(new CockpitRpcError({ kind: "fail", message: "Output gone" }));
      expect(tail()).toEqual({
        itemId: "item-1",
        threadId: "thread-a",
        text: "",
        truncated: false,
        running: false,
      });

      // Releasing it clears the way for a fresh stream.
      outputs.actions.unsubscribeCommandOutput("thread-a", "item-1");
      expect(tail()).toBeUndefined();
      outputs.actions.subscribeCommandOutput("thread-a", "item-1");
      expect(subscribe).toHaveBeenCalledTimes(2);
    },
  );

  it("leaves a pane loading when a disconnect precedes the first frame", () => {
    const { connectionState, handlers, outputs, tail } = setup();
    outputs.actions.subscribeCommandOutput("thread-a", "item-1");
    connectionState.mockReturnValue("reconnecting");
    handlers().onError?.(new CockpitRpcError({ kind: "disconnected", message: "Socket closed" }));
    expect(tail()).toBeUndefined();
  });

  it("keeps a tail running across a disconnect and ignores late frames from the dead handle", () => {
    const { connectionState, frame, handlers, outputs, store, subscribe, tail, unsubscribe } =
      setup();
    outputs.actions.subscribeCommandOutput("thread-a", "item-1");
    const stale = handlers();
    stale.onValue(frame("one\n", true));

    connectionState.mockReturnValue("reconnecting");
    stale.onError?.(new CockpitRpcError({ kind: "disconnected", message: "Socket closed" }));
    outputs.commandOutputs.forgetHandles();
    expect(tail()?.running).toBe(true);
    expect(store.getState().lastError).toBeNull();

    connectionState.mockReturnValue("connected");
    outputs.commandOutputs.reattachAll();
    expect(subscribe).toHaveBeenCalledTimes(2);
    stale.onValue(frame("late\n", true));
    stale.onEnd?.();
    expect(tail()).toMatchObject({ text: "one\n", running: true });

    handlers().onValue({ kind: "replace", text: "one\ntwo\n", running: false, truncated: false });
    expect(tail()).toMatchObject({ text: "one\ntwo\n", running: false });

    outputs.actions.unsubscribeCommandOutput("thread-a", "item-1");
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(tail()).toBeUndefined();
  });

  it("keeps referenced panes desired through a retained teardown and reattaches them", () => {
    const { frame, handlers, outputs, subscribe, tail, unsubscribe } = setup();
    outputs.actions.subscribeCommandOutput("thread-a", "item-1");
    const stale = handlers();
    outputs.unsubscribeAllCommandOutputs(false);
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    stale.onValue(frame("late", true));
    expect(tail()).toBeUndefined();

    outputs.commandOutputs.reattachAll();
    expect(subscribe).toHaveBeenCalledTimes(2);
    handlers().onValue(frame("fresh", true));
    expect(tail()?.text).toBe("fresh");
  });
});
