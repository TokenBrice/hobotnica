import type {
  WireOrchestrationV2DispatchCommandResult,
  WirePublicOrchestrationV2Command,
} from "@hobotnica/contracts/cockpitWireTypes";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { FakeWebSocket as TestSocket } from "../testUtils/FakeWebSocket.ts";
import {
  COCKPIT_WS_OPENING_TIMEOUT_MS,
  COCKPIT_WS_PING_INTERVAL_MS,
  COCKPIT_WS_WATCHDOG_TIMEOUT_MS,
  CockpitRpcClient,
  CockpitRpcError,
  computeReconnectDelayMs,
  decodeRpcExitFailure,
  resolveCockpitWsUrl,
  type CockpitRpcClientOptions,
  type CockpitRpcConnectionState,
} from "./rpcClient.ts";

class FakeWebSocket extends TestSocket {
  override close(code = 1000, reason = ""): void {
    if (code !== 1000 && (code < 3000 || code > 4999)) {
      throw new DOMException("Invalid WebSocket close code", "InvalidAccessError");
    }
    super.close(code, reason);
  }
}

function connect(options: CockpitRpcClientOptions = {}) {
  const sockets: FakeWebSocket[] = [];
  const client = new CockpitRpcClient({
    url: "ws://127.0.0.1:13873/ws",
    reconnectJitterRatio: 0,
    webSocketFactory: (url) => {
      const socket = new FakeWebSocket(url);
      sockets.push(socket);
      return socket;
    },
    ...options,
  });
  client.connect();
  return { client, sockets, ws: sockets[0]! };
}

