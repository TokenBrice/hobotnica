import type { WireServerSettings } from "@hobotnica/contracts/cockpitWireTypes";
import { describe, expect, it } from "vite-plus/test";

import { makeProvider } from "../../testUtils/cockpitDataFixtures.ts";
import {
  makeConnectedStore,
  makeServerConfig,
  makeStoreProvider,
} from "../../testUtils/cockpitStoreHarness.ts";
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

describe("settings and provider ordering", () => {
  const favorite = { provider: "codex", model: "gpt-6.1-sol" };

  async function setup(initial: Partial<WireServerSettings> = {}) {
    const base = {
      favorites: [],
      worktreesDirectory: "/a",
      ...initial,
    } as Partial<WireServerSettings>;
    const { store, ws } = await makeConnectedStore();
    const configId = ws.findRequests("subscribeServerConfig")[0]!.id;
    const push = (event: object) =>
      ws.receiveJson({ _tag: "Chunk", requestId: configId, values: [{ version: 1, ...event }] });
    const provider = (version: string) => ({ ...makeStoreProvider(), version });
    push({
      type: "snapshot",
      config: makeServerConfig({
        settings: base as WireServerSettings,
        providers: [provider("A")],
      }),
    });
    const reply = (tag: string, index: number, value: unknown) =>
      ws.receiveJson({
        _tag: "Exit",
        requestId: ws.findRequests(tag)[index]!.id,
        exit: { _tag: "Success", value },
      });
    const refuse = (tag: string, index: number) =>
      ws.receiveJson({
        _tag: "Exit",
        requestId: ws.findRequests(tag)[index]!.id,
        exit: { _tag: "Failure", cause: [{ _tag: "Fail", error: { message: "Refused" } }] },
      });
    const pushSettings = (patch: Partial<WireServerSettings>) =>
      push({ type: "settingsUpdated", payload: { settings: { ...base, ...patch } } });
    return { base, provider, push, pushSettings, refuse, reply, store, ws };
  }

  it("keeps streamed providers over a refresh reply that left before them", async () => {
    const { provider, push, reply, store } = await setup();
    const version = () => store.getState().providers.map((item) => item.version);
    const refresh = store.getState().refreshProviders();
    push({ type: "providerStatuses", payload: { providers: [provider("B")] } });
    reply("server.refreshProviders", 0, {
      providers: [provider("A"), { ...provider("A"), instanceId: "removed" }],
    });
    await refresh;
    expect(version()).toEqual(["B"]);

    push({ type: "providerStatuses", payload: { providers: [provider("C")] } });
    expect(version()).toEqual(["C"]);
    const second = store.getState().refreshProviders();
    reply("server.refreshProviders", 1, { providers: [provider("D")] });
    await second;
    expect(version()).toEqual(["D"]);
  });

  it("still merges workspace snapshots from a refresh reply the stream overtook", async () => {
    const { provider, push, reply, store } = await setup();
    const refresh = store.getState().refreshProviders({ instanceId: "codex", cwd: "/repo" });
    push({ type: "providerStatuses", payload: { providers: [provider("B")] } });
    const snapshot = { cwd: "/repo", checkedAt: "now", slashCommands: [], skills: [] };
    reply("server.refreshProviders", 0, {
      providers: [{ ...provider("A"), workspaceSnapshots: [snapshot] }],
    });
    await refresh;
    expect(store.getState().providers).toMatchObject([
      { version: "B", workspaceSnapshots: [snapshot] },
    ]);
  });

  it("applies overlapping settings replies in request order", async () => {
    const { base, reply, store } = await setup({ defaultAutoPull: false });
    const { updateSettings } = store.getState();
    const first = updateSettings({ patch: { worktreesDirectory: "/b" } });
    const second = updateSettings({ patch: { defaultAutoPull: true } });
    reply("server.updateSettings", 1, { ...base, worktreesDirectory: "/b", defaultAutoPull: true });
    await second;
    reply("server.updateSettings", 0, { ...base, worktreesDirectory: "/b" });
    await first;
    expect(store.getState().settings).toMatchObject({
      worktreesDirectory: "/b",
      defaultAutoPull: true,
    });
  });

  it("keeps a streamed value over an older settings reply", async () => {
    const { base, pushSettings, reply, store } = await setup();
    const update = store.getState().updateSettings({ patch: { worktreesDirectory: "/b" } });
    pushSettings({ worktreesDirectory: "/c" });
    reply("server.updateSettings", 0, { ...base, worktreesDirectory: "/b" });
    await update;
    expect(store.getState().settings?.worktreesDirectory).toBe("/c");
  });

  it("rolls a refused favorite back to what the server last reported", async () => {
    const { pushSettings, refuse, store } = await setup();
    const favorites = () => store.getState().settings?.favorites;
    const refused = store.getState().toggleModelFavorite("codex", "gpt-6.1-sol", true);
    const rejection = expect(refused).rejects.toThrow("Refused");
    expect(favorites()).toEqual([favorite]);
    refuse("server.updateSettings", 0);
    await rejection;
    expect(favorites()).toEqual([]);

    // Another window removes the favorite while this window's own change is on its way.
    pushSettings({ favorites: [favorite] });
    const removal = store.getState().toggleModelFavorite("codex", "gpt-6.1-sol", false);
    const removalRefused = expect(removal).rejects.toThrow("Refused");
    pushSettings({ favorites: [] });
    refuse("server.updateSettings", 1);
    await removalRefused;
    expect(favorites()).toEqual([]);
  });

  it("does not let a favorite reply revert settings the stream pushed since", async () => {
    const { base, pushSettings, reply, store } = await setup();
    const toggle = store.getState().toggleModelFavorite("codex", "gpt-6.1-sol", true);
    pushSettings({ worktreesDirectory: "/c" });
    reply("server.updateSettings", 0, { ...base, favorites: [favorite] });
    await toggle;
    expect(store.getState().settings).toMatchObject({
      worktreesDirectory: "/c",
      favorites: [favorite],
    });
  });

  it.each(["updateSettings", "drain", "favorite"] as const)(
    "drops a %s reply that lands as the store resets",
    async (action) => {
      const { base, reply, store } = await setup();
      const state = store.getState();
      const request =
        action === "updateSettings"
          ? state.updateSettings({ patch: { worktreesDirectory: "/b" } })
          : action === "drain"
            ? state.cancelDrain()
            : state.toggleModelFavorite("codex", "gpt-6.1-sol", true);
      if (action === "drain") reply("system.cancelDrain", 0, { draining: false });
      else reply("server.updateSettings", 0, { ...base, worktreesDirectory: "/b" });
      const { serverConfig } = store.getState();
      store.getState().reset();
      // The next session already has its own config when the old reply settles.
      store.setState({ serverConfig });
      await request;
      expect(store.getState().settings).toBeNull();
      expect(store.getState().serverConfig).toBe(serverConfig);
    },
  );

  it.each(["saved", "refused"] as const)(
    "keeps the roster dialog in place while its save is in flight, until %s",
    async (outcome) => {
      const { base, refuse, reply, store } = await setup();
      const target = { waveKey: "wave" } as unknown as NonNullable<
        ReturnType<typeof store.getState>["saveRosterTarget"]
      >;
      store.getState().openSaveRosterDialog(target);
      const save = store.getState().updateSettings({ patch: { teamRosters: [] } });
      const settled = save.catch(() => undefined);
      store.getState().openSaveRosterDialog(null);
      expect(store.getState().saveRosterTarget).toBe(target);
      if (outcome === "saved") reply("server.updateSettings", 0, base);
      else refuse("server.updateSettings", 0);
      await settled;
      expect(store.getState().saveRosterSaving).toBe(false);
      store.getState().openSaveRosterDialog(null);
      expect(store.getState().saveRosterTarget).toBeNull();
    },
  );
});
