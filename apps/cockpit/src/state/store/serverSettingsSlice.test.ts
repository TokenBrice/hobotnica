import { expect, it } from "vite-plus/test";

import { makeProvider } from "../../testUtils/cockpitDataFixtures.ts";
import { FakeWebSocket } from "../../testUtils/FakeWebSocket.ts";
import { CockpitRpcClient } from "../../wire/rpcClient.ts";
import { createCockpitStore } from "../cockpitStore.ts";

it("shares one in-flight workspace scan per provider and cwd", async () => {
  const socket = new FakeWebSocket();
  const store = createCockpitStore({
    bootstrapLocalAuth: async () => ({ authenticated: true, mode: "local" }),
    createRpcClient: (options) =>
      new CockpitRpcClient({
        ...options,
        url: "ws://localhost/ws",
        webSocketFactory: () => socket,
      }),
    setDocumentTitle: () => {},
  });
  try {
    await store.getState().initialize();
    socket.open();
    const requests = () => socket.findRequests("server.refreshProviders");
    const { refreshProviders } = store.getState();
    const scan = { instanceId: "codex", cwd: "/repo" };
    const first = refreshProviders(scan);
    const second = refreshProviders(scan);
    void refreshProviders({ ...scan, cwd: "/other" }).catch(() => undefined);
    expect(requests()).toHaveLength(2);

    const snapshot = {
      cwd: "/repo",
      checkedAt: "2026-11-27T10:00:00.000Z",
      slashCommands: [{ name: "deploy" }],
      skills: [],
    };
    socket.receiveJson({
      _tag: "Exit",
      requestId: requests()[0]!.id,
      exit: {
        _tag: "Success",
        value: { providers: [{ ...makeProvider(), workspaceSnapshots: [snapshot] }] },
      },
    });
    expect(await first).toBe(await second);
    expect(store.getState().providers[0]!.workspaceSnapshots).toEqual([snapshot]);

    void refreshProviders(scan).catch(() => undefined);
    expect(requests()).toHaveLength(3);
  } finally {
    store.getState().reset();
  }
});