describe("rpcClient", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("derives single-origin WebSocket URLs matching http/https protocol with orchestrationProtocol=2", () => {
    expect(resolveCockpitWsUrl({ protocol: "http:", host: "127.0.0.1:13873" })).toBe(
      "ws://127.0.0.1:13873/ws?orchestrationProtocol=2",
    );
    expect(resolveCockpitWsUrl({ protocol: "https:", host: "cockpit.local:8443" })).toBe(
      "wss://cockpit.local:8443/ws?orchestrationProtocol=2",
    );
  });

  it("handles single-envelope and array-batched Chunk frames and sends 1 Ack strictly after folding", async () => {
    const sockets: FakeWebSocket[] = [];
    const client = new CockpitRpcClient({
      url: "ws://127.0.0.1:13873/ws?orchestrationProtocol=2",
      webSocketFactory: (url) => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws;
      },
    });

    client.connect();
    const ws = sockets[0]!;
    ws.open();

    const trace: string[] = [];
    let releaseFirstAsyncFold!: () => void;
    const sub = client.subscribe(
      "orchestration.subscribeShell",
      {},
      {
        onValue: (item) => {
          trace.push(`fold:${item.kind}`);
          if (item.kind === "synchronized") {
            return new Promise<void>((resolve) => {
              releaseFirstAsyncFold = () => {
                trace.push("fold:synchronized:done");
                resolve();
              };
            });
          }
          // Verify no Ack was emitted while still inside the sync consumer callback.
          const ackCount = ws.sentFrames.filter((frame) => frame._tag === "Ack").length;
          trace.push(`acksDuringFold:${ackCount}`);
        },
      },
    );

    const requestId = sub.requestId;
    expect(ws.sentFrames[0]).toMatchObject({
      _tag: "Request",
      id: requestId,
      tag: "orchestration.subscribeShell",
      headers: [],
    });

    // Single-envelope multi-value Chunk (sync consumer): Ack must fire once AFTER both values fold.
    ws.receiveJson({
      _tag: "Chunk",
      requestId,
      values: [{ kind: "snapshot-required" }, { kind: "snapshot-required" }],
    });
    expect(trace).toEqual([
      "fold:snapshot-required",
      "acksDuringFold:0",
      "fold:snapshot-required",
      "acksDuringFold:0",
    ]);
    expect(ws.sentFrames.filter((f) => f._tag === "Ack")).toEqual([{ _tag: "Ack", requestId }]);

    // Array-batched frame with async fold: Ack must NOT fire until promise resolves.
    ws.receiveJson([
      { _tag: "Pong" },
      { _tag: "Chunk", requestId, values: [{ kind: "synchronized" }] },
    ]);
    expect(ws.sentFrames.filter((f) => f._tag === "Ack")).toHaveLength(1);

    releaseFirstAsyncFold();
    await Promise.resolve();
    await Promise.resolve();

    expect(trace).toContain("fold:synchronized:done");
    expect(ws.sentFrames.filter((f) => f._tag === "Ack")).toEqual([
      { _tag: "Ack", requestId },
      { _tag: "Ack", requestId },
    ]);

    sub.unsubscribe();
    expect(ws.sentFrames.at(-1)).toEqual({ _tag: "Interrupt", requestId });
    client.close();
  });

  it("delivers a multi-item chunk to the batch handler and queues single items behind it", async () => {
    const ws = new FakeWebSocket("ws://127.0.0.1:13873/ws");
    const client = new CockpitRpcClient({
      url: "ws://127.0.0.1:13873/ws",
      webSocketFactory: () => ws,
    });
    client.connect();
    ws.open();

    let finishBatch!: () => void;
    const onValue = vi.fn();
    const onChunkBatch = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finishBatch = resolve;
        }),
    );
    const { requestId } = client.subscribe(
      "orchestration.subscribeShell",
      {},
      { onValue, onChunkBatch },
    );
    const values = [{ kind: "snapshot-required" }, { kind: "synchronized" }];
    ws.receiveJson({ _tag: "Chunk", requestId, values });
    ws.receiveJson({ _tag: "Chunk", requestId, values: [values[1]] });

    expect(onChunkBatch).toHaveBeenCalledExactlyOnceWith(values);
    expect(onValue).not.toHaveBeenCalled();
    expect(ws.sentFrames.filter((frame) => frame._tag === "Ack")).toHaveLength(0);

    finishBatch();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(onValue).toHaveBeenCalledExactlyOnceWith(values[1]);
    expect(ws.sentFrames.filter((frame) => frame._tag === "Ack")).toHaveLength(2);
    client.close();
  });

  it("ignores malformed envelopes and handles valid frames in the same batch", async () => {
    const ws = new FakeWebSocket("ws://127.0.0.1/ws");
    const client = new CockpitRpcClient({ url: ws.url, webSocketFactory: () => ws });
    client.connect();
    ws.open();
    const onValue = vi.fn();
    const stream = client.subscribe("orchestration.subscribeShell", {}, { onValue });
    const call = client.callUnary("projects.ensureScratch", {});
    const requestId = ws.sentFrames.at(-1)!.id;
    const synchronized = { kind: "synchronized" };

    ws.receiveJson([
      null,
      [],
      { _tag: "Chunk", requestId: stream.requestId },
      { _tag: "Chunk", requestId: {}, values: [synchronized] },
      { _tag: "Exit", requestId: {}, exit: null },
      { _tag: "Defect" },
      { _tag: "Chunk", requestId: stream.requestId, values: [synchronized] },
      { _tag: "Exit", requestId, exit: { _tag: "Success", value: { projectId: "project-1" } } },
    ]);

    expect(onValue).toHaveBeenCalledExactlyOnceWith(synchronized);
    expect(ws.sentFrames.filter((frame) => frame._tag === "Ack")).toHaveLength(1);
    await expect(call).resolves.toEqual({ projectId: "project-1" });
    expect(ws.closeCalls).toEqual([]);
    client.close();
  });

  it.each([undefined, null, { _tag: "Failure", cause: [null] }, { _tag: "Failure" }])(
    "fails pending unary calls and streams immediately on a malformed exit (%j)",
    async (exit) => {
      const ws = new FakeWebSocket("ws://127.0.0.1/ws");
      const client = new CockpitRpcClient({ url: ws.url, webSocketFactory: () => ws });
      client.connect();
      ws.open();
      const reject = vi.fn();
      void client.callUnary("projects.ensureScratch", {}).catch(reject);
      const requestId = ws.sentFrames.at(-1)!.id;
      const onValue = vi.fn();
      const onError = vi.fn();
      const onEnd = vi.fn();
      const stream = client.subscribe(
        "orchestration.subscribeShell",
        {},
        { onValue, onError, onEnd },
      );

      ws.receiveJson([
        { _tag: "Exit", requestId, exit },
        { _tag: "Exit", requestId: stream.requestId, exit },
        { _tag: "Chunk", requestId: stream.requestId, values: [{ kind: "synchronized" }] },
        { _tag: "Exit", requestId: stream.requestId, exit: { _tag: "Success" } },
      ]);
      await Promise.resolve();
      expect(reject).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          name: "CockpitRpcError",
          kind: "protocol",
          rpcTag: "projects.ensureScratch",
          requestId,
        }),
      );
      expect(onError).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          name: "CockpitRpcError",
          kind: "protocol",
          rpcTag: "orchestration.subscribeShell",
          requestId: stream.requestId,
        }),
      );
      expect(onValue).not.toHaveBeenCalled();
      expect(onEnd).not.toHaveBeenCalled();
      expect(client.connectionState).toBe("connected");
      client.close();
    },
  );

  it("requires a success value for value-returning calls and allows void successes", async () => {
    const ws = new FakeWebSocket("ws://127.0.0.1/ws");
    const client = new CockpitRpcClient({ url: ws.url, webSocketFactory: () => ws });
    client.connect();
    ws.open();
    const reject = vi.fn();
    void client.callUnary("projects.ensureScratch", {}).catch(reject);
    const valueId = ws.sentFrames.at(-1)!.id;
    const voidCall = client.callUnary("shell.openExternal", { url: "https://example.com" });
    const voidId = ws.sentFrames.at(-1)!.id;
    const onEnd = vi.fn();
    const stream = client.subscribe(
      "orchestration.subscribeShell",
      {},
      { onValue: vi.fn(), onEnd },
    );

    ws.receiveJson(
      [valueId, voidId, stream.requestId].map((requestId) => ({
        _tag: "Exit",
        requestId,
        exit: { _tag: "Success" },
      })),
    );
    await expect(voidCall).resolves.toBeUndefined();
    expect(reject).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        kind: "protocol",
        rpcTag: "projects.ensureScratch",
        requestId: valueId,
      }),
    );
    expect(onEnd).toHaveBeenCalledTimes(1);
    client.close();
  });

  it("settles failed requests with future cause reason tags", async () => {
    const ws = new FakeWebSocket("ws://127.0.0.1/ws");
    const client = new CockpitRpcClient({ url: ws.url, webSocketFactory: () => ws });
    client.connect();
    ws.open();
    const futureReason = { _tag: "FutureCause", details: "new reason" };
    const failed = client.callUnary("projects.ensureScratch", {});
    const onError = vi.fn();
    const requestId = ws.sentFrames.at(-1)!.id;
    const stream = client.subscribe(
      "orchestration.subscribeShell",
      {},
      { onValue: vi.fn(), onError },
    );

    ws.receiveJson([
      { _tag: "Exit", requestId, exit: { _tag: "Failure", cause: [futureReason] } },
      {
        _tag: "Exit",
        requestId: stream.requestId,
        exit: {
          _tag: "Failure",
          cause: [futureReason, { _tag: "Fail", error: "Known failure" }],
        },
      },
    ]);
    expect(onError).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        kind: "fail",
        message: "Known failure",
      }),
    );
    await expect(failed).rejects.toMatchObject({
      kind: "fail",
      message: "RPC projects.ensureScratch failed.",
      rawError: [futureReason],
    });
    client.close();
  });

  it("decodes Exit Success and Exit Failure (Fail, Die, Interrupt) and socket-level Defect frames", async () => {
    const sockets: FakeWebSocket[] = [];
    const defects: CockpitRpcError[] = [];
    const client = new CockpitRpcClient({
      url: "ws://127.0.0.1:13873/ws?orchestrationProtocol=2",
      webSocketFactory: (url) => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws;
      },
      onDefect: (error) => defects.push(error),
    });

    client.connect();
    const ws = sockets[0]!;
    ws.open();

    const okCall = client.callUnary("projects.ensureScratch", {});
    const okId = String(ws.sentFrames.at(-1)!.id);
    ws.receiveJson({
      _tag: "Exit",
      requestId: okId,
      exit: { _tag: "Success", value: { projectId: "proj-scratch" } },
    });
    await expect(okCall).resolves.toEqual({ projectId: "proj-scratch" });

    const failCall = client.callUnary("projects.ensureScratch", {});
    const failId = String(ws.sentFrames.at(-1)!.id);
    ws.receiveJson({
      _tag: "Exit",
      requestId: failId,
      exit: {
        _tag: "Failure",
        cause: [{ _tag: "Fail", error: { _tag: "ProjectInvalidError", message: "Bad project" } }],
      },
    });
    await expect(failCall).rejects.toMatchObject({
      name: "CockpitRpcError",
      kind: "fail",
      tag: "ProjectInvalidError",
      message: "Bad project",
      retryable: false,
    });

    const dieErr = decodeRpcExitFailure(
      { _tag: "Failure", cause: [{ _tag: "Die", defect: { message: "Unhandled boom" } }] },
      "server.refreshProviders",
    );
    expect(dieErr.kind).toBe("die");
    expect(dieErr.message).toBe("Unhandled boom");

    const interruptErr = decodeRpcExitFailure(
      { _tag: "Failure", cause: [{ _tag: "Interrupt", fiberId: 42 }] },
      "server.refreshProviders",
    );
    expect(interruptErr.kind).toBe("interrupt");

    const defectVictim = client.callUnary("projects.ensureScratch", {});
    ws.receiveJson({ _tag: "Defect", defect: { message: "Fatal codec defect" } });
    await expect(defectVictim).rejects.toMatchObject({
      kind: "defect",
      message: "Fatal codec defect",
    });
    expect(defects).toHaveLength(1);
    expect(defects[0]?.kind).toBe("defect");

    client.close();
  });

  it("sends 5s Ping frames, tolerates 20s server heartbeat gaps, resets 45s watchdog on Pong, and closes stalled sockets at 45s to reconnect", () => {
    const sockets: FakeWebSocket[] = [];
    const states: CockpitRpcConnectionState[] = [];
    const reconnects: number[] = [];

    const client = new CockpitRpcClient({
      url: "ws://127.0.0.1:13873/ws?orchestrationProtocol=2",
      webSocketFactory: (url) => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws;
      },
      reconnectJitterRatio: 0,
      onStateChange: (next) => states.push(next),
      onReconnect: (attempt) => reconnects.push(attempt),
    });

    expect(COCKPIT_WS_WATCHDOG_TIMEOUT_MS).toBe(45_000);
    client.connect();
    const ws1 = sockets[0]!;
    ws1.open();

    vi.advanceTimersByTime(COCKPIT_WS_PING_INTERVAL_MS);
    expect(ws1.sentFrames).toEqual([{ _tag: "Ping" }]);

    // Server heartbeats arrive every 20s and reset the 45s watchdog.
    vi.advanceTimersByTime(15_000);
    expect(ws1.readyState).toBe(1);
    ws1.receiveJson({ _tag: "Pong" });

    // 30s later (well past the old 15s timeout and 20s heartbeat) socket must still be alive.
    vi.advanceTimersByTime(30_000);
    expect(ws1.readyState).toBe(1);

    // 15s later (45s after last Pong) watchdog fires and closes stalled socket.
    vi.advanceTimersByTime(COCKPIT_WS_WATCHDOG_TIMEOUT_MS - 30_000);
    expect(ws1.closeCalls).toEqual([{ code: 4000, reason: "Heartbeat watchdog timeout" }]);
    expect(client.connectionState).toBe("reconnecting");

    // Reconnects after initial 250ms backoff.
    vi.advanceTimersByTime(250);
    expect(sockets).toHaveLength(2);
    sockets[1]!.open();
    expect(client.connectionState).toBe("connected");
    expect(reconnects).toEqual([1]);
    expect(states).toEqual(["connecting", "connected", "reconnecting", "connected"]);

    client.close();
  });

  it("applies capped exponential backoff (250ms to 5000ms) and rejects in-flight unary calls on disconnect", async () => {
    expect(computeReconnectDelayMs(1, { jitterRatio: 0 })).toBe(250);
    expect(computeReconnectDelayMs(2, { jitterRatio: 0 })).toBe(500);
    expect(computeReconnectDelayMs(3, { jitterRatio: 0 })).toBe(1_000);
    expect(computeReconnectDelayMs(4, { jitterRatio: 0 })).toBe(2_000);
    expect(computeReconnectDelayMs(5, { jitterRatio: 0 })).toBe(4_000);
    expect(computeReconnectDelayMs(6, { jitterRatio: 0 })).toBe(5_000);

    const sockets: FakeWebSocket[] = [];
    const client = new CockpitRpcClient({
      url: "ws://127.0.0.1:13873/ws?orchestrationProtocol=2",
      webSocketFactory: (url) => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws;
      },
      reconnectJitterRatio: 0,
    });

    client.connect();
    const ws = sockets[0]!;
    ws.open();

    const inFlight = client.callUnary("projects.ensureScratch", {});
    ws.dropConnection(1006, "Connection lost");
    await expect(inFlight).rejects.toMatchObject({
      kind: "disconnected",
      retryable: true,
    });

    // Unauthenticated close code stops reconnect loop.
    vi.advanceTimersByTime(250);
    expect(sockets).toHaveLength(2);
    sockets[1]!.dropConnection(4401, "Session expired");
    expect(client.connectionState).toBe("unauthenticated");
    vi.advanceTimersByTime(10_000);
    expect(sockets).toHaveLength(2);

    client.close();
  });

  it.each(["disconnect", "timeout"])(
    "replays an accepted launch after a lost reply: %s",
    async (failure) => {
      const sockets: FakeWebSocket[] = [];
      const client = new CockpitRpcClient({
        url: "ws://127.0.0.1:13873/ws",
        reconnectJitterRatio: 0,
        webSocketFactory: (url) => {
          const socket = new FakeWebSocket(url);
          sockets.push(socket);
          return socket;
        },
      });
      client.connect();
      const first = sockets[0]!;
      first.open();
      const launch = {
        commandId: "launch-command",
        projectId: "project",
        threadId: "launched-thread",
        title: "Task",
        modelSelection: { instanceId: "codex", model: "model" },
        runtimeMode: "auto",
        workspaceStrategy: { type: "root" },
        initialMessage: { messageId: "first-message", text: "Task", attachments: [] },
      } as const;
      const result = client.callUnaryWithRetry("orchestration.launchThread", launch, {
        callTimeoutMs: 100,
      });
      const accepted = new Map([[launch.commandId, first.sentFrames[0]?.payload]]);
      expect(accepted.get(launch.commandId)).toEqual(launch);

      let socket = first;
      if (failure === "disconnect") {
        first.dropConnection(1006, "Reply lost");
        await vi.advanceTimersByTimeAsync(250);
        socket = sockets[1]!;
        socket.open();
        await Promise.resolve();
      } else {
        await vi.advanceTimersByTimeAsync(100);
      }
      const replay = socket.sentFrames.at(-1)!;
      expect(replay.tag).toBe("orchestration.launchThread");
      expect(replay.id).not.toBe(first.sentFrames[0]?.id);
      expect(replay.payload).toEqual(accepted.get(launch.commandId));
      socket.receiveJson({
        _tag: "Exit",
        requestId: replay.id,
        exit: { _tag: "Success", value: { threadId: launch.threadId, resumed: true } },
      });
      await expect(result).resolves.toMatchObject({ threadId: launch.threadId, resumed: true });
      expect(accepted.size).toBe(1);
      client.close();
    },
  );

  it("retries dispatchCommand with the exact same commandId across transient disconnect/reconnect", async () => {
    const sockets: FakeWebSocket[] = [];
    const client = new CockpitRpcClient({
      url: "ws://127.0.0.1:13873/ws?orchestrationProtocol=2",
      webSocketFactory: (url) => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws;
      },
      reconnectJitterRatio: 0,
    });

    client.connect();
    sockets[0]!.open();

    const command: WirePublicOrchestrationV2Command = {
      type: "thread.settle",
      commandId: "cmd-idempotent-42",
      threadId: "thread-main-1",
    };

    const dispatchPromise = client.dispatchCommandWithRetry(command);

    const firstSent = sockets[0]!.sentFrames[0] as {
      readonly payload: WirePublicOrchestrationV2Command;
    };
    expect(firstSent.payload.commandId).toBe("cmd-idempotent-42");

    // Transient disconnect before server answers.
    sockets[0]!.dropConnection(1006, "Transient drop");
    await Promise.resolve();

    // Advance backoff so reconnect socket opens.
    vi.advanceTimersByTime(250);
    const ws2 = sockets[1]!;
    ws2.open();
    await Promise.resolve();
    await Promise.resolve();

    expect(ws2.sentFrames).toHaveLength(1);
    const secondSent = ws2.sentFrames[0] as {
      readonly id: string;
      readonly payload: WirePublicOrchestrationV2Command;
    };
    expect(secondSent.payload.commandId).toBe("cmd-idempotent-42");

    const result: WireOrchestrationV2DispatchCommandResult = { sequence: 99 };
    ws2.receiveJson({
      _tag: "Exit",
      requestId: secondSent.id,
      exit: { _tag: "Success", value: result },
    });

    await expect(dispatchPromise).resolves.toEqual({ sequence: 99 });

    // Non-retryable domain Fail must not retry.
    const domainFailPromise = client.dispatchCommandWithRetry({
      type: "thread.settle",
      commandId: "cmd-fail-1",
      threadId: "thread-main-1",
    });
    const failReqId = String(ws2.sentFrames.at(-1)!.id);
    ws2.receiveJson({
      _tag: "Exit",
      requestId: failReqId,
      exit: {
        _tag: "Failure",
        cause: [
          {
            _tag: "Fail",
            error: { _tag: "OrchestrationV2DispatchCommandError", message: "Invalid thread" },
          },
        ],
      },
    });
    await expect(domainFailPromise).rejects.toMatchObject({
      kind: "fail",
      message: "Invalid thread",
    });
    expect(ws2.sentFrames).toHaveLength(2);

    client.close();
  });

  it("checks session on pre-open 1006 close and server-revoked 1000 close, stops reconnects when unauthenticated, and reopens cleanly on connect()", async () => {
    const sockets: FakeWebSocket[] = [];
    const states: CockpitRpcConnectionState[] = [];
    let sessionValid = false;
    const checkSession = vi.fn(async () => sessionValid);

    const client = new CockpitRpcClient({
      url: "ws://127.0.0.1:13873/ws?orchestrationProtocol=2",
      webSocketFactory: (url) => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws;
      },
      checkSession,
      reconnectJitterRatio: 0,
      onStateChange: (next) => states.push(next),
    });

    // 1. Close before open (HTTP 401 upgrade rejection -> browser close code 1006).
    client.connect();
    expect(sockets).toHaveLength(1);
    sockets[0]!.dropConnection(1006, "");
    await Promise.resolve();
    await Promise.resolve();

    expect(checkSession).toHaveBeenCalledTimes(1);
    expect(client.connectionState).toBe("unauthenticated");
    vi.advanceTimersByTime(10_000);
    expect(sockets).toHaveLength(1);

    // 2. Reopening connect() after unauthenticated must work cleanly.
    sessionValid = true;
    client.connect();
    expect(sockets).toHaveLength(2);
    sockets[1]!.open();
    expect(client.connectionState).toBe("connected");

    // 3. Server-initiated DELETE /api/auth/session close (code 1000) with revoked session -> unauthenticated.
    sessionValid = false;
    sockets[1]!.close(1000, "Session revoked");
    await Promise.resolve();
    await Promise.resolve();

    expect(checkSession).toHaveBeenCalledTimes(2);
    expect(client.connectionState).toBe("unauthenticated");
    vi.advanceTimersByTime(10_000);
    expect(sockets).toHaveLength(2);
    expect(states).toContain("unauthenticated");

    // 4. Network error in checkSession falls back to normal exponential backoff reconnect.
    checkSession.mockRejectedValueOnce(new Error("Network offline"));
    client.connect();
    expect(sockets).toHaveLength(3);
    sockets[2]!.dropConnection(1006, "Server restarting");
    await Promise.resolve();
    await Promise.resolve();
    expect(client.connectionState).toBe("reconnecting");
    vi.advanceTimersByTime(250);
    expect(sockets).toHaveLength(4);

    client.close();
  });

  it("aborts a stalled session check and reconnects after backoff", async () => {
    const sockets: FakeWebSocket[] = [];
    const checkSession = vi.fn(
      (signal: AbortSignal) =>
        new Promise<boolean>((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        }),
    );
    const client = new CockpitRpcClient({
      url: "ws://127.0.0.1:13873/ws",
      webSocketFactory: (url) => {
        const socket = new FakeWebSocket(url);
        sockets.push(socket);
        return socket;
      },
      checkSession,
      reconnectJitterRatio: 0,
    });

    client.connect();
    sockets[0]!.open();
    sockets[0]!.dropConnection(1006, "");
    await vi.advanceTimersByTimeAsync(4_999);
    expect(sockets).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(251);
    expect(checkSession.mock.calls[0]?.[0]?.aborted).toBe(true);
    expect(sockets).toHaveLength(2);
    sockets[1]!.open();
    expect(client.connectionState).toBe("connected");
    client.close();
  });

  it("stops reconnecting when the session check after a 1001 close fails authentication", async () => {
    const socket = new FakeWebSocket("ws://127.0.0.1:13873/ws");
    const checkSession = vi.fn(async () => false);
    const webSocketFactory = vi.fn(() => socket);
    const client = new CockpitRpcClient({
      url: "ws://127.0.0.1:13873/ws",
      checkSession,
      webSocketFactory,
    });

    client.connect();
    socket.open();
    socket.dropConnection(1001, "Server shutting down");
    await vi.advanceTimersByTimeAsync(10_000);

    expect(checkSession).toHaveBeenCalledOnce();
    expect(client.connectionState).toBe("unauthenticated");
    expect(webSocketFactory).toHaveBeenCalledOnce();
    client.close();
  });

  it("closes orphaned CONNECTING socket when connect() is called again before open", () => {
    const sockets: FakeWebSocket[] = [];
    const client = new CockpitRpcClient({
      url: "ws://127.0.0.1:13873/ws?orchestrationProtocol=2",
      webSocketFactory: (url) => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws;
      },
      reconnectJitterRatio: 0,
    });

    client.connect();
    const ws1 = sockets[0]!;
    expect(ws1.readyState).toBe(0);

    client.connect();
    expect(sockets).toHaveLength(2);
    expect(ws1.closeCalls).toEqual([{ code: 1000, reason: "Replacing connection" }]);
    expect(ws1.readyState).toBe(3);

    const ws2 = sockets[1]!;
    ws2.open();
    expect(client.connectionState).toBe("connected");

    client.close();
  });

  function trackedClient(options: { readonly failFactoryOnce?: boolean } = {}) {
    const sockets: FakeWebSocket[] = [];
    let failFactory = options.failFactoryOnce === true;
    const client = new CockpitRpcClient({
      url: "ws://127.0.0.1:13873/ws?orchestrationProtocol=2",
      webSocketFactory: (url) => {
        if (failFactory) {
          failFactory = false;
          throw new DOMException("Blocked", "SecurityError");
        }
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws;
      },
      reconnectJitterRatio: 0,
    });
    return { client, sockets };
  }

  it("fails in-flight calls and streams when connect() replaces a closing socket", async () => {
    const { client, sockets } = trackedClient();
    client.connect();
    const first = sockets[0]!;
    first.open();
    const call = client.callUnary("projects.ensureScratch", {}, { timeoutMs: 0 });
    const onError = vi.fn();
    client.subscribe("orchestration.subscribeShell", {}, { onValue: vi.fn(), onError });

    // The browser entered CLOSING, but its close event has not arrived.
    first.readyState = 2;
    client.connect();
    await expect(call).rejects.toMatchObject({ kind: "disconnected", retryable: true });
    expect(onError).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ kind: "disconnected", retryable: true }),
    );
    expect(sockets).toHaveLength(2);
    client.close();
    expect(onError).toHaveBeenCalledOnce();
  });

  it("schedules a reconnect when the WebSocket factory throws", () => {
    const { client, sockets } = trackedClient({ failFactoryOnce: true });
    expect(() => client.connect()).not.toThrow();
    expect(client.connectionState).toBe("reconnecting");
    expect(sockets).toHaveLength(0);
    vi.advanceTimersByTime(250);
    sockets[0]!.open();
    expect(client.connectionState).toBe("connected");
    client.close();
  });

  it("keeps backing off from a server that accepts then closes, and resets after a served frame", () => {
    const { client, sockets } = trackedClient();
    client.connect();
    for (const [index, delayMs] of [250, 500, 1_000, 2_000, 4_000, 5_000].entries()) {
      sockets[index]!.open();
      sockets[index]!.dropConnection(1011, "Restarting");
      vi.advanceTimersByTime(delayMs - 1);
      expect(sockets).toHaveLength(index + 1);
      vi.advanceTimersByTime(1);
      expect(sockets).toHaveLength(index + 2);
    }

    const healthy = sockets.at(-1)!;
    healthy.open();
    healthy.receiveJson({ _tag: "Pong" });
    healthy.dropConnection(1011, "Restarting");
    const count = sockets.length;
    vi.advanceTimersByTime(250);
    expect(sockets).toHaveLength(count + 1);
    client.close();
  });

  it("preserves strict v1 -> v2 -> Ack -> onEnd ordering for batched async Chunk followed by Exit", async () => {
    const sockets: FakeWebSocket[] = [];
    const client = new CockpitRpcClient({
      url: "ws://127.0.0.1:13873/ws?orchestrationProtocol=2",
      webSocketFactory: (url) => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws;
      },
    });

    client.connect();
    const ws = sockets[0]!;
    ws.open();

    const events: string[] = [];
    let releaseV1!: () => void;
    let releaseV2!: () => void;
    let callIndex = 0;

    const sub = client.subscribe(
      "orchestration.subscribeShell",
      {},
      {
        onValue: (value) => {
          callIndex += 1;
          if (callIndex === 1) {
            events.push(`start:v1:${value.kind}`);
            return new Promise<void>((resolve) => {
              releaseV1 = () => {
                events.push("done:v1");
                resolve();
              };
            });
          }
          events.push(`start:v2:${value.kind}`);
          return new Promise<void>((resolve) => {
            releaseV2 = () => {
              events.push("done:v2");
              resolve();
            };
          });
        },
        onEnd: () => {
          events.push(`end:acks=${ws.sentFrames.filter((f) => f._tag === "Ack").length}`);
        },
      },
    );

    ws.receiveJson([
      {
        _tag: "Chunk",
        requestId: sub.requestId,
        values: [{ kind: "snapshot-required" }, { kind: "synchronized" }],
      },
      {
        _tag: "Exit",
        requestId: sub.requestId,
        exit: { _tag: "Success", value: null },
      },
    ]);

    expect(events).toEqual(["start:v1:snapshot-required"]);
    expect(ws.sentFrames.filter((f) => f._tag === "Ack")).toHaveLength(0);

    releaseV1();
    await Promise.resolve();
    await Promise.resolve();
    expect(events).toEqual(["start:v1:snapshot-required", "done:v1", "start:v2:synchronized"]);
    expect(ws.sentFrames.filter((f) => f._tag === "Ack")).toHaveLength(0);

    releaseV2();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(events).toEqual([
      "start:v1:snapshot-required",
      "done:v1",
      "start:v2:synchronized",
      "done:v2",
      "end:acks=1",
    ]);

    client.close();
  });

  it("isolates synchronous and async onValue throws, sends Interrupt, calls onError, and delivers co-batched frames to sibling streams", async () => {
    const sockets: FakeWebSocket[] = [];
    const client = new CockpitRpcClient({
      url: "ws://127.0.0.1:13873/ws?orchestrationProtocol=2",
      webSocketFactory: (url) => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws;
      },
    });

    client.connect();
    const ws = sockets[0]!;
    ws.open();

    const syncErrors: CockpitRpcError[] = [];
    const siblingValues: string[] = [];

    const badSub = client.subscribe(
      "orchestration.subscribeShell",
      {},
      {
        onValue: () => {
          throw new Error("boom sync");
        },
        onError: (err) => syncErrors.push(err),
      },
    );
    const siblingSub = client.subscribe(
      "orchestration.subscribeShell",
      {},
      {
        onValue: (item) => {
          siblingValues.push(item.kind);
        },
      },
    );

    ws.receiveJson([
      { _tag: "Chunk", requestId: badSub.requestId, values: [{ kind: "synchronized" }] },
      { _tag: "Chunk", requestId: siblingSub.requestId, values: [{ kind: "synchronized" }] },
    ]);

    expect(syncErrors).toHaveLength(1);
    expect(syncErrors[0]?.message).toBe("boom sync");
    expect(ws.sentFrames).toContainEqual({ _tag: "Interrupt", requestId: badSub.requestId });
    expect(siblingValues).toEqual(["synchronized"]);

    // Async rejection in onValue also sends Interrupt and triggers onError.
    const asyncErrors: CockpitRpcError[] = [];
    let asyncEndCalled = false;
    const asyncBadSub = client.subscribe(
      "orchestration.subscribeShell",
      {},
      {
        onValue: async () => {
          throw new Error("boom async");
        },
        onError: (err) => asyncErrors.push(err),
        onEnd: () => {
          asyncEndCalled = true;
        },
      },
    );
    ws.receiveJson([
      { _tag: "Chunk", requestId: asyncBadSub.requestId, values: [{ kind: "synchronized" }] },
      { _tag: "Exit", requestId: asyncBadSub.requestId, exit: { _tag: "Success", value: null } },
    ]);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(asyncErrors).toHaveLength(1);
    expect(asyncErrors[0]?.message).toBe("boom async");
    expect(asyncEndCalled).toBe(false);
    expect(ws.sentFrames).toContainEqual({ _tag: "Interrupt", requestId: asyncBadSub.requestId });

    client.close();
  });

  it("closes the socket and schedules reconnect upon receiving a socket-level Defect frame", () => {
    const sockets: FakeWebSocket[] = [];
    const reconnects: number[] = [];
    const onDisconnect = vi.fn();
    const defects: CockpitRpcError[] = [];

    const client = new CockpitRpcClient({
      url: "ws://127.0.0.1:13873/ws?orchestrationProtocol=2",
      webSocketFactory: (url) => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws;
      },
      reconnectJitterRatio: 0,
      onDisconnect,
      onDefect: (err) => defects.push(err),
      onReconnect: (attempt) => reconnects.push(attempt),
    });

    client.connect();
    const ws1 = sockets[0]!;
    ws1.open();

    const streamErrors: CockpitRpcError[] = [];
    client.subscribe(
      "orchestration.subscribeShell",
      {},
      {
        onValue: () => undefined,
        onError: (err) => streamErrors.push(err),
      },
    );

    ws1.receiveJson({ _tag: "Defect", defect: { message: "Protocol frame defect" } });
    expect(defects).toHaveLength(1);
    expect(streamErrors).toHaveLength(1);
    expect(streamErrors[0]).toMatchObject({ kind: "defect", retryable: true });
    expect(ws1.closeCalls).toEqual([{ code: 4000, reason: "RPC defect" }]);
    expect(ws1.readyState).toBe(3);
    expect(onDisconnect).toHaveBeenCalledExactlyOnceWith({
      code: 4000,
      reason: "RPC defect",
      wasClean: false,
    });
    expect(client.connectionState).toBe("reconnecting");

    vi.advanceTimersByTime(250);
    expect(sockets).toHaveLength(2);
    sockets[1]!.open();
    expect(client.connectionState).toBe("connected");
    expect(reconnects).toEqual([1]);

    client.close();
  });

  it("transitions out of connected before closing on watchdog timeout so subscribe() during async CLOSING never reports 'WebSocket is connected' or double-fires disconnect", async () => {
    class AsyncClosingWebSocket extends FakeWebSocket {
      private pendingClose: { readonly code: number; readonly reason: string } | null = null;

      override close(code = 1000, reason = ""): void {
        this.closeCalls.push({ code, reason });
        if (this.readyState === 3) return;
        // Simulate browser WebSocket entering CLOSING (readyState = 2) before async close event fires.
        this.readyState = 2;
        this.pendingClose = { code, reason };
      }

      finishClose(): void {
        if (this.pendingClose === null || this.readyState === 3) return;
        const { code, reason } = this.pendingClose;
        this.pendingClose = null;
        this.readyState = 3;
        this.dropConnection(code, reason);
      }
    }

    const sockets: AsyncClosingWebSocket[] = [];
    const disconnects: Array<{ readonly code: number; readonly reason: string }> = [];

    const client = new CockpitRpcClient({
      url: "ws://127.0.0.1:13873/ws?orchestrationProtocol=2",
      webSocketFactory: (url) => {
        const ws = new AsyncClosingWebSocket(url);
        sockets.push(ws);
        return ws;
      },
      reconnectJitterRatio: 0,
      onDisconnect: (info) => disconnects.push({ code: info.code, reason: info.reason }),
    });

    client.connect();
    const ws1 = sockets[0]!;
    ws1.open();

    const inFlight = client.callUnary(
      "projects.ensureScratch",
      {},
      { timeoutMs: COCKPIT_WS_WATCHDOG_TIMEOUT_MS + 10_000 },
    );

    // Trigger watchdog timeout while browser socket stays in readyState=2 (CLOSING).
    vi.advanceTimersByTime(COCKPIT_WS_WATCHDOG_TIMEOUT_MS);
    expect(ws1.readyState).toBe(2);
    expect(ws1.closeCalls).toEqual([{ code: 4000, reason: "Heartbeat watchdog timeout" }]);
    expect(client.connectionState).toBe("reconnecting");
    expect(disconnects).toEqual([{ code: 4000, reason: "Heartbeat watchdog timeout" }]);

    // Subscribe during the CLOSING window must reflect reconnecting, never "WebSocket is connected".
    let caughtError: unknown = null;
    try {
      client.subscribe("orchestration.subscribeShell", {}, { onValue: () => undefined });
    } catch (error) {
      caughtError = error;
    }
    expect(caughtError).toBeInstanceOf(CockpitRpcError);
    expect((caughtError as CockpitRpcError).message).toContain("WebSocket is reconnecting");
    expect((caughtError as CockpitRpcError).message).not.toContain("WebSocket is connected");

    await expect(inFlight).rejects.toMatchObject({
      kind: "disconnected",
      retryable: true,
    });

    // Delayed browser close event must not double-fire onDisconnect or schedule a second reconnect.
    ws1.finishClose();
    expect(disconnects).toHaveLength(1);

    vi.advanceTimersByTime(250);
    expect(sockets).toHaveLength(2);
    sockets[1]!.open();
    expect(client.connectionState).toBe("connected");

    client.close();
  });

  it.each(["unsubscribe", "close"] as const)(
    "stops delivering a chunk once an item handler calls %s",
    (how) => {
      const { client, ws } = connect();
      ws.open();
      const values: string[] = [];
      const sub = client.subscribe(
        "orchestration.subscribeShell",
        {},
        {
          onValue: (item) => {
            values.push(item.kind);
            if (how === "close") client.close();
            else sub.unsubscribe();
          },
        },
      );
      ws.receiveJson({
        _tag: "Chunk",
        requestId: sub.requestId,
        values: [{ kind: "snapshot-required" }, { kind: "synchronized" }],
      });
      expect(values).toEqual(["snapshot-required"]);
      expect(ws.sentFrames.some((frame) => frame._tag === "Ack")).toBe(false);
      client.close();
    },
  );

  it("does not run heartbeats or reconnect hooks for a connection its state listener closed", () => {
    const onReconnect = vi.fn();
    let closeOnConnect = false;
    const { client, sockets, ws } = connect({
      onReconnect,
      onStateChange: (state) => {
        if (state === "connected" && closeOnConnect) client.close();
      },
    });
    ws.open();
    ws.dropConnection();
    vi.advanceTimersByTime(250);
    closeOnConnect = true;
    sockets[1]!.open();
    expect(client.connectionState).toBe("closed");
    expect(onReconnect).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("completes the connection and reports a defect when lifecycle handlers throw", async () => {
    const onDefect = vi.fn();
    const { client, sockets, ws } = connect({
      onDefect,
      onStateChange: () => {
        throw new Error("state listener");
      },
      onDisconnect: () => {
        throw new Error("disconnect listener");
      },
      onReconnect: () => {
        throw new Error("reconnect listener");
      },
    });
    ws.open();
    expect(client.connectionState).toBe("connected");
    vi.advanceTimersByTime(COCKPIT_WS_PING_INTERVAL_MS);
    expect(ws.sentFrames).toEqual([{ _tag: "Ping" }]);

    const inFlight = client.callUnary("projects.ensureScratch", {});
    const rejected = expect(inFlight).rejects.toMatchObject({ kind: "disconnected" });
    ws.dropConnection();
    await rejected;
    vi.advanceTimersByTime(250);
    sockets[1]!.open();
    expect(client.connectionState).toBe("connected");
    const messages = onDefect.mock.calls.map(([error]) => (error as CockpitRpcError).message);
    expect(messages).toContain("state listener");
    expect(messages).toContain("disconnect listener");
    expect(messages).toContain("reconnect listener");
    client.close();
  });

  it("reports a throwing frame handler as a retryable handler error", () => {
    const { client, ws } = connect();
    ws.open();
    const onError = vi.fn();
    const sub = client.subscribe(
      "orchestration.subscribeShell",
      {},
      {
        onValue: () => {
          throw new TypeError("bad fold");
        },
        onError,
      },
    );
    ws.receiveJson({
      _tag: "Chunk",
      requestId: sub.requestId,
      values: [{ kind: "synchronized" }],
    });
    expect(onError).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ kind: "handler", message: "bad fold", retryable: true }),
    );
    client.close();
  });

  it.each(["Success", "Failure"] as const)(
    "contains a handler that throws on a %s exit queued behind an async frame",
    async (exit) => {
      const onDefect = vi.fn();
      const { client, ws } = connect({ onDefect });
      ws.open();
      const fail = () => {
        throw new Error("exit handler");
      };
      const sub = client.subscribe(
        "orchestration.subscribeShell",
        {},
        { onValue: async () => undefined, onEnd: fail, onError: fail },
      );
      ws.receiveJson([
        { _tag: "Chunk", requestId: sub.requestId, values: [{ kind: "synchronized" }] },
        {
          _tag: "Exit",
          requestId: sub.requestId,
          exit:
            exit === "Success"
              ? { _tag: "Success", value: null }
              : { _tag: "Failure", cause: [{ _tag: "Fail", error: { message: "gone" } }] },
        },
      ]);
      // An uncontained throw would surface here as an unhandled rejection and fail the run.
      await vi.advanceTimersByTimeAsync(0);
      expect(onDefect).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ kind: "handler", message: "exit handler" }),
      );
      client.close();
    },
  );

  it("fails every in-flight stream when one error handler throws", () => {
    const { client, ws } = connect({ onDefect: vi.fn() });
    ws.open();
    const onError = vi.fn();
    client.subscribe(
      "orchestration.subscribeShell",
      {},
      {
        onValue: () => undefined,
        onError: () => {
          throw new Error("first stream");
        },
      },
    );
    client.subscribe("orchestration.subscribeShell", {}, { onValue: () => undefined, onError });
    ws.dropConnection();
    expect(onError).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ kind: "disconnected" }),
    );
    expect(client.connectionState).toBe("reconnecting");
    client.close();
  });

  it("abandons a socket still opening after 45 s and never times out an open one", () => {
    const { client, sockets, ws } = connect({ watchdogTimeoutMs: 600_000 });
    vi.advanceTimersByTime(COCKPIT_WS_OPENING_TIMEOUT_MS - 1);
    expect(ws.closeCalls).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(ws.closeCalls).toEqual([{ code: 4000, reason: "WebSocket opening timed out" }]);
    vi.advanceTimersByTime(250);
    expect(sockets).toHaveLength(2);
    sockets[1]!.open();
    vi.advanceTimersByTime(COCKPIT_WS_OPENING_TIMEOUT_MS);
    expect(client.connectionState).toBe("connected");
    expect(sockets).toHaveLength(2);
    client.close();
  });
});
