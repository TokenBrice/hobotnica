import { ORCHESTRATION_V2_WS_METHODS, WS_METHODS } from "@hobotnica/contracts";
import * as Effect from "effect/Effect";
import type { RpcServer } from "effect/rpc";

const MAX_PENDING_CHUNKS = 8;

// One ACK round trip per chunk stalls sync on high-latency links.
const COUNT_WINDOWED_STREAMS: ReadonlySet<string> = new Set([
  WS_METHODS.voiceCaptureSession,
  WS_METHODS.subscribeServerConfig,
  WS_METHODS.cockpitSubscribeUiCommands,
  ORCHESTRATION_V2_WS_METHODS.subscribeShell,
  ORCHESTRATION_V2_WS_METHODS.subscribeThread,
  ORCHESTRATION_V2_WS_METHODS.subscribeSubagentTelemetry,
]);

interface Window {
  pending: number;
}

export function withOutputWindow(
  protocol: RpcServer.Protocol["Service"],
): RpcServer.Protocol["Service"] {
  // RpcServer drops a disconnected client before its streams exit, so their Exit never
  // reaches send; departed clients are pruned when a window opens instead.
  const clients = new Map<number, Map<string, Window>>();
  let receive: Parameters<RpcServer.Protocol["Service"]["run"]>[0];
  const windowFor = (clientId: number, requestId: string) => clients.get(clientId)?.get(requestId);
  const openWindow = Effect.fnUntraced(function* (clientId: number, requestId: string) {
    const connected = yield* protocol.clientIds;
    for (const id of clients.keys()) if (!connected.has(id)) clients.delete(id);
    let windows = clients.get(clientId);
    if (!windows) clients.set(clientId, (windows = new Map()));
    if (!windows.has(requestId)) windows.set(requestId, { pending: 0 });
  });
  return {
    ...protocol,
    run: (write) => {
      receive = write;
      return protocol.run((clientId, message) =>
        Effect.suspend(() => {
          if (message._tag === "Request") {
            if (COUNT_WINDOWED_STREAMS.has(message.tag)) {
              return openWindow(clientId, String(message.id)).pipe(
                Effect.andThen(write(clientId, message)),
              );
            }
          } else if (message._tag === "Ack") {
            const window = windowFor(clientId, String(message.requestId));
            if (window) {
              const wasFull = window.pending >= MAX_PENDING_CHUNKS;
              window.pending = Math.max(0, window.pending - 1);
              if (!wasFull || window.pending >= MAX_PENDING_CHUNKS) return Effect.void;
            }
          }
          return write(clientId, message);
        }),
      );
    },
    send: (clientId, response, transferables) =>
      Effect.suspend(() => {
        const send = protocol.send(clientId, response, transferables);
        if (response._tag === "Exit") {
          clients.get(clientId)?.delete(String(response.requestId));
        } else if (response._tag === "Chunk") {
          const window = windowFor(clientId, String(response.requestId));
          if (window) {
            window.pending += 1;
            if (window.pending < MAX_PENDING_CHUNKS) {
              return send.pipe(
                Effect.andThen(() =>
                  receive(clientId, {
                    _tag: "Ack",
                    requestId: response.requestId,
                  }),
                ),
              );
            }
          }
        }
        return send;
      }),
  };
}
