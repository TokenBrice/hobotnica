// @effect-diagnostics nodeBuiltinImport:off -- Node owns the private Unix socket and socket lifecycle.
import * as NodeNet from "node:net";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import * as Identity from "./Identity.ts";

export const MAX_FRAME_BYTES = 9 * 1024 * 1024;
const MAX_CONNECTIONS = 32;
const AUTH_TIMEOUT = "2 seconds";
const ServerHello = Schema.Struct({ serverNonce: Identity.Nonce });
const WorkerChallenge = Schema.Struct({ workerNonce: Identity.Nonce, proof: Identity.Nonce });
const ServerProof = Schema.Struct({ proof: Identity.Nonce });
const encodeFrame = Schema.encodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

export class WorkerTransportError extends Schema.TaggedError<WorkerTransportError>()(
  "WorkerTransportError",
  {
    operation: Schema.Literals(["listen", "connect", "read", "write", "authenticate"]),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message() {
    return `Provider worker transport failed during ${this.operation}.`;
  }
}

const nonce = Effect.fn("ProviderWorker.nonce")(function* () {
  const random = yield* SecureRandom.SecureRandom;
  return Buffer.from(yield* random.randomBytes(32).pipe(Effect.orDie)).toString("hex");
});

const connection = (socket: NodeNet.Socket) => {
  const iterator = socket.iterator({ destroyOnReturn: false });
  let nextChunk: Buffer = Buffer.alloc(0);
  const readError = new WorkerTransportError({ operation: "read" });

  const read = Effect.fn("ProviderWorker.Transport.read")(function* <S extends Schema.Top>(
    schema: S,
  ) {
    const data = yield* Effect.tryPromise({
      try: async () => {
        const parts: Buffer[] = [];
        let bytes = 0;
        for (;;) {
          if (nextChunk.length === 0) {
            const chunk = await iterator.next();
            if (chunk.done || !Buffer.isBuffer(chunk.value)) throw readError;
            nextChunk = chunk.value;
          }
          const newline = nextChunk.indexOf(10);
          const part = newline === -1 ? nextChunk : nextChunk.subarray(0, newline);
          bytes += part.length;
          if (bytes > MAX_FRAME_BYTES) throw readError;
          parts.push(part);
          nextChunk = newline === -1 ? Buffer.alloc(0) : nextChunk.subarray(newline + 1);
          if (newline >= 0) return Buffer.concat(parts, bytes).toString("utf8");
        }
      },
      catch: () => readError,
    });
    return yield* Schema.decodeEffect(Schema.fromJsonString(schema))(data).pipe(
      Effect.mapError(() => readError),
    );
  });

  const write = Effect.fn("ProviderWorker.Transport.write")(function* (value: unknown) {
    const error = new WorkerTransportError({ operation: "write" });
    const text = yield* encodeFrame(value).pipe(Effect.mapError(() => error));
    if (Buffer.byteLength(text) > MAX_FRAME_BYTES) return yield* error;
    yield* Effect.callback<void, WorkerTransportError>((resume) => {
      socket.write(`${text}\n`, (cause) =>
        resume(
          cause
            ? Effect.fail(new WorkerTransportError({ operation: "write", cause }))
            : Effect.void,
        ),
      );
    });
  });
  return { read, write };
};

export type WorkerConnection = ReturnType<typeof connection>;

const authTimeout = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.timeoutOrElse({
      duration: AUTH_TIMEOUT,
      orElse: () => Effect.fail(new WorkerTransportError({ operation: "authenticate" })),
    }),
  );

export const connectWorker = Effect.fn("ProviderWorker.connect")(function* (input: {
  readonly endpoint: string;
  readonly identity: Identity.WorkerIdentity;
  readonly secret: Uint8Array;
}) {
  const socket = yield* Effect.acquireRelease(
    Effect.sync(() => {
      const socket = NodeNet.createConnection(input.endpoint);
      socket.on("error", () => {});
      return socket;
    }),
    (socket) => Effect.sync(() => socket.destroy()),
  );
  const port = connection(socket);
  yield* authTimeout(
    Effect.gen(function* () {
      const serverNonce = yield* nonce();
      yield* port.write({ serverNonce });
      const { proof, workerNonce } = yield* port.read(WorkerChallenge);
      if (
        !Identity.proofMatches(
          proof,
          Identity.authenticate(input.secret, "worker", input.identity, serverNonce, workerNonce),
        )
      )
        return yield* new WorkerTransportError({ operation: "authenticate" });
      yield* port.write({
        proof: Identity.authenticate(
          input.secret,
          "server",
          input.identity,
          serverNonce,
          workerNonce,
        ),
      });
      yield* port.read(Schema.Literal("ready"));
    }),
  );
  return port;
});

export const listenWorker = Effect.fn("ProviderWorker.listen")(function* <R>(input: {
  readonly endpoint: string;
  readonly identity: Identity.WorkerIdentity;
  readonly secret: Uint8Array;
  readonly serve: (port: WorkerConnection) => Effect.Effect<void, WorkerTransportError, R>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const clients = yield* FiberSet.make<void>();
  const run = yield* FiberSet.runtime(clients)<R | SecureRandom.SecureRandom>();
  const sockets = new Set<NodeNet.Socket>();
  const server = NodeNet.createServer((socket) => {
    socket.on("error", () => {});
    if (sockets.size >= MAX_CONNECTIONS) {
      socket.destroy();
      return;
    }
    sockets.add(socket);
    const port = connection(socket);
    run(
      Effect.gen(function* () {
        yield* authTimeout(
          Effect.gen(function* () {
            const { serverNonce } = yield* port.read(ServerHello);
            const workerNonce = yield* nonce();
            yield* port.write({
              workerNonce,
              proof: Identity.authenticate(
                input.secret,
                "worker",
                input.identity,
                serverNonce,
                workerNonce,
              ),
            });
            const { proof } = yield* port.read(ServerProof);
            if (
              !Identity.proofMatches(
                proof,
                Identity.authenticate(
                  input.secret,
                  "server",
                  input.identity,
                  serverNonce,
                  workerNonce,
                ),
              )
            )
              return yield* new WorkerTransportError({ operation: "authenticate" });
            yield* port.write("ready");
          }),
        );
        yield* input.serve(port);
      }).pipe(
        Effect.ignoreCause,
        Effect.ensuring(
          Effect.sync(() => {
            sockets.delete(socket);
            socket.destroy();
          }),
        ),
      ),
    );
  });
  server.on("error", () => {});
  yield* Effect.acquireRelease(
    Effect.callback<void, WorkerTransportError>((resume) => {
      const onError = (cause: Error) =>
        resume(Effect.fail(new WorkerTransportError({ operation: "listen", cause })));
      server.once("error", onError);
      server.listen(input.endpoint, () => resume(Effect.void));
      return Effect.sync(() => server.off("error", onError));
    }),
    () =>
      Effect.promise(
        () =>
          new Promise<void>((resolve) => {
            for (const socket of sockets) socket.destroy();
            server.close(() => resolve());
          }),
      ),
  );
  yield* fs.chmod(input.endpoint, 0o600);
});
