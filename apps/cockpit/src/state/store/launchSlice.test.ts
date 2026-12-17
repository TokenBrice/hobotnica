import { expect, it } from "vite-plus/test";

import { FakeWebSocket } from "../../testUtils/FakeWebSocket.ts";
import { CockpitRpcClient } from "../../wire/rpcClient.ts";
import { createCockpitStore } from "../cockpitStore.ts";

it.each([true, false])(
  "keeps the setup subscription on replay only while preparing (%s)",
  async (preparing) => {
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
      const launch = store.getState().launchThread({
        projectId: "project",
        title: "Task",
        modelSelection: { instanceId: "codex", model: "model" },
        runtimeMode: "auto",
        workspaceStrategy: { type: "worktree", baseRef: "main" },
      });
      const request = socket.findRequests("orchestration.launchThread")[0]!;
      const threadId = request.payload.threadId;
      socket.receiveJson({
        _tag: "Exit",
        requestId: request.id,
        exit: { _tag: "Success", value: { threadId, resumed: true, preparing } },
      });
      await launch;
      expect(request.payload.compactReceipt).toBe(true);
      const setup = socket.findRequests("orchestration.subscribeWorktreeSetup")[0]!;
      socket.receiveJson({ _tag: "Chunk", requestId: setup.id, values: [null] });
      expect(
        socket.sentFrames.some(
          (frame) => frame._tag === "Interrupt" && frame.requestId === setup.id,
        ),
      ).toBe(!preparing);
    } finally {
      store.getState().reset();
    }
  },
);
