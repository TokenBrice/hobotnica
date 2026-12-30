import * as NodeHttp from "node:http";
import * as NodeZlib from "node:zlib";

import * as NodeWS from "@effect/platform-node/NodeWS";
import { WsRpcGroup } from "@hobotnica/contracts";
import type * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { RpcClient, RpcSerialization } from "effect/rpc";
import * as Socket from "effect/socket/Socket";

export class TransferHttpRequestError extends Schema.TaggedError<TransferHttpRequestError>()(
  "TransferHttpRequestError",
  {
    url: Schema.String,
    cause: Schema.Defect(),
  },
) {}

export class TransferSocketOpenError extends Schema.TaggedError<TransferSocketOpenError>()(
  "TransferSocketOpenError",
  {
    url: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `The measured WebSocket to ${this.url} did not open.`;
  }
}

export interface HttpTransferMeasurement {
  readonly status: number;
  readonly contentEncoding: string | null;
  readonly encodedBody: Uint8Array;
  readonly encodedBodyBytes: number;
  readonly decodedBody: Uint8Array;
  readonly decodedBodyBytes: number;
  readonly wireBytes: number;
}

export const measureHttpGet = Effect.fn("TransferBudget.measureHttpGet")(function* (input: {
  readonly url: string;
  readonly headers?: Readonly<Record<string, string>>;
}) {
  return yield* Effect.tryPromise({
    try: () =>
      new Promise<HttpTransferMeasurement>((resolve, reject) => {
        let socketBytesBeforeResponse = 0;
        const request = NodeHttp.get(
          input.url,
          {
            agent: false,
            headers: {
              "accept-encoding": "gzip",
              connection: "close",
              ...input.headers,
            },
          },
          (response) => {
            const chunks: Buffer[] = [];
            response.on("data", (chunk: Buffer) => chunks.push(chunk));
            response.once("error", reject);
            response.once("end", () => {
              try {
                const encodedBody = Buffer.concat(chunks);
                const header = response.headers["content-encoding"];
                const contentEncoding = Array.isArray(header)
                  ? (header[0] ?? null)
                  : (header ?? null);
                const decodedBody =
                  contentEncoding === "gzip" ? NodeZlib.gunzipSync(encodedBody) : encodedBody;
                resolve({
                  status: response.statusCode ?? 0,
                  contentEncoding,
                  encodedBody,
                  encodedBodyBytes: encodedBody.byteLength,
                  decodedBody,
                  decodedBodyBytes: decodedBody.byteLength,
                  wireBytes: Math.max(0, response.socket.bytesRead - socketBytesBeforeResponse),
                });
              } catch (cause) {
                reject(cause);
              }
            });
          },
        );
        request.once("socket", (socket) => {
          socketBytesBeforeResponse = socket.bytesRead;
        });
        request.once("error", reject);
        request.setTimeout(10_000, () => {
          request.destroy(new Error(`Timed out reading ${input.url}`));
        });
      }),
    catch: (cause) => new TransferHttpRequestError({ url: input.url, cause }),
  });
});

export interface WebSocketTransferTotals {
  readonly wireBytes: number;
  readonly decodedBytes: number;
  readonly messages: number;
}

export interface WebSocketTransferRecorder {
  readonly connect: (
    url: string,
    protocols: string | string[] | undefined,
    cookie: string,
  ) => globalThis.WebSocket;
  readonly totals: () => WebSocketTransferTotals;
  readonly negotiatedExtensions: () => string;
  /** Resolves after upgrade, whose response the totals exclude. */
  readonly awaitOpen: Effect.Effect<void, TransferSocketOpenError>;
}

interface NodeWebSocketWithTransport extends NodeWS.WebSocket {
  readonly _socket?: {
    readonly bytesRead: number;
  };
}

function rawDataBytes(data: NodeWS.RawData): number {
  if (Array.isArray(data)) {
    return data.reduce((total, chunk) => total + chunk.byteLength, 0);
  }
  return data.byteLength;
}

