import { expect, it, vi } from "vite-plus/test";

import { CockpitRpcClient, CockpitRpcError } from "../../wire/rpcClient.ts";
import { KeyedRpcStreamPool } from "./keyedRpcStreamPool.ts";

function setup() {
  const client = new CockpitRpcClient();
  vi.spyOn(client, "connectionState", "get").mockReturnValue("connected");
  const unsubscribe = vi.fn();
  const subscribe = vi
    .spyOn(client, "subscribe")
    .mockImplementation(() => ({ requestId: "1", unsubscribe }));
  const pool = new KeyedRpcStreamPool<"provider.auth.subscribe", number>({
    tag: "provider.auth.subscribe",
    getClient: () => client,
    payload: (instanceId) => ({ instanceId }),
    replaceLive: true,
    keepDesiredOnError: false,
    dropDesiredOnEnd: true,
    onReportableError: vi.fn(),
    handlers: () => ({ onValue: vi.fn() }),
  });
  return { pool, subscribe, unsubscribe };
}

it("keeps a key desired when its socket is already closing", () => {
  const { pool, subscribe } = setup();
  subscribe.mockImplementationOnce(() => {
    throw new CockpitRpcError({ kind: "disconnected", message: "WebSocket is closing" });
  });
  expect(() => pool.want("codex", 1)).not.toThrow();
  pool.reattachAll();
  expect(subscribe).toHaveBeenCalledTimes(2);
  expect(pool.desired.has("codex")).toBe(true);
});

it("does not hide a subscribe failure other than a closing socket", () => {
  const { pool, subscribe } = setup();
  subscribe.mockImplementationOnce(() => {
    throw new TypeError("bad payload");
  });
  expect(() => pool.want("codex", 1)).toThrow("bad payload");
});

it("keeps a key desired when replacing its live stream settles the old one synchronously", () => {
  const { pool, subscribe, unsubscribe } = setup();
  pool.want("codex", 1);
  unsubscribe.mockImplementationOnce(() => subscribe.mock.calls[0]![2].onEnd?.());
  pool.want("codex", 1);
  expect(pool.desired.has("codex")).toBe(true);
  expect(subscribe).toHaveBeenCalledTimes(2);
});
