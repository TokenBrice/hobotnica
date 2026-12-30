import type {
  WireOrchestrationV2CommandExecutionTurnItem,
  WireOrchestrationV2ThreadProjection,
  WireOrchestrationV2ThreadShell,
  WireProviderStatus,
  WireServerConfig,
  WireServerSettings,
} from "@hobotnica/contracts/cockpitWireTypes";
import { onTestFinished, vi } from "vite-plus/test";

import { createCockpitStore } from "../state/cockpitStore.ts";
import type { StorageLike } from "../state/localPersistence.ts";
import { defaultSetDocumentTitle } from "../state/store/storeHelpers.ts";
import type { CockpitStoreDependencies } from "../state/store/types.ts";
import { CockpitRpcClient, type CockpitRpcClientOptions } from "../wire/rpcClient.ts";
import {
  CODEX_SOL_THREAD,
  makeLocalTurnItems,
  makeMemoryStorage,
  makeProjection,
  makeProvider,
  makeThreadShell as baseMakeThreadShell,
} from "./cockpitDataFixtures.ts";
import { FakeWebSocket } from "./FakeWebSocket.ts";

export const T0 = "2026-11-27T10:00:00.000Z";
export const SOCKET_URL = "ws://127.0.0.1:13873/ws";

export function makeStoreProvider(instanceId = "codex", driver = "codex"): WireProviderStatus {
  return makeProvider({
    instanceId,
    driver,
    displayName: instanceId,
    version: "1.0.0",
    models: [{ slug: "gpt-6.1-sol", name: "GPT-6.1 Sol", isCustom: false, capabilities: null }],
  });
}

export function makeThreadShell(
  id: string,
  overrides: Partial<WireOrchestrationV2ThreadShell> = {},
): WireOrchestrationV2ThreadShell {
  return baseMakeThreadShell(id, {
    ...CODEX_SOL_THREAD,
    activeSubagentCount: 0,
    pendingOperatorActionCount: 0,
    ...overrides,
  });
}

export function makeCommandProjection(
  threadId: string,
  items: ReadonlyArray<WireOrchestrationV2CommandExecutionTurnItem> = [],
): WireOrchestrationV2ThreadProjection {
  return makeProjection(
    threadId,
    {
      turnItems: items,
      visibleTurnItems: makeLocalTurnItems(items, threadId),
    },
    CODEX_SOL_THREAD,
  );
}

export function makeCmd(
  id: string,
  ordinal: number,
  overrides: Partial<WireOrchestrationV2CommandExecutionTurnItem> = {},
): WireOrchestrationV2CommandExecutionTurnItem {
  return {
    type: "command_execution",
    id,
    threadId: "thread-1",
    runId: "run-1",
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal,
    status: "completed",
    title: id,
    startedAt: T0,
    completedAt: T0,
    updatedAt: T0,
    input: "ls",
    output: "ok",
    exitCode: 0,
    ...overrides,
  };
}

export function socketRpcClient(
  webSocketFactory: NonNullable<CockpitRpcClientOptions["webSocketFactory"]>,
  overrides: CockpitRpcClientOptions = {},
): NonNullable<CockpitStoreDependencies["createRpcClient"]> {
  return (options) =>
    new CockpitRpcClient({ ...options, url: SOCKET_URL, ...overrides, webSocketFactory });
}

export function createTestCockpitStore(deps: CockpitStoreDependencies = {}) {
  const store = createCockpitStore(deps);
  // Guarantee standalone stores release window pagehide listeners and RPC timers at test end.
  onTestFinished(() => {
    store.getState().reset();
  });
  return store;
}