function makeWebSocketTransferRecorder(endpoint: string): WebSocketTransferRecorder {
  let socket: NodeWebSocketWithTransport | null = null;
  // Keep wire totals after WebSocket close for reconnect measurements.
  let transport: NodeWebSocketWithTransport["_socket"] | null = null;
  let upgradeBytes = 0;
  let decodedBytes = 0;
  let messages = 0;
  const opened = Promise.withResolvers<void>();
  // A socket can fail before anyone awaits it.
  opened.promise.catch(() => {});

  return {
    connect: (url, protocols, cookie) => {
      const nextSocket = new NodeWS.WebSocket(url, protocols, {
        headers: { cookie },
        perMessageDeflate: true,
      }) as NodeWebSocketWithTransport;
      socket = nextSocket;
      nextSocket.once("open", () => {
        transport = nextSocket._socket ?? null;
        upgradeBytes = transport?.bytesRead ?? 0;
        opened.resolve();
      });
      // Both follow a successful open too, when rejecting is a no-op.
      nextSocket.once("error", opened.reject);
      nextSocket.once("close", (code) =>
        opened.reject(new Error(`Closed with code ${code} before opening`)),
      );
      nextSocket.on("message", (data) => {
        const bytes = rawDataBytes(data);
        decodedBytes += bytes;
        messages += 1;
      });
      return nextSocket as unknown as globalThis.WebSocket;
    },
    totals: () => ({
      wireBytes:
        transport === null || transport === undefined ? 0 : transport.bytesRead - upgradeBytes,
      decodedBytes,
      messages,
    }),
    negotiatedExtensions: () => socket?.extensions ?? "",
    awaitOpen: Effect.tryPromise({
      try: () => opened.promise,
      catch: (cause) => new TransferSocketOpenError({ url: endpoint, cause }),
    }).pipe(
      Effect.timeoutOrElse({
        duration: "10 seconds",
        orElse: () =>
          Effect.fail(
            new TransferSocketOpenError({ url: endpoint, cause: new Error("Timed out") }),
          ),
      }),
    ),
  };
}

function layerCountingWsRpcProtocol(input: {
  readonly url: string;
  readonly cookie: string;
  readonly recorder: WebSocketTransferRecorder;
}) {
  const layerWebSocketConstructor = Layer.succeed(Socket.WebSocketConstructor, (url, protocols) =>
    input.recorder.connect(url, protocols as string | string[] | undefined, input.cookie),
  );
  return RpcClient.layerProtocolSocket().pipe(
    Layer.provide(
      Socket.layerWebSocket(input.url, { openTimeout: "10 seconds" }).pipe(
        Layer.provide(layerWebSocketConstructor),
      ),
    ),
    Layer.provide(RpcSerialization.layerJson),
  );
}

const makeCountingWsRpcClient = RpcClient.make(WsRpcGroup);
export type CountingWsRpcClient = Effect.Success<typeof makeCountingWsRpcClient>;

export interface MeasuredWsClient {
  readonly client: CountingWsRpcClient;
  readonly recorder: WebSocketTransferRecorder;
  readonly scope: Scope.Scope;
  readonly close: Effect.Effect<void>;
}

/** Feeds a queue from `stream` until `scope` closes; takers then see how the stream ended. */
export const forkStreamToQueue = Effect.fn("TransferBudget.forkStreamToQueue")(function* <A, E>(
  stream: Stream.Stream<A, E>,
  scope: Scope.Scope,
) {
  const queue = yield* Queue.unbounded<A, E | Cause.Done>();
  yield* Stream.runIntoQueue(stream, queue).pipe(Scope.provide(scope), Effect.forkIn(scope));
  return queue;
});

export const openMeasuredWsClient = Effect.fn("TransferBudget.openMeasuredWsClient")(
  function* (input: { readonly url: string; readonly cookie: string }) {
    const recorder = makeWebSocketTransferRecorder(input.url);
    const parent = yield* Effect.scope;
    const scope = yield* Scope.fork(parent);
    const protocol = yield* Layer.buildWithScope(
      layerCountingWsRpcProtocol({ url: input.url, cookie: input.cookie, recorder }),
      scope,
    );
    const client = yield* makeCountingWsRpcClient.pipe(
      Effect.provide(protocol),
      Scope.provide(scope),
    );
    yield* recorder.awaitOpen;
    return {
      client,
      recorder,
      scope,
      close: Scope.close(scope, Exit.void),
    } satisfies MeasuredWsClient;
  },
);
