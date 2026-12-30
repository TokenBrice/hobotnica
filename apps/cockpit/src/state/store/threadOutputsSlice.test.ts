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

  const ESC = "\u001b";
  const show = (chunks: ReadonlyArray<string>, first: "append" | "replace" = "append") => {
    const { handlers, outputs, tail } = setup();
    outputs.actions.subscribeCommandOutput("thread-a", "item-1");
    chunks.forEach((text, index) =>
      handlers().onValue({
        kind: index === 0 ? first : "append",
        text,
        running: true,
        truncated: false,
      }),
    );
    return tail()?.text;
  };

  it.each([
    ["overwrites from the cursor, not the line end", "abcdef\rXY", "XYcdef"],
    ["keeps a CRLF line", "one\r\ntwo\r\n", "one\ntwo\n"],
    ["shortens a redraw that erases first", `loading 99%\r${ESC}[Kdone`, "done"],
    ["steps back over a spinner", "work |\b/\b-", "work -"],
    [
      "redraws rows above the cursor",
      `a 1\nb 1\n${ESC}[2A${ESC}[Ka 2\n${ESC}[Kb 2\n`,
      "a 2\nb 2\n",
    ],
    ["clears the live window", `one\ntwo${ESC}[2Jthree`, "three"],
    ["returns to a saved cursor", `a${ESC}7bcd${ESC}8X`, "aXcd"],
    ["overwrites both columns of a wide character", "漢字\rab", "ab字"],
    ["keeps combining marks with their base", "e\u0301x\rA", "Ax"],
    ["drops titles and links", `${ESC}]0;title\u0007${ESC}]8;;http://x${ESC}\\link`, "link"],
    [
      "keeps the style of cells a redraw leaves alone",
      `${ESC}[31mred${ESC}[0m\rX`,
      `X${ESC}[0;31med${ESC}[0m`,
    ],
    [
      "carries a style into later output",
      `${ESC}[1;32mok\nyes${ESC}[0m no`,
      `${ESC}[0;1;32mok${ESC}[0m\n${ESC}[0;1;32myes${ESC}[0m no`,
    ],
    ["keeps astral characters whole", "a🚀b", "a🚀b"],
  ])("%s, wherever the frames split", (_name, output, expected) => {
    // A styled run split across frames renders the same as one run.
    const joined = (text = ""): string => {
      const next = text.replace(/(\u001b\[0;([\d;]+)m[^\u001b\n]*)\u001b\[0m\u001b\[0;\2m/u, "$1");
      return next === text ? text : joined(next);
    };
    expect(show([output])).toBe(expected);
    for (let at = 1; at < output.length; at += 1) {
      expect(joined(show([output.slice(0, at), output.slice(at)]))).toBe(expected);
    }
    // One UTF-16 unit per frame.
    expect(joined(show(output.split("")))).toBe(expected);
  });

  it("restores the cursor a resume snapshot leaves behind", () => {
    const resume = `old\n${"\n".repeat(63)}${ESC}[2Jbar 10%\nfoot${ESC}[1A${ESC}[1G`;
    expect(show([resume, "bar 20%"], "replace")?.endsWith("bar 20%\nfoot")).toBe(true);
  });

  it("starts a replacement frame from a clean cursor and style", () => {
    const { handlers, outputs, tail } = setup();
    outputs.actions.subscribeCommandOutput("thread-a", "item-1");
    handlers().onValue({
      kind: "append",
      text: `abc${ESC}[31m\r`,
      running: true,
      truncated: false,
    });
    handlers().onValue({ kind: "replace", text: "new", running: true, truncated: false });
    handlers().onValue({ kind: "append", text: "er", running: true, truncated: false });
    expect(tail()?.text).toBe("newer");
  });

  it("stays bounded when a cursor jump or an unfinished escape is huge", () => {
    expect(show([`a${ESC}[999999999Cb`])!.length).toBeLessThan(5_000);
    expect(show([`a${ESC}]8;;${"x".repeat(100_000)}`, "y".repeat(100_000), "\u0007b"])).toBe("ab");
  });
});