export function makeStoreHarness(
  {
    storage = makeMemoryStorage(),
    ...deps
  }: Omit<CockpitStoreDependencies, "storage"> & {
    storage?: StorageLike;
  } = {},
  rpcOptions: CockpitRpcClientOptions = {},
) {
  const sockets: FakeWebSocket[] = [];
  const createStore = () =>
    createTestCockpitStore({
      storage,
      bootstrapLocalAuth: vi.fn(async () => ({ authenticated: true, mode: "local" as const })),
      fetchAuthSession: vi.fn(async () => ({ authenticated: true, mode: "local" as const })),
      setDocumentTitle: vi.fn(),
      createRpcClient: socketRpcClient(
        (url) => {
          const socket = new FakeWebSocket(url);
          sockets.push(socket);
          return socket;
        },
        { url: `${SOCKET_URL}?orchestrationProtocol=2`, reconnectJitterRatio: 0, ...rpcOptions },
      ),
      ...deps,
    });
  const initialize = async (store: ReturnType<typeof createStore>) => {
    await store.getState().initialize();
    const ws = sockets.at(-1)!;
    ws.open();
    return ws;
  };
  return { createStore, initialize, sockets, storage };
}

export function makeLaunchHarness(pendingThreadId?: string) {
  return makeStoreHarness(
    {
      bootstrapLocalAuth: async () => ({
        authenticated: true,
        mode: "local",
        ...(pendingThreadId === undefined ? {} : { pendingThreadId }),
      }),
    },
    { url: SOCKET_URL, watchdogTimeoutMs: 120_000 },
  );
}

export const launchInput = {
  projectId: "proj-1",
  title: "Start a task",
  modelSelection: { instanceId: "codex", model: "gpt-6.1-sol" },
  runtimeMode: "auto",
  workspaceStrategy: { type: "root" },
  initialMessage: { text: "Start a task", attachments: [] },
} as const;

export function syncLaunchShell(ws: FakeWebSocket, threadId?: string): void {
  const request = ws.findRequests("orchestration.subscribeShell").at(-1)!;
  ws.receiveJson({
    _tag: "Chunk",
    requestId: request.id,
    values: [
      {
        kind: "snapshot",
        snapshot: {
          schemaVersion: 2,
          snapshotSequence: 10,
          projects: [],
          threads: threadId === undefined ? [] : [makeThreadShell(threadId)],
          archivedThreads: [],
        },
      },
      { kind: "synchronized" },
    ],
  });
}

export function failLaunch(ws: FakeWebSocket, details: object): void {
  const request = ws.findRequests("orchestration.launchThread").at(-1)!;
  ws.receiveJson({
    _tag: "Exit",
    requestId: request.id,
    exit: {
      _tag: "Failure",
      cause: [
        {
          _tag: "Fail",
          error: {
            _tag: "OrchestrationV2ThreadLaunchError",
            message: "Failed to launch thread",
            ...details,
          },
        },
      ],
    },
  });
}

export function finishLaunch(ws: FakeWebSocket, resumed: boolean): void {
  const request = ws.findRequests("orchestration.launchThread").at(-1)!;
  ws.receiveJson({
    _tag: "Exit",
    requestId: request.id,
    exit: { _tag: "Success", value: { threadId: request.payload.threadId, resumed } },
  });
}

export function makeServerConfig(overrides: Partial<WireServerConfig> = {}): WireServerConfig {
  return {
    environment: {
      environmentId: "env-local",
      label: "Local",
      platform: { os: "linux", arch: "x64" },
      serverVersion: "0.1.0",
      capabilities: {},
    },
    auth: {
      policy: "loopback-browser",
      bootstrapMethods: ["one-time-token"],
      sessionMethods: ["browser-session-cookie"],
      sessionCookieName: "hobotnica_session_13873",
    },
    cwd: "/repo",
    settingsPath: "/repo/settings.json",
    providers: [],
    availableEditors: [],
    observability: {
      logsDirectoryPath: "/tmp",
      localTracingEnabled: true,
      otlpTracesEnabled: false,
      otlpMetricsEnabled: false,
      otlpLogsEnabled: false,
    },
    settings: {} as unknown as WireServerSettings,
    ...overrides,
  };
}

export async function makeConnectedStore(reloadPage: () => void = vi.fn<() => void>()) {
  const storage = makeMemoryStorage();
  const { createStore, initialize } = makeStoreHarness(
    {
      storage,
      reloadPage,
      setDocumentTitle: defaultSetDocumentTitle,
    },
    { url: SOCKET_URL },
  );
  const store = createStore();
  const ws = await initialize(store);
  return { store, ws, storage, reloadPage };
}
